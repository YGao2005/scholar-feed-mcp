/**
 * Scholar Feed MCP — remote (Streamable HTTP) entry point.
 *
 * A SECOND surface alongside the stdio package (src/index.ts is unchanged). This
 * is an Express app that speaks the MCP Streamable HTTP transport in STATELESS
 * mode: every POST /mcp builds a fresh McpServer + transport, runs the request
 * inside a per-request credential context (AsyncLocalStorage, see
 * src/http/credentials.ts), and tears everything down when the response closes.
 * GET/DELETE on /mcp return 405 (stateless has no session to resume or delete).
 *
 * This file is NOT part of the npm `bin` build (`tsup src/index.ts`); it is built
 * by the deploy target. Keep all logic framework-light so the Cloudflare Workers
 * port is a thin entry-point swap.
 *
 * CRITICAL: All logging uses console.error() — never console.log(). stdout
 * hygiene is enforced across server runtime files by a test + lint rule.
 */

import { createRequire } from "node:module";
import express, { type Request, type Response } from "express";
import cors from "cors";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { registerAllTools } from "./tools/index.js";
import { registerPrompts } from "./prompts.js";
import { parseToolset, runWithToolset } from "./toolset.js";
import {
  buildServerInfo,
  serverInstructions,
  landingPageHtml,
  mcpEndpointHtml,
  prefersHtml,
} from "./server-info.js";
import { faviconBytes } from "./favicon-asset.js";
import {
  chatGptSignInReply,
  declareSignIn,
  keepChatGptAddressesFresh,
  speaksChatGpt,
} from "./http/chatgpt.js";
import { handleDiscovery } from "./discovery.js";
import { runWithCreds, type RequestCreds } from "./http/credentials.js";
import { lazySignInEnabled, signInChallenge } from "./http/lazy-signin.js";
import {
  createGuestAccess,
  guestTool,
  type GuestAccess,
} from "./http/guest.js";
import { startRequestLog } from "./http/request-log.js";
import { ScholarFeedTokenVerifier } from "./http/oauth/verifier.js";
import {
  bearerChallenge,
  mountMetadataRoutes,
  unauthorizedResponse,
} from "./http/oauth/metadata.js";
import { type CredentialResolver } from "./http/oauth/credential-resolver.js";
import { createDefaultCredentialResolver } from "./http/oauth/minted-key-resolver.js";
import {
  resolveRequestCreds,
  isOriginAllowed,
  isHostAllowed,
  isHostAllowlistEmpty,
  type CredResolution,
} from "./http/resolve-creds.js";

// Re-export the pure DNS-rebinding guards so existing tests that import them
// from this module keep resolving (the canonical home is now resolve-creds.ts,
// shared with the Cloudflare Workers entry point in worker.ts).
export { isOriginAllowed, isHostAllowed };

/**
 * Package version for serverInfo. Read via createRequire so the long-lived Node
 * process + tests advertise the real version. Wrapped in try/catch because some
 * deploy bundlers (e.g. Vercel's file tracer) cannot resolve the relative
 * require at runtime — fall back to an env override, then a placeholder, rather
 * than crashing module load (which would 500 every request on serverless).
 */
function readVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require("../package.json") as { version: string }).version;
  } catch {
    return process.env.SF_SERVER_VERSION ?? "0.0.0";
  }
}
const version = readVersion();

/** Cap inbound JSON bodies. MCP tool-call payloads are small; this guards the
 * public surface against oversized-body abuse without clipping real requests. */
const BODY_LIMIT = "4mb";

/** MCP transport headers the browser/host must be able to READ off responses.
 * Includes WWW-Authenticate so the eventual OAuth 401 challenge is visible to
 * the client (Agent C / M4 wires the challenge itself). */
const EXPOSED_HEADERS = [
  "Mcp-Session-Id",
  "Last-Event-ID",
  "Mcp-Protocol-Version",
  "WWW-Authenticate",
];

/**
 * Per-process OAuth primitives (M4). The verifier is AS-agnostic: it reads its
 * audience / issuer / JWKS source from env (see verifier.ts). The default
 * CredentialResolver is chosen by createDefaultCredentialResolver(): a working
 * MintedKeyCredentialResolver (credential-bridge "model a") when
 * SF_MCP_PROVISION_SECRET is set, else the fail-loud
 * UnconfiguredCredentialResolver so an undeployed / locally-run server surfaces
 * a clear 501 rather than silently doing the wrong thing. Both are overridable
 * via createApp() options so a test can inject a test-keyed verifier / resolver.
 */
const defaultVerifier: OAuthTokenVerifier = new ScholarFeedTokenVerifier();
const defaultCredentialResolver: CredentialResolver =
  createDefaultCredentialResolver();

/**
 * Per-request attribution the Workers entry point also forwards (src/worker.ts):
 *
 * - `clientIp`: the END CALLER's IP, so the backend keys anonymous quotas and
 *   analytics per caller. Only read from `clientIpHeader` when the operator names
 *   one (SF_CLIENT_IP_HEADER): that header is trustworthy only behind a proxy that
 *   overwrites it — e.g. nginx behind Cloudflare setting X-Real-IP from
 *   CF-Connecting-IP. Exposed directly, the server leaves it unset and the backend
 *   falls back to Heroku's X-Forwarded-For. Without it behind a proxy, every
 *   anonymous caller shares the proxy's single quota.
 * - `src`: the connect URL's `?src=` (re-POSTed on every message; the backend
 *   allowlists it).
 * - `client`: User-Agent, standing in for clientInfo on a stateless server.
 */
export function requestAttribution(
  req: Pick<Request, "header" | "query">,
  clientIpHeader: string | undefined,
): { clientIp: string | null; src: string | null; client: string | null } {
  const src = req.query?.src;
  return {
    clientIp: clientIpHeader ? (req.header(clientIpHeader) ?? null) : null,
    src: typeof src === "string" ? src : null,
    client: req.header("user-agent") ?? null,
  };
}

/**
 * Handle one stateless POST /mcp. A fresh server + transport per request keeps
 * tenants isolated (no shared in-process state across callers); both are closed
 * when the response finishes.
 *
 * The sf_/anonymous/JWT/401/501 decision itself lives in the framework-neutral
 * resolveRequestCreds (src/http/resolve-creds.ts), shared verbatim with the
 * Cloudflare Workers entry point (src/worker.ts); here we only pass the raw
 * Authorization header in and map the decision onto the Express response.
 */
async function handleMcpPost(
  req: Request,
  res: Response,
  verifier: OAuthTokenVerifier,
  resolver: CredentialResolver,
  enableJsonResponse: boolean,
  clientIpHeader: string | undefined,
  lazySignIn: boolean,
  guests: GuestAccess,
): Promise<void> {
  // One log line per JSON-RPC request, written when the response ends, whichever way it ends.
  const log = startRequestLog(req.body, req.header("user-agent"));
  let signedIn = false;
  let early: Parameters<typeof log.flush>[2];
  res.on("close", () => log.flush(signedIn, res.statusCode, early));

  // Resolve creds BEFORE building the server so a 401/501 short-circuits without
  // standing up an McpServer + transport for a request we will not serve.
  let resolution: CredResolution;
  try {
    resolution = await resolveRequestCreds(
      req.header("authorization") ?? undefined,
      verifier,
      resolver,
    );
  } catch (err) {
    console.error("[server-http] error resolving request creds:", err);
    early = "server_error";
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
    return;
  }

  if (resolution.kind === "unauthorized") {
    // Invalid / unverifiable OAuth token: 401 + WWW-Authenticate challenge that
    // points the host at the RFC 9728 protected-resource metadata.
    early = "invalid_token";
    unauthorizedResponse(res);
    return;
  }

  if (resolution.kind === "not-configured") {
    // Token verified, but no backend credential model yet (open decision #8).
    // 501 Not Implemented is the honest status: the request is well-formed and
    // authenticated, the server just cannot yet bridge it to a backend call.
    early = "not_configured";
    res.status(501).json({
      jsonrpc: "2.0",
      error: { code: -32002, message: resolution.message },
      id: null,
    });
    return;
  }

  signedIn = resolution.creds.apiKey !== null;
  const creds: RequestCreds & { clientIp: string | null } = {
    ...resolution.creds,
    ...requestAttribution(req, clientIpHeader),
  };

  const chatGpt = lazySignIn && speaksChatGpt(creds);
  if (chatGpt) creds.noPlanOffers = true;

  if (lazySignIn) {
    const challenge = signInChallenge(
      req.header("authorization"),
      req.body,
      creds,
    );
    if (challenge) {
      early = "sign_in_challenge";
      if (chatGpt) {
        res.json(chatGptSignInReply(challenge.id));
        return;
      }
      res.setHeader("WWW-Authenticate", bearerChallenge());
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: challenge.message },
        id: challenge.id,
      });
      return;
    }
  }

  const tool =
    lazySignIn &&
    guestTool(req.header("authorization"), creds.clientIp, req.body);
  if (tool) {
    if (!guests.allows(tool)) {
      early = "sign_in_challenge";
      if (chatGpt) {
        res.json(chatGptSignInReply(req.body.id ?? null));
        return;
      }
      unauthorizedResponse(res);
      return;
    }
    creds.guest = guests;
  }

  // ?toolset=v4 on the endpoint URL opts one connector into the five-tool surface; no parameter = unchanged.
  const toolset = parseToolset(req.query?.toolset);
  const server = runWithToolset(
    toolset,
    () =>
      new McpServer(buildServerInfo(version), {
        instructions: serverInstructions(),
      }),
  );
  if (chatGpt) declareSignIn(server);
  runWithToolset(toolset, () => registerAllTools(server));
  registerPrompts(server);

  const transport = new StreamableHTTPServerTransport({
    // Stateless: no session id, no session validation, GET/DELETE unsupported.
    sessionIdGenerator: undefined,
    // On serverless (Vercel) there is no long-lived res.on("close") lifecycle and
    // this stateless server has no server->client push, so buffering each
    // request's JSON-RPC replies into one application/json response is lossless
    // and avoids SSE-teardown truncation (the same choice worker.ts makes). The
    // long-lived Node process leaves this false (SSE) by default.
    enableJsonResponse,
  });

  // Tear down per-request resources once the client disconnects / response ends.
  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    log.observe(transport);
    await server.connect(transport);
    // Bind the per-request creds for the whole handleRequest -> tool -> client
    // chain via AsyncLocalStorage, then let the transport drive the response.
    await runWithToolset(toolset, () =>
      runWithCreds(creds, () => transport.handleRequest(req, res, req.body)),
    );
  } catch (err) {
    console.error("[server-http] error handling POST /mcp:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
}

/** GET/DELETE /mcp in stateless mode: there is no session to stream or delete. */
function methodNotAllowed(req: Request, res: Response): void {
  // `Vary: Accept` is load-bearing now that this route has two representations —
  // without it a shared cache can replay the browser HTML to a protocol GET.
  // `Allow` is required on a 405 by RFC 9110. Both apply to either branch.
  res.setHeader("Allow", "POST");
  res.setHeader("Vary", "Accept");

  // A person pasted the endpoint into a browser. Serve the setup page rather than
  // a bare JSON error they will read as an outage (see mcpEndpointHtml). Status
  // stays 405 so no client can mistake this for a successful call. Mirrors the
  // same branch in worker.ts — keep the two entry points in sync.
  if (req.method.toUpperCase() === "GET" && prefersHtml(req.headers.accept)) {
    res.status(405).type("html").send(mcpEndpointHtml());
    return;
  }
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message:
        "Method Not Allowed: this stateless MCP server only accepts POST",
    },
    id: null,
  });
}

/**
 * createApp options. Both default to the process-level OAuth primitives; a test
 * (or a later milestone) injects a test-keyed verifier and/or a working
 * CredentialResolver without touching the wiring.
 */
export interface CreateAppOptions {
  /** OAuth access-token verifier. Defaults to the env-configured ES256/JWKS one. */
  verifier?: OAuthTokenVerifier;
  /** token->key bridge. Defaults to the fail-loud UnconfiguredCredentialResolver. */
  credentialResolver?: CredentialResolver;
  /**
   * Buffer each request's JSON-RPC replies into ONE application/json response
   * instead of streaming over SSE. Recommended on serverless (no res.on("close")
   * lifecycle); the stateless server has no server->client push, so JSON mode is
   * lossless. Defaults to false (SSE) for the long-lived Node process + tests.
   */
  enableJsonResponse?: boolean;
  /**
   * Header carrying the end caller's IP, set by a trusted reverse proxy (see
   * requestAttribution). Defaults to SF_CLIENT_IP_HEADER; unset = not forwarded.
   */
  clientIpHeader?: string;
  /**
   * Answer a tokenless account-tool call with 401 + WWW-Authenticate so the client can start
   * sign-in (see http/lazy-signin.ts). Defaults to SF_MCP_LAZY_SIGNIN; off when unset.
   */
  lazySignIn?: boolean;
  /** What people who have not signed in can do while lazySignIn is on (see http/guest.ts). */
  guests?: GuestAccess;
}

/**
 * Build the Express app. Exported (alongside the default `app`) so tests can
 * mount it on an ephemeral port without spawning a process.
 */
export function createApp(opts: CreateAppOptions = {}): express.Express {
  const verifier = opts.verifier ?? defaultVerifier;
  const credentialResolver =
    opts.credentialResolver ?? defaultCredentialResolver;
  // SF_MCP_JSON_RESPONSE=1 matches the Workers entry point (application/json replies).
  const enableJsonResponse =
    opts.enableJsonResponse ?? process.env.SF_MCP_JSON_RESPONSE === "1";
  const clientIpHeader =
    opts.clientIpHeader ?? (process.env.SF_CLIENT_IP_HEADER || undefined);
  const lazySignIn = opts.lazySignIn ?? lazySignInEnabled();
  const guests = opts.guests ?? createGuestAccess();
  const app = express();

  // Public branding endpoints, mounted BEFORE the CORS + DNS-rebinding guards
  // because they carry NO MCP data — just a public logo + a human landing page.
  // A host like claude.ai renders the connector icon from the ORIGIN's favicon;
  // with these unrouted, the bare MCP origin falls back to the hosting platform's
  // logo (e.g. Vercel's). The favicon is served as BYTES same-origin (200) — not
  // a cross-domain 302 — so Google's favicon indexer (www.google.com/s2/favicons,
  // which the Anthropic directory uses for the tool-call + listing icon) actually
  // picks it up; it does not follow the cross-domain redirect. GET / serves a
  // small branded page (also carrying a <link rel="icon"> brand signal).
  app.get("/favicon.ico", (_req: Request, res: Response) => {
    res
      .type("image/png")
      .set("Cache-Control", "public, max-age=86400")
      .send(Buffer.from(faviconBytes()));
  });
  app.get("/", (_req: Request, res: Response) => {
    res.type("html").send(landingPageHtml());
  });

  // Public discovery documents (MCP Server Card, AI Catalog, robots.txt, llms.txt): carry no MCP
  // data, so they sit before the CORS + DNS-rebinding guards like the branding routes above and
  // send their own explicit CORS headers. See discovery.ts for what is (and deliberately is not)
  // served. Mirrored in worker.ts.
  app.use((req: Request, res: Response, next) => {
    const found = handleDiscovery(
      req.method,
      req.path,
      { ifNoneMatch: req.header("if-none-match") },
      version,
    );
    if (!found) {
      next();
      return;
    }
    res.status(found.status).set(found.headers).send(found.body);
  });

  // CORS: expose the MCP transport headers so browser-based hosts can read them.
  // Origin enforcement itself is handled by the explicit guard below (CORS
  // `origin: true` reflects the request origin for the browser; the guard is
  // the actual DNS-rebinding gate).
  app.use(
    cors({
      origin: true,
      exposedHeaders: EXPOSED_HEADERS,
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
        "Last-Event-ID",
      ],
      methods: ["POST", "GET", "DELETE", "OPTIONS"],
    }),
  );

  // DNS-rebinding guard (Origin half): reject browser cross-site Origins not on
  // the allowlist.
  app.use((req: Request, res: Response, next) => {
    if (!isOriginAllowed(req.header("origin") ?? undefined)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden: origin not allowed" },
        id: null,
      });
      return;
    }
    next();
  });

  // DNS-rebinding guard (Host half): pin the Host header. Origin alone misses
  // rebinding attacks that send no Origin and a Host of the attacker's domain.
  app.use((req: Request, res: Response, next) => {
    if (!isHostAllowed(req.headers.host)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden: host not allowed" },
        id: null,
      });
      return;
    }
    next();
  });

  // RFC 9728 protected-resource metadata at the app root. Served at both the
  // bare and /mcp-suffixed well-known paths so a host's discovery probe (which
  // the 401 WWW-Authenticate challenge points at) always resolves. Mounted
  // before the JSON body parser since these are GETs with no body.
  mountMetadataRoutes(app);

  app.use(express.json({ limit: BODY_LIMIT }));

  app.post("/mcp", (req, res) => {
    void handleMcpPost(
      req,
      res,
      verifier,
      credentialResolver,
      enableJsonResponse,
      clientIpHeader,
      lazySignIn,
      guests,
    );
  });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  return app;
}

export const app = createApp();

// Run-directly guard: only listen when this module is the process entry point,
// never when imported by a test. import.meta.url vs argv[1] is the ESM idiom.
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === `file://${process.argv[1]}`;

if (invokedDirectly) {
  // The remote transport derives EACH request's key from its own Authorization
  // header. A process-level SF_API_KEY is a latent cross-tenant leak: client.ts
  // falls back to it only if a request's ALS credential context is ever lost, so
  // it must simply never be set on the remote server. Fail fast over shipping
  // that footgun.
  if (process.env.SF_API_KEY) {
    console.error(
      "[server-http] FATAL: SF_API_KEY must NOT be set in the remote server's " +
        "environment — each request carries its own key. A process-level key is a " +
        "latent cross-tenant leak. Unset SF_API_KEY and redeploy.",
    );
    process.exit(1);
  }
  if (isHostAllowlistEmpty()) {
    console.error(
      "[server-http] WARNING: SF_MCP_ALLOWED_HOSTS is unset — only loopback Host " +
        "headers are accepted (fine for local dev). Set it to your public host " +
        "(e.g. mcp.scholarfeed.org) or tunnel host before exposing this server.",
    );
  }
  const port = Number(process.env.PORT) || 3000;
  keepChatGptAddressesFresh();
  app.listen(port, () => {
    console.error(`Scholar Feed MCP (remote/HTTP) listening on :${port}/mcp`);
  });
}

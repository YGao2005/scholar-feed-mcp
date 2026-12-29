/**
 * Public discovery documents for the remote MCP origin (mcp.scholarfeed.org).
 *
 * Framework-neutral, like resolve-creds.ts: a pure function from (method, path, headers) to a
 * response description, shared by the Express entry (server-http.ts) and the Workers entry
 * (worker.ts) so the two cannot drift.
 *
 * WHAT IS SERVED, AND WHY (every format below was checked against its source on 2026-12-19;
 * do not add a file because a crawler asked for it, see "NOT SERVED" at the bottom):
 *
 *   /mcp/server-card              MCP Server Card, SEP-2127 (Final). The spec RESERVES
 *                                 `<streamable-http-url>/server-card` as the recommended home and
 *                                 advises against .well-known for cards. Schema:
 *                                 modelcontextprotocol/experimental-ext-server-card schema.json.
 *                                 Media type application/mcp-server-card+json; MUST send CORS;
 *                                 SHOULD send Cache-Control public,max-age=3600 + ETag + honour
 *                                 If-None-Match.
 *   /.well-known/ai-catalog.json  AI Catalog v0.9 RC (github.com/Agent-Card/ai-catalog): the
 *                                 domain-level doc SEP-2127 says clients try first. Media type
 *                                 application/ai-catalog+json. Points at the card above.
 *   /robots.txt                   RFC 9309. 358 requests / 30 days (OAI-SearchBot, WellknownBot,
 *                                 AgentToolIndex, ...) were getting an HTML 404.
 *   /llms.txt                     llmstxt.org convention; a short pointer, not a second manual.
 *   /.well-known/glama.json       ONLY when SF_GLAMA_CLAIM holds a `glama_claim_...` token the owner
 *                                 generated in Glama (connector.json schema: `claim`). Absent = 404.
 *   /.well-known/openai-apps-challenge  ONLY when SF_OPENAI_APPS_CHALLENGE holds the domain token
 *                                 from OpenAI's plugin submission form. Absent = 404.
 *
 * NOT SERVED (each of these is requested in the access log and each is correctly a 404):
 *   /.well-known/agent.json, /agent-card.json  A2A agent cards. We are not an A2A agent.
 *   /.well-known/x402, /x402.json              x402 payments. We take none over MCP.
 *   /.well-known/ai-plugin.json                the retired ChatGPT plugin manifest.
 *   /.well-known/mcp.json, /mcp-server,
 *     /mcp/server-card.json                    individual-draft paths, not SEP-2127 (which
 *                                              says cards do not belong under .well-known).
 *   /.well-known/oauth-authorization-server    RFC 8414 describes an AUTHORIZATION server and
 *                                              its `issuer` must equal the URL it is fetched
 *                                              from. We are the resource server; the AS is
 *                                              Supabase, found via the RFC 9728 document.
 *   /.well-known/ard.json, /owners.json, /agensus.json, /sd-card/mcp   single-vendor scanners.
 *
 * Public, read-only metadata only: nothing here may carry a credential, a per-user value, or a
 * tool list (SEP-2127: static cards must not advertise primitives).
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */

import { createHash } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { resourceUri } from "./http/oauth/metadata.js";
import { iconUrl } from "./server-info.js";

export const SERVER_CARD_PATH = "/mcp/server-card";
export const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";
export const ROBOTS_PATH = "/robots.txt";
export const LLMS_PATH = "/llms.txt";
export const GLAMA_PATH = "/.well-known/glama.json";

export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";

/** Same name the MCP Registry lists (server.json), so a card and a registry entry join up. */
export const REGISTRY_NAME = "io.github.YGao2005/scholar-feed-mcp";

/** The identifier is the same on www's catalog (a publisher MUST keep it stable across catalogs). */
export const CATALOG_IDENTIFIER = "urn:air:scholarfeed.org:scholar-feed:mcp";

/** Card description: schema limit is 1..100 characters. */
export const CARD_DESCRIPTION =
  "Rank CS/AI/ML papers by citations, forecast impact, or code adoption; trace 11M+ citation edges.";

export interface DiscoveryResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** The card for `version`. Static facts only; derived from the live resource URI and SDK. */
export function buildServerCard(version: string): Record<string, unknown> {
  return {
    $schema:
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: REGISTRY_NAME,
    title: "Scholar Feed",
    description: CARD_DESCRIPTION,
    version,
    websiteUrl: "https://www.scholarfeed.org",
    repository: {
      url: "https://github.com/YGao2005/scholar-feed-mcp",
      source: "github",
    },
    icons: [{ src: iconUrl(), mimeType: "image/png", sizes: ["400x400"] }],
    remotes: [
      {
        type: "streamable-http",
        url: resourceUri(),
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        headers: [
          {
            name: "Authorization",
            description:
              "Optional. Omit it to use the server anonymously (200 calls/month). " +
              "Send a free Scholar Feed API key as a Bearer token to run as your account " +
              "(500/month free, 10,000/month Pro). OAuth sign-in is also supported.",
            isRequired: false,
            isSecret: true,
            value: "Bearer {sf_api_key}",
            variables: {
              sf_api_key: {
                description:
                  "Scholar Feed API key from https://www.scholarfeed.org/developers/keys",
                isSecret: true,
                placeholder: "sf_...",
              },
            },
          },
        ],
      },
    ],
  };
}

/** AI Catalog v0.9 RC document listing the card. `specVersion` is "0.9" per the RC's own text. */
export function buildAiCatalog(): Record<string, unknown> {
  const origin = new URL(resourceUri()).origin;
  return {
    specVersion: "0.9",
    host: {
      displayName: "Scholar Feed",
      documentationUrl: "https://www.scholarfeed.org/developers",
      logoUrl: iconUrl(),
    },
    entries: [
      {
        identifier: CATALOG_IDENTIFIER,
        displayName: "Scholar Feed MCP server",
        description:
          "Search 600,000+ CS/AI/ML papers, trace citation lineage, and read full text. Anonymous use is allowed.",
        type: SERVER_CARD_MEDIA_TYPE,
        url: `${origin}${SERVER_CARD_PATH}`,
      },
    ],
  };
}

export function robotsTxt(): string {
  // Everything public here is read-only metadata; POST /mcp is not crawlable content, and
  // crawlers that probe it just get a 405. Nothing to hide, so nothing to disallow.
  return "User-agent: *\nAllow: /\n";
}

export function llmsTxt(): string {
  const url = resourceUri();
  const origin = new URL(url).origin;
  return `# Scholar Feed MCP

> Hosted Model Context Protocol server for Scholar Feed: 600,000+ CS/AI/ML arXiv papers with LLM analysis, a citation graph, foundational-lineage lookup and full-text sections.

- Endpoint: ${url} (Streamable HTTP, POST only; a browser GET returns a 405 page that explains this)
- Auth: none (anonymous, 200 calls/month), \`Authorization: Bearer sf_...\` (free key: 500/month, Pro: 10,000/month), or OAuth (RFC 9728 metadata at ${origin}/.well-known/oauth-protected-resource)
- Server card (MCP SEP-2127): ${origin}${SERVER_CARD_PATH}
- AI catalog: ${origin}${AI_CATALOG_PATH}
- Setup for Claude, Claude Code, Codex, Cursor, VS Code, Gemini CLI and ChatGPT: https://www.scholarfeed.org/developers
- Whole-site guide for LLMs: https://www.scholarfeed.org/llms.txt
- Source and npm package (local stdio alternative): https://github.com/YGao2005/scholar-feed-mcp
`;
}

const GLAMA_CLAIM_RE = /^glama_claim_[A-Za-z0-9_-]{32}$/;

/** The Glama connector-ownership document, or null when no valid claim token is configured. */
export function glamaJson(): string | null {
  const claim = process.env.SF_GLAMA_CLAIM?.trim();
  if (!claim || !GLAMA_CLAIM_RE.test(claim)) return null;
  return JSON.stringify({ claim }) + "\n";
}

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
};

function etagOf(body: string): string {
  return `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

function matches(
  ifNoneMatch: string | undefined | null,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag);
}

function doc(
  method: string,
  contentType: string,
  body: string,
  ifNoneMatch: string | undefined | null,
  cors: boolean,
): DiscoveryResponse {
  const etag = etagOf(body);
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=3600",
    ETag: etag,
    ...(cors ? CORS : {}),
  };
  if (matches(ifNoneMatch, etag)) {
    return { status: 304, headers, body: "" };
  }
  return { status: 200, headers, body: method === "HEAD" ? "" : body };
}

const OPENAI_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

/** The public token OpenAI's plugin form gives us to prove we own this domain, exactly as given. */
function openAiChallenge(): string | null {
  return process.env.SF_OPENAI_APPS_CHALLENGE?.trim() || null;
}

/**
 * Resolve a discovery request, or return null when `pathname` is not a discovery path (the
 * caller then continues down its normal pipeline). Only GET / HEAD / OPTIONS are answered here.
 */
export function handleDiscovery(
  method: string,
  pathname: string,
  req: { ifNoneMatch?: string | null },
  version: string,
): DiscoveryResponse | null {
  const m = method.toUpperCase();
  const routes: Record<
    string,
    { type: string; body: () => string | null; cors: boolean }
  > = {
    [SERVER_CARD_PATH]: {
      type: SERVER_CARD_MEDIA_TYPE,
      body: () => JSON.stringify(buildServerCard(version), null, 2) + "\n",
      cors: true,
    },
    [AI_CATALOG_PATH]: {
      type: AI_CATALOG_MEDIA_TYPE,
      body: () => JSON.stringify(buildAiCatalog(), null, 2) + "\n",
      cors: true,
    },
    [ROBOTS_PATH]: {
      type: "text/plain; charset=utf-8",
      body: robotsTxt,
      cors: false,
    },
    [LLMS_PATH]: {
      type: "text/plain; charset=utf-8",
      body: llmsTxt,
      cors: false,
    },
    [GLAMA_PATH]: { type: "application/json", body: glamaJson, cors: false },
    [OPENAI_CHALLENGE_PATH]: {
      type: "text/plain; charset=utf-8",
      body: openAiChallenge,
      cors: false,
    },
  };
  if (!Object.prototype.hasOwnProperty.call(routes, pathname)) return null;
  const route = routes[pathname];

  if (m === "OPTIONS" && route.cors) {
    return { status: 204, headers: { ...CORS }, body: "" };
  }
  if (m !== "GET" && m !== "HEAD") return null;

  const body = route.body();
  if (body === null) return null; // e.g. glama.json with no claim configured: fall through to 404
  return doc(m, route.type, body, req.ifNoneMatch, route.cors);
}

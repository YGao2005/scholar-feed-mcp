/**
 * ScholarFeedClient — wraps fetch calls to the Scholar Feed API.
 *
 * SF_API_KEY is optional. Without it, requests are anonymous with a lower quota
 * (200 calls/month per IP). With a key, the quota is 500 calls/month per account
 * (10,000 on Pro). The quota is MONTHLY; a smaller daily cap sits under it purely as a
 * burst guardrail. Keep these numbers in step with backend/api/quotas.py — a client
 * that quotes a different number than the wall enforces is worse than one that quotes
 * none.
 *
 * Config (SF_API_KEY, SF_API_BASE_URL, SF_API_TIMEOUT_MS) is read at call time,
 * so importing this module has no side effects — that keeps the unit tests honest
 * and lets each test set env per case.
 *
 * The API key and session id additionally honor a per-request AsyncLocalStorage
 * context when one is active (the remote Streamable HTTP transport sets it),
 * falling back to process.env / a per-process singleton when there is none (the
 * stdio path). See src/http/credentials.ts.
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 * console.log() on stdout would corrupt the JSON-RPC stdio transport.
 */

import { randomUUID } from "node:crypto";
import { clientFamily } from "./http/client-family.js";
import { getCurrentCreds } from "./http/credentials.js";
import { withoutPlanOffer } from "./plan-offers.js";
import { isV4Only } from "./toolset.js";

const DEFAULT_BASE_URL = "https://api.scholarfeed.org/api/v1";
const DEFAULT_TIMEOUT_MS = 30_000;
const BUSY_STATUSES = new Set([502, 503, 504]);
const RETRY_IF_WITHIN_MS = 16_000;

// SF_API_BASE_URL is a self-hosting / testing override. It is the fetch target
// AND receives the `Authorization: Bearer` key, so whoever sets this env var is
// trusted with the key — the same trust already implied by controlling the
// process environment. Intentionally not constrained to an allowlist: that
// would break self-hosting and the test suite (which points this at
// example.test). The trust boundary is documented in SECURITY.md.
function getBaseUrl(): string {
  return process.env.SF_API_BASE_URL ?? DEFAULT_BASE_URL;
}

// API key resolution. On the remote (Streamable HTTP) transport an
// AsyncLocalStorage context carries the per-request key, so each caller forwards
// its OWN downstream key. With no active context (the stdio path and the
// env-based unit tests) we fall back to process.env, preserving current
// behavior. Note `getCurrentCreds().apiKey` may itself be null (an anonymous
// remote request); in that case we honor the null and do NOT fall through to the
// process env, so a server-level SF_API_KEY can never leak into an anonymous
// remote request.
function getApiKey(): string | null {
  const creds = getCurrentCreds();
  const raw = creds ? creds.apiKey : (process.env.SF_API_KEY ?? null);
  // An empty or whitespace-only value is NO key, not a bad key: MCP configs
  // commonly expand an unset variable to "" (e.g. "SF_API_KEY": "${SF_API_KEY}"),
  // and authHeaders() already omits the header for a falsy key. Without this
  // normalisation the rest of the client disagreed — isMissingCredentials()
  // saw a non-null "" and reported a 401 as "invalid or has been revoked"
  // for a request that sent no Authorization header at all, signInGuidance()
  // stayed silent, and isSignedInStdio() claimed a signed-in process. Trimming
  // also rescues a copy-pasted key with surrounding whitespace, which would
  // otherwise go out as a malformed `Bearer   sf_...  ` header.
  const key = raw?.trim();
  return key ? key : null;
}

function getTimeoutMs(): number {
  const raw = process.env.SF_API_TIMEOUT_MS;
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

function authHeaders(): Record<string, string> {
  const key = getApiKey();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/**
 * A stable per-process session id, generated lazily on first request and reused
 * for the life of the process. One stdio MCP process is one client session, so
 * stamping every request with it lets the backend stitch a single agent
 * session's calls together — and tell genuine activity apart from one reasoning
 * loop that fans out into dozens of tool calls. Generated lazily (not at import)
 * to keep importing this module side-effect-free, matching the call-time config
 * reads above. Opaque random value — carries no user or environment identity.
 */
let sessionId: string | null = null;
function getSessionId(): string {
  // On the remote transport each request supplies its own fresh session id via
  // the ALS context; use it so the backend collapses that one request's fan-out
  // (not the whole multi-tenant process) into a single session. With no active
  // context, fall back to the stdio path's per-process lazy singleton.
  const creds = getCurrentCreds();
  if (creds) return creds.sessionId;
  return (sessionId ??= randomUUID());
}

/**
 * Forward the end caller's IP to the backend, but ONLY as a matched pair with the
 * shared proxy secret. The backend trusts X-Real-Client-IP only when
 * X-Proxy-Secret matches, so sending the IP alone is inert; we omit both rather
 * than emit a header that reads as meaningful and is silently ignored.
 *
 * Empty on the stdio path: there is no ALS context there, and a stdio client
 * reaches the backend directly so Heroku's X-Forwarded-For already carries its
 * real IP. Empty whenever SF_PROXY_SECRET is unconfigured, which keeps this a
 * no-op until the secret is deployed.
 */
function proxyHeaders(): Record<string, string> {
  const { clientIp, guest } = getCurrentCreds() ?? {};
  const secret = process.env.SF_PROXY_SECRET;
  if (!clientIp || !secret) return {};
  return {
    "X-Real-Client-IP": clientIp,
    "X-Proxy-Secret": secret,
    ...(guest && { "X-SF-Guest": "1" }),
  };
}

/**
 * Headers shared by every request: auth (when keyed), the session id, the
 * forwarded client IP when configured, then the caller's Accept/Content-Type.
 * Centralizing them keeps the per-verb methods from each re-implementing the
 * common set. `extra` is spread LAST so a caller can still override.
 */
/**
 * The client name reported by the host in `initialize`, on the STDIO path only.
 * Set once from index.ts; null until the host has initialized, and null forever
 * on the remote paths — there a fresh McpServer is built per POST, so the SDK's
 * getClientVersion() reads undefined during every tools/call. Remote callers
 * carry their identity per-request in the ALS bag instead.
 */
let stdioClientName: string | null = null;
export function setStdioClientName(name: string | null | undefined): void {
  const trimmed = typeof name === "string" ? name.trim() : "";
  stdioClientName = trimmed.length > 0 ? trimmed : null;
}

/** Test seam: reset the module-level stdio client name. */
export function __resetStdioClientName(): void {
  stdioClientName = null;
}

/**
 * Attribution headers for usage_events (backend mig 174): which install this call
 * came from, and what software is calling.
 *
 * Honors the ALS context the same way getApiKey() does: when a request context is
 * present (remote) we use ONLY its values and never fall back to process env — a
 * server-level SF_SRC would otherwise stamp every anonymous tenant's call with the
 * deployment's own tag, which is worse than no attribution because it looks real.
 * The backend constrains both values (_valid_src / _valid_client); an unset or
 * malformed value is simply omitted here.
 */
function attributionHeaders(): Record<string, string> {
  const creds = getCurrentCreds();
  const src = creds ? creds.src : (process.env.SF_SRC ?? null);
  const client = creds ? creds.client : stdioClientName;
  const out: Record<string, string> = {};
  if (src) out["X-SF-Src"] = src;
  if (client) out["X-SF-Client"] = client;
  return out;
}

function requestHeaders(extra: Record<string, string>): Record<string, string> {
  return {
    ...authHeaders(),
    "X-SF-Session": getSessionId(),
    ...proxyHeaders(),
    ...attributionHeaders(),
    ...extra,
  };
}

/**
 * RFC-9457 `code` values whose `detail` is deliberate, user-facing copy that a
 * handler chose on purpose — the gate's own explanation of how to proceed.
 *
 * This is an ALLOWLIST, deliberately. A denylist of status-derived codes would be
 * fail-OPEN: any code not yet listed would pass its `detail` through verbatim, and
 * the backend is a separate repo, so nothing here enforces that coupling. That is a
 * live hazard, not a hypothetical one — health.py raises 503 with
 * detail={"error":"db_unavailable","message":str(e)}, which stringifies a raw
 * connection error (host, port, DSN) and would leak the moment anyone promotes it
 * to a named code, exactly as pro_required was promoted. Unknown codes must stay
 * opaque and fall through to the status-based messages below.
 */
/**
 * The ONLY origin a backend-supplied CTA link may resolve to. Compared with exact
 * origin equality (not a substring test) in withUpgradeUrl below, so a lookalike host
 * like evil-scholarfeed.org or scholarfeed.org.attacker.test cannot slip through.
 */
const SITE_ORIGIN = "https://www.scholarfeed.org";

const ACTIONABLE_PROBLEM_CODES = new Set([
  "pro_required",
  "quota_exceeded",
  "anon_daily_limit",
  // The shared anonymous budget (backend api/anon_budget.py): fixed, hand-written copy
  // saying the limit is shared by ALL anonymous callers, that the caller's own quota was
  // not charged, when to retry, and that a key is exempt. Without this entry the agent
  // got the generic "Rate limit exceeded" and none of that.
  "anon_capacity_exceeded",
  // watches.py raises 403 code="watch_limit" with user-facing copy ("Free accounts
  // can keep N watches..."). It was missing here, so create_watch's wall fell through
  // to the generic status copy and the agent lost the one message that says how to
  // proceed. Verified present in the backend: api/routers/watches.py.
  "watch_limit",
  // fetch_fulltext's batch wall: "`sections` is required when requesting more than
  // one paper ... name the sections you need, e.g. [\"method\", \"results\"]". That copy
  // is the ENTIRE remedy, and this client deliberately has no local guard for the rule
  // (a Zod refinement does not serialise into JSON Schema, so the model would meet an
  // invisible wall) — which makes surfacing the backend's own text load-bearing.
  //
  // As of 2026-09-07 prod sends this wall as code "validation_error", the GENERIC
  // bucket, so it does not match here. Its `detail` still reaches the agent, though:
  // since 2026-12-04 every 4xx's detail flows through the status-based path in
  // throwApiError (single-line, length-capped, see problemParts). `validation_error`
  // is deliberately NOT added to THIS set: membership here means "trusted verbatim,
  // including upgrade_url", which would be the fail-open pattern the note below
  // forbids for a catch-all code in a backend this repo does not own. Listed now so the
  // copy flows verbatim the moment the backend gives this wall its own code.
  "sections_required",
  // The two burst 429s (backend api/errors.py). The backend now writes their `detail`
  // itself: it says the limit is a short per-minute / in-flight BURST limit and NOT the
  // monthly quota, gives the wait, and for free callers names the Pro multiplier with a
  // pricing link (plus `upgrade_url`). Both were missing here, so the client replaced
  // that text with its own generic copy and dropped the link. Retry-After is appended
  // in buildApiError (see BURST_LIMIT_CODES). When the body carries no readable detail
  // these codes still fall through to the status-based copy in `case 429`.
  "rate_limited",
  "too_many_requests",
]);

/**
 * 429 codes that are short burst limits, not a quota. Their wait is the Retry-After
 * header (whole seconds), which the backend's detail may or may not repeat.
 */
const BURST_LIMIT_CODES = new Set(["rate_limited", "too_many_requests"]);

// NOTE: deliberately NOT a suffix rule (`code.endsWith("_limit")` etc.). A pattern
// match is fail-OPEN for exactly the reason the allowlist exists — it would auto-admit
// any future *_limit/*_exceeded code, including one whose detail carries internals.
// New codes get added here explicitly, after checking what the backend puts in detail.

/** The subset of the above that means "authenticated fine, but this needs Pro". */
const PRO_GATE_CODES = new Set(["pro_required"]);

/** The short machine code from an error body, for logs. Anything else is dropped. */
export function errorCode(body: string): string {
  try {
    const rec = JSON.parse(body) as Record<string, unknown> | null;
    const code = rec?.code ?? rec?.error;
    if (typeof code === "string" && /^[a-z0-9_]{1,48}$/i.test(code))
      return code;
  } catch {
    // Not JSON: nothing safe to log.
  }
  return "-";
}

/**
 * Surface a deliberate, user-facing error envelope from the backend.
 *
 * Two shapes count as deliberate:
 *
 *  1. `{ error, message }` — a raw JSONResponse business-rule wall, e.g. a
 *     quota/cap hit that carries an upgrade prompt ("Free tier includes 1
 *     watch. Pro lets you track more — scholarfeed.org/pricing").
 *  2. `{ code, detail }` — the backend's RFC-9457 problem+json envelope, which
 *     every `HTTPException` is re-rendered into: the raiser's `message` becomes
 *     `detail`. Without this case those gates (find_gaps' `pro_required`, and
 *     any future coded gate) went opaque, because the shape-1 keys are gone by
 *     the time the body reaches us.
 *
 * In both cases a machine code must accompany the human string — that pairing
 * is what marks an intentional, safe-to-show envelope. For shape 2 the code must
 * also be on the ACTIONABLE_PROBLEM_CODES allowlist. Plain or unstructured error
 * bodies, and any code we do not recognise, fall through to the generic
 * status-based messages, so we never leak internal error detail to the model.
 */
function structuredBackendMessage(body: string): string | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.error === "string" && typeof rec.message === "string") {
      return withUpgradeUrl(rec.message, rec.upgrade_url);
    }
    if (
      typeof rec.code === "string" &&
      typeof rec.detail === "string" &&
      ACTIONABLE_PROBLEM_CODES.has(rec.code)
    ) {
      // The monthly-quota wall may carry `buy_credits_url` as well. The backend usually
      // writes that link into `detail` already (withUpgradeUrl then adds nothing); the
      // field is the fallback for a detail that does not name it.
      return withUpgradeUrl(
        withUpgradeUrl(rec.detail, rec.upgrade_url),
        rec.buy_credits_url,
      );
    }
  } catch {
    // Body isn't JSON — fall through to the status-based messages.
  }
  return null;
}

/**
 * Append the backend's own CTA link to a wall message, as an absolute URL.
 *
 * Five backend sites send `upgrade_url` alongside the wall (public.py, auth.py,
 * alerts.py, billing.py, following.py) and it was being dropped on the floor, so the
 * agent got the explanation without the one thing it can act on. Most are RELATIVE
 * ("/pricing"), which is useless to a model with no origin — hence the absolute-ising.
 *
 * Only ever called on a body that already qualified as a deliberate wall above, so
 * this cannot promote an internal error envelope into user-facing copy.
 */
export function withUpgradeUrl(human: string, raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) return human;

  // Resolve against our own origin and then require that origin EXACTLY. The value
  // arrives in an HTTP response body and ends up in text the model relays to a user
  // as the next step to click, so an arbitrary absolute URL here is a phishing
  // vector — the same reason paper content gets fenced in this codebase. A substring
  // test (`/scholarfeed\.org/`) is not sufficient: evil-scholarfeed.org and
  // scholarfeed.org.attacker.test both contain it. new URL() + origin equality is
  // exact, and resolution makes the common relative case ("/pricing") absolute,
  // which a model with no origin cannot otherwise use.
  let url: string;
  try {
    const parsed = new URL(raw, SITE_ORIGIN);
    if (parsed.origin !== SITE_ORIGIN) return human;
    url = parsed.toString();
  } catch {
    return human; // unparseable — drop the CTA rather than emit garbage
  }

  // Skip when the copy already carries this link; several backend strings embed
  // their own, and a duplicate CTA reads as a formatting bug to the model.
  if (human.includes(url)) return human;
  return `${human} (${url})`;
}

/**
 * Does this 403 mean "no credentials were sent" rather than "not allowed"?
 *
 * FastAPI's `HTTPBearer(auto_error=True)` answers a MISSING Authorization
 * header with 403 "Not authenticated" — not 401 — so an unconfigured client
 * lands here, never in the 401 branch.
 *
 * Decided on the LOCAL FACT that we sent no key, not on the body text. Substring-
 * matching the raw body was a false-positive machine: a legitimately-keyed caller
 * hitting a 403 whose detail merely CONTAINS the phrase (e.g. "Repo owner is not
 * authenticated with GitHub") would be told its key was missing, paired with "do
 * not retry" — stranding a working client. The local fact is also strictly more
 * reliable: it covers a bare bodyless 403 or an HTML proxy/WAF page, where there
 * is no phrase to match at all.
 */
function isMissingCredentials(): boolean {
  return getApiKey() === null;
}

/**
 * Did the backend actually say "this needs Pro"?
 *
 * Only claim a Pro gate on the backend's own evidence — `code: "pro_required"` in
 * the problem+json envelope, or `error: "pro_required"` in the raw-JSONResponse
 * shape. Treating every keyed 403 as a Pro gate asserted "your key is valid" with
 * no evidence and sent the caller to a pricing page, which is wrong (and costly)
 * for a revoked key, an admin-only route, or a WAF block.
 */
function isProGate(body: string): boolean {
  if (!body) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return false;
    const rec = parsed as Record<string, unknown>;
    return (
      (typeof rec.code === "string" && PRO_GATE_CODES.has(rec.code)) ||
      (typeof rec.error === "string" && PRO_GATE_CODES.has(rec.error))
    );
  } catch {
    return false;
  }
}

/**
 * How the caller of THIS process supplies a key — the remedy differs per
 * transport, so a single "set SF_API_KEY" line would be wrong half the time.
 * An active creds context means we are the remote (Streamable HTTP) endpoint,
 * where each request carries its own key in the Authorization header and
 * SF_API_KEY must never be set server-side (it would leak across tenants).
 */
/**
 * The signup URL handed to the agent when a call fails for want of a key, tagged so
 * the resulting account can be attributed back to THIS moment.
 *
 * Why it is worth tagging: reaching an account-gated tool anonymously is the
 * highest-intent signal the product produces — measured 2026-09-04, 310 such calls
 * from 72 source IPs over 90 days, still firing — and until now it converted to
 * nothing measurable, because an anonymous MCP caller shares no identifier with any
 * account. `s` is the first 8 chars of the X-SF-Session id, and the backend already
 * stores the full value on every one of those calls in usage_events.session_id, so
 * `signup_attribution.mcp_session` joins the account back to the exact session.
 *
 * The session id is an opaque per-request (remote) or per-process (stdio) random
 * value carrying no user or environment identity, so exposing 8 chars of it in a URL
 * the user may paste anywhere leaks nothing. 8 hex chars is 4.3e9 of space against
 * ~11k anonymous sessions per quarter, so a collision is not a practical concern.
 */
function signupUrl(ref: string): string {
  // `tab=api-keys` lands the human on the key manager after the sign-in bounce, which is
  // the one thing the link asked them to fetch (they used to land on the Account tab).
  return `${SITE_ORIGIN}/settings?ref=${ref}&s=${getSessionId().replace(/-/g, "").slice(0, 8)}&tab=api-keys`;
}

/**
 * The walls that tell an ANONYMOUS caller to get a key. The backend's copy for these
 * stands on its own (stdio installs that never upgrade render it verbatim), but it
 * cannot say HOW the key gets attached, because that depends on a transport only this
 * client knows: stdio reads SF_API_KEY from its env block, the remote endpoint reads an
 * Authorization header per request. The old backend copy hardcoded "set SF_API_KEY",
 * which is wrong for every remote caller.
 */
const ANON_WALL_CODES = new Set([
  "quota_exceeded",
  "anon_daily_limit",
  "anon_capacity_exceeded",
]);

/**
 * How this caller signs in, which depends on what it is: the hosted Claude apps use the connector
 * settings, Claude Code uses /mcp, other remote clients send a header, stdio reads its env.
 */
type SignInRoute = "claude" | "claude-code" | "remote" | "stdio";

function signInRoute(): SignInRoute {
  const creds = getCurrentCreds();
  if (!creds) return "stdio";
  const family = clientFamily(creds.client);
  return family === "claude" || family === "claude-code" ? family : "remote";
}

/** The sentence appended to an anonymous quota wall. No links: the backend's copy carries one. */
function attachKeyHowTo(): string {
  switch (signInRoute()) {
    case "claude":
      return (
        "To use your account here, open Customize > Connectors in Claude, select Scholar Feed, " +
        "and choose Connect. If there is no Connect button, remove the connector and add it " +
        "again with OAuth sign-in."
      );
    case "claude-code":
      return (
        "To use your account here, run /mcp in Claude Code, select the Scholar Feed server and " +
        "sign in, or add the server with an `Authorization: Bearer sf_...` header."
      );
    case "remote":
      return (
        "When your user has the key, they add it to this connection as an " +
        "`Authorization: Bearer sf_...` header (in the connector or MCP client settings)."
      );
    case "stdio":
      return (
        "When your user has the key, they set SF_API_KEY to it in this MCP server's " +
        "`env` block and restart the server."
      );
  }
}

/** The transport-specific "how to attach the key" sentence for an anonymous wall, or null. */
function anonWallHowTo(body: string): string | null {
  if (!isMissingCredentials()) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.code !== "string" || !ANON_WALL_CODES.has(rec.code))
      return null;
    // quota_exceeded is also the signed-in wall (an account out of its month): only the
    // anonymous scope is fixed by getting a key.
    if (rec.code === "quota_exceeded" && rec.scope !== "anon") return null;
    return attachKeyHowTo();
  } catch {
    return null;
  }
}

/**
 * The sign-in guidance for a caller that sent NO credentials, or null when it has some.
 * For tools that need an account and want to refuse BEFORE a request (and before the
 * backend's 401, whose copy says the key is "invalid or revoked", which is wrong for a
 * caller that never had one).
 */
export function signInGuidance(): string | null {
  return isMissingCredentials() ? missingKeyRemedy() : null;
}

/**
 * True for a process that has its own API key and no per-request context: the stdio
 * transport. The remote transports are stateless and a Workers isolate is shared between
 * callers, so anything counted per process is only sound here.
 */
export function isSignedInStdio(): boolean {
  return !getCurrentCreds() && getApiKey() !== null;
}

/** Opens every sign-in message. The request log also reads it to label the outcome. */
export const SIGN_IN_PREFIX = "This tool needs a Scholar Feed account";

const REMOTE_MCP_URL = "https://mcp.scholarfeed.org/mcp";

function missingKeyRemedy(): string {
  const url = signupUrl("mcp403");
  switch (signInRoute()) {
    case "claude":
      // Menu names are from claude.com/docs/connectors. A connector added without sign-in shows
      // no Connect button, and its sign-in setting cannot be edited, hence the second paragraph.
      return [
        `${SIGN_IN_PREFIX}, and this connection is not signed in, so it did not run.`,
        "To sign in, open Customize > Connectors in Claude, select Scholar Feed, and choose Connect. Sign in with Google or email. An account is free.",
        `If there is no Connect button, open the connector's three-dot menu and choose Remove. Then add it again as a custom connector with the URL ${REMOTE_MCP_URL} and choose OAuth for sign-in.`,
        `No account yet? You can create one at ${url}`,
        "Do not retry this tool until sign-in is done.",
      ].join("\n\n");
    case "claude-code":
      return [
        `${SIGN_IN_PREFIX}, and this connection is not signed in, so it did not run.`,
        `To sign in, run /mcp in Claude Code, select the Scholar Feed server, and sign in. If there is no sign-in option, get an API key at ${url} and add the server again with --header "Authorization: Bearer sf_..."`,
        "Do not retry this tool until sign-in is done.",
      ].join("\n\n");
    case "remote":
      return [
        `${SIGN_IN_PREFIX}, and this request had no API key or sign-in, so it did not run.`,
        `Get an API key at ${url} and add the header \`Authorization: Bearer sf_...\` to the Scholar Feed server in your MCP client settings. If your client supports OAuth sign-in for MCP servers, you can use that instead.`,
        "Do not retry this tool until sign-in is done.",
      ].join("\n\n");
    case "stdio":
      return [
        `${SIGN_IN_PREFIX}, and no API key is set, so it did not run.`,
        `Get an API key at ${url} and set SF_API_KEY to it in the \`env\` block of this server in your MCP config. Then restart the server.`,
        "Do not retry this tool until the key is set.",
      ].join("\n\n");
  }
}

/**
 * The signup URL for the FREE-surface affordance (`_affordances.ts`), or null when
 * this caller must not be shown one. Tagged `ref=mcpfree` so `signup_attribution`
 * separates "converted after being nudged while using the free tools" from
 * `mcp403` ("converted after hitting a gate") — two different funnel stages that
 * would otherwise be one indistinguishable bucket.
 *
 * Returns null in two cases, and BOTH are load-bearing:
 *
 *  1. **The caller already has a key.** Nudging an authenticated user to sign up is
 *     noise in a payload an agent has to read.
 *  2. **The remote transport** (`getCurrentCreds()` is defined only under the HTTP
 *     path's AsyncLocalStorage). Remote is stateless — a fresh session id per
 *     request — so there is no per-user counter to hang a "you have used this a
 *     while" nudge on, and a Workers isolate is SHARED between callers, so any
 *     module-level counter there would mix strangers together and fire on the
 *     wrong request. stdio is one process per user, which is what makes the
 *     counter in `_affordances.ts` sound. Measured 2026-09-05: stdio carries 75%
 *     of the calls from anonymous repeat users, so this covers most of the volume
 *     while staying correct; the 68 remote-only repeat IPs need a backend-side
 *     mechanism and are deliberately out of scope here.
 */
export function freeSurfaceSignupUrl(): string | null {
  if (getCurrentCreds()) return null;
  if (getApiKey()) return null;
  return signupUrl("mcpfree");
}

/**
 * Longest backend `detail` we will relay. Backend copy is a sentence or two; anything
 * longer is not for an agent's context window.
 */
const MAX_DETAIL_CHARS = 300;

/** Collapse whitespace to one line and cap the length. */
function oneLine(raw: string, max = MAX_DETAIL_CHARS): string {
  const t = raw.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * A server-side (>= 500) `detail` we are willing to relay.
 *
 * Fail-closed on purpose. The backend's own 5xx strings are short fixed sentences
 * ("Search query failed", "Embedding service unavailable, try mode=keyword"), but this
 * repo does not own the backend and a 5xx is exactly where an exception message, a DSN
 * or a stringified dict (health.py's 503 detail is `{"error":..,"message":str(e)}`)
 * would surface. So BOTH must hold: the envelope carries the backend's generic
 * `internal_error` code (a coded 5xx like `db_unavailable` stays opaque, as the
 * allowlist above intends) AND the text is a plain sentence — letters, spaces and a
 * little punctuation. No digits, colons, slashes, `@` or brackets means no host:port,
 * URL, DSN, path or serialised object can ride through.
 */
function relayableServerDetail(code: unknown, detail: string): boolean {
  return (
    code === "internal_error" &&
    detail.length <= 200 &&
    /^[A-Za-z][A-Za-z ,.'=_-]*$/.test(detail)
  );
}

/** One FastAPI validation error -> "query.limit: Input should be >= 1". */
function fieldError(entry: unknown): string | null {
  if (entry === null || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.msg !== "string") return null;
  const path = Array.isArray(rec.loc)
    ? rec.loc
        .filter((p) => typeof p === "string" || typeof p === "number")
        .filter((p) => p !== "query" && p !== "body" && p !== "path")
        .join(".")
    : "";
  return `${path || "request"}: ${oneLine(rec.msg, 120)}`;
}

interface ProblemParts {
  /** The envelope's stable machine code (`rate_limited`, `not_found`, ...), if any. */
  code: string | null;
  /** The explanation to show after "(HTTP n)", already one-line and capped. */
  text: string | null;
  /** Only for server errors: the id support can look up. */
  requestId: string | null;
}

/**
 * Pull the backend's explanation out of an RFC-9457 problem+json body, for the
 * status-based messages (everything that is not a deliberate wall — see
 * structuredBackendMessage for those).
 *
 *  - 4xx: `detail` is hand-written by the route ("Paper not found: 9999.99999",
 *    "Invalid cursor format", "direction must be 'citing' ... or 'cited_by'"). That is
 *    precisely what an agent needs to fix its call, and "API request failed (HTTP 404)"
 *    threw it away. A FastAPI schema failure (422) says only "Request validation
 *    failed." in `detail`; the actionable part is `errors[]`, rendered as `loc: msg`
 *    (never `input`/`ctx`, which echo caller data).
 *  - 5xx: see relayableServerDetail. Otherwise opaque.
 *  - Non-JSON bodies (a Cloudflare/Heroku HTML page) yield nothing.
 */
function problemParts(status: number, body: string): ProblemParts {
  const none: ProblemParts = { code: null, text: null, requestId: null };
  if (!body) return none;
  let rec: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return none;
    rec = parsed as Record<string, unknown>;
  } catch {
    return none;
  }

  const pieces: string[] = [];
  if (typeof rec.detail === "string") {
    const detail = oneLine(rec.detail);
    const stringifiedContainer = /^[{[]/.test(detail);
    const ok =
      detail.length > 0 &&
      !stringifiedContainer &&
      (status < 500 || relayableServerDetail(rec.code, detail));
    if (ok) pieces.push(detail);
  }
  if (status < 500 && Array.isArray(rec.errors)) {
    const fields = rec.errors
      .map(fieldError)
      .filter((f): f is string => f !== null)
      .slice(0, 5);
    if (fields.length > 0) {
      // "Request validation failed." adds nothing once the fields are named.
      if (
        pieces.length === 1 &&
        /^request validation failed\.?$/i.test(pieces[0])
      ) {
        pieces.length = 0;
      }
      pieces.push(...fields);
    }
  }

  const rid =
    typeof rec.request_id === "string" && /^[\w-]{1,64}$/.test(rec.request_id)
      ? rec.request_id
      : null;
  return {
    code: typeof rec.code === "string" ? rec.code : null,
    text: pieces.length > 0 ? pieces.join("; ") : null,
    requestId: status >= 500 ? rid : null,
  };
}

/** Whose quota a 429 is about ("anon", "account", "guest"), or null. */
function problemScope(body: string): unknown {
  try {
    return (JSON.parse(body) as { scope?: unknown } | null)?.scope ?? null;
  } catch {
    return null;
  }
}

/** Retry-After as whole seconds (1..3600), or null when absent/unusable. */
function retryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 3600 ? n : null;
}

/**
 * "Retry after about Ns." for a burst-limit 429, or null. Only for BURST_LIMIT_CODES: a
 * quota wall's Retry-After is the seconds to the month's reset (out of range, ignored),
 * and the anonymous walls carry their own wait in the copy. Skipped when the backend's
 * text already states that same number of seconds, so the wait is never printed twice.
 */
function burstRetryHint(
  response: Response,
  body: string,
  message: string,
): string | null {
  if (response.status !== 429) return null;
  const code = problemParts(429, body).code;
  if (code === null || !BURST_LIMIT_CODES.has(code)) return null;
  const wait = retryAfterSeconds(response);
  if (wait === null) return null;
  const alreadyStated = new RegExp(
    `\\b${wait}\\s*(s|sec|secs|seconds?)\\b`,
    "i",
  );
  if (alreadyStated.test(message)) return null;
  return `Retry after about ${wait}s.`;
}

class ScholarFeedClient {
  /**
   * GET with flat query params. Throws Error on non-2xx response or timeout.
   */
  async get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const search =
      params && Object.keys(params).length > 0
        ? new URLSearchParams(params)
        : undefined;
    return this.getWithParams<T>(path, search);
  }

  /**
   * GET allowing repeated / array-valued query params
   * (e.g. ?arxiv_ids[]=A&arxiv_ids[]=B). Shares auth, timeout, and error
   * handling with get() — callers that need repeated params build a
   * URLSearchParams and pass it here instead of re-implementing fetch.
   */
  async getWithParams<T>(path: string, search?: URLSearchParams): Promise<T> {
    let url = `${getBaseUrl()}${path}`;
    if (search && [...search].length > 0) {
      url = `${url}?${search.toString()}`;
    }

    const response = await this.getRetryingOnce(url, {
      method: "GET",
      headers: requestHeaders({ Accept: "application/json" }),
    });

    if (!response.ok) {
      await this.throwApiError(response);
    }

    return this.parseJson<T>(await response.text(), response.status);
  }

  /**
   * Make a POST request to the Scholar Feed API.
   * Throws Error on non-2xx response or timeout.
   */
  async post<T>(path: string, body: unknown): Promise<T> {
    const response = await this.fetchWithTimeout(`${getBaseUrl()}${path}`, {
      method: "POST",
      headers: requestHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await this.throwApiError(response);
    }

    return this.parseJson<T>(await response.text(), response.status);
  }

  /** Make a PUT request (full replace / upsert). Throws on non-2xx / timeout. */
  async put<T>(path: string, body: unknown): Promise<T> {
    const response = await this.fetchWithTimeout(`${getBaseUrl()}${path}`, {
      method: "PUT",
      headers: requestHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await this.throwApiError(response);
    }

    return this.parseJson<T>(await response.text(), response.status);
  }

  /** Make a PATCH request (partial update). Throws on non-2xx / timeout. */
  async patch<T>(path: string, body: unknown): Promise<T> {
    const response = await this.fetchWithTimeout(`${getBaseUrl()}${path}`, {
      method: "PATCH",
      headers: requestHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await this.throwApiError(response);
    }

    return this.parseJson<T>(await response.text(), response.status);
  }

  /**
   * Make a DELETE request to the Scholar Feed API.
   * Returns null for a 204 No Content (the common case for membership-removal),
   * else the parsed JSON body. Throws Error on non-2xx response or timeout.
   */
  async del<T>(path: string): Promise<T | null> {
    const response = await this.fetchWithTimeout(`${getBaseUrl()}${path}`, {
      method: "DELETE",
      headers: requestHeaders({ Accept: "application/json" }),
    });

    if (!response.ok) {
      await this.throwApiError(response);
    }

    if (response.status === 204) return null;
    const body = await response.text();
    return body ? this.parseJson<T>(body, response.status) : null;
  }

  /**
   * Parse a 2xx body as JSON, defensively. A successful status with a non-JSON
   * body — a proxy/CDN HTML interstitial (Heroku "Application error", a 502 page),
   * a truncated body, or a 200 wrapping an upstream error page — would otherwise
   * throw an opaque `SyntaxError: Unexpected token '<'…` whose message carries a
   * RAW UPSTREAM FRAGMENT straight to the model (it bypasses throwApiError, which
   * only runs on non-2xx). Turn it into a clean, sanitized error; log the body to
   * stderr only, never to the returned message.
   */
  private parseJson<T>(body: string, status: number): T {
    try {
      return JSON.parse(body) as T;
    } catch {
      console.error(
        `[client] non-JSON ${status} response body:`,
        body.slice(0, 500),
      );
      throw new Error(
        `The Scholar Feed API returned an unreadable (non-JSON) response (HTTP ${status}). ` +
          "This is usually a transient upstream or proxy error — try again shortly.",
      );
    }
  }

  /**
   * A read that failed because the server was busy or restarting gets one more try. The usual
   * case is a search on a cold cache: the first try times out after 10 to 12 s and the next one
   * takes about 1 s. A first try slower than RETRY_IF_WITHIN_MS is not repeated, because the
   * assistant's own time limit on the tool call is near.
   */
  private async getRetryingOnce(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const started = Date.now();
    const first = await this.fetchWithTimeout(url, init);
    if (
      !BUSY_STATUSES.has(first.status) ||
      Date.now() - started > RETRY_IF_WITHIN_MS
    ) {
      return first;
    }
    const waitSeconds = Math.min(retryAfterSeconds(first) ?? 1, 3);
    console.error(`[client] ${first.status}, retrying once`);
    await first.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
    return this.fetchWithTimeout(url, init);
  }

  /**
   * fetch() wrapper that enforces a request timeout via AbortSignal.timeout.
   * An unbounded fetch can hang a tool call forever if the backend stalls;
   * the timeout turns that into a clear, actionable error instead.
   */
  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const timeoutMs = getTimeoutMs();
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // AbortSignal.timeout fires a "TimeoutError"; a manual abort is "AbortError".
      if (
        err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError")
      ) {
        throw new Error(
          `Request timed out after ${Math.round(timeoutMs / 1000)}s — the Scholar Feed API did not respond. ` +
            "Raise the limit with SF_API_TIMEOUT_MS if needed.",
        );
      }
      // Any other fetch failure (DNS, ECONNREFUSED, TLS, undici "fetch failed")
      // must not surface raw: the error — and especially `err.cause` — can
      // disclose the backend hostname / resolved IP / port (e.g.
      // "getaddrinfo ENOTFOUND <host>", "connect ECONNREFUSED <ip:port>") to the
      // model. Log the raw error to stderr only and throw a sanitized message.
      console.error(
        "[client] network error reaching the Scholar Feed API:",
        err,
      );
      throw new Error(
        "Could not reach the Scholar Feed API (a transient network or upstream " +
          "error). Please try again shortly.",
      );
    }
  }

  /**
   * Map HTTP error responses to actionable error messages.
   * Logs status and error code to stderr; throws a clean message.
   */
  private async throwApiError(response: Response): Promise<never> {
    const body = await response.text();
    try {
      return this.buildApiError(response, body);
    } catch (err) {
      if (err instanceof Error && [402, 403, 429].includes(response.status)) {
        err.message = withoutPlanOffer(err.message, body);
      }
      // Tag the error with the HTTP status WITHOUT touching its message, so a caller that must
      // branch on "was this a 404" (the v4 read tool's fallback) does not have to parse prose.
      if (err instanceof Error) {
        (err as Error & { status?: number }).status = response.status;
      }
      throw err;
    }
  }

  private buildApiError(response: Response, body: string): never {
    // Status and error code only: bodies can carry paper ids, request ids and session fragments.
    console.error(
      `[client] API error ${response.status} code=${errorCode(body)}`,
    );

    if (response.status === 429 && problemScope(body) === "guest") {
      getCurrentCreds()?.guest?.limitReached();
    }

    // A deliberate envelope ({ error, message } or a coded problem+json detail —
    // e.g. a quota/cap wall with an upgrade prompt) wins over the generic
    // status-based copy below.
    const structured = structuredBackendMessage(body);
    if (structured) {
      const howTo = anonWallHowTo(body);
      const retry = burstRetryHint(response, body, structured);
      const parts = [structured, retry, howTo].filter(
        (p): p is string => p !== null,
      );
      throw new Error(parts.join(" "));
    }

    switch (response.status) {
      case 401:
        // No key was sent, so "invalid or revoked" would be false.
        if (isMissingCredentials()) throw new Error(missingKeyRemedy());
        throw new Error(
          "Authentication failed: your SF_API_KEY is invalid or has been revoked. " +
            "Check your key at https://www.scholarfeed.org/settings",
        );
      case 403:
        // Two very different 403s, and an agent must be able to tell them apart:
        // no credentials sent at all (fix = set a key) vs a valid key that lacks
        // Pro (fix = upgrade, or fall back to a free tool). The old single copy
        // ("You may need a valid API key") named neither, and its "may" invited
        // a retry that cannot succeed.
        if (isMissingCredentials()) {
          throw new Error(missingKeyRemedy());
        }
        if (isProGate(body)) {
          throw new Error(
            "This feature requires a Scholar Feed Pro plan. Start a free trial or " +
              "upgrade at https://www.scholarfeed.org/pricing. In the meantime, " +
              (isV4Only()
                ? "search / read / prior_art work without Pro."
                : "search_papers / get_paper / get_citations / check_drift work without Pro."),
          );
        }
        // A key WAS sent and the backend did not say "pro_required". We cannot tell
        // why from here — a revoked key, an admin-only route, or a Cloudflare WAF
        // block all land in this branch — so do not assert that the key is valid and
        // do not send the caller to a pricing page for a problem money cannot fix.
        throw new Error(
          "Request forbidden (HTTP 403). A key was sent, so this is not a missing-key " +
            "error: the key may be revoked, the endpoint may require a plan or role your " +
            "account lacks, or an edge/WAF rule may have blocked the request. Check the " +
            "key at https://www.scholarfeed.org/settings; retrying unchanged will not help.",
        );
      case 429: {
        const wait = retryAfterSeconds(response);
        const waitCopy = wait !== null ? ` Retry after about ${wait}s.` : "";
        if (isMissingCredentials()) {
          if (problemParts(429, body).code === "rate_limited") {
            // slowapi's per-minute window. The limit is the same number with or without a
            // key (it is keyed per caller, not per tier), so "add an API key for higher
            // limits" was false here and sent the user to sign up for something that
            // would not help. Say what will.
            throw new Error(
              "Rate limit exceeded: this endpoint allows a limited number of calls per " +
                "minute, and the limit is the same with or without an API key, so " +
                `signing up will not lift it. Wait for the window to reset and retry.${waitCopy}`,
            );
          }
          // Any other anonymous 429 (the browse cap, a proxy page): cause unknown from
          // here. Offer the key as a separate quota, tagged so a signup it drives is
          // attributable, and keep the human in the loop.
          throw new Error(
            `Rate limit exceeded.${waitCopy} Anonymous callers share limits; a free ` +
              `API key is counted separately. If that is useful to your user they can ` +
              `create one at ${signupUrl("mcpwall")} (do not sign up on their behalf).`,
          );
        }
        // A key WAS sent, so "add an API key" is both wrong and unactionable. Which
        // 429 is it? The backend (api/errors.py) emits three that reach this branch:
        // `rate_limited` (slowapi's per-minute window), `too_many_requests` (the
        // per-account in-flight cap, "Too many concurrent requests") and, for anonymous
        // callers only, `anon_daily_limit`. A monthly or burst WALL arrives as the
        // allowlisted `quota_exceeded` envelope and never gets here. So claim "per-minute"
        // ONLY for `rate_limited`; anything else gets neutral copy plus the backend's text.
        const problem = problemParts(429, body);
        if (problem.code === "rate_limited") {
          const limit = problem.text
            ?.replace(/^rate limit exceeded:?\s*/i, "")
            .trim();
          throw new Error(
            `Rate limit exceeded${limit ? ` (${limit})` : ""}. Your API key was already sent, ` +
              "so a different key will not help: this is a per-minute limit on this " +
              `endpoint. Wait for the window to reset and retry.${waitCopy}`,
          );
        }
        throw new Error(
          `Too many requests (HTTP 429)${problem.text ? `: ${problem.text}` : ""}. ` +
            "Your API key was already sent, so adding one will not help. Retry shortly " +
            `and avoid issuing calls in parallel.${waitCopy}`,
        );
      }
      default: {
        // Relay the backend's own explanation where it is safe to (see problemParts);
        // an HTML error page, an unknown 5xx code or a non-JSON body stays opaque.
        const { text, requestId } = problemParts(response.status, body);
        const rid = requestId ? ` [request_id ${requestId}]` : "";
        const hint =
          response.status >= 500
            ? " Server-side error; retrying may help."
            : "";
        throw new Error(
          `API request failed (HTTP ${response.status})${text ? `: ${text}` : ""}${hint}${rid}`,
        );
      }
    }
  }
}

/** The HTTP status of an error thrown by the client, or undefined (network error, timeout, ...). */
export function httpStatusOf(err: unknown): number | undefined {
  if (err instanceof Error) {
    const status = (err as Error & { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

export const client = new ScholarFeedClient();

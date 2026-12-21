/**
 * One stderr line per JSON-RPC request on the remote server:
 *
 *   [mcp] method=tools/call tool=list_library signed_in=no client=claude outcome=sign_in_required http=200
 *
 * PRIVACY: every value written here comes from a fixed set or is an HTTP status. Arguments, query
 * text, tokens, request ids, session ids, IPs and raw client strings are never read into a line.
 * A method or tool name outside the known lists is written as "other" / "unknown".
 *
 * `signed_in` means a credential was resolved for the request (an sf_ key or a verified OAuth
 * token). An sf_ key is not checked here, so a revoked one still reads "yes".
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */

import { SIGN_IN_PREFIX } from "../client.js";
import { ACCOUNT_TOOLS, PUBLIC_TOOLS } from "../tools/_access.js";
import { clientFamily } from "./client-family.js";

const METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
  "server/discover",
]);

/** Lines per HTTP request. A public endpoint must not let one batch flood the journal. */
const MAX_LINES = 50;

/** Outcomes the entry points set when they answer before the MCP server does. */
export type EarlyOutcome =
  | "sign_in_challenge"
  | "invalid_token"
  | "not_configured"
  | "server_error";

interface Entry {
  id: unknown;
  method: string;
  tool: string;
  client: string;
  outcome?: string;
}

export interface RequestLog {
  /** Watch a transport's replies so each request gets its own outcome. */
  observe(transport: { send: (...args: never[]) => Promise<void> }): void;
  /** Write the lines. Safe to call more than once; only the first call writes. */
  flush(signedIn: boolean, httpStatus: number, early?: EarlyOutcome): void;
}

function replyOutcome(reply: {
  error?: unknown;
  result?: { isError?: unknown; content?: Array<{ text?: unknown }> };
}): string {
  if (reply.error !== undefined) return "rpc_error";
  if (reply.result?.isError !== true) return "ok";
  const text = reply.result.content?.[0]?.text;
  return typeof text === "string" && text.includes(SIGN_IN_PREFIX)
    ? "sign_in_required"
    : "tool_error";
}

export function startRequestLog(
  body: unknown,
  userAgent: string | null | undefined,
): RequestLog {
  const entries: Entry[] = [];
  for (const message of Array.isArray(body) ? body : [body]) {
    if (entries.length >= MAX_LINES) break;
    const { id, method, params } = (message ?? {}) as {
      id?: unknown;
      method?: unknown;
      params?: { name?: unknown; clientInfo?: { name?: unknown } };
    };
    // Notifications (no id) and client-to-server replies (no method) are not requests.
    if (id === undefined || typeof method !== "string") continue;
    const name = method === "tools/call" ? params?.name : undefined;
    const announced =
      method === "initialize" ? params?.clientInfo?.name : undefined;
    const fromInfo = clientFamily(announced);
    entries.push({
      id,
      method: METHODS.has(method) ? method : "other",
      tool:
        method !== "tools/call"
          ? "-"
          : typeof name === "string" &&
              (ACCOUNT_TOOLS.has(name) || PUBLIC_TOOLS.has(name))
            ? name
            : "unknown",
      client:
        fromInfo === "unknown" || fromInfo === "other"
          ? clientFamily(userAgent)
          : fromInfo,
    });
  }

  let written = false;
  return {
    observe(transport) {
      const send = transport.send.bind(transport) as (
        ...args: unknown[]
      ) => Promise<void>;
      transport.send = ((message: unknown, ...rest: unknown[]) => {
        const reply = message as Parameters<typeof replyOutcome>[0] & {
          id?: unknown;
          method?: unknown;
        };
        if (reply.method === undefined) {
          const entry = entries.find((e) => e.id === reply.id);
          if (entry) entry.outcome = replyOutcome(reply);
        }
        return send(message, ...rest);
      }) as typeof transport.send;
    },
    flush(signedIn, httpStatus, early) {
      if (written) return;
      written = true;
      for (const e of entries) {
        const outcome =
          early ??
          e.outcome ??
          (httpStatus >= 400 ? "rejected" : "no_response");
        console.error(
          `[mcp] method=${e.method} tool=${e.tool} signed_in=${signedIn ? "yes" : "no"} ` +
            `client=${e.client} outcome=${outcome} http=${httpStatus}`,
        );
      }
    },
  };
}

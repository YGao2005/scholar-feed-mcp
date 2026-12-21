/**
 * Lazy sign-in (SF_MCP_LAZY_SIGNIN, default off), shared by both remote entry points.
 *
 * When on, a `tools/call` for an account tool that arrives with no bearer token is refused at the
 * HTTP layer with 401 + WWW-Authenticate, which is the signal an MCP client needs to start OAuth
 * (a 200 tool error is not). initialize, tools/list and public tools stay anonymous.
 */

import { signInGuidance } from "../client.js";
import { ACCOUNT_TOOLS } from "../tools/_access.js";
import { runWithCreds, type RequestCreds } from "./credentials.js";

export function lazySignInEnabled(): boolean {
  const raw = (process.env.SF_MCP_LAZY_SIGNIN ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export interface SignInChallenge {
  id: string | number | null;
  /** For clients that show the 401 body instead of starting OAuth. */
  message: string;
}

/**
 * The refusal for this request, or null to serve it normally. A request that presented any bearer
 * token is never challenged here: a bad token is already refused by resolveRequestCreds, and a
 * good one must not be sent round the sign-in loop again.
 */
export function signInChallenge(
  authHeader: string | undefined,
  body: unknown,
  creds: RequestCreds,
): SignInChallenge | null {
  if (/^Bearer\s+\S/i.test(authHeader ?? "")) return null;
  for (const message of Array.isArray(body) ? body : [body]) {
    const { id, method, params } = (message ?? {}) as {
      id?: unknown;
      method?: unknown;
      params?: { name?: unknown };
    };
    if (method !== "tools/call" || typeof params?.name !== "string") continue;
    if (!ACCOUNT_TOOLS.has(params.name)) continue;
    return {
      id: typeof id === "string" || typeof id === "number" ? id : null,
      message:
        runWithCreds(creds, () => signInGuidance()) ??
        "Authentication required.",
    };
  }
  return null;
}

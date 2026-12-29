/**
 * Guest calls: let people try the public tools from Claude before they sign in.
 *
 * The Claude apps call us from a few addresses that all their users share, so the backend's
 * per-IP anonymous quota is one quota for everybody. When SF_MCP_GUEST_KEY is set, a tokenless
 * public-tool call from those addresses runs on that key instead: a dedicated Scholar Feed
 * account that owns nothing. SF_MCP_GUEST_DAILY_CALLS bounds what guests can use per UTC day;
 * after that the call gets the sign-in challenge, so the person sees a Connect button.
 *
 * Needs lazy sign-in (lazy-signin.ts), which answers the challenge and has already refused
 * account tools by the time this runs. Off by default.
 */

import { BlockList, isIPv4 } from "node:net";
import { PUBLIC_TOOLS } from "../tools/_access.js";

const DEFAULT_DAILY_CALLS = 2000;

// https://platform.claude.com/docs/en/api/ip-addresses (outbound)
const claudeAddresses = new BlockList();
claudeAddresses.addSubnet("160.79.104.0", 21);
claudeAddresses.addSubnet("153.61.208.0", 20);

export interface GuestAccess {
  key: string;
  /** Count one call. False when today's allowance is used up. */
  spend(): boolean;
}

/** Guest access as configured in the environment, or null when it is off. */
export function guestAccessFromEnv(
  now: () => number = Date.now,
): GuestAccess | null {
  const key = process.env.SF_MCP_GUEST_KEY?.trim();
  if (!key) return null;
  const configured = Number(process.env.SF_MCP_GUEST_DAILY_CALLS);
  const limit =
    Number.isInteger(configured) && configured > 0
      ? configured
      : DEFAULT_DAILY_CALLS;
  let day = -1;
  let used = 0;
  return {
    key,
    spend() {
      const today = Math.floor(now() / 86_400_000);
      if (today !== day) [day, used] = [today, 0];
      if (used >= limit) return false;
      used += 1;
      return true;
    },
  };
}

/** Is this one tokenless call to a public tool, made by a Claude app? */
export function isGuestCall(
  authHeader: string | undefined,
  clientIp: string | null,
  body: unknown,
): boolean {
  if (authHeader || !clientIp || !isIPv4(clientIp)) return false;
  if (!claudeAddresses.check(clientIp)) return false;
  const { method, params } = (body ?? {}) as {
    method?: unknown;
    params?: { name?: unknown };
  };
  return (
    method === "tools/call" &&
    typeof params?.name === "string" &&
    PUBLIC_TOOLS.has(params.name)
  );
}

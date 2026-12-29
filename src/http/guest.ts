/**
 * Guests: people in the Claude apps or ChatGPT who have not signed in.
 *
 * With lazy sign-in on (lazy-signin.ts) a guest can search, and any other tool gets the sign-in
 * challenge, which shows a sign-in button. The guest access level belongs to the backend: we
 * vouch for a guest with our own server credential (client.ts, X-SF-Guest with X-Proxy-Secret),
 * and it enforces search-only and counts one daily total for all guests. Once it says that total
 * is spent, searches get the challenge too, until the next UTC day.
 *
 * Guests share a total because they cannot be told apart: they arrive from the app's own addresses,
 * and neither app documents a user id we can rely on.
 */

import { BlockList, isIPv4 } from "node:net";
import { GUEST_TOOLS, PUBLIC_TOOLS } from "../tools/_access.js";
import { isChatGptAddress } from "./chatgpt.js";

// https://platform.claude.com/docs/en/api/ip-addresses (outbound)
const claudeAddresses = new BlockList();
claudeAddresses.addSubnet("160.79.104.0", 21);
claudeAddresses.addSubnet("153.61.208.0", 20);

export interface GuestAccess {
  /** May this tool run without an account right now? */
  allows(tool: string): boolean;
  /** The backend refused a guest because today's total is spent. */
  limitReached(): void;
}

export function createGuestAccess(now: () => number = Date.now): GuestAccess {
  const today = () => Math.floor(now() / 86_400_000);
  let spentDay = -1;
  return {
    allows: (tool) => GUEST_TOOLS.has(tool) && today() !== spentDay,
    limitReached: () => {
      spentDay = today();
    },
  };
}

/** The public tool a Claude app or ChatGPT calls without a token in this request, or null. */
export function guestTool(
  authHeader: string | undefined,
  clientIp: string | null,
  body: unknown,
): string | null {
  if (authHeader || !clientIp || !isIPv4(clientIp)) return null;
  if (!claudeAddresses.check(clientIp) && !isChatGptAddress(clientIp)) {
    return null;
  }
  const { method, params } = (body ?? {}) as {
    method?: unknown;
    params?: { name?: unknown };
  };
  const tool = method === "tools/call" ? params?.name : undefined;
  return typeof tool === "string" && PUBLIC_TOOLS.has(tool) ? tool : null;
}

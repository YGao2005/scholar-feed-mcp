/**
 * ChatGPT's side of guest access (guest.ts) and lazy sign-in (lazy-signin.ts).
 *
 * ChatGPT differs from the Claude apps in two ways. Its outbound addresses change, and OpenAI asks
 * servers to fetch the list regularly. And it shows its sign-in button only when each tool declares
 * `securitySchemes` and the refusal is a tool result carrying `mcp/www_authenticate`; a plain 401
 * is not enough. https://developers.openai.com/apps-sdk/build/auth
 */

import { BlockList, isIPv4 } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GUEST_TOOLS } from "../tools/_access.js";
import { clientFamily } from "./client-family.js";
import { bearerChallenge, SUPPORTED_SCOPES } from "./oauth/metadata.js";

const ADDRESS_LIST_URL = "https://openai.com/chatgpt-connectors.json";
const REFRESH_MS = 60 * 60 * 1000;

let addresses = new BlockList();

/** Replace the address list with OpenAI's current one. On any failure the last good list stays. */
export async function refreshChatGptAddresses(
  fetchList: typeof fetch = fetch,
): Promise<void> {
  try {
    const res = await fetchList(ADDRESS_LIST_URL, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { prefixes } = (await res.json()) as {
      prefixes: Array<{ ipv4Prefix?: string }>;
    };
    const next = new BlockList();
    let added = 0;
    for (const { ipv4Prefix } of prefixes) {
      if (!ipv4Prefix) continue;
      const [net, bits] = ipv4Prefix.split("/");
      next.addSubnet(net, Number(bits));
      added++;
    }
    if (added === 0) throw new Error("empty list");
    addresses = next;
  } catch (err) {
    console.error(
      `[chatgpt] address list not refreshed: ${err instanceof Error ? err.message : "unknown error"}`,
    );
  }
}

/** Load the list now and every hour. Until it loads, ChatGPT callers are ordinary anonymous ones. */
export function keepChatGptAddressesFresh(): void {
  void refreshChatGptAddresses();
  setInterval(() => void refreshChatGptAddresses(), REFRESH_MS).unref();
}

export function isChatGptAddress(ip: string | null): boolean {
  return ip !== null && isIPv4(ip) && addresses.check(ip);
}

/** Decides only the format of our replies, so a User-Agent is enough. It grants nothing. */
export function speaksChatGpt(caller: {
  clientIp: string | null;
  client?: string | null;
}): boolean {
  return (
    clientFamily(caller.client) === "chatgpt" ||
    isChatGptAddress(caller.clientIp)
  );
}

/** Declare, on every tool registered after this call, whether it runs without an account. */
export function declareSignIn(server: McpServer): void {
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  const oauth = { type: "oauth2", scopes: [...SUPPORTED_SCOPES] };
  server.registerTool = ((
    name: string,
    config: { _meta?: object },
    handler: unknown,
  ) =>
    register(
      name,
      {
        ...config,
        _meta: {
          ...config._meta,
          securitySchemes: GUEST_TOOLS.has(name)
            ? [{ type: "noauth" }, oauth]
            : [oauth],
        },
      },
      handler,
    )) as McpServer["registerTool"];
}

const SIGN_IN_MESSAGE =
  "This needs a free Scholar Feed account, so it did not run. Sign in to continue.";

/** The refusal that makes ChatGPT show its sign-in button. */
export function chatGptSignInReply(id: string | number | null): object {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: SIGN_IN_MESSAGE }],
      isError: true,
      _meta: {
        "mcp/www_authenticate": [
          `${bearerChallenge()}, error="insufficient_scope", ` +
            `error_description="Sign in to Scholar Feed to continue"`,
        ],
      },
    },
  };
}

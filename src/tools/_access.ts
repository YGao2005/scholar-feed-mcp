/**
 * Which tools need a Scholar Feed account, and what a caller without one is told.
 *
 * Every registered tool is in exactly one of the two lists (asserted in signin.test.ts), so a new
 * tool has to be classified here. The lists are also the allowlist for tool names in the request
 * log: a name a caller made up is never written out.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SIGN_IN_PREFIX, signInGuidance } from "../client.js";

export const ACCOUNT_TOOLS: ReadonlySet<string> = new Set([
  // library
  "save_paper",
  "unsave_paper",
  "like_paper",
  "list_library",
  "annotate_paper",
  // collections
  "list_collections",
  "create_collection",
  "add_to_collection",
  "remove_from_collection",
  // watches
  "create_watch",
  "list_watches",
  "check_watches",
  "update_watch",
  "preview_watch",
  "delete_watch",
  // account-backed analysis and email
  "find_gaps",
  "ask_library",
  "embed_text",
  "setup_digest",
  // v4
  "notebook",
]);

export const PUBLIC_TOOLS: ReadonlySet<string> = new Set([
  "search_papers",
  "get_paper",
  "get_citations",
  "fetch_fulltext",
  "find_author",
  "co_author_graph",
  "get_field_orientation",
  "get_foundational_lineage",
  "check_drift",
  // v4
  "search",
  "read",
  "query",
  "prior_art",
]);

/** What a guest (http/guest.ts) can run without an account. */
export const GUEST_TOOLS: ReadonlySet<string> = new Set(["search_papers"]);

/**
 * Wrap `server.registerTool` so that when an account tool is refused for lack of credentials, the
 * reply is the sign-in message and nothing else (no "Error:" or per-id prefix in front of it).
 *
 * The handler still runs, so the backend still sees (and records) the refused call, which is what
 * the signup link's session hint joins on. Only a sign-in refusal is rewritten: successes, plan
 * limits and argument errors pass through untouched.
 */
export function guardAccountTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: unknown) => {
    if (!ACCOUNT_TOOLS.has(name)) return register(name, config, handler);
    const run = handler as (...args: unknown[]) => unknown;
    return register(name, config, async (...args: unknown[]) => {
      const result = (await run(...args)) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      const refused =
        result.isError === true &&
        result.content?.[0]?.text?.includes(SIGN_IN_PREFIX) === true;
      const guidance = refused ? signInGuidance() : null;
      if (guidance === null) return result;
      return {
        content: [{ type: "text" as const, text: guidance }],
        isError: true,
      };
    });
  }) as McpServer["registerTool"];
}

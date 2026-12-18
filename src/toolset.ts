/**
 * Which tool surface this process serves.
 *
 *   legacy  (default)  today's 27 tools. Behaviour is byte-identical to before SF_TOOLSET existed.
 *   v4                 the five-tool agent surface: search, read, query, prior_art, notebook.
 *   all                both. The v4 names never collide with a legacy name.
 *
 * Read at call time, never at import: the Workers runtime bridges config into process.env on the
 * first request, and the unit tests flip the variable between cases.
 *
 * An unrecognised value falls back to legacy. A typo in a deploy variable must not take the tool
 * surface away from every client, so it warns on stderr (never stdout: that is the JSON-RPC
 * channel) and serves the surface that is known to work.
 */

export type Toolset = "legacy" | "v4" | "all";

/** The v4 tool names. Must stay disjoint from the legacy names (asserted in v4_toolset.test.ts). */
export const V4_TOOL_NAMES = [
  "search",
  "read",
  "query",
  "prior_art",
  "notebook",
] as const;

let warnedAbout: string | null = null;

export function activeToolset(): Toolset {
  const raw = process.env.SF_TOOLSET;
  if (raw === undefined) return "legacy";
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "legacy") return "legacy";
  if (value === "v4" || value === "all") return value;
  if (warnedAbout !== value) {
    warnedAbout = value;
    console.error(
      `[scholar-feed-mcp] Unknown SF_TOOLSET=${JSON.stringify(raw)}; expected legacy, v4 or all. Serving legacy.`,
    );
  }
  return "legacy";
}

/** True when ONLY the v4 tools exist, so text that names a tool must use v4 names. */
export function isV4Only(): boolean {
  return activeToolset() === "v4";
}

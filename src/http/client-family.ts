/**
 * Which kind of MCP client is calling, from `clientInfo.name` or the User-Agent.
 *
 * The result is one of a fixed set, so it is safe to log: the raw strings are caller-controlled
 * and are never written anywhere. The patterns are heuristics. Anthropic does not document the
 * User-Agent values its clients send to MCP servers.
 */

export type ClientFamily =
  | "claude-code"
  | "claude"
  | "cursor"
  | "vscode"
  | "codex"
  | "chatgpt"
  | "other"
  | "unknown";

/** First match wins: Claude Code must come before the broader Claude pattern. */
const PATTERNS: ReadonlyArray<readonly [RegExp, ClientFamily]> = [
  [/claude[-_ ]?code/i, "claude-code"],
  [/claude|anthropic/i, "claude"],
  [/cursor/i, "cursor"],
  [/vscode|visual[-_ ]studio[-_ ]code/i, "vscode"],
  [/codex/i, "codex"],
  [/chatgpt|openai/i, "chatgpt"],
];

export function clientFamily(raw: unknown): ClientFamily {
  if (typeof raw !== "string" || raw.trim() === "") return "unknown";
  return PATTERNS.find(([pattern]) => pattern.test(raw))?.[1] ?? "other";
}

/**
 * Shared plumbing for the v4 tools (SF_TOOLSET=v4 | all): strict argument handling, id and value
 * normalisation, reply builders, and the paper-record shaper.
 *
 * WHY STRICTNESS LIVES HERE AND NOT IN THE SCHEMA. The MCP SDK sits between the client and a
 * handler. Registered with a raw shape, it builds `z.object(shape)`, which silently STRIPS unknown
 * keys before the handler runs: an agent that guesses `direction="references"` or `name=` gets a
 * 200 that ignored the guess, which is exactly the failure the v4 spec was written to remove.
 * `z.strictObject` is no better: it rejects, but as a protocol error that never lists the valid
 * names. So every v4 tool registers a LOOSE object (declared names plus a catchall that keeps the
 * unknown keys), and its handler runs `normalizeArgs` first. That is the one place that maps
 * aliases to canonical names and rejects everything else with the list of valid names.
 *
 * Value aliases (`relation: "cited_by"`) follow the same rule: those fields are declared
 * `z.string()`, not `z.enum()`, because an enum would reject the alias before the handler could
 * map it. The description lists the canonical values; the handler is what enforces them.
 *
 * Replies carry NO structuredContent and the tools declare NO outputSchema: the text is the
 * payload, and a client that receives both pays for it twice.
 */

import { z } from "zod";
import { fencePaperContentCompact } from "../_untrusted.js";

export type Args = Record<string, unknown>;

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * Declared parameter types for the v4 input schemas. EVERY param is nullish: some clients send
 * null for "not set", and the SDK validates declared keys against their zod type before the
 * handler runs, so a bare `.optional()` turns that null into a protocol error.
 *
 * Params the handler itself normalises (a string OR a list, a list OR a {field: value} map, a
 * number OR a numeric string) are `ANY()`/`N()`: typing them narrowly would reject the very shapes
 * the normaliser exists to accept, as a -32602 the agent cannot act on. The description says what
 * is expected; the handler enforces it with a message that names the parameter.
 */
export const S = () => z.string().nullish();
export const N = () => z.coerce.number().nullish();
export const B = () => z.boolean().nullish();
export const ANY = () => z.unknown().optional();
export const OBJ = () => z.record(z.string(), z.unknown()).nullish();

/** A loose input object: the declared shape, plus unknown keys kept (not stripped) for the pre-check. */
export function looseInput<T extends z.ZodRawShape>(shape: T) {
  return z.looseObject(shape);
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function fail(message: string): ToolResult {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

export function failFrom(error: unknown): ToolResult {
  return fail(error instanceof Error ? error.message : String(error));
}

/** A status payload: OUR text, compact JSON, not fenced (see _untrusted.ts on what not to fence). */
export function statusResult(payload: unknown): ToolResult {
  return textResult(JSON.stringify(payload));
}

/** Compact JSON inside the untrusted-content fence, no footer. */
export function fencedResult(payload: unknown): ToolResult {
  return textResult(fencePaperContentCompact(payload));
}

// ---------------------------------------------------------------------------------------------
// Strict argument handling
// ---------------------------------------------------------------------------------------------

export interface ArgSpec {
  /** Canonical parameter names: the ones declared in the input schema. */
  names: readonly string[];
  /** alias -> canonical. Accepted, never advertised in the schema (that would cost bytes per call). */
  aliases: Readonly<Record<string, string>>;
}

/**
 * Map aliases to canonical names and reject anything unknown.
 *
 * - An unknown name is an error that lists every valid name and the accepted aliases.
 * - Passing a canonical name AND one of its aliases with different values is an error: guessing
 *   which one the caller meant is the silent-ignore failure again.
 * - `undefined` and `null` values are treated as absent: some clients send null for "not set".
 */
export function normalizeArgs(
  tool: string,
  raw: Args,
  spec: ArgSpec,
): { args: Args } | { error: ToolResult } {
  const out: Args = {};
  const unknown: string[] = [];
  const canonical = new Set(spec.names);

  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value === undefined || value === null) continue;
    const name = canonical.has(key) ? key : spec.aliases[key];
    if (name === undefined) {
      unknown.push(key);
      continue;
    }
    if (name in out && JSON.stringify(out[name]) !== JSON.stringify(value)) {
      return {
        error: fail(
          `${tool}: got two different values for ${name} (as ${name} and as ${key}). Pass one.`,
        ),
      };
    }
    out[name] = value;
  }

  if (unknown.length > 0) {
    const aliasNote = Object.entries(spec.aliases)
      .map(([a, c]) => `${a}->${c}`)
      .join(", ");
    return {
      error: fail(
        `${tool}: unknown parameter${unknown.length > 1 ? "s" : ""} ${unknown
          .map((k) => JSON.stringify(k))
          .join(", ")}. Valid parameters: ${spec.names.join(", ")}.` +
          (aliasNote ? ` Also accepted: ${aliasNote}.` : ""),
      ),
    };
  }
  return { args: out };
}

// ---------------------------------------------------------------------------------------------
// Value normalisation
// ---------------------------------------------------------------------------------------------

/** Thrown for a caller mistake; the handler turns it into an `Error:` reply without a backend call. */
export class ArgError extends Error {}

export function asString(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" ? undefined : t;
  }
  if (typeof v === "number") return String(v);
  throw new ArgError(`${name} must be a string.`);
}

/**
 * One arXiv id form: the BARE id. Accepts `arXiv:2401.00001v2`, `https://arxiv.org/abs/2401.00001v2`,
 * `.../pdf/2401.00001.pdf`, and a trailing version. The backend stores versioned ids but resolves a
 * bare one on every route the v4 tools call, and one form in means one form out.
 */
export function bareId(v: unknown, name = "id"): string {
  const s = asString(v, name);
  if (s === undefined) throw new ArgError(`${name} is required.`);
  let id = s
    .replace(/^arxiv:\s*/i, "")
    .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\//i, "")
    .replace(/\.pdf$/i, "")
    .replace(/[?#].*$/, "");
  id = id.replace(/v\d+$/i, "");
  if (id === "")
    throw new ArgError(
      `${name} is empty after normalising ${JSON.stringify(s)}.`,
    );
  return id;
}

/** `["a","b"]`, `"a"`, or `"a, b"` -> `["a","b"]`. */
export function stringList(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  const parts: unknown[] = Array.isArray(v)
    ? v
    : typeof v === "string"
      ? v.split(/[,\s]+/)
      : [v];
  const out: string[] = [];
  for (const p of parts) {
    if (typeof p !== "string" && typeof p !== "number") {
      throw new ArgError(`${name} must be a string or a list of strings.`);
    }
    const t = String(p).trim();
    if (t !== "") out.push(t);
  }
  return out.length > 0 ? out : undefined;
}

export function idList(v: unknown, name: string): string[] | undefined {
  return stringList(v, name)?.map((x) => bareId(x, name));
}

export function intIn(
  v: unknown,
  name: string,
  min: number,
  max: number,
  dflt?: number,
): number | undefined {
  if (v === undefined) return dflt;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) {
    throw new ArgError(`${name} must be an integer (${min} to ${max}).`);
  }
  if (n < min || n > max) {
    throw new ArgError(`${name} must be between ${min} and ${max}; got ${n}.`);
  }
  return n;
}

export function asBool(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new ArgError(`${name} must be true or false.`);
}

/**
 * Resolve a free-form value against a table of canonical values and their aliases. Matching is
 * case-insensitive and ignores spaces, hyphens and underscores, so "Cited-By", "cited by" and
 * "cited_by" are one thing.
 */
export function resolveEnum<T extends string>(
  v: unknown,
  name: string,
  table: Readonly<Record<T, readonly string[]>>,
): T | undefined {
  const s = asString(v, name);
  if (s === undefined) return undefined;
  const key = (x: string) => x.toLowerCase().replace(/[\s_-]+/g, "");
  const want = key(s);
  for (const canonical of Object.keys(table) as T[]) {
    if (
      key(canonical) === want ||
      table[canonical].some((a) => key(a) === want)
    ) {
      return canonical;
    }
  }
  throw new ArgError(
    `${name} must be one of ${(Object.keys(table) as T[]).join(", ")}; got ${JSON.stringify(s)}.`,
  );
}

/** YYYY-MM-DD, or a bare year -> YYYY-01-01 (start) / YYYY-12-31 (end). */
export function asDate(
  v: unknown,
  name: string,
  edge: "start" | "end",
): string | undefined {
  const s = asString(v, name);
  if (s === undefined) return undefined;
  if (/^\d{4}$/.test(s)) return edge === "start" ? `${s}-01-01` : `${s}-12-31`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  throw new ArgError(
    `${name} must be YYYY-MM-DD or a four-digit year; got ${JSON.stringify(s)}.`,
  );
}

/** The provided parameters that the chosen mode does not read, for the reply's `ignored` note. */
export function ignoredParams(args: Args, used: readonly string[]): string[] {
  const u = new Set(used);
  return Object.keys(args).filter((k) => !u.has(k));
}

// ---------------------------------------------------------------------------------------------
// Paper records
// ---------------------------------------------------------------------------------------------

export type View = "card" | "abstract" | "full";

/** Backend `fields` for each view. The backend returns ONLY these (plus library state when keyed). */
const CARD_FIELDS =
  "arxiv_id,title,authors,year,categories,citation_count,venue_name,has_code,github_url,github_stars,llm_summary";
export const VIEW_FIELDS: Record<View, string> = {
  card: CARD_FIELDS,
  abstract: `${CARD_FIELDS},abstract`,
  full: `${CARD_FIELDS},abstract,llm_significance,primary_category,published_date,arxiv_url,pdf_url,impact_pct,institution_tags`,
};

/** Authors shown per paper outside view=full. The reply carries n_authors whenever it cut. */
const CARD_AUTHORS = 5;

/** Scores we cannot name for the reader. Never shown: an unlabelled number is read as a ranking. */
const OPAQUE_SCORES = new Set([
  "rank_score",
  "realized_weight",
  "llm_novelty_score",
  "impact_badge",
]);

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Strip a trailing version from an arXiv id string, leaving anything else alone. */
export function unversion(v: unknown): unknown {
  return typeof v === "string" && /^\d{4}\.\d{4,5}v\d+$/.test(v)
    ? v.replace(/v\d+$/, "")
    : v;
}

/**
 * A paper record as the agent sees it. Drops null/empty filler and false library flags (a missing
 * key never reads as "known false"), drops opaque scores, names the scores that stay, and caps the
 * author list outside view=full (n_authors says how many there really are).
 */
export function shapePaper(raw: unknown, view: View): Record<string, unknown> {
  if (raw === null || typeof raw !== "object") return { value: raw };
  const out: Record<string, unknown> = {};
  let cutAuthorsFrom: number | undefined;
  let backendNAuthors: number | undefined;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (OPAQUE_SCORES.has(key)) continue;
    if ((key === "is_saved" || key === "is_read") && value === false) continue;
    if (key === "has_code" && value === false) continue;
    // An unfetched repo is stored as 0 stars, so 0 means "never measured", not "no adoption".
    if (key === "github_stars" && value === 0) continue;
    if (key === "impact_pct") {
      if (view === "full" && typeof value === "number") {
        out.forecast_impact_pct_in_category = value;
      }
      continue;
    }
    if (key === "similarity" || key === "similarity_score") {
      if (typeof value === "number") out.cosine_similarity = round3(value);
      continue;
    }
    if (key === "venue_name") {
      out.venue = value;
      continue;
    }
    if (key === "arxiv_id") {
      out.arxiv_id = unversion(value);
      continue;
    }
    if (
      key === "authors" &&
      Array.isArray(value) &&
      view !== "full" &&
      value.length > CARD_AUTHORS
    ) {
      out.authors = value.slice(0, CARD_AUTHORS);
      cutAuthorsFrom = value.length;
      continue;
    }
    if (key === "n_authors") {
      if (typeof value === "number") backendNAuthors = value;
      continue;
    }
    out[key] =
      typeof value === "number" && !Number.isInteger(value)
        ? round3(value)
        : value;
  }
  // n_authors is present exactly when `authors` is not the whole list.
  const total = backendNAuthors ?? cutAuthorsFrom;
  if (total !== undefined) out.n_authors = total;
  return out;
}

/** The array a response keeps its papers under, in the shapes the endpoints use. */
export function papersOf(result: unknown): unknown[] {
  if (result !== null && typeof result === "object") {
    const r = result as Record<string, unknown>;
    for (const key of ["papers", "hits", "results"]) {
      if (Array.isArray(r[key])) return r[key] as unknown[];
    }
  }
  return [];
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** Join non-empty note fragments. */
export function joinNotes(
  ...parts: Array<string | null | undefined>
): string | undefined {
  const kept = parts.filter(
    (p): p is string => typeof p === "string" && p.trim() !== "",
  );
  return kept.length > 0 ? kept.join(" ") : undefined;
}

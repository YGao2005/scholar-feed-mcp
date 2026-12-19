/**
 * v4 `read`: read ONE paper at the level needed.
 *
 *   read({id})                      GET /public/papers/{id}/outline        headings with sizes, tables
 *   read({id, section})             GET /public/papers/{id}/section        text, paged by offset/max_chars
 *   read({id, table})               GET /public/papers/{id}/table/{ref}    one table as markdown
 *
 * FALLBACK. These three endpoints read the stored LaTeXML page only; a paper with no stored page
 * answers 404. Then the tool falls back to the legacy fulltext route
 * (GET /public/papers/{id}/fulltext), which fetches from arXiv, and the reply SAYS so (`source`,
 * `note`): the fallback has no heading paths and no table bodies, so an agent that asked for
 * section "3.2" must be told it got something coarser, not left to find out.
 *
 * Only a 404 from the outline or section route falls back. A 404 whose detail names a missing
 * section/table is a caller mistake about a paper that IS stored, so it is reported, not papered
 * over with the whole paper. A 404 from the table route has no fallback body to offer (the legacy
 * route returns captions only) and says that.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { client, httpStatusOf } from "../../client.js";
import { fencedV4 } from "../_affordances.js";
import {
  type Args,
  ArgError,
  type ArgSpec,
  asRecord,
  asString,
  bareId,
  fail,
  failFrom,
  intIn,
  looseInput,
  normalizeArgs,
  resolveEnum,
  textResult,
  S,
  N,
} from "./_common.js";

export const READ_SPEC: ArgSpec = {
  names: ["id", "section", "table", "offset", "max_chars"],
  aliases: {
    paper_id: "id",
    arxiv_id: "id",
    paper: "id",
    heading: "section",
    path: "section",
    kind: "section",
    sections: "section",
    table_id: "table",
    ref: "table",
    start: "offset",
    max_length: "max_chars",
    chars: "max_chars",
    length: "max_chars",
  },
};

/** The canonical section kinds the backend labels, and what agents call them. */
const KINDS = {
  abstract: [],
  introduction: ["intro"],
  related_work: ["related", "relatedwork", "prior_work", "literature"],
  method: ["methods", "methodology", "approach", "model", "framework"],
  results: [
    "result",
    "experiments",
    "experiment",
    "evaluation",
    "experimental_results",
    "findings",
  ],
  conclusion: ["conclusions", "concluding_remarks"],
} as const;

type Kind = keyof typeof KINDS;

const DEFAULT_CHARS = 12_000;
const MAX_CHARS = 30_000;

const DESCRIPTION =
  "Read one paper at the level you need. read({id}) = outline: headings with path, kind and size in chars, plus a table list. " +
  'read({id, section}) = that section\'s text; section is a path like "3.2" (as the paper numbers it), a kind (abstract | introduction | related_work | method | results | conclusion) or heading words. ' +
  'read({id, table: "T1"}) = one table as markdown. Long sections page: pass next_offset back as offset. Math and tables stay intact. ' +
  "A paper with no stored page falls back to extracted text, and the reply says so.";

export function register(server: McpServer): void {
  server.registerTool(
    "read",
    {
      description: DESCRIPTION,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: looseInput({
        // Declared optional so an alias (paper_id, arxiv_id) is not rejected by the SDK first; the
        // handler errors when none is given.
        id: S().describe("Required. arXiv id, e.g. 1706.03762."),
        section: S().describe(
          'Section path ("3.2"), kind (method), or heading words ("experiments").',
        ),
        table: S().describe("Table ref from the outline, e.g. T1."),
        offset: N().describe(
          "Character offset into the section, from next_offset.",
        ),
        max_chars: N().describe(
          `Chunk size, default ${DEFAULT_CHARS}, max ${MAX_CHARS}.`,
        ),
      }),
    },
    async (raw) => {
      const norm = normalizeArgs("read", raw as Args, READ_SPEC);
      if ("error" in norm) return norm.error;
      try {
        return await runRead(norm.args);
      } catch (error) {
        if (error instanceof ArgError) return fail(`read: ${error.message}`);
        return failFrom(error);
      }
    },
  );
}

// -------------------------------------------------------------------------------------------

/** "Section 3.2", "§3.2", "3.2." -> "3.2". Backend paths are "3", "3.2", "A.1", or "n7" when the paper does not number. */
function asPath(s: string): string | undefined {
  const t = s
    .trim()
    .replace(/^(?:section|sec\.?|§)\s*/i, "")
    .replace(/\.$/, "");
  // "3", "3.2", "n7" (unnumbered paper), and appendix paths "A", "B.2".
  return /^(?:[nN]?\d+|[A-Z])(?:\.\d+)*$/.test(t) ? t : undefined;
}

function asKind(s: string): Kind | undefined {
  try {
    return resolveEnum(s, "section", KINDS);
  } catch {
    return undefined;
  }
}

async function runRead(a: Args) {
  const id = bareId(a.id, "id");
  const section = asString(a.section, "section");
  const table = asString(a.table, "table");
  const offset = intIn(a.offset, "offset", 0, 100_000_000, 0) ?? 0;
  const maxChars = intIn(a.max_chars, "max_chars", 1, MAX_CHARS);
  if (section !== undefined && table !== undefined) {
    throw new ArgError("pass section or table, not both.");
  }
  if (
    table !== undefined &&
    (a.offset !== undefined || a.max_chars !== undefined)
  ) {
    throw new ArgError(
      "offset and max_chars apply to section text, not to a table.",
    );
  }
  if (
    section === undefined &&
    table === undefined &&
    (a.offset !== undefined || a.max_chars !== undefined)
  ) {
    throw new ArgError("offset and max_chars need section.");
  }

  const base = `/public/papers/${encodeURIComponent(id)}`;

  if (table !== undefined) {
    try {
      const res = await client.get<unknown>(
        `${base}/table/${encodeURIComponent(table)}`,
      );
      const rec = asRecord(res);
      return textResult(
        fencedV4(
          rec.truncated === true
            ? {
                ...rec,
                more: `table cut at ${String(rec.rows ?? "?")} of ${String(rec.total_rows ?? "?")} rows and there is no handle for the rest: read the section that contains it (read({id:"${id}"}) lists each table's section_path)`,
              }
            : rec,
          "read",
        ),
      );
    } catch (error) {
      if (httpStatusOf(error) === 404) {
        const stored = await storedOutline(id);
        if (stored === null) return await tableFallback(id, table, error);
        throw withListing(error, "tables", tableRefs(stored));
      }
      throw error;
    }
  }

  if (section === undefined) {
    try {
      const res = await client.get<unknown>(`${base}/outline`);
      return textResult(fencedV4(withReadHint(asRecord(res), id), "read"));
    } catch (error) {
      // The outline route 404s only for a paper with no stored page: always fall back.
      if (httpStatusOf(error) === 404) return await outlineFallback(id, error);
      throw error;
    }
  }

  // ---- section ------------------------------------------------------------------------------
  let path = asPath(section);
  const kind = path === undefined ? asKind(section) : undefined;

  try {
    if (path === undefined && kind === undefined) {
      // Free heading words: resolve against the outline (one extra call), never guess.
      path = await resolveHeading(id, section);
    }
    const params: Record<string, string> = {};
    if (path !== undefined) params.path = path;
    else if (kind !== undefined) params.kind = kind;
    if (offset > 0) params.offset = String(offset);
    if (maxChars !== undefined) params.max_chars = String(maxChars);
    const res = asRecord(await client.get<unknown>(`${base}/section`, params));
    const next =
      typeof res.next_offset === "number" ? res.next_offset : undefined;
    const out = {
      ...res,
      ...(next !== undefined
        ? {
            more: `text continues: read({id:"${id}", section:${JSON.stringify(section)}, offset:${next}}) for the next chunk`,
          }
        : {}),
    };
    return textResult(fencedV4(out, "read"));
  } catch (error) {
    if (error instanceof HeadingNotFound) throw new ArgError(error.message);
    if (httpStatusOf(error) === 404) {
      // Is the paper stored? The outline decides, not the wording of an error: if it exists the
      // 404 was about THIS section, and the answer is the list of real headings, not the whole paper.
      const stored = await storedOutline(id);
      if (stored === null) {
        return await sectionFallback(
          id,
          section,
          kind,
          offset,
          maxChars ?? DEFAULT_CHARS,
          error,
        );
      }
      throw withListing(error, "headings", headingList(stored));
    }
    throw error;
  }
}

/**
 * The outline of a stored paper, or null when the paper has no stored page (outline 404). Any other
 * failure is rethrown: a rate limit or a 500 says nothing about whether the page exists.
 */
async function storedOutline(
  id: string,
): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(
      await client.get<unknown>(
        `/public/papers/${encodeURIComponent(id)}/outline`,
      ),
    );
  } catch (error) {
    if (httpStatusOf(error) === 404) return null;
    throw error;
  }
}

function headingList(outline: Record<string, unknown>): string {
  const sections = (
    Array.isArray(outline.sections) ? outline.sections : []
  ).map(asRecord);
  const shown = sections
    .slice(0, 30)
    .map((s) => `${String(s.path)} ${String(s.heading)}`);
  return (
    shown.join("; ") +
    (sections.length > 30
      ? `; ... ${sections.length - 30} more (read({id}) lists them all)`
      : "")
  );
}

function tableRefs(outline: Record<string, unknown>): string {
  const tables = (Array.isArray(outline.tables) ? outline.tables : []).map(
    asRecord,
  );
  return tables.length > 0
    ? tables.map((t) => String(t.ref)).join(", ")
    : "(none listed)";
}

/** The original backend error, plus what the paper really has, so the agent can correct the call. */
function withListing(error: unknown, what: string, listing: string): Error {
  const msg = error instanceof Error ? error.message : String(error);
  return new Error(`${msg} This paper is stored; its ${what}: ${listing}.`, {
    cause: error,
  });
}

function withReadHint(
  outline: Record<string, unknown>,
  id: string,
): Record<string, unknown> {
  return {
    ...outline,
    more: `read({id:"${id}", section:<path or kind>}) for text; read({id:"${id}", table:<ref>}) for a table`,
  };
}

class HeadingNotFound extends Error {}

/** Outline heading words -> a path. Exact match beats prefix beats substring; ties go to document order. */
async function resolveHeading(id: string, words: string): Promise<string> {
  const outline = asRecord(
    await client.get<unknown>(
      `/public/papers/${encodeURIComponent(id)}/outline`,
    ),
  );
  const sections = (
    Array.isArray(outline.sections) ? outline.sections : []
  ).map(asRecord);
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/^[\d.]+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
  const want = norm(words);
  const scored = sections
    .map((s) => ({ s, h: norm(String(s.heading ?? "")) }))
    .map(({ s, h }) => ({
      s,
      rank: h === want ? 0 : h.startsWith(want) ? 1 : h.includes(want) ? 2 : 9,
    }))
    .filter((x) => x.rank < 9)
    .sort((x, y) => x.rank - y.rank);
  if (scored.length > 0 && typeof scored[0].s.path === "string")
    return scored[0].s.path;
  throw new HeadingNotFound(
    `no heading matches ${JSON.stringify(words)}. Headings: ${headingList(outline)}.`,
  );
}

// -------------------------------------------------------------------------------------------
// Fallback: the legacy extracted-fulltext route
// -------------------------------------------------------------------------------------------

const KIND_ORDER: Kind[] = [
  "abstract",
  "introduction",
  "related_work",
  "method",
  "results",
  "conclusion",
];

const FALLBACK_NOTE =
  "No stored page for this paper, so this came from extracted full text (arXiv HTML, LaTeX or PDF). Section names are inferred and may be positional guesses; heading paths and table bodies are not available.";

async function fetchLegacy(id: string, sections: string) {
  return asRecord(
    await client.get<unknown>(
      `/public/papers/${encodeURIComponent(id)}/fulltext`,
      { sections },
    ),
  );
}

async function outlineFallback(id: string, original: unknown) {
  let legacy: Record<string, unknown>;
  try {
    legacy = await fetchLegacy(id, "all");
  } catch {
    throw original;
  }
  const sections = asRecord(legacy.sections);
  const rows = KIND_ORDER.filter(
    (k) =>
      typeof sections[k] === "string" && (sections[k] as string).length > 0,
  ).map((k) => ({
    path: k,
    heading: k,
    kind: k,
    chars: (sections[k] as string).length,
  }));
  const captions = Array.isArray(legacy.table_captions)
    ? legacy.table_captions
    : [];
  const out = {
    arxiv_id: id,
    source: "fulltext_fallback",
    note: `${FALLBACK_NOTE} Use the kind names below as section.`,
    total_chars: rows.reduce((n, r) => n + r.chars, 0),
    sections: rows,
    ...(captions.length > 0 ? { table_captions: captions } : {}),
  };
  return textResult(fencedV4(out, "read"));
}

async function sectionFallback(
  id: string,
  section: string,
  kind: Kind | undefined,
  offset: number,
  maxChars: number,
  original: unknown,
) {
  let legacy: Record<string, unknown>;
  try {
    legacy = await fetchLegacy(id, kind ?? "all");
  } catch {
    throw original;
  }
  const sections = asRecord(legacy.sections);
  const wanted: Kind[] = kind !== undefined ? [kind] : KIND_ORDER;
  const parts = wanted
    .filter(
      (k) =>
        typeof sections[k] === "string" && (sections[k] as string).length > 0,
    )
    .map((k) =>
      wanted.length > 1
        ? `## ${k}\n${sections[k] as string}`
        : (sections[k] as string),
    );
  const full = parts.join("\n\n");
  if (full === "") {
    throw new Error(
      `read: no stored page for ${id}, and the extracted full text has no ${kind ?? "text"}${
        Array.isArray(legacy.available_sections)
          ? ` (available: ${legacy.available_sections.join(", ")})`
          : ""
      }.`,
    );
  }
  const asked =
    kind === undefined
      ? ` Asked for ${JSON.stringify(section)}, which the fallback cannot address, so this is the whole paper; ask for a kind (${KIND_ORDER.join(" | ")}) to narrow it.`
      : "";
  const chunk = pageText(full, offset, maxChars);
  const out = {
    arxiv_id: id,
    source: "fulltext_fallback",
    note: FALLBACK_NOTE + asked,
    ...(kind !== undefined ? { kind } : {}),
    text: chunk.text,
    offset,
    shown: chunk.text.length,
    total: full.length,
    next_offset: chunk.next,
    ...(chunk.next !== null
      ? {
          more: `text continues: read({id:"${id}", section:${JSON.stringify(section)}, offset:${chunk.next}}) for the next chunk`,
        }
      : {}),
  };
  return textResult(fencedV4(out, "read"));
}

async function tableFallback(id: string, table: string, original: unknown) {
  let legacy: Record<string, unknown>;
  try {
    legacy = await fetchLegacy(id, "results");
  } catch {
    throw original;
  }
  const captions = Array.isArray(legacy.table_captions)
    ? legacy.table_captions
    : [];
  const out = {
    arxiv_id: id,
    source: "fulltext_fallback",
    note: `No stored page for this paper, so table ${JSON.stringify(table)} cannot be returned: extracted full text carries table captions only. Read the results section instead: read({id:"${id}", section:"results"}).`,
    table_captions: captions,
  };
  return textResult(fencedV4(out, "read"));
}

/**
 * One chunk of `full` starting at `offset`, at most `max` chars, ending on a paragraph or word
 * boundary and never inside an open `$...$` span. `next` is the offset of the rest, or null.
 */
export function pageText(
  full: string,
  offset: number,
  max: number,
): { text: string; next: number | null } {
  if (offset >= full.length) return { text: "", next: null };
  let end = Math.min(full.length, offset + max);
  if (end < full.length) {
    const floor = offset + Math.floor(max * 0.6);
    const para = full.lastIndexOf("\n\n", end);
    if (para >= floor) end = para;
    else {
      const sp = full.lastIndexOf(" ", end);
      if (sp >= floor) end = sp;
    }
    // Do not leave a $...$ span open at the cut: back up to just before its opening dollar.
    const slice = full.slice(offset, end);
    const dollars = [...slice.matchAll(/(?<!\\)\$/g)].map((m) => m.index ?? 0);
    if (dollars.length % 2 === 1) {
      const lastOpen = offset + dollars[dollars.length - 1];
      if (lastOpen > offset) end = lastOpen;
    }
  }
  return {
    text: full.slice(offset, end),
    next: end < full.length ? end : null,
  };
}

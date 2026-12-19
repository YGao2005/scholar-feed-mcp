/**
 * v4 `search`: find papers and walk the citation graph. One tool in place of search_papers,
 * get_paper, get_citations, get_foundational_lineage and find_author's works.
 *
 * Modes, chosen by which parameter is present (priority order):
 *   ids                       GET /public/papers?arxiv_ids[]=...       (batch, <= 50)
 *   from_paper + relation     similar     -> GET /public/papers/search?anchor_paper_id=
 *                             references  -> GET /public/papers/{id}/citations?direction=citing
 *                             citers      -> GET /public/papers/{id}/citations?direction=cited_by
 *                             foundations -> GET /public/foundational-lineage
 *   author                    GET /public/authors/discover, then GET /public/authors/{id}
 *   q                         GET /public/papers/search
 *
 * RELATION ALIASES, ONE READING. Every alias reads as "from_paper <relation> the results":
 *   cited_by/citers/citations -> papers that cite from_paper     (legacy direction="cited_by")
 *   citing/cites/refs/...     -> papers that from_paper cites    (legacy direction="citing")
 * That matches the legacy tool, where direction="citing" meant OUTGOING references. It is the
 * opposite of the query DSL's `cites` field ("papers that cite X"), which is the backend's
 * naming. The reply echoes the resolved meaning so a wrong guess is visible in the first reply.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { client } from "../../client.js";
import { fencedV4 } from "../_affordances.js";
import {
  type Args,
  ArgError,
  type ArgSpec,
  type View,
  VIEW_FIELDS,
  asBool,
  asRecord,
  asString,
  bareId,
  fail,
  failFrom,
  idList,
  ignoredParams,
  intIn,
  joinNotes,
  looseInput,
  normalizeArgs,
  papersOf,
  resolveEnum,
  shapePaper,
  statusResult,
  textResult,
  unversion,
  S,
  N,
  B,
  ANY,
} from "./_common.js";

export const SEARCH_SPEC: ArgSpec = {
  names: [
    "q",
    "ids",
    "from_paper",
    "relation",
    "rank",
    "year_min",
    "year_max",
    "category",
    "has_code",
    "author",
    "exclude_ids",
    "limit",
    "page",
    "cursor",
    "view",
    "scope",
  ],
  aliases: {
    query: "q",
    id: "ids",
    paper_id: "ids",
    arxiv_id: "ids",
    arxiv_ids: "ids",
    paper_ids: "ids",
    anchor: "from_paper",
    anchor_paper_id: "from_paper",
    anchor_id: "from_paper",
    direction: "relation",
    sort: "rank",
    sort_by: "rank",
    min_year: "year_min",
    max_year: "year_max",
    from_year: "year_min",
    to_year: "year_max",
    categories: "category",
    exclude: "exclude_ids",
    n: "limit",
    per_page: "limit",
  },
};

const RELATIONS = {
  similar: ["neighbors", "neighbours", "related", "nearest", "like", "knn"],
  references: [
    "refs",
    "reference",
    "citing",
    "cites",
    "cited",
    "bibliography",
    "outgoing",
    "backward",
  ],
  citers: [
    "cited_by",
    "citedby",
    "citations",
    "citation",
    "cited_by_papers",
    "incoming",
    "forward",
    "descendants",
  ],
  foundations: [
    "foundation",
    "foundational",
    "lineage",
    "roots",
    "prior_art",
    "ancestors",
  ],
} as const;

type Relation = keyof typeof RELATIONS;

const RELATION_MEANING: Record<Relation, string> = {
  similar: "papers nearest to from_paper by embedding",
  references: "papers that from_paper cites",
  citers: "papers that cite from_paper",
  foundations: "the canonical prior art of from_paper's niche",
};

const RANKS = {
  relevance: ["relevant", "best", "match", "balanced"],
  citations: [
    "cited",
    "most_cited",
    "impact",
    "impactful",
    "influential",
    "popular",
  ],
  recent: ["new", "newest", "latest", "date", "newest_first"],
  trending: ["rising", "hot", "forecast"],
} as const;

type Rank = keyof typeof RANKS;

/** Backend `sort` for the papers/search endpoint. */
const SEARCH_SORT: Record<Rank, string> = {
  relevance: "relevance",
  citations: "impactful",
  recent: "recent",
  trending: "trending",
};

const VIEWS = {
  card: ["lean", "summary", "default"],
  abstract: ["abstracts"],
  full: ["verbose", "all"],
  bibtex: ["bib"],
} as const;

const SCOPES = { narrow: [], field: [], broad: [] } as const;

/** Backend caps (mirrors public.py: browse sorts are limited to the first 200 results). */
const BROWSE_RANKS: Rank[] = ["trending", "recent", "citations"];
const BROWSE_MAX_OFFSET = 200;
const MAX_IDS = 50;
const MAX_BIBTEX = 10;

const DESCRIPTION =
  "Find papers and walk the citation graph (600k+ CS/AI/ML papers). Returns compact records: arxiv_id, title, authors (first 5; n_authors is the true count), year, citation_count, venue, llm_summary. " +
  "Pick ONE mode: q (topic); ids (fetch these papers); from_paper + relation (similar | references = what it cites | citers = who cites it | foundations = prior art of its niche); author (name or id: their top papers). " +
  "Every reply says shown/total and how to get the rest. Unknown parameters are an error that lists the valid ones.";

export function register(server: McpServer): void {
  server.registerTool(
    "search",
    {
      description: DESCRIPTION,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: looseInput({
        q: S().describe(
          "Topic keywords (semantic). Needed unless rank is trending/recent/citations (then it browses the first 200 results).",
        ),
        ids: ANY().describe(
          "arXiv ids to fetch, max 50. Bare ids; versions and URLs are normalised.",
        ),
        from_paper: S().describe("Anchor arXiv id for relation."),
        relation: S().describe(
          "similar | references | citers | foundations. Default similar. cited_by=citers; citing/cites/refs=references.",
        ),
        rank: S().describe(
          "relevance | citations | recent | trending (trending: q searches only).",
        ),
        year_min: N().describe("Earliest publication year."),
        year_max: N().describe("Latest publication year."),
        category: S().describe("arXiv category, e.g. cs.LG."),
        has_code: B().describe("Only papers with a code link."),
        author: S().describe(
          "Author name or numeric author id. Alone: their top 10 papers. With q: q results by that author (scans the first 50 hits).",
        ),
        exclude_ids: ANY().describe(
          "Ids to leave out. How to page a citer/reference list: pass the ids already seen.",
        ),
        limit: N().describe(
          "Papers per call, 1-50, default 10 (foundations: 5-40).",
        ),
        page: N().describe("1-based page for q and similar searches."),
        cursor: S().describe(
          "next_cursor from the previous reply, when it gave one.",
        ),
        view: S().describe(
          "card (default) | abstract | full (adds abstract, significance, links) | bibtex (ids only).",
        ),
        scope: S().describe(
          "foundations only: narrow | field (default) | broad.",
        ),
      }),
    },
    async (raw) => {
      const norm = normalizeArgs("search", raw as Args, SEARCH_SPEC);
      if ("error" in norm) return norm.error;
      try {
        return await runSearch(norm.args);
      } catch (error) {
        if (error instanceof ArgError) return fail(`search: ${error.message}`);
        return failFrom(error);
      }
    },
  );
}

interface Common {
  view: View;
  fields: string;
  limit: number;
  year_min?: number;
  year_max?: number;
  category?: string;
  has_code?: boolean;
  exclude: string[];
}

async function runSearch(a: Args): Promise<ReturnType<typeof textResult>> {
  const viewName = resolveEnum(a.view, "view", VIEWS) ?? "card";
  const rank = resolveEnum(a.rank, "rank", RANKS);
  const relation = resolveEnum(a.relation, "relation", RELATIONS);
  const ids = idList(a.ids, "ids");
  const fromPaper =
    a.from_paper === undefined ? undefined : bareId(a.from_paper, "from_paper");
  const q = asString(a.q, "q");
  const author = asString(a.author, "author");
  const exclude = idList(a.exclude_ids, "exclude_ids") ?? [];
  const yearMin = intIn(a.year_min, "year_min", 1900, 2100);
  const yearMax = intIn(a.year_max, "year_max", 1900, 2100);
  if (yearMin !== undefined && yearMax !== undefined && yearMin > yearMax) {
    throw new ArgError(`year_min ${yearMin} is after year_max ${yearMax}.`);
  }
  const hasCode = asBool(a.has_code, "has_code");
  const category = asString(a.category, "category");
  const limitGiven = intIn(a.limit, "limit", 1, 50);

  if (viewName === "bibtex" && ids === undefined) {
    throw new ArgError("view=bibtex needs ids (one entry per id, max 10).");
  }
  const view: View = viewName === "bibtex" ? "card" : viewName;
  const common: Common = {
    view,
    fields: VIEW_FIELDS[view],
    limit: limitGiven ?? 10,
    year_min: yearMin,
    year_max: yearMax,
    category,
    has_code: hasCode,
    exclude,
  };

  // ---- ids: fetch these papers -------------------------------------------------------------
  if (ids !== undefined) {
    const clash = (["q", "from_paper", "author", "relation"] as const).filter(
      (k) => a[k] !== undefined,
    );
    if (clash.length > 0) {
      throw new ArgError(
        `ids fetches those exact papers; drop ${clash.join(", ")}, or drop ids.`,
      );
    }
    if (ids.length > MAX_IDS) {
      throw new ArgError(
        `ids takes at most ${MAX_IDS}; got ${ids.length}. Call again with the rest.`,
      );
    }
    return viewName === "bibtex"
      ? bibtexFor(ids)
      : fetchByIds(ids, common, ignoredParams(a, ["ids", "view"]));
  }

  // ---- from_paper + relation ---------------------------------------------------------------
  if (fromPaper !== undefined || relation !== undefined) {
    if (fromPaper === undefined) {
      throw new ArgError(
        `relation=${relation} needs from_paper (the arXiv id to start from).`,
      );
    }
    if (author !== undefined)
      throw new ArgError("author cannot be combined with from_paper.");
    const rel: Relation = relation ?? "similar";
    return walkGraph(rel, fromPaper, q, rank, a, common);
  }

  // ---- author ------------------------------------------------------------------------------
  if (author !== undefined) {
    return byAuthor(author, q, a, common);
  }

  // ---- q -----------------------------------------------------------------------------------
  const browse =
    q === undefined && rank !== undefined && BROWSE_RANKS.includes(rank);
  if (q === undefined && !browse) {
    throw new ArgError(
      "pass one of q (topic), ids, from_paper + relation, or author. A topic-free feed needs rank=trending, recent or citations; filters alone do not make a query.",
    );
  }
  const page = intIn(a.page, "page", 1, 1000, 1) ?? 1;
  if (browse && (page - 1) * common.limit >= BROWSE_MAX_OFFSET) {
    throw new ArgError(
      `a topic-free feed is capped at the first ${BROWSE_MAX_OFFSET} results (page ${page} x limit ${common.limit} is past it). Add q or narrow with filters to page deeper.`,
    );
  }
  const params = searchParams(common, {
    q,
    rank,
    page,
    cursor: asString(a.cursor, "cursor"),
  });
  const res = await client.get<unknown>("/public/papers/search", params);
  return papersReply(res, common, {
    page,
    ignored: ignoredParams(a, [
      "q",
      "rank",
      "year_min",
      "year_max",
      "category",
      "has_code",
      "exclude_ids",
      "limit",
      "page",
      "cursor",
      "view",
    ]),
    kind: "search",
    mode: browse ? "browse" : "q",
  });
}

// -------------------------------------------------------------------------------------------
// Parameter building
// -------------------------------------------------------------------------------------------

function searchParams(
  c: Common,
  o: {
    q?: string;
    rank?: Rank;
    page: number;
    cursor?: string;
    anchor?: string;
    scope?: string;
  },
): Record<string, string> {
  const p: Record<string, string> = {};
  if (o.anchor !== undefined) p.anchor_paper_id = o.anchor;
  if (o.scope !== undefined) p.scope_to_citations_of = o.scope;
  if (o.q !== undefined) p.q = o.q;
  if (o.rank !== undefined) p.sort = SEARCH_SORT[o.rank];
  if (c.category !== undefined) p.category = c.category;
  if (c.has_code !== undefined) p.has_code = String(c.has_code);
  if (c.year_min !== undefined) p.published_after = `${c.year_min}-01-01`;
  if (c.year_max !== undefined) p.published_before = `${c.year_max}-12-31`;
  // Semantic is the legacy default: keyword mode sorts by rank_score, which is wrong for prose queries.
  p.mode = "semantic";
  if (o.cursor !== undefined) p.cursor = o.cursor;
  p.page = String(o.page);
  p.limit = String(c.limit);
  p.fields = c.fields;
  if (c.exclude.length > 0) p.exclude_ids = c.exclude.join(",");
  return p;
}

// -------------------------------------------------------------------------------------------
// Reply builders
// -------------------------------------------------------------------------------------------

interface ReplyOpts {
  page?: number;
  ignored: string[];
  kind: "search" | "graph";
  mode: string;
  meta?: Record<string, unknown>;
  /** Papers dropped by a client-side filter (citation lists have no server-side year filter). */
  filteredOut?: number;
  /** Set when the endpoint has no paging at all: exclude_ids is the only way to the rest. */
  excludePaging?: boolean;
  /**
   * With excludePaging: how many papers the BACKEND returned (before any client-side filter) and
   * every id it returned plus the caller's exclude_ids. "More" is decided on the backend count,
   * because a filter that removed most of a full batch must not read as "that was everything", and
   * the ids to exclude must include the filtered-out ones or the next call returns them again.
   */
  rawCount?: number;
  seenIds?: string[];
  extraNote?: string;
  papers?: unknown[];
}

function papersReply(res: unknown, c: Common, o: ReplyOpts) {
  const r = asRecord(res);
  const papers = (o.papers ?? papersOf(res)).map((p) => shapePaper(p, c.view));
  const total = typeof r.total === "number" ? r.total : undefined;
  const nextCursor =
    typeof r.next_cursor === "string" && r.next_cursor !== ""
      ? r.next_cursor
      : undefined;
  const notFound =
    Array.isArray(r.not_found) && r.not_found.length > 0
      ? r.not_found.map(unversion)
      : undefined;

  const shown = papers.length;
  let more: string | undefined;
  if (nextCursor !== undefined) {
    more = `pass cursor=${JSON.stringify(nextCursor)} for the next ${c.limit}`;
  } else if (o.excludePaging) {
    const raw = o.rawCount ?? shown;
    const seen = o.seenIds ?? [];
    if (raw >= c.limit && (total === undefined || seen.length < total)) {
      more = `this list has no paging: pass exclude_ids=${JSON.stringify(seen)} for the next ${c.limit} (max 50 per call)${
        o.filteredOut
          ? `; your year/category/code filters are applied to each batch, so a batch can come back thinner than ${c.limit}`
          : ""
      }, or narrow with rank, year_min, category`;
    }
  } else if (
    o.page !== undefined &&
    (total !== undefined ? o.page * c.limit < total : shown >= c.limit)
  ) {
    more = `pass page=${o.page + 1} for the next ${c.limit}`;
  }

  const out: Record<string, unknown> = {
    ...o.meta,
    shown,
    ...(total !== undefined ? { total } : {}),
    ...(o.page !== undefined && o.page > 1 ? { page: o.page } : {}),
    ...(o.filteredOut ? { filtered_out: o.filteredOut } : {}),
    ...(more ? { more } : {}),
    ...(notFound ? { not_found: notFound } : {}),
    ...(o.ignored.length > 0 ? { ignored: o.ignored } : {}),
    ...(joinNotes(o.extraNote, typeof r.note === "string" ? r.note : undefined)
      ? {
          note: joinNotes(
            o.extraNote,
            typeof r.note === "string" ? r.note : undefined,
          ),
        }
      : {}),
    papers,
  };
  return textResult(fencedV4Text(out, o.kind));
}

function fencedV4Text(
  payload: Record<string, unknown>,
  kind: "search" | "graph",
): string {
  return fencedV4(payload, kind);
}

// -------------------------------------------------------------------------------------------
// Modes
// -------------------------------------------------------------------------------------------

async function fetchByIds(ids: string[], c: Common, ignored: string[]) {
  const search = new URLSearchParams();
  for (const id of ids) search.append("arxiv_ids[]", id);
  search.set("fields", c.fields);
  const res = await client.getWithParams<unknown>("/public/papers", search);
  return papersReply(res, c, { ignored, kind: "search", mode: "ids" });
}

async function bibtexFor(ids: string[]) {
  if (ids.length > MAX_BIBTEX) {
    throw new ArgError(
      `view=bibtex takes at most ${MAX_BIBTEX} ids (one request each); got ${ids.length}.`,
    );
  }
  const entries: string[] = [];
  const notFound: string[] = [];
  for (const id of ids) {
    const res = await client.get<{ bibtex?: string; not_found?: string[] }>(
      `/public/papers/${encodeURIComponent(id)}`,
      { format: "bibtex" },
    );
    if (typeof res.bibtex === "string" && res.bibtex.trim() !== "")
      entries.push(res.bibtex.trim());
    else notFound.push(id);
  }
  // A constrained citation format, not free text: like the legacy bibtex mode it is not fenced.
  return textResult(
    entries.join("\n\n") +
      (notFound.length > 0 ? `\n\n% not found: ${notFound.join(", ")}` : ""),
  );
}

async function walkGraph(
  rel: Relation,
  from: string,
  q: string | undefined,
  rank: Rank | undefined,
  a: Args,
  c: Common,
) {
  const meta = {
    from_paper: from,
    relation: `${rel} (${RELATION_MEANING[rel]})`,
  };
  const page = intIn(a.page, "page", 1, 1000, 1) ?? 1;
  const cursor = asString(a.cursor, "cursor");
  const filterUsed = ["year_min", "year_max", "category", "has_code"];

  if (rel === "foundations") {
    if (q !== undefined)
      throw new ArgError(
        "q does not apply to relation=foundations (it has no query).",
      );
    return foundations(
      from,
      a,
      c,
      meta,
      ignoredParams(a, ["from_paper", "relation", "limit", "scope"]),
    );
  }

  if (rel === "similar") {
    if (q !== undefined) {
      throw new ArgError(
        "q does not apply to relation=similar (results are ordered by closeness to from_paper). For topic search use q alone; to search inside a paper's citers use relation=citers with q.",
      );
    }
    const params = searchParams(c, { page, cursor, anchor: from });
    const res = await client.get<unknown>("/public/papers/search", params);
    return papersReply(res, c, {
      page,
      meta,
      kind: "graph",
      mode: "similar",
      ignored: ignoredParams(a, [
        "from_paper",
        "relation",
        ...filterUsed,
        "exclude_ids",
        "limit",
        "page",
        "cursor",
        "view",
      ]),
      extraNote:
        rank && rank !== "relevance"
          ? "rank ignored: similar results are ordered by closeness to from_paper."
          : undefined,
    });
  }

  // references / citers
  if (q !== undefined) {
    if (rel === "references") {
      throw new ArgError(
        "q does not apply to relation=references. Use relation=citers with q to search inside a paper's citers.",
      );
    }
    // Search INSIDE the paper's citers, ranked by relevance to q.
    const params = searchParams(c, { q, rank, page, cursor, scope: from });
    const res = await client.get<unknown>("/public/papers/search", params);
    return papersReply(res, c, {
      page,
      meta: { ...meta, within_citers_matching: q },
      kind: "graph",
      mode: "citers_q",
      ignored: ignoredParams(a, [
        "from_paper",
        "relation",
        "q",
        "rank",
        ...filterUsed,
        "exclude_ids",
        "limit",
        "page",
        "cursor",
        "view",
      ]),
    });
  }

  if (page > 1 || cursor !== undefined) {
    throw new ArgError(
      `${rel} lists have no page or cursor. Pass exclude_ids=[ids already seen] for the next batch (max 50 per call), or narrow with rank, year_min, category.`,
    );
  }
  if (rank === "trending") {
    throw new ArgError(
      "rank=trending applies to q searches. For citers/references use relevance, citations or recent.",
    );
  }
  const params: Record<string, string> = {
    direction: rel === "citers" ? "cited_by" : "citing",
    limit: String(c.limit),
    fields: c.fields,
  };
  // sort is NEW on this endpoint. An older backend ignores it silently, so the reply echoes the
  // order it asked for and `sort_applied` when the backend reports one.
  if (rank !== undefined) params.sort = rank;
  if (c.exclude.length > 0) params.exclude_ids = c.exclude.join(",");
  const res = await client.get<unknown>(
    `/public/papers/${encodeURIComponent(from)}/citations`,
    params,
  );

  // No server-side year/category/code filter on this endpoint: filter here and say how many went.
  const all = papersOf(res);
  const kept = all.filter((p) => passesFilters(asRecord(p), c));
  const r = asRecord(res);
  const backendSort = typeof r.sort === "string" ? r.sort : undefined;
  return papersReply(res, c, {
    meta: {
      ...meta,
      ...(rank ? { rank_asked: rank } : {}),
      ...(backendSort ? { sort_applied: backendSort } : {}),
    },
    kind: "graph",
    mode: rel,
    excludePaging: true,
    rawCount: all.length,
    seenIds: [
      ...new Set([
        ...c.exclude,
        ...all
          .map((p) => unversion(asRecord(p).arxiv_id))
          .filter((x): x is string => typeof x === "string"),
      ]),
    ],
    filteredOut: all.length - kept.length,
    papers: kept,
    ignored: ignoredParams(a, [
      "from_paper",
      "relation",
      "rank",
      ...filterUsed,
      "exclude_ids",
      "limit",
      "view",
    ]),
  });
}

function passesFilters(p: Record<string, unknown>, c: Common): boolean {
  if (c.year_min !== undefined || c.year_max !== undefined) {
    const y = typeof p.year === "number" ? p.year : undefined;
    if (y === undefined) return false;
    if (c.year_min !== undefined && y < c.year_min) return false;
    if (c.year_max !== undefined && y > c.year_max) return false;
  }
  if (c.category !== undefined) {
    const cats = Array.isArray(p.categories) ? p.categories : [];
    if (!cats.includes(c.category) && p.primary_category !== c.category)
      return false;
  }
  if (c.has_code === true && p.has_code !== true) return false;
  if (c.has_code === false && p.has_code === true) return false;
  return true;
}

interface LineagePaper {
  [key: string]: unknown;
}

async function foundations(
  from: string,
  a: Args,
  c: Common,
  meta: Record<string, unknown>,
  ignored: string[],
) {
  const scope = resolveEnum(a.scope, "scope", SCOPES) ?? "field";
  const limit = Math.min(40, Math.max(5, c.limit));
  const res = await client.get<unknown>("/public/foundational-lineage", {
    anchor_paper_id: from,
    scope,
    generality_ceiling: "true",
    limit: String(limit),
  });
  const r = asRecord(res);
  const tiers = asRecord(r.tiers);
  const tier = (key: string): LineagePaper[] => {
    const v = Array.isArray(tiers[key]) ? tiers[key] : r[key];
    return Array.isArray(v) ? (v as LineagePaper[]) : [];
  };
  const shape = (p: LineagePaper) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) {
      if (v === null || v === undefined || v === "" || k === "id") continue;
      if (k === "arxiv_id") out.arxiv_id = unversion(v);
      else if (k === "authors" && Array.isArray(v) && v.length > 3) {
        out.authors = v.slice(0, 3);
        out.n_authors = v.length;
      } else if (k === "lift" && typeof v === "number")
        out.lift_in_niche = Math.round(v * 100) / 100;
      else if (k === "niche_indegree") out.cited_by_n_niche_papers = v;
      else if (k === "global_citations") out.citation_count = v;
      else if (k === "cited_by_in_niche" && Array.isArray(v))
        out.cited_by_in_niche = v.map(unversion);
      else out[k] = v;
    }
    return out;
  };
  const roots = tier("niche_roots").map(shape);
  const field = tier("field_level").map(shape);
  const discipline = tier("discipline").map(shape);
  const shown = {
    niche_roots: roots.length,
    field_level: field.length,
    discipline: discipline.length,
  };
  const full = roots.length >= limit || field.length >= limit;
  const out: Record<string, unknown> = {
    ...meta,
    scope,
    ...(typeof r.niche_size === "number" ? { niche_size: r.niche_size } : {}),
    shown,
    ...(full
      ? {
          more: `tiers are cut at ${limit} each: raise limit (max 40) or use scope=broad for wider foundations`,
        }
      : {}),
    ...(ignored.length > 0 ? { ignored } : {}),
    ...(typeof r.note === "string" && r.note ? { note: r.note } : {}),
    niche_roots: roots,
    field_level: field,
    discipline,
  };
  return textResult(fencedV4(out, "graph"));
}

// -------------------------------------------------------------------------------------------
// author
// -------------------------------------------------------------------------------------------

function nameTokens(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

async function byAuthor(
  author: string,
  q: string | undefined,
  a: Args,
  c: Common,
) {
  const numeric = /^\d+$/.test(author);

  // author + q: papers matching q whose author list names this person. The search endpoint has no
  // author filter, so this scans the first 50 hits for q and filters; the reply says so.
  if (q !== undefined) {
    if (numeric) {
      throw new ArgError(
        "q cannot be combined with a numeric author id. Pass the author's name with q, or the id alone.",
      );
    }
    const want = nameTokens(author);
    const params = searchParams({ ...c, limit: 50 }, { q, page: 1 });
    // Authors are needed to filter, and must not be capped before the filter runs.
    const res = await client.get<unknown>("/public/papers/search", params);
    const all = papersOf(res);
    const kept = all.filter((p) => {
      const names = asRecord(p).authors;
      return (
        Array.isArray(names) &&
        names.some((n) => {
          const have = new Set(nameTokens(String(n)));
          return want.length > 0 && want.every((t) => have.has(t));
        })
      );
    });
    const shown = kept.slice(0, c.limit);
    return papersReply(res, c, {
      meta: { author, q },
      kind: "search",
      mode: "author_q",
      papers: shown,
      ignored: ignoredParams(a, ["author", "q", "limit", "view"]),
      extraNote: `scanned the first ${all.length} results for q and kept the ${kept.length} that list this author${
        kept.length > shown.length
          ? `; showing ${shown.length}, raise limit for more`
          : ""
      }. For the author's own top papers drop q.`,
    });
  }

  let authorId: string;
  let candidates: Array<Record<string, unknown>> = [];
  if (numeric) {
    authorId = author;
  } else {
    const found = asRecord(
      await client.get<unknown>("/public/authors/discover", {
        q: author,
        limit: "5",
      }),
    );
    candidates = (Array.isArray(found.authors) ? found.authors : []).map(
      asRecord,
    );
    if (candidates.length === 0) {
      return statusResult({
        shown: 0,
        note: `no author matches ${JSON.stringify(author)}.`,
        papers: [],
      });
    }
    const want = nameTokens(author).join(" ");
    const exact = candidates.filter(
      (x) => nameTokens(String(x.name ?? "")).join(" ") === want,
    );
    const pick =
      exact.length === 1
        ? exact[0]
        : candidates.length === 1
          ? candidates[0]
          : undefined;
    if (pick === undefined) {
      return textResult(
        fencedV4(
          {
            note: `${candidates.length} authors match ${JSON.stringify(author)}; repeat the call with author=<id> to choose one.`,
            candidates: candidates.map(brief),
          },
          "search",
        ),
      );
    }
    authorId = String(pick.id ?? pick.author_id);
  }

  const profile = asRecord(
    await client.get<unknown>(
      `/public/authors/${encodeURIComponent(authorId)}`,
    ),
  );
  const top = Array.isArray(profile.top_papers) ? profile.top_papers : [];
  const totalPapers =
    typeof profile.total_papers === "number" ? profile.total_papers : undefined;
  const shownPapers = top.slice(0, c.limit);
  const out: Record<string, unknown> = {
    author: brief({ ...profile, id: profile.id ?? authorId }),
    shown: shownPapers.length,
    ...(totalPapers !== undefined ? { total_papers: totalPapers } : {}),
    note:
      `top papers by Scholar Feed's author-paper rank, not a full publication list` +
      (totalPapers !== undefined && totalPapers > shownPapers.length
        ? `: showing ${shownPapers.length} of ${totalPapers}. For the rest search q="<topic>" with author, or use query with where author = name.`
        : "."),
    ...(candidates.length > 1
      ? {
          other_matches: candidates
            .filter((x) => String(x.id) !== authorId)
            .map(brief),
        }
      : {}),
    ...(ignoredParams(a, ["author", "limit", "view"]).length > 0
      ? { ignored: ignoredParams(a, ["author", "limit", "view"]) }
      : {}),
    papers: shownPapers.map((p) => shapePaper(p, c.view)),
  };
  return textResult(fencedV4(out, "search"));
}

function brief(x: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    "id",
    "name",
    "h_index",
    "total_papers",
    "total_citations",
    "primary_field",
  ]) {
    const v = x[k] ?? (k === "id" ? x.author_id : undefined);
    if (v !== null && v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

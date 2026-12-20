/**
 * SF_TOOLSET: which surface registers, how big the v4 tool list is, that the text the server writes
 * names only tools that exist, and that every legacy capability is still reachable through v4.
 *
 * Everything here goes through a real McpServer + Client (see v4_helpers.ts), because the size that
 * matters is what a client RECEIVES in tools/list, and the unknown-key behaviour that matters is the
 * SDK's, not the handler's.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { registerAllTools } from "../tools/index.js";
import {
  SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS_V4,
  serverInstructions,
} from "../server-info.js";
import { activeToolset, V4_TOOL_NAMES } from "../toolset.js";
import {
  fencedV4,
  nextStepsFooter,
  accountAffordance,
  __resetAccountAffordance,
  v4NextStepsFooter,
} from "../tools/_affordances.js";
import { makeFakeServer } from "./helpers.js";
import { backend, call, connect, PAPER, type Connected } from "./v4_helpers.js";

const LEGACY_NAMES = [
  "search_papers",
  "get_paper",
  "get_citations",
  "fetch_fulltext",
  "find_author",
  "co_author_graph",
  "embed_text",
  "get_field_orientation",
  "get_foundational_lineage",
  "save_paper",
  "unsave_paper",
  "like_paper",
  "list_library",
  "annotate_paper",
  "list_collections",
  "create_collection",
  "add_to_collection",
  "remove_from_collection",
  "create_watch",
  "list_watches",
  "check_watches",
  "delete_watch",
  "update_watch",
  "preview_watch",
  "find_gaps",
  "ask_library",
  "check_drift",
  "setup_digest",
];

/** Capabilities that are deliberately NOT in v4 (spec: "Out of v4"). */
const OUT_OF_V4 = [
  "check_drift",
  "find_gaps",
  "get_field_orientation",
  "ask_library",
  "embed_text",
  "co_author_graph",
  // Email digest setup: notebook has no digest action, and v4 stays at five tools.
  "setup_digest",
];

const V4 = [...V4_TOOL_NAMES] as string[];

function names(toolset: string | undefined): string[] {
  const prev = process.env.SF_TOOLSET;
  if (toolset === undefined) delete process.env.SF_TOOLSET;
  else process.env.SF_TOOLSET = toolset;
  try {
    const { server, tools } = makeFakeServer();
    registerAllTools(server);
    return [...tools.keys()];
  } finally {
    if (prev === undefined) delete process.env.SF_TOOLSET;
    else process.env.SF_TOOLSET = prev;
  }
}

describe("SF_TOOLSET selects the surface", () => {
  it("defaults to legacy: exactly today's 28 tools, no v4 tool", () => {
    const got = names(undefined);
    assert.deepStrictEqual([...got].sort(), [...LEGACY_NAMES].sort());
    assert.equal(got.length, 28);
  });

  it("legacy, empty and whitespace all mean legacy", () => {
    for (const v of ["legacy", "LEGACY", "", "  "]) {
      assert.deepStrictEqual(
        [...names(v)].sort(),
        [...LEGACY_NAMES].sort(),
        JSON.stringify(v),
      );
    }
  });

  it("v4 registers exactly the five v4 tools and none of the legacy ones", () => {
    assert.deepStrictEqual([...names("v4")].sort(), [...V4].sort());
  });

  it("all registers both, and no v4 name collides with a legacy name", () => {
    const got = names("all");
    assert.equal(got.length, LEGACY_NAMES.length + V4.length);
    assert.equal(
      new Set(got).size,
      got.length,
      "duplicate tool name registered",
    );
    for (const n of V4)
      assert.ok(
        !LEGACY_NAMES.includes(n),
        `v4 name ${n} collides with a legacy tool`,
      );
  });

  it("an unrecognised value serves legacy and warns on stderr, never stdout", () => {
    const prev = process.env.SF_TOOLSET;
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) =>
      void errors.push(a.map(String).join(" "));
    try {
      process.env.SF_TOOLSET = "v5-typo";
      assert.equal(activeToolset(), "legacy");
      assert.deepStrictEqual(
        [...names("v5-typo")].sort(),
        [...LEGACY_NAMES].sort(),
      );
    } finally {
      console.error = orig;
      if (prev === undefined) delete process.env.SF_TOOLSET;
      else process.env.SF_TOOLSET = prev;
    }
    assert.ok(
      errors.some((e) => /SF_TOOLSET/.test(e) && /v5-typo/.test(e)),
      "no warning was written to stderr",
    );
  });

  it("is read at registration time, not import time", () => {
    process.env.SF_TOOLSET = "v4";
    const a = names("v4");
    process.env.SF_TOOLSET = "legacy";
    const b = names("legacy");
    delete process.env.SF_TOOLSET;
    assert.equal(a.length, 5);
    assert.equal(b.length, 28);
  });
});

describe("v4 tool-list size", () => {
  let v4: Connected;
  let legacy: Connected;
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  async function setup() {
    v4 = await connect("v4");
    legacy = await connect(undefined);
    closers.push(v4.close, legacy.close);
  }

  it("is under 12,000 chars as a client receives it (full tool objects AND name+description+inputSchema)", async () => {
    await setup();
    const full = JSON.stringify(v4.tools).length;
    const lean = JSON.stringify(
      v4.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    ).length;
    const legacyFull = JSON.stringify(legacy.tools).length;
    console.error(
      `\n  [v4 surface] ${v4.tools.length} tools: ${full.toLocaleString()} chars as sent ` +
        `(${lean.toLocaleString()} as name+description+inputSchema) vs legacy ${legacy.tools.length} tools ` +
        `${legacyFull.toLocaleString()} chars (${(legacyFull / full).toFixed(1)}x smaller)\n`,
    );
    assert.ok(full < 12_000, `v4 tools/list is ${full} chars, over 12,000`);
    assert.ok(
      lean < 12_000,
      `v4 name+description+inputSchema is ${lean} chars, over 12,000`,
    );
  });

  it("keeps every description under 600 chars and declares no outputSchema", async () => {
    await setup();
    for (const t of v4.tools) {
      assert.ok(
        (t.description ?? "").length < 600,
        `${t.name} description is ${(t.description ?? "").length} chars`,
      );
      assert.equal(
        t.outputSchema,
        undefined,
        `${t.name} declares an outputSchema`,
      );
      assert.ok(t.annotations, `${t.name} has no annotations`);
    }
  });

  it("every tool name matches the MCP name grammar (no dots)", async () => {
    await setup();
    for (const t of v4.tools) assert.match(t.name, /^[a-zA-Z0-9_-]{1,128}$/);
  });

  it("advertises additionalProperties as open (a validating client must not reject unknown keys itself)", async () => {
    await setup();
    for (const t of v4.tools) {
      const schema = t.inputSchema as { additionalProperties?: unknown };
      assert.notEqual(
        schema.additionalProperties,
        false,
        `${t.name} forbids unknown keys in JSON Schema`,
      );
    }
  });
});

describe("toolset-aware text names only tools that exist", () => {
  /** Every `name(` that looks like a tool call in a block of server-written text. */
  function calledNames(text: string): string[] {
    return [...text.matchAll(/\b([a-z][a-z_]*)\(/g)].map((m) => m[1]);
  }

  it("legacy instructions are the unchanged constant", () => {
    const prev = process.env.SF_TOOLSET;
    delete process.env.SF_TOOLSET;
    try {
      assert.strictEqual(serverInstructions(), SERVER_INSTRUCTIONS);
    } finally {
      if (prev !== undefined) process.env.SF_TOOLSET = prev;
    }
  });

  it("v4 instructions name only v4 tools, and teach every one of them", () => {
    for (const legacy of LEGACY_NAMES) {
      assert.ok(
        !new RegExp(`\\b${legacy}\\b`).test(SERVER_INSTRUCTIONS_V4),
        `v4 instructions mention ${legacy}`,
      );
    }
    for (const n of calledNames(SERVER_INSTRUCTIONS_V4))
      assert.ok(V4.includes(n), `unknown tool ${n}( in v4 instructions`);
    for (const n of V4)
      assert.ok(
        SERVER_INSTRUCTIONS_V4.includes(`${n}(`),
        `v4 instructions never show ${n}(...)`,
      );
    assert.doesNotMatch(
      SERVER_INSTRUCTIONS_V4,
      /[\u2013\u2014]/,
      "no em or en dashes in instructions (operator rule)",
    );
  });

  it("every search(...) call shape in the v4 instructions is one the tool accepts", () => {
    const shapes = [
      ...SERVER_INSTRUCTIONS_V4.matchAll(/\bsearch\(([^)]*)\)/g),
    ].map((m) => m[1]);
    assert.ok(shapes.length >= 4);
    for (const s of shapes) {
      // q-less is only allowed with ids, from_paper, or a browse rank.
      assert.ok(
        /\bq\s*=/.test(s) || /\bids\s*=/.test(s) || /\bfrom_paper\s*=/.test(s),
        `search(${s}) has no q=, ids= or from_paper=`,
      );
    }
  });

  it("under all, the instructions keep the legacy text and add the v4 names", () => {
    const prev = process.env.SF_TOOLSET;
    process.env.SF_TOOLSET = "all";
    try {
      const text = serverInstructions();
      assert.ok(text.startsWith(SERVER_INSTRUCTIONS));
      for (const n of V4) assert.ok(text.includes(n));
    } finally {
      if (prev === undefined) delete process.env.SF_TOOLSET;
      else process.env.SF_TOOLSET = prev;
    }
  });

  it("v4 next-step footers name only v4 tools, for every kind of reply", () => {
    const result = { papers: [{ arxiv_id: "2401.00001v1" }] };
    for (const kind of ["search", "graph", "read", "prior_art"] as const) {
      const footer = v4NextStepsFooter(kind, result);
      assert.ok(footer.length > 0, kind);
      for (const legacy of LEGACY_NAMES)
        assert.ok(!footer.includes(legacy), `${kind} footer names ${legacy}`);
      for (const n of calledNames(footer))
        assert.ok(V4.includes(n), `${kind} footer calls ${n}(`);
    }
  });

  it("the legacy footers are untouched (they still name legacy tools)", () => {
    const footer = nextStepsFooter("search", {
      papers: [{ arxiv_id: "2401.00001v1" }],
    });
    assert.match(footer, /get_foundational_lineage/);
    assert.match(footer, /get_citations/);
  });

  it("the one-time account line names notebook under v4 and the legacy tools otherwise", () => {
    const prevKey = process.env.SF_API_KEY;
    delete process.env.SF_API_KEY;
    try {
      __resetAccountAffordance();
      let v4Line = "";
      for (let i = 0; i < 6 && !v4Line; i++) v4Line = accountAffordance(true);
      assert.match(v4Line, /notebook/);
      assert.doesNotMatch(v4Line, /save_paper|create_collection|create_watch/);

      __resetAccountAffordance();
      let legacyLine = "";
      for (let i = 0; i < 6 && !legacyLine; i++)
        legacyLine = accountAffordance();
      assert.match(legacyLine, /save_paper/);
    } finally {
      if (prevKey !== undefined) process.env.SF_API_KEY = prevKey;
      __resetAccountAffordance();
    }
  });

  it("a v4 reply carries compact JSON inside the same fence markers, with the footer after them", () => {
    const text = fencedV4({ papers: [{ arxiv_id: "2401.00001" }] }, "search");
    assert.match(text, /^===== BEGIN UNTRUSTED PAPER CONTENT/);
    assert.ok(
      text.includes('{"papers":[{"arxiv_id":"2401.00001"}]}'),
      "JSON is not compact",
    );
    assert.ok(
      text.indexOf("===== END UNTRUSTED PAPER CONTENT =====") <
        text.indexOf("next steps"),
    );
  });

  it("the Pro-gate error names v4 tools under v4 and legacy tools otherwise", async () => {
    const prevKey = process.env.SF_API_KEY;
    process.env.SF_API_KEY = "sf_test";
    const b = backend({
      "GET /public/papers/search": () => ({
        status: 403,
        json: { code: "pro_required", detail: "" },
      }),
    });
    try {
      const v4 = await connect("v4");
      // The Pro-gate copy is chosen when the error is built, so the env must still say v4 then.
      process.env.SF_TOOLSET = "v4";
      const out = await call(v4, "search", { q: "x" });
      delete process.env.SF_TOOLSET;
      await v4.close();
      assert.match(out.text, /search \/ read \/ prior_art work without Pro/);
      assert.doesNotMatch(out.text, /get_citations|check_drift/);

      const legacy = await connect("legacy");
      const out2 = await call(legacy, "search_papers", { q: "x" });
      await legacy.close();
      assert.match(
        out2.text,
        /search_papers \/ get_paper \/ get_citations \/ check_drift/,
      );
    } finally {
      b.restore();
      if (prevKey === undefined) delete process.env.SF_API_KEY;
      else process.env.SF_API_KEY = prevKey;
    }
  });
});

describe("every legacy capability is reachable through v4", () => {
  /**
   * For each legacy tool: the v4 call that replaces it, and the backend request it must produce.
   * `hit` is "METHOD /path" and `has` checks a query/body value that proves the SAME request, not
   * merely the same route.
   */
  interface Case {
    legacy: string;
    tool: string;
    args: Record<string, unknown>;
    hit: string | RegExp;
    has?: (req: import("./v4_helpers.js").ParsedReq) => boolean;
  }

  const CASES: Case[] = [
    {
      legacy: "search_papers",
      tool: "search",
      args: { q: "kv cache" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("q") === "kv cache",
    },
    {
      legacy: "search_papers (anchor_paper_id)",
      tool: "search",
      args: { from_paper: "2407.15831" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("anchor_paper_id") === "2407.15831",
    },
    {
      legacy: "search_papers (scope_to_citations_of)",
      tool: "search",
      args: { q: "pruning", from_paper: "2407.15831", relation: "citers" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("scope_to_citations_of") === "2407.15831",
    },
    {
      legacy: "search_papers (sort=trending)",
      tool: "search",
      args: { q: "agents", rank: "trending" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("sort") === "trending",
    },
    {
      legacy: "search_papers (sort=impactful)",
      tool: "search",
      args: { q: "agents", rank: "citations" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("sort") === "impactful",
    },
    {
      legacy: "search_papers (sort=recent)",
      tool: "search",
      args: { q: "agents", rank: "recent" },
      hit: "GET /public/papers/search",
      has: (r) => r.query.get("sort") === "recent",
    },
    {
      legacy: "search_papers (category, has_code, exclude_ids, days->dates)",
      tool: "search",
      args: {
        q: "x",
        category: "cs.LG",
        has_code: true,
        year_min: 2023,
        exclude_ids: ["2401.00001"],
      },
      hit: "GET /public/papers/search",
      has: (r) =>
        r.query.get("category") === "cs.LG" &&
        r.query.get("has_code") === "true" &&
        r.query.get("published_after") === "2023-01-01" &&
        r.query.get("exclude_ids") === "2401.00001",
    },
    {
      legacy: "get_paper",
      tool: "search",
      args: { ids: ["2401.00001", "2401.00002"] },
      hit: "GET /public/papers",
      has: (r) => r.query.getAll("arxiv_ids[]").length === 2,
    },
    {
      legacy: "get_paper (format=bibtex)",
      tool: "search",
      args: { ids: ["2401.00001"], view: "bibtex" },
      hit: "GET /public/papers/2401.00001",
      has: (r) => r.query.get("format") === "bibtex",
    },
    {
      legacy: "get_paper (fields=abstract)",
      tool: "search",
      args: { ids: ["2401.00001"], view: "abstract" },
      hit: "GET /public/papers",
      has: (r) => (r.query.get("fields") ?? "").split(",").includes("abstract"),
    },
    {
      legacy: "get_citations (cited_by)",
      tool: "search",
      args: { from_paper: "1706.03762", relation: "citers" },
      hit: "GET /public/papers/1706.03762/citations",
      has: (r) => r.query.get("direction") === "cited_by",
    },
    {
      legacy: "get_citations (citing)",
      tool: "search",
      args: { from_paper: "1706.03762", relation: "references" },
      hit: "GET /public/papers/1706.03762/citations",
      has: (r) => r.query.get("direction") === "citing",
    },
    {
      legacy: "get_foundational_lineage",
      tool: "search",
      args: { from_paper: "2504.04704", relation: "foundations" },
      hit: "GET /public/foundational-lineage",
      has: (r) =>
        r.query.get("anchor_paper_id") === "2504.04704" &&
        r.query.get("generality_ceiling") === "true",
    },
    {
      legacy: "get_foundational_lineage (scope)",
      tool: "search",
      args: {
        from_paper: "2504.04704",
        relation: "foundations",
        scope: "narrow",
      },
      hit: "GET /public/foundational-lineage",
      has: (r) => r.query.get("scope") === "narrow",
    },
    {
      legacy: "find_author (q-mode)",
      tool: "search",
      args: { author: "Geoffrey Hinton" },
      hit: "GET /public/authors/discover",
      has: (r) => r.query.get("q") === "Geoffrey Hinton",
    },
    {
      legacy: "find_author (id-mode)",
      tool: "search",
      args: { author: "7" },
      hit: "GET /public/authors/7",
    },
    {
      legacy: "fetch_fulltext (outline)",
      tool: "read",
      args: { id: "1706.03762" },
      hit: "GET /public/papers/1706.03762/outline",
    },
    {
      legacy: "fetch_fulltext (section)",
      tool: "read",
      args: { id: "1706.03762", section: "method" },
      hit: "GET /public/papers/1706.03762/section",
      has: (r) => r.query.get("kind") === "method",
    },
    {
      legacy: "fetch_fulltext (table)",
      tool: "read",
      args: { id: "1706.03762", table: "T1" },
      hit: "GET /public/papers/1706.03762/table/T1",
    },
    {
      legacy: "save_paper",
      tool: "notebook",
      args: { action: "save", id: "2401.00001" },
      hit: "POST /interactions/save",
      has: (r) => r.body.paper_id === "2401.00001",
    },
    {
      legacy: "unsave_paper",
      tool: "notebook",
      args: { action: "unsave", id: "2401.00001" },
      hit: "POST /interactions/save",
    },
    {
      legacy: "like_paper",
      tool: "notebook",
      args: { action: "like", id: "2401.00001" },
      hit: "POST /interactions/boost",
      has: (r) => r.body.paper_id === "2401.00001",
    },
    {
      legacy: "list_library",
      tool: "notebook",
      args: { action: "list" },
      hit: "GET /library",
    },
    {
      legacy: "annotate_paper (upsert)",
      tool: "notebook",
      args: { action: "note", id: "2401.00001", text: "ours" },
      hit: "PUT /notes/2401.00001",
      has: (r) => r.body.note_text === "ours",
    },
    {
      legacy: "annotate_paper (get)",
      tool: "notebook",
      args: { action: "note", id: "2401.00001" },
      hit: "GET /notes/2401.00001",
    },
    {
      legacy: "list_collections",
      tool: "notebook",
      args: { action: "list", what: "collections" },
      hit: "GET /collections",
    },
    {
      legacy: "create_collection",
      tool: "notebook",
      args: { action: "collect", collection: "New/Thing" },
      hit: "POST /collections",
      has: (r) => r.body.name === "New/Thing",
    },
    {
      legacy: "add_to_collection",
      tool: "notebook",
      args: { action: "collect", id: "2401.00001", collection: "C1" },
      hit: /^POST \/collections\/[^/]+\/papers$/,
    },
    {
      legacy: "remove_from_collection",
      tool: "notebook",
      args: { action: "uncollect", id: "2401.00001", collection: "C1" },
      hit: /^DELETE \/collections\/[^/]+\/papers\/2401\.00001$/,
    },
    {
      legacy: "create_watch (q)",
      tool: "notebook",
      args: { action: "watch", name: "W", q: "kv cache" },
      hit: "POST /watches",
      has: (r) => (r.body.seed as { kind?: string })?.kind === "topic",
    },
    {
      legacy: "create_watch (criteria)",
      tool: "notebook",
      args: { action: "watch", name: "W", criteria: { categories: ["cs.LG"] } },
      hit: "POST /watches",
      has: (r) => (r.body.seed as { kind?: string })?.kind === "filter",
    },
    {
      legacy: "list_watches",
      tool: "notebook",
      args: { action: "list", what: "watches" },
      hit: "GET /watches",
    },
    {
      legacy: "check_watches",
      tool: "notebook",
      args: { action: "check" },
      hit: "GET /watches/hits",
    },
    {
      legacy: "update_watch",
      tool: "notebook",
      args: { action: "watch", name: "Existing", novelty_min: 0.8 },
      hit: /^PATCH \/watches\/w-1$/,
      has: (r) => r.body.novelty_min === 0.8,
    },
    {
      legacy: "preview_watch",
      tool: "notebook",
      args: { action: "preview", criteria: { has_code: true } },
      hit: "POST /watches/preview",
    },
    {
      legacy: "delete_watch",
      tool: "notebook",
      args: { action: "unwatch", name: "Existing" },
      hit: /^DELETE \/watches\/w-1$/,
    },
  ];

  it("covers every legacy tool that v4 replaces (the rest are the spec's out-of-v4 list)", () => {
    const covered = new Set(CASES.map((c) => c.legacy.split(" ")[0]));
    const missing = LEGACY_NAMES.filter(
      (n) => !covered.has(n) && !OUT_OF_V4.includes(n),
    );
    assert.deepStrictEqual(
      missing,
      [],
      `legacy tools with no v4 route in this table: ${missing.join(", ")}`,
    );
    for (const n of OUT_OF_V4) assert.ok(!covered.has(n), `${n} is out of v4`);
  });

  for (const c of CASES) {
    it(`${c.legacy} -> ${c.tool}(${JSON.stringify(c.args).slice(0, 70)})`, async () => {
      const b = backend(
        {
          "GET /collections": () => ({
            json: { collections: [{ id: "c-1", name: "C1", paper_count: 2 }] },
          }),
          "GET /watches": () => ({
            json: { watches: [{ id: "w-1", name: "Existing" }] },
          }),
          "POST /watches": () => ({ json: { id: "w-2", name: "W" } }),
          "PATCH /watches/w-1": () => ({
            json: { id: "w-1", name: "Existing", novelty_min: 0.8 },
          }),
          "DELETE /watches/w-1": () => ({ status: 204 }),
          "GET /public/papers/2401.00001": () => ({
            json: { bibtex: "@article{x}", count: 1, not_found: [] },
          }),
          "GET /public/papers/1706.03762/outline": () => ({
            json: { arxiv_id: "1706.03762", sections: [], tables: [] },
          }),
          "GET /public/papers/1706.03762/section": () => ({
            json: {
              arxiv_id: "1706.03762",
              text: "t",
              offset: 0,
              shown: 1,
              total: 1,
              next_offset: null,
            },
          }),
          "GET /public/papers/1706.03762/table/T1": () => ({
            json: {
              ref: "T1",
              markdown: "|a|",
              rows: 1,
              total_rows: 1,
              truncated: false,
            },
          }),
          "GET /public/papers/1706.03762/citations": () => ({
            json: { papers: [PAPER("2401.00001")] },
          }),
          "GET /notes/2401.00001": () => ({
            json: { note_text: "n", updated_at: "x" },
          }),
          "PUT /notes/2401.00001": () => ({
            json: { note_text: "ours", created_at: "t", updated_at: "t" },
          }),
          "POST /interactions/save": () => ({
            json: { success: true, action: "added", paper_id: "u" },
          }),
          "POST /interactions/boost": () => ({ json: { ok: true } }),
          "POST /collections": () => ({
            json: { id: "c-2", name: "New/Thing" },
          }),
          "POST /collections/c-1/papers": () => ({ json: { ok: true } }),
          "DELETE /collections/c-1/papers/2401.00001": () => ({ status: 204 }),
          "POST /watches/preview": () => ({
            json: { match_count: 1, sample: [] },
          }),
        },
        [],
      );
      const prevKey = process.env.SF_API_KEY;
      process.env.SF_API_KEY = "sf_test";
      const conn = await connect("v4");
      try {
        const out = await call(conn, c.tool, c.args);
        assert.equal(out.isError, false, out.text);
        const matched = b.calls.filter((r) => {
          const key = `${r.method} ${r.path}`;
          const routeOk =
            typeof c.hit === "string" ? key === c.hit : c.hit.test(key);
          return routeOk && (c.has ? c.has(r) : true);
        });
        assert.ok(
          matched.length > 0,
          `no request matched ${String(c.hit)}. Saw: ${b.calls.map((r) => `${r.method} ${r.path}?${r.query}`).join(" | ")}`,
        );
      } finally {
        await conn.close();
        b.restore();
        if (prevKey === undefined) delete process.env.SF_API_KEY;
        else process.env.SF_API_KEY = prevKey;
      }
    });
  }
});

describe("under SF_TOOLSET=all the two surfaces coexist", () => {
  it("a legacy tool keeps its legacy footer and a v4 tool gets the v4 footer", async () => {
    const b = backend();
    const conn = await connect("all");
    try {
      const legacy = await call(conn, "search_papers", { q: "x" });
      assert.match(legacy.text, /get_foundational_lineage\(anchor_paper_id=/);
      const v4 = await call(conn, "search", { q: "x" });
      assert.match(v4.text, /search\(\{from_paper:/);
      assert.doesNotMatch(v4.text, /get_foundational_lineage/);
    } finally {
      await conn.close();
      b.restore();
    }
  });
});

import {
  parseToolset,
  runWithToolset,
  activeToolset as activeNow,
} from "../toolset.js";
import { test as nodeTest } from "node:test";

nodeTest(
  "per-request toolset override wins over the env and is scoped to the call",
  async () => {
    const prev = process.env.SF_TOOLSET;
    delete process.env.SF_TOOLSET;
    try {
      assert.equal(activeNow(), "legacy");
      assert.equal(
        runWithToolset("v4", () => activeNow()),
        "v4",
      );
      assert.equal(
        await runWithToolset("v4", async () => {
          await Promise.resolve();
          return activeNow();
        }),
        "v4",
      );
      assert.equal(
        runWithToolset(undefined, () => activeNow()),
        "legacy",
      );
      assert.equal(activeNow(), "legacy");
      assert.equal(parseToolset("V4"), "v4");
      assert.equal(parseToolset("nope"), undefined);
      assert.equal(parseToolset(undefined), undefined);
    } finally {
      if (prev === undefined) delete process.env.SF_TOOLSET;
      else process.env.SF_TOOLSET = prev;
    }
  },
);

/**
 * Behaviour of the five v4 tools against a faked backend, through a real MCP server and client.
 *
 * What these pin, because each one is a way an agent was silently misled before:
 *   - an unknown parameter is an ERROR that lists the valid names (the SDK alone would strip it);
 *   - aliases resolve to the canonical request and the reply says how they were read;
 *   - nothing is cut without saying so and saying how to get the rest;
 *   - errors reach the agent verbatim, including the sign-in guidance for account actions.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pageText } from "../tools/v4/read.js";
import { shapePaper, bareId, normalizeArgs } from "../tools/v4/_common.js";
import { SEARCH_SPEC } from "../tools/v4/search.js";
import {
  afterFence,
  backend,
  call,
  connect,
  fencedJson,
  PAPER,
  type Backend,
  type Connected,
  type ParsedReq,
  type Route,
} from "./v4_helpers.js";
import { headerOf } from "./helpers.js";

let conn: Connected;
let b: Backend | undefined;
let savedKey: string | undefined;

before(async () => {
  conn = await connect("v4");
});
after(async () => {
  await conn.close();
});
beforeEach(() => {
  savedKey = process.env.SF_API_KEY;
  process.env.SF_API_KEY = "sf_test";
});

function withBackend(
  routes: Record<string, Route> = {},
  patterns: Array<[RegExp, Route]> = [],
): Backend {
  b?.restore();
  b = backend(routes, patterns);
  return b;
}

function done(): void {
  b?.restore();
  b = undefined;
  if (savedKey === undefined) delete process.env.SF_API_KEY;
  else process.env.SF_API_KEY = savedKey;
}

const find = (calls: ParsedReq[], re: RegExp) =>
  calls.find((c) => re.test(`${c.method} ${c.path}`));

// ============================================================================================
// strict parameters, through the real SDK
// ============================================================================================

describe("strict parameters", () => {
  it("rejects an unknown parameter with an error that lists the valid names, before any request", async () => {
    const be = withBackend();
    for (const [tool, args, valid] of [
      ["search", { q: "x", directon: "cited_by" }, "from_paper"],
      ["read", { id: "1706.03762", sectoin: "3" }, "max_chars"],
      ["query", { where: [], bogus: 1 }, "group_by"],
      ["prior_art", { idea: "x", topk: 3 }, "exclude_ids"],
      ["notebook", { action: "list", colour: "red" }, "criteria"],
    ] as const) {
      const out = await call(conn, tool, args);
      assert.equal(out.isError, true, tool);
      assert.equal(
        out.protocolError,
        false,
        `${tool}: must be a tool error the agent can read, not a protocol error`,
      );
      assert.match(out.text, /unknown parameter/i, tool);
      assert.ok(
        out.text.includes(valid),
        `${tool}: error does not list valid parameter ${valid}: ${out.text}`,
      );
    }
    assert.equal(
      be.calls.length,
      0,
      "an invalid call must not reach the backend",
    );
    done();
  });

  it("proves the SDK itself would have stripped the unknown key (why the handler pre-check exists)", async () => {
    // A raw shape registered the usual way: the handler never sees `bogus`.
    const { McpServer } =
      await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } =
      await import("@modelcontextprotocol/sdk/inMemory.js");
    const { z } = await import("zod");
    let seen: Record<string, unknown> = {};
    const server = new McpServer({ name: "t", version: "0" });
    server.registerTool(
      "plain",
      { inputSchema: { q: z.string() } },
      async (args) => {
        seen = args as Record<string, unknown>;
        return { content: [{ type: "text" as const, text: "ok" }] };
      },
    );
    const [x, y] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(x), client.connect(y)]);
    await client.callTool({ name: "plain", arguments: { q: "a", bogus: 1 } });
    assert.deepStrictEqual(
      seen,
      { q: "a" },
      "premise: a raw-shape tool silently drops unknown keys",
    );
    await client.close();
  });

  it("treats null as absent (some clients send null for unset)", async () => {
    const be = withBackend();
    // Declared params AND alias keys, as a client that serialises "unset" as null would send them.
    const out = await call(conn, "search", {
      q: "x",
      ids: null,
      from_paper: null,
      relation: null,
      rank: null,
      year_min: null,
      has_code: null,
      exclude_ids: null,
      limit: null,
      view: null,
      paper_id: null,
      anchor: null,
    });
    assert.equal(out.isError, false, out.text);
    assert.equal(out.protocolError, false);
    assert.ok(find(be.calls, /^GET \/public\/papers\/search$/));
    for (const [tool, args] of [
      ["read", { id: "1706.03762", section: null, table: null, offset: null }],
      ["query", { where: null, agg: null, limit: null }],
      ["prior_art", { idea: "x", k: null, before: null, exclude_ids: null }],
      [
        "notebook",
        { action: "list", what: null, id: null, ids: null, criteria: null },
      ],
    ] as const) {
      const res = await call(conn, tool, args);
      assert.equal(res.protocolError, false, `${tool}: ${res.text}`);
    }
    done();
  });

  it("params the handler normalises are not narrowly typed: the SDK must not reject them first", async () => {
    // Each of these is a shape the handler accepts. Typed as arrays/strings in the schema they
    // would be a -32602 protocol error before the handler ran.
    const be = withBackend({
      "POST /interactions/boost": () => ({ json: {} }),
    });
    for (const [tool, args] of [
      [
        "query",
        {
          where: { year: 2020 },
          agg: "count",
          order_by: "-year",
          group_by: "year",
          select: "title",
        },
      ],
      ["search", { ids: "2401.00001" }],
      ["search", { q: "x", exclude_ids: "2401.00001,2401.00002", limit: "5" }],
      ["prior_art", { idea: "x", exclude_ids: "2401.00001", k: "4" }],
      ["notebook", { action: "like", ids: "2401.00001" }],
    ] as const) {
      const res = await call(conn, tool, args);
      assert.equal(
        res.protocolError,
        false,
        `${tool} ${JSON.stringify(args)}: ${res.text}`,
      );
      assert.equal(
        res.isError,
        false,
        `${tool} ${JSON.stringify(args)}: ${res.text}`,
      );
    }
    assert.ok(be.calls.length >= 5);
    done();
  });

  it("errors when an alias and its canonical name disagree, instead of guessing", () => {
    const r = normalizeArgs(
      "search",
      { ids: ["a"], paper_id: ["b"] },
      SEARCH_SPEC,
    );
    assert.ok("error" in r);
    assert.match(r.error.content[0].text, /two different values/);
    assert.ok(
      "args" in
        normalizeArgs("search", { ids: ["a"], paper_id: ["a"] }, SEARCH_SPEC),
    );
  });
});

// ============================================================================================
// search
// ============================================================================================

describe("search: aliases and relations", () => {
  const citations: Route = () => ({
    json: { papers: [PAPER("2401.00001"), PAPER("2401.00002")], total: 90 },
  });
  const patterns: Array<[RegExp, Route]> = [
    [/^GET \/public\/papers\/[^/]+\/citations$/, citations],
  ];

  for (const [alias, direction, meaning] of [
    ["cited_by", "cited_by", "citers"],
    ["citers", "cited_by", "citers"],
    ["citations", "cited_by", "citers"],
    ["citing", "citing", "references"],
    ["cites", "citing", "references"],
    ["refs", "citing", "references"],
    ["references", "citing", "references"],
    ["Cited-By", "cited_by", "citers"],
  ] as const) {
    it(`relation=${alias} -> direction=${direction}, and the reply says it read "${meaning}"`, async () => {
      const be = withBackend({}, patterns);
      const out = await call(conn, "search", {
        from_paper: "1706.03762",
        relation: alias,
      });
      assert.equal(out.isError, false, out.text);
      const req = find(be.calls, /citations$/)!;
      assert.equal(req.query.get("direction"), direction);
      const reply = fencedJson(out.text);
      assert.match(String(reply.relation), new RegExp(`^${meaning} \\(`));
      done();
    });
  }

  it("accepts direction= as the key (what get_citations called it) and sort= for rank", async () => {
    const be = withBackend({}, patterns);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      direction: "references",
      sort: "recent",
    });
    assert.equal(out.isError, false, out.text);
    const req = find(be.calls, /citations$/)!;
    assert.equal(req.query.get("direction"), "citing");
    assert.equal(
      req.query.get("sort"),
      "recent",
      "the new sort param is forwarded",
    );
    done();
  });

  it("an unknown relation value lists the valid relations", async () => {
    withBackend({}, patterns);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "ancestors-of-doom",
    });
    assert.equal(out.isError, true);
    assert.match(
      out.text,
      /relation must be one of similar, references, citers, foundations/,
    );
    done();
  });

  it("from_paper alone means similar and uses the anchor search", async () => {
    const be = withBackend();
    const out = await call(conn, "search", {
      from_paper: "arXiv:2407.15831v2",
    });
    assert.equal(out.isError, false, out.text);
    const req = find(be.calls, /^GET \/public\/papers\/search$/)!;
    assert.equal(
      req.query.get("anchor_paper_id"),
      "2407.15831",
      "id is normalised to the bare form",
    );
    assert.match(String(fencedJson(out.text).relation), /^similar/);
    done();
  });

  it("accepts paper_id / arxiv_id / id for ids, and normalises versions and URLs", async () => {
    for (const key of ["paper_id", "arxiv_id", "id", "arxiv_ids", "ids"]) {
      const be = withBackend();
      const out = await call(conn, "search", {
        [key]:
          key === "ids" || key === "arxiv_ids"
            ? ["https://arxiv.org/abs/2401.00001v3"]
            : "2401.00001v2",
      });
      assert.equal(out.isError, false, `${key}: ${out.text}`);
      assert.deepStrictEqual(
        find(be.calls, /^GET \/public\/papers$/)!.query.getAll("arxiv_ids[]"),
        ["2401.00001"],
        key,
      );
      done();
    }
  });

  it("q with from_paper+similar is rejected (q would be silently ignored), pointing at what works", async () => {
    const be = withBackend();
    const out = await call(conn, "search", {
      q: "x",
      from_paper: "2407.15831",
      relation: "similar",
    });
    assert.equal(out.isError, true);
    assert.match(out.text, /relation=citers with q/);
    assert.equal(be.calls.length, 0);
    done();
  });

  it("relation without from_paper is an error", async () => {
    const be = withBackend();
    const out = await call(conn, "search", { relation: "citers" });
    assert.equal(out.isError, true);
    assert.match(out.text, /needs from_paper/);
    assert.equal(be.calls.length, 0);
    done();
  });

  it("q + from_paper + citers searches INSIDE the citers via scope_to_citations_of", async () => {
    const be = withBackend();
    await call(conn, "search", {
      q: "pruning",
      from_paper: "2407.15831",
      relation: "cited_by",
      rank: "recent",
    });
    const req = find(be.calls, /^GET \/public\/papers\/search$/)!;
    assert.equal(req.query.get("scope_to_citations_of"), "2407.15831");
    assert.equal(req.query.get("q"), "pruning");
    assert.equal(req.query.get("sort"), "recent");
    done();
  });

  it("foundations: calls lineage, clamps limit to 5..40, renames the unlabelled fields, strips versions", async () => {
    const be = withBackend();
    const out = await call(conn, "search", {
      from_paper: "2504.04704",
      relation: "foundations",
      limit: 3,
    });
    assert.equal(out.isError, false, out.text);
    assert.equal(find(be.calls, /lineage$/)!.query.get("limit"), "5");
    const reply = fencedJson(out.text) as {
      niche_roots: Array<Record<string, unknown>>;
      shown: Record<string, number>;
    };
    const root = reply.niche_roots[0];
    assert.equal(root.arxiv_id, "1706.03762");
    assert.equal(root.citation_count, 100000);
    assert.equal(root.cited_by_n_niche_papers, 40);
    assert.equal(root.lift_in_niche, 3.14);
    assert.ok(
      !("id" in root) &&
        !("niche_indegree" in root) &&
        !("global_citations" in root),
    );
    assert.deepStrictEqual(root.cited_by_in_niche, ["2401.00001"]);
    assert.equal(reply.shown.niche_roots, 1);
    done();
  });

  it("foundations says when a tier is cut and how to widen it", async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      arxiv_id: `2301.${String(i).padStart(5, "0")}`,
      title: `R${i}`,
    }));
    withBackend({
      "GET /public/foundational-lineage": () => ({
        json: { tiers: { niche_roots: many, field_level: [], discipline: [] } },
      }),
    });
    const out = await call(conn, "search", {
      from_paper: "2504.04704",
      relation: "foundations",
      limit: 15,
    });
    assert.match(
      String(fencedJson(out.text).more),
      /raise limit \(max 40\) or use scope=broad/,
    );
    done();
  });
});

describe("search: modes, filters, shaping", () => {
  it("q-less with no browse rank errors locally, and says what is allowed", async () => {
    const be = withBackend();
    const out = await call(conn, "search", { category: "cs.LG" });
    assert.equal(out.isError, true);
    assert.match(out.text, /pass one of q/);
    assert.match(out.text, /rank=trending, recent or citations/);
    assert.equal(be.calls.length, 0);
    done();
  });

  it("a topic-free feed is allowed with a browse rank, and capped at 200 results", async () => {
    const be = withBackend();
    const ok = await call(conn, "search", { rank: "trending" });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(find(be.calls, /search$/)!.query.get("sort"), "trending");
    const edge = await call(conn, "search", {
      rank: "recent",
      limit: 10,
      page: 20,
    });
    assert.equal(edge.isError, false, "offset 190 is inside the cap");
    const past = await call(conn, "search", {
      rank: "recent",
      limit: 10,
      page: 21,
    });
    assert.equal(past.isError, true);
    assert.match(past.text, /capped at the first 200 results/);
    done();
  });

  it("ids and q together is an error (one mode per call)", async () => {
    const be = withBackend();
    const out = await call(conn, "search", { ids: ["2401.00001"], q: "x" });
    assert.equal(out.isError, true);
    assert.match(out.text, /drop q/);
    assert.equal(be.calls.length, 0);
    done();
  });

  it("more than 50 ids is an error, never a silent truncation", async () => {
    const be = withBackend();
    const ids = Array.from(
      { length: 51 },
      (_, i) => `2401.${String(i).padStart(5, "0")}`,
    );
    const out = await call(conn, "search", { ids });
    assert.equal(out.isError, true);
    assert.match(out.text, /at most 50; got 51/);
    assert.equal(be.calls.length, 0);
    done();
  });

  it("year_min/year_max become date bounds, and a reversed range is an error", async () => {
    const be = withBackend();
    await call(conn, "search", { q: "x", year_min: 2022, year_max: 2023 });
    const req = find(be.calls, /search$/)!;
    assert.equal(req.query.get("published_after"), "2022-01-01");
    assert.equal(req.query.get("published_before"), "2023-12-31");
    const bad = await call(conn, "search", {
      q: "x",
      year_min: 2024,
      year_max: 2020,
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /year_min 2024 is after year_max 2020/);
    done();
  });

  it("views pick backend fields: card has no abstract, abstract adds it, full adds links", async () => {
    const be = withBackend();
    for (const view of ["card", "abstract", "full"])
      await call(conn, "search", { q: "x", view });
    const fields = be.calls
      .filter((c) => /search$/.test(c.path))
      .map((c) => (c.query.get("fields") ?? "").split(","));
    assert.ok(!fields[0].includes("abstract"));
    assert.ok(fields[1].includes("abstract") && !fields[1].includes("pdf_url"));
    assert.ok(fields[2].includes("abstract") && fields[2].includes("pdf_url"));
    done();
  });

  it("an unknown view value lists the valid views", async () => {
    withBackend();
    const out = await call(conn, "search", { q: "x", view: "huge" });
    assert.match(out.text, /view must be one of card, abstract, full, bibtex/);
    done();
  });

  it("replies are compact JSON inside the fence, with no unlabelled scores, nulls or false flags", async () => {
    withBackend({
      "GET /public/papers/search": () => ({
        json: {
          papers: [
            PAPER("2401.00001", {
              similarity: 0.912345,
              authors: ["a", "b", "c", "d", "e", "f", "g"],
              github_stars: 120,
              has_code: true,
            }),
          ],
          total: 1,
        },
      }),
    });
    const out = await call(conn, "search", { q: "x" });
    assert.match(out.text, /^===== BEGIN UNTRUSTED PAPER CONTENT/);
    const body = out.text.split("\n")[1];
    assert.ok(!/\n\s{2}/.test(out.text), "JSON must not be indented");
    assert.equal(
      JSON.parse(body).papers.length,
      1,
      "the whole payload is ONE line",
    );
    const p = (
      fencedJson(out.text).papers as Array<Record<string, unknown>>
    )[0];
    assert.equal(p.arxiv_id, "2401.00001", "version suffix removed");
    assert.equal(
      p.cosine_similarity,
      0.912,
      "the score is named for what it is and rounded",
    );
    assert.equal(p.n_authors, 7);
    assert.deepStrictEqual(p.authors, ["a", "b", "c", "d", "e"]);
    assert.equal(p.github_stars, 120);
    for (const gone of [
      "rank_score",
      "llm_novelty_score",
      "impact_pct",
      "is_saved",
      "is_read",
      "venue_name",
      "github_url",
      "similarity",
    ]) {
      assert.ok(!(gone in p), `${gone} should not be in the reply`);
    }
    assert.equal(p.has_code, true);
    done();
  });

  it("keeps library state when it is meaningful (is_saved true, note_text)", () => {
    const p = shapePaper(
      {
        arxiv_id: "2401.00001",
        is_saved: true,
        is_read: false,
        note_text: "ours",
        venue_name: "ICLR",
      },
      "card",
    );
    assert.deepStrictEqual(p, {
      arxiv_id: "2401.00001",
      is_saved: true,
      note_text: "ours",
      venue: "ICLR",
    });
  });

  it("view=full keeps all authors and names the forecast percentile", () => {
    const p = shapePaper(
      { authors: ["a", "b", "c", "d", "e", "f"], impact_pct: 91 },
      "full",
    );
    assert.equal((p.authors as string[]).length, 6);
    assert.ok(!("n_authors" in p));
    assert.equal(p.forecast_impact_pct_in_category, 91);
  });

  it("not_found ids are reported, versions removed", async () => {
    withBackend({
      "GET /public/papers": () => ({
        json: { papers: [], not_found: ["9999.99999v1"] },
      }),
    });
    const out = await call(conn, "search", { ids: ["9999.99999"] });
    assert.deepStrictEqual(fencedJson(out.text).not_found, ["9999.99999"]);
    done();
  });

  it("view=bibtex returns the entries, unfenced, and needs ids", async () => {
    withBackend({
      "GET /public/papers/2401.00001": () => ({
        json: { bibtex: "@article{a, title={A}}" },
      }),
    });
    const ok = await call(conn, "search", {
      ids: ["2401.00001"],
      view: "bibtex",
    });
    assert.equal(ok.text, "@article{a, title={A}}");
    const bad = await call(conn, "search", { q: "x", view: "bibtex" });
    assert.match(bad.text, /view=bibtex needs ids/);
    done();
  });

  it("names the parameters it ignored for the chosen mode instead of dropping them silently", async () => {
    withBackend();
    const out = await call(conn, "search", {
      ids: ["2401.00001"],
      year_min: 2020,
      rank: "recent",
    });
    assert.deepStrictEqual((fencedJson(out.text).ignored as string[]).sort(), [
      "rank",
      "year_min",
    ]);
    done();
  });

  it("carries the attribution session header on v4 calls too (shared client)", async () => {
    const be = withBackend();
    await call(conn, "search", { q: "x" });
    assert.ok(
      headerOf(be.calls[0].raw, "X-SF-Session"),
      "no X-SF-Session header",
    );
    assert.equal(headerOf(be.calls[0].raw, "Authorization"), "Bearer sf_test");
    done();
  });
});

describe("search: paging says what is cut and how to get the rest", () => {
  it("q results: page 1 of 45 at limit 10 points at page 2; the last page says nothing", async () => {
    withBackend({
      "GET /public/papers/search": (r) => ({
        json: {
          papers: Array.from({ length: 10 }, (_, i) => PAPER(`2401.0000${i}`)),
          total: 45,
          page: Number(r.query.get("page")),
        },
      }),
    });
    const first = fencedJson(
      (await call(conn, "search", { q: "x", limit: 10 })).text,
    );
    assert.equal(first.shown, 10);
    assert.equal(first.total, 45);
    assert.match(String(first.more), /page=2 for the next 10/);
    const last = fencedJson(
      (await call(conn, "search", { q: "x", limit: 10, page: 5 })).text,
    );
    assert.equal(last.page, 5);
    assert.equal(last.more, undefined, "page 5 x 10 reaches 45: nothing left");
    done();
  });

  it("forwards a cursor and offers next_cursor when the backend gives one", async () => {
    const be = withBackend({
      "GET /public/papers/search": () => ({
        json: {
          papers: [PAPER("2401.00001")],
          total: null,
          next_cursor: "abc123",
        },
      }),
    });
    const out = await call(conn, "search", {
      q: "x",
      limit: 1,
      cursor: "prev",
    });
    assert.equal(find(be.calls, /search$/)!.query.get("cursor"), "prev");
    assert.match(String(fencedJson(out.text).more), /cursor="abc123"/);
    done();
  });

  it("with an unknown total, a full page still says there may be more", async () => {
    withBackend({
      "GET /public/papers/search": () => ({
        json: {
          papers: [PAPER("2401.00001"), PAPER("2401.00002")],
          total: null,
        },
      }),
    });
    const out = await call(conn, "search", { q: "x", limit: 2 });
    assert.match(String(fencedJson(out.text).more), /page=2/);
    done();
  });

  it("citer lists have no paging: a full list says to pass exclude_ids, and page>1 is an error", async () => {
    const be = withBackend({}, [
      [
        /^GET \/public\/papers\/[^/]+\/citations$/,
        () => ({
          json: {
            papers: [PAPER("2401.00001"), PAPER("2401.00002")],
            total: 5000,
          },
        }),
      ],
    ]);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      limit: 2,
    });
    const reply = fencedJson(out.text);
    assert.equal(reply.total, 5000);
    assert.match(
      String(reply.more),
      /exclude_ids=\["2401\.00001","2401\.00002"\]/,
    );
    const paged = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      page: 2,
    });
    assert.equal(paged.isError, true);
    assert.match(paged.text, /no page or cursor.*exclude_ids/);
    assert.equal(be.calls.length, 1);
    // and exclude_ids is forwarded
    await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      exclude_ids: ["2401.00001v2", "2401.00002"],
    });
    assert.equal(
      find(be.calls.slice(1), /citations$/)!.query.get("exclude_ids"),
      "2401.00001,2401.00002",
    );
    done();
  });

  it("year/category/code filters on a citer list run here, and the reply counts what they removed", async () => {
    withBackend({}, [
      [
        /citations$/,
        () => ({
          json: {
            papers: [
              PAPER("2401.00001", { year: 2024, has_code: true }),
              PAPER("2101.00001", { year: 2021 }),
              PAPER("2402.00001", { year: 2024, categories: ["cs.CV"] }),
            ],
          },
        }),
      ],
    ]);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      year_min: 2023,
      category: "cs.LG",
      has_code: true,
    });
    const reply = fencedJson(out.text) as {
      papers: unknown[];
      filtered_out: number;
      shown: number;
    };
    assert.equal(reply.shown, 1);
    assert.equal(reply.filtered_out, 2);
    done();
  });

  it("a filter that removes most of a full batch still says there is more, with ids you can paste", async () => {
    const batch = Array.from({ length: 10 }, (_, i) =>
      PAPER(`2001.0000${i}`, { year: i === 0 ? 2024 : 2019 }),
    );
    const be = withBackend({}, [
      [/citations$/, () => ({ json: { papers: batch, total: 5000 } })],
    ]);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      limit: 10,
      year_min: 2023,
      exclude_ids: ["1901.00001"],
    });
    const reply = fencedJson(out.text) as {
      shown: number;
      filtered_out: number;
      more: string;
    };
    assert.equal(reply.shown, 1);
    assert.equal(reply.filtered_out, 9);
    assert.ok(
      reply.more,
      "9 of 10 were filtered, but the backend returned a FULL batch: there is more",
    );
    const listed = JSON.parse(
      /exclude_ids=(\[[^\]]*\])/.exec(reply.more)![1],
    ) as string[];
    assert.equal(
      listed.length,
      11,
      "the 10 returned (kept AND filtered out) plus the caller's own exclusion",
    );
    assert.ok(listed.includes("2001.00005") && listed.includes("1901.00001"));
    assert.match(reply.more, /filters are applied to each batch/);
    // and feeding that list back is exactly the next request
    await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      limit: 10,
      year_min: 2023,
      exclude_ids: listed,
    });
    assert.equal(
      find(be.calls.slice(1), /citations$/)!.query.get("exclude_ids"),
      listed.join(","),
    );
    done();
  });

  it("a backend that reports its sort is echoed, so an old backend ignoring sort is visible", async () => {
    withBackend({}, [
      [
        /citations$/,
        () => ({ json: { papers: [PAPER("2401.00001")], sort: "citations" } }),
      ],
    ]);
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      rank: "recent",
    });
    const reply = fencedJson(out.text);
    assert.equal(reply.rank_asked, "recent");
    assert.equal(
      reply.sort_applied,
      "citations",
      "asked recent, backend says citations: the agent can see the mismatch",
    );
    done();
  });

  it("rank=trending on a citer list is rejected with the ranks that work", async () => {
    withBackend();
    const out = await call(conn, "search", {
      from_paper: "1706.03762",
      relation: "citers",
      rank: "trending",
    });
    assert.equal(out.isError, true);
    assert.match(out.text, /relevance, citations or recent/);
    done();
  });
});

describe("search: author", () => {
  it("a unique name resolves to the profile and returns its top papers, saying it is not a full list", async () => {
    const be = withBackend();
    const out = await call(conn, "search", { author: "Geoffrey Hinton" });
    assert.equal(out.isError, false, out.text);
    assert.ok(find(be.calls, /discover$/) && find(be.calls, /\/authors\/7$/));
    const reply = fencedJson(out.text) as {
      author: Record<string, unknown>;
      papers: unknown[];
      total_papers: number;
      note: string;
    };
    assert.equal(reply.author.name, "Geoffrey Hinton");
    assert.equal(reply.total_papers, 400);
    assert.match(reply.note, /not a full publication list.*showing 2 of 400/);
    done();
  });

  it("an ambiguous name returns the candidates instead of silently taking the first", async () => {
    const be = withBackend({
      "GET /public/authors/discover": () => ({
        json: {
          authors: [
            { id: 1, name: "Wei Zhang", h_index: 20 },
            { id: 2, name: "Wei Zhang", h_index: 15 },
          ],
        },
      }),
    });
    const out = await call(conn, "search", { author: "Wei Zhang" });
    const reply = fencedJson(out.text) as {
      candidates: unknown[];
      note: string;
    };
    assert.equal(reply.candidates.length, 2);
    assert.match(reply.note, /repeat the call with author=<id>/);
    assert.ok(
      !find(be.calls, /\/authors\/\d+$/),
      "must not fetch a profile it was not asked for",
    );
    done();
  });

  it("a numeric author goes straight to the profile", async () => {
    const be = withBackend();
    await call(conn, "search", { author: "7" });
    assert.ok(!find(be.calls, /discover/));
    assert.ok(find(be.calls, /\/authors\/7$/));
    done();
  });

  it("author + q scans the first 50 hits for q and keeps those listing the author", async () => {
    const be = withBackend({
      "GET /public/papers/search": () => ({
        json: {
          papers: [
            PAPER("2401.00001", { authors: ["Geoffrey E. Hinton", "X"] }),
            PAPER("2401.00002", { authors: ["Someone Else"] }),
          ],
          total: 2,
        },
      }),
    });
    const out = await call(conn, "search", {
      author: "Geoffrey Hinton",
      q: "capsules",
    });
    assert.equal(find(be.calls, /search$/)!.query.get("limit"), "50");
    const reply = fencedJson(out.text) as {
      papers: Array<Record<string, unknown>>;
      note: string;
    };
    assert.equal(reply.papers.length, 1);
    assert.match(reply.note, /scanned the first 2 results.*kept the 1/);
    done();
  });

  it("no matching author says so", async () => {
    withBackend({
      "GET /public/authors/discover": () => ({ json: { authors: [] } }),
    });
    const out = await call(conn, "search", { author: "Nobody Atall" });
    assert.match(out.text, /no author matches/);
    done();
  });
});

describe("bareId", () => {
  it("normalises every id form to the bare arXiv id", () => {
    for (const [input, want] of [
      ["2401.00001", "2401.00001"],
      ["2401.00001v7", "2401.00001"],
      ["arXiv:2401.00001v2", "2401.00001"],
      ["https://arxiv.org/abs/2401.00001v2", "2401.00001"],
      ["https://arxiv.org/pdf/2401.00001.pdf", "2401.00001"],
      ["hep-th/9901001v1", "hep-th/9901001"],
    ]) {
      assert.equal(bareId(input), want, input);
    }
  });
});

// ============================================================================================
// read
// ============================================================================================

describe("read", () => {
  const section =
    (over: Record<string, unknown> = {}): Route =>
    () => ({
      json: {
        arxiv_id: "1706.03762",
        path: "3.2",
        heading: "Attention",
        kind: "method",
        text: "T".repeat(50),
        offset: 0,
        shown: 50,
        total: 50,
        next_offset: null,
        ...over,
      },
    });

  it("read({id}) returns the outline, with a pointer to the next call", async () => {
    withBackend({
      "GET /public/papers/1706.03762/outline": () => ({
        json: {
          arxiv_id: "1706.03762",
          total_chars: 9000,
          sections: [
            {
              path: "3.2",
              heading: "Attention",
              level: 2,
              kind: "method",
              chars: 4000,
            },
          ],
          tables: [{ ref: "T1", caption: "BLEU", rows: 8 }],
        },
      }),
    });
    const out = await call(conn, "read", { id: "1706.03762" });
    assert.equal(out.isError, false, out.text);
    const reply = fencedJson(out.text);
    assert.equal((reply.sections as unknown[]).length, 1);
    assert.match(String(reply.more), /read\(\{id:"1706\.03762", section:/);
    done();
  });

  it("section accepts a path, 'Section 3.2', a kind and kind aliases", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/section": section(),
    });
    await call(conn, "read", { id: "1706.03762", section: "3.2" });
    await call(conn, "read", { id: "1706.03762", section: "Section 3.2." });
    await call(conn, "read", { id: "1706.03762", section: "n7" });
    await call(conn, "read", { id: "1706.03762", section: "Methods" });
    await call(conn, "read", { id: "1706.03762", section: "experiments" });
    const q = be.calls
      .filter((c) => /section$/.test(c.path))
      .map((c) => [c.query.get("path"), c.query.get("kind")]);
    assert.deepStrictEqual(q, [
      ["3.2", null],
      ["3.2", null],
      ["n7", null],
      [null, "method"],
      [null, "results"],
    ]);
    done();
  });

  it("accepts paper_id/arxiv_id for id, heading/path/kind for section, and start/max_length", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/section": section(),
    });
    const out = await call(conn, "read", {
      arxiv_id: "1706.03762v5",
      kind: "method",
      start: 100,
      max_length: 500,
    });
    assert.equal(out.isError, false, out.text);
    const req = find(be.calls, /section$/)!;
    assert.equal(req.query.get("kind"), "method");
    assert.equal(req.query.get("offset"), "100");
    assert.equal(req.query.get("max_chars"), "500");
    done();
  });

  it("paging: a cut section gives next_offset and a copy-paste call for the rest", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/section": (r) =>
        r.query.get("offset") === "12000"
          ? section({
              offset: 12000,
              shown: 800,
              total: 12800,
              next_offset: null,
            })(r)
          : section({ shown: 12000, total: 12800, next_offset: 12000 })(r),
    });
    const first = fencedJson(
      (await call(conn, "read", { id: "1706.03762", section: "method" })).text,
    );
    assert.equal(first.next_offset, 12000);
    assert.match(
      String(first.more),
      /read\(\{id:"1706\.03762", section:"method", offset:12000\}\)/,
    );
    const second = fencedJson(
      (
        await call(conn, "read", {
          id: "1706.03762",
          section: "method",
          offset: 12000,
        })
      ).text,
    );
    assert.equal(second.next_offset, null);
    assert.equal(
      second.more,
      undefined,
      "the last chunk does not claim there is more",
    );
    assert.equal(be.calls[1].query.get("offset"), "12000");
    done();
  });

  it("free heading words resolve through the outline (one extra call), preferring an exact heading", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/outline": () => ({
        json: {
          sections: [
            { path: "4", heading: "4 Why Self-Attention" },
            { path: "5", heading: "5 Training" },
            { path: "5.1", heading: "5.1 Training Data and Batching" },
          ],
        },
      }),
      "GET /public/papers/1706.03762/section": section(),
    });
    await call(conn, "read", { id: "1706.03762", section: "training" });
    assert.equal(find(be.calls, /section$/)!.query.get("path"), "5");
    done();
  });

  it("heading words that match nothing list the headings instead of guessing", async () => {
    withBackend({
      "GET /public/papers/1706.03762/outline": () => ({
        json: {
          sections: [
            { path: "1", heading: "Introduction" },
            { path: "2", heading: "Model" },
          ],
        },
      }),
    });
    const out = await call(conn, "read", {
      id: "1706.03762",
      section: "quantum gravity",
    });
    assert.equal(out.isError, true);
    assert.match(
      out.text,
      /no heading matches "quantum gravity"\. Headings: 1 Introduction; 2 Model/,
    );
    done();
  });

  it("table reads one table", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/table/T1": () => ({
        json: {
          ref: "T1",
          caption: "BLEU",
          markdown: "|a|b|",
          rows: 1,
          total_rows: 1,
          truncated: false,
        },
      }),
    });
    const out = await call(conn, "read", { id: "1706.03762", table: "T1" });
    assert.equal(fencedJson(out.text).markdown, "|a|b|");
    assert.ok(find(be.calls, /table\/T1$/));
    done();
  });

  it("section and table together, or offset without section, are errors", async () => {
    const be = withBackend();
    assert.match(
      (await call(conn, "read", { id: "1", section: "3", table: "T1" })).text,
      /not both/,
    );
    assert.match(
      (await call(conn, "read", { id: "1706.03762", offset: 5 })).text,
      /need section/,
    );
    assert.match(
      (await call(conn, "read", { id: "1706.03762", table: "T1", offset: 5 }))
        .text,
      /apply to section text/,
    );
    assert.equal(be.calls.length, 0);
    done();
  });

  it("falls back to the legacy fulltext route when the paper has no stored page, and SAYS so (outline)", async () => {
    const be = withBackend({
      "GET /public/papers/2001.00001/outline": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper is not archived." },
      }),
      "GET /public/papers/2001.00001/fulltext": () => ({
        json: {
          source: "arxiv_html",
          sections: {
            abstract: "A".repeat(100),
            method: "M".repeat(900),
            results: null,
          },
          table_captions: ["Table 1: BLEU"],
        },
      }),
    });
    const out = await call(conn, "read", { id: "2001.00001" });
    assert.equal(out.isError, false, out.text);
    const reply = fencedJson(out.text) as {
      source: string;
      note: string;
      sections: Array<{ kind: string; chars: number }>;
      table_captions: string[];
    };
    assert.equal(reply.source, "fulltext_fallback");
    assert.match(reply.note, /No stored page/);
    assert.deepStrictEqual(
      reply.sections.map((s) => [s.kind, s.chars]),
      [
        ["abstract", 100],
        ["method", 900],
      ],
    );
    assert.deepStrictEqual(reply.table_captions, ["Table 1: BLEU"]);
    assert.equal(find(be.calls, /fulltext$/)!.query.get("sections"), "all");
    done();
  });

  it("falls back for a section, pages the fallback text client-side, and keeps the paging contract", async () => {
    const text = ("word ".repeat(100) + "\n\n").repeat(10);
    const be = withBackend({
      "GET /public/papers/2001.00001/section": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper is not archived." },
      }),
      "GET /public/papers/2001.00001/fulltext": () => ({
        json: { sections: { method: text } },
      }),
    });
    const out = await call(conn, "read", {
      id: "2001.00001",
      section: "method",
      max_chars: 1200,
    });
    assert.equal(find(be.calls, /fulltext$/)!.query.get("sections"), "method");
    const reply = fencedJson(out.text) as {
      source: string;
      text: string;
      next_offset: number;
      total: number;
      shown: number;
      more: string;
    };
    assert.equal(reply.source, "fulltext_fallback");
    assert.ok(reply.shown <= 1200 && reply.shown > 0);
    assert.equal(reply.total, text.length);
    assert.ok(reply.next_offset > 0);
    assert.match(reply.more, new RegExp(`offset:${reply.next_offset}`));
    done();
  });

  it("a section the fallback cannot address returns the whole paper and says it could not narrow", async () => {
    withBackend({
      "GET /public/papers/2001.00001/outline": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper is not archived." },
      }),
      "GET /public/papers/2001.00001/section": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper is not archived." },
      }),
      "GET /public/papers/2001.00001/fulltext": () => ({
        json: { sections: { abstract: "Abs.", method: "Meth." } },
      }),
    });
    const out = await call(conn, "read", { id: "2001.00001", section: "3.2" });
    const reply = fencedJson(out.text) as { note: string; text: string };
    assert.match(reply.note, /cannot address/);
    assert.match(reply.text, /## abstract\nAbs\.\n\n## method\nMeth\./);
    done();
  });

  it("a table on a paper with no stored page says tables are unavailable and offers the captions", async () => {
    withBackend({
      "GET /public/papers/2001.00001/table/T1": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper is not archived." },
      }),
      "GET /public/papers/2001.00001/fulltext": () => ({
        json: { sections: {}, table_captions: ["Table 1: X"] },
      }),
    });
    const out = await call(conn, "read", { id: "2001.00001", table: "T1" });
    const reply = fencedJson(out.text) as {
      note: string;
      table_captions: string[];
    };
    assert.match(reply.note, /cannot be returned/);
    assert.deepStrictEqual(reply.table_captions, ["Table 1: X"]);
    done();
  });

  it("a 404 for a section of a STORED paper is reported with the real headings, whatever the detail says", async () => {
    const outline: Route = () => ({
      json: {
        sections: [
          { path: "1", heading: "Introduction" },
          { path: "A", heading: "Proofs" },
        ],
        tables: [{ ref: "T1" }, { ref: "T2" }],
      },
    });
    for (const detail of [
      "Section path 9.9 not found.",
      "No heading with path 9.9",
      "nope",
    ]) {
      const be = withBackend({
        "GET /public/papers/1706.03762/outline": outline,
        "GET /public/papers/1706.03762/section": () => ({
          status: 404,
          json: { code: "not_found", detail },
        }),
        "GET /public/papers/1706.03762/table/T9": () => ({
          status: 404,
          json: { code: "not_found", detail },
        }),
      });
      const out = await call(conn, "read", {
        id: "1706.03762",
        section: "9.9",
      });
      assert.equal(out.isError, true, detail);
      assert.match(
        out.text,
        new RegExp(detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      assert.match(
        out.text,
        /This paper is stored; its headings: 1 Introduction; A Proofs/,
      );
      assert.ok(!find(be.calls, /fulltext/), `${detail}: must not fall back`);
      const t = await call(conn, "read", { id: "1706.03762", table: "T9" });
      assert.match(t.text, /its tables: T1, T2/);
      assert.ok(!find(be.calls, /fulltext/));
      done();
    }
  });

  it("appendix paths (A, B.2) go to the backend as paths, not as heading words", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/section": section(),
    });
    await call(conn, "read", { id: "1706.03762", section: "A" });
    await call(conn, "read", { id: "1706.03762", section: "B.2" });
    await call(conn, "read", { id: "1706.03762", section: "abstract" });
    assert.deepStrictEqual(
      be.calls.map((c) => [
        c.path.split("/").pop(),
        c.query.get("path"),
        c.query.get("kind"),
      ]),
      [
        ["section", "A", null],
        ["section", "B.2", null],
        ["section", null, "abstract"],
      ],
      "no outline lookup, no heading-word guess",
    );
    done();
  });

  it("a truncated table says it was cut and where the rest is", async () => {
    withBackend({
      "GET /public/papers/1706.03762/table/T1": () => ({
        json: {
          ref: "T1",
          markdown: "|a|",
          rows: 50,
          total_rows: 400,
          truncated: true,
        },
      }),
    });
    const out = await call(conn, "read", { id: "1706.03762", table: "T1" });
    assert.match(
      String(fencedJson(out.text).more),
      /table cut at 50 of 400 rows.*section_path/,
    );
    done();
  });

  it("an unknown paper (404 on both routes) returns the ORIGINAL error", async () => {
    withBackend({
      "GET /public/papers/9999.99999/outline": () => ({
        status: 404,
        json: { code: "not_found", detail: "Paper not found: 9999.99999" },
      }),
      "GET /public/papers/9999.99999/fulltext": () => ({
        status: 404,
        json: { code: "not_found", detail: "no text" },
      }),
    });
    const out = await call(conn, "read", { id: "9999.99999" });
    assert.equal(out.isError, true);
    assert.match(out.text, /Paper not found: 9999\.99999/);
    done();
  });

  it("a non-404 error (server, rate limit) is never mistaken for 'no stored page'", async () => {
    const be = withBackend({
      "GET /public/papers/1706.03762/outline": () => ({
        status: 500,
        json: { code: "internal_error", detail: "boom" },
      }),
    });
    const out = await call(conn, "read", { id: "1706.03762" });
    assert.equal(out.isError, true);
    assert.match(out.text, /HTTP 500/);
    assert.ok(!find(be.calls, /fulltext/));
    done();
  });

  it("max_chars above the cap is an error that states the cap", async () => {
    withBackend();
    const out = await call(conn, "read", {
      id: "1706.03762",
      section: "method",
      max_chars: 99999,
    });
    assert.match(out.text, /max_chars must be between 1 and 30000/);
    done();
  });
});

describe("pageText", () => {
  it("returns everything when it fits", () => {
    assert.deepStrictEqual(pageText("abc def", 0, 100), {
      text: "abc def",
      next: null,
    });
  });
  it("cuts on a paragraph boundary and continues from the cut", () => {
    const full = "a".repeat(60) + "\n\n" + "b".repeat(60);
    const first = pageText(full, 0, 100);
    assert.equal(first.text, "a".repeat(60));
    assert.equal(first.next, 60);
    assert.equal(pageText(full, 60, 100).text.trim(), "b".repeat(60));
  });
  it("never leaves an inline math span open at the cut", () => {
    const full = "x ".repeat(40) + "$a + b + c$ " + "y ".repeat(40);
    const mathStart = full.indexOf("$a");
    // a limit that would land in the middle of the span
    const page = pageText(full, 0, mathStart + 5);
    assert.ok(!page.text.includes("$a"), "the span was split");
    assert.equal(page.next, page.text.length);
  });
  it("past the end is empty and done", () => {
    assert.deepStrictEqual(pageText("abc", 10, 5), { text: "", next: null });
  });
  it("makes progress even with no whitespace", () => {
    const page = pageText("z".repeat(500), 0, 100);
    assert.equal(page.text.length, 100);
    assert.equal(page.next, 100);
  });
});

// ============================================================================================
// query
// ============================================================================================

describe("query", () => {
  it("query({}) returns the schema from GET /public/query/schema", async () => {
    const be = withBackend();
    const out = await call(conn, "query", {});
    assert.equal(out.isError, false, out.text);
    assert.equal(be.calls.length, 1);
    assert.equal(
      `${be.calls[0].method} ${be.calls[0].path}`,
      "GET /public/query/schema",
    );
    assert.deepStrictEqual(JSON.parse(out.text).limits, { rows: 200 });
    done();
  });

  it("posts the DSL body, and the reply is fenced compact JSON", async () => {
    const be = withBackend();
    const out = await call(conn, "query", {
      where: [{ field: "year", op: ">=", value: 2020 }],
      group_by: ["year"],
      agg: [{ fn: "count" }],
      order_by: [{ field: "year", dir: "desc" }],
      limit: 20,
    });
    assert.equal(out.isError, false, out.text);
    assert.deepStrictEqual(be.calls[0].body, {
      from: "papers",
      where: [{ field: "year", op: ">=", value: 2020 }],
      group_by: ["year"],
      agg: [{ fn: "count" }],
      order_by: [{ field: "year", dir: "desc" }],
      limit: 20,
    });
    assert.deepStrictEqual(fencedJson(out.text).rows, [[2023, 5]]);
    done();
  });

  it("guessed shapes are normalised: filter map, 'avg(x)', 'x desc', operator words, aliases", async () => {
    const be = withBackend();
    await call(conn, "query", {
      where: {
        year: { ">=": 2020 },
        category: "cs.LG",
        venue: ["ICLR", "NeurIPS"],
      },
      agg: ["count", "avg(citation_count)"],
      order_by: ["-year", "citation_count asc"],
      group_by: "year",
      select: "title",
      from: "papers",
    });
    const again = await call(conn, "query", {
      filter: {
        year: { ">=": 2020 },
        category: "cs.LG",
        venue: ["ICLR", "NeurIPS"],
      },
      aggregate: ["count", "avg(citation_count)"],
      sort: ["-year", "citation_count asc"],
      groupby: "year",
      columns: ["title"],
      entity: "papers",
    });
    assert.equal(again.protocolError, false);
    assert.deepStrictEqual(
      be.calls[1].body,
      be.calls[0].body,
      "alias keys give the same request",
    );
    assert.deepStrictEqual(be.calls[0].body, {
      from: "papers",
      where: [
        { field: "year", op: ">=", value: 2020 },
        { field: "category", op: "=", value: "cs.LG" },
        { field: "venue", op: "in", value: ["ICLR", "NeurIPS"] },
      ],
      group_by: ["year"],
      agg: [{ fn: "count" }, { fn: "avg", field: "citation_count" }],
      order_by: [
        { field: "year", dir: "desc" },
        { field: "citation_count", dir: "asc" },
      ],
      select: ["title"],
    });
    await call(conn, "query", {
      where: [{ name: "year", operator: "gte", val: 2020 }],
    });
    assert.deepStrictEqual(be.calls[2].body.where, [
      { field: "year", op: ">=", value: 2020 },
    ]);
    done();
  });

  it("a truncated result says it was cut and how to get the rest", async () => {
    withBackend({
      "POST /public/query": () => ({
        json: {
          columns: ["t"],
          rows: [["a"]],
          row_count: 1,
          truncated: true,
          took_ms: 3,
        },
      }),
    });
    const out = await call(conn, "query", { select: ["title"], limit: 1 });
    assert.match(
      String(fencedJson(out.text).more),
      /cut at limit 1: narrow with where/,
    );
    done();
  });

  it("limit above 200 is rejected locally; a backend 4xx gets a pointer to the full schema", async () => {
    const be = withBackend({
      "POST /public/query": () => ({
        status: 422,
        json: {
          code: "validation_error",
          detail: "Unknown field 'yeer'. Valid fields: arxiv_id, title, year",
        },
      }),
    });
    const over = await call(conn, "query", { select: ["title"], limit: 500 });
    assert.match(over.text, /limit must be between 1 and 200/);
    assert.equal(be.calls.length, 0);
    const bad = await call(conn, "query", {
      where: [{ field: "yeer", op: "=", value: 1 }],
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /Unknown field 'yeer'/);
    assert.match(
      bad.text,
      /Call query\(\{\}\) for the full list of fields and operators\./,
    );
    done();
  });

  it("the reserved results entity reaches the backend, which explains why it is unavailable", async () => {
    const be = withBackend({
      "POST /public/query": (r) =>
        r.body.from === "results"
          ? {
              status: 400,
              json: {
                code: "not_available",
                detail: "results entity is not yet available",
              },
            }
          : { json: {} },
    });
    const out = await call(conn, "query", {
      from: "results",
      where: [{ field: "benchmark", op: "=", value: "MMLU" }],
    });
    assert.match(out.text, /not yet available/);
    assert.equal(be.calls[0].body.from, "results");
    done();
  });
});

// ============================================================================================
// prior_art
// ============================================================================================

describe("prior_art", () => {
  it("posts the idea and shapes the reply: named similarity, bare ids, newest list, the backend's note", async () => {
    const be = withBackend();
    const out = await call(conn, "prior_art", {
      idea: "Prune KV cache by attention entropy.",
      k: 5,
      before: "2024",
      exclude_ids: ["2401.00001v2"],
    });
    assert.equal(out.isError, false, out.text);
    assert.deepStrictEqual(be.calls[0].body, {
      idea: "Prune KV cache by attention entropy.",
      k: 5,
      before: "2024-01-01",
      exclude_ids: ["2401.00001"],
    });
    const reply = fencedJson(out.text) as {
      matches: Array<Record<string, unknown>>;
      newest: Array<Record<string, unknown>>;
      note: string;
      shown: number;
    };
    assert.equal(reply.shown, 1);
    assert.equal(reply.matches[0].arxiv_id, "2301.00001");
    assert.equal(reply.matches[0].cosine_similarity, 0.912);
    assert.ok(!("newer_than_12m" in reply.matches[0]), "false flag dropped");
    assert.equal(reply.newest[0].newer_than_12m, true);
    assert.equal(reply.note, "Compare the claims yourself.");
    assert.match(afterFence(out.text), /read\(\{id:"2301\.00001"\}\)/);
    done();
  });

  it("accepts q/query/description for idea and limit for k", async () => {
    const be = withBackend();
    await call(conn, "prior_art", { description: "an idea", limit: 3 });
    assert.deepStrictEqual(be.calls[0].body, { idea: "an idea", k: 3 });
    done();
  });

  it("idea is required; k is capped at 25; a bad date is an error", async () => {
    const be = withBackend();
    assert.match((await call(conn, "prior_art", {})).text, /idea/);
    assert.match(
      (await call(conn, "prior_art", { idea: "x", k: 26 })).text,
      /k must be between 1 and 25/,
    );
    assert.match(
      (await call(conn, "prior_art", { idea: "x", before: "last spring" }))
        .text,
      /before must be YYYY-MM-DD/,
    );
    assert.equal(be.calls.length, 0);
    done();
  });

  it("says how to get further matches when the list is full", async () => {
    withBackend({
      "POST /public/prior-art": () => ({
        json: {
          matches: Array.from({ length: 3 }, (_, i) => ({
            arxiv_id: `2301.0000${i}`,
            title: "t",
          })),
          newest: [],
        },
      }),
    });
    const out = await call(conn, "prior_art", { idea: "x", k: 3 });
    assert.match(
      String(fencedJson(out.text).more),
      /raise k \(max 25\)|exclude_ids/,
    );
    done();
  });
});

// ============================================================================================
// notebook
// ============================================================================================

describe("notebook", () => {
  const library =
    (ids: string[], hasMore = false): Route =>
    () => ({
      json: {
        papers: ids.map((arxiv_id) => ({ arxiv_id })),
        has_more: hasMore,
      },
    });

  it("save never toggles a paper that is already saved", async () => {
    const be = withBackend({ "GET /library": library(["2401.00001v2"]) });
    const out = await call(conn, "notebook", {
      action: "save",
      id: "2401.00001",
    });
    assert.equal(out.isError, false, out.text);
    assert.equal(JSON.parse(out.text).results[0].status, "already_saved");
    assert.ok(
      !find(be.calls, /^POST \/interactions\/save$/),
      "toggled an already-saved paper",
    );
    done();
  });

  it("save toggles exactly once for an absent paper", async () => {
    const be = withBackend({
      "GET /library": library([]),
      "POST /interactions/save": () => ({ json: { action: "added" } }),
    });
    const out = await call(conn, "notebook", {
      action: "save",
      ids: ["2401.00001", "2401.00002"],
    });
    assert.deepStrictEqual(
      JSON.parse(out.text).results.map((r: { status: string }) => r.status),
      ["saved", "saved"],
    );
    assert.equal(
      be.calls.filter((c) => c.path === "/interactions/save").length,
      2,
    );
    done();
  });

  it("save refuses when it cannot tell whether the paper is saved (a blind toggle would drop collections)", async () => {
    const be = withBackend({
      "GET /library": () => ({ json: { not: "the shape" } }),
      "GET /public/papers/2401.00001": () => ({ json: { title: "T" } }),
    });
    const out = await call(conn, "notebook", {
      action: "save",
      id: "2401.00001",
    });
    assert.equal(out.isError, true);
    assert.match(out.text, /NOT toggled/);
    assert.match(
      out.text,
      /notebook\(\{action:"collect"/,
      "names a v4 tool, not add_to_collection",
    );
    assert.ok(!find(be.calls, /^POST \/interactions\/save$/));
    done();
  });

  it("save restores the paper when it loses a race with another writer, and warns", async () => {
    const be = withBackend({
      "GET /library": library([]),
      "POST /interactions/save": () => ({ json: { action: "removed" } }),
    });
    const out = await call(conn, "notebook", {
      action: "save",
      id: "2401.00001",
    });
    assert.equal(JSON.parse(out.text).results[0].status, "already_saved");
    assert.match(
      JSON.parse(out.text).results[0].warning,
      /collections may have been cleared/,
    );
    assert.equal(
      be.calls.filter((c) => c.path === "/interactions/save").length,
      2,
    );
    done();
  });

  it("unsave on a paper that was not saved undoes the accidental save", async () => {
    const be = withBackend({
      "POST /interactions/save": () => ({ json: { action: "added" } }),
    });
    const out = await call(conn, "notebook", {
      action: "unsave",
      id: "2401.00001",
    });
    assert.equal(JSON.parse(out.text).results[0].status, "was_not_saved");
    assert.equal(be.calls.length, 2);
    done();
  });

  it("note: text writes (PUT), no text reads (GET, fenced)", async () => {
    const be = withBackend({
      "PUT /notes/2401.00001": () => ({
        json: { created_at: "t1", updated_at: "t2" },
      }),
      "GET /notes/2401.00001": () => ({
        json: { note_text: "needs labels", updated_at: "t2" },
      }),
    });
    const w = await call(conn, "notebook", {
      action: "note",
      id: "2401.00001",
      text: "needs labels",
    });
    assert.equal(JSON.parse(w.text).status, "updated");
    assert.deepStrictEqual(be.calls[0].body, { note_text: "needs labels" });
    const r = await call(conn, "notebook", {
      action: "note",
      id: "2401.00001",
    });
    assert.equal(fencedJson(r.text).note_text, "needs labels");
    const long = await call(conn, "notebook", {
      action: "note",
      id: "2401.00001",
      text: "x".repeat(5001),
    });
    assert.match(long.text, /maximum is 5000/);
    done();
  });

  it("collect files under an existing collection by name, creates a missing one, and nothing else is called twice", async () => {
    const be = withBackend({
      "GET /collections": () => ({
        json: { collections: [{ id: "c-1", name: "KV/Eviction" }] },
      }),
      "POST /collections/c-1/papers": () => ({ json: {} }),
    });
    const out = await call(conn, "notebook", {
      action: "collect",
      id: "2401.00001",
      collection: "kv/eviction",
    });
    assert.equal(JSON.parse(out.text).results[0].status, "filed");
    assert.ok(find(be.calls, /^POST \/collections\/c-1\/papers$/));
    assert.ok(
      !find(be.calls, /^POST \/collections$/),
      "created a duplicate collection",
    );
    done();
  });

  it("collect with no id creates (or reports) the collection; an existing one is 'exists'", async () => {
    withBackend({
      "GET /collections": () => ({
        json: { collections: [{ id: "c-1", name: "Have" }] },
      }),
      "POST /collections": () => ({ json: { id: "c-9", name: "New" } }),
    });
    assert.equal(
      JSON.parse(
        (
          await call(conn, "notebook", {
            action: "collect",
            collection: "Have",
          })
        ).text,
      ).status,
      "exists",
    );
    assert.equal(
      JSON.parse(
        (await call(conn, "notebook", { action: "collect", collection: "New" }))
          .text,
      ).status,
      "created",
    );
    done();
  });

  it("uncollect on a missing collection is a no-op that says so", async () => {
    const be = withBackend();
    const out = await call(conn, "notebook", {
      action: "uncollect",
      id: "2401.00001",
      collection: "Nope",
    });
    assert.equal(JSON.parse(out.text).status, "no_such_collection");
    assert.ok(!be.calls.some((c) => c.method === "DELETE"));
    done();
  });

  it("list: library pages (and says so), collections show folders, watches list", async () => {
    withBackend({
      "GET /library": () => ({
        json: {
          papers: [PAPER("2401.00001", { note_text: "mine", is_saved: true })],
          has_more: true,
        },
      }),
      "GET /collections": () => ({
        json: { collections: [{ id: "c-1", name: "A/B", paper_count: 3 }] },
      }),
      "GET /watches": () => ({
        json: {
          watches: [
            {
              id: "w-1",
              name: "W",
              summary: "s",
              last_evaluated_at: null,
              pending_hits: 2,
            },
          ],
        },
      }),
    });
    const lib = fencedJson(
      (await call(conn, "notebook", { action: "list", limit: 1 })).text,
    );
    assert.match(String(lib.more), /page=2 for the next 1/);
    assert.equal(
      (lib.papers as Array<Record<string, unknown>>)[0].note_text,
      "mine",
    );
    const cols = JSON.parse(
      (await call(conn, "notebook", { action: "list", what: "collections" }))
        .text,
    );
    assert.deepStrictEqual(cols.collections[0], {
      id: "c-1",
      name: "A/B",
      paper_count: 3,
      folder: "A",
    });
    const alias = JSON.parse(
      (await call(conn, "notebook", { action: "list_watches" })).text,
    );
    assert.equal(alias.watches[0].name, "W");
    assert.ok(
      !("last_evaluated_at" in alias.watches[0]),
      "null filler dropped",
    );
    done();
  });

  it("watch creates from a single seed, defaults novelty_min to 0.5, and demands exactly one seed", async () => {
    const be = withBackend({
      "POST /watches": () => ({ json: { id: "w-2", name: "W" } }),
    });
    const ok = await call(conn, "notebook", {
      action: "watch",
      name: "W",
      q: "kv cache",
    });
    assert.equal(JSON.parse(ok.text).status, "created");
    assert.deepStrictEqual(be.calls.find((c) => c.method === "POST")!.body, {
      name: "W",
      novelty_min: 0.5,
      seed: { kind: "topic", q: "kv cache" },
    });
    const none = await call(conn, "notebook", { action: "watch", name: "W2" });
    assert.match(
      none.text,
      /exactly one of q, from_paper, collection, or a criteria/,
    );
    const two = await call(conn, "notebook", {
      action: "watch",
      name: "W3",
      q: "a",
      from_paper: "2401.00001",
    });
    assert.match(two.text, /exactly one/);
    done();
  });

  it("watch on an existing name updates it (criteria retarget) or reports it unchanged", async () => {
    const be = withBackend({
      "GET /watches": () => ({
        json: { watches: [{ id: "w-1", name: "Existing" }] },
      }),
      "PATCH /watches/w-1": () => ({ json: { id: "w-1", name: "Existing" } }),
    });
    const same = await call(conn, "notebook", {
      action: "watch",
      name: "existing",
    });
    assert.equal(JSON.parse(same.text).status, "exists");
    const upd = await call(conn, "notebook", {
      action: "watch",
      name: "Existing",
      criteria: { has_code: true },
      recency_days: 14,
    });
    assert.equal(JSON.parse(upd.text).status, "updated");
    assert.deepStrictEqual(be.calls.find((c) => c.method === "PATCH")!.body, {
      seed: {
        kind: "filter",
        criteria: { has_code: true },
        match: "all",
        recency_days: 14,
      },
    });
    const seed = await call(conn, "notebook", {
      action: "watch",
      name: "Existing",
      q: "new topic",
    });
    assert.match(
      seed.text,
      /already exists and can only be retargeted with criteria/,
    );
    done();
  });

  it("check pulls hits, optionally for one watch, and says when it stopped at the limit", async () => {
    const be = withBackend({
      "GET /watches": () => ({
        json: { watches: [{ id: "w-1", name: "Mine" }] },
      }),
      "GET /watches/hits": () => ({
        json: {
          hits: [PAPER("2402.00001"), PAPER("2402.00002")],
          since: "2026-12-01",
        },
      }),
    });
    const out = await call(conn, "notebook", {
      action: "check",
      name: "Mine",
      limit: 2,
    });
    assert.equal(find(be.calls, /hits$/)!.query.get("watch_id"), "w-1");
    const reply = fencedJson(out.text);
    assert.equal(reply.shown, 2);
    assert.match(String(reply.more), /raise limit/);
    done();
  });

  it("action aliases resolve; a bad action lists the real ones", async () => {
    withBackend({ "GET /collections": () => ({ json: { collections: [] } }) });
    const ok = await call(conn, "notebook", { action: "list_collections" });
    assert.equal(ok.isError, false, ok.text);
    assert.deepStrictEqual(JSON.parse(ok.text).collections, []);
    const bad = await call(conn, "notebook", { action: "frobnicate" });
    assert.match(
      bad.text,
      /action must be one of save, unsave, like, note, collect, uncollect, list, watch, unwatch, preview, check/,
    );
    const missing = await call(conn, "notebook", {});
    assert.equal(missing.isError, true);
    done();
  });

  it("more than 20 ids is an error; a failure mid-batch reports what already happened", async () => {
    const be = withBackend({
      "POST /interactions/boost": (r) =>
        r.body.paper_id === "2401.00002"
          ? {
              status: 500,
              json: { code: "internal_error", detail: "Database unavailable" },
            }
          : { json: {} },
    });
    const many = Array.from(
      { length: 21 },
      (_, i) => `2401.${String(i).padStart(5, "0")}`,
    );
    assert.match(
      (await call(conn, "notebook", { action: "like", ids: many })).text,
      /at most 20/,
    );
    assert.equal(be.calls.length, 0);
    const part = await call(conn, "notebook", {
      action: "like",
      ids: ["2401.00001", "2401.00002", "2401.00003"],
    });
    assert.equal(part.isError, true);
    assert.match(part.text, /2401\.00002/);
    assert.match(
      part.text,
      /Already done before this error: \[\{"id":"2401\.00001","status":"liked"\}\]/,
    );
    done();
  });

  it("an anonymous caller gets the SAME sign-in guidance the legacy tools give", async () => {
    delete process.env.SF_API_KEY;
    withBackend({
      "GET /library": () => ({
        status: 403,
        json: { detail: "Not authenticated" },
      }),
    });
    const v4 = await call(conn, "notebook", { action: "list" });
    const legacyConn = await connect("legacy");
    const legacy = await call(legacyConn, "list_library", {});
    await legacyConn.close();
    assert.equal(v4.isError, true);
    assert.match(v4.text, /No API key was sent/);
    assert.match(v4.text, /Do NOT retry this call until the key is set/);
    assert.equal(
      v4.text,
      legacy.text,
      "the guidance must be identical to the legacy tool's",
    );
    done();
  });

  it("a revoked key (401) surfaces the client's authentication message", async () => {
    withBackend({
      "GET /library": () => ({ status: 401, json: { detail: "bad token" } }),
    });
    const out = await call(conn, "notebook", {
      action: "save",
      id: "2401.00001",
    });
    assert.match(out.text, /Authentication failed/);
    done();
  });
});

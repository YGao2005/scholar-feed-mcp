/**
 * save_paper must be idempotent AND non-destructive.
 *
 * THE BUG (reproduced live 2026-12-04 on a disposable account, backend
 * api/routers/interactions.py): POST /interactions/save is a TOGGLE, and un-saving
 * also deletes the paper from every collection (the saved ⊇ collected invariant,
 * `_clear_paper_from_collections`). The old save_paper called the toggle first and
 * "self-corrected" if it answered `removed` by toggling again. On an already-saved
 * paper that is delete-then-reinsert: the paper ends up saved again but every
 * collection membership is silently gone. Live: paper_count 1 -> 0, and list_library
 * `collections: ["…"]` -> absent, while the tool answered "Already in your library
 * (no change)". An agent re-saving "to be sure" destroys the user's filing.
 *
 * These tests run the real tool against a STATEFUL fake backend that reproduces the
 * two behaviours that make the bug possible (toggle semantics, membership stripped on
 * un-save) and the two that make a fix hard (the DB stores versioned ids; /library
 * `q` is an ILIKE whose backslash is an escape character, so a title containing one
 * cannot be used to prove a paper is NOT saved).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerAllTools } from "../tools/index.js";
import {
  makeFakeServer,
  stubFetch,
  type ToolHandler,
  type CapturedRequest,
} from "./helpers.js";

const TEST_BASE = "https://example.test/api/v1";

function buildTools(): Map<string, ToolHandler> {
  const { server, tools } = makeFakeServer();
  registerAllTools(server);
  const map = new Map<string, ToolHandler>();
  for (const [name, def] of tools) map.set(name, def.handler);
  return map;
}
const TOOLS = buildTools();

const stripVersion = (id: string): string => id.trim().replace(/v\d+$/i, "");

/** Postgres `ILIKE '%' || q || '%'` including LIKE's default backslash escape. */
function ilikeContains(haystack: string, q: string): boolean {
  let re = "";
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (c === "\\") {
      // Escape: the NEXT char is literal. A trailing backslash is a Postgres error.
      if (i === q.length - 1) throw new Error("LIKE pattern ends with escape");
      i++;
      re += q[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (c === "%") re += ".*";
    else if (c === "_") re += ".";
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(re, "is").test(haystack);
}

interface FakeBackendOpts {
  /** Papers the corpus knows: stored (versioned) arxiv_id -> title. */
  corpus: Record<string, string>;
  /** Stored ids the account has saved. */
  saved: string[];
  /** collection name -> stored ids filed in it. */
  collections?: Record<string, string[]>;
  /** /library page size cap (the real max is 100; tests shrink it). */
  pageCap?: number;
  /** Make every /library page claim there is more, forever. */
  libraryNeverEnds?: boolean;
  /** Make the first /interactions/save toggle report `removed` regardless of state. */
  forceRemovedOnce?: boolean;
}

function makeFakeBackend(o: FakeBackendOpts) {
  const saved = new Set(o.saved);
  const collections = new Map<string, Set<string>>(
    Object.entries(o.collections ?? {}).map(([k, v]) => [k, new Set(v)]),
  );
  const log: string[] = [];
  let removedOnce = false;

  const resolve = (id: string): string | undefined =>
    Object.keys(o.corpus).find((k) => stripVersion(k) === stripVersion(id));

  const respond = (req: CapturedRequest) => {
    const url = new URL(req.url);
    const method = req.init?.method ?? "GET";
    const path = url.pathname.replace("/api/v1", "");
    log.push(`${method} ${path}`);

    if (method === "GET" && path === "/library") {
      const cap = o.pageCap ?? 100;
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), cap);
      const page = Number(url.searchParams.get("page") ?? 1);
      const q = url.searchParams.get("q");
      let rows = [...saved];
      if (q) {
        try {
          rows = rows.filter((id) => ilikeContains(o.corpus[id] ?? "", q));
        } catch {
          return { status: 500, json: { detail: "Library query failed" } };
        }
      }
      const slice = rows.slice((page - 1) * limit, page * limit);
      return {
        json: {
          papers: slice.map((arxiv_id) => ({ arxiv_id })),
          total: rows.length,
          page,
          limit,
          has_more: o.libraryNeverEnds ? true : page * limit < rows.length,
        },
      };
    }

    const single = path.match(/^\/public\/papers\/([^/]+)$/);
    if (method === "GET" && single) {
      const stored = resolve(decodeURIComponent(single[1]));
      if (!stored) {
        return {
          status: 404,
          json: { code: "not_found", detail: "Paper not found" },
        };
      }
      return { json: { arxiv_id: stored, title: o.corpus[stored] } };
    }

    if (method === "POST" && path === "/interactions/save") {
      const body = JSON.parse(String(req.init?.body)) as { paper_id: string };
      const stored = resolve(body.paper_id);
      if (!stored) {
        return {
          status: 404,
          json: { code: "not_found", detail: "Paper not found" },
        };
      }
      const forced = o.forceRemovedOnce && !removedOnce;
      if (forced) removedOnce = true;
      if (saved.has(stored) || forced) {
        saved.delete(stored);
        // The saved ⊇ collected invariant: un-saving strips every membership.
        for (const members of collections.values()) members.delete(stored);
        return { json: { success: true, action: "removed", paper_id: "uuid" } };
      }
      saved.add(stored);
      return { json: { success: true, action: "added", paper_id: "uuid" } };
    }

    return { status: 500, json: { detail: `unexpected ${method} ${path}` } };
  };

  return {
    respond,
    log,
    isSaved: (id: string) => saved.has(id),
    members: (name: string) => [...(collections.get(name) ?? [])],
    toggles: () => log.filter((l) => l === "POST /interactions/save").length,
  };
}

async function callSavePaper(
  backend: ReturnType<typeof makeFakeBackend>,
  arxiv_id: string,
) {
  const snapBase = process.env.SF_API_BASE_URL;
  const snapKey = process.env.SF_API_KEY;
  process.env.SF_API_BASE_URL = TEST_BASE;
  process.env.SF_API_KEY = "sf_test_key";
  const f = stubFetch({ respond: backend.respond });
  try {
    return await TOOLS.get("save_paper")!({ arxiv_id });
  } finally {
    f.restore();
    if (snapBase === undefined) delete process.env.SF_API_BASE_URL;
    else process.env.SF_API_BASE_URL = snapBase;
    if (snapKey === undefined) delete process.env.SF_API_KEY;
    else process.env.SF_API_KEY = snapKey;
  }
}

const ATTENTION = "1706.03762v7"; // stored versioned, exactly as prod serves it

describe("save_paper on an ALREADY-SAVED paper", () => {
  it("keeps its collection memberships and never touches the toggle", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [ATTENTION],
      collections: { "KV-cache": [ATTENTION] },
    });

    const result = await callSavePaper(backend, "1706.03762");

    assert.deepStrictEqual(
      backend.members("KV-cache"),
      [ATTENTION],
      "save_paper stripped the paper out of its collection",
    );
    assert.ok(backend.isSaved(ATTENTION), "paper must stay saved");
    assert.strictEqual(
      backend.toggles(),
      0,
      "the toggle must never be called on an already-saved paper",
    );
    assert.notStrictEqual(result.isError, true);
    assert.strictEqual(result.structuredContent?.action, "no_change");
    assert.match(result.content[0].text, /Already in your library/);
  });

  it("is a no-op however many times it is repeated", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [ATTENTION],
      collections: { A: [ATTENTION], B: [ATTENTION] },
    });
    for (let i = 0; i < 3; i++) await callSavePaper(backend, "1706.03762");
    assert.deepStrictEqual(backend.members("A"), [ATTENTION]);
    assert.deepStrictEqual(backend.members("B"), [ATTENTION]);
    assert.strictEqual(backend.toggles(), 0);
  });

  it("matches across versions (caller passes v3, library stores v7)", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [ATTENTION],
      collections: { A: [ATTENTION] },
    });
    await callSavePaper(backend, "1706.03762v3");
    assert.strictEqual(backend.toggles(), 0);
    assert.deepStrictEqual(backend.members("A"), [ATTENTION]);
  });

  it("finds it in a LARGE library by narrowing on the title, not by toggling", async () => {
    // 250 saved papers at a page cap of 100: page 1 cannot prove anything.
    const corpus: Record<string, string> = {
      [ATTENTION]: "Attention Is All You Need",
    };
    const saved: string[] = [];
    for (let i = 0; i < 250; i++) {
      const id = `2001.${String(i).padStart(5, "0")}v1`;
      corpus[id] = `Filler paper number ${i}`;
      saved.push(id);
    }
    saved.push(ATTENTION); // newest-last: NOT on page 1
    const backend = makeFakeBackend({
      corpus,
      saved,
      collections: { A: [ATTENTION] },
    });
    await callSavePaper(backend, "1706.03762");
    assert.strictEqual(backend.toggles(), 0);
    assert.deepStrictEqual(backend.members("A"), [ATTENTION]);
  });

  it("does not trust a title filter when the title contains a backslash", async () => {
    // `\ell` in a LaTeX title is an ESCAPE inside ILIKE, so the filter would say
    // "no such paper" for a paper that IS saved. Only a full scan can prove absence.
    const latex = "Sparse $\\ell_1$ attention at scale";
    const target = "2105.00001v2";
    const corpus: Record<string, string> = { [target]: latex };
    const saved: string[] = [];
    for (let i = 0; i < 150; i++) {
      const id = `2001.${String(i).padStart(5, "0")}v1`;
      corpus[id] = `Filler paper number ${i}`;
      saved.push(id);
    }
    saved.push(target);
    const backend = makeFakeBackend({
      corpus,
      saved,
      collections: { A: [target] },
    });
    await callSavePaper(backend, "2105.00001");
    assert.strictEqual(
      backend.toggles(),
      0,
      "a title filter that cannot match must not be read as 'not saved'",
    );
    assert.deepStrictEqual(backend.members("A"), [target]);
  });
});

describe("save_paper on a paper that is NOT saved", () => {
  it("saves it with exactly one toggle", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [],
    });
    const result = await callSavePaper(backend, "1706.03762");
    assert.ok(backend.isSaved(ATTENTION));
    assert.strictEqual(backend.toggles(), 1);
    assert.strictEqual(result.structuredContent?.action, "saved");
    assert.match(result.content[0].text, /Saved to your library/);
  });

  it("saves it in a large library after the title probe finds nothing", async () => {
    const corpus: Record<string, string> = {
      [ATTENTION]: "Attention Is All You Need",
    };
    const saved: string[] = [];
    for (let i = 0; i < 250; i++) {
      const id = `2001.${String(i).padStart(5, "0")}v1`;
      corpus[id] = `Filler paper number ${i}`;
      saved.push(id);
    }
    const backend = makeFakeBackend({ corpus, saved });
    await callSavePaper(backend, "1706.03762");
    assert.ok(backend.isSaved(ATTENTION));
    assert.strictEqual(backend.toggles(), 1);
  });

  it("surfaces an unknown paper as an error", async () => {
    const backend = makeFakeBackend({ corpus: {}, saved: [] });
    const result = await callSavePaper(backend, "9999.99999");
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /not found/i);
  });
});

describe("save_paper when saved-state cannot be verified", () => {
  it("refuses to toggle rather than guess (listing never ends)", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [],
      libraryNeverEnds: true,
    });
    const result = await callSavePaper(backend, "1706.03762");
    assert.strictEqual(result.isError, true);
    assert.strictEqual(backend.toggles(), 0);
    assert.match(result.content[0].text, /add_to_collection/);
  });

  it("refuses to toggle when /library does not return the shape it relies on", async () => {
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [ATTENTION],
      collections: { A: [ATTENTION] },
    });
    const garbled = (req: CapturedRequest) =>
      new URL(req.url).pathname.endsWith("/library")
        ? { json: { success: true } }
        : backend.respond(req);
    const snap = process.env.SF_API_BASE_URL;
    process.env.SF_API_BASE_URL = TEST_BASE;
    const f = stubFetch({ respond: garbled });
    let result;
    try {
      result = await TOOLS.get("save_paper")!({ arxiv_id: "1706.03762" });
    } finally {
      f.restore();
      if (snap === undefined) delete process.env.SF_API_BASE_URL;
      else process.env.SF_API_BASE_URL = snap;
    }
    assert.strictEqual(result.isError, true);
    assert.strictEqual(backend.toggles(), 0);
    assert.deepStrictEqual(backend.members("A"), [ATTENTION]);
  });

  it("restores the save and WARNS if it loses a race with another writer", async () => {
    // The probe says absent, then a concurrent writer saves the paper, so our toggle
    // reports `removed`. We restore the save, but must not claim "no change": the
    // memberships it had are gone and the caller needs to know.
    const backend = makeFakeBackend({
      corpus: { [ATTENTION]: "Attention Is All You Need" },
      saved: [],
      forceRemovedOnce: true,
    });
    const result = await callSavePaper(backend, "1706.03762");
    assert.ok(backend.isSaved(ATTENTION), "the save must be restored");
    assert.strictEqual(backend.toggles(), 2);
    assert.notStrictEqual(result.isError, true);
    assert.match(result.content[0].text, /collection/i);
    assert.match(result.content[0].text, /list_library|re-?add/i);
  });
});

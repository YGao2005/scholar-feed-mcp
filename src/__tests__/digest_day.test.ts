/** check_watches with `day`, and the similarity/Impact balance in setup_digest. */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerAllTools } from "../tools/index.js";
import { UNTRUSTED_BEGIN, UNTRUSTED_END } from "../tools/_untrusted.js";
import { makeFakeServer, stubFetch } from "./helpers.js";

const { server, tools } = makeFakeServer();
registerAllTools(server);
const check = tools.get("check_watches")!;
const setup = tools.get("setup_digest")!;

const PAPER = {
  arxiv_id: "2612.00001",
  title: "Repairing agent skills",
  similarity: 73.8,
  score: 68,
  project: "My project",
};
const DAY = {
  has_project: true,
  day: "2026-12-24",
  days: ["2026-12-24", "2026-12-23"],
  min_similarity: 70,
  min_impact: 0,
  impact_weight: 0,
  total: 1,
  papers: [PAPER],
};

const ENV = ["SF_API_KEY", "SF_API_BASE_URL"] as const;
const saved = ENV.map((k) => process.env[k]);
before(() => {
  process.env.SF_API_KEY = "sf_test";
  process.env.SF_API_BASE_URL = "https://example.test/api/v1";
});
after(() =>
  ENV.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
  }),
);

async function call(
  args: Record<string, unknown>,
  reply: { status?: number; json?: unknown } = { json: DAY },
) {
  const stub = stubFetch(reply);
  try {
    const result = await check.handler({ limit: 50, ...args });
    return { result, text: result.content[0].text, captured: stub.calls };
  } finally {
    stub.restore();
  }
}

describe("check_watches: all of one day's papers", () => {
  it("asks for the day and thresholds as given", async () => {
    const { captured } = await call({
      day: "2026-12-24",
      min_similarity: 68,
      min_impact: 75,
    });
    const url = new URL(captured[0].url);
    assert.equal(url.pathname, "/api/v1/digest/papers");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      limit: "50",
      day: "2026-12-24",
      min_similarity: "68",
      min_impact: "75",
    });
  });

  it("latest leaves the day and the thresholds to the backend", async () => {
    const { captured } = await call({ day: "latest" });
    assert.equal(new URL(captured[0].url).search, "?limit=50");
  });

  it("returns the papers as hits, fenced, with the count and order outside the fence", async () => {
    const { result, text } = await call({ day: "latest" });
    const head = text.slice(0, text.indexOf(UNTRUSTED_BEGIN));
    assert.match(
      head,
      /^1 paper added on 2026-12-24 with similarity 70 or higher, closest first\./,
    );
    assert.ok(!head.includes(PAPER.title));
    assert.ok(text.trimEnd().endsWith(UNTRUSTED_END));
    assert.deepEqual(result.structuredContent?.hits, [PAPER]);
    assert.equal(result.structuredContent?.papers, undefined);
  });

  it("says when the list is cut, the Impact bar and the balance", async () => {
    const { text } = await call(
      { day: "latest" },
      { json: { ...DAY, total: 115, min_impact: 50, impact_weight: 30 } },
    );
    assert.match(
      text,
      /^Showing 1 of 115 papers added on 2026-12-24 with similarity 70 or higher and Impact 50 or higher, ranked 70% by similarity and 30% by Impact\./,
    );
  });

  it("without a described project, says how to add one", async () => {
    const { result, text } = await call(
      { day: "latest" },
      { json: { ...DAY, has_project: false, total: 0, papers: [] } },
    );
    assert.ok(!result.isError);
    assert.match(text, /create_watch/);
  });

  it("refuses arguments it would otherwise ignore, without a request", async () => {
    for (const args of [
      { day: "latest", watch_id: "w1" },
      { min_similarity: 68 },
      { min_impact: 75 },
    ]) {
      const { result, captured } = await call(args);
      assert.equal(result.isError, true);
      assert.equal(captured.length, 0);
    }
  });

  it("a backend without the list says so", async () => {
    const { result, text } = await call(
      { day: "latest" },
      { status: 404, json: { detail: "Not Found" } },
    );
    assert.equal(result.isError, true);
    assert.match(text, /not available yet/);
  });
});

describe("setup_digest: balance of similarity and Impact", () => {
  it("takes 0 to 100, sends it, and reads it back with each sample's similarity", async () => {
    const schema = z.object(setup.inputSchema as z.ZodRawShape);
    assert.ok(!schema.safeParse({ settings: { impact_weight: 101 } }).success);
    const args = schema.parse({ settings: { impact_weight: 30 } });
    const stub = stubFetch({
      json: {
        committed: false,
        cadence: "daily",
        settings: { sources: ["watches"], impact_weight: 30 },
        sample_papers: [{ ...PAPER, impact: 68 }],
      },
    });
    try {
      const result = await setup.handler(args);
      const text = result.content[0].text;
      assert.match(
        text,
        /- Balance: 70% similarity to your project, 30% Impact/,
      );
      assert.match(text, /\(arXiv 2612\.00001, impact 68, similarity 74\)/);
      assert.deepEqual(JSON.parse(String(stub.calls[0].init?.body)).settings, {
        impact_weight: 30,
      });
    } finally {
      stub.restore();
    }
  });
});

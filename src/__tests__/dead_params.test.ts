/**
 * Parameters the backend ignores or always rejects must not be advertised.
 *
 * Both lists were verified against the live API on 2026-12-04 and against the backend
 * source (api/routers/public.py search_papers signature; api/routers/watches.py
 * _SUPPORTED_SEED_KINDS):
 *
 *  - search_papers: method_category / method_name / task / dataset / contribution_type /
 *    task_category were silently IGNORED since 2026-05-31 (the extraction columns they
 *    filtered on were dropped). FastAPI discards unknown query params, so a call that
 *    passed `dataset: "MMLU"` got UNFILTERED results with a 200 and no warning — the
 *    agent believed it had narrowed the search.
 *  - create_watch: author_id / category / scope_to_citations_of selectors got a 400
 *    "unsupported_seed ... coming soon" on every call. (author/category live on as
 *    criteria.authors / criteria.categories; a watch on the papers citing ONE arXiv id
 *    has no supported form.)
 *
 * If the backend revives any of these, re-add the parameter AND delete it here.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerAllTools } from "../tools/index.js";
import { makeFakeServer } from "./helpers.js";

const { server, tools } = makeFakeServer();
registerAllTools(server);

function paramsOf(tool: string): string[] {
  const def = tools.get(tool);
  assert.ok(def, `${tool} is not registered`);
  return Object.keys(def.inputSchema);
}

describe("no dead parameters are advertised", () => {
  const deadSearch = [
    "method_category",
    "method_name",
    "task",
    "dataset",
    "contribution_type",
    "task_category",
  ];
  const deadWatch = ["author_id", "category", "scope_to_citations_of"];

  it("search_papers does not offer the six filters the backend ignores", () => {
    const params = paramsOf("search_papers");
    for (const dead of deadSearch) {
      assert.ok(!params.includes(dead), `search_papers still offers ${dead}`);
    }
  });

  it("create_watch does not offer the three selectors the backend always 400s", () => {
    const params = paramsOf("create_watch");
    for (const dead of deadWatch) {
      assert.ok(!params.includes(dead), `create_watch still offers ${dead}`);
    }
  });

  it("param descriptions are readable by this test (the stale-text check is not vacuous)", () => {
    const verbose = tools.get("get_paper")?.inputSchema.verbose as
      | { description?: string }
      | undefined;
    assert.match(verbose?.description ?? "", /21-field/);
  });

  it("no tool text still documents the removed extraction fields or the stale shapes", () => {
    const stale = [
      /28-field/,
      /12-field/,
      /method_category|contribution_type|task_category/,
      /extraction fields? \(method_name/,
    ];
    for (const [name, def] of tools) {
      // A Zod `.describe()` is NOT visible to JSON.stringify of the schema, so read each
      // parameter's `.description` explicitly or this loop checks nothing about params.
      const paramText = Object.values(def.inputSchema).map(
        (schema) => (schema as { description?: string }).description ?? "",
      );
      const text = [def.description, ...paramText].join("\n");
      for (const re of stale) {
        assert.doesNotMatch(text, re, `${name} still carries stale text ${re}`);
      }
    }
  });
});

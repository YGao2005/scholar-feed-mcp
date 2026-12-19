/**
 * Test harness for the v4 tools. Not a test itself (the runner only picks up *.test.ts).
 *
 * Calls go through a REAL McpServer and a REAL MCP Client over an in-memory transport, so the SDK's
 * input validation runs. That matters: makeFakeServer calls handlers directly and skips the layer
 * that strips unknown keys, so a fake-server test passes even when the real path would silently drop
 * the argument it is supposed to be checking.
 *
 * The backend is a fake `fetch` (stubFetch) with a path-routed responder, so a test states only the
 * route it cares about and the rest return plausible shapes.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../tools/index.js";
import { serverInstructions } from "../server-info.js";
import { stubFetch, type CapturedRequest } from "./helpers.js";

export const TEST_BASE = "https://example.test/api/v1";

export type Toolset = "legacy" | "v4" | "all";

export interface Connected {
  client: Client;
  tools: Array<{
    name: string;
    description?: string;
    inputSchema: unknown;
    outputSchema?: unknown;
    annotations?: unknown;
  }>;
  instructions: string;
  close: () => Promise<void>;
}

/** Register the toolset named by SF_TOOLSET=`toolset` on a real server and connect a client to it. */
export async function connect(
  toolset: Toolset | undefined,
): Promise<Connected> {
  const prev = process.env.SF_TOOLSET;
  if (toolset === undefined) delete process.env.SF_TOOLSET;
  else process.env.SF_TOOLSET = toolset;
  try {
    const server = new McpServer(
      { name: "t", version: "0" },
      { instructions: serverInstructions() },
    );
    registerAllTools(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    return {
      client,
      tools,
      instructions: serverInstructions(),
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  } finally {
    if (prev === undefined) delete process.env.SF_TOOLSET;
    else process.env.SF_TOOLSET = prev;
  }
}

export interface CallOut {
  text: string;
  isError: boolean;
  /** True when the SDK rejected the call as a protocol error (e.g. a wrong type) before the handler. */
  protocolError: boolean;
}

export async function call(
  c: Connected,
  name: string,
  args: Record<string, unknown>,
): Promise<CallOut> {
  try {
    const res = (await c.client.callTool({ name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (res.content ?? []).map((p) => p.text ?? "").join("\n");
    return { text, isError: res.isError === true, protocolError: false };
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
      protocolError: true,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Fake backend
// ---------------------------------------------------------------------------------------------

export interface Routed {
  status?: number;
  json?: unknown;
  body?: string;
  headers?: Record<string, string>;
}

export type Route = (req: ParsedReq) => Routed;

export interface ParsedReq {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  raw: CapturedRequest;
}

export function parse(req: CapturedRequest): ParsedReq {
  const url = new URL(req.url);
  const rawBody = req.init?.body;
  return {
    method: req.init?.method ?? "GET",
    path: url.pathname.replace(/^\/api\/v1/, ""),
    query: url.searchParams,
    body: rawBody
      ? (JSON.parse(String(rawBody)) as Record<string, unknown>)
      : {},
    raw: req,
  };
}

export const PAPER = (id: string, extra: Record<string, unknown> = {}) => ({
  arxiv_id: `${id}v1`,
  title: `Paper ${id}`,
  authors: ["A One", "B Two"],
  year: 2024,
  categories: ["cs.LG"],
  citation_count: 10,
  venue_name: null,
  has_code: false,
  github_url: null,
  github_stars: 0,
  llm_summary: `Summary of ${id}.`,
  llm_novelty_score: 0.7,
  rank_score: 0.1,
  impact_pct: 55,
  is_saved: false,
  is_read: false,
  ...extra,
});

/** Default responses: enough shape for every v4 call to succeed. Routes are "METHOD /path". */
const DEFAULTS: Record<string, Route> = {
  "GET /public/papers/search": () => ({
    json: {
      papers: [PAPER("2401.00001"), PAPER("2401.00002")],
      total: 2,
      page: 1,
    },
  }),
  "GET /public/papers": () => ({
    json: { papers: [PAPER("2401.00001")], not_found: [] },
  }),
  "GET /public/foundational-lineage": () => ({
    json: {
      anchor: "x",
      scope: "field",
      niche_size: 200,
      tiers: {
        niche_roots: [
          {
            id: "u1",
            arxiv_id: "1706.03762v7",
            title: "Root",
            year: 2017,
            global_citations: 100000,
            niche_indegree: 40,
            lift: 3.14159,
            cited_by_in_niche: ["2401.00001v1"],
          },
        ],
        field_level: [],
        discipline: [],
      },
    },
  }),
  "GET /public/authors/discover": () => ({
    json: {
      authors: [
        { id: 7, name: "Geoffrey Hinton", h_index: 180, total_papers: 400 },
      ],
    },
  }),
  "GET /public/authors/7": () => ({
    json: {
      id: 7,
      name: "Geoffrey Hinton",
      h_index: 180,
      total_papers: 400,
      total_citations: 900000,
      top_papers: [PAPER("1207.00001"), PAPER("1207.00002")],
    },
  }),
  "GET /public/query/schema": () => ({
    json: {
      entities: { papers: { fields: [{ name: "year", type: "int" }] } },
      ops: ["=", ">="],
      limits: { rows: 200 },
    },
  }),
  "POST /public/query": () => ({
    json: {
      columns: ["year", "count"],
      rows: [[2023, 5]],
      row_count: 1,
      truncated: false,
      took_ms: 12,
    },
  }),
  "POST /public/prior-art": () => ({
    json: {
      matches: [
        {
          arxiv_id: "2301.00001v2",
          title: "Close",
          year: 2023,
          citation_count: 4,
          similarity: 0.91234,
          claim: "It does X.",
          newer_than_12m: false,
        },
      ],
      newest: [
        {
          arxiv_id: "2612.00001",
          title: "Newest",
          year: 2026,
          similarity: 0.8,
          claim: "Also X.",
          newer_than_12m: true,
        },
      ],
      note: "Compare the claims yourself.",
    },
  }),
  "GET /library": () => ({ json: { papers: [], has_more: false } }),
  "GET /collections": () => ({ json: { collections: [] } }),
  "GET /watches": () => ({ json: { watches: [] } }),
  "GET /watches/hits": () => ({
    json: { hits: [PAPER("2402.00001")], since: null },
  }),
};

export interface Backend {
  calls: ParsedReq[];
  restore: () => void;
}

/**
 * Install the fake backend. `routes` overrides or adds "METHOD /path" handlers. A path with an id
 * segment is matched by exact string first, then by the prefix up to its last segment's pattern in
 * `patterns` (regex source -> route), so a test can answer `/public/papers/<anything>/citations`.
 */
export function backend(
  routes: Record<string, Route> = {},
  patterns: Array<[RegExp, Route]> = [],
): Backend {
  const prevBase = process.env.SF_API_BASE_URL;
  process.env.SF_API_BASE_URL = TEST_BASE;
  const calls: ParsedReq[] = [];
  const stub = stubFetch({
    respond: (raw) => {
      const req = parse(raw);
      calls.push(req);
      const key = `${req.method} ${req.path}`;
      const exact = routes[key] ?? DEFAULTS[key];
      if (exact) return exact(req);
      for (const [re, route] of patterns) {
        if (re.test(key)) return route(req);
      }
      return {
        status: 404,
        json: { code: "not_found", detail: `no fake route for ${key}` },
      };
    },
  });
  return {
    calls,
    restore: () => {
      stub.restore();
      if (prevBase === undefined) delete process.env.SF_API_BASE_URL;
      else process.env.SF_API_BASE_URL = prevBase;
    },
  };
}

/** The JSON between the untrusted-content markers of a fenced reply. */
export function fencedJson(text: string): Record<string, unknown> {
  const m =
    /===== BEGIN UNTRUSTED PAPER CONTENT[^\n]*=====\n([\s\S]*?)\n===== END UNTRUSTED PAPER CONTENT =====/.exec(
      text,
    );
  if (!m) throw new Error(`reply is not fenced:\n${text.slice(0, 300)}`);
  return JSON.parse(m[1]) as Record<string, unknown>;
}

/** What follows the END marker: the trusted footer, or "". */
export function afterFence(text: string): string {
  const i = text.indexOf("===== END UNTRUSTED PAPER CONTENT =====");
  return i < 0
    ? ""
    : text.slice(i + "===== END UNTRUSTED PAPER CONTENT =====".length).trim();
}

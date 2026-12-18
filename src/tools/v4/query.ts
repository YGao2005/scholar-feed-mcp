/**
 * v4 `query`: read-only analytics over the corpus through a safe JSON DSL (NOT SQL).
 *
 *   query({})          GET  /public/query/schema   entities, fields, operators, limits, examples
 *   query({where...})  POST /public/query          {from, where, group_by, agg, order_by, select, limit}
 *
 * The DSL is owned by the backend (it whitelists every identifier and binds every value). This tool
 * only normalises the shapes agents tend to guess, so the backend sees one canonical form:
 *   where     [{field, op, value}]  or a {field: value} map  or {field: {">=": 2020}}
 *   agg       [{fn, field?}]        or "count" / "avg(citation_count)"
 *   order_by  [{field, dir}]        or "citation_count desc" / "-year"
 * It never validates field names or operators itself: the backend rejects them with the list of
 * valid ones, and the legacy 300-char cap on relayed error text can cut that list short, so every
 * error here ends with a pointer to query({}) for the full schema.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../../client.js";
import {
  type Args,
  ArgError,
  type ArgSpec,
  asRecord,
  asString,
  fail,
  fencedResult,
  intIn,
  looseInput,
  normalizeArgs,
  statusResult,
  stringList,
} from "./_common.js";

export const QUERY_SPEC: ArgSpec = {
  names: ["from", "where", "group_by", "agg", "order_by", "select", "limit"],
  aliases: {
    entity: "from",
    table: "from",
    source: "from",
    filter: "where",
    filters: "where",
    groupby: "group_by",
    group: "group_by",
    aggregate: "agg",
    aggregates: "agg",
    aggs: "agg",
    sort: "order_by",
    order: "order_by",
    orderby: "order_by",
    fields: "select",
    columns: "select",
    n: "limit",
  },
};

const OP_ALIASES: Record<string, string> = {
  "==": "=",
  "=": "=",
  eq: "=",
  equals: "=",
  is: "=",
  "<>": "!=",
  "!=": "!=",
  ne: "!=",
  neq: "!=",
  gt: ">",
  gte: ">=",
  ge: ">=",
  lt: "<",
  lte: "<=",
  le: "<=",
  match: "matches",
  search: "matches",
};

const DESCRIPTION =
  "Counts, trends and filters over the whole paper corpus, answered by the server (not SQL): papers per year or category, most-cited papers by author or venue, who cites A but not B. " +
  "Call query({}) first: it returns the entities, fields, operators, limits and worked examples. " +
  "Then pass from (default papers), where [{field, op, value}], group_by, agg [{fn, field}], order_by [{field, dir}], select, limit (max 200). Rows are capped at limit and the reply says when it cut. " +
  "It holds no results/benchmark data, so it cannot say what a paper reports on a benchmark; use read for that.";

export function register(server: McpServer): void {
  server.registerTool(
    "query",
    {
      description: DESCRIPTION,
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: looseInput({
        from: z.string().optional().describe("Entity, default papers."),
        where: z
          .array(z.unknown())
          .optional()
          .describe(
            "Filters, ANDed: [{field, op, value}]. Ops are listed by query({}).",
          ),
        group_by: z
          .array(z.string())
          .optional()
          .describe("Up to 2 of the group fields in the schema."),
        agg: z
          .array(z.unknown())
          .optional()
          .describe("[{fn: count|avg|min|max|sum|count_distinct, field?}]."),
        order_by: z
          .array(z.unknown())
          .optional()
          .describe("[{field, dir: asc|desc}]."),
        select: z
          .array(z.string())
          .optional()
          .describe("Columns to return (when not aggregating)."),
        limit: z.number().optional().describe("Rows, 1-200."),
      }),
    },
    async (raw) => {
      const norm = normalizeArgs("query", raw as Args, QUERY_SPEC);
      if ("error" in norm) return norm.error;
      const a = norm.args;
      try {
        const from = asString(a.from, "from") ?? "papers";
        const onlyDefaultFrom =
          Object.keys(a).every((k) => k === "from") &&
          from.toLowerCase() === "papers";
        if (Object.keys(a).length === 0 || onlyDefaultFrom) {
          // Our own text (the backend's DSL description), not paper content: not fenced.
          return statusResult(
            await client.get<unknown>("/public/query/schema"),
          );
        }
        const body = buildBody(from, a);
        const res = asRecord(await client.post<unknown>("/public/query", body));
        const truncated = res.truncated === true;
        const out = {
          ...res,
          ...(truncated
            ? {
                more: `rows were cut at limit ${String(body.limit ?? "the default")}: narrow with where, aggregate with group_by/agg, or raise limit (max 200)`,
              }
            : {}),
        };
        return fencedResult(out);
      } catch (error) {
        if (error instanceof ArgError) return fail(`query: ${error.message}`);
        const msg = error instanceof Error ? error.message : String(error);
        return fail(
          `${msg} Call query({}) for the full list of fields and operators.`,
        );
      }
    },
  );
}

function buildBody(from: string, a: Args): Record<string, unknown> {
  const body: Record<string, unknown> = { from };
  if (a.where !== undefined) body.where = normalizeWhere(a.where);
  const groupBy = stringList(a.group_by, "group_by");
  if (groupBy) body.group_by = groupBy;
  if (a.agg !== undefined) body.agg = normalizeAgg(a.agg);
  if (a.order_by !== undefined) body.order_by = normalizeOrder(a.order_by);
  const select = stringList(a.select, "select");
  if (select) body.select = select;
  const limit = intIn(a.limit, "limit", 1, 200);
  if (limit !== undefined) body.limit = limit;
  return body;
}

function normalizeOp(op: unknown): string {
  const s = String(op ?? "")
    .trim()
    .toLowerCase();
  return OP_ALIASES[s] ?? s;
}

function normalizeWhere(v: unknown): unknown[] {
  if (Array.isArray(v)) {
    return v.map((item) => {
      const r = asRecord(item);
      if (Object.keys(r).length === 0) {
        throw new ArgError("each where entry must be {field, op, value}.");
      }
      return {
        field: r.field ?? r.name ?? r.column ?? r.key,
        op: normalizeOp(r.op ?? r.operator ?? r.cmp ?? r.comparison ?? "="),
        value: r.value !== undefined ? r.value : (r.val ?? r.values ?? r.v),
      };
    });
  }
  // {field: value} / {field: [a, b]} / {field: {">=": 2020}}
  const map = asRecord(v);
  if (Object.keys(map).length === 0)
    throw new ArgError("where must be a list of {field, op, value}.");
  const out: unknown[] = [];
  for (const [field, val] of Object.entries(map)) {
    if (Array.isArray(val)) out.push({ field, op: "in", value: val });
    else if (val !== null && typeof val === "object") {
      for (const [op, x] of Object.entries(val as Record<string, unknown>)) {
        out.push({ field, op: normalizeOp(op), value: x });
      }
    } else out.push({ field, op: "=", value: val });
  }
  return out;
}

function normalizeAgg(v: unknown): unknown[] {
  const list = Array.isArray(v) ? v : [v];
  return list.map((item) => {
    if (typeof item === "string") {
      const m = /^\s*(\w+)\s*(?:\(\s*(\w*)\s*\))?\s*$/.exec(item);
      if (!m)
        throw new ArgError(
          `agg entry ${JSON.stringify(item)} must be {fn, field?} or like "avg(citation_count)".`,
        );
      return m[2]
        ? { fn: m[1].toLowerCase(), field: m[2] }
        : { fn: m[1].toLowerCase() };
    }
    const r = asRecord(item);
    const fn = r.fn ?? r.function ?? r.op ?? r.agg;
    if (typeof fn !== "string")
      throw new ArgError(
        "each agg entry needs fn (count, avg, min, max, sum, count_distinct).",
      );
    return {
      fn: fn.toLowerCase(),
      ...(r.field !== undefined && r.field !== null ? { field: r.field } : {}),
    };
  });
}

function normalizeOrder(v: unknown): unknown[] {
  const list = Array.isArray(v) ? v : [v];
  return list.map((item) => {
    if (typeof item === "string") {
      const m = /^\s*(-?)\s*([\w.]+)\s*(asc|desc)?\s*$/i.exec(item);
      if (!m)
        throw new ArgError(
          `order_by entry ${JSON.stringify(item)} must be {field, dir} or like "citation_count desc".`,
        );
      return {
        field: m[2],
        dir: (m[3] ?? (m[1] === "-" ? "desc" : "asc")).toLowerCase(),
      };
    }
    const r = asRecord(item);
    const field = r.field ?? r.name ?? r.column ?? r.by;
    if (typeof field !== "string")
      throw new ArgError("each order_by entry needs field.");
    const dir = String(r.dir ?? r.direction ?? r.order ?? "asc").toLowerCase();
    return {
      field,
      dir: dir === "descending" ? "desc" : dir === "ascending" ? "asc" : dir,
    };
  });
}

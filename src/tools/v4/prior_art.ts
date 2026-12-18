/**
 * v4 `prior_art`: before you claim something is new, the closest existing work.
 *
 *   POST /public/prior-art  {idea, k?, before?, exclude_ids?}
 *     -> {matches:[{arxiv_id,title,year,venue,citation_count,similarity,claim,newer_than_12m}],
 *         newest:[...], note}
 *
 * The backend embeds the idea, takes the nearest ~80 papers by embedding, diversifies them (MMR) to
 * k, and returns each one's central claim. There is NO LLM judgement in it: the calling agent does
 * the comparing, which is why `claim` is what a paper says it does, not whether it anticipates the
 * idea.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../../client.js";
import { fencedV4 } from "../_affordances.js";
import {
  type Args,
  ArgError,
  type ArgSpec,
  asDate,
  asRecord,
  asString,
  fail,
  failFrom,
  idList,
  intIn,
  looseInput,
  normalizeArgs,
  unversion,
} from "./_common.js";
import { textResult } from "./_common.js";

export const PRIOR_ART_SPEC: ArgSpec = {
  names: ["idea", "k", "before", "exclude_ids"],
  aliases: {
    q: "idea",
    query: "idea",
    text: "idea",
    description: "idea",
    claim: "idea",
    topic: "idea",
    limit: "k",
    n: "k",
    top_k: "k",
    before_date: "before",
    until: "before",
    published_before: "before",
    exclude: "exclude_ids",
  },
};

const MAX_K = 25;

const DESCRIPTION =
  "Prior-art check: pass an idea or claim in a few sentences and get the closest existing papers, diverse rather than ten near-duplicates, each with arxiv_id, title, year, venue, citation_count, a cosine_similarity, the paper's own claim, and newer_than_12m. " +
  '`newest` lists the 3 most similar papers from the last 12 months, which is where a "novel" idea usually already exists. ' +
  "It does not judge novelty: you compare each claim to your idea (read a match for the details). Set before (a date or year) to see only what predates a cutoff.";

export function register(server: McpServer): void {
  server.registerTool(
    "prior_art",
    {
      description: DESCRIPTION,
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: looseInput({
        // Optional in the schema so aliases (q, query, description) get through the SDK; required in the handler.
        idea: z
          .string()
          .optional()
          .describe("Required. The idea or claim, in a few sentences."),
        k: z
          .number()
          .optional()
          .describe(`Matches to return, default 10, max ${MAX_K}.`),
        before: z
          .string()
          .optional()
          .describe(
            "Only papers published before this date (YYYY-MM-DD) or year.",
          ),
        exclude_ids: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe(
            "arXiv ids to leave out, e.g. the paper that prompted the idea.",
          ),
      }),
    },
    async (raw) => {
      const norm = normalizeArgs("prior_art", raw as Args, PRIOR_ART_SPEC);
      if ("error" in norm) return norm.error;
      const a = norm.args;
      try {
        const idea = asString(a.idea, "idea");
        if (idea === undefined)
          throw new ArgError(
            "idea is required: describe the idea or claim in a few sentences.",
          );
        const k = intIn(a.k, "k", 1, MAX_K);
        const before = asDate(a.before, "before", "start");
        const exclude = idList(a.exclude_ids, "exclude_ids");
        const body: Record<string, unknown> = { idea };
        if (k !== undefined) body.k = k;
        if (before !== undefined) body.before = before;
        if (exclude) body.exclude_ids = exclude;

        const res = asRecord(
          await client.post<unknown>("/public/prior-art", body),
        );
        const matches = shapeList(res.matches);
        const newest = shapeList(res.newest);
        const asked = k ?? 10;
        const out: Record<string, unknown> = {
          shown: matches.length,
          ...(matches.length >= asked && asked < MAX_K
            ? {
                more: `raise k (max ${MAX_K}) for more matches, or pass exclude_ids=[ids above] to see the next-closest`,
              }
            : {}),
          ...(matches.length >= MAX_K
            ? {
                more: `k is at its max of ${MAX_K}: pass exclude_ids=[ids above] to see the next-closest`,
              }
            : {}),
          ...(typeof res.note === "string" && res.note
            ? { note: res.note }
            : {}),
          matches,
          newest,
        };
        return textResult(fencedV4(out, "prior_art"));
      } catch (error) {
        if (error instanceof ArgError)
          return fail(`prior_art: ${error.message}`);
        return failFrom(error);
      }
    },
  );
}

function shapeList(v: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) return [];
  return v.map((item) => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(asRecord(item))) {
      if (value === null || value === undefined || value === "") continue;
      if (key === "arxiv_id") out.arxiv_id = unversion(value);
      else if (key === "similarity" || key === "similarity_score") {
        if (typeof value === "number")
          out.cosine_similarity = Math.round(value * 1000) / 1000;
      } else if (key === "newer_than_12m") {
        if (value === true) out.newer_than_12m = true;
      } else out[key] = value;
    }
    return out;
  });
}

/**
 * check_drift tool — DriftKB: is the method I use superseded, and by what?
 *
 * Wraps GET /public/drift/check (TOOL-12). Serves the grounded supersession
 * knowledge base: per builder-problem FAMILY (e.g. 'kvcache'), it ranks the
 * most-superseded baselines from two independent grounded signals — verbatim
 * textual critique RECEIPTS and benchmark-DOMINANCE edges (winner numbers +
 * condition, copied from the paper's table) — plus the competition sub-problems
 * and the live frontier. No LLM call; reads denormalized serving tables.
 *
 * Two modes off one call:
 *   • method given  → focused verdict for that method (who critiques it, who
 *     beats it with numbers, newer not-yet-superseded alternatives).
 *   • method omitted → the family "living systematic review" map.
 *
 * Anonymous-capable (no Pro key required). Endpoint: GET /public/drift/check
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../client.js";
import { fencePaperContent } from "./_untrusted.js";
import { asStructuredObject, looseObject } from "./_output.js";

// Permissive output shape (all-optional, loose) covering both modes. looseObject
// keeps unknown keys out of the PUBLISHED schema's additionalProperties, so a
// backend addition can't hard-fail a validating client (see _output.ts / #42).
const driftOutput = looseObject({
  family: z.string().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  method: z.string().optional(),
  found: z.boolean().optional(),
  verdict: z.string().optional(),
  summary: z.string().optional(),
  superseded_rank: z.number().nullable().optional(),
  methods_ranked: z.number().optional(),
  critiqued_by_papers: z.number().optional(),
  beaten_by_papers: z.number().optional(),
  sub_problem: z.string().nullable().optional(),
  anchor_arxiv: z.string().nullable().optional(),
  anchor_title: z.string().nullable().optional(),
  first_seen: z.string().nullable().optional(),
  criticized_by: z.array(z.unknown()).optional(),
  beaten_by: z.array(z.unknown()).optional(),
  newer_alternatives: z.array(z.unknown()).optional(),
  most_superseded: z.array(z.unknown()).optional(),
  sub_problems: z.array(z.unknown()).optional(),
  frontier: z.array(z.unknown()).optional(),
  suggestions: z.array(z.string()).optional(),
  available_families: z.array(z.unknown()).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
  message: z.string().optional(),
  note: z.string().optional(),
});

export function register(server: McpServer): void {
  server.registerTool(
    "check_drift",
    {
      title: "Check Drift (is my method superseded?)",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: driftOutput,
      description:
        "Answers 'for my problem, is the method I use superseded, and by what?' from a knowledge base of verbatim critiques and benchmark results in arXiv papers (no LLM call). Use it when choosing or reviewing a technique, or to check whether a baseline a paper relies on has been beaten. With `family` and `method` you get a verdict: how superseded it is, WHO critiques it (quote + citing paper), WHO beats it (winner, numbers, condition, source paper), and the alternatives in the same sub-problem not yet superseded. Without `method` you get the whole-family map: most-superseded baselines, sub-problems and the live frontier. Does not require a Pro API key. Coverage: ~10 builder-problem families. 'Superseded' means beaten in a published comparison, not dead or unusable; production frameworks (LangChain, LlamaIndex, etc.) appear only as baselines, never as winners; results are a literature signal, not a deployment recommendation. GROUNDING: every quote and every benchmark number is checked against the source paper's LaTeX, so neither can be fabricated. ATTRIBUTION is NOT checked: a real quote may be about a class of methods or a pronoun ('these methods', 'they') rather than the named one. No end-to-end precision has been measured, so read the quote and its citing paper before repeating a verdict, and cite the source rather than asserting supersession as fact.",
      inputSchema: {
        family: z
          .string()
          .min(1)
          .max(60)
          .optional()
          .describe(
            "Builder-problem family to query, e.g. 'rag' (retrieval-augmented generation), 'peft' (parameter-efficient fine-tuning), 'kvcache' (KV-cache compression). Omit it (or pass an unknown family like 'list') to get the live list of available families to pick from — start here if you don't know the family for a method.",
          ),
        method: z
          .string()
          .max(80)
          .optional()
          .describe(
            "Method to check, e.g. 'SnapKV', 'H2O', 'StreamingLLM' (case/spacing-insensitive). Omit to get the whole-family map instead of a single-method verdict.",
          ),
        limit: z
          .number()
          .int()
          .min(3)
          .max(50)
          .default(12)
          .describe(
            "Max items per list — receipts, dominance edges, frontier (3–50, default 12).",
          ),
      },
    },
    async ({ family, method, limit }) => {
      try {
        // family is optional: when omitted, send the "list" sentinel the backend
        // already answers with the available-families list (a graceful 200, same as
        // an unknown family) instead of a 422. An agent that knows a method but not
        // its family can call with method alone and get the picker, not an error.
        const params: Record<string, string> = {
          family: family && family.trim() ? family.trim() : "list",
          limit: String(limit),
        };
        if (method && method.trim()) {
          params.method = method.trim();
        }
        const result = await client.get<unknown>("/public/drift/check", params);
        return {
          content: [{ type: "text" as const, text: fencePaperContent(result) }],
          structuredContent: asStructuredObject(result),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    },
  );
}

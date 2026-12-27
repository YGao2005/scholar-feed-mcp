/**
 * get_citations tool — fetch the citation graph for a paper.
 *
 * Endpoint: GET /public/papers/{arxiv_id}/citations
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../client.js";
import { fencedWithNextSteps } from "./_affordances.js";
import { asStructuredObject, papersOutput } from "./_output.js";

export function register(server: McpServer): void {
  server.registerTool(
    "get_citations",
    {
      title: "Get Citations",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: papersOutput,
      description:
        "What a paper cites, or what cites it. The default order lists the most famous citers, often old and off-topic: for newer work building on a paper, set sort.",
      inputSchema: {
        arxiv_id: z.string().min(1).describe("arXiv ID of the paper"),
        direction: z
          .enum(["citing", "cited_by"])
          .default("cited_by")
          .describe(
            "'citing' = papers it cites; 'cited_by' = papers that cite it",
          ),
        sort: z
          .enum(["citations", "recent", "relevance"])
          .default("citations")
          .describe(
            "'citations' = most cited first; 'recent' = newest first; 'relevance' = closest in topic first",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Number of papers to return (max 50)"),
        fields: z
          .string()
          .optional()
          .describe(
            "Comma-separated list of fields to return (e.g. 'arxiv_id,title,llm_summary,abstract'). The abstract is only returned when named here. If omitted, returns the lean default unless verbose=true.",
          ),
        verbose: z
          .boolean()
          .optional()
          .describe(
            "If true, returns the full 21-field shape (lean default plus primary_category, arxiv_url, pdf_url, rank_score, institution_tags, impact_badge, realized_weight). Does NOT add the abstract. Ignored when `fields` is provided.",
          ),
        exclude_ids: z
          .array(z.string())
          .optional()
          .describe("arXiv IDs to leave out (already seen)"),
      },
    },
    async ({
      arxiv_id,
      direction,
      sort,
      limit,
      fields,
      verbose,
      exclude_ids,
    }) => {
      try {
        const params: Record<string, string> = {
          direction,
          limit: String(limit),
        };
        if (sort !== "citations") params.sort = sort;
        if (fields !== undefined) params.fields = fields;
        if (verbose === true) params.verbose = "true";
        if (exclude_ids !== undefined && exclude_ids.length > 0)
          params.exclude_ids = exclude_ids.join(",");

        const result = await client.get<unknown>(
          `/public/papers/${encodeURIComponent(arxiv_id)}/citations`,
          params,
        );
        return {
          content: [
            {
              type: "text" as const,
              text: fencedWithNextSteps(result, "citations"),
            },
          ],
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

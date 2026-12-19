/**
 * get_paper tool — fetch details for one or more papers by arXiv ID.
 *
 * v3 changes:
 *   - arxiv_ids: string[]  (required array; single-paper = [id])
 *   - format: 'json' | 'bibtex'  — bibtex replaces removed export_bibtex tool
 *   - batch (len >= 1) calls GET /public/papers?arxiv_ids[]=...  (Branch A;
 *     POST /papers/batch was retired in plan 02)
 *
 * Endpoints:
 *   GET /public/papers?arxiv_ids[]=...          (batch, json — repeated query params)
 *   GET /public/papers/{arxiv_id}?format=bibtex (single bibtex)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../client.js";
import { fencedWithNextSteps } from "./_affordances.js";
import { asStructuredObject, getPaperOutput } from "./_output.js";

export function register(server: McpServer): void {
  server.registerTool(
    "get_paper",
    {
      title: "Get Paper",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: getPaperOutput,
      description:
        "Get full details for one or more papers by arXiv ID. Pass a single-element array for one paper; pass multiple IDs to batch-fetch up to 50 papers in one call. Pass format='bibtex' to get a .bib citation entry (bibtex is single-paper only; for multi-paper bibtex, call repeatedly). Default returns a lean shape (arxiv_id, title, authors, year, categories, has_code, github_url, citation_count, venue_name, llm_summary, llm_significance, llm_novelty_score, impact_pct — where impact_pct is the ML-forecast impact percentile 0-100 computed WITHIN the paper's own arXiv-category cohort, so it is a cohort-relative rank rather than an absolute score, and is NULL on older papers outside the recent ~90-day scoring window). Pass verbose=true for the 21-field shape (adds primary_category, arxiv_url, pdf_url, rank_score, institution_tags, impact_badge, realized_weight). Neither includes the abstract: use fields='arxiv_id,title,abstract' for it, or fetch_fulltext for the paper's text.",
      inputSchema: {
        arxiv_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .describe(
            "One or more arXiv IDs. Single-paper lookup uses [id]; batch lookup passes multiple IDs (max 50). Example: ['2407.15831'] or ['2407.15831', '2402.09906'].",
          ),
        format: z
          .enum(["json", "bibtex"])
          .optional()
          .describe(
            "Response format. 'json' (default) returns structured paper data. 'bibtex' returns a .bib citation entry. Bibtex mode uses the first ID in arxiv_ids.",
          ),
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
            "If true, returns the full 21-field shape (the lean default plus primary_category, arxiv_url, pdf_url, rank_score, institution_tags, impact_badge, realized_weight). It does NOT add the abstract: name it in `fields`. Ignored when `fields` is provided.",
          ),
      },
    },
    async ({ arxiv_ids, format, fields, verbose }) => {
      try {
        // bibtex mode: single-paper, use GET /papers/{id}?format=bibtex
        if (format === "bibtex") {
          const id = arxiv_ids[0];
          const result = await client.get<{
            bibtex: string;
            count: number;
            not_found: string[];
          }>(`/public/papers/${encodeURIComponent(id)}`, { format: "bibtex" });
          // Return the bibtex string directly (the backend wraps it in {bibtex, count, not_found})
          const bibText = result.bibtex ?? JSON.stringify(result, null, 2);
          return {
            content: [{ type: "text" as const, text: bibText }],
            structuredContent: {
              ok: true,
              format: "bibtex",
              bibtex: result.bibtex,
              count: result.count,
              not_found: result.not_found,
            },
          };
        }

        // JSON mode (batch or single): repeated ?arxiv_ids[]=... params routed
        // through the shared client (auth, timeout, and error handling).
        const search = new URLSearchParams();
        for (const id of arxiv_ids) {
          search.append("arxiv_ids[]", id);
        }
        if (fields !== undefined) search.set("fields", fields);
        if (verbose === true) search.set("verbose", "true");

        const result = await client.getWithParams<unknown>(
          "/public/papers",
          search,
        );

        return {
          content: [
            {
              type: "text" as const,
              text: fencedWithNextSteps(result, "paper"),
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

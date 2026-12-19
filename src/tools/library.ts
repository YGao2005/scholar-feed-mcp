/**
 * Library write/read tools — save_paper, unsave_paper, like_paper, list_library.
 *
 * These MUTATE the authenticated user's library and personalization. They require
 * an SF_API_KEY (the sf_ key resolves to the same account that owns the website
 * library); without a key the backend rejects the request and the tool surfaces it.
 *
 * Idempotency note: /interactions/save TOGGLES, and un-saving ALSO deletes the paper
 * from every collection it is filed in (backend `_clear_paper_from_collections`: the
 * saved library is a superset of every collection). So a toggle is not merely
 * agent-hostile (a retried call undoes itself) — on an already-saved paper it is
 * DESTRUCTIVE, and "toggle back to restore" does not restore the memberships.
 *
 *   - save_paper therefore READS the library first (see savedState) and only calls the
 *     toggle for a paper it has proven is not saved. It never toggles an already-saved
 *     paper. If the read cannot settle the question it refuses rather than guessing.
 *   - unsave_paper keeps toggle-and-correct: un-saving a paper that is not saved is a
 *     no-op on state (there are no memberships to lose), so the self-correction there
 *     is harmless.
 *   - like_paper uses /interactions/boost, which is INSERT-only (idempotent) and
 *     records a "more like this" signal.
 *
 * There is no insert-only "save" route. The only one is POST /collections/{id}/papers
 * (auto-saves with ON CONFLICT DO NOTHING), which needs a collection — hence add_to_collection
 * is the offered alternative whenever saved-state cannot be verified.
 *
 * Paper references are arXiv IDs (e.g. "2407.15831" or "2407.15831v2") — the backend
 * resolves arXiv → internal id on the write path.
 *
 * list_library RESPONSE SHAPE: the backend picks it from the auth type, not from a flag
 * we send — an sf_ key gets the lean agent record (llm_summary instead of the abstract,
 * nulls omitted, plus note_text / is_read / collections), while the website's JWT keeps
 * the full shape. Measured 2026-09-03, the old shape cost 26,253 tokens for a 38-paper
 * library with 49.6% of that being abstracts and 19 always-null fields; the lean one is
 * ~6.8k. `verbose`/`fields` are the deliberate opt-out, never a requirement.
 *
 * Endpoints:
 *   POST /interactions/save   (toggle; body {paper_id})
 *   POST /interactions/boost  (insert-only 'like'; body {paper_id})
 *   GET  /library             (saved papers; verbose/fields/q optional) — also the
 *                             saved-state probe for save_paper
 *   GET  /public/papers/{id}  (title only, to narrow a large-library probe)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../client.js";
import { fencePaperContent } from "./_untrusted.js";
import {
  asStructuredObject,
  papersOutput,
  statusContent,
  statusOutput,
} from "./_output.js";

export interface ToggleResult {
  success: boolean;
  action: string; // 'added' | 'removed'
  paper_id: string;
}

function text(t: string, structured?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: t }],
    structuredContent: structured ?? statusContent(t),
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

/** The backend serves/stores ids versioned ("1706.03762v7"); callers pass either form. */
export function stripVersion(id: string): string {
  return id.trim().replace(/v\d+$/i, "");
}

/** /library max page size (backend `limit` is le=100). */
const LIBRARY_PAGE = 100;
/** Pages a full scan may read before giving up (10 x 100 = a 1,000-paper library). */
const MAX_SCAN_PAGES = 10;

export type SavedState = "saved" | "absent" | "unknown";

interface LibraryPage {
  papers?: Array<{ arxiv_id?: unknown }>;
  has_more?: unknown;
}

/**
 * Page through GET /library looking for `target` (version-stripped).
 *
 *   "saved"   — found; definitive.
 *   "absent"  — the listing ENDED (has_more === false) without it; definitive.
 *   "unknown" — the page cap was hit, or the response was not the shape we rely on.
 *               Never read this as "not saved": the caller must not toggle on it.
 *
 * `q` narrows server-side (ILIKE over title/abstract/authors). It is only a faster way
 * to reach the same listing, so the same three-way verdict applies to it.
 */
async function scanLibrary(
  target: string,
  q: string | undefined,
  maxPages: number,
): Promise<SavedState> {
  for (let page = 1; page <= maxPages; page++) {
    const params: Record<string, string> = {
      limit: String(LIBRARY_PAGE),
      page: String(page),
      fields: "arxiv_id",
    };
    if (q !== undefined) params.q = q;
    const res = await client.get<LibraryPage>("/library", params);
    if (!Array.isArray(res.papers)) return "unknown";
    for (const p of res.papers) {
      if (
        typeof p.arxiv_id === "string" &&
        stripVersion(p.arxiv_id) === target
      ) {
        return "saved";
      }
    }
    if (res.has_more === false) return "absent";
    if (res.has_more !== true) return "unknown";
  }
  return "unknown";
}

/**
 * Is `arxiv_id` already in the caller's library? Read-only; never toggles.
 *
 * 1. An unfiltered first page settles any library of up to 100 papers in one request.
 * 2. A bigger library is narrowed by the paper's own title (one extra request).
 *    ILIKE treats `%` and `_` as wildcards, which only WIDENS a match, so a hit-or-miss
 *    on the filtered listing is as good as the full listing. A BACKSLASH is different:
 *    it is LIKE's escape character, so a LaTeX title (`$\ell_1$`) cannot match itself
 *    and the filter would report "absent" for a paper that is saved. Such titles fall
 *    back to paging the unfiltered listing.
 */
export async function savedState(arxiv_id: string): Promise<SavedState> {
  const target = stripVersion(arxiv_id);

  const first = await scanLibrary(target, undefined, 1);
  if (first !== "unknown") return first;

  // Single-paper route on purpose: unlike the batch route (which only expands
  // versions v1-v10) it matches ANY stored version, and it 404s with a detail.
  const paper = await client.get<{ title?: unknown }>(
    `/public/papers/${encodeURIComponent(arxiv_id.trim())}`,
    { fields: "title" },
  );
  const title = typeof paper.title === "string" ? paper.title.trim() : "";
  if (title.length > 0 && !title.includes("\\")) {
    return scanLibrary(target, title, MAX_SCAN_PAGES);
  }
  return scanLibrary(target, undefined, MAX_SCAN_PAGES);
}

export function register(server: McpServer): void {
  server.registerTool(
    "save_paper",
    {
      title: "Save Paper",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: statusOutput,
      description:
        "Save a paper to the authenticated user's Scholar Feed library (bookmark). MUTATES the library and feeds the user's personalization — saved papers are the strongest signal in the For You feed and the email digest. Idempotent and non-destructive: it checks your library first and never un-saves an already-saved paper, so collection filing is kept. Requires SF_API_KEY. To file it into a named collection in one step, use add_to_collection (that also saves).",
      inputSchema: {
        arxiv_id: z
          .string()
          .min(1)
          .describe("arXiv ID of the paper to save, e.g. '2407.15831'."),
      },
    },
    async ({ arxiv_id }) => {
      try {
        const state = await savedState(arxiv_id);
        if (state === "unknown") {
          // Toggling blind could un-save the paper and drop its collection filing, so
          // refuse. add_to_collection is the insert-only path that also saves.
          return errorResult(
            new Error(
              `Could not confirm whether ${arxiv_id} is already in your library, so it was NOT toggled (that could drop its collections). Check list_library, or use add_to_collection, which saves idempotently.`,
            ),
          );
        }
        if (state === "saved") {
          const msg = `Already in your library (no change): ${arxiv_id}`;
          return text(msg, {
            ok: true,
            action: "no_change",
            arxiv_id,
            message: msg,
          });
        }
        const r1 = await client.post<ToggleResult>("/interactions/save", {
          paper_id: arxiv_id,
        });
        if (r1.action === "removed") {
          // Lost a race: another writer saved it between our read and the toggle, so
          // the toggle just un-saved it (and stripped its collections). Restore the
          // save, and say so — this is NOT "no change".
          await client.post<ToggleResult>("/interactions/save", {
            paper_id: arxiv_id,
          });
          const msg = `Already in your library: ${arxiv_id}. A concurrent change made this call briefly un-save it, so any collections it was filed in may have been cleared — check list_library and re-add it with add_to_collection if needed.`;
          return text(msg, {
            ok: true,
            action: "no_change",
            arxiv_id,
            message: msg,
          });
        }
        return text(`Saved to your library: ${arxiv_id}`, {
          ok: true,
          action: "saved",
          arxiv_id,
          message: `Saved to your library: ${arxiv_id}`,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "unsave_paper",
    {
      title: "Unsave Paper",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      outputSchema: statusOutput,
      description:
        "Remove a paper from the authenticated user's Scholar Feed library. MUTATES the library. Idempotent: removing a paper that isn't saved leaves it unsaved. Note: the saved library is a superset of all collections, so un-saving a paper ALSO removes it from every collection it was in. To keep it filed in a collection, use remove_from_collection instead (that leaves the paper saved). Requires SF_API_KEY.",
      inputSchema: {
        arxiv_id: z
          .string()
          .min(1)
          .describe("arXiv ID of the paper to remove from the library."),
      },
    },
    async ({ arxiv_id }) => {
      try {
        const r1 = await client.post<ToggleResult>("/interactions/save", {
          paper_id: arxiv_id,
        });
        if (r1.action === "added") {
          // It wasn't saved; the toggle just added it — undo to leave it unsaved.
          await client.post<ToggleResult>("/interactions/save", {
            paper_id: arxiv_id,
          });
          return text(
            `Paper was not in your library (no change): ${arxiv_id}`,
            {
              ok: true,
              action: "no_change",
              arxiv_id,
              message: `Paper was not in your library (no change): ${arxiv_id}`,
            },
          );
        }
        return text(`Removed from your library: ${arxiv_id}`, {
          ok: true,
          action: "removed",
          arxiv_id,
          message: `Removed from your library: ${arxiv_id}`,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "like_paper",
    {
      title: "Like Paper",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: statusOutput,
      description:
        "Like a paper — a 'more like this' calibration signal that tunes the user's For You feed toward similar work. INSERT-only and idempotent (liking twice is a no-op, never un-likes). Distinct from save_paper: like expresses taste for ranking; save bookmarks for later reading. Requires SF_API_KEY.",
      inputSchema: {
        arxiv_id: z.string().min(1).describe("arXiv ID of the paper to like."),
      },
    },
    async ({ arxiv_id }) => {
      try {
        await client.post("/interactions/boost", { paper_id: arxiv_id });
        return text(
          `Liked ${arxiv_id} — your feed will lean toward similar papers.`,
          {
            ok: true,
            action: "liked",
            arxiv_id,
            message: `Liked ${arxiv_id} — your feed will lean toward similar papers.`,
          },
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_library",
    {
      title: "List Library",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      outputSchema: papersOutput,
      description:
        "List the authenticated user's saved papers (their library), newest first. Read-only. Use this to review a reading list or to see what's already saved before saving more. Requires SF_API_KEY. " +
        "SHAPE: agent callers get a lean record — `llm_summary` (~300 chars) INSTEAD of the abstract, with empty fields omitted rather than sent as null. Each paper also carries the state that makes this a knowledge base rather than a bookmark list: `note_text` (the user's own recorded verdict, when one exists), `is_read`, and `collections` (the axes it is filed under, e.g. 'AgentOPA/G4'). " +
        "READ note_text FIRST. A paper carrying one was already judged in an earlier session — use that verdict instead of re-reading the paper and re-deriving it. If it is missing, consider recording one with annotate_paper so the next session inherits your conclusion. " +
        "Pass fields='...,abstract' only when you genuinely need the abstract (verbose=true does not add it); the lean default is the right choice for surveying what you already have.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(50)
          .describe("How many saved papers to return (max 100)."),
        page: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe("Page number for paging through a large library."),
        verbose: z
          .boolean()
          .optional()
          .describe(
            "Return the 21-field paper shape (lean default plus primary_category, arxiv_url, pdf_url, rank_score, institution_tags, impact_badge, realized_weight). Does NOT include the abstract: name it in `fields`.",
          ),
        fields: z
          .string()
          .optional()
          .describe(
            "Comma-separated fields to return, e.g. 'arxiv_id,title,abstract'. Overrides verbose. Library state (note_text/is_read/is_saved/collections) is always included regardless.",
          ),
      },
    },
    async ({ limit, page, verbose, fields }) => {
      try {
        const params: Record<string, string> = {
          limit: String(limit),
          page: String(page),
        };
        if (verbose === true) params.verbose = "true";
        if (fields !== undefined) params.fields = fields;
        const result = await client.get<unknown>("/library", params);
        // saved papers = untrusted content
        return text(fencePaperContent(result), asStructuredObject(result));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

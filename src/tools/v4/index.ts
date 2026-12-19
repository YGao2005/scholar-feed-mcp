/**
 * The v4 tool surface: five tools in place of 27 (see docs/architecture/agent-toolset-v4-spec.md in
 * the backend repo). Registered by registerAllTools when SF_TOOLSET is `v4` or `all`.
 *
 *   search     find papers + walk the citation graph   (search_papers, get_paper, get_citations,
 *                                                       get_foundational_lineage, find_author)
 *   read       outline / section / table of one paper   (fetch_fulltext)
 *   query      analytics over the corpus, safe JSON DSL (no legacy equivalent)
 *   prior_art  closest existing work to an idea         (no legacy equivalent)
 *   notebook   library, notes, collections, watches     (save/unsave/like/list_library/annotate,
 *                                                       *_collection, *_watch, check_watches)
 *
 * NOT in v4 (legacy / all only): check_drift, find_gaps, get_field_orientation, ask_library,
 * embed_text, co_author_graph.
 *
 * These names deliberately do not follow tool_grammar.test.ts's verb prefixes: that gate protects
 * the 27 PUBLISHED names, and runs against the legacy toolset. The five v4 names are the owner's.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { register as registerSearch } from "./search.js";
import { register as registerRead } from "./read.js";
import { register as registerQuery } from "./query.js";
import { register as registerPriorArt } from "./prior_art.js";
import { register as registerNotebook } from "./notebook.js";

export function registerV4Tools(server: McpServer): void {
  registerSearch(server);
  registerRead(server);
  registerQuery(server);
  registerPriorArt(server);
  registerNotebook(server);
}

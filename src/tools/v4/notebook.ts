/**
 * v4 `notebook`: ONE tool for the caller's own state (library, notes, collections, watches).
 * It composes the endpoints the legacy library / collection / watch / note tools already call, and
 * reuses their helpers where the logic is subtle (see below). Every action needs an account: with
 * no key the backend answers 403 and the shared client turns it into the SAME sign-in guidance the
 * legacy tools give, for stdio and remote alike. This file adds no auth logic of its own.
 *
 * ACTIONS (the eight in the spec, plus three so that every legacy capability stays reachable):
 *   save, unsave, like        POST /interactions/save | /interactions/boost
 *   note                      PUT|GET /notes/{id}              text given = write, absent = read
 *   collect                   POST /collections[/{id}/papers]  no ids = create/get the collection
 *   uncollect   (extra)       DELETE /collections/{id}/papers/{paper}
 *   list                      GET /library | /collections | /watches        (what=)
 *   watch                     POST /watches, PATCH /watches/{id}    create, or update if it exists
 *   unwatch     (extra)       DELETE /watches/{id}
 *   preview     (extra)       POST /watches/preview
 *   check                     GET /watches/hits
 *
 * SAVE NEVER TOGGLES BLIND. /interactions/save is a TOGGLE, and un-saving a paper also deletes it
 * from every collection. So `save` reads the library first (library.ts savedState) and toggles only
 * a paper it has proven is absent, exactly like the legacy save_paper. If the read cannot settle
 * it, it refuses rather than guess.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { client } from "../../client.js";
import { savedState, type ToggleResult } from "../library.js";
import {
  findCollectionByName,
  withNesting,
  type Collection,
} from "../collections_write.js";
import { buildSeed, findWatchByName, type Watch } from "../watches.js";
import {
  type Args,
  ArgError,
  type ArgSpec,
  asRecord,
  asString,
  bareId,
  fail,
  failFrom,
  fencedResult,
  idList,
  intIn,
  looseInput,
  normalizeArgs,
  resolveEnum,
  shapePaper,
  statusResult,
} from "./_common.js";

export const NOTEBOOK_SPEC: ArgSpec = {
  names: [
    "action",
    "id",
    "ids",
    "collection",
    "name",
    "text",
    "what",
    "q",
    "from_paper",
    "criteria",
    "novelty_min",
    "recency_days",
    "new_name",
    "limit",
    "page",
  ],
  aliases: {
    paper_id: "id",
    arxiv_id: "id",
    paper: "id",
    paper_ids: "ids",
    arxiv_ids: "ids",
    collection_name: "collection",
    collection_id: "collection",
    watch: "name",
    watch_name: "name",
    watch_id: "name",
    note: "text",
    note_text: "text",
    of: "what",
    kind: "what",
    target: "what",
    query: "q",
    anchor: "from_paper",
    anchor_paper_id: "from_paper",
    filter: "criteria",
    filters: "criteria",
    rename: "new_name",
    n: "limit",
  },
};

const ACTIONS = {
  save: ["bookmark", "save_paper"],
  unsave: ["unbookmark", "unsave_paper", "remove_from_library"],
  like: ["boost", "like_paper", "upvote"],
  note: ["annotate", "annotate_paper", "notes", "comment"],
  collect: [
    "add_to_collection",
    "collection",
    "file",
    "create_collection",
    "add",
  ],
  uncollect: ["remove_from_collection", "uncollect"],
  list: [
    "list_library",
    "library",
    "list_collections",
    "list_watches",
    "ls",
    "show",
  ],
  watch: ["create_watch", "update_watch", "follow", "track"],
  unwatch: ["delete_watch", "unfollow", "untrack"],
  preview: ["preview_watch", "dry_run"],
  check: ["check_watches", "hits", "watch_hits", "inbox"],
} as const;

type Action = keyof typeof ACTIONS;

const WHAT = {
  library: ["papers", "saved", "lib"],
  collections: ["collection", "folders"],
  watches: ["watch"],
} as const;

const MAX_BATCH = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DESCRIPTION =
  "Your account's state, one tool. action: save | unsave | like (id or ids, max 20); note (id + text; omit text to read it; a note is what the next session reads); " +
  'collect | uncollect (id(s) + collection name, "A/B" nests, created if new; collect with no id creates it); list (what = library | collections | watches); ' +
  "watch (name + q | from_paper | collection | criteria: create or update a standing watch) | unwatch | preview (dry-run criteria) | check (new matches). Needs an API key.";

export function register(server: McpServer): void {
  server.registerTool(
    "notebook",
    {
      description: DESCRIPTION,
      // Mutating, and unsave/uncollect/unwatch delete: the conservative hint for a combined tool.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
      inputSchema: looseInput({
        // Optional in the schema so a client that sends the action under an alias is not rejected by the SDK.
        action: z
          .string()
          .optional()
          .describe(
            "Required. save | unsave | like | note | collect | uncollect | list | watch | unwatch | preview | check",
          ),
        id: z.string().optional().describe("arXiv id."),
        ids: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Several arXiv ids, max 20."),
        collection: z
          .string()
          .optional()
          .describe(
            "Collection name or UUID. For watch: watch the neighbourhood of this collection.",
          ),
        name: z.string().optional().describe("Watch name (or UUID)."),
        text: z
          .string()
          .optional()
          .describe("note: your verdict, max 5000 chars."),
        what: z
          .string()
          .optional()
          .describe("list: library (default) | collections | watches."),
        q: z.string().optional().describe("watch: topic seed."),
        from_paper: z
          .string()
          .optional()
          .describe("watch: arXiv id to follow neighbours of."),
        criteria: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "watch/preview: ANDed filter. Keys: collections{ids,relation}, authors{names}, categories[], text{query}, has_code, min_novelty, similar{to,min_score}, rank, min_impact_pct.",
          ),
        novelty_min: z
          .number()
          .optional()
          .describe("watch: novelty floor 0-1, default 0.5."),
        recency_days: z
          .number()
          .optional()
          .describe("watch/preview: look-back days, 1-60."),
        new_name: z.string().optional().describe("watch: rename."),
        limit: z
          .number()
          .optional()
          .describe(
            "list/check: max items (list default 50, check 20; max 100).",
          ),
        page: z.number().optional().describe("list library: 1-based page."),
      }),
    },
    async (raw) => {
      const norm = normalizeArgs("notebook", raw as Args, NOTEBOOK_SPEC);
      if ("error" in norm) return norm.error;
      try {
        return await runNotebook(norm.args);
      } catch (error) {
        if (error instanceof ArgError)
          return fail(`notebook: ${error.message}`);
        return failFrom(error);
      }
    },
  );
}

// -------------------------------------------------------------------------------------------

function paperIds(a: Args, required: boolean): string[] {
  const single = a.id !== undefined ? [bareId(a.id, "id")] : [];
  const many = idList(a.ids, "ids") ?? [];
  const all = [...new Set([...single, ...many])];
  if (all.length === 0 && required)
    throw new ArgError("pass id (or ids) with the paper's arXiv id.");
  if (all.length > MAX_BATCH) {
    throw new ArgError(
      `at most ${MAX_BATCH} ids per call; got ${all.length}. Call again with the rest.`,
    );
  }
  return all;
}

/** Run `fn` per id; on a thrown error stop and say what already succeeded (a mutation is not undone). */
async function eachId<T>(
  ids: string[],
  fn: (id: string) => Promise<T>,
): Promise<T[]> {
  const done: T[] = [];
  for (const id of ids) {
    try {
      done.push(await fn(id));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const progress =
        done.length > 0
          ? ` Already done before this error: ${JSON.stringify(done)}.`
          : "";
      throw new Error(`${id}: ${msg}${progress}`, { cause: error });
    }
  }
  return done;
}

async function runNotebook(a: Args) {
  const rawAction = asString(a.action, "action");
  if (rawAction === undefined) {
    throw new ArgError(
      `action is required: ${Object.keys(ACTIONS).join(" | ")}.`,
    );
  }
  const action = resolveEnum(rawAction, "action", ACTIONS) as Action;
  // "list_collections" / "list_watches" carry their own target.
  const impliedWhat =
    /collections?$/i.test(rawAction) && action === "list"
      ? "collections"
      : /watches$/i.test(rawAction) && action === "list"
        ? "watches"
        : undefined;

  switch (action) {
    case "save":
      return save(paperIds(a, true));
    case "unsave":
      return unsave(paperIds(a, true));
    case "like":
      return like(paperIds(a, true));
    case "note":
      return note(a);
    case "collect":
      return collect(a);
    case "uncollect":
      return uncollect(a);
    case "list":
      return list(a, impliedWhat);
    case "watch":
      return watch(a);
    case "unwatch":
      return unwatch(a);
    case "preview":
      return preview(a);
    case "check":
      return check(a);
  }
}

// ---- library --------------------------------------------------------------------------------

async function save(ids: string[]) {
  const results = await eachId(ids, async (id) => {
    const state = await savedState(id);
    if (state === "unknown") {
      // Toggling blind could un-save it and drop its collections, so refuse.
      throw new Error(
        `could not confirm whether ${id} is already in your library, so it was NOT toggled (that could drop its collections). Try notebook({action:"collect", id:"${id}", collection:<name>}), which saves idempotently.`,
      );
    }
    if (state === "saved") return { id, status: "already_saved" };
    const first = await client.post<ToggleResult>("/interactions/save", {
      paper_id: id,
    });
    if (first.action === "removed") {
      // Lost a race: it was saved between our read and the toggle, so the toggle un-saved it
      // (clearing its collections). Put the save back and say what may have been lost.
      await client.post<ToggleResult>("/interactions/save", { paper_id: id });
      return {
        id,
        status: "already_saved",
        warning:
          'a concurrent change briefly un-saved it, so its collections may have been cleared; check notebook({action:"list", what:"collections"}) and re-file it',
      };
    }
    return { id, status: "saved" };
  });
  return statusResult({ ok: true, action: "save", results });
}

async function unsave(ids: string[]) {
  const results = await eachId(ids, async (id) => {
    const first = await client.post<ToggleResult>("/interactions/save", {
      paper_id: id,
    });
    if (first.action === "added") {
      // It was not saved, and the toggle just saved it: undo, leaving it unsaved.
      await client.post<ToggleResult>("/interactions/save", { paper_id: id });
      return { id, status: "was_not_saved" };
    }
    return { id, status: "removed" };
  });
  return statusResult({
    ok: true,
    action: "unsave",
    results,
    note: "unsaving also removes a paper from every collection it was in; to keep it saved, use uncollect.",
  });
}

async function like(ids: string[]) {
  const results = await eachId(ids, async (id) => {
    await client.post("/interactions/boost", { paper_id: id });
    return { id, status: "liked" };
  });
  return statusResult({ ok: true, action: "like", results });
}

async function note(a: Args) {
  const ids = paperIds(a, true);
  if (ids.length !== 1) throw new ArgError("note takes exactly one id.");
  const id = ids[0];
  const text = asString(a.text, "text");
  const path = `/notes/${encodeURIComponent(id)}`;
  if (text === undefined) {
    const existing = await client.get<{
      note_text?: string;
      updated_at?: string;
    }>(path);
    // A note is the user's own words but can quote paper text: fenced, as in the legacy tool.
    return fencedResult({
      id,
      note_text: existing.note_text,
      updated_at: existing.updated_at,
    });
  }
  if (text.length > 5000)
    throw new ArgError(`text is ${text.length} chars; the maximum is 5000.`);
  const saved = await client.put<{ created_at?: string; updated_at?: string }>(
    path,
    { note_text: text },
  );
  return statusResult({
    ok: true,
    action: "note",
    id,
    status: saved.updated_at !== saved.created_at ? "updated" : "created",
    note: 'it comes back as note_text on this paper in notebook({action:"list"}); a wrong note is corrected by writing it again.',
  });
}

// ---- collections ----------------------------------------------------------------------------

async function resolveCollection(
  a: Args,
  create: boolean,
): Promise<Collection | null> {
  const c = asString(a.collection, "collection");
  if (c === undefined)
    throw new ArgError("collection is required (a name, or a UUID).");
  if (UUID.test(c)) return { id: c, name: "" };
  const existing = await findCollectionByName(c);
  if (existing) return existing;
  if (!create) return null;
  try {
    return await client.post<Collection>("/collections", { name: c });
  } catch (error) {
    // The backend 409s on a duplicate name: if we lost a race, the collection exists now.
    const again = await findCollectionByName(c);
    if (again) return again;
    throw error;
  }
}

async function collect(a: Args) {
  const ids = paperIds(a, false);
  if (ids.length === 0) {
    const c = asString(a.collection, "collection");
    if (c === undefined)
      throw new ArgError("collection is required (a name, or a UUID).");
    if (UUID.test(c))
      throw new ArgError("pass id(s) to file under that collection UUID.");
    const existing = await findCollectionByName(c);
    if (existing)
      return statusResult({
        ok: true,
        action: "collect",
        status: "exists",
        collection: slim(existing),
      });
    const created = await client.post<Collection>("/collections", { name: c });
    return statusResult({
      ok: true,
      action: "collect",
      status: "created",
      collection: slim(created),
    });
  }
  const coll = await resolveCollection(a, true);
  if (coll === null) throw new Error("could not resolve the collection.");
  const results = await eachId(ids, async (id) => {
    await client.post(`/collections/${coll.id}/papers`, { paper_id: id });
    return { id, status: "filed" };
  });
  return statusResult({
    ok: true,
    action: "collect",
    collection: coll.name || coll.id,
    results,
    note: "filing also saves the paper to your library.",
  });
}

async function uncollect(a: Args) {
  const ids = paperIds(a, true);
  const coll = await resolveCollection(a, false);
  if (coll === null) {
    return statusResult({
      ok: true,
      action: "uncollect",
      status: "no_such_collection",
      note: `no collection named ${JSON.stringify(a.collection)}; nothing to do.`,
    });
  }
  const results = await eachId(ids, async (id) => {
    await client.del(
      `/collections/${coll.id}/papers/${encodeURIComponent(id)}`,
    );
    return { id, status: "removed_from_collection" };
  });
  return statusResult({
    ok: true,
    action: "uncollect",
    results,
    note: "the papers stay saved in your library.",
  });
}

function slim(c: Collection): Record<string, unknown> {
  return {
    id: c.id,
    name: c.name,
    ...(c.paper_count !== undefined ? { paper_count: c.paper_count } : {}),
  };
}

// ---- list -----------------------------------------------------------------------------------

async function list(a: Args, implied: string | undefined) {
  const what = resolveEnum(a.what ?? implied, "what", WHAT) ?? "library";
  if (what === "collections") {
    const data = await client.get<{ collections?: Collection[] }>(
      "/collections",
    );
    const rows = withNesting(data.collections ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      ...(c.paper_count !== undefined ? { paper_count: c.paper_count } : {}),
      ...(c.folder ? { folder: c.folder } : {}),
    }));
    return statusResult({
      shown: rows.length,
      collections: rows,
      note: 'a "/" in a name is a folder: "A/B" is B inside A.',
    });
  }
  if (what === "watches") {
    const data = asRecord(await client.get<unknown>("/watches"));
    const watches = Array.isArray(data.watches) ? data.watches : [];
    return statusResult({
      shown: watches.length,
      watches: watches.map(stripNulls),
    });
  }
  const limit = intIn(a.limit, "limit", 1, 100, 50) ?? 50;
  const page = intIn(a.page, "page", 1, 10_000, 1) ?? 1;
  const res = asRecord(
    await client.get<unknown>("/library", {
      limit: String(limit),
      page: String(page),
    }),
  );
  const papers = (Array.isArray(res.papers) ? res.papers : []).map((p) =>
    shapePaper(p, "card"),
  );
  return fencedResult({
    shown: papers.length,
    ...(page > 1 ? { page } : {}),
    ...(res.has_more === true
      ? { more: `pass page=${page + 1} for the next ${limit}` }
      : {}),
    note: "note_text is your own earlier verdict on a paper: read it instead of re-deriving one.",
    papers,
  });
}

function stripNulls(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(asRecord(v))) {
    if (x !== null && x !== undefined && x !== "") out[k] = x;
  }
  return out;
}

// ---- watches --------------------------------------------------------------------------------

async function resolveWatch(name: string): Promise<Watch | null> {
  if (UUID.test(name)) return { id: name, name: "" };
  return findWatchByName(name);
}

function watchName(a: Args): string {
  const name = asString(a.name, "name");
  if (name === undefined)
    throw new ArgError("name is required: the watch's name (or UUID).");
  return name;
}

async function watch(a: Args) {
  const name = watchName(a);
  const criteria = a.criteria === undefined ? undefined : asRecord(a.criteria);
  const novelty =
    a.novelty_min === undefined ? undefined : Number(a.novelty_min);
  if (novelty !== undefined && !(novelty >= 0 && novelty <= 1))
    throw new ArgError("novelty_min must be between 0 and 1.");
  const recency = intIn(a.recency_days, "recency_days", 1, 60);
  const newName = asString(a.new_name, "new_name");
  const seedKeys = {
    q: asString(a.q, "q"),
    anchor_paper_id:
      a.from_paper === undefined
        ? undefined
        : bareId(a.from_paper, "from_paper"),
    collection_name: UUID.test(asString(a.collection, "collection") ?? "")
      ? undefined
      : asString(a.collection, "collection"),
    collection_id: UUID.test(asString(a.collection, "collection") ?? "")
      ? asString(a.collection, "collection")
      : undefined,
  };
  const existing = await resolveWatch(name);

  if (existing) {
    const wantsSeed = Object.values(seedKeys).some((v) => v !== undefined);
    if (wantsSeed) {
      throw new ArgError(
        "this watch already exists and can only be retargeted with criteria. For a different q / from_paper / collection seed, unwatch it first and watch again.",
      );
    }
    const body: Record<string, unknown> = {};
    if (newName !== undefined) body.name = newName;
    if (novelty !== undefined) body.novelty_min = novelty;
    if (criteria !== undefined)
      body.seed = {
        kind: "filter",
        criteria,
        match: "all",
        recency_days: recency,
      };
    if (Object.keys(body).length === 0) {
      return statusResult({
        ok: true,
        action: "watch",
        status: "exists",
        watch: stripNulls(existing),
      });
    }
    const updated = await client.patch<Watch>(
      `/watches/${encodeURIComponent(existing.id)}`,
      body,
    );
    return statusResult({
      ok: true,
      action: "watch",
      status: "updated",
      watch: stripNulls(updated),
      ...(criteria !== undefined
        ? {
            note: "retargeting cleared this watch's pending hits; the next daily evaluation refills them.",
          }
        : {}),
    });
  }

  if (UUID.test(name))
    throw new ArgError(`no watch with id ${name}. To create one, pass a name.`);
  const body: Record<string, unknown> = { name, novelty_min: novelty ?? 0.5 };
  if (criteria !== undefined) {
    body.seed = {
      kind: "filter",
      criteria,
      match: "all",
      recency_days: recency,
    };
  } else {
    const seed = buildSeed(seedKeys);
    if (seed === null) {
      throw new ArgError(
        "give the new watch exactly one of q, from_paper, collection, or a criteria filter.",
      );
    }
    body.seed = seed;
  }
  const created = await client.post<Watch>("/watches", body);
  return statusResult({
    ok: true,
    action: "watch",
    status: "created",
    watch: stripNulls(created),
  });
}

async function unwatch(a: Args) {
  const name = watchName(a);
  const existing = await resolveWatch(name);
  if (!existing) {
    return statusResult({
      ok: true,
      action: "unwatch",
      status: "no_such_watch",
      note: `no watch named ${JSON.stringify(name)}; nothing to do.`,
    });
  }
  await client.del(`/watches/${encodeURIComponent(existing.id)}`);
  return statusResult({
    ok: true,
    action: "unwatch",
    status: "deleted",
    watch: existing.name || existing.id,
  });
}

async function preview(a: Args) {
  if (a.criteria === undefined)
    throw new ArgError("preview needs criteria (the filter to dry-run).");
  const recency = intIn(a.recency_days, "recency_days", 1, 60);
  const res = asRecord(
    await client.post<unknown>("/watches/preview", {
      criteria: asRecord(a.criteria),
      match: "all",
      recency_days: recency,
    }),
  );
  const sample = (Array.isArray(res.sample) ? res.sample : []).map((p) =>
    shapePaper(p, "card"),
  );
  return fencedResult({
    ...res,
    sample,
    note: "match_count saturates at 200 for similarity filters; tune by the sample.",
  });
}

async function check(a: Args) {
  const limit = intIn(a.limit, "limit", 1, 100, 20) ?? 20;
  const params: Record<string, string> = { limit: String(limit) };
  const name = asString(a.name, "name");
  if (name !== undefined) {
    const w = await resolveWatch(name);
    if (!w)
      return statusResult({
        ok: true,
        action: "check",
        status: "no_such_watch",
        note: `no watch named ${JSON.stringify(name)}.`,
      });
    params.watch_id = w.id;
  }
  const res = asRecord(await client.get<unknown>("/watches/hits", params));
  const hits = (Array.isArray(res.hits) ? res.hits : []).map((p) =>
    shapePaper(p, "card"),
  );
  return fencedResult({
    shown: hits.length,
    ...(hits.length >= limit
      ? {
          more: `shown ${hits.length}, the limit; raise limit (max 100) for more`,
        }
      : {}),
    ...(res.since ? { since: res.since } : {}),
    note: "reading hits does not mark them read; the daily digest does.",
    hits,
  });
}

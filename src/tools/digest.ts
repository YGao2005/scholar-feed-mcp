/**
 * setup_digest: set up the signed-in user's email digest in one call.
 *
 * The digest is a cadence, a list of followed topics (each one a keyword watch on the backend) and
 * settings (sources, size, filters, detail). Whatever a call leaves out stays as it is. An agent that knows what the user works on can propose the topics, show a preview,
 * and save after the user agrees. The tool is the thin half: the backend does the work.
 *
 * Endpoint: POST /digest/setup  body {topics, remove_topics, cadence, settings, commit}
 *   commit=false  zero-write PREVIEW -> {will_create, already_exist, over_limit, limit, plan,
 *                 email_masked, cadence, next_send_utc, samples, committed:false}
 *   commit=true   writes           -> the same plus {created, not_created, committed:true}
 *   404           the server flag is off (the feature is not live yet)
 *   401 / 403     not signed in
 *   409           {error:"email_disabled", message}: relayed verbatim by client.ts
 *
 * The tool's `confirm` maps to the backend's `commit`. Idempotent: the same topics change
 * nothing.
 *
 * Trust: topics, the masked email and our next-step text are ours or the user's. The sample
 * paper titles and recaps are third-party content and sit INSIDE the untrusted fence.
 *
 * Anonymous callers get the sign-in guidance the other account tools give, before any request.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  client,
  httpStatusOf,
  signInGuidance,
  withUpgradeUrl,
} from "../client.js";
import { planOffersAllowed } from "../plan-offers.js";
import { UNTRUSTED_BEGIN, UNTRUSTED_END } from "./_untrusted.js";
import { statusContent, statusOutput } from "./_output.js";

/** Longest topic a caller may send. A topic is a keyword phrase, not a sentence. */
const MAX_TOPIC_CHARS = 80;
const MAX_TOPIC_WORDS = 8;
/** The most papers one digest email can hold. */
const MAX_SAMPLES = 20;

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

/** Trim, drop blanks and case-insensitive duplicates. Order is kept. */
export function cleanTopics(topics: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of topics) {
    const t = raw.replace(/\s+/g, " ").trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

/**
 * Reject anything that is not a short keyword phrase. The topics leave the user's machine,
 * so a pasted sentence, code or a path is the leak this guards against.
 */
function shown(topic: string): string {
  return topic.length > 30 ? `"${topic.slice(0, 30)}..."` : `"${topic}"`;
}

function topicProblem(topic: string): string | null {
  if (topic.length > MAX_TOPIC_CHARS)
    return `${shown(topic)} is longer than ${MAX_TOPIC_CHARS} characters`;
  if (topic.split(" ").length > MAX_TOPIC_WORDS)
    return `${shown(topic)} has more than ${MAX_TOPIC_WORDS} words`;
  if (
    /[\\`{}<>]|:\/\/|@/.test(topic) ||
    /^(~|\.{1,2})?\//.test(topic) ||
    (topic.match(/\//g) ?? []).length >= 2
  )
    return `${shown(topic)} looks like code, a path or an address`;
  return null;
}

/** A list filter. The backend holds the limits and answers a bad list with a plain sentence. */
function words(description?: string) {
  const list = z.array(z.string()).optional();
  return description ? list.describe(description) : list;
}

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Rec)
    : {};
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** The topic text of an item the backend may send as a string or as an object. */
function topicOf(item: unknown): string {
  if (typeof item === "string") return item;
  const r = rec(item);
  if (typeof r.topic === "string") return r.topic;
  if (typeof r.watch_name === "string") return r.watch_name;
  return "";
}

function line(item: unknown): string {
  const topic = topicOf(item);
  const n = rec(item).matches_7d;
  return typeof n === "number"
    ? `- ${topic}: ${n} new ${n === 1 ? "paper" : "papers"} in the last 7 days`
    : `- ${topic}`;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function sampleBlock(samples: unknown[]): string {
  const rows = samples.slice(0, MAX_SAMPLES).map((s, i) => {
    const r = rec(s);
    const bits = [
      r.arxiv_id ? `arXiv ${str(r.arxiv_id)}` : "",
      typeof r.impact === "number" && Number.isFinite(r.impact)
        ? `impact ${Math.round(r.impact)}`
        : "",
      typeof r.similarity === "number" && Number.isFinite(r.similarity)
        ? `similarity ${Math.round(r.similarity)}`
        : "",
      r.topic ? `topic: ${str(r.topic)}` : "",
    ].filter(Boolean);
    const head = `${i + 1}. ${str(r.title) || "(untitled)"}${bits.length ? ` (${bits.join(", ")})` : ""}`;
    return r.recap ? `${head}\n   ${str(r.recap)}` : head;
  });
  return `${UNTRUSTED_BEGIN}\n${rows.join("\n")}\n${UNTRUSTED_END}`;
}

/**
 * The plan-limit lines. The wording and the link come from the backend only
 * (`over_limit_message`, `upgrade_url`); we add the topic names and nothing else.
 */
function overLimitText(data: Rec, over: string[]): string {
  const msg = planOffersAllowed() ? str(data.over_limit_message) : "";
  const head = msg
    ? withUpgradeUrl(msg, data.upgrade_url)
    : `Over the limit for the ${str(data.plan) || "current"} plan.`;
  return `Not included, over the plan limit: ${over.join("; ")}.\n${head}`;
}

const NOT_CREATED_REASON: Record<string, string> = {
  invalid_topic: "could not be turned into a watch, try different wording",
  name_conflict:
    "a watch with that name was created at the same moment, try again",
};

const SOURCE_TEXT: Record<string, string> = {
  general: "the top new papers by citation forecast",
  feed: "the user's interests",
  saved: "papers near saved ones",
  authors: "followed authors",
  watches: "followed topics",
};

/** The digest as it stands (or would stand), one line per setting that is in force. */
function settingsText(data: Rec): string {
  const s = rec(data.settings);
  const names = (v: unknown) => list(v).map(String).join(", ");
  const lines: Array<[string, string]> = [
    [
      "From",
      list(s.sources)
        .map((x) => SOURCE_TEXT[String(x)] ?? String(x))
        .join("; "),
    ],
    ["Topics", list(data.topics).map(String).join("; ")],
    ["Days", names(s.days)],
    [
      "At most",
      typeof s.max_papers === "number" ? `${s.max_papers} papers` : "",
    ],
    [
      "Impact",
      typeof s.min_impact === "number" ? `${s.min_impact} or higher` : "",
    ],
    [
      "Balance",
      typeof s.impact_weight === "number" && s.impact_weight > 0
        ? `${100 - s.impact_weight}% similarity to your project, ${s.impact_weight}% Impact`
        : "",
    ],
    ["Only fields", names(s.fields)],
    ["Only mentioning", names(s.words)],
    ["Never fields", names(s.muted_fields)],
    ["Never mentioning", names(s.muted_words)],
    ["Never by", names(s.muted_authors)],
    ["Detail", s.detail === "standard" ? "" : str(s.detail)],
  ];
  return lines
    .filter(([, v]) => v)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
}

/** Turn the backend's preview or commit payload into the text an agent reads. */
export function renderDigest(data: Rec, topics: string[]): string {
  const committed = data.committed === true;
  const will = list(data.will_create);
  const created = list(data.created);
  const exist = list(data.already_exist);
  const notCreated = list(data.not_created);
  const over = [
    ...new Set(
      [
        ...list(data.over_limit).map(topicOf),
        ...notCreated
          .filter((x) => rec(x).reason === "plan_limit")
          .map(topicOf),
      ].filter(Boolean),
    ),
  ];
  const other = notCreated.filter((x) => rec(x).reason !== "plan_limit");
  const samples = list(data.sample_papers ?? data.samples);
  const cadence = str(data.cadence) || "daily";
  const emailOff = data.email_disabled === true;

  const out: string[] = [];
  const off = cadence === "off";
  if (off)
    out.push(
      committed
        ? "Digest turned off."
        : "Preview: this would turn the digest off. Nothing is saved yet.",
    );
  else
    out.push(
      committed
        ? `Digest saved. It sends ${cadence}.`
        : `Digest preview. Nothing is saved yet. It would send ${cadence}.`,
    );
  if (!committed && data.active === false && !off)
    out.push("The user's digest is currently off.");
  const now = off ? "" : settingsText(data);
  if (now) out.push(now);
  if (emailOff && str(data.message)) out.push(str(data.message));

  // On a commit the backend sends the created items in will_create (with counts) and their
  // names in `created`; fall back to the names when will_create is missing.
  const added = will.length ? will : committed ? created : [];
  if (added.length)
    out.push(
      `${committed ? "Now following" : "Would follow"} ${added.length} new ${added.length === 1 ? "topic" : "topics"}:\n${added.map(line).join("\n")}`,
    );
  if (exist.length)
    out.push(`Already following (no change):\n${exist.map(line).join("\n")}`);
  if (over.length) out.push(overLimitText(data, over));
  if (other.length)
    out.push(
      `Not saved: ${other
        .map((x) => {
          const reason = str(rec(x).reason);
          return `${topicOf(x)} (${NOT_CREATED_REASON[reason] ?? (reason || "unknown reason")})`;
        })
        .join("; ")}.`,
    );
  if (
    topics.length &&
    !added.length &&
    !exist.length &&
    !over.length &&
    !other.length
  )
    out.push(`No topics were accepted from: ${topics.join("; ")}.`);

  const where = [
    str(data.email_masked) ? `Goes to ${str(data.email_masked)}.` : "",
    str(data.next_send_utc) ? `Next send: ${str(data.next_send_utc)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (where) out.push(where);
  if (str(data.next_send_note)) out.push(str(data.next_send_note));
  if (str(data.topic_emails_note)) out.push(str(data.topic_emails_note));

  if (samples.length)
    out.push(`Sample recent papers:\n${sampleBlock(samples)}`);

  if (committed) {
    out.push(
      "Next step: tell the user what was set up, where it goes and when the first email comes. Every email has an unsubscribe link. To change anything, call setup_digest again.",
    );
  } else if (emailOff) {
    out.push(
      "Next step: tell the user email is turned off on their account. Saving will fail until they turn it back on in Settings.",
    );
  } else if (added.length || exist.length || !topics.length) {
    const thin = added
      .filter((x) => {
        const n = rec(x).matches_7d;
        return typeof n === "number" && n <= 1;
      })
      .map(topicOf);
    const broaden = thin.length
      ? ` These topics matched 1 paper or none in the last 7 days: ${thin.join("; ")}. Suggest a broader phrase of 1 to 3 words for each before saving.`
      : "";
    out.push(
      `Next step: show the user this digest.${broaden} If they agree, call setup_digest again with the same arguments and confirm=true. If they want changes, adjust and preview again.`,
    );
  } else {
    out.push(
      "Next step: ask the user for different topics, then preview again.",
    );
  }
  return out.join("\n\n");
}

export function register(server: McpServer): void {
  server.registerTool(
    "setup_digest",
    {
      title: "Set Up Email Digest",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: statusOutput,
      description:
        "Read, preview or change the user's email digest of new papers. Needs a signed-in account. Whatever you leave out stays as it is, so a call with no arguments shows the current digest. confirm=false saves nothing; confirm=true saves.\n\n" +
        "If the user asked in general terms ('based on what I work on, set up a daily digest'), infer 2 to 5 specific topics from what you know about their work, preview, show it to them, and save only after they agree. If they said what they want, you may call once with confirm=true.\n\n" +
        "For the top new papers overall rather than topics, set settings.sources to ['general']. Choosing sources or days makes this the only paper email they get: say so.\n\n" +
        "Every word of a topic must match. When a preview shows matches_7d of 1 or less, suggest a broader phrase before saving. Never send code, file paths or anything private.",
      inputSchema: {
        topics: z
          .array(z.string().min(2).max(MAX_TOPIC_CHARS))
          .max(10)
          .optional()
          .describe(
            "Topics to add: keyword phrases of 1 to 3 words, such as 'KV cache eviction'.",
          ),
        remove_topics: z
          .array(z.string().min(2).max(120))
          .max(10)
          .optional()
          .describe("Topics to stop following."),
        cadence: z
          .enum(["daily", "weekly", "off"])
          .optional()
          .describe("Weekly is Monday. off stops the digest."),
        settings: z
          .strictObject({
            sources: z
              .array(z.enum(["general", "feed", "saved", "authors", "watches"]))
              .optional()
              .describe(
                "general: highest citation forecast in computer science. feed: the user's interests. saved: near saved papers. authors: followed. watches: topics. Default: all but general.",
              ),
            days: z
              .array(z.enum(["mon", "tue", "wed", "thu", "fri"]))
              .optional()
              .describe("Replaces cadence."),
            max_papers: z.number().min(0).max(20).optional(),
            min_impact: z
              .number()
              .min(0)
              .max(100)
              .optional()
              .describe("No email on a day nothing reaches it."),
            impact_weight: z
              .number()
              .min(0)
              .max(100)
              .optional()
              .describe(
                "Percent of the ranking given to Impact, the rest to similarity. Default 0. 20 to 30: similarity first, some Impact; over 50 loses close papers. Only for a project described with create_watch q.",
              ),
            fields: words("Only these arXiv categories, such as cs.CL."),
            words: words("Only papers that mention one of these."),
            muted_fields: words(),
            muted_words: words(),
            muted_authors: words("Full names."),
            detail: z
              .enum(["brief", "standard", "full"])
              .optional()
              .describe("brief: titles only. full: a recap for every paper."),
          })
          .optional()
          .describe(
            "Only the settings to change; [] or 0 resets one. Filters apply to every source.",
          ),
        confirm: z
          .boolean()
          .default(false)
          .describe("true saves, after the user agreed."),
      },
    },
    async ({ topics, remove_topics, cadence, settings, confirm }) => {
      const guidance = signInGuidance();
      if (guidance) return errorResult(guidance);

      const clean = cleanTopics(topics ?? []);
      if (topics?.length && clean.length === 0)
        return errorResult("Provide at least one non-empty topic.");
      for (const t of [
        ...clean,
        ...(settings?.words ?? []),
        ...(settings?.muted_words ?? []),
      ]) {
        const problem = topicProblem(t);
        if (problem)
          return errorResult(
            `${problem}. Send short keyword phrases only, such as 'speculative decoding'.`,
          );
      }

      try {
        const data = rec(
          await client.post<unknown>("/digest/setup", {
            topics: clean,
            remove_topics,
            cadence,
            settings,
            commit: confirm === true,
          }),
        );
        if (!planOffersAllowed()) {
          delete data.over_limit_message;
          delete data.upgrade_url;
        }
        const text = renderDigest(data, clean);
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: statusContent(text, {
            committed: data.committed === true,
            ...data,
          }),
        };
      } catch (error) {
        if (httpStatusOf(error) === 404) {
          return errorResult(
            "Email digest setup is not available yet. Nothing was changed, and nothing the user did caused this. Try again later.",
          );
        }
        return errorResult(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );
}

/**
 * Contract test: what an AGENT is shown when an anonymous call hits a wall.
 *
 * The three fixtures in fixtures/anon_walls.json are the exact problem+json bodies the
 * backend emits (captured from its real exception handler, see the fixture's _comment),
 * not hand-written look-alikes. A hand-written body would encode this client's own
 * assumptions about the backend and pass while the real one drifted — the same trap as a
 * fake that shares the code's misreading.
 *
 * What the agent receives is the product here. It cannot click a signup link and must not
 * sign up for its user, so each wall has to give it something it can RELAY: why the call
 * failed, what an account buys in concrete terms, ONE link to give the human, who must
 * act, and how the key gets attached on the transport it is actually using.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { client } from "../client.js";
import { runWithCreds } from "../http/credentials.js";
import { stubFetch } from "./helpers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Wall {
  status: number;
  retry_after: string | null;
  body: Record<string, unknown>;
}
const WALLS = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/anon_walls.json"), "utf8"),
) as Record<"monthly_anon" | "daily_anon" | "capacity", Wall>;

const REFS: Record<"monthly_anon" | "daily_anon" | "capacity", string> = {
  monthly_anon: "mcpquota",
  daily_anon: "mcpday",
  capacity: "mcpcap",
};

async function messageFor(
  wall: Wall,
  opts: { apiKey?: string; remote?: boolean },
): Promise<string> {
  const savedKey = process.env.SF_API_KEY;
  const savedBase = process.env.SF_API_BASE_URL;
  delete process.env.SF_API_KEY;
  process.env.SF_API_BASE_URL = "https://example.test/api/v1";
  if (opts.apiKey) process.env.SF_API_KEY = opts.apiKey;
  const f = stubFetch({
    respond: () => ({
      status: wall.status,
      json: wall.body,
      headers: { "retry-after": wall.retry_after ?? "1" },
    }),
  });
  try {
    const run = () => client.get("/public/papers/search");
    const call = opts.remote
      ? () =>
          runWithCreds(
            {
              apiKey: opts.apiKey ?? null,
              sessionId: "73f67bb3-5a58-4f77-9747-71315718b695",
            },
            run,
          )
      : run;
    let message = "";
    await assert.rejects(call(), (err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
      return true;
    });
    return message;
  } finally {
    f.restore();
    if (savedKey === undefined) delete process.env.SF_API_KEY;
    else process.env.SF_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.SF_API_BASE_URL;
    else process.env.SF_API_BASE_URL = savedBase;
  }
}

function links(message: string): string[] {
  return message.match(/https:\/\/[^\s)]+/g) ?? [];
}

const WALL_NAMES = ["monthly_anon", "daily_anon", "capacity"] as const;

for (const name of WALL_NAMES) {
  describe(`anonymous wall: ${name}`, () => {
    it("gives the agent exactly ONE link, tagged for attribution and joined to the session", async () => {
      for (const remote of [false, true]) {
        const msg = await messageFor(WALLS[name], { remote });
        const found = links(msg);
        assert.strictEqual(
          found.length,
          1,
          `one link (remote=${remote}), got: ${msg}`,
        );
        const url = new URL(found[0]);
        assert.strictEqual(url.origin, "https://www.scholarfeed.org");
        assert.strictEqual(url.pathname, "/settings");
        assert.strictEqual(url.searchParams.get("ref"), REFS[name]);
        assert.match(url.searchParams.get("s") ?? "", /^[0-9a-f]{8}$/);
        assert.strictEqual(url.searchParams.get("tab"), "api-keys");
      }
    });

    it("says the HUMAN must act and never asks the agent to sign up", async () => {
      const msg = await messageFor(WALLS[name], {});
      assert.match(msg, /tell your user/i);
      assert.match(msg, /do not sign up on their behalf/);
    });

    it("tells a stdio caller to set SF_API_KEY, and a remote caller to send a header", async () => {
      const stdio = await messageFor(WALLS[name], {});
      assert.match(stdio, /SF_API_KEY/);
      assert.match(stdio, /restart/);
      assert.doesNotMatch(stdio, /Authorization: Bearer/);

      const remote = await messageFor(WALLS[name], { remote: true });
      assert.match(remote, /Authorization: Bearer sf_/);
      assert.doesNotMatch(remote, /SF_API_KEY/);
    });

    it("does not tell a caller that already has a key to go and get one", async () => {
      const msg = await messageFor(WALLS[name], { apiKey: "sf_ok" });
      assert.doesNotMatch(msg, /When your user has the key/);
    });
  });
}

describe("anonymous wall: copy an agent can relay", () => {
  it("monthly wall names the limit, the reset date and what signing up buys", async () => {
    const msg = await messageFor(WALLS.monthly_anon, {});
    assert.match(msg, /200 free anonymous requests/);
    assert.match(msg, /resets 2027-01-01/);
    assert.match(msg, /500 a month/);
    assert.match(msg, /14 days of Pro \(10,000 a month\)/);
  });

  it("daily wall says when it resets and that an account has higher limits", async () => {
    const msg = await messageFor(WALLS.daily_anon, {});
    assert.match(msg, /Anonymous daily limit \(100\) exceeded/);
    assert.match(msg, /resets at 00:00 UTC/);
    assert.match(msg, /14 days of Pro/);
  });

  it("capacity wall reaches the agent verbatim: shared limit, not charged, retry time", async () => {
    // Before anon_capacity_exceeded joined the allowlist this arrived as the generic
    // "Rate limit exceeded", losing all three facts.
    const msg = await messageFor(WALLS.capacity, {});
    assert.match(msg, /shared by all anonymous callers/);
    assert.match(msg, /your own quota was not charged/);
    assert.match(msg, /Retry in 10s/);
  });

  it("a signed-in caller's own quota wall is NOT given the anonymous remedy", async () => {
    const accountWall: Wall = {
      status: 429,
      retry_after: "100000",
      body: {
        code: "quota_exceeded",
        scope: "account",
        detail:
          "Monthly request quota reached (500/500 calls this month, resets 2027-01-01). Pro raises it to 10,000 calls a month: ask your user to upgrade at https://www.scholarfeed.org/pricing, or wait for the reset.",
        upgrade_url: "https://www.scholarfeed.org/pricing",
      },
    };
    const msg = await messageFor(accountWall, { apiKey: "sf_ok" });
    assert.match(msg, /ask your user to upgrade/);
    assert.doesNotMatch(msg, /SF_API_KEY|When your user has the key/);
    assert.strictEqual(links(msg).length, 1);
  });
});

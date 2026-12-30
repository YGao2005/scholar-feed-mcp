/**
 * HTTP client tests — exercise the real client with a mocked global fetch.
 * Config is read at call time, so each test sets env and restores it after.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { client, signInGuidance } from "../client.js";
import { runWithCreds } from "../http/credentials.js";
import { stubFetch, headerOf, type CapturedRequest } from "./helpers.js";

const ENV_KEYS = ["SF_API_KEY", "SF_API_BASE_URL", "SF_API_TIMEOUT_MS"];

function snapshotEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    const v = snap[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const TEST_BASE = "https://example.test/api/v1";

/** Run fn with a stubbed fetch + clean env, always restoring after. */
async function withStub(
  opts: Parameters<typeof stubFetch>[0],
  env: Record<string, string | undefined>,
  fn: (calls: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const snap = snapshotEnv();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.SF_API_BASE_URL = TEST_BASE;
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v;
  }
  const f = stubFetch(opts);
  try {
    await fn(f.calls);
  } finally {
    f.restore();
    restoreEnv(snap);
  }
}

describe("client auth headers", () => {
  it("attaches a Bearer header when SF_API_KEY is set", async () => {
    await withStub({}, { SF_API_KEY: "sf_test_key" }, async (calls) => {
      await client.get("/public/health");
      assert.strictEqual(
        headerOf(calls[0], "Authorization"),
        "Bearer sf_test_key",
      );
    });
  });

  it("omits the Authorization header when no key is set", async () => {
    await withStub({}, {}, async (calls) => {
      await client.get("/public/health");
      assert.strictEqual(headerOf(calls[0], "Authorization"), undefined);
    });
  });

  it("treats an empty or whitespace-only SF_API_KEY as no key at all", async () => {
    // MCP configs commonly expand an unset variable to "" — that must behave
    // exactly like an absent key (anonymous), not like a present-but-bad one.
    for (const blank of ["", "   "]) {
      await withStub({}, { SF_API_KEY: blank }, async (calls) => {
        await client.get("/public/health");
        assert.strictEqual(headerOf(calls[0], "Authorization"), undefined);
        assert.match(signInGuidance() ?? "", /needs a Scholar Feed account/);
      });
    }
  });

  it("trims surrounding whitespace from a copy-pasted SF_API_KEY", async () => {
    await withStub({}, { SF_API_KEY: "  sf_test_key  " }, async (calls) => {
      await client.get("/public/health");
      assert.strictEqual(
        headerOf(calls[0], "Authorization"),
        "Bearer sf_test_key",
      );
    });
  });
});

describe("client retry of a read on a busy server", () => {
  const original = globalThis.fetch;
  function respondWith(...statuses: number[]): { calls: number } {
    const seen = { calls: 0 };
    globalThis.fetch = (async () => {
      const status = statuses[Math.min(seen.calls, statuses.length - 1)];
      seen.calls++;
      return new Response(JSON.stringify({ ok: status === 200 }), { status });
    }) as typeof fetch;
    return seen;
  }

  it("answers from the second try when the first was a 503", async () => {
    const seen = respondWith(503, 200);
    try {
      assert.deepStrictEqual(await client.get("/public/papers/search"), {
        ok: true,
      });
      assert.strictEqual(seen.calls, 2);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("gives up after the second 503, and never repeats a write or a 4xx", async () => {
    try {
      let seen = respondWith(503);
      await assert.rejects(client.get("/public/papers/search"));
      assert.strictEqual(seen.calls, 2);

      seen = respondWith(503);
      await assert.rejects(client.post("/interactions/save", {}));
      assert.strictEqual(seen.calls, 1);

      seen = respondWith(404);
      await assert.rejects(client.get("/public/papers/x"));
      assert.strictEqual(seen.calls, 1);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("client session header", () => {
  it("stamps a stable X-SF-Session UUID on every request, across verbs", async () => {
    await withStub({}, {}, async (calls) => {
      await client.get("/public/health");
      await client.post("/likes", { paper_id: "p1" });
      const s1 = headerOf(calls[0], "X-SF-Session");
      const s2 = headerOf(calls[1], "X-SF-Session");
      assert.match(
        s1 ?? "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      // One id for the whole process, identical across calls and verbs, so the
      // backend can collapse an agent's fan-out into a single session.
      assert.strictEqual(s1, s2);
    });
  });

  it("sends the session id even on anonymous (unkeyed) requests", async () => {
    await withStub({}, {}, async (calls) => {
      await client.get("/public/health");
      assert.notStrictEqual(headerOf(calls[0], "X-SF-Session"), undefined);
      assert.strictEqual(headerOf(calls[0], "Authorization"), undefined);
    });
  });
});

describe("client URL building", () => {
  it("honors SF_API_BASE_URL and appends flat query params", async () => {
    await withStub({}, {}, async (calls) => {
      await client.get("/public/papers/search", { q: "rag", limit: "5" });
      const url = new URL(calls[0].url);
      assert.strictEqual(
        url.origin + url.pathname,
        `${TEST_BASE}/public/papers/search`,
      );
      assert.strictEqual(url.searchParams.get("q"), "rag");
      assert.strictEqual(url.searchParams.get("limit"), "5");
    });
  });

  it("getWithParams emits repeated array params", async () => {
    await withStub({}, {}, async (calls) => {
      const search = new URLSearchParams();
      search.append("arxiv_ids[]", "A");
      search.append("arxiv_ids[]", "B");
      search.set("verbose", "true");
      await client.getWithParams("/public/papers", search);
      const url = new URL(calls[0].url);
      assert.deepStrictEqual(url.searchParams.getAll("arxiv_ids[]"), [
        "A",
        "B",
      ]);
      assert.strictEqual(url.searchParams.get("verbose"), "true");
    });
  });
});

describe("client error mapping", () => {
  it("maps 401 to an actionable auth message", async () => {
    await withStub(
      { status: 401, body: "unauthorized" },
      { SF_API_KEY: "sf_revoked" },
      async () => {
        await assert.rejects(client.get("/x"), /Authentication failed/);
      },
    );
  });

  it("does not call a key invalid when none was sent (anonymous 401)", async () => {
    await withStub({ status: 401, body: "unauthorized" }, {}, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /needs a Scholar Feed account/);
        assert.doesNotMatch(msg, /invalid|revoked/);
        return true;
      });
    });
  });

  it("does not call an empty SF_API_KEY invalid when none was sent", async () => {
    // Regression: SF_API_KEY="" sent no Authorization header (authHeaders
    // treats "" as falsy) yet a 401 was reported as "invalid or has been
    // revoked", because isMissingCredentials() only recognised null.
    await withStub(
      { status: 401, body: "unauthorized" },
      { SF_API_KEY: "" },
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /needs a Scholar Feed account/);
          assert.doesNotMatch(msg, /invalid|revoked/);
          return true;
        });
      },
    );
  });

  it("maps 429 to a rate-limit message", async () => {
    await withStub({ status: 429, body: "slow down" }, {}, async () => {
      await assert.rejects(client.get("/x"), /Rate limit exceeded/);
    });
  });

  it("relays the backend's own detail for a coded burst 429, and still surfaces the anon-cap one", async () => {
    // rate_limited / too_many_requests used to be replaced by client-written copy. The
    // backend now writes their detail (burst limit, not the monthly quota, the wait, the
    // Pro multiplier), so it is relayed as written. anon_daily_limit works the same way.
    await withStub(
      {
        status: 429,
        body: JSON.stringify({
          status: 429,
          detail: "Rate limit exceeded: 30 per 1 minute",
          code: "rate_limited",
        }),
      },
      {},
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /Rate limit exceeded: 30 per 1 minute/);
          assert.doesNotMatch(msg, /Add an API key/);
          return true;
        });
      },
    );
    await withStub(
      {
        status: 429,
        body: JSON.stringify({
          status: 429,
          detail:
            "Anonymous daily limit (100) exceeded. Add an API key for higher limits — get one free at https://www.scholarfeed.org/settings",
          code: "anon_daily_limit",
        }),
      },
      {},
      async () => {
        await assert.rejects(client.get("/x"), /Anonymous daily limit \(100\)/);
      },
    );
  });

  it("hides the response body on other errors (no internal leak)", async () => {
    await withStub(
      { status: 500, body: "SECRET_INTERNAL_TRACE" },
      {},
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /HTTP 500/);
          assert.doesNotMatch(msg, /SECRET_INTERNAL_TRACE/);
          return true;
        });
      },
    );
  });

  it("surfaces a deliberate { error, message } envelope (e.g. cap/upgrade walls)", async () => {
    const body = JSON.stringify({
      error: "watch_limit",
      message:
        "Free tier includes 1 watch. Pro lets you track more — scholarfeed.org/pricing",
      limit: 1,
    });
    await withStub({ status: 403, body }, {}, async () => {
      await assert.rejects(client.get("/watches"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // The backend's message wins over the generic 403 "Access denied" copy.
        assert.match(msg, /Pro lets you track more/);
        assert.doesNotMatch(msg, /Access denied/);
        return true;
      });
    });
  });

  it("ignores a half-formed envelope (message without error code → generic copy)", async () => {
    // message-only is NOT a deliberate envelope; must not surface, to avoid
    // leaking incidental error strings the backend didn't intend for users.
    await withStub(
      { status: 403, body: JSON.stringify({ message: "raw internal detail" }) },
      {},
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /SF_API_KEY/); // the generic status-based 403 copy
          assert.doesNotMatch(msg, /raw internal detail/);
          return true;
        });
      },
    );
  });

  it("tags the no-key signup URL with ref=mcp403 and a session hint", async () => {
    // Reaching an account-gated tool anonymously is the highest-intent signal the
    // product produces, and it used to convert to nothing measurable because an
    // anonymous caller shares no identifier with any account. `s` is the first 8 hex
    // chars of the X-SF-Session id; the backend stores the full value on the same
    // call in usage_events.session_id, so signup_attribution.mcp_session joins the
    // resulting account back to this exact session. If this assertion ever fails,
    // funnel attribution for the MCP surface is silently dead.
    await withStub({ status: 403, body: "" }, {}, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // PARSE the URL rather than regex-matching the message. An unanchored
        // pattern would also pass on https://evil.com/?u=https://www.scholarfeed.org/
        // settings?ref=mcp403&s=..., which is the exact confusion that matters when
        // the string is handed to an agent to open. Checking origin as a parsed value
        // is both stronger than a lookalike-domain denylist and anchor-free by
        // construction. (CodeQL js/regex/missing-regexp-anchor.)
        const found = msg.match(/https:\/\/\S+/);
        assert.ok(found, "the remedy must hand the agent a URL");
        const url = new URL(found[0]);
        assert.strictEqual(url.origin, "https://www.scholarfeed.org");
        assert.strictEqual(url.pathname, "/settings");
        assert.strictEqual(url.searchParams.get("ref"), "mcp403");
        assert.match(url.searchParams.get("s") ?? "", /^[0-9a-f]{8}$/);
        // Lands the human on the key manager, not the Account tab.
        assert.strictEqual(url.searchParams.get("tab"), "api-keys");
        return true;
      });
    });
  });

  it("surfaces the RFC-9457 { code, detail } envelope (HTTPException gates)", async () => {
    // The backend re-renders every HTTPException as problem+json, so a gate's
    // `message` arrives as `detail` under a deliberate `code` — e.g. embed_text's
    // Pro gate. Without this the signal was dropped and the gate went opaque.
    const body = JSON.stringify({
      type: "about:blank",
      title: "Forbidden",
      status: 403,
      detail:
        "Text embeddings are a Pro feature. Start a free 14-day Pro trial or upgrade to keep using them.",
      code: "pro_required",
      upgrade_url: "/pricing",
    });
    await withStub({ status: 403, body }, { SF_API_KEY: "sf_ok" }, async () => {
      await assert.rejects(client.get("/public/embed"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Text embeddings are a Pro feature/);
        return true;
      });
    });
  });

  it("relays watch_limit, a wall the backend emits but the client ignored", async () => {
    // api/routers/watches.py raises 403 code="watch_limit" with user-facing copy.
    // It was absent from ACTIONABLE_PROBLEM_CODES, so create_watch's wall fell
    // through to the generic status message and the agent lost the next step.
    const body = JSON.stringify({
      status: 403,
      detail: "Free accounts can keep 1 watch. Upgrade to track up to 50.",
      code: "watch_limit",
      upgrade_url: "/pricing",
    });
    await withStub({ status: 403, body }, { SF_API_KEY: "sf_ok" }, async () => {
      await assert.rejects(client.get("/watches"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Free accounts can keep 1 watch/);
        return true;
      });
    });
  });

  it("appends the backend's upgrade_url as an ABSOLUTE link", async () => {
    // The backend sends relative CTAs ("/pricing") from five sites. A bare path is
    // useless to a model with no origin, and it was being dropped entirely.
    const body = JSON.stringify({
      status: 403,
      detail: "Daily limit reached.",
      code: "quota_exceeded",
      upgrade_url: "/pricing",
    });
    await withStub({ status: 403, body }, { SF_API_KEY: "sf_ok" }, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // Assert the exact suffix rather than "contains a URL": CodeQL flags both an
        // unanchored host regex and a bare includes() on a URL (js/regex/missing-
        // regexp-anchor, js/incomplete-url-substring-sanitization) because neither
        // proves WHICH host matched. The message ends with " (<cta>)", so an endsWith
        // on the full parenthesised form is both stricter and alert-free.
        assert.ok(
          msg.endsWith("(https://www.scholarfeed.org/pricing)"),
          `expected the absolute CTA at the end of: ${msg}`,
        );
        return true;
      });
    });
  });

  it("refuses an off-origin upgrade_url (phishing vector)", async () => {
    // upgrade_url arrives in an HTTP response body and lands in text the model relays
    // to a user as the thing to click, so an arbitrary absolute URL would be a
    // phishing vector — the same threat model that makes this codebase fence paper
    // content. Lookalike hosts must be rejected too: a substring check for
    // "scholarfeed.org" passes evil-scholarfeed.org and scholarfeed.org.attacker.test,
    // which is why withUpgradeUrl compares origins exactly.
    for (const evil of [
      "https://evil.test/pricing",
      "https://evil-scholarfeed.org/pricing",
      "https://www.scholarfeed.org.attacker.test/pricing",
      "http://www.scholarfeed.org/pricing", // wrong scheme -> different origin
      "javascript:alert(1)",
    ]) {
      const body = JSON.stringify({
        status: 403,
        detail: "Daily limit reached.",
        code: "quota_exceeded",
        upgrade_url: evil,
      });
      await withStub(
        { status: 403, body },
        { SF_API_KEY: "sf_ok" },
        async () => {
          await assert.rejects(client.get("/x"), (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.ok(
              !msg.includes(evil),
              `off-origin CTA must be dropped, but message carried it: ${msg}`,
            );
            // The wall's own copy still reaches the agent; only the link is dropped.
            assert.ok(msg.includes("Daily limit reached."));
            return true;
          });
        },
      );
    }
  });

  it("does not double-append when the copy already carries a link", async () => {
    const body = JSON.stringify({
      status: 403,
      detail: "Upgrade at https://www.scholarfeed.org/pricing to continue.",
      code: "quota_exceeded",
      upgrade_url: "/pricing",
    });
    await withStub({ status: 403, body }, { SF_API_KEY: "sf_ok" }, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // Count occurrences by splitting on the literal rather than a global regex
        // (same CodeQL anchor rule as above; this is substring counting, not matching).
        assert.strictEqual(
          msg.split("scholarfeed.org/pricing").length - 1,
          1,
          `CTA must appear exactly once, got: ${msg}`,
        );
        return true;
      });
    });
  });

  it("does NOT admit an unlisted *_limit code (the allowlist stays fail-closed)", async () => {
    // A suffix rule (code.endsWith("_limit")) would auto-admit future codes,
    // including one whose detail carries internals — e.g. health.py's 503 stringifies
    // a raw connection error. New codes must be added explicitly, not matched.
    const body = JSON.stringify({
      status: 503,
      detail:
        "connection to host db.internal:5432 failed: password authentication",
      code: "db_connection_limit",
    });
    await withStub({ status: 503, body }, { SF_API_KEY: "sf_ok" }, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.doesNotMatch(msg, /db\.internal|password/);
        return true;
      });
    });
  });

  it("does not let a generic problem+json code displace the actionable copy", async () => {
    // code='forbidden' is derived from the status alone and its detail is
    // FastAPI's bare "Not authenticated" — surfacing that would bury the
    // SF_API_KEY guidance the agent actually needs.
    const body = JSON.stringify({
      status: 403,
      detail: "Not authenticated",
      code: "forbidden",
    });
    await withStub({ status: 403, body }, {}, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /SF_API_KEY/);
        return true;
      });
    });
  });

  it("tells a missing key (403 'Not authenticated') to set SF_API_KEY and not retry", async () => {
    // HTTPBearer(auto_error=True) answers an ABSENT Authorization header with
    // 403, not 401, so this — not the 401 branch — is the unconfigured path.
    await withStub(
      { status: 403, body: JSON.stringify({ detail: "Not authenticated" }) },
      {},
      async () => {
        await assert.rejects(client.get("/library"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /SF_API_KEY/);
          assert.match(msg, /scholarfeed\.org\/settings/);
          assert.match(msg, /restart/i);
          assert.match(msg, /Do not retry/);
          return true;
        });
      },
    );
  });

  it("tells an anonymous REMOTE request to send an Authorization header, not to set SF_API_KEY", async () => {
    // On the remote transport each request carries its own key and SF_API_KEY must
    // never be set server-side (cross-tenant leak), so the stdio remedy is wrong there.
    await withStub(
      { status: 403, body: JSON.stringify({ detail: "Not authenticated" }) },
      {},
      async () => {
        await runWithCreds({ apiKey: null, sessionId: "s1" }, async () => {
          await assert.rejects(client.get("/library"), (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.match(msg, /Authorization: Bearer sf_/);
            assert.match(msg, /Do not retry/);
            assert.doesNotMatch(msg, /SF_API_KEY/);
            return true;
          });
        });
      },
    );
  });

  it("claims a Pro gate only when the backend said pro_required", async () => {
    await withStub(
      {
        status: 403,
        body: JSON.stringify({ code: "pro_required", detail: "" }),
      },
      { SF_API_KEY: "sf_valid_key" },
      async () => {
        await assert.rejects(client.get("/public/embed"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /requires a Scholar Feed Pro plan/);
          assert.match(msg, /scholarfeed\.org\/pricing/);
          // Names a concrete non-Pro fallback so the agent can keep working.
          assert.match(msg, /search_papers/);
          // Must NOT tell a correctly-configured caller to go set a key.
          assert.doesNotMatch(msg, /needs a Scholar Feed account/);
          return true;
        });
      },
    );
  });

  it("does not assert key validity or upsell on an unexplained keyed 403", async () => {
    // A revoked key, an admin-only route, and a Cloudflare WAF block all land here.
    // The old copy said "Your SF_API_KEY is valid" and linked pricing — a confident
    // false claim plus a spend prompt for a problem money cannot fix.
    for (const body of [
      "",
      "<html><body>Attention Required! | Cloudflare</body></html>",
      JSON.stringify({ detail: "Admin access required", code: "forbidden" }),
    ]) {
      await withStub(
        { status: 403, body },
        { SF_API_KEY: "sf_revoked_or_blocked" },
        async () => {
          await assert.rejects(client.get("/public/embed"), (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.doesNotMatch(msg, /is valid/);
            assert.doesNotMatch(msg, /pricing/);
            assert.doesNotMatch(msg, /needs a Scholar Feed account/);
            assert.match(msg, /revoked|plan or role|WAF/);
            return true;
          });
        },
      );
    }
  });

  it("does not mistake an unrelated 'not authenticated' detail for a missing key", async () => {
    // Substring-matching the raw body stranded a working client: this 403 is about a
    // third-party integration, not our credentials.
    await withStub(
      {
        status: 403,
        body: JSON.stringify({
          detail: "Repo owner is not authenticated with GitHub",
          code: "forbidden",
        }),
      },
      { SF_API_KEY: "sf_valid_key" },
      async () => {
        await assert.rejects(client.get("/public/papers"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.doesNotMatch(msg, /needs a Scholar Feed account/);
          assert.doesNotMatch(msg, /Set SF_API_KEY/);
          return true;
        });
      },
    );
  });

  it("keeps an unrecognised problem code opaque (allowlist, not denylist)", async () => {
    // health.py raises 503 with detail={"error":"db_unavailable","message":str(e)},
    // which stringifies host/port/DSN. A denylist of status-derived codes would pass
    // any newly-named code straight through; the allowlist must fail closed.
    await withStub(
      {
        status: 503,
        body: JSON.stringify({
          detail:
            "psycopg2.OperationalError: could not connect to 10.0.3.14:5432 (pw=hunter2)",
          code: "db_unavailable",
        }),
      },
      {},
      async () => {
        await assert.rejects(client.get("/public/papers"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.doesNotMatch(msg, /psycopg2|10\.0\.3\.14|hunter2/);
          assert.match(msg, /HTTP 503/);
          return true;
        });
      },
    );
  });
});

describe("client error mapping — the backend's explanation reaches the agent", () => {
  /** Reject-and-return the message so each case reads as input -> message. */
  async function messageFor(
    opts: Parameters<typeof stubFetch>[0],
    env: Record<string, string | undefined> = { SF_API_KEY: "sf_ok" },
  ): Promise<string> {
    let msg = "";
    await withStub(opts, env, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        msg = err instanceof Error ? err.message : String(err);
        return true;
      });
    });
    return msg;
  }

  const problem = (status: number, code: string, detail: string, extra = {}) =>
    JSON.stringify({
      type: "about:blank",
      status,
      detail,
      code,
      request_id: "req-123",
      ...extra,
    });

  it("relays a 404's detail (which paper was not found)", async () => {
    const msg = await messageFor({
      status: 404,
      body: problem(404, "not_found", "Paper not found: 9999.99999"),
    });
    assert.match(msg, /HTTP 404/);
    assert.match(msg, /Paper not found: 9999\.99999/);
  });

  it("relays a 400's detail", async () => {
    const msg = await messageFor({
      status: 400,
      body: problem(400, "bad_request", "Invalid cursor format"),
    });
    assert.match(msg, /HTTP 400/);
    assert.match(msg, /Invalid cursor format/);
  });

  it("relays a hand-written 422 detail", async () => {
    const msg = await messageFor({
      status: 422,
      body: problem(
        422,
        "validation_error",
        "direction must be 'citing' (outgoing references) or 'cited_by' (incoming citations)",
      ),
    });
    assert.match(msg, /HTTP 422/);
    assert.match(msg, /direction must be 'citing'/);
  });

  it("renders a FastAPI validation failure as `field: reason`, without echoing the input", async () => {
    const msg = await messageFor({
      status: 422,
      body: problem(422, "validation_error", "Request validation failed.", {
        errors: [
          {
            type: "greater_than_equal",
            loc: ["query", "limit"],
            msg: "Input should be greater than or equal to 1",
            input: "SECRET_CALLER_VALUE",
            ctx: { ge: 1 },
          },
        ],
      }),
    });
    assert.match(msg, /HTTP 422/);
    assert.match(msg, /limit: Input should be greater than or equal to 1/);
    assert.doesNotMatch(msg, /SECRET_CALLER_VALUE/);
    assert.doesNotMatch(msg, /query\./, "the transport location is noise");
    assert.doesNotMatch(msg, /Request validation failed/);
  });

  it("collapses whitespace and caps an over-long detail", async () => {
    const msg = await messageFor({
      status: 404,
      body: problem(
        404,
        "not_found",
        `line one\n\n   line two ${"x".repeat(900)}`,
      ),
    });
    assert.doesNotMatch(msg, /\n/);
    assert.match(msg, /line one line two/);
    assert.ok(msg.length < 450, `message was ${msg.length} chars`);
  });

  it("relays a plain-sentence 5xx detail with its request_id", async () => {
    const msg = await messageFor({
      status: 500,
      body: problem(500, "internal_error", "Search query failed"),
    });
    assert.match(msg, /HTTP 500/);
    assert.match(msg, /Search query failed/);
    assert.match(msg, /request_id req-123/);
    assert.match(msg, /retrying may help/);
  });

  it("keeps a 5xx opaque when the detail is a stringified dict", async () => {
    // errors.py renders a dict detail as str(dict) under the generic internal_error
    // code — health.py's 503 puts str(exception) in there.
    const leaky = JSON.stringify({
      error: "db_unavailable",
      message: "could not connect to 10.0.3.14",
    });
    const msg = await messageFor({
      status: 503,
      body: problem(503, "internal_error", leaky.replace(/"/g, "'")),
    });
    assert.match(msg, /HTTP 503/);
    assert.doesNotMatch(msg, /db_unavailable|10\.0\.3\.14/);
  });

  it("keeps a 5xx opaque when an internal_error detail carries host/port/DSN text", async () => {
    const msg = await messageFor({
      status: 500,
      body: problem(
        500,
        "internal_error",
        "connection to server at db.internal:5432 failed password authentication",
      ),
    });
    assert.match(msg, /HTTP 500/);
    assert.doesNotMatch(msg, /db\.internal|5432|password/);
  });

  it("does not relay a non-JSON (HTML) error page", async () => {
    const msg = await messageFor({
      status: 502,
      body: "<html><body>Bad gateway at 10.1.2.3</body></html>",
    });
    assert.match(msg, /HTTP 502/);
    assert.doesNotMatch(msg, /html|10\.1\.2\.3/i);
  });
});

describe("client 429 copy", () => {
  const KEY = "sf_live_SECRETKEYVALUE123";
  const PRICING = "https://www.scholarfeed.org/pricing";
  const FREE_BURST =
    "Rate limit exceeded: 30 per 1 minute. This is a short burst limit, not your " +
    "monthly quota, and it clears on its own. Pro accounts get 3x this limit: " +
    PRICING;

  const respondWith = (json: Record<string, unknown>, retryAfter?: string) => ({
    respond: () => ({
      status: 429,
      json: { status: 429, ...json },
      headers: (retryAfter ? { "retry-after": retryAfter } : {}) as Record<
        string,
        string
      >,
    }),
  });

  /** Old-backend shape: a coded burst 429 whose body carries NO readable detail. */
  const limited = (retryAfter?: string) =>
    respondWith({ code: "rate_limited" }, retryAfter);

  const errorFor = async (
    opts: Parameters<typeof stubFetch>[0],
    env: Record<string, string | undefined>,
  ): Promise<string> => {
    let msg = "";
    await withStub(opts, env, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        msg = err instanceof Error ? err.message : String(err);
        return true;
      });
    });
    return msg;
  };

  const linkCount = (msg: string, pattern: RegExp): number =>
    (msg.match(pattern) ?? []).length;

  it("keyed burst 429: relays the backend detail and upgrade link once, never says to add a key", async () => {
    const msg = await errorFor(
      respondWith(
        { code: "rate_limited", detail: FREE_BURST, upgrade_url: "/pricing" },
        "12",
      ),
      { SF_API_KEY: KEY },
    );
    assert.ok(msg.startsWith(FREE_BURST), msg);
    assert.match(msg, /short burst limit, not your monthly quota/);
    assert.match(msg, /Pro accounts get 3x/);
    // The link is in detail AND in upgrade_url: it must appear exactly once.
    assert.strictEqual(linkCount(msg, /scholarfeed\.org\/pricing/g), 1, msg);
    // The detail does not give the wait, so the header's value is appended.
    assert.match(msg, /Retry after about 12s\./);
    assert.doesNotMatch(msg, /add an api key|get one free|already sent/i);
    assert.doesNotMatch(msg, /ref=mcpwall|api-keys/);
    assert.doesNotMatch(msg, /sf_live_|SECRETKEYVALUE/); // a key is never printed
  });

  it("does not print the wait twice when the backend detail already states it", async () => {
    const msg = await errorFor(
      respondWith(
        {
          code: "rate_limited",
          detail:
            "Rate limit exceeded: 30 per 1 minute. This is a burst limit, not the monthly quota. Retry in 12 seconds.",
        },
        "12",
      ),
      { SF_API_KEY: KEY },
    );
    assert.match(msg, /Retry in 12 seconds/);
    assert.doesNotMatch(msg, /Retry after about/);
    // 112 is a different number: a longer wait that merely contains "12" still gets the hint.
    const other = await errorFor(
      respondWith(
        { code: "rate_limited", detail: "Burst limit. Retry in 112 seconds." },
        "12",
      ),
      { SF_API_KEY: KEY },
    );
    assert.match(other, /Retry after about 12s\./);
  });

  it("unkeyed burst 429: relays the backend detail, keeps the wait, adds no signup copy of its own", async () => {
    const msg = await errorFor(
      respondWith(
        { code: "rate_limited", detail: FREE_BURST, upgrade_url: "/pricing" },
        "7",
      ),
      {},
    );
    assert.ok(msg.startsWith(FREE_BURST), msg);
    assert.match(msg, /Retry after about 7s\./);
    assert.strictEqual(linkCount(msg, /https:\/\/\S+/g), 1, msg);
    assert.doesNotMatch(msg, /signing up will not lift it|ref=mcpwall/);
  });

  it("in-flight too_many_requests (keyed): relays the detail with the 1s retry, no per-minute claim", async () => {
    const detail =
      "Too many concurrent requests for this account: this is an in-flight cap, not your monthly quota. Wait for a call to finish.";
    const msg = await errorFor(
      respondWith({ code: "too_many_requests", detail }, "1"),
      { SF_API_KEY: KEY },
    );
    assert.ok(msg.startsWith(detail), msg);
    assert.match(msg, /Retry after about 1s\./);
    assert.doesNotMatch(msg, /per-minute|window|add an api key|already sent/i);
    assert.doesNotMatch(msg, /sf_live_|SECRETKEYVALUE/);
  });

  describe("monthly quota wall", () => {
    const CREDITS = "https://www.scholarfeed.org/developers#credits";
    const wall = (extra: Record<string, unknown>) =>
      respondWith(
        {
          code: "quota_exceeded",
          scope: "account",
          upgrade_url: "/pricing",
          ...extra,
        },
        "100000", // seconds to the monthly reset: out of range, must be ignored
      );

    it("relays the credits sentence verbatim and does not duplicate its link", async () => {
      const detail =
        "Monthly request quota reached (500/500 calls this month, resets 2027-01-01). " +
        `Buy credits to keep going: ${CREDITS}, or upgrade at ${PRICING}.`;
      const msg = await errorFor(wall({ detail, buy_credits_url: CREDITS }), {
        SF_API_KEY: KEY,
      });
      assert.strictEqual(msg, detail);
      assert.strictEqual(linkCount(msg, /developers#credits/g), 1, msg);
      assert.doesNotMatch(msg, /Retry after/);
      assert.doesNotMatch(msg, /sf_live_|SECRETKEYVALUE/);
    });

    it("adds buy_credits_url only when the detail does not carry it, and only on our origin", async () => {
      const detail =
        "Monthly request quota reached (500/500 calls this month).";
      const added = await errorFor(
        wall({ detail, buy_credits_url: "/developers#credits" }),
        { SF_API_KEY: KEY },
      );
      assert.match(
        added,
        /\(https:\/\/www\.scholarfeed\.org\/developers#credits\)/,
      );
      const foreign = await errorFor(
        wall({ detail, buy_credits_url: "https://evil.example/buy" }),
        { SF_API_KEY: KEY },
      );
      assert.doesNotMatch(foreign, /evil\.example/);
    });
  });

  it("falls back to the status copy when a burst code carries no detail (keyed)", async () => {
    const msg = await errorFor(limited("42"), { SF_API_KEY: KEY });
    assert.doesNotMatch(msg, /Add an API key|get one free/i);
    assert.match(msg, /already sent/);
    assert.match(msg, /per-minute/);
    assert.match(msg, /Retry after about 42s/);
    assert.doesNotMatch(msg, /sf_live_|SECRETKEYVALUE/);
  });

  it("falls back to the in-flight copy when too_many_requests carries no detail (keyed)", async () => {
    const msg = await errorFor(
      respondWith({ code: "too_many_requests" }, "1"),
      { SF_API_KEY: KEY },
    );
    assert.match(msg, /already sent/);
    assert.doesNotMatch(msg, /per-minute|window|Add an API key/i);
    assert.match(msg, /Retry after about 1s/);
  });

  it("gives a keyed 429 with no readable envelope neutral copy (e.g. an edge page)", async () => {
    await withStub(
      { status: 429, body: "<html>Too Many Requests</html>" },
      { SF_API_KEY: "sf_ok" },
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /HTTP 429/);
          assert.doesNotMatch(msg, /per-minute|Add an API key|html/i);
          return true;
        });
      },
    );
  });

  it("tells an anonymous per-minute caller the truth about keys, with the retry hint", async () => {
    await withStub(limited("7"), {}, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /signing up will not lift it/);
        assert.ok(!msg.includes("http"), msg); // no CTA link at all for a limit a key cannot lift
        assert.match(msg, /Retry after about 7s/);
        return true;
      });
    });
  });

  it("offers an anonymous caller with an unknown 429 ONE tagged key link, for the human", async () => {
    // e.g. the anonymous browse cap (code too_many_requests) or an edge page. Cause is
    // unknown from here, so the key is offered as a separate quota, not as a fix.
    await withStub(
      { status: 429, body: "<html>Too Many Requests</html>" },
      {},
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          const links = msg.match(/https:\/\/[^\s)]+/g) ?? [];
          assert.strictEqual(links.length, 1, `exactly one link, got: ${msg}`);
          const url = new URL(links[0]);
          assert.strictEqual(url.origin, "https://www.scholarfeed.org");
          assert.strictEqual(url.pathname, "/settings");
          assert.strictEqual(url.searchParams.get("ref"), "mcpwall");
          assert.strictEqual(url.searchParams.get("tab"), "api-keys");
          assert.match(url.searchParams.get("s") ?? "", /^[0-9a-f]{8}$/);
          assert.match(msg, /do not sign up on their behalf/);
          return true;
        });
      },
    );
  });

  it("ignores an unusable Retry-After instead of printing it", async () => {
    await withStub(limited("Wed, 21 Oct 2026 07:28:00 GMT"), {}, async () => {
      await assert.rejects(client.get("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.doesNotMatch(msg, /Retry after/);
        return true;
      });
    });
  });
});

describe("client timeout", () => {
  it("maps an aborted/timed-out fetch to a clear message", async () => {
    const timeoutErr = new Error("aborted");
    timeoutErr.name = "TimeoutError";
    await withStub({ throwError: timeoutErr }, {}, async () => {
      await assert.rejects(client.get("/x"), /timed out/i);
    });
  });
});

describe("client malformed-body defense (P0-1)", () => {
  // A 2xx with a non-JSON body — a proxy/CDN HTML interstitial (Heroku 502 page),
  // a truncated body — must NOT throw an opaque SyntaxError that leaks the raw
  // upstream fragment to the model. It must become a clean, sanitized error.
  it("turns a non-JSON 2xx body into a clean error, leaking no upstream HTML", async () => {
    await withStub(
      {
        status: 200,
        body: "<html><body>502 Bad Gateway from cdn</body></html>",
      },
      {},
      async () => {
        await assert.rejects(client.get("/x"), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /unreadable \(non-JSON\) response \(HTTP 200\)/);
          assert.doesNotMatch(msg, /<html>/); // raw upstream fragment not surfaced
          assert.doesNotMatch(msg, /502 Bad Gateway/);
          assert.doesNotMatch(msg, /Unexpected token/i); // not the opaque parser error
          return true;
        });
      },
    );
  });

  it("turns an empty 2xx body into the same clean error", async () => {
    await withStub({ status: 200, body: "" }, {}, async () => {
      await assert.rejects(
        client.get("/x"),
        /unreadable \(non-JSON\) response/,
      );
    });
  });
});

describe("client DELETE body handling", () => {
  it("returns null on 204 No Content (the membership-removal common case)", async () => {
    await withStub({ status: 204 }, {}, async (calls) => {
      const r = await client.del("/collections/c1/papers/p1");
      assert.strictEqual(r, null);
      assert.strictEqual((calls[0].init as RequestInit).method, "DELETE");
    });
  });

  it("returns null on a 200 with an empty body", async () => {
    await withStub({ status: 200, body: "" }, {}, async () => {
      assert.strictEqual(await client.del("/x"), null);
    });
  });

  it("parses a 200 DELETE JSON body", async () => {
    await withStub({ status: 200, json: { removed: 2 } }, {}, async () => {
      assert.deepStrictEqual(await client.del<{ removed: number }>("/x"), {
        removed: 2,
      });
    });
  });

  it("turns a non-JSON 200 DELETE body into a clean error (no leak)", async () => {
    await withStub({ status: 200, body: "<html>oops</html>" }, {}, async () => {
      await assert.rejects(client.del("/x"), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /unreadable \(non-JSON\) response/);
        assert.doesNotMatch(msg, /<html>/);
        return true;
      });
    });
  });
});

describe("anonymous wall wording for Claude connector callers", () => {
  it("tells a claude.ai caller to Connect in the connector, not to send a header", async () => {
    const { runWithCreds } = await import("../http/credentials.js");
    await withStub({ status: 403, body: "" }, {}, async () => {
      await runWithCreds(
        { apiKey: null, sessionId: "s", client: "Claude-User" },
        async () => {
          await assert.rejects(client.get("/x"), (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.match(msg, /Customize > Connectors in Claude/);
            assert.match(msg, /Connect/);
            assert.doesNotMatch(msg, /Authorization: Bearer/);
            return true;
          });
        },
      );
    });
  });
});

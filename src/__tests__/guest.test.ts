/**
 * Guest searches (http/guest.ts): tokenless calls from the Claude apps while lazy sign-in is on.
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, type CreateAppOptions } from "../server-http.js";
import { createGuestAccess, guestTool } from "../http/guest.js";
import { refreshChatGptAddresses } from "../http/chatgpt.js";

const CLAUDE_IP = "160.79.106.35";
/** What the backend saw per call: the key, and whether it was marked as a guest. */
const seen: Array<{ key?: string; guest?: string | string[] }> = [];
let spent = false;
/** When set, the backend refuses with this body. */
let refusal: { status: number; body: object } | null = null;
let backend: Server;
const saved: Record<string, string | undefined> = {};

before(async () => {
  for (const k of ["SF_API_BASE_URL", "SF_API_KEY", "SF_PROXY_SECRET"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  backend = http.createServer((req, res) => {
    seen.push({
      key: req.headers.authorization,
      guest: req.headers["x-sf-guest"],
    });
    if (refusal) {
      res.writeHead(refusal.status, { "content-type": "application/json" });
      res.end(JSON.stringify(refusal.body));
      return;
    }
    res.writeHead(spent ? 429 : 200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        spent
          ? { code: "quota_exceeded", scope: "guest", detail: "Sign in." }
          : { papers: [], total: 0 },
      ),
    );
  });
  await new Promise<void>((r) => backend.listen(0, () => r()));
  process.env.SF_PROXY_SECRET = "test-secret";
  process.env.SF_API_BASE_URL = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => backend.close(() => r()));
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const call = (name: string, args: object = {}) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});

/** Post one call; returns the HTTP status and what the backend saw. */
async function post(
  payload: unknown,
  headers: Record<string, string>,
  opts: CreateAppOptions = {},
): Promise<{
  status: number;
  challenge: string | null;
  backend: typeof seen;
  body: string;
}> {
  seen.length = 0;
  const app = createApp({
    enableJsonResponse: true,
    lazySignIn: true,
    clientIpHeader: "x-real-ip",
    ...opts,
  });
  let server!: Server;
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(payload),
      },
    );
    const body = await res.text();
    return {
      body,
      status: res.status,
      challenge: res.headers.get("www-authenticate"),
      backend: [...seen],
    };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const search = call("search_papers", { q: "kv cache" });
const fromClaude = { "x-real-ip": CLAUDE_IP };

describe("guest calls", () => {
  it("marks a tokenless search from Claude as a guest", async () => {
    const reply = await post(search, fromClaude);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.backend, [{ key: undefined, guest: "1" }]);
  });

  it("asks for sign-in once the backend says the guest total is spent", async () => {
    const guests = createGuestAccess();
    spent = true;
    try {
      const first = await post(search, fromClaude, { guests });
      assert.equal(first.status, 200);
      const next = await post(search, fromClaude, { guests });
      assert.equal(next.status, 401);
      assert.match(next.challenge ?? "", /resource_metadata=/);
      assert.deepEqual(next.backend, []);
    } finally {
      spent = false;
    }
  });

  it("asks for sign-in for any other public tool", async () => {
    const reply = await post(
      call("fetch_fulltext", { arxiv_id: "2401.04088" }),
      fromClaude,
    );
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.backend, []);
  });

  it("never runs an account tool as a guest", async () => {
    const reply = await post(call("list_library"), fromClaude);
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.backend, []);
  });

  it("leaves other callers anonymous and signed-in callers on their own key", async () => {
    const other = await post(search, { "x-real-ip": "203.0.113.9" });
    assert.deepEqual(other.backend, [{ key: undefined, guest: undefined }]);
    const own = await post(search, {
      ...fromClaude,
      Authorization: "Bearer sf_own",
    });
    assert.deepEqual(own.backend, [{ key: "Bearer sf_own", guest: undefined }]);
  });

  it("does nothing while lazy sign-in is off", async () => {
    const reply = await post(search, fromClaude, { lazySignIn: false });
    assert.deepEqual(reply.backend, [{ key: undefined, guest: undefined }]);
  });

  it("covers only one public tool call, from Claude's published addresses", () => {
    const from = (ip: string | null, body: unknown = search) =>
      guestTool(undefined, ip, body);
    assert.equal(from("153.61.223.255"), "search_papers");
    assert.equal(from("160.79.112.0"), null);
    assert.equal(from(null), null);
    assert.equal(from(CLAUDE_IP, [search]), null);
    assert.equal(from(CLAUDE_IP, call("save_paper")), null);
  });

  it("opens again on the next UTC day", () => {
    let now = Date.UTC(2026, 11, 28, 23, 59);
    const guests = createGuestAccess(() => now);
    guests.limitReached();
    assert.equal(guests.allows("search_papers"), false);
    now += 120_000;
    assert.equal(guests.allows("search_papers"), true);
  });
});

describe("ChatGPT guests", () => {
  const CHATGPT_IP = "9.234.96.200";
  const fromChatGpt = { "x-real-ip": CHATGPT_IP };
  const list = (body: unknown, status = 200) =>
    refreshChatGptAddresses(async () => Response.json(body, { status }));

  before(() => list({ prefixes: [{ ipv4Prefix: "9.234.96.192/28" }] }));

  it("marks a tokenless search as a guest", async () => {
    const reply = await post(search, fromChatGpt);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.backend, [{ key: undefined, guest: "1" }]);
  });

  it("answers any other tool with the sign-in result ChatGPT needs", async () => {
    for (const name of ["get_paper", "list_library"]) {
      const reply = await post(call(name), fromChatGpt);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.backend, []);
      const { id, result } = JSON.parse(reply.body);
      assert.equal(id, 7);
      assert.equal(result.isError, true);
      const [challenge] = result._meta["mcp/www_authenticate"];
      assert.match(challenge, /^Bearer resource_metadata=".+", error=".+"/);
      assert.match(challenge, /error_description="/);
    }
  });

  it("tells ChatGPT, and nobody else, which tools need sign-in", async () => {
    const tools = async (headers: Record<string, string>) => {
      const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      const { body } = await post(request, headers);
      return JSON.parse(body).result.tools as Array<{
        name: string;
        _meta?: { securitySchemes?: Array<{ type: string }> };
      }>;
    };
    const open = (await tools({ "User-Agent": "openai-mcp/1.0.0" }))
      .filter((t) => {
        const types = (t._meta?.securitySchemes ?? []).map((s) => s.type);
        assert.ok(types.includes("oauth2"), t.name);
        return types.includes("noauth");
      })
      .map((t) => t.name);
    assert.deepEqual(open, ["search_papers"]);
    for (const tool of await tools(fromClaude)) {
      assert.equal(tool._meta?.securitySchemes, undefined);
    }
  });

  it("does not trust the User-Agent for guest access", async () => {
    const reply = await post(search, {
      "x-real-ip": "203.0.113.9",
      "User-Agent": "openai-mcp/1.0.0",
    });
    assert.deepEqual(reply.backend, [{ key: undefined, guest: undefined }]);
  });

  it("states a plan limit to ChatGPT without offering an upgrade", async () => {
    const signedIn = { Authorization: "Bearer sf_own" };
    const offer = /pricing|upgrade|trial|\$|\bPro\b/i;
    const walls = [
      {
        status: 429,
        body: {
          code: "quota_exceeded",
          scope: "account",
          detail:
            "Free plan limit reached: 500 calls a month, calls made during a trial included. Pro allows 10,000 calls a month for $6 a month: upgrade at https://www.scholarfeed.org/pricing.",
          limit: 500,
          resets: "2027-02-01",
          upgrade_url: "https://www.scholarfeed.org/pricing",
        },
        says: /limit of its current plan \(500\).*2027-02-01/,
      },
      {
        status: 403,
        body: {
          error: "pro_required",
          message: "Gap analysis is a Pro feature.",
          upgrade_url: "https://www.scholarfeed.org/pricing",
        },
        says: /not part of this account's current plan/,
      },
    ];
    try {
      for (const { says, ...wall } of walls) {
        refusal = wall;
        const chatGpt = await post(search, { ...fromChatGpt, ...signedIn });
        assert.match(chatGpt.body, says);
        assert.doesNotMatch(chatGpt.body, offer);
        const claude = await post(search, { ...fromClaude, ...signedIn });
        assert.match(claude.body, /pricing/);
      }
    } finally {
      refusal = null;
    }
  });

  it("keeps the last good address list when a refresh fails", async () => {
    await list({}, 503);
    await list({ prefixes: [] });
    await list({ prefixes: [{ ipv4Prefix: "nonsense" }] });
    assert.equal(guestTool(undefined, CHATGPT_IP, search), "search_papers");
  });
});

/**
 * Guest calls (SF_MCP_GUEST_KEY): tokenless public-tool calls from the Claude apps.
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, type CreateAppOptions } from "../server-http.js";
import { guestAccessFromEnv, isGuestCall } from "../http/guest.js";

const CLAUDE_IP = "160.79.106.35";
const seen: Array<string | undefined> = [];
let backend: Server;
const saved: Record<string, string | undefined> = {};

before(async () => {
  for (const k of [
    "SF_API_BASE_URL",
    "SF_API_KEY",
    "SF_MCP_GUEST_KEY",
    "SF_MCP_GUEST_DAILY_CALLS",
  ]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  backend = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ papers: [], total: 0 }));
  });
  await new Promise<void>((r) => backend.listen(0, () => r()));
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

/** Post one call; returns the HTTP status and the keys the backend saw. */
async function post(
  payload: unknown,
  headers: Record<string, string>,
  opts: CreateAppOptions = {},
): Promise<{ status: number; challenge: string | null; keys: typeof seen }> {
  seen.length = 0;
  const app = createApp({
    enableJsonResponse: true,
    lazySignIn: true,
    clientIpHeader: "x-real-ip",
    guest: { key: "sf_guest", spend: () => true },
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
    await res.text();
    return {
      status: res.status,
      challenge: res.headers.get("www-authenticate"),
      keys: [...seen],
    };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const search = call("search_papers", { q: "kv cache" });
const fromClaude = { "x-real-ip": CLAUDE_IP };

describe("guest calls", () => {
  it("runs a tokenless search from Claude on the guest key", async () => {
    const reply = await post(search, fromClaude);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.keys, ["Bearer sf_guest"]);
  });

  it("asks for sign-in once the allowance is used up", async () => {
    const reply = await post(search, fromClaude, {
      guest: { key: "sf_guest", spend: () => false },
    });
    assert.equal(reply.status, 401);
    assert.match(reply.challenge ?? "", /resource_metadata=/);
    assert.deepEqual(reply.keys, []);
  });

  it("never lends the guest key to an account tool", async () => {
    const reply = await post(call("list_library"), fromClaude);
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.keys, []);
  });

  it("leaves other callers anonymous and signed-in callers on their own key", async () => {
    const other = await post(search, { "x-real-ip": "203.0.113.9" });
    assert.deepEqual(other.keys, [undefined]);
    const own = await post(search, {
      ...fromClaude,
      Authorization: "Bearer sf_own",
    });
    assert.deepEqual(own.keys, ["Bearer sf_own"]);
  });

  it("does nothing while lazy sign-in is off", async () => {
    const reply = await post(search, fromClaude, { lazySignIn: false });
    assert.deepEqual(reply.keys, [undefined]);
  });

  it("covers only one public tool call, from Claude's published addresses", () => {
    assert.equal(isGuestCall(undefined, "153.61.223.255", search), true);
    assert.equal(isGuestCall(undefined, "160.79.112.0", search), false);
    assert.equal(isGuestCall(undefined, null, search), false);
    assert.equal(isGuestCall(undefined, CLAUDE_IP, [search]), false);
    assert.equal(isGuestCall(undefined, CLAUDE_IP, call("save_paper")), false);
  });

  it("is off without a key, and the allowance resets each UTC day", () => {
    assert.equal(guestAccessFromEnv(), null);
    process.env.SF_MCP_GUEST_KEY = "sf_guest";
    process.env.SF_MCP_GUEST_DAILY_CALLS = "2";
    let now = Date.UTC(2026, 11, 28, 23, 59);
    const guest = guestAccessFromEnv(() => now);
    assert.deepEqual(
      [guest?.spend(), guest?.spend(), guest?.spend()],
      [true, true, false],
    );
    now += 120_000;
    assert.equal(guest?.spend(), true);
  });
});

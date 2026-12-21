/**
 * Sign-in guidance for account tools, and lazy sign-in (SF_MCP_LAZY_SIGNIN).
 *
 * Drives the real createApp() over the wire against a fake backend that refuses anonymous account
 * calls the way production does (FastAPI HTTPBearer: 403 "Not authenticated").
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createApp, type CreateAppOptions } from "../server-http.js";
import worker from "../worker.js";
import { signInGuidance } from "../client.js";
import { runWithCreds } from "../http/credentials.js";
import { clientFamily } from "../http/client-family.js";
import { lazySignInEnabled } from "../http/lazy-signin.js";
import { ACCOUNT_TOOLS, PUBLIC_TOOLS } from "../tools/_access.js";
import { registerAllTools } from "../tools/index.js";
import { runWithToolset } from "../toolset.js";

const backendCalls: string[] = [];
let backend: Server;
const saved: Record<string, string | undefined> = {};

before(async () => {
  for (const k of ["SF_API_BASE_URL", "SF_API_KEY", "SF_MCP_LAZY_SIGNIN"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  backend = http.createServer((req, res) => {
    backendCalls.push(req.url ?? "");
    const open = req.url?.startsWith("/public/");
    const keyed = req.headers.authorization !== undefined;
    res.writeHead(open || keyed ? 200 : 403, {
      "content-type": "application/json",
    });
    res.end(
      JSON.stringify(
        open || keyed
          ? { papers: [], total: 0 }
          : { code: "forbidden", detail: "Not authenticated" },
      ),
    );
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

interface Reply {
  status: number;
  wwwAuthenticate: string | null;
  body: {
    id?: unknown;
    error?: { code: number; message: string };
    result?: {
      isError?: boolean;
      content?: Array<{ text: string }>;
      tools?: unknown[];
    };
  };
}

async function post(
  payload: unknown,
  headers: Record<string, string> = {},
  opts: CreateAppOptions = {},
): Promise<Reply> {
  const app = createApp({ enableJsonResponse: true, ...opts });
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
          "User-Agent": "Claude-User",
          ...headers,
        },
        body: JSON.stringify(payload),
      },
    );
    return {
      status: res.status,
      wwwAuthenticate: res.headers.get("www-authenticate"),
      body: (await res.json()) as Reply["body"],
    };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const call = (name: string, args: object = {}, id: number = 7) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "claude-ai", version: "0" },
  },
};

const guidanceFor = (client: string | null) =>
  runWithCreds({ apiKey: null, sessionId: "abcdef12", client }, () =>
    signInGuidance(),
  ) as string;

describe("tool access lists", () => {
  it("classify every registered tool exactly once", () => {
    const names: string[] = [];
    runWithToolset("all", () =>
      registerAllTools({
        registerTool: (name: string) => names.push(name),
      } as unknown as McpServer),
    );
    assert.deepEqual(
      [...ACCOUNT_TOOLS, ...PUBLIC_TOOLS].sort(),
      [...names].sort(),
    );
  });
});

describe("sign-in message per client", () => {
  it("gives each kind of client its own steps", () => {
    const claude = guidanceFor("Claude-User");
    assert.match(claude, /Customize > Connectors in Claude/);
    assert.match(claude, /three-dot menu and choose Remove/);
    assert.doesNotMatch(claude, /Authorization: Bearer|SF_API_KEY|\/mcp in/);

    const code = guidanceFor("claude-code/2.1.0 (cli)");
    assert.match(code, /run \/mcp in Claude Code/);
    assert.doesNotMatch(code, /Customize > Connectors/);

    const other = guidanceFor("Cursor/3.1");
    assert.match(other, /Authorization: Bearer sf_/);
    assert.doesNotMatch(other, /SF_API_KEY|Customize/);

    const stdio = signInGuidance() as string;
    assert.match(stdio, /SF_API_KEY/);
    assert.match(stdio, /restart/);

    for (const message of [claude, code, other, stdio]) {
      assert.match(message, /^This tool needs a Scholar Feed account/);
      assert.match(message, /ref=mcp403/);
      assert.doesNotMatch(message, /—/);
    }
  });

  it("maps client names to a fixed set of families", () => {
    assert.equal(clientFamily("claude-code"), "claude-code");
    assert.equal(clientFamily("claude-ai"), "claude");
    assert.equal(clientFamily("Visual Studio Code"), "vscode");
    assert.equal(clientFamily("sf_secret_in_a_user_agent"), "other");
    assert.equal(clientFamily(null), "unknown");
  });
});

describe("account tool without credentials (lazy sign-in off)", () => {
  it("answers 200 with the sign-in message and nothing around it", async () => {
    backendCalls.length = 0;
    const reply = await post(call("list_library", { limit: 1, page: 1 }));
    assert.equal(reply.status, 200);
    assert.equal(reply.wwwAuthenticate, null);
    assert.equal(reply.body.result?.isError, true);
    const text = reply.body.result?.content?.[0]?.text ?? "";
    assert.match(text, /^This tool needs a Scholar Feed account/);
    assert.match(text, /Customize > Connectors/);
    assert.doesNotMatch(text, /Not authenticated|HTTP 403|[{}]/);
    // The backend still sees the refused call: the signup link's session hint joins on it.
    assert.equal(backendCalls.length, 1);
  });

  it("leaves an argument error alone", async () => {
    const reply = await post(call("annotate_paper", { arxiv_id: "1" }), {});
    const text = reply.body.result?.content?.[0]?.text ?? "";
    assert.doesNotMatch(text, /needs a Scholar Feed account/);
  });

  it("serves a signed-in caller normally", async () => {
    const reply = await post(call("list_library", { limit: 1, page: 1 }), {
      Authorization: "Bearer sf_test",
    });
    assert.notEqual(reply.body.result?.isError, true);
  });
});

describe("lazy sign-in on", () => {
  const on: CreateAppOptions = { lazySignIn: true };

  it("is off unless the flag is set", () => {
    assert.equal(lazySignInEnabled(), false);
    for (const value of ["", "0", "false", "off"]) {
      process.env.SF_MCP_LAZY_SIGNIN = value;
      assert.equal(lazySignInEnabled(), false, value);
    }
    process.env.SF_MCP_LAZY_SIGNIN = "1";
    assert.equal(lazySignInEnabled(), true);
    delete process.env.SF_MCP_LAZY_SIGNIN;
  });

  it("refuses a tokenless account-tool call with 401 and the challenge", async () => {
    backendCalls.length = 0;
    const reply = await post(call("save_paper", { arxiv_id: "1" }), {}, on);
    assert.equal(reply.status, 401);
    assert.equal(
      reply.wwwAuthenticate,
      'Bearer resource_metadata="https://mcp.scholarfeed.org/.well-known/oauth-protected-resource", scope="email"',
    );
    assert.equal(reply.body.id, 7);
    assert.equal(reply.body.error?.code, -32001);
    assert.match(reply.body.error?.message ?? "", /Customize > Connectors/);
    assert.equal(backendCalls.length, 0);
  });

  it("refuses a batch that contains one account-tool call", async () => {
    const reply = await post(
      [call("search_papers", { q: "x" }, 1), call("notebook", {}, 2)],
      {},
      on,
    );
    assert.equal(reply.status, 401);
    assert.equal(reply.body.id, 2);
  });

  it("leaves initialize, tools/list and public tools anonymous", async () => {
    for (const payload of [
      initialize,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      call("search_papers", { q: "kv cache" }),
    ]) {
      const reply = await post(payload, {}, on);
      assert.equal(reply.status, 200);
      assert.equal(reply.wwwAuthenticate, null);
      assert.notEqual(reply.body.result?.isError, true);
    }
  });

  it("never challenges a request that sent a key", async () => {
    const reply = await post(
      call("list_library", { limit: 1, page: 1 }),
      { Authorization: "Bearer sf_test" },
      on,
    );
    assert.equal(reply.status, 200);
  });

  it("works on the Worker entry point too", async () => {
    const env = { SF_MCP_ALLOWED_HOSTS: "mcp.scholarfeed.org" };
    const request = (payload: unknown) =>
      new Request("https://mcp.scholarfeed.org/mcp", {
        method: "POST",
        headers: {
          host: "mcp.scholarfeed.org",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
      });
    const savedHosts = process.env.SF_MCP_ALLOWED_HOSTS;
    process.env.SF_MCP_LAZY_SIGNIN = "1";
    try {
      const refused = await worker.fetch(
        request(call("list_watches")),
        env as never,
      );
      assert.equal(refused.status, 401);
      assert.match(
        refused.headers.get("www-authenticate") ?? "",
        /resource_metadata=/,
      );
      const open = await worker.fetch(
        request(call("search_papers", { q: "x" })),
        env as never,
      );
      assert.equal(open.status, 200);
    } finally {
      delete process.env.SF_MCP_LAZY_SIGNIN;
      if (savedHosts === undefined) delete process.env.SF_MCP_ALLOWED_HOSTS;
      else process.env.SF_MCP_ALLOWED_HOSTS = savedHosts;
    }
  });
});

describe("request log", () => {
  /** Run `fn` and return the `[mcp]` lines it wrote. */
  async function logged(fn: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await fn();
      // The line is written on the response's "close", just after the body is read.
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      console.error = original;
    }
    return lines.filter((l) => l.startsWith("[mcp]"));
  }

  const line = (rest: string) => [`[mcp] ${rest}`];

  it("writes one line per request with the outcome", async () => {
    assert.deepEqual(
      await logged(() => post(initialize, { "User-Agent": "node" })),
      line(
        "method=initialize tool=- signed_in=no client=claude outcome=ok http=200",
      ),
    );
    assert.deepEqual(
      await logged(() => post(call("list_library", { limit: 1, page: 1 }))),
      line(
        "method=tools/call tool=list_library signed_in=no client=claude outcome=sign_in_required http=200",
      ),
    );
    assert.deepEqual(
      await logged(() =>
        post(call("save_paper", { arxiv_id: "1" }), {}, { lazySignIn: true }),
      ),
      line(
        "method=tools/call tool=save_paper signed_in=no client=claude outcome=sign_in_challenge http=401",
      ),
    );
  });

  it("works over SSE, and writes nothing for a notification", async () => {
    const app = createApp();
    let server!: Server;
    await new Promise<void>((r) => {
      server = app.listen(0, () => r());
    });
    const send = async (payload: unknown) => {
      const res = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "User-Agent": "claude-code/2.1.0",
          },
          body: JSON.stringify(payload),
        },
      );
      await res.text();
    };
    try {
      assert.deepEqual(
        await logged(() => send(call("search_papers", { q: "x" }))),
        line(
          "method=tools/call tool=search_papers signed_in=no client=claude-code outcome=ok http=200",
        ),
      );
      assert.deepEqual(
        await logged(() =>
          send({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ),
        [],
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("never writes arguments, ids, tokens, IPs or caller-chosen names", async () => {
    const lines = await logged(async () => {
      await post(
        call("search_papers", { q: "SECRET_QUERY" }, 987654),
        {
          Authorization: "Bearer sf_SECRET_TOKEN",
          "User-Agent": "SECRET_AGENT",
          "X-Real-IP": "203.0.113.7",
        },
        { clientIpHeader: "x-real-ip" },
      );
      await post(call("SECRET_TOOL"));
      await post({ jsonrpc: "2.0", id: "SECRET_ID", method: "SECRET_METHOD" });
    });
    assert.equal(lines.length, 3);
    assert.doesNotMatch(lines.join("\n"), /SECRET|987654|203\.0\.113|sf_/);
    assert.match(lines[0], /signed_in=yes client=other/);
    assert.match(lines[1], /tool=unknown/);
    assert.match(lines[2], /method=other/);
  });
});

/**
 * Public discovery documents on the remote MCP origin (src/discovery.ts).
 *
 * Pins three things: (1) the MCP Server Card is valid against the constraints of the Server Card
 * Working Group's schema.json (SEP-2127, checked 2026-12-19) and carries the wire behaviour the
 * spec requires (media type, CORS, ETag + 304, Cache-Control); (2) the AI Catalog and the plain
 * files are shaped as their specs say; (3) the files crawlers request that we must NOT serve
 * stay 404, so a well-meaning "make the 404s go away" change cannot start advertising an A2A agent
 * or an x402 payment endpoint we do not have.
 *
 * CRITICAL: All logging uses console.error() — never console.log().
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../server-http.js";
import worker from "../worker.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  CATALOG_IDENTIFIER,
  SERVER_CARD_MEDIA_TYPE,
  buildAiCatalog,
  buildServerCard,
  handleDiscovery,
} from "../discovery.js";

// --- constraints copied from experimental-ext-server-card/schema.json ($defs.ServerCard etc.) ---
const NAME_RE = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
const SCHEMA_URL_RE =
  /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/v1\/server-card\.schema\.json$/;
const REMOTE_URL_RE = /^(https?:\/\/[^\s]+|\{[a-zA-Z_][a-zA-Z0-9_]*\}[^\s]*)$/;

type Json = Record<string, unknown>;

/** Express may append `; charset=utf-8` to a +json type; the media type itself is what clients match. */
const mediaType = (r: Response): string =>
  (r.headers.get("content-type") ?? "").split(";")[0].trim();

function assertValidCard(card: Json): void {
  for (const k of ["$schema", "description", "name", "version"]) {
    assert.ok(k in card, `required member ${k}`);
  }
  assert.match(String(card.$schema), SCHEMA_URL_RE);
  const name = String(card.name);
  assert.ok(name.length >= 3 && name.length <= 200);
  assert.match(name, NAME_RE);
  assert.ok(String(card.version).length <= 255);
  assert.doesNotMatch(
    String(card.version),
    /^[\^~]|\.x$|[<>=]/,
    "no version ranges",
  );
  const desc = String(card.description);
  assert.ok(
    desc.length >= 1 && desc.length <= 100,
    `description ${desc.length} chars`,
  );
  const title = String(card.title);
  assert.ok(title.length >= 1 && title.length <= 100);
  const repo = card.repository as Json;
  assert.ok(repo.source && repo.url);
  for (const icon of card.icons as Json[]) assert.ok(icon.src);
  for (const r of card.remotes as Json[]) {
    assert.ok(r.type === "sse" || r.type === "streamable-http");
    assert.match(String(r.url), REMOTE_URL_RE);
    for (const h of (r.headers ?? []) as Json[])
      assert.ok(typeof h.name === "string");
  }
  // SEP-2127: a card never carries tools/resources/prompts or credentials.
  for (const forbidden of ["tools", "resources", "prompts", "capabilities"]) {
    assert.ok(
      !(forbidden in card),
      `${forbidden} must not be in a static card`,
    );
  }
  assert.doesNotMatch(
    JSON.stringify(card),
    /sf_[A-Za-z0-9]{8,}/,
    "no real key material",
  );
}

describe("server card document", () => {
  it("is valid against the working-group schema constraints", () => {
    assertValidCard(buildServerCard("3.21.1"));
  });

  it("describes the live remote: the resource URI, our protocol versions, an OPTIONAL bearer", () => {
    const card = buildServerCard("3.21.1");
    const [remote] = card.remotes as Json[];
    assert.equal(remote.url, "https://mcp.scholarfeed.org/mcp");
    assert.equal(remote.type, "streamable-http");
    assert.ok(
      (remote.supportedProtocolVersions as string[]).includes("2025-06-18"),
    );
    const [auth] = remote.headers as Json[];
    assert.equal(auth.name, "Authorization");
    assert.equal(auth.isRequired, false); // anonymous use is allowed
    assert.equal(auth.isSecret, true);
  });

  it("uses the same registry name as server.json so card and registry entry join up", async () => {
    const { readFileSync } = await import("node:fs");
    const serverJson = JSON.parse(
      readFileSync(new URL("../../server.json", import.meta.url), "utf8"),
    ) as Json;
    const card = buildServerCard("3.21.1");
    assert.equal(card.name, serverJson.name);
    assert.equal(card.description, serverJson.description);
  });
});

describe("AI catalog document", () => {
  it("has the required members and exactly one of url|data on each entry", () => {
    const cat = buildAiCatalog() as {
      specVersion: string;
      entries: Json[];
      host: Json;
    };
    assert.equal(cat.specVersion, "0.9");
    assert.ok(typeof (cat.host as Json).displayName === "string");
    assert.equal(cat.entries.length, 1);
    const [e] = cat.entries;
    assert.equal(e.type, SERVER_CARD_MEDIA_TYPE);
    assert.equal(e.identifier, CATALOG_IDENTIFIER);
    assert.equal(Number("url" in e) + Number("data" in e), 1);
    assert.equal(e.url, "https://mcp.scholarfeed.org/mcp/server-card");
  });
});

describe("handleDiscovery (pure)", () => {
  it("returns null for anything that is not a discovery path", () => {
    for (const p of [
      "/",
      "/mcp",
      "/.well-known/oauth-protected-resource",
      "/nope",
    ]) {
      assert.equal(handleDiscovery("GET", p, {}, "1.2.3"), null, p);
    }
  });

  it("does NOT serve the files we have no capability behind", () => {
    for (const p of [
      "/.well-known/agent.json",
      "/.well-known/agent-card.json",
      "/.well-known/x402",
      "/.well-known/x402.json",
      "/.well-known/ai-plugin.json",
      "/.well-known/mcp.json",
      "/.well-known/mcp-server",
      "/.well-known/mcp/server-card.json",
      "/.well-known/oauth-authorization-server",
      "/mcp/server-card.json",
    ]) {
      assert.equal(handleDiscovery("GET", p, {}, "1.2.3"), null, p);
    }
  });

  it("serves the OpenAI domain token only when one is configured", () => {
    const path = "/.well-known/openai-apps-challenge";
    const saved = process.env.SF_OPENAI_APPS_CHALLENGE;
    try {
      delete process.env.SF_OPENAI_APPS_CHALLENGE;
      assert.equal(handleDiscovery("GET", path, {}, "1"), null);
      process.env.SF_OPENAI_APPS_CHALLENGE = "token-1";
      assert.equal(handleDiscovery("GET", path, {}, "1")?.body, "token-1");
    } finally {
      if (saved === undefined) delete process.env.SF_OPENAI_APPS_CHALLENGE;
      else process.env.SF_OPENAI_APPS_CHALLENGE = saved;
    }
  });

  it("serves glama.json only when a valid claim token is configured", () => {
    const saved = process.env.SF_GLAMA_CLAIM;
    try {
      delete process.env.SF_GLAMA_CLAIM;
      assert.equal(
        handleDiscovery("GET", "/.well-known/glama.json", {}, "1"),
        null,
      );
      process.env.SF_GLAMA_CLAIM = "not-a-token";
      assert.equal(
        handleDiscovery("GET", "/.well-known/glama.json", {}, "1"),
        null,
      );
      process.env.SF_GLAMA_CLAIM = "glama_claim_" + "a".repeat(32);
      const r = handleDiscovery("GET", "/.well-known/glama.json", {}, "1");
      assert.equal(r?.status, 200);
      assert.deepEqual(JSON.parse(r?.body ?? ""), {
        claim: "glama_claim_" + "a".repeat(32),
      });
    } finally {
      if (saved === undefined) delete process.env.SF_GLAMA_CLAIM;
      else process.env.SF_GLAMA_CLAIM = saved;
    }
  });
});

describe("over the wire (Express)", () => {
  let server: Server;
  let base: string;
  before(async () => {
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("serves the card with the spec's media type, open CORS, caching and an ETag", async () => {
    const res = await fetch(`${base}/mcp/server-card`, {
      headers: { Accept: SERVER_CARD_MEDIA_TYPE },
    });
    assert.equal(res.status, 200);
    assert.equal(mediaType(res), SERVER_CARD_MEDIA_TYPE);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("access-control-expose-headers"), "ETag");
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
    assert.ok(res.headers.get("etag"));
    assertValidCard((await res.json()) as Json);
  });

  it("answers If-None-Match with 304 and a changed tag with 200", async () => {
    const first = await fetch(`${base}/mcp/server-card`);
    const etag = first.headers.get("etag") as string;
    await first.arrayBuffer();
    const again = await fetch(`${base}/mcp/server-card`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(again.status, 304);
    await again.arrayBuffer();
    const stale = await fetch(`${base}/mcp/server-card`, {
      headers: { "If-None-Match": '"nope"' },
    });
    assert.equal(stale.status, 200);
  });

  it("HEAD returns headers and no body; OPTIONS preflight returns 204 with CORS", async () => {
    const head = await fetch(`${base}/mcp/server-card`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal((await head.text()).length, 0);
    const opt = await fetch(`${base}/mcp/server-card`, { method: "OPTIONS" });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("access-control-allow-methods"), "GET");
  });

  it("serves the AI catalog, robots.txt and llms.txt", async () => {
    const cat = await fetch(`${base}/.well-known/ai-catalog.json`);
    assert.equal(cat.status, 200);
    assert.equal(mediaType(cat), AI_CATALOG_MEDIA_TYPE);
    assert.equal(cat.headers.get("access-control-allow-origin"), "*");
    assert.equal(((await cat.json()) as Json).specVersion, "0.9");

    const robots = await fetch(`${base}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get("content-type") ?? "", /^text\/plain/);
    assert.match(await robots.text(), /^User-agent: \*\nAllow: \/\n$/);

    const llms = await fetch(`${base}/llms.txt`);
    assert.equal(llms.status, 200);
    const text = await llms.text();
    assert.match(text, /^# Scholar Feed MCP/);
    assert.match(
      text,
      /^.*https:\/\/mcp\.scholarfeed\.org\/mcp\/server-card.*$/m,
    );
  });

  it("leaves the protocol alone: GET /mcp is still 405 and the 404s stay 404", async () => {
    const get = await fetch(`${base}/mcp`, {
      headers: { Accept: "application/json" },
    });
    assert.equal(get.status, 405);
    await get.arrayBuffer();
    for (const p of [
      "/.well-known/agent-card.json",
      "/.well-known/x402",
      "/.well-known/mcp.json",
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 404, p);
      await r.arrayBuffer();
    }
  });
});

describe("over the wire (Workers entry mirrors Express)", () => {
  const env = {
    SF_MCP_ALLOWED_HOSTS: "mcp.scholarfeed.org",
    SF_MCP_RESOURCE_URI: "https://mcp.scholarfeed.org/mcp",
  } as never;

  it("serves the same card, and 304s on a matching ETag", async () => {
    const url = "https://mcp.scholarfeed.org/mcp/server-card";
    const res = await worker.fetch(new Request(url), env);
    assert.equal(res.status, 200);
    assert.equal(mediaType(res), SERVER_CARD_MEDIA_TYPE);
    assertValidCard((await res.json()) as Json);
    const etag = res.headers.get("etag") as string;
    const again = await worker.fetch(
      new Request(url, { headers: { "If-None-Match": etag } }),
      env,
    );
    assert.equal(again.status, 304);
  });

  it("serves robots.txt and the catalog", async () => {
    const robots = await worker.fetch(
      new Request("https://mcp.scholarfeed.org/robots.txt"),
      env,
    );
    assert.equal(robots.status, 200);
    const cat = await worker.fetch(
      new Request("https://mcp.scholarfeed.org/.well-known/ai-catalog.json"),
      env,
    );
    assert.equal(cat.status, 200);
  });
});

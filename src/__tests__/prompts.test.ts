/** The ready-made prompts, listed and filled in through a real client and server pair. */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPrompts } from "../prompts.js";
import { V4_TOOL_NAMES } from "../toolset.js";

const ARGS: Record<string, Record<string, string>> = {
  whats_new: { topic: "speculative decoding" },
  literature_review: { question: "does RLHF reduce calibration?" },
  explain_paper: { paper: "1706.03762" },
};

describe("prompts", () => {
  const server = new McpServer({ name: "test", version: "0" });
  const client = new Client({ name: "test", version: "0" });

  before(async () => {
    registerPrompts(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  });
  after(async () => {
    await client.close();
    await server.close();
  });

  it("lists each prompt with a title, a description and one required argument", async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(
      prompts.map((p) => p.name).sort(),
      Object.keys(ARGS).sort(),
    );
    for (const p of prompts) {
      assert.ok(p.title && p.description, p.name);
      assert.equal(p.arguments?.length, 1, p.name);
      assert.equal(p.arguments?.[0].required, true, p.name);
    }
  });

  it("puts what the person typed into the message and names no tool", async () => {
    for (const [name, args] of Object.entries(ARGS)) {
      const { messages } = await client.getPrompt({ name, arguments: args });
      assert.equal(messages.length, 1);
      assert.equal(messages[0].role, "user");
      const content = messages[0].content;
      assert.ok(content.type === "text");
      assert.ok(content.text.includes(Object.values(args)[0]), name);
      // A tool name would be wrong for whoever runs the other toolset.
      assert.doesNotMatch(content.text, /\w+_\w+|\w+\(/);
      for (const tool of V4_TOOL_NAMES)
        assert.ok(!content.text.includes(`${tool}(`));
    }
  });

  it("refuses a prompt with its argument missing", async () => {
    await assert.rejects(
      client.getPrompt({ name: "whats_new", arguments: {} }),
    );
  });
});

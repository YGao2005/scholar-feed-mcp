/**
 * Ready-made prompts a person can pick from the client's connector menu.
 *
 * Unlike tools, prompts are not loaded into the model's context until someone picks one, so they
 * do not count against the tool surface budget. The text names no tool: which tools exist depends
 * on the active toolset, and serverInstructions() already teaches the call shapes.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

function userMessage(text: string) {
  return {
    messages: [
      { role: "user" as const, content: { type: "text" as const, text } },
    ],
  };
}

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "whats_new",
    {
      title: "What's new on a topic",
      description: "The papers from the last few weeks worth reading, and why.",
      argsSchema: {
        topic: z
          .string()
          .min(1)
          .max(300)
          .describe("For example: long-context evaluation"),
      },
    },
    ({ topic }) =>
      userMessage(
        `Use Scholar Feed to find the most important papers from the last 30 days on this topic: ${topic}\n\n` +
          "Pick the five that matter most. For each one, say in two sentences what is new and why it matters, and link to it. " +
          "Check any number you quote against the paper's text.",
      ),
  );

  server.registerPrompt(
    "literature_review",
    {
      title: "Map the literature on a question",
      description:
        "The foundations, the newest work that builds on them, and what is still open.",
      argsSchema: {
        question: z
          .string()
          .min(1)
          .max(500)
          .describe("For example: does RLHF reduce calibration?"),
      },
    },
    ({ question }) =>
      userMessage(
        `Use Scholar Feed to map the literature on this question: ${question}\n\n` +
          "Start from the papers the field builds on, follow the citations to the newest work, and read the key papers before you answer. " +
          "Tell me what is agreed, where papers disagree, and what is still open, with a link for each claim.",
      ),
  );

  server.registerPrompt(
    "explain_paper",
    {
      title: "Explain a paper and what came after it",
      description:
        "What a paper shows, what it builds on, and the newer work that cites it.",
      argsSchema: {
        paper: z
          .string()
          .min(1)
          .max(300)
          .describe("An arXiv ID, link or title. For example: 1706.03762"),
      },
    },
    ({ paper }) =>
      userMessage(
        `Use Scholar Feed to read this paper: ${paper}\n\n` +
          "Explain what it shows and how strong the evidence is, name the earlier work it builds on, " +
          "and tell me which newer papers extend or contradict it. Link to each paper.",
      ),
  );
}

/**
 * Test helpers — a fake McpServer that captures tool registrations, and a
 * fetch stub for asserting outgoing requests. No external test dependencies;
 * this file is not a test itself (the runner only picks up *.test.ts).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type ToolHandler = (
  args: Record<string, unknown>,
) => Promise<ToolResult>;

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  [key: string]: unknown;
}

export interface CapturedTool {
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  handler: ToolHandler;
}

/**
 * A minimal McpServer double that records registerTool(name, def, handler).
 * Cast to McpServer so the real register functions accept it; at runtime only
 * registerTool is exercised.
 */
export function makeFakeServer(): {
  server: McpServer;
  tools: Map<string, CapturedTool>;
} {
  const tools = new Map<string, CapturedTool>();
  const fake = {
    registerTool(
      name: string,
      def: {
        title?: string;
        description: string;
        inputSchema: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
        annotations?: ToolAnnotations;
      },
      handler: ToolHandler,
    ): void {
      tools.set(name, {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        outputSchema: def.outputSchema,
        annotations: def.annotations,
        handler,
      });
    },
  };
  return { server: fake as unknown as McpServer, tools };
}

export interface CapturedRequest {
  url: string;
  init: RequestInit | undefined;
}

/**
 * Replace globalThis.fetch with a stub that records every request and returns
 * a canned response (or throws). Call restore() when done.
 */
export function stubFetch(opts?: {
  status?: number;
  json?: unknown;
  body?: string;
  throwError?: Error;
  /**
   * Per-request responder, for tools that make SEVERAL calls and need a different
   * answer to each (a stateful fake backend). When present it wins over
   * status/json/body, which answer every request identically.
   */
  respond?: (req: CapturedRequest) => {
    status?: number;
    json?: unknown;
    body?: string;
    headers?: Record<string, string>;
  };
}): { calls: CapturedRequest[]; restore: () => void } {
  const calls: CapturedRequest[] = [];
  const original = globalThis.fetch;
  const defaultStatus = opts?.status ?? 200;
  const defaultPayload =
    opts?.body ?? JSON.stringify(opts?.json ?? { ok: true });

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const req: CapturedRequest = { url: String(input), init };
    calls.push(req);
    if (opts?.throwError) throw opts.throwError;
    const routed = opts?.respond?.(req);
    const status = routed?.status ?? defaultStatus;
    const payload = routed
      ? (routed.body ?? JSON.stringify(routed.json ?? { ok: true }))
      : defaultPayload;
    // 204/205/304 are null-body statuses — the Response constructor rejects a
    // (even empty) string body there, so emit a null body to stub them faithfully.
    const nullBody = status === 204 || status === 205 || status === 304;
    return new Response(nullBody ? null : payload, {
      status,
      headers: {
        "content-type": "application/json",
        ...(routed?.headers ?? {}),
      },
    });
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** Read a header value off a captured request's plain-object headers. */
export function headerOf(
  req: CapturedRequest,
  name: string,
): string | undefined {
  const headers = (req.init?.headers ?? {}) as Record<string, string>;
  return headers[name];
}

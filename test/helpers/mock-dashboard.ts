// Mock Agentfy dashboard for bridge tests: a real HTTP server on
// 127.0.0.1:<random port> that records every request and answers from
// per-route handlers. Only synthetic tool names are used in tests.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  /** True when the client closed the connection before the reply was sent. */
  aborted: boolean;
}

export interface MockReply {
  status?: number;
  headers?: Record<string, string>;
  /** JSON body (serialized). */
  json?: unknown;
  /** Raw text body (wins over `json`). */
  text?: string;
  /** Catalogue only: answer 304 when the request's If-None-Match equals `"<etag>"`. */
  etag?: string;
  /** Wait before answering (aborts are recorded). */
  delayMs?: number;
}

export type Handler = (req: RecordedRequest) => MockReply | Promise<MockReply>;

const NOT_FOUND: MockReply = {
  status: 404,
  json: { success: false, error: "Not found" },
};

export class MockDashboard {
  readonly requests: RecordedRequest[] = [];
  identity: Handler = () => ({
    json: {
      success: true,
      data: {
        tenant: { id: 1 },
        user: { id: 2 },
        source: "api_key",
        device_allowlist: null,
      },
    },
  });
  catalogue: Handler = () => ({ json: { success: true, data: { tools: [] } } });
  invoke: Handler = () => ({ json: { success: true, data: { ok: true } } });
  /** Fallback for every other path. */
  other: Handler = () => NOT_FOUND;

  private constructor(private readonly server: http.Server) {}

  static async start(): Promise<MockDashboard> {
    const server = http.createServer();
    const mock = new MockDashboard(server);
    server.on("request", (req, res) => void mock.handle(req, res));
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return mock;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Requests to `path` (exact), in order. */
  requestsTo(path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.path === path);
  }

  /** `"METHOD /path"` of every request, in order. */
  log(): string[] {
    return this.requests.map((r) => `${r.method} ${r.path}`);
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rec: RecordedRequest = {
      method: req.method ?? "GET",
      path: (req.url ?? "/").split("?")[0] ?? "/",
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
      aborted: false,
    };
    this.requests.push(rec);
    res.on("close", () => {
      if (!res.writableFinished) rec.aborted = true;
    });

    let handler: Handler = this.other;
    if (rec.method === "GET" && rec.path === "/api/auth/mcp-me")
      handler = this.identity;
    else if (rec.method === "GET" && rec.path === "/api/mcp/tools")
      handler = this.catalogue;
    else if (rec.method === "POST" && rec.path.startsWith("/api/mcp/"))
      handler = this.invoke;

    let reply: MockReply;
    try {
      reply = await handler(rec);
    } catch (err) {
      reply = { status: 500, text: String(err) };
    }
    if (reply.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      if (res.destroyed || rec.aborted) {
        rec.aborted = true;
        return;
      }
    }

    const headers: Record<string, string> = { ...(reply.headers ?? {}) };
    if (reply.etag !== undefined) {
      headers.ETag = `"${reply.etag}"`;
      if (req.headers["if-none-match"] === `"${reply.etag}"`) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    let body = "";
    if (reply.text !== undefined) {
      body = reply.text;
      headers["Content-Type"] ??= "text/html; charset=utf-8";
    } else if (reply.json !== undefined) {
      body = JSON.stringify(reply.json);
      headers["Content-Type"] ??= "application/json; charset=utf-8";
    }
    res.writeHead(reply.status ?? 200, headers);
    res.end(body);
  }
}

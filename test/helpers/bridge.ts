// In-process bridge for tests: DashboardClient + Catalogue + MCP Server
// against a MockDashboard, with an SDK Client on an in-memory transport.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type ClientCapabilities,
  type ContentBlock,
  type ElicitRequest,
  ElicitRequestSchema,
  type ElicitResult,
  type JSONRPCMessage,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Catalogue, type CatalogueOptions } from "../../src/catalogue.js";
import type {
  ConfirmUploads,
  LocalFilesConfig,
  ToolFilters,
} from "../../src/config.js";
import { type BridgeCap, DashboardClient } from "../../src/http.js";
import type { InvokerTestHooks } from "../../src/invoke.js";
import { type BridgeServer, createServer } from "../../src/server.js";
import type { MockDashboard } from "./mock-dashboard.js";

export interface TestBridge {
  readonly client: DashboardClient;
  readonly catalogue: Catalogue;
  readonly server: BridgeServer;
  readonly mcp: Client;
  /** Every JSON-RPC message the server sent to the client, in order. */
  readonly received: JSONRPCMessage[];
  /** Elicitation requests the client received. */
  readonly elicitations: ElicitRequest["params"][];
  /** Number of `notifications/tools/list_changed` the client received. */
  listChanged(): number;
  /** `notifications/progress` params received so far. */
  progress(): Array<{
    progressToken: unknown;
    progress: number;
    total?: number;
  }>;
  close(): Promise<void>;
}

export interface TestBridgeOptions {
  caps?: BridgeCap[];
  filters?: ToolFilters;
  refreshS?: number;
  now?: () => number;
  random?: () => number;
  timers?: CatalogueOptions["timers"];
  timeoutFloorMs?: number;
  maxCallS?: number;
  localFiles?: LocalFilesConfig;
  confirmUploads?: ConfirmUploads;
  testing?: InvokerTestHooks;
  /** Client capabilities (e.g. `{ elicitation: {} }`). */
  clientCapabilities?: ClientCapabilities;
  /** Answers elicitation requests (only with an elicitation capability). */
  onElicit?: (
    params: ElicitRequest["params"],
  ) => ElicitResult | Promise<ElicitResult>;
  /** Protocol version the client requests in `initialize`. */
  protocolVersion?: string;
}

export const DEFAULT_TEST_CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-write-v1",
];

export async function startBridge(
  dash: MockDashboard,
  o: TestBridgeOptions = {},
): Promise<TestBridge> {
  const client = new DashboardClient({
    baseUrl: dash.url,
    apiKey: "test-key",
    caps: o.caps ?? DEFAULT_TEST_CAPS,
  });
  const catalogue = new Catalogue({
    client,
    bridgeCaps: client.caps,
    filters: o.filters,
    refreshS: o.refreshS,
    now: o.now,
    random: o.random,
    timers: o.timers,
  });
  await catalogue.load();
  const server = createServer({
    catalogue,
    client,
    timeoutFloorMs: o.timeoutFloorMs,
    maxCallS: o.maxCallS,
    localFiles: o.localFiles,
    confirmUploads: o.confirmUploads,
    testing: o.testing,
  });
  const mcp = new Client(
    { name: "test-client", version: "1.2.3" },
    { capabilities: o.clientCapabilities ?? {} },
  );
  let changed = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed++;
  });
  const elicitations: ElicitRequest["params"][] = [];
  if (o.clientCapabilities?.elicitation) {
    mcp.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitations.push(req.params);
      return o.onElicit
        ? o.onElicit(req.params)
        : { action: "accept", content: { confirm: true } };
    });
  }

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (o.protocolVersion) {
    // Rewrite the client's initialize request to ask for an older revision.
    const send = clientSide.send.bind(clientSide);
    clientSide.send = (message, options) => {
      if ("method" in message && message.method === "initialize") {
        const params = {
          ...message.params,
          protocolVersion: o.protocolVersion,
        };
        return send({ ...message, params } as JSONRPCMessage, options);
      }
      return send(message, options);
    };
  }
  await server.connect(serverSide);
  await mcp.connect(clientSide);

  // Record everything the server sends (after the client wired onmessage).
  const received: JSONRPCMessage[] = [];
  const onmessage = clientSide.onmessage;
  clientSide.onmessage = ((message: JSONRPCMessage, extra?: unknown) => {
    received.push(message);
    (onmessage as (m: JSONRPCMessage, e?: unknown) => void)?.call(
      clientSide,
      message,
      extra,
    );
  }) as typeof clientSide.onmessage;

  return {
    client,
    catalogue,
    server,
    mcp,
    received,
    elicitations,
    listChanged: () => changed,
    progress: () =>
      received
        .filter(
          (m): m is JSONRPCMessage & { method: string; params: never } =>
            "method" in m && m.method === "notifications/progress",
        )
        .map(
          (m) =>
            m.params as {
              progressToken: unknown;
              progress: number;
              total?: number;
            },
        ),
    close: async () => {
      catalogue.stop();
      await mcp.close();
      await server.close();
    },
  };
}

/** Polls `cond` until true (notifications are delivered asynchronously). */
export async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor: condition not met");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Lets pending notifications arrive, then returns. */
export function settle(ms = 30): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export const NO_FILTERS: ToolFilters = {
  includeTags: [],
  excludeTags: [],
  includeTools: [],
  excludeTools: [],
  readOnly: false,
};

export function filters(f: Partial<ToolFilters>): ToolFilters {
  return { ...NO_FILTERS, ...f };
}

/** The content blocks of a tools/call result. */
export function blocks(result: unknown): ContentBlock[] {
  const content = (result as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

/** The text of every text block of a tools/call result. */
export function texts(result: unknown): string[] {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        typeof b === "object" &&
        b !== null &&
        (b as { type?: unknown }).type === "text",
    )
    .map((b) => b.text);
}

// In-process bridge for tests: DashboardClient + Catalogue + MCP Server
// against a MockDashboard, with an SDK Client on an in-memory transport.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Catalogue, type CatalogueOptions } from "../../src/catalogue.js";
import type { ToolFilters } from "../../src/config.js";
import { type BridgeCap, DashboardClient } from "../../src/http.js";
import { createServer } from "../../src/server.js";
import type { MockDashboard } from "./mock-dashboard.js";

export interface TestBridge {
  readonly client: DashboardClient;
  readonly catalogue: Catalogue;
  readonly server: Server;
  readonly mcp: Client;
  /** Number of `notifications/tools/list_changed` the client received. */
  listChanged(): number;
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
  });
  const mcp = new Client({ name: "test-client", version: "1.2.3" });
  let changed = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed++;
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await mcp.connect(clientSide);
  return {
    client,
    catalogue,
    server,
    mcp,
    listChanged: () => changed,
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

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Catalogue } from "../src/catalogue.js";
import { parseArgs, resolveLocalFiles } from "../src/config.js";
import {
  BRIDGE_ID,
  BRIDGE_SESSION_ID,
  clientHeaderValue,
  computeBridgeCaps,
  DashboardClient,
  LEGACY_MODE,
  type BridgeCap,
  type WireMode,
} from "../src/http.js";
import { createServer } from "../src/server.js";
import { VERSION } from "../src/version.js";
import { legacyBody, v2Body, v2Tool } from "./helpers/catalogues.js";
import {
  MockDashboard,
  type RecordedRequest,
} from "./helpers/mock-dashboard.js";

const ALL_CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];
const V2: WireMode = {
  kind: "v2",
  invokePath: "/api/mcp/v2/invoke/",
  catalogHash: "abcdef0123456789",
};
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const BRIDGE_HEADERS = [
  "x-agentfy-bridge-caps",
  "x-agentfy-catalog",
  "x-agentfy-mcp-session",
  "x-agentfy-mcp-client",
  "if-none-match",
];

function present(r: RecordedRequest): string[] {
  return BRIDGE_HEADERS.filter((h) => r.headers[h] !== undefined);
}

describe("C1 headers per endpoint and mode", () => {
  let dash: MockDashboard;
  let client: DashboardClient;
  before(async () => {
    dash = await MockDashboard.start();
  });
  after(() => dash.close());
  beforeEach(() => {
    dash.requests.length = 0;
    client = new DashboardClient({
      baseUrl: dash.url,
      apiKey: "k-1",
      caps: ALL_CAPS,
    });
  });

  test("identity: key + bridge id only", async () => {
    await client.getIdentity();
    const [r] = dash.requestsTo("/api/auth/mcp-me");
    assert.ok(r);
    assert.equal(r.method, "GET");
    assert.equal(r.headers["x-api-key"], "k-1");
    assert.equal(r.headers["x-agentfy-bridge"], BRIDGE_ID);
    assert.equal(r.headers.accept, "application/json");
    assert.deepEqual(present(r), []);
  });

  test("catalogue: caps always; If-None-Match only with a held hash", async () => {
    await client.getCatalogue();
    await client.getCatalogue("abcdef0123456789");
    const [first, refresh] = dash.requestsTo("/api/mcp/tools");
    assert.ok(first && refresh);
    assert.equal(
      first.headers["x-agentfy-bridge-caps"],
      "wire-v2, content-v1, local-read-v1, local-write-v1",
    );
    assert.equal(first.headers["x-agentfy-bridge"], BRIDGE_ID);
    assert.deepEqual(present(first), ["x-agentfy-bridge-caps"]);
    assert.equal(refresh.headers["if-none-match"], '"abcdef0123456789"');
    assert.deepEqual(present(refresh), [
      "x-agentfy-bridge-caps",
      "if-none-match",
    ]);
  });

  test("legacy invoke: /api/mcp/invoke/<name>, no caps/session/client/catalog", async () => {
    client.setClientInfo({ name: "test-client", version: "1.0.0" });
    await client.invoke("tool_a", { device_id: "d-1" }, LEGACY_MODE);
    const [r] = dash.requestsTo("/api/mcp/invoke/tool_a");
    assert.ok(r);
    assert.equal(r.method, "POST");
    assert.equal(r.headers["x-api-key"], "k-1");
    assert.equal(r.headers["x-agentfy-bridge"], BRIDGE_ID);
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(r.headers.accept, "application/json");
    assert.deepEqual(present(r), []);
    assert.deepEqual(JSON.parse(r.body), { args: { device_id: "d-1" } });
  });

  test("v2 invoke: catalogue path + caps, catalog, session, client", async () => {
    await client.invoke("tool_a", {}, V2);
    client.setClientInfo({ name: "test-client", version: "1.0.0" });
    await client.invoke("tool_a", { x: 1 }, V2);
    const [before, afterInit] = dash.requestsTo("/api/mcp/v2/invoke/tool_a");
    assert.ok(before && afterInit);
    assert.deepEqual(present(before), [
      "x-agentfy-bridge-caps",
      "x-agentfy-catalog",
      "x-agentfy-mcp-session",
    ]);
    assert.equal(
      afterInit.headers["x-agentfy-bridge-caps"],
      "wire-v2, content-v1, local-read-v1, local-write-v1",
    );
    assert.equal(afterInit.headers["x-agentfy-catalog"], "abcdef0123456789");
    assert.equal(afterInit.headers["x-agentfy-mcp-session"], BRIDGE_SESSION_ID);
    assert.equal(
      afterInit.headers["x-agentfy-mcp-client"],
      "test-client/1.0.0",
    );
    assert.deepEqual(JSON.parse(afterInit.body), { args: { x: 1 } });
  });

  test("tool names are path-encoded", async () => {
    await client.invoke("a b/c", {}, LEGACY_MODE);
    assert.equal(dash.requests[0]?.path, "/api/mcp/invoke/a%20b%2Fc");
  });
});

test("X-Agentfy-Bridge is agentfy-mcp-server/<package version>", () => {
  assert.equal(BRIDGE_ID, `agentfy-mcp-server/${VERSION}`);
});

test("session id: one UUID per process, shared by every client", () => {
  assert.match(BRIDGE_SESSION_ID, UUID_RE);
  const a = new DashboardClient({
    baseUrl: "https://a.test",
    apiKey: "k",
    caps: ["wire-v2"],
  });
  const b = new DashboardClient({
    baseUrl: "https://b.test",
    apiKey: "k",
    caps: ["wire-v2"],
  });
  assert.equal(
    a.headersFor("invoke", { mode: V2 })["X-Agentfy-MCP-Session"],
    BRIDGE_SESSION_ID,
  );
  assert.equal(
    b.headersFor("invoke", { mode: V2 })["X-Agentfy-MCP-Session"],
    BRIDGE_SESSION_ID,
  );
});

test("client header is restricted to the dashboard's charset and 64 chars", () => {
  assert.equal(
    clientHeaderValue({ name: "claude-ai", version: "0.1.0" }),
    "claude-ai/0.1.0",
  );
  assert.equal(
    clientHeaderValue({ name: "Cursor (beta)\r\nX: y", version: "1" }),
    "Cursor _beta___X_ y/1",
  );
  assert.equal(
    clientHeaderValue({ name: "n".repeat(100), version: "1" })?.length,
    64,
  );
  assert.equal(
    clientHeaderValue({ name: "@scope/app", version: "2" }),
    "@scope/app/2",
  );
  assert.equal(clientHeaderValue(undefined), undefined);
  for (const v of [
    clientHeaderValue({ name: "名前", version: "1" }),
    clientHeaderValue({ name: "a;b", version: "1" }),
  ]) {
    assert.match(v ?? "", /^[A-Za-z0-9._@/ -]{1,64}$/);
  }
});

describe("caps reflect flags", () => {
  const env = {
    DASHBOARD_URL: "https://dash.example.test",
    DASHBOARD_API_KEY: "k",
  };
  const capsFor = (
    argv: string[],
    allowDir?: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): BridgeCap[] => {
    const r = parseArgs(
      allowDir ? [...argv, "--allow-dir", allowDir] : argv,
      { ...env, ...extraEnv },
      "/home/nobody",
    );
    if (r.kind !== "run") throw new Error("expected run");
    // Lexical only: no allow-dir → no filesystem call; a real tmp dir otherwise.
    const local = resolveLocalFiles(r.options, {
      home: "/home/nobody",
      platform: process.platform,
      env: {},
    });
    return computeBridgeCaps({
      noImages: r.options.noImages,
      localRead: local.allowRoots.length > 0,
      localWrite: local.downloadDir !== null,
    });
  };

  test("defaults: no --allow-dir → no local-read-v1", () => {
    assert.deepEqual(capsFor([]), ["wire-v2", "content-v1", "local-write-v1"]);
  });
  test("--no-images drops content-v1", () => {
    assert.deepEqual(capsFor(["--no-images"]), ["wire-v2", "local-write-v1"]);
  });
  test("--no-download drops local-write-v1", () => {
    assert.deepEqual(capsFor(["--no-download"]), ["wire-v2", "content-v1"]);
  });
  test("AGENTFY_NO_DOWNLOAD=1 (the Docker image) drops local-write-v1; =0 turns it back on", () => {
    assert.deepEqual(capsFor([], undefined, { AGENTFY_NO_DOWNLOAD: "1" }), [
      "wire-v2",
      "content-v1",
    ]);
    assert.deepEqual(
      capsFor([], undefined, {
        AGENTFY_NO_DOWNLOAD: "0",
        AGENTFY_DOWNLOAD_DIR: "/downloads",
      }),
      ["wire-v2", "content-v1", "local-write-v1"],
    );
  });
  test("an accepted --allow-dir adds local-read-v1", async () => {
    const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = realpathSync.native(
      mkdtempSync(join(tmpdir(), "agentfy-caps-")),
    );
    try {
      assert.deepEqual(capsFor([], dir), ALL_CAPS);
      assert.deepEqual(capsFor(["--no-images", "--no-download"], dir), [
        "wire-v2",
        "local-read-v1",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("X-Agentfy-MCP-Client after MCP initialize (server wiring)", () => {
  let dash: MockDashboard;
  before(async () => {
    dash = await MockDashboard.start();
  });
  after(() => dash.close());

  test("v2 invokes carry clientInfo name/version; legacy invokes never do", async () => {
    dash.catalogue = () => ({ json: v2Body([v2Tool("tool_a")]) });
    const dc = new DashboardClient({
      baseUrl: dash.url,
      apiKey: "k",
      caps: ["wire-v2", "content-v1"],
    });
    const catalogue = new Catalogue({ client: dc, bridgeCaps: dc.caps });
    await catalogue.load();
    const server = createServer({ catalogue, client: dc });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test-client", version: "1.2.3" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      await mcp.callTool({ name: "tool_a", arguments: { device_id: "d-1" } });
      const [v2] = dash.requestsTo("/api/mcp/v2/invoke/tool_a");
      assert.equal(v2?.headers["x-agentfy-mcp-client"], "test-client/1.2.3");
      assert.equal(v2?.headers["x-agentfy-mcp-session"], BRIDGE_SESSION_ID);

      dash.catalogue = () => ({ json: legacyBody([v2Tool("tool_a")]) });
      await catalogue.refresh("timer");
      // The first call after the switch is refused once (C1), unsent.
      const refused = await mcp.callTool({
        name: "tool_a",
        arguments: { device_id: "d-1" },
      });
      assert.equal(refused.isError, true);
      await mcp.callTool({ name: "tool_a", arguments: { device_id: "d-1" } });
      const [legacy] = dash.requestsTo("/api/mcp/invoke/tool_a");
      assert.ok(legacy);
      assert.deepEqual(present(legacy), []);
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  buildSnapshot,
  contractKey,
  isValidInvokePath,
  selectWireMode,
} from "../src/catalogue.js";
import { BRIDGE_SESSION_ID, type BridgeCap } from "../src/http.js";
import { NO_FILTERS } from "../src/schema.js";
import {
  downloadTool,
  legacyBody,
  legacyTool,
  uploadTool,
  v2Body,
  v2Tool,
  type WireTool,
} from "./helpers/catalogues.js";
import { startBridge, waitFor, type TestBridge } from "./helpers/bridge.js";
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

function wireOf(o: Record<string, unknown>): Record<string, unknown> {
  return {
    wire: {
      version: 2,
      caps: ["wire-v2"],
      catalog_hash: "0123456789abcdef",
      refresh_after_s: 600,
      invoke_path: "/api/mcp/v2/invoke/",
      ...o,
    },
  };
}

describe("C1 mode selection", () => {
  test("valid v2 wire → v2", () => {
    const r = selectWireMode(wireOf({}));
    assert.deepEqual(r.mode, {
      kind: "v2",
      invokePath: "/api/mcp/v2/invoke/",
      catalogHash: "0123456789abcdef",
    });
    assert.deepEqual(r.wireCaps, ["wire-v2"]);
    assert.equal(r.refreshAfterS, 600);
  });

  test("no wire / other versions → legacy", () => {
    for (const data of [
      {},
      wireOf({ version: 1 }),
      wireOf({ version: 3 }),
      wireOf({ version: "2" }),
      { wire: null },
    ]) {
      assert.equal(
        selectWireMode(data).mode.kind,
        "legacy",
        JSON.stringify(data),
      );
    }
  });

  test("invoke_path must match ^/api/mcp/[a-z0-9_/-]{1,64}/$", () => {
    const good = ["/api/mcp/v2/invoke/", "/api/mcp/v3/", "/api/mcp/a_b-c/d/"];
    const bad = [
      "/api/mcp/v2/invoke",
      "/api/mcp/",
      "/api/mcp//",
      "/api/devices/v2/",
      "/api/mcp/V2/invoke/",
      "/api/mcp/../x/",
      "/api/mcp/v2.1/",
      "https://elsewhere.test/api/mcp/v2/invoke/",
      "//elsewhere.test/api/mcp/v2/",
      "/api/mcp/v2/invoke/?x=1/",
      `/api/mcp/${"a".repeat(65)}/`,
      "",
      42,
      null,
    ];
    for (const p of good) {
      assert.equal(isValidInvokePath(p), true, String(p));
      assert.equal(
        selectWireMode(wireOf({ invoke_path: p })).mode.kind,
        "v2",
        String(p),
      );
    }
    for (const p of bad) {
      assert.equal(isValidInvokePath(p), false, String(p));
      assert.equal(
        selectWireMode(wireOf({ invoke_path: p })).mode.kind,
        "legacy",
        String(p),
      );
    }
    assert.equal(isValidInvokePath(`/api/mcp/${"a".repeat(64)}/`), true);
  });

  test("a missing or header-unsafe catalog_hash → legacy", () => {
    for (const h of [undefined, "", "a b", 'x"y', "abc\r\nX-Evil: 1", 12]) {
      assert.equal(
        selectWireMode(wireOf({ catalog_hash: h })).mode.kind,
        "legacy",
        String(h),
      );
    }
  });

  test("wire caps are sanitized; refresh_after_s is clamped to 60..3600", () => {
    const r = selectWireMode(
      wireOf({
        caps: [
          "wire-v2",
          "Content-V1",
          7,
          "content-v1",
          "content-v1",
          "x".repeat(40),
        ],
        refresh_after_s: 5,
      }),
    );
    assert.deepEqual(r.wireCaps, ["wire-v2", "content-v1"]);
    assert.equal(r.refreshAfterS, 60);
    assert.equal(
      selectWireMode(wireOf({ refresh_after_s: 1e9 })).refreshAfterS,
      3600,
    );
    assert.equal(
      selectWireMode(wireOf({ refresh_after_s: "x" })).refreshAfterS,
      600,
    );
  });

  test("legacy mode drops local-file tools; v2 keeps them", () => {
    const tools = [uploadTool(), downloadTool(), v2Tool("tool_a")];
    const legacy = buildSnapshot(legacyBody(tools), {
      bridgeCaps: ALL_CAPS,
      filters: NO_FILTERS,
      now: 0,
    });
    assert.deepEqual(
      legacy.tools.map((t) => t.name),
      ["tool_a"],
    );
    assert.equal(legacy.entries.get("demo_upload")?.kind, "unavailable");
    const v2 = buildSnapshot(v2Body(tools), {
      bridgeCaps: ALL_CAPS,
      filters: NO_FILTERS,
      now: 0,
    });
    assert.deepEqual(
      v2.tools.map((t) => t.name),
      ["demo_upload", "demo_download", "tool_a"],
    );
  });
});

describe("contractKey (stale-list comparison)", () => {
  const key = (body: unknown, name = "tool_a") =>
    contractKey(
      buildSnapshot(body, {
        bridgeCaps: ALL_CAPS,
        filters: NO_FILTERS,
        now: 0,
      }),
      name,
    );

  test("a hash-only change keeps the key", () => {
    assert.equal(
      key(v2Body([v2Tool("tool_a")], { hash: "1111111111111111" })),
      key(v2Body([v2Tool("tool_a")], { hash: "2222222222222222" })),
    );
  });

  test("changes to the tool entry, wire caps, invoke path or mode change the key", () => {
    const base = key(v2Body([v2Tool("tool_a")]));
    const variants: unknown[] = [
      v2Body([v2Tool("tool_a", { description: "changed" })]),
      v2Body([
        v2Tool("tool_a", { inputSchema: { type: "object", properties: {} } }),
      ]),
      v2Body([v2Tool("tool_a", { annotations: { readOnlyHint: true } })]),
      v2Body([v2Tool("tool_a")], { caps: ["wire-v2"] }),
      v2Body([v2Tool("tool_a")], { invokePath: "/api/mcp/v3/invoke/" }),
      legacyBody([v2Tool("tool_a")]),
      v2Body([]),
    ];
    for (const v of variants) assert.notEqual(key(v), base);
  });
});

describe("mode switches through the server", () => {
  let dash: MockDashboard;
  let bridge: TestBridge;
  let body: Record<string, unknown>;
  const tools: WireTool[] = [v2Tool("tool_a")];
  const call = () =>
    bridge.mcp.callTool({ name: "tool_a", arguments: { device_id: "d-1" } });
  const lastPost = (): RecordedRequest => {
    const posts = dash.requests.filter((r) => r.method === "POST");
    const r = posts[posts.length - 1];
    assert.ok(r);
    return r;
  };

  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: body });
  });
  after(() => dash.close());
  beforeEach(async () => {
    await bridge?.close();
    dash.requests.length = 0;
  });

  test("v1 → v2 after a refresh: list_changed, then the v2 path and headers", async () => {
    body = legacyBody(tools);
    bridge = await startBridge(dash);
    await call();
    assert.equal(lastPost().path, "/api/mcp/invoke/tool_a");
    assert.equal(lastPost().headers["x-agentfy-bridge-caps"], undefined);

    body = v2Body(tools, { hash: "aaaaaaaaaaaaaaaa" });
    const out = await bridge.catalogue.refresh();
    assert.equal(out.changed, true);
    await waitFor(() => bridge.listChanged() === 1);
    await call();
    const r = lastPost();
    assert.equal(r.path, "/api/mcp/v2/invoke/tool_a");
    assert.equal(r.headers["x-agentfy-catalog"], "aaaaaaaaaaaaaaaa");
    assert.equal(
      r.headers["x-agentfy-bridge-caps"],
      "wire-v2, content-v1, local-write-v1",
    );
    assert.equal(r.headers["x-agentfy-mcp-session"], BRIDGE_SESSION_ID);
    assert.equal(r.headers["x-agentfy-mcp-client"], "test-client/1.2.3");
  });

  test("v2 → v1 (kill switch): list_changed, then the legacy path without v2 headers", async () => {
    body = v2Body(tools, {
      hash: "bbbbbbbbbbbbbbbb",
      invokePath: "/api/mcp/v9/run/",
    });
    bridge = await startBridge(dash);
    await call();
    assert.equal(lastPost().path, "/api/mcp/v9/run/tool_a");

    body = legacyBody(tools);
    await bridge.catalogue.refresh();
    await waitFor(() => bridge.listChanged() === 1);
    await call();
    const r = lastPost();
    assert.equal(r.path, "/api/mcp/invoke/tool_a");
    for (const h of [
      "x-agentfy-bridge-caps",
      "x-agentfy-catalog",
      "x-agentfy-mcp-session",
      "x-agentfy-mcp-client",
    ]) {
      assert.equal(r.headers[h], undefined, h);
    }
  });

  test("an invalid invoke_path keeps the bridge in legacy mode", async () => {
    body = v2Body(tools, { invokePath: "/api/devices/x/" });
    bridge = await startBridge(dash);
    assert.equal(bridge.catalogue.mode.kind, "legacy");
    await call();
    assert.equal(lastPost().path, "/api/mcp/invoke/tool_a");
    assert.equal(lastPost().headers["x-agentfy-catalog"], undefined);
  });

  test("legacy tools/list carries derived annotations, v2 the wire ones", async () => {
    body = legacyBody([legacyTool("tool_a", { safety: "read" })]);
    bridge = await startBridge(dash);
    const legacy = await bridge.mcp.listTools();
    assert.equal(legacy.tools[0]?.annotations?.readOnlyHint, true);
    assert.equal(legacy.tools[0]?.title, "Tool A");

    body = v2Body([v2Tool("tool_a", { safety: "read" })]);
    await bridge.catalogue.refresh();
    const v2 = await bridge.mcp.listTools();
    assert.equal(
      v2.tools[0]?.annotations?.readOnlyHint,
      false,
      "wire annotations win in v2",
    );
    assert.equal(v2.tools[0]?.title, "tool_a title");
  });
});

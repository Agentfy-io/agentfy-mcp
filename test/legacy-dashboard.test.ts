import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { BRIDGE_ID } from "../src/http.js";
import {
  downloadTool,
  legacyBody,
  legacyTool,
  uploadTool,
} from "./helpers/catalogues.js";
import { startBridge, type TestBridge } from "./helpers/bridge.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";

// A dashboard that predates wire v2: no `wire`, no annotations, tags,
// titles or _meta; it ignores the bridge caps header.
describe("legacy (v1) dashboard", () => {
  let dash: MockDashboard;
  let bridge: TestBridge;

  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({
      json: legacyBody([
        legacyTool("tool_a", { safety: "read" }),
        legacyTool("tool_b", { safety: "input" }),
        legacyTool("tool_c", { safety: "destructive", scope: "tenant" }),
        legacyTool("tool_d", { safety: "unknown", scope: "admin" }),
        uploadTool(),
        downloadTool(),
      ]),
    });
    bridge = await startBridge(dash, {
      caps: ["wire-v2", "content-v1", "local-read-v1", "local-write-v1"],
    });
  });
  after(async () => {
    await bridge.close();
    await dash.close();
  });

  test("bridge stays in legacy mode", () => {
    assert.equal(bridge.catalogue.mode.kind, "legacy");
  });

  test("annotations are derived from safety; openWorldHint from scope", async () => {
    const { tools } = await bridge.mcp.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual(byName.get("tool_a")?.annotations, {
      title: "Tool A",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("tool_b")?.annotations, {
      title: "Tool B",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("tool_c")?.annotations, {
      title: "Tool C",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(byName.get("tool_d")?.annotations, {
      title: "Tool D",
      openWorldHint: false,
    });
    for (const t of tools) assert.equal(t._meta, undefined);
  });

  test("local-file tools are dropped even when the bridge has the caps", async () => {
    const { tools } = await bridge.mcp.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["tool_a", "tool_b", "tool_c", "tool_d"],
    );
    const r = await bridge.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d-1", local_path: "/x" },
    });
    assert.equal(r.isError, true);
    assert.equal(
      dash.requests.filter((q) => q.method === "POST").length,
      0,
      "nothing forwarded",
    );
  });

  test("one compact text block per call; legacy path and headers only", async () => {
    dash.invoke = () => ({
      json: { success: true, data: { action: "test", nested: { a: [1, 2] } } },
    });
    const r = await bridge.mcp.callTool({
      name: "tool_b",
      arguments: { device_id: "d-1" },
    });
    assert.deepEqual(r.content, [
      { type: "text", text: '{"action":"test","nested":{"a":[1,2]}}' },
    ]);
    assert.equal(r.isError, undefined);
    const [req] = dash.requestsTo("/api/mcp/invoke/tool_b");
    assert.ok(req);
    assert.equal(req.headers["x-agentfy-bridge"], BRIDGE_ID);
    for (const h of [
      "x-agentfy-bridge-caps",
      "x-agentfy-catalog",
      "x-agentfy-mcp-session",
      "x-agentfy-mcp-client",
    ]) {
      assert.equal(req.headers[h], undefined, h);
    }
    assert.deepEqual(JSON.parse(req.body), { args: { device_id: "d-1" } });
  });
});

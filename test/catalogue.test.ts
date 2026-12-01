import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  buildSnapshot,
  Catalogue,
  DEFAULT_REFRESH_S,
  MAX_INSTRUCTIONS_CHARS,
  type ToolLookup,
} from "../src/catalogue.js";
import type { ToolFilters } from "../src/config.js";
import { type BridgeCap, DashboardClient } from "../src/http.js";
import { hasVendorKeys, NO_FILTERS, stripVendorKeys } from "../src/schema.js";
import {
  deviceSchema,
  downloadTool,
  legacyBody,
  legacyTool,
  READ_SPEC,
  uploadTool,
  v2Body,
  v2Tool,
  WRITE_SPEC,
  type WireTool,
} from "./helpers/catalogues.js";
import {
  filters,
  settle,
  startBridge,
  waitFor,
  type TestBridge,
} from "./helpers/bridge.js";
import { loadFixture } from "./helpers/fixtures.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";

const ALL_CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];

function snap(
  body: unknown,
  caps: BridgeCap[] = ALL_CAPS,
  f: ToolFilters = NO_FILTERS,
) {
  return buildSnapshot(body, { bridgeCaps: caps, filters: f, now: 0 });
}

function lookup(
  body: unknown,
  name: string,
  caps: BridgeCap[] = ALL_CAPS,
): ToolLookup {
  return snap(body, caps).entries.get(name) ?? { kind: "unknown", name };
}

interface E1 {
  request: { headers: Record<string, string> };
  response: { body: unknown };
  expected_tools_list_names: string[];
  expected_no_keys_matching: string;
}

describe("E1 catalogue-v2 fixture", () => {
  let dash: MockDashboard;
  let bridge: TestBridge;
  const e1 = loadFixture<E1>("catalogue-v2.json");
  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: e1.response.body });
    bridge = await startBridge(dash, { caps: ALL_CAPS });
  });
  after(async () => {
    await bridge.close();
    await dash.close();
  });

  test("request carries the fixture's caps header", () => {
    const [r] = dash.requestsTo("/api/mcp/tools");
    assert.equal(
      r?.headers["x-agentfy-bridge-caps"],
      e1.request.headers["x-agentfy-bridge-caps"],
    );
  });

  test("tools/list names and no x-agentfy-* keys anywhere", async () => {
    const { tools } = await bridge.mcp.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      e1.expected_tools_list_names,
    );
    const re = new RegExp(e1.expected_no_keys_matching);
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          assert.ok(!re.test(k), `key ${k} must be stripped`);
          walk(x);
        }
      }
    };
    walk(tools);
  });

  test("served entries: title, annotations, stripped schema, specs", async () => {
    const { tools } = await bridge.mcp.listTools();
    const upload = tools.find((t) => t.name === "demo_upload");
    assert.equal(upload?.title, "Demo Upload");
    assert.deepEqual(upload?.annotations, {
      title: "Demo Upload",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(upload?.inputSchema.properties?.local_path, {
      type: "string",
      minLength: 1,
      maxLength: 4096,
      description: "local file",
    });
    assert.deepEqual(upload?.inputSchema.required, ["device_id", "local_path"]);

    const look = bridge.catalogue.lookup("demo_upload");
    assert.equal(look.kind, "listed");
    if (look.kind !== "listed") return;
    assert.equal(look.tool.localFiles.read?.prop, "local_path");
    assert.equal(look.tool.localFiles.read?.required, true);
    assert.equal(look.tool.localFiles.read?.spec.chunk_bytes, 65536);
    assert.equal(look.tool.timeoutMs, 30000);
    const dl = bridge.catalogue.lookup("demo_download");
    assert.equal(
      dl.kind === "listed" && dl.tool.localFiles.write?.prop,
      "save_as",
    );
    assert.equal(
      dl.kind === "listed" && dl.tool.localFiles.write?.required,
      false,
    );
    assert.equal(bridge.catalogue.snapshot.instructions, "test instructions");
    assert.deepEqual(bridge.catalogue.snapshot.wireCaps, ALL_CAPS);
  });
});

describe("stripping x-agentfy-* keys", () => {
  test("recursive through properties, items, arrays and combinators", () => {
    const schema = {
      type: "object",
      "x-agentfy-root": 1,
      properties: {
        a: {
          type: "array",
          items: {
            type: "object",
            "x-agentfy-deep": { y: 1 },
            properties: { b: { "x-agentfy-z": true, type: "string" } },
          },
        },
        c: {
          anyOf: [{ type: "string", "x-agentfy-one": 1 }, { type: "number" }],
        },
        d: { type: "string", "x-other-vendor": "kept" },
      },
    };
    const copy = structuredClone(schema);
    const out = stripVendorKeys(schema);
    assert.equal(hasVendorKeys(out), false);
    assert.deepEqual(out, {
      type: "object",
      properties: {
        a: {
          type: "array",
          items: { type: "object", properties: { b: { type: "string" } } },
        },
        c: { anyOf: [{ type: "string" }, { type: "number" }] },
        d: { type: "string", "x-other-vendor": "kept" },
      },
    });
    assert.deepEqual(schema, copy, "input not mutated");
  });

  test("a schema nested beyond the depth limit makes the tool unavailable", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 80; i++)
      deep = { type: "object", properties: { n: deep } };
    const l = lookup(
      v2Body([v2Tool("tool_a", { inputSchema: deep })]),
      "tool_a",
    );
    assert.equal(l.kind, "unavailable");
  });
});

describe("x-agentfy-local-file spec validation", () => {
  const bad: Array<[string, WireTool]> = [
    ["read v:2", uploadTool("demo_upload", { ...READ_SPEC, v: 2 })],
    [
      "unknown mode",
      uploadTool("demo_upload", { ...READ_SPEC, mode: "append" }),
    ],
    [
      "arg with capitals",
      uploadTool("demo_upload", { ...READ_SPEC, content_arg: "Data" }),
    ],
    [
      "arg too long",
      uploadTool("demo_upload", { ...READ_SPEC, name_arg: "a".repeat(33) }),
    ],
    [
      "missing sha256_arg",
      uploadTool("demo_upload", { ...READ_SPEC, sha256_arg: undefined }),
    ],
    [
      "chunk_bytes too small",
      uploadTool("demo_upload", { ...READ_SPEC, chunk_bytes: 65535 }),
    ],
    [
      "chunk_bytes too large",
      uploadTool("demo_upload", { ...READ_SPEC, chunk_bytes: 2097153 }),
    ],
    ["max_bytes 0", uploadTool("demo_upload", { ...READ_SPEC, max_bytes: 0 })],
    [
      "max_bytes fractional",
      uploadTool("demo_upload", { ...READ_SPEC, max_bytes: 1.5 }),
    ],
    ["spec not an object", uploadTool("demo_upload", "yes")],
    [
      "write offset_arg invalid",
      downloadTool("demo_upload", { ...WRITE_SPEC, offset_arg: "off-set" }),
    ],
    [
      "write max_bytes missing",
      downloadTool("demo_upload", { ...WRITE_SPEC, max_bytes: undefined }),
    ],
    [
      "two read properties",
      v2Tool("demo_upload", {
        inputSchema: deviceSchema({
          a: { type: "string", "x-agentfy-local-file": READ_SPEC },
          b: { type: "string", "x-agentfy-local-file": READ_SPEC },
        }),
      }),
    ],
    [
      "nested spec",
      v2Tool("demo_upload", {
        inputSchema: deviceSchema({
          list: {
            type: "array",
            items: { type: "string", "x-agentfy-local-file": READ_SPEC },
          },
        }),
      }),
    ],
    [
      "spec at the schema root",
      v2Tool("demo_upload", {
        inputSchema: { ...deviceSchema(), "x-agentfy-local-file": READ_SPEC },
      }),
    ],
  ];

  for (const [label, tool] of bad) {
    test(`${label} → tool dropped (bridge.protocol_error), others kept`, () => {
      const s = snap(v2Body([tool, v2Tool("tool_a")]));
      assert.deepEqual(
        s.tools.map((t) => t.name),
        ["tool_a"],
      );
      const l = s.entries.get("demo_upload");
      assert.equal(l?.kind, "unavailable");
      assert.equal(
        l?.kind === "unavailable" && l.code,
        "bridge.protocol_error",
      );
    });
  }

  test("one read and one write property in the same tool are fine", () => {
    const tool = v2Tool("tool_a", {
      inputSchema: deviceSchema({
        src: { type: "string", "x-agentfy-local-file": READ_SPEC },
        dst: { type: "string", "x-agentfy-local-file": WRITE_SPEC },
      }),
    });
    const l = lookup(v2Body([tool]), "tool_a");
    assert.equal(l.kind, "listed");
    assert.equal(l.kind === "listed" && l.tool.localFiles.read?.prop, "src");
    assert.equal(l.kind === "listed" && l.tool.localFiles.write?.prop, "dst");
  });

  test("tools whose bridge capability is missing are dropped with a specific code", () => {
    const body = v2Body([uploadTool(), downloadTool(), v2Tool("tool_a")]);
    const noRead = snap(body, ["wire-v2", "content-v1", "local-write-v1"]);
    assert.deepEqual(
      noRead.tools.map((t) => t.name),
      ["demo_download", "tool_a"],
    );
    const up = noRead.entries.get("demo_upload");
    assert.equal(
      up?.kind === "unavailable" && up.code,
      "bridge.local_read_disabled",
    );
    const noWrite = snap(body, ["wire-v2", "content-v1", "local-read-v1"]);
    const down = noWrite.entries.get("demo_download");
    assert.equal(
      down?.kind === "unavailable" && down.code,
      "bridge.downloads_disabled",
    );
  });
});

describe("tool entry validation and shaping", () => {
  test("invalid schemas, names and duplicates are dropped", () => {
    const s = snap(
      v2Body([
        v2Tool("tool_a"),
        v2Tool("tool_b", { inputSchema: { type: "string" } }),
        v2Tool("tool_c", {
          inputSchema: { type: "object", properties: { x: "nope" } },
        }),
        v2Tool("tool_d", { inputSchema: { type: "object", required: "x" } }),
        v2Tool("bad name!"),
        { name: 7 } as unknown as WireTool,
        v2Tool("tool_a", { description: "second copy" }),
      ]),
    );
    assert.deepEqual(
      s.tools.map((t) => t.name),
      ["tool_a"],
    );
    assert.equal(s.tools[0]?.description, "tool_a test tool");
    for (const n of ["tool_b", "tool_c", "tool_d"])
      assert.equal(s.entries.get(n)?.kind, "unavailable");
    assert.equal(s.entries.has("bad name!"), false);
  });

  test("title fallback and wire title", () => {
    const legacy = snap(legacyBody([legacyTool("tool_a")]));
    assert.equal(legacy.tools[0]?.title, "Tool A");
    const v2 = snap(
      v2Body([v2Tool("tool_a", { title: undefined }), v2Tool("tool_b")]),
    );
    assert.equal(v2.tools[0]?.title, "Tool A");
    assert.equal(v2.tools[1]?.title, "tool_b title");
  });

  test("wire annotations are sanitized; title fills annotations.title", () => {
    const s = snap(
      v2Body([
        v2Tool("tool_a", {
          annotations: {
            readOnlyHint: "yes",
            destructiveHint: true,
            extra: 1,
          } as unknown as WireTool,
        }),
      ]),
    );
    assert.deepEqual(s.tools[0]?.annotations, {
      title: "tool_a title",
      destructiveHint: true,
    });
  });

  test("v2 entries without annotations derive them from safety", () => {
    const s = snap(
      v2Body([v2Tool("tool_a", { annotations: undefined, safety: "read" })]),
    );
    assert.deepEqual(s.tools[0]?.annotations, {
      title: "tool_a title",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  test("_meta passes through on v2 only", () => {
    const meta = { "anthropic/alwaysLoad": true };
    assert.deepEqual(
      snap(v2Body([v2Tool("tool_a", { _meta: meta })])).tools[0]?.meta,
      meta,
    );
    assert.equal(
      snap(legacyBody([legacyTool("tool_a", { _meta: meta })])).tools[0]?.meta,
      undefined,
    );
  });

  test("instructions: control chars stripped, capped", () => {
    const s = snap(
      v2Body([v2Tool("tool_a")], {
        instructions: "line1\r\nline2\u0007\u001b[31m\t" + "z".repeat(5000),
      }),
    );
    assert.ok(s.instructions?.startsWith("line1\nline2[31m"));
    assert.equal(s.instructions?.length, MAX_INSTRUCTIONS_CHARS);
    assert.equal(
      snap(legacyBody([legacyTool("tool_a")])).instructions,
      undefined,
    );
  });

  test("unexpected bodies are rejected as a whole", () => {
    for (const body of [
      null,
      { success: false },
      { success: true, data: {} },
      { success: true, data: { tools: {} } },
    ]) {
      assert.throws(() => snap(body), /unexpected catalogue body/);
    }
  });
});

describe("filters", () => {
  const body = v2Body([
    v2Tool("tool_a", { tags: ["core", "input"] }),
    v2Tool("tool_b", { tags: ["screen"], annotations: { readOnlyHint: true } }),
    v2Tool("tool_c", { tags: ["admin"] }),
    v2Tool("tool_d", { tags: ["files"], annotations: { readOnlyHint: true } }),
  ]);
  const names = (f: Partial<ToolFilters>) =>
    snap(body, ALL_CAPS, filters(f)).tools.map((t) => t.name);

  test("--include-tags", () => {
    assert.deepEqual(names({ includeTags: ["core", "screen"] }), [
      "tool_a",
      "tool_b",
    ]);
  });
  test("--exclude-tags", () => {
    assert.deepEqual(names({ excludeTags: ["admin"] }), [
      "tool_a",
      "tool_b",
      "tool_d",
    ]);
  });
  test("--include-tools is a union with --include-tags", () => {
    assert.deepEqual(names({ includeTools: ["tool_c"] }), ["tool_c"]);
    assert.deepEqual(
      names({ includeTags: ["core"], includeTools: ["tool_d"] }),
      ["tool_a", "tool_d"],
    );
  });
  test("--exclude-tools wins over includes", () => {
    assert.deepEqual(
      names({ includeTags: ["core", "screen"], excludeTools: ["tool_a"] }),
      ["tool_b"],
    );
  });
  test("--read-only", () => {
    assert.deepEqual(names({ readOnly: true }), ["tool_b", "tool_d"]);
    assert.deepEqual(names({ readOnly: true, excludeTags: ["files"] }), [
      "tool_b",
    ]);
  });
  test("legacy entries are tagged with their scope", () => {
    const legacy = legacyBody([
      legacyTool("tool_a"),
      legacyTool("tool_b", { scope: "tenant" }),
    ]);
    const s = snap(legacy, ALL_CAPS, filters({ includeTags: ["tenant"] }));
    assert.deepEqual(
      s.tools.map((t) => t.name),
      ["tool_b"],
    );
  });

  test("a filtered tool is refused locally with [bridge.tool_filtered]", async () => {
    const dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: body });
    const bridge = await startBridge(dash, {
      filters: filters({ excludeTools: ["tool_c"] }),
    });
    try {
      const { tools } = await bridge.mcp.listTools();
      assert.ok(!tools.some((t) => t.name === "tool_c"));
      const r = await bridge.mcp.callTool({
        name: "tool_c",
        arguments: { device_id: "d-1" },
      });
      assert.equal(r.isError, true);
      assert.deepEqual(r.content, [
        {
          type: "text",
          text: '[bridge.tool_filtered] "tool_c" is disabled by this bridge\'s tool filters',
        },
      ]);
      assert.equal(dash.requests.filter((q) => q.method === "POST").length, 0);
    } finally {
      await bridge.close();
      await dash.close();
    }
  });
});

describe("refresh", () => {
  let dash: MockDashboard;
  let bridge: TestBridge;
  let clock: number;
  let tools: WireTool[];
  let hash: string | undefined;

  before(async () => {
    dash = await MockDashboard.start();
  });
  after(() => dash.close());
  beforeEach(async () => {
    await bridge?.close();
    dash.requests.length = 0;
    clock = 1_000_000;
    tools = [v2Tool("tool_a")];
    hash = undefined;
    dash.catalogue = () => {
      const body = v2Body(tools, hash ? { hash } : {});
      const h = (body.data as { wire: { catalog_hash: string } }).wire
        .catalog_hash;
      return { json: body, etag: h };
    };
    bridge = await startBridge(dash, { now: () => clock });
  });

  test("ETag 304 keeps the list and sends no list_changed", async () => {
    const before = bridge.catalogue.snapshot;
    const out = await bridge.catalogue.refresh();
    assert.equal(out.ok, true);
    assert.equal(out.notModified, true);
    assert.equal(out.changed, false);
    const [, second] = dash.requestsTo("/api/mcp/tools");
    assert.equal(
      second?.headers["if-none-match"],
      `"${before.mode.kind === "v2" ? before.mode.catalogHash : ""}"`,
    );
    assert.equal(bridge.catalogue.snapshot.fingerprint, before.fingerprint);
    await settle();
    assert.equal(bridge.listChanged(), 0);
  });

  test("hash change → tools/list_changed and the new list is served", async () => {
    tools = [v2Tool("tool_a"), v2Tool("tool_b")];
    const out = await bridge.catalogue.refresh();
    assert.equal(out.changed, true);
    await waitFor(() => bridge.listChanged() === 1);
    const { tools: listed } = await bridge.mcp.listTools();
    assert.deepEqual(
      listed.map((t) => t.name),
      ["tool_a", "tool_b"],
    );
  });

  test("a hash-only change also notifies", async () => {
    hash = "ffffffffffffffff";
    const out = await bridge.catalogue.refresh();
    assert.equal(out.changed, true);
    await waitFor(() => bridge.listChanged() === 1);
  });

  test("an identical list without ETag support does not notify", async () => {
    dash.catalogue = () => ({ json: v2Body(tools) });
    const out = await bridge.catalogue.refresh();
    assert.equal(out.ok, true);
    assert.equal(out.changed, false);
    await settle();
    assert.equal(bridge.listChanged(), 0);
  });

  test("a failed refresh keeps the old list", async () => {
    const before = bridge.catalogue.listTools();
    for (const reply of [
      () => ({
        status: 500,
        json: { success: false, error_code: "x.y", message: "boom" },
      }),
      () => ({ status: 502, text: "<html>bad gateway</html>" }),
      () => ({ json: { success: true, data: { nope: 1 } } }),
      () => ({ status: 401, json: { success: false, error: "unauthorized" } }),
    ]) {
      dash.catalogue = reply;
      const out = await bridge.catalogue.refresh();
      assert.equal(out.ok, false);
      assert.ok(out.error);
      assert.deepEqual(bridge.catalogue.listTools(), before);
    }
    await settle();
    assert.equal(bridge.listChanged(), 0);
  });

  test("concurrent refreshes share one request", async () => {
    const n = dash.requestsTo("/api/mcp/tools").length;
    await Promise.all([
      bridge.catalogue.refresh(),
      bridge.catalogue.refresh(),
      bridge.catalogue.refresh(),
    ]);
    assert.equal(dash.requestsTo("/api/mcp/tools").length, n + 1);
  });

  test("X-Agentfy-Catalog mismatch on an invoke response triggers a refresh", async () => {
    const current = bridge.catalogue.snapshot.mode;
    assert.equal(current.kind, "v2");
    const held = current.kind === "v2" ? current.catalogHash : "";
    dash.invoke = () => ({
      headers: { "X-Agentfy-Catalog": held },
      json: { success: true, data: 1 },
    });
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await settle();
    assert.equal(
      dash.requestsTo("/api/mcp/tools").length,
      1,
      "matching header: no refresh",
    );

    tools = [v2Tool("tool_a"), v2Tool("tool_b")];
    dash.invoke = () => ({
      headers: { "X-Agentfy-Catalog": "0123456789abcdef" },
      json: { success: true, data: 1 },
    });
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await waitFor(() => bridge.listChanged() === 1);
    assert.equal(dash.requestsTo("/api/mcp/tools").length, 2);

    // The same stale value again within 60 s does not refetch.
    const out = bridge.catalogue.observeResponse(
      new Headers({ "X-Agentfy-Catalog": "0123456789abcdef" }),
    );
    assert.equal(out, undefined);
  });

  test("404 mcp.tool_not_found refreshes at most once per 60 s", async () => {
    dash.invoke = () => ({
      status: 404,
      json: {
        success: false,
        error: "mcp.tool_not_found",
        error_code: "mcp.tool_not_found",
        message: "Unknown tool",
      },
    });
    const r1 = await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    assert.equal(r1.isError, true);
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await settle();
    assert.equal(
      dash.requestsTo("/api/mcp/tools").length,
      2,
      "one refresh for two 404s",
    );
    clock += 60_000;
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await settle();
    assert.equal(dash.requestsTo("/api/mcp/tools").length, 3);
  });

  test("a route-404 without error_code is a stale list, not tool_not_found", async () => {
    dash.invoke = () => ({
      status: 404,
      json: { success: false, error: "Not found" },
    });
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await settle();
    // C1: one stale-list refresh (304, unchanged) and one retried invoke.
    assert.equal(dash.requestsTo("/api/mcp/tools").length, 2);
    assert.equal(dash.requests.filter((r) => r.method === "POST").length, 2);

    // The tool_not_found throttle was not used up by the route-404.
    dash.invoke = () => ({
      status: 404,
      json: {
        success: false,
        error_code: "mcp.tool_not_found",
        message: "Unknown tool",
      },
    });
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d-1" },
    });
    await settle();
    assert.equal(dash.requestsTo("/api/mcp/tools").length, 3);
  });
});

describe("refresh timer", () => {
  interface Armed {
    fn: () => void;
    ms: number;
    cleared: boolean;
  }
  function fakeTimers() {
    const armed: Armed[] = [];
    return {
      armed,
      timers: {
        setTimeout: (fn: () => void, ms: number) => {
          const a = { fn, ms, cleared: false };
          armed.push(a);
          return a;
        },
        clearTimeout: (h: unknown) => {
          (h as Armed).cleared = true;
        },
      },
      live: () => armed.filter((a) => !a.cleared),
      /** Runs a timer the way the event loop would (a fired timer is no longer live). */
      fire: (a: Armed) => {
        a.cleared = true;
        a.fn();
      },
    };
  }

  async function catalogueWith(
    body: unknown,
    o: { refreshS?: number; random?: number } = {},
  ) {
    const dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: body });
    const ft = fakeTimers();
    const client = new DashboardClient({
      baseUrl: dash.url,
      apiKey: "k",
      caps: ALL_CAPS,
    });
    const cat = new Catalogue({
      client,
      bridgeCaps: ALL_CAPS,
      refreshS: o.refreshS,
      random: () => o.random ?? 0.5,
      timers: ft.timers,
    });
    await cat.load();
    return { dash, cat, ft };
  }

  test("not armed before start(); refresh_after_s with ±20 % jitter", async () => {
    for (const [random, factor] of [
      [0, 0.8],
      [0.5, 1],
      [0.999999, 1.2],
    ] as const) {
      const { dash, cat, ft } = await catalogueWith(
        v2Body([v2Tool("tool_a")], { refreshAfterS: 120 }),
        { random },
      );
      try {
        assert.equal(ft.live().length, 0);
        cat.start();
        assert.equal(ft.live().length, 1);
        assert.ok(
          Math.abs((ft.live()[0]?.ms ?? 0) - 120_000 * factor) < 1,
          `random ${random}`,
        );
      } finally {
        cat.stop();
        await dash.close();
      }
      assert.equal(ft.live().length, 0, "stop() clears the timer");
    }
  });

  test("legacy default, --catalog-refresh-s override, 0 disables", async () => {
    const cases: Array<[unknown, number | undefined, number | null]> = [
      [legacyBody([legacyTool("tool_a")]), undefined, DEFAULT_REFRESH_S * 1000],
      [v2Body([v2Tool("tool_a")], { refreshAfterS: 1 }), undefined, 60_000],
      [
        v2Body([v2Tool("tool_a")], { refreshAfterS: 99_999 }),
        undefined,
        3_600_000,
      ],
      [v2Body([v2Tool("tool_a")]), 45, 45_000],
      [v2Body([v2Tool("tool_a")]), 0, null],
    ];
    for (const [body, refreshS, expected] of cases) {
      const { dash, cat, ft } = await catalogueWith(body, { refreshS });
      try {
        cat.start();
        if (expected === null) assert.equal(ft.live().length, 0);
        else assert.equal(ft.live()[0]?.ms, expected);
      } finally {
        cat.stop();
        await dash.close();
      }
    }
  });

  test("firing refreshes and re-arms", async () => {
    const { dash, cat, ft } = await catalogueWith(
      v2Body([v2Tool("tool_a")], { refreshAfterS: 60 }),
    );
    try {
      cat.start();
      const first = ft.live()[0];
      assert.ok(first);
      ft.fire(first);
      await waitFor(() => dash.requestsTo("/api/mcp/tools").length === 2);
      await waitFor(() => ft.live().length === 1 && ft.live()[0] !== first);
    } finally {
      cat.stop();
      await dash.close();
    }
  });
});

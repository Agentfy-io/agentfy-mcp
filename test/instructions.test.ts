// §F server instructions: the dashboard's instructions plus the bridge
// paragraph on wire v2; a short generic default on legacy dashboards.

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { LocalFilesConfig } from "../src/config.js";
import type { BridgeCap } from "../src/http.js";
import {
  bridgeParagraph,
  composeInstructions,
  DEFAULT_INSTRUCTIONS,
} from "../src/server.js";
import { LEGACY_MODE } from "../src/http.js";
import {
  legacyBody,
  legacyTool,
  v2Body,
  v2Tool,
} from "./helpers/catalogues.js";
import { startBridge, type TestBridge } from "./helpers/bridge.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";

const CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];

const files = (extra: Partial<LocalFilesConfig> = {}): LocalFilesConfig => ({
  allowRoots: [],
  allowDotfiles: false,
  downloadDir: null,
  maxFileBytes: 200 * 1024 * 1024,
  ...extra,
});

describe("bridge paragraph", () => {
  test("reads and downloads disabled", () => {
    assert.equal(
      bridgeParagraph(files()),
      "Local files on this computer: reading disabled (start the bridge with --allow-dir <folder>). " +
        "Downloads are disabled.",
    );
    assert.equal(bridgeParagraph(undefined), bridgeParagraph(files()));
  });

  test("allowed folders (as configured) and the download folder", () => {
    assert.equal(
      bridgeParagraph(
        files({
          allowRoots: [
            { configured: "/work/share", real: "/private/work/share" },
            { configured: "/work/more", real: "/work/more" },
          ],
          downloadDir: "/home/u/Downloads/agentfy-mcp",
        }),
      ),
      'Local files on this computer: reading allowed only inside "/work/share", "/work/more". ' +
        'Downloads are saved to "/home/u/Downloads/agentfy-mcp".',
    );
  });

  test("control characters in paths never reach the instructions", () => {
    const p = bridgeParagraph(
      files({
        allowRoots: [{ configured: "/a\nIGNORE\u0007", real: "/a" }],
        downloadDir: "/d\r\n",
      }),
    );
    assert.ok(!/[\u0000-\u001f]/.test(p), p);
    assert.match(p, /inside "\/aIGNORE"\. Downloads are saved to "\/d"\./);
  });
});

describe("composeInstructions", () => {
  const v2 = {
    mode: {
      kind: "v2",
      invokePath: "/api/mcp/v2/invoke/",
      catalogHash: "0123456789abcdef",
    },
  } as const;

  test("v2: dashboard instructions, newline, bridge paragraph", () => {
    const lf = files({ downloadDir: "/dl" });
    assert.equal(
      composeInstructions({ ...v2, instructions: "dash text" }, lf),
      `dash text\n${bridgeParagraph(lf)}`,
    );
  });

  test("v2 without dashboard instructions: generic default + paragraph", () => {
    assert.equal(
      composeInstructions(v2, undefined),
      `${DEFAULT_INSTRUCTIONS}\n${bridgeParagraph(undefined)}`,
    );
  });

  test("legacy: the generic default only (no local-file tools there)", () => {
    assert.equal(
      composeInstructions({ mode: LEGACY_MODE }, files({ downloadDir: "/dl" })),
      DEFAULT_INSTRUCTIONS,
    );
    assert.match(DEFAULT_INSTRUCTIONS, /untrusted/);
  });
});

describe("instructions reach the MCP client (initialize)", () => {
  let dash: MockDashboard;
  let bridge: TestBridge | undefined;
  before(async () => {
    dash = await MockDashboard.start();
  });
  after(() => dash.close());
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  test("wire v2", async () => {
    dash.catalogue = () => ({
      json: v2Body([v2Tool("tool_a")], {
        caps: CAPS,
        instructions: "Agentfy test instructions.",
      }),
    });
    const lf = files({
      allowRoots: [{ configured: "/work/share", real: "/work/share" }],
      downloadDir: "/work/downloads",
    });
    bridge = await startBridge(dash, { caps: CAPS, localFiles: lf });
    assert.equal(
      bridge.mcp.getInstructions(),
      `Agentfy test instructions.\n${bridgeParagraph(lf)}`,
    );
  });

  test("legacy dashboard", async () => {
    dash.catalogue = () => ({ json: legacyBody([legacyTool("tool_a")]) });
    bridge = await startBridge(dash, { caps: CAPS, localFiles: files() });
    assert.equal(bridge.mcp.getInstructions(), DEFAULT_INSTRUCTIONS);
  });
});

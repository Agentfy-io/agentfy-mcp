// End to end through the real entry point (src/index.ts) over stdio: env
// configuration, identity check, catalogue, server instructions, one
// call, and exit when the client closes stdin.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bridgeParagraph } from "../src/server.js";
import { texts, waitFor } from "./helpers/bridge.js";
import {
  downloadTool,
  uploadTool,
  v2Body,
  v2Tool,
} from "./helpers/catalogues.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "src", "index.ts");
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function spawnBridge(env: Record<string, string>): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", ENTRY],
    cwd: ROOT,
    env: { MCP_LOG_LEVEL: "warn", ...env },
    stderr: "pipe",
  });
}

/** Closes the client; true when the bridge exited before the SDK's 2 s SIGTERM. */
async function closedPromptly(mcp: Client): Promise<boolean> {
  const started = Date.now();
  await mcp.close();
  return Date.now() - started < 1900;
}

describe("stdio end to end (src/index.ts)", () => {
  let dash: MockDashboard;
  let tmp: string;
  let downloads: string;

  before(async () => {
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-e2e-")),
    );
    downloads = path.join(tmp, "downloads");
    dash = await MockDashboard.start();
    dash.catalogue = () => ({
      json: v2Body(
        [v2Tool("tool_a"), v2Tool("tool_b"), uploadTool(), downloadTool()],
        {
          caps: ["wire-v2", "content-v1", "local-write-v1"],
          instructions: "Agentfy e2e instructions.",
        },
      ),
    });
    dash.invoke = (req) =>
      req.path.endsWith("/tool_b")
        ? { json: { success: true, data: { late: true } }, delayMs: 15_000 }
        : { json: { success: true, data: { ok: true } } };
  });
  after(async () => {
    await dash.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("connect, list, call, and exit on stdin close", async () => {
    dash.requests.length = 0;
    const transport = spawnBridge({
      DASHBOARD_URL: dash.url,
      DASHBOARD_API_KEY: "test-key",
      AGENTFY_DOWNLOAD_DIR: downloads,
    });
    let stderr = "";
    transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    const mcp = new Client({ name: "e2e-client", version: "9.8.7" });
    await mcp.connect(transport);

    try {
      const { tools } = await mcp.listTools();
      // No --allow-dir: the upload tool is not offered.
      assert.deepEqual(
        tools.map((t) => t.name),
        ["tool_a", "tool_b", "demo_download"],
      );
      assert.equal(
        mcp.getInstructions(),
        "Agentfy e2e instructions.\n" +
          bridgeParagraph({
            allowRoots: [],
            allowDotfiles: false,
            downloadDir: downloads,
            maxFileBytes: 0,
          }),
      );

      const r = await mcp.callTool({
        name: "tool_a",
        arguments: { device_id: "d-test" },
      });
      assert.deepEqual(texts(r), ['{"ok":true}']);
    } finally {
      assert.ok(await closedPromptly(mcp), "bridge exits when stdin ends");
    }

    assert.deepEqual(dash.log(), [
      "GET /api/auth/mcp-me",
      "GET /api/mcp/tools",
      "POST /api/mcp/v2/invoke/tool_a",
    ]);
    const [catalogue] = dash.requestsTo("/api/mcp/tools");
    assert.equal(
      catalogue?.headers["x-agentfy-bridge-caps"],
      "wire-v2, content-v1, local-write-v1",
    );
    const [invoke] = dash.requestsTo("/api/mcp/v2/invoke/tool_a");
    assert.equal(invoke?.headers["x-api-key"], "test-key");
    assert.equal(invoke?.headers["x-agentfy-mcp-client"], "e2e-client/9.8.7");
    assert.match(String(invoke?.headers["x-agentfy-mcp-session"]), UUID_RE);
    assert.ok(!fs.existsSync(downloads), "download folder not created");
    assert.ok(!stderr.includes("test-key"), "the API key is never logged");
  });

  test("a result over the stdio line limit is refused and the connection survives", async () => {
    // The SDK's stdio client closes the connection on a line > 10 MiB.
    const big = "x".repeat(11 * 1024 * 1024);
    const normal = dash.invoke;
    dash.invoke = (req) =>
      (JSON.parse(req.body) as { args?: { device_id?: string } }).args
        ?.device_id === "d-big"
        ? { json: { success: true, data: big } }
        : normal(req);
    const mcp = new Client({ name: "e2e-client", version: "9.8.7" });
    let closed = false;
    mcp.onclose = () => {
      closed = true;
    };
    await mcp.connect(
      spawnBridge({
        DASHBOARD_URL: dash.url,
        DASHBOARD_API_KEY: "test-key",
        AGENTFY_NO_DOWNLOAD: "1",
      }),
    );
    try {
      const r = await mcp.callTool({
        name: "tool_a",
        arguments: { device_id: "d-big" },
      });
      assert.equal(r.isError, true);
      assert.match(texts(r)[0] ?? "", /^\[bridge\.result_too_large\] /);
      const again = await mcp.callTool({
        name: "tool_a",
        arguments: { device_id: "d-test" },
      });
      assert.deepEqual(texts(again), ['{"ok":true}']);
      assert.equal(closed, false);
    } finally {
      dash.invoke = normal;
      await mcp.close();
    }
  });

  test("a call still in flight does not keep the bridge alive after stdin closes", async () => {
    dash.requests.length = 0;
    const mcp = new Client({ name: "e2e-client", version: "9.8.7" });
    await mcp.connect(
      spawnBridge({
        DASHBOARD_URL: dash.url,
        DASHBOARD_API_KEY: "test-key",
        AGENTFY_NO_DOWNLOAD: "1",
      }),
    );
    const pending = mcp
      .callTool({ name: "tool_b", arguments: { device_id: "d-test" } })
      .catch(() => undefined);
    await waitFor(
      () => dash.requestsTo("/api/mcp/v2/invoke/tool_b").length > 0,
      10_000,
    );

    assert.ok(await closedPromptly(mcp), "bridge exits when stdin ends");
    await pending;
    const [req] = dash.requestsTo("/api/mcp/v2/invoke/tool_b");
    await waitFor(() => req?.aborted === true, 5000);
  });
});

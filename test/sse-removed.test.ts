// 6.0.0 removed the SSE transport (it relayed the operator's API key on
// the network). The real CLI must refuse it with exit code 2 and the
// migration message, before touching the network or any credentials.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { SSE_REMOVED_MESSAGE } from "../src/config.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "src", "index.ts");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI from source (tsx) without any dashboard settings in env. */
function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const base = { ...process.env };
  for (const k of Object.keys(base)) {
    if (k.startsWith("DASHBOARD_") || k.startsWith("AGENTFY_")) delete base[k];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ENTRY, ...args], {
      cwd: ROOT,
      env: { ...base, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI did not exit: ${args.join(" ")}`));
    }, 20_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end();
  });
}

describe("SSE transport removed (CLI)", () => {
  for (const args of [
    ["--transport", "sse"],
    ["--transport=sse"],
    ["--transport", "sse", "--port", "3001"],
    ["--port", "3001"],
  ]) {
    test(`${args.join(" ")} exits 2 with the removal message`, async () => {
      // Credentials present: the refusal must not depend on them.
      const r = await runCli(args, {
        DASHBOARD_URL: "https://dashboard.invalid",
        DASHBOARD_API_KEY: "test-key",
      });
      assert.equal(r.code, 2, r.stderr);
      assert.ok(r.stderr.includes(SSE_REMOVED_MESSAGE), r.stderr);
      assert.equal(r.stdout, "", "nothing on the MCP channel");
    });
  }

  test("the message names the stdio / docker run -i replacement", () => {
    assert.match(SSE_REMOVED_MESSAGE, /removed in 6\.0\.0/);
    assert.match(
      SSE_REMOVED_MESSAGE,
      /docker run -i --rm -e DASHBOARD_URL -e DASHBOARD_API_KEY agentfy-mcp-server/,
    );
  });

  test("--transport stdio is still accepted (the next problem is the missing URL)", async () => {
    const r = await runCli(["--transport", "stdio"]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /DASHBOARD_URL \(or --dashboard-url\) must be set/);
    assert.ok(!r.stderr.includes(SSE_REMOVED_MESSAGE));
  });

  test("--help no longer offers SSE or a port", async () => {
    const r = await runCli(["--help"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /stdio transport only/);
    assert.ok(!/\bsse\b|--port/i.test(r.stdout), r.stdout);
  });
});

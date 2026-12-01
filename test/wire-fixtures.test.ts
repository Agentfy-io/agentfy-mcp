// Replays every canonical wire fixture (test/fixtures/wire-v2, spec
// Appendix E) through the mock dashboard: the bridge must send what the
// fixture's request half says and render what its expected half says.
// Every fixture file needs a scenario below, so a new fixture cannot be
// skipped silently.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { LocalFilesConfig } from "../src/config.js";
import type { BridgeCap } from "../src/http.js";
import { canonicalJSON } from "../src/utils/json.js";
import { startBridge, texts, type TestBridge } from "./helpers/bridge.js";
import {
  fixtureCatalogHash,
  loadFixture,
  syntheticBytes,
} from "./helpers/fixtures.js";
import {
  type MockReply,
  MockDashboard,
  type RecordedRequest,
} from "./helpers/mock-dashboard.js";
import { listDir, sha256 } from "./helpers/transfers.js";

const FIXTURE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "wire-v2",
);

/** The order the bridge sends them in (E1's request header). */
const ALL_CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];

const FILE_SIZE = 100000;

interface FixtureRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}

interface FixtureResponse {
  status: number;
  body: unknown;
}

interface SingleExchange {
  request: FixtureRequest;
  response: FixtureResponse;
  expected_mcp_result?: unknown;
  expected_requests?: string[];
}

interface CatalogueFixture extends SingleExchange {
  response: FixtureResponse & {
    body: { data: { wire: { catalog_hash: string } } };
  };
  expected_tools_list_names: string[];
  expected_no_keys_matching: string;
}

interface TransferFixture {
  invokes: Array<{
    body: { args: Record<string, unknown> };
    response: FixtureResponse;
  }>;
  expected_saved_file?: string;
  expected_first_text_prefix?: string;
}

const reply = (r: FixtureResponse): MockReply => ({
  status: r.status,
  json: r.body,
});

/** A call result in the fixtures' shape (`isError` only when set). */
function asFixtureResult(result: unknown): Record<string, unknown> {
  const r = result as { content?: unknown; isError?: unknown };
  return {
    content: r.content,
    ...(r.isError === true ? { isError: true } : {}),
  };
}

/** Asserts method, path, the listed headers and (when given) the JSON body. */
function assertRequest(
  actual: RecordedRequest | undefined,
  expected: FixtureRequest,
): void {
  assert.ok(actual, `expected ${expected.method} ${expected.path}`);
  assert.equal(actual.method, expected.method);
  assert.equal(actual.path, expected.path);
  for (const [name, value] of Object.entries(expected.headers ?? {})) {
    assert.equal(actual.headers[name.toLowerCase()], value, `header ${name}`);
  }
  if (expected.body !== undefined) {
    assert.deepEqual(JSON.parse(actual.body), expected.body);
  }
}

function invokesOf(dash: MockDashboard): RecordedRequest[] {
  return dash.requests.filter((r) => r.method === "POST");
}

/** Answers invokes with `replies` in order; extra calls fail the test. */
function scripted(
  replies: FixtureResponse[],
): (req: RecordedRequest) => MockReply {
  let i = 0;
  return () => {
    const next = replies[i++];
    return next
      ? reply(next)
      : { status: 500, text: "fixture replay: unexpected extra invoke" };
  };
}

describe("wire-v2 fixture replay", () => {
  const e1 = loadFixture<CatalogueFixture>("catalogue-v2.json");
  const hash = fixtureCatalogHash();
  let dash: MockDashboard;
  let bridge: TestBridge | undefined;
  let tmp: string;
  let root: string;
  let downloads: string;
  let home: string;

  beforeEach(async () => {
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-fixtures-")),
    );
    root = path.join(tmp, "allowed");
    downloads = path.join(tmp, "downloads");
    home = path.join(tmp, "home");
    fs.mkdirSync(root);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(root, "f.bin"), syntheticBytes(FILE_SIZE));
    dash = await MockDashboard.start();
    dash.catalogue = () => ({
      json: e1.response.body,
      etag: e1.response.body.data.wire.catalog_hash,
    });
  });
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    await dash.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const start = async (): Promise<TestBridge> => {
    const localFiles: LocalFilesConfig = {
      allowRoots: [{ configured: root, real: root }],
      allowDotfiles: false,
      downloadDir: downloads,
      maxFileBytes: 200 * 1024 * 1024,
    };
    bridge = await startBridge(dash, {
      caps: ALL_CAPS,
      localFiles,
      confirmUploads: "never",
      testing: { rootContext: { home, platform: process.platform, env: {} } },
    });
    return bridge;
  };

  /** One invoke answered by `fixture.response`, rendered as expected. */
  const single = (file: string) => async () => {
    const fx = loadFixture<SingleExchange>(file);
    dash.invoke = scripted([fx.response]);
    const b = await start();
    const name = fx.request.path.slice("/api/mcp/v2/invoke/".length);
    const args = (fx.request.body as { args: Record<string, unknown> }).args;
    const result = await b.mcp.callTool({ name, arguments: args });
    const sent = invokesOf(dash);
    assert.equal(sent.length, 1);
    assertRequest(sent[0], fx.request);
    assert.deepEqual(asFixtureResult(result), fx.expected_mcp_result);
  };

  const scenarios: Record<string, () => Promise<void>> = {
    "catalogue-v2.json": async () => {
      const b = await start();
      assertRequest(dash.requestsTo("/api/mcp/tools")[0], e1.request);
      const { tools } = await b.mcp.listTools();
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
    },

    "invoke-image.json": single("invoke-image.json"),

    "invoke-error-424.json": single("invoke-error-424.json"),

    "invoke-catalog-stale.json": async () => {
      const fx = loadFixture<SingleExchange>("invoke-catalog-stale.json");
      const e2 = loadFixture<SingleExchange>("invoke-image.json");
      const staleHash = fx.request.headers?.["x-agentfy-catalog"];
      assert.ok(staleHash);
      // The bridge starts with a list whose hash is the old one; the
      // refetch serves E1 unchanged apart from the hash.
      let fetches = 0;
      dash.catalogue = () => {
        const body = e1.response.body;
        if (fetches++ > 0) return { json: body, etag: hash };
        return {
          json: {
            ...body,
            data: {
              ...body.data,
              wire: { ...body.data.wire, catalog_hash: staleHash },
            },
          },
          etag: staleHash,
        };
      };
      dash.invoke = scripted([fx.response, e2.response]);
      const b = await start();
      const seen = dash.requests.length;
      const result = await b.mcp.callTool({
        name: "tool_a",
        arguments: (fx.request.body as { args: Record<string, unknown> }).args,
      });

      const sent = dash.requests.slice(seen);
      assertRequest(sent[0], fx.request);
      assert.deepEqual(
        sent.slice(1).map((r) => `${r.method} ${r.path}`),
        fx.expected_requests,
      );
      // The retry carries the refetched hash and the same body.
      assertRequest(sent[2], {
        ...fx.request,
        headers: { "x-agentfy-catalog": hash },
      });
      assert.deepEqual(asFixtureResult(result), e2.expected_mcp_result);
    },

    "invoke-upload-chunk.json": async () => {
      const fx = loadFixture<TransferFixture>("invoke-upload-chunk.json");
      const sha = sha256(syntheticBytes(FILE_SIZE));
      const uploadId = createHash("sha256")
        .update(`${sha}:${canonicalJSON({ device_id: "d-test" })}`)
        .digest("hex")
        .slice(0, 32);
      const expectedArgs = fx.invokes.map((inv) => ({
        ...inv.body.args,
        upload_id: uploadId,
      }));
      dash.invoke = scripted(fx.invokes.map((inv) => inv.response));
      const b = await start();
      const result = await b.mcp.callTool({
        name: "demo_upload",
        arguments: {
          device_id: "d-test",
          local_path: path.join(root, "f.bin"),
        },
      });

      const sent = invokesOf(dash);
      assert.deepEqual(
        sent.map((r) => JSON.parse(r.body)),
        expectedArgs.map((args) => ({ args })),
      );
      for (const r of sent) {
        assert.equal(r.path, "/api/mcp/v2/invoke/demo_upload");
        assert.equal(r.headers["x-agentfy-catalog"], hash);
        assert.ok(!r.body.includes(tmp), "no local path leaves the machine");
      }
      const last = fx.invokes.at(-1)?.response.body as {
        mcp: { content: unknown[] };
      };
      assert.deepEqual(asFixtureResult(result), {
        content: last.mcp.content,
      });
    },

    "invoke-download-chunk.json": async () => {
      const fx = loadFixture<TransferFixture>("invoke-download-chunk.json");
      dash.invoke = scripted(fx.invokes.map((inv) => inv.response));
      const b = await start();
      const first = fx.invokes[0]?.body.args ?? {};
      const result = await b.mcp.callTool({
        name: "demo_download",
        arguments: first,
      });

      const sent = invokesOf(dash);
      assert.deepEqual(
        sent.map((r) => JSON.parse(r.body)),
        fx.invokes.map((inv) => inv.body),
      );
      for (const r of sent) {
        assert.equal(r.path, "/api/mcp/v2/invoke/demo_download");
        assert.equal(r.headers["x-agentfy-catalog"], hash);
      }
      assert.equal(asFixtureResult(result).isError, undefined);
      const [text] = texts(result);
      assert.ok(fx.expected_first_text_prefix);
      assert.ok(text?.startsWith(fx.expected_first_text_prefix), text);
      assert.ok(fx.expected_saved_file);
      assert.deepEqual(listDir(downloads), [fx.expected_saved_file]);
      assert.deepEqual(
        fs.readFileSync(path.join(downloads, fx.expected_saved_file)),
        syntheticBytes(FILE_SIZE),
      );
    },
  };

  test("every fixture file has a replay scenario", () => {
    const files = fs
      .readdirSync(FIXTURE_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort();
    assert.deepEqual(files, Object.keys(scenarios).sort());
  });

  for (const [file, run] of Object.entries(scenarios)) {
    test(file, run);
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  test,
} from "node:test";
import type { LocalFilesConfig } from "../src/config.js";
import type { BridgeCap, RequestOptions } from "../src/http.js";
import {
  downloadTool,
  uploadTool,
  v2Body,
  v2Tool,
} from "./helpers/catalogues.js";
import {
  settle,
  startBridge,
  texts,
  type TestBridge,
  type TestBridgeOptions,
  waitFor,
} from "./helpers/bridge.js";
import { syntheticBytes } from "./helpers/fixtures.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";
import { DownloadSource, listDir, UploadSink } from "./helpers/transfers.js";

const CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];

let dash: MockDashboard;
let bridge: TestBridge | undefined;
let tmp: string;
let root: string;
let dl: string;
let tools = [
  v2Tool("tool_a", { timeout_ms: 35000 }),
  uploadTool(),
  downloadTool(),
];

before(async () => {
  dash = await MockDashboard.start();
  dash.catalogue = () => ({ json: v2Body(tools, { caps: CAPS }) });
});
after(() => dash.close());
beforeEach(() => {
  tmp = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-time-")),
  );
  root = path.join(tmp, "allowed");
  dl = path.join(tmp, "dl");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "f.bin"), syntheticBytes(300000));
  dash.requests.length = 0;
  tools = [
    v2Tool("tool_a", { timeout_ms: 35000 }),
    uploadTool(),
    downloadTool(),
  ];
});
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function localFiles(): LocalFilesConfig {
  return {
    allowRoots: [{ configured: root, real: root }],
    allowDotfiles: false,
    downloadDir: dl,
    maxFileBytes: 200 * 1024 * 1024,
  };
}

async function start(o: TestBridgeOptions = {}): Promise<TestBridge> {
  bridge = await startBridge(dash, {
    caps: CAPS,
    localFiles: localFiles(),
    confirmUploads: "never",
    ...o,
    testing: {
      rootContext: {
        home: path.join(tmp, "home"),
        platform: process.platform,
        env: {},
      },
      ...o.testing,
    },
  });
  return bridge;
}

/** Records the per-request options the invoker passes to the client. */
function recordInvokeOptions(b: TestBridge): RequestOptions[] {
  const seen: RequestOptions[] = [];
  const original = b.client.invoke.bind(b.client);
  b.client.invoke = (name, args, mode, opts) => {
    seen.push(opts ?? {});
    return original(name, args, mode, opts);
  };
  return seen;
}

describe("per-call HTTP timeouts", () => {
  test("from the wire timeout_ms (+5 s); unknown tools use 30 s + 5 s", async () => {
    const b = await start();
    const seen = recordInvokeOptions(b);
    await b.mcp.callTool({ name: "tool_a", arguments: { device_id: "d" } });
    await b.mcp.callTool({ name: "not_listed", arguments: {} });
    assert.deepEqual(
      seen.map((o) => o.timeoutMs),
      [40000, 35000],
    );
  });

  test("AGENTFY_TIMEOUT_MS is a floor; the result is clamped to 120 s", async () => {
    tools = [
      v2Tool("tool_a", { timeout_ms: 35000 }),
      v2Tool("tool_b", { timeout_ms: 500000 }),
    ];
    const b = await start({ timeoutFloorMs: 60000 });
    const seen = recordInvokeOptions(b);
    await b.mcp.callTool({ name: "tool_a", arguments: { device_id: "d" } });
    await b.mcp.callTool({ name: "tool_b", arguments: { device_id: "d" } });
    assert.deepEqual(
      seen.map((o) => o.timeoutMs),
      [60000, 120000],
    );
  });

  test("a timeout renders [bridge.timeout] and the dashboard sees the socket close", async () => {
    dash.invoke = () => ({ delayMs: 1500, json: { success: true, data: 1 } });
    const b = await start({ testing: { timeoutMs: () => 200 } });
    const r = await b.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d" },
    });
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [
      '[bridge.timeout] "tool_a" exceeded 1 s. The action may still have completed on the device — look at the screen before retrying.',
    ]);
    await waitFor(() =>
      dash.requests.some((q) => q.method === "POST" && q.aborted),
    );
  });
});

describe("cancellation", () => {
  test("client cancellation aborts the dashboard request (socket closed)", async () => {
    dash.invoke = () => ({ delayMs: 3000, json: { success: true, data: 1 } });
    const b = await start();
    const ctl = new AbortController();
    const pending = b.mcp
      .callTool({ name: "tool_a", arguments: { device_id: "d" } }, undefined, {
        signal: ctl.signal,
      })
      .then(
        () => "resolved",
        () => "rejected",
      );
    await waitFor(() => dash.requests.some((q) => q.method === "POST"));
    ctl.abort();
    assert.equal(await pending, "rejected");
    await waitFor(
      () => dash.requests.some((q) => q.method === "POST" && q.aborted),
      2000,
    );
  });

  test("a cancelled upload stops between chunks", async () => {
    const sink = new UploadSink();
    dash.invoke = (req) => {
      const reply = sink.handler(req);
      return { ...reply, delayMs: 150 };
    };
    const b = await start();
    const ctl = new AbortController();
    const pending = b.mcp
      .callTool(
        {
          name: "demo_upload",
          arguments: { device_id: "d", local_path: "f.bin" },
        },
        undefined,
        { signal: ctl.signal },
      )
      .catch(() => undefined);
    await waitFor(() => sink.calls.length === 1);
    ctl.abort();
    await pending;
    await settle(400);
    assert.ok(
      sink.calls.length <= 2,
      `stopped after ${sink.calls.length} chunks`,
    );
    assert.equal(sink.completed.size, 0);
  });
});

describe("progress notifications", () => {
  test("only with a progressToken", async () => {
    dash.invoke = () => ({ delayMs: 120, json: { success: true, data: 1 } });
    const b = await start({ testing: { progressIntervalMs: 20 } });
    await b.mcp.callTool({ name: "tool_a", arguments: { device_id: "d" } });
    await settle();
    assert.equal(b.progress().length, 0);
  });

  test("plain calls: {progress: elapsed_ms} heartbeats, strictly increasing, no total", async () => {
    dash.invoke = () => ({ delayMs: 200, json: { success: true, data: 1 } });
    const b = await start({ testing: { progressIntervalMs: 25 } });
    const seen: number[] = [];
    await b.mcp.callTool(
      { name: "tool_a", arguments: { device_id: "d" } },
      undefined,
      { onprogress: (p) => void seen.push(p.progress) },
    );
    const sent = b.progress();
    assert.ok(sent.length >= 3, `got ${sent.length} heartbeats`);
    for (let i = 1; i < sent.length; i++) {
      assert.ok((sent[i]?.progress ?? 0) > (sent[i - 1]?.progress ?? 0));
    }
    for (const p of sent) assert.equal(p.total, undefined);
    assert.deepEqual(
      seen,
      sent.map((p) => p.progress),
    );
    // No heartbeat after the call returned.
    const n = sent.length;
    await settle(100);
    assert.equal(b.progress().length, n);
  });

  test("transfers: {progress: bytes, total: size} after every chunk, no heartbeats", async () => {
    const sink = new UploadSink();
    dash.invoke = (req) => ({ ...sink.handler(req), delayMs: 60 });
    const b = await start({ testing: { progressIntervalMs: 10 } });
    await b.mcp.callTool(
      {
        name: "demo_upload",
        arguments: { device_id: "d", local_path: "f.bin" },
      },
      undefined,
      { onprogress: () => undefined },
    );
    assert.deepEqual(
      b.progress().map((p) => [p.progress, p.total]),
      [
        [65536, 300000],
        [131072, 300000],
        [196608, 300000],
        [262144, 300000],
        [300000, 300000],
      ],
    );

    b.received.length = 0;
    const source = new DownloadSource(syntheticBytes(100000));
    dash.invoke = (req) => ({ ...source.handler(req), delayMs: 60 });
    await b.mcp.callTool(
      { name: "demo_download", arguments: { device_id: "d", path: "f.bin" } },
      undefined,
      { onprogress: () => undefined },
    );
    assert.deepEqual(
      b.progress().map((p) => [p.progress, p.total]),
      [
        [65536, 100000],
        [100000, 100000],
      ],
    );
  });
});

describe("--max-call-s", () => {
  // A fake monotonic clock: every dashboard reply takes 1000 ms.
  let clock = 0;
  const now = () => clock;

  test("pauses a slow upload with the resumable text; the next call finishes it", async () => {
    clock = 0;
    const sink = new UploadSink();
    dash.invoke = (req) => {
      clock += 1000;
      return sink.handler(req);
    };
    const b = await start({ maxCallS: 2.5, testing: { now } });
    const call = () =>
      b.mcp.callTool({
        name: "demo_upload",
        arguments: { device_id: "d", local_path: "f.bin" },
      });
    const r = await call();
    assert.equal(r.isError, undefined);
    assert.deepEqual(texts(r), [
      "Transferred 131072 of 300000 bytes; paused to stay within the client's time limit. Call demo_upload again with the same arguments to continue.",
    ]);
    assert.equal(sink.calls.length, 2);

    // Each repeated call: offset 0 is answered with the staged offset
    // (1 s), one more chunk fits (1 s), then 2 s + 1.5 × 1 s > 2.5 s.
    for (const [paused, offsets] of [
      [196608, [0, 131072]],
      [262144, [0, 196608]],
    ] as const) {
      sink.calls.length = 0;
      clock = 0;
      const again = await call();
      assert.match(
        texts(again)[0] ?? "",
        new RegExp(`^Transferred ${paused} of 300000 bytes; paused`),
      );
      assert.deepEqual(
        sink.calls.map((c) => c.offset),
        offsets,
      );
    }
    sink.calls.length = 0;
    const done = await call();
    assert.match(texts(done)[0] ?? "", /^Uploaded f\.bin /);
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [0, 262144],
    );
    assert.deepEqual(sink.completed.get("f.bin"), syntheticBytes(300000));
  });

  test("time spent in the confirmation prompt does not count", async () => {
    clock = 0;
    const sink = new UploadSink();
    dash.invoke = (req) => {
      clock += 1000;
      return sink.handler(req);
    };
    const b = await start({
      maxCallS: 2.5,
      confirmUploads: "auto",
      clientCapabilities: { elicitation: {} },
      onElicit: () => {
        clock += 60_000; // the user took a minute to answer
        return { action: "accept", content: { confirm: true } };
      },
      testing: { now },
    });
    const r = await b.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d", local_path: "f.bin" },
    });
    assert.match(
      texts(r)[0] ?? "",
      /^Transferred 131072 of 300000 bytes; paused/,
    );
  });

  test("pauses a slow download (part kept) and the next call resumes", async () => {
    clock = 0;
    const source = new DownloadSource(syntheticBytes(300000));
    dash.invoke = (req) => {
      clock += 1000;
      return source.handler(req);
    };
    const b = await start({ maxCallS: 2.5, testing: { now } });
    const call = () =>
      b.mcp.callTool({
        name: "demo_download",
        arguments: { device_id: "d", path: "f.bin" },
      });
    const r = await call();
    assert.deepEqual(texts(r), [
      "Saved 131072 of 300000 bytes so far; paused to stay within the client's time limit. Call demo_download again with the same arguments to continue.",
    ]);
    assert.equal(listDir(dl).length, 2, "part + sidecar kept");
    source.calls.length = 0;
    await call();
    const r3 = await call();
    assert.match(
      texts(r3)[0] ?? "",
      /^Saved f\.bin\.bin \(300000 bytes, sha256 /,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(dl, "f.bin.bin")),
      syntheticBytes(300000),
    );
  });
});

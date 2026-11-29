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
  RESUME_OFFSET_TTL_MS,
  RESUME_OFFSETS_MAX,
  ResumeOffsets,
} from "../src/invoke.js";
import {
  downloadTool,
  READ_SPEC,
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

  test("pauses a slow upload with the resumable text; the next call continues at the acknowledged offset", async () => {
    clock = 0;
    const sink = new UploadSink();
    dash.invoke = (req) => {
      clock += 1000;
      return sink.handler(req);
    };
    // 3 s budget, 1 s per chunk: after one chunk 1 s + 1.5 × 1 s ≤ 3 s,
    // after two 2 s + 1.5 × 1 s > 3 s.
    const b = await start({ maxCallS: 3, testing: { now } });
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
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [0, 65536],
    );

    // The repeated call starts at the offset the dashboard acknowledged:
    // no chunk 0 is re-sent to learn it.
    sink.calls.length = 0;
    const again = await call();
    assert.match(
      texts(again)[0] ?? "",
      /^Transferred 262144 of 300000 bytes; paused/,
    );
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [131072, 196608],
    );
    sink.calls.length = 0;
    const done = await call();
    assert.match(texts(done)[0] ?? "", /^Uploaded f\.bin /);
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [262144],
    );
    assert.deepEqual(sink.completed.get("f.bin"), syntheticBytes(300000));
  });

  test("time spent in the confirmation prompt counts: one chunk, then paused", async () => {
    // The client's request timer keeps running while the user reads the
    // prompt, so the budget counts from the arrival of the tools/call.
    clock = 0;
    const sink = new UploadSink();
    dash.invoke = (req) => {
      clock += 1000;
      return sink.handler(req);
    };
    const b = await start({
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
    assert.equal(b.elicitations.length, 1);
    // The default 45 s budget is spent, but the first chunk still goes out.
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [0],
    );
    assert.deepEqual(texts(r), [
      "Transferred 65536 of 300000 bytes; paused to stay within the client's time limit. Call demo_upload again with the same arguments to continue.",
    ]);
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

describe("upload resume across calls (C3.1)", () => {
  // The mock dashboard advances this fake monotonic clock per reply.
  let clock = 0;
  const now = () => clock;
  let sink: UploadSink;
  const call = (b: TestBridge) =>
    b.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d", local_path: "f.bin" },
    });
  const offsets = () => sink.calls.map((c) => c.offset);
  const pausedAt = (r: unknown): number => {
    const m = /^Transferred (\d+) of \d+ bytes; paused/.exec(texts(r)[0] ?? "");
    assert.ok(m, texts(r)[0]);
    return Number(m[1]);
  };

  beforeEach(() => {
    clock = 0;
    sink = new UploadSink();
    // One chunk exchange takes 4.5 s of a 10 s budget (> 40 %).
    dash.invoke = (req) => {
      clock += 4500;
      return sink.handler(req);
    };
  });

  test("every repeated call adds at least one chunk and the upload completes", async () => {
    // Regression: a repeated call re-sent chunk 0 to learn the staged
    // offset, then paused before sending new bytes, on every call.
    const CHUNK = 2_097_152;
    const size = 9 * 1024 * 1024;
    tools = [uploadTool("demo_upload", { ...READ_SPEC, chunk_bytes: CHUNK })];
    fs.writeFileSync(path.join(root, "f.bin"), syntheticBytes(size));
    const b = await start({ maxCallS: 10, testing: { now } });
    const staged = () => [...sink.staged.values()][0]?.length ?? 0;
    for (let i = 1; i <= 4; i++) {
      sink.calls.length = 0;
      const r = await call(b);
      assert.equal(pausedAt(r), i * CHUNK, `call ${i}`);
      assert.equal(staged(), i * CHUNK, `call ${i} staged`);
      assert.deepEqual(offsets(), [(i - 1) * CHUNK], `call ${i} offsets`);
    }
    sink.calls.length = 0;
    const done = await call(b);
    assert.match(texts(done)[0] ?? "", /^Uploaded f\.bin /);
    assert.deepEqual(offsets(), [4 * CHUNK]);
    assert.deepEqual(sink.completed.get("f.bin"), syntheticBytes(size));
  });

  test("a fresh bridge process probes once, then still sends one new chunk", async () => {
    const first = await start({ maxCallS: 10, testing: { now } });
    assert.equal(pausedAt(await call(first)), 65536);
    assert.equal(pausedAt(await call(first)), 131072);
    await first.close();
    bridge = undefined;

    const fresh = await start({ maxCallS: 10, testing: { now } });
    sink.calls.length = 0;
    const r = await call(fresh);
    // Offset 0 is answered with the staged 131072 (no bytes accepted, so
    // no pause yet), then one chunk is accepted.
    assert.deepEqual(offsets(), [0, 131072]);
    assert.equal(pausedAt(r), 196608);
  });

  test("a remembered offset the dashboard lost is corrected (staging evicted → 0)", async () => {
    const b = await start({ maxCallS: 10, testing: { now } });
    await call(b);
    await call(b);
    sink.staged.clear();
    sink.calls.length = 0;
    const r = await call(b);
    assert.deepEqual(offsets(), [131072, 0]);
    assert.equal(pausedAt(r), 65536);
    sink.calls.length = 0;
    await call(b);
    assert.deepEqual(offsets(), [65536]);
  });

  test("a remembered offset expires after the staging TTL", async () => {
    const b = await start({ maxCallS: 10, testing: { now } });
    await call(b);
    await call(b);
    clock += RESUME_OFFSET_TTL_MS + 1;
    sink.calls.length = 0;
    const r = await call(b);
    assert.deepEqual(offsets(), [0, 131072]);
    assert.equal(pausedAt(r), 196608);
  });

  test("a protocol error forgets the remembered offset", async () => {
    const b = await start({ maxCallS: 10, testing: { now } });
    await call(b);
    await call(b);
    sink.tamper = () => ({
      json: {
        success: true,
        data: {},
        mcp: { v: 1, content: [], next: { local_offset: 999999 } },
      },
    });
    const bad = await call(b);
    assert.match(
      texts(bad)[0] ?? "",
      /^\[bridge\.protocol_error\] the dashboard sent an invalid upload offset/,
    );
    sink.tamper = undefined;
    sink.calls.length = 0;
    await call(b);
    assert.equal(offsets()[0], 0);
  });

  test("ResumeOffsets: LRU-bounded, entries expire after their last update", () => {
    let t = 0;
    const r = new ResumeOffsets(() => t);
    for (let i = 0; i <= RESUME_OFFSETS_MAX; i++) r.set(`id${i}`, i);
    assert.equal(r.size, RESUME_OFFSETS_MAX);
    assert.equal(r.get("id0"), undefined, "least recently used dropped");
    assert.equal(r.get("id1"), 1); // now the most recently used
    r.set("extra", 7);
    assert.equal(r.get("id2"), undefined);
    assert.equal(r.get("id1"), 1);
    t = RESUME_OFFSET_TTL_MS;
    assert.equal(r.get("id1"), 1);
    r.set("id3", 30); // an update restarts its lifetime
    t = RESUME_OFFSET_TTL_MS + 1;
    assert.equal(r.get("id1"), undefined);
    assert.equal(r.get("id3"), 30);
    r.delete("id3");
    assert.equal(r.get("id3"), undefined);
  });
});

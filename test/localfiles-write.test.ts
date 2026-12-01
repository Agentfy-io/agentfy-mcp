import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  test,
} from "node:test";
import type { LocalFilesConfig } from "../src/config.js";
import type { BridgeCap } from "../src/http.js";
import type { InvokerTestHooks } from "../src/invoke.js";
import { downloadFileName, nodeFs, numberedName } from "../src/localfiles.js";
import { canonicalJSON } from "../src/utils/json.js";
import {
  downloadTool,
  v2Body,
  v2Tool,
  WRITE_SPEC,
} from "./helpers/catalogues.js";
import {
  blocks,
  settle,
  startBridge,
  texts,
  type TestBridge,
  type TestBridgeOptions,
  waitFor,
} from "./helpers/bridge.js";
import { syntheticBytes } from "./helpers/fixtures.js";
import { errno, spyFs } from "./helpers/fs-spy.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";
import { DownloadSource, listDir, sha256 } from "./helpers/transfers.js";

const CAPS: BridgeCap[] = ["wire-v2", "content-v1", "local-write-v1"];
const FILE = syntheticBytes(100000);
const KEY_D_TEST = createHash("sha256")
  .update(canonicalJSON({ device_id: "d-test", path: "f.bin" }))
  .digest("hex")
  .slice(0, 16);

describe("download names (C3.3 write rule 2)", () => {
  test("sanitized, allowlisted extensions kept, everything else gets .bin", () => {
    const cases: Array<[string | undefined, string]> = [
      ["IMG_0001.HEIC", "IMG_0001.HEIC"],
      ["photo.jpg", "photo.jpg"],
      ["clip.MOV", "clip.MOV"],
      ["notes.txt", "notes.txt"],
      ["data.sqlite", "data.sqlite"],
      ["f.bin", "f.bin.bin"],
      ["archive.zip", "archive.zip.bin"],
      ["prefs.plist", "prefs.plist.bin"],
      ["run.sh", "run.sh.bin"],
      ["setup.exe", "setup.exe.bin"],
      ["README", "README.bin"],
      ["../../etc/passwd", "_.._etc_passwd.bin"],
      ["a/b\\c.png", "a_b_c.png"],
      [".bashrc", "bashrc.bin"],
      ["名前.png", "名前.png"],
      ["evil‮gnp.exe", "evil_gnp.exe.bin"],
      ["", "agentfy-download.bin"],
      ["...", "agentfy-download.bin"],
      [undefined, "agentfy-download.bin"],
    ];
    for (const [raw, want] of cases)
      assert.equal(downloadFileName(raw, "darwin"), want, String(raw));
  });

  test("win32 device names are prefixed", () => {
    assert.equal(downloadFileName("CON.txt", "win32"), "_CON.txt");
    assert.equal(downloadFileName("nul", "win32"), "_nul.bin");
    assert.equal(downloadFileName("con.txt", "darwin"), "con.txt");
  });

  test("long names fit 200 characters and 200 bytes, keeping the extension", () => {
    for (const raw of ["x".repeat(300) + ".png", "名".repeat(150) + ".png"]) {
      const n = downloadFileName(raw, "darwin");
      assert.ok(Array.from(n).length <= 200);
      assert.ok(Buffer.byteLength(n) <= 200);
      assert.ok(n.endsWith(".png"));
    }
  });

  test("numbered names", () => {
    assert.equal(numberedName("f.bin.bin", 0), "f.bin.bin");
    assert.equal(numberedName("f.bin.bin", 1), "f.bin (1).bin");
    assert.equal(numberedName("README.bin", 99), "README (99).bin");
  });
});

describe("C3.2 download loop", () => {
  let dash: MockDashboard;
  let source: DownloadSource;
  let bridge: TestBridge | undefined;
  let tmp: string;
  let dl: string;
  let home: string;
  let tools = [downloadTool(), v2Tool("tool_a")];

  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: v2Body(tools, { caps: CAPS }) });
  });
  after(() => dash.close());
  beforeEach(() => {
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-write-")),
    );
    home = path.join(tmp, "home");
    fs.mkdirSync(home);
    dl = path.join(tmp, "out", "agentfy-mcp");
    dash.requests.length = 0;
    tools = [downloadTool(), v2Tool("tool_a")];
    source = new DownloadSource(FILE);
    dash.invoke = source.handler;
  });
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const localFiles = (
    extra: Partial<LocalFilesConfig> = {},
  ): LocalFilesConfig => ({
    allowRoots: [],
    allowDotfiles: false,
    downloadDir: dl,
    maxFileBytes: 200 * 1024 * 1024,
    ...extra,
  });
  const start = async (
    o: TestBridgeOptions = {},
    testing: InvokerTestHooks = {},
  ) => {
    bridge = await startBridge(dash, {
      caps: CAPS,
      localFiles: localFiles(),
      ...o,
      testing: {
        rootContext: { home, platform: process.platform, env: {} },
        ...testing,
      },
    });
    return bridge;
  };
  const download = (args: Record<string, unknown> = {}) => {
    assert.ok(bridge);
    return bridge.mcp.callTool({
      name: "demo_download",
      arguments: { device_id: "d-test", path: "f.bin", ...args },
    });
  };

  test("E6: two blobs → f.bin.bin, exact bytes, 0644, folder 0700, no part left", async () => {
    await start();
    const r = await download();
    assert.equal(r.isError, undefined);
    const [first] = texts(r);
    assert.ok(
      first?.startsWith("Saved f.bin.bin (100000 bytes, sha256 "),
      first,
    );
    const saved = path.join(fs.realpathSync.native(dl), "f.bin.bin");
    assert.equal(
      first,
      `Saved f.bin.bin (100000 bytes, sha256 ${sha256(FILE).slice(0, 12)}) to ${saved}`,
    );
    assert.deepEqual(fs.readFileSync(saved), FILE);
    assert.deepEqual(listDir(dl), ["f.bin.bin"]);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(saved).mode & 0o777, 0o644);
      assert.equal(fs.statSync(dl).mode & 0o777, 0o700);
    }
    assert.deepEqual(source.calls, [
      { device_id: "d-test", path: "f.bin" },
      {
        device_id: "d-test",
        path: "f.bin",
        offset: 65536,
        expect_size: 100000,
      },
    ]);
  });

  test("resource_link (file URI) only for protocol ≥ 2025-06-18; final text blocks appended", async () => {
    source.finalContent = [
      { type: "text", text: "device note" },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    ];
    await start();
    let r = await download();
    const saved = path.join(fs.realpathSync.native(dl), "f.bin.bin");
    assert.deepEqual(blocks(r).slice(1), [
      {
        type: "resource_link",
        uri: pathToFileURL(saved).href,
        name: "f.bin.bin",
        mimeType: "application/octet-stream",
        size: 100000,
      },
      { type: "text", text: "device note" },
    ]);
    await bridge?.close();

    await start({ protocolVersion: "2025-03-26" });
    r = await download();
    assert.equal(blocks(r).length, 2);
    assert.equal(blocks(r)[0]?.type, "text");
    assert.deepEqual(blocks(r)[1], { type: "text", text: "device note" });
  });

  test("save_as names the file (sanitized); existing files are never overwritten", async () => {
    await start();
    fs.mkdirSync(dl, { recursive: true });
    fs.writeFileSync(path.join(dl, "f.bin.bin"), "keep me");
    fs.writeFileSync(path.join(dl, "f.bin (1).bin"), "keep me too");
    let r = await download();
    assert.match(texts(r)[0] ?? "", /^Saved f\.bin \(2\)\.bin /);
    assert.equal(
      fs.readFileSync(path.join(dl, "f.bin.bin"), "utf8"),
      "keep me",
    );
    assert.deepEqual(fs.readFileSync(path.join(dl, "f.bin (2).bin")), FILE);

    r = await download({ save_as: "../report.zip" });
    assert.match(texts(r)[0] ?? "", /^Saved _report\.zip\.bin /);
    assert.ok(
      source.calls.every((c) => !("save_as" in c)),
      "save_as never sent",
    );
  });

  test("when the name and all 99 numbered variants exist: error, no part left", async () => {
    fs.mkdirSync(dl, { recursive: true });
    const existing = Array.from({ length: 100 }, (_, i) =>
      numberedName("f.bin.bin", i),
    );
    for (const n of existing) fs.writeFileSync(path.join(dl, n), "x");
    await start();
    const r = await download();
    assert.equal(r.isError, true);
    assert.match(
      texts(r)[0] ?? "",
      /^\[bridge\.local_file_denied\] the file name and its numbered variants/,
    );
    assert.deepEqual(listDir(dl), [...existing].sort());
  });

  test("lazy folder creation: no filesystem call until the first download", async () => {
    const spy = spyFs();
    await start({}, { fs: spy.fs });
    assert.ok(bridge);
    await bridge.mcp.listTools();
    dash.invoke = () => ({ json: { success: true, data: 1 } });
    await bridge.mcp.callTool({
      name: "tool_a",
      arguments: { device_id: "d" },
    });
    assert.equal(spy.count(), 0);
    assert.equal(fs.existsSync(dl), false);

    dash.invoke = source.handler;
    await download();
    const mkdirs = spy.calls.filter((c) => c.op === "mkdir");
    assert.deepEqual(mkdirs, [{ op: "mkdir", path: dl }]);
    assert.ok(fs.existsSync(path.join(dl, "f.bin.bin")));

    // The folder exists now: the next download does not create it again.
    spy.reset();
    await download();
    assert.equal(spy.count("mkdir"), 0);
  });

  test("EPERM creating the folder → [bridge.downloads_disabled]", async () => {
    const spy = spyFs({
      mkdir: async () => {
        throw errno("EPERM");
      },
    });
    await start({}, { fs: spy.fs });
    const r = await download();
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [
      `[bridge.downloads_disabled] cannot write ${dl} (macOS privacy settings?); start the bridge with --download-dir <folder>`,
    ]);
    assert.equal(source.calls.length, 0, "nothing requested");
  });

  const refusedText = (dir: string, rule: string) =>
    `[bridge.downloads_disabled] ${dir} refused: ${rule}; start the bridge with --download-dir <folder>`;
  const HOME_RULE = "it is or contains your home folder";
  const HIDDEN_RULE =
    "it is a hidden (dot) folder or inside one (start the bridge with --allow-dotfiles to permit it)";

  test("a download folder whose realpath is forbidden → [bridge.downloads_disabled] naming the rule", async () => {
    const link = path.join(tmp, "dl-link");
    fs.symlinkSync(home, link);
    await start({ localFiles: localFiles({ downloadDir: link }) });
    const r = await download();
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [refusedText(link, HOME_RULE)]);
    assert.equal(source.calls.length, 0);
  });

  test("the rules run on the nearest existing folder before mkdir: nothing is created inside a refused folder", async () => {
    const link = path.join(tmp, "dl-link");
    fs.symlinkSync(home, link);
    fs.mkdirSync(path.join(home, "Library"));
    const spy = spyFs();
    for (const [dir, rule] of [
      [path.join(link, ".cache", "agentfy-mcp"), HIDDEN_RULE],
      [path.join(link, "Library", "dl", "x"), "it is inside ~/Library"],
    ] as const) {
      await start(
        { localFiles: localFiles({ downloadDir: dir }) },
        { fs: spy.fs },
      );
      const r = await download();
      assert.deepEqual(texts(r), [refusedText(dir, rule)], dir);
      await bridge?.close();
      bridge = undefined;
    }
    assert.equal(spy.count("mkdir"), 0, "no mkdir for a refused folder");
    assert.equal(fs.existsSync(path.join(home, ".cache")), false);
    assert.equal(fs.existsSync(path.join(home, "Library", "dl")), false);
    assert.equal(source.calls.length, 0, "nothing requested");

    // --allow-dotfiles: the same folder is created and used.
    const ok = path.join(link, ".cache", "agentfy-mcp");
    await start({
      localFiles: localFiles({ downloadDir: ok, allowDotfiles: true }),
    });
    const r = await download();
    assert.equal(r.isError, undefined);
    assert.ok(fs.existsSync(path.join(home, ".cache", "agentfy-mcp")));
  });

  test("a folder created by mkdir is checked again by its realpath: one that resolves into a refused folder is refused", async () => {
    // The planned path (nearest existing ancestor + missing names) is a
    // plain folder; after mkdir the folder's realpath is <home>/.cache/x,
    // as if it was swapped for a link between the plan and mkdir.
    const swapped = path.join(home, ".cache", "x");
    fs.mkdirSync(swapped, { recursive: true });
    let made = false;
    const spy = spyFs({
      mkdir: async (p, mode) => {
        await nodeFs.mkdir(p, mode);
        made = true;
      },
      realpath: async (p) => {
        if (p !== dl) return nodeFs.realpath(p);
        if (!made) throw errno("ENOENT");
        return swapped;
      },
    });
    await start({}, { fs: spy.fs });
    const r = await download();
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [refusedText(dl, HIDDEN_RULE)]);
    assert.equal(spy.count("mkdir"), 1, "refused after mkdir, not before");
    assert.equal(source.calls.length, 0, "nothing requested");
    assert.deepEqual(listDir(swapped), [], "nothing written there");
  });

  test("a file where the download folder should be → refused: it is not a folder", async () => {
    const file = path.join(tmp, "not-a-dir");
    fs.writeFileSync(file, "x");
    await start({ localFiles: localFiles({ downloadDir: file }) });
    const r = await download();
    assert.deepEqual(texts(r), [refusedText(file, "it is not a folder")]);
    assert.equal(fs.readFileSync(file, "utf8"), "x");
    assert.equal(source.calls.length, 0);
  });

  test("a download folder that is another name for home, ~/Library or a dot folder (same dev/ino) → [bridge.downloads_disabled]", async () => {
    // lstat of each alias reports its target's identity, the way a bind
    // mount or a macOS firmlink (/System/Volumes/Data/…) does.
    fs.mkdirSync(path.join(home, "Library"));
    fs.mkdirSync(path.join(home, ".cache"));
    const alias = path.join(tmp, "home-alias");
    const libAlias = path.join(tmp, "lib-alias");
    const dotAlias = path.join(tmp, "dot-alias");
    for (const d of [alias, libAlias, dotAlias]) fs.mkdirSync(d);
    const targets = new Map([
      [alias, home],
      [libAlias, path.join(home, "Library")],
      [dotAlias, path.join(home, ".cache")],
    ]);
    const spy = spyFs({ lstat: (p) => nodeFs.lstat(targets.get(p) ?? p) });

    for (const [dir, rule] of [
      [alias, HOME_RULE],
      [path.join(alias, ".dl"), HIDDEN_RULE],
      [path.join(libAlias, "dl"), "it is inside ~/Library"],
      [path.join(dotAlias, "dl"), HIDDEN_RULE],
    ] as const) {
      await start(
        { localFiles: localFiles({ downloadDir: dir }) },
        { fs: spy.fs },
      );
      const r = await download();
      assert.deepEqual(texts(r), [refusedText(dir, rule)], dir);
      await bridge?.close();
      bridge = undefined;
    }
    assert.equal(source.calls.length, 0, "nothing requested");
    assert.equal(spy.count("mkdir"), 0, "checked before mkdir");
    for (const d of [
      path.join(alias, ".dl"),
      path.join(libAlias, "dl"),
      path.join(dotAlias, "dl"),
    ])
      assert.equal(fs.existsSync(d), false, `${d} not created`);

    const ok = path.join(alias, "Downloads");
    await start(
      { localFiles: localFiles({ downloadDir: ok }) },
      { fs: spy.fs },
    );
    const r = await download();
    assert.equal(r.isError, undefined, "a plain folder below it is fine");
    assert.ok(fs.existsSync(path.join(ok, "f.bin.bin")));
  });

  test("a download folder holding the source of a mount on home's chain (same name) is refused", async () => {
    // home is a mount point (its own device) bound from <disk>/home.
    const disk = path.join(tmp, "disk");
    const source = path.join(disk, "home");
    fs.mkdirSync(source, { recursive: true });
    const spy = spyFs({
      lstat: async (p) => {
        const target = p === source ? home : p;
        const st = await nodeFs.lstat(target);
        const mounted = target === home || target.startsWith(home + path.sep);
        return mounted
          ? (Object.create(st, { dev: { value: st.dev + 1000n } }) as typeof st)
          : st;
      },
    });
    await start(
      { localFiles: localFiles({ downloadDir: disk }) },
      { fs: spy.fs },
    );
    let r = await download();
    assert.deepEqual(texts(r), [refusedText(disk, HOME_RULE)]);
    await bridge?.close();
    bridge = undefined;

    const ok = path.join(disk, "dl");
    await start(
      { localFiles: localFiles({ downloadDir: ok }) },
      { fs: spy.fs },
    );
    r = await download();
    assert.equal(
      r.isError,
      undefined,
      "a new folder next to the source is fine",
    );
    assert.ok(fs.existsSync(path.join(ok, "f.bin.bin")));
  });

  const protocolCases: Array<
    [string, (b: Record<string, unknown>, i: number) => void]
  > = [
    [
      "total_bytes changes between chunks",
      (b, i) => {
        if (i === 1) b.total_bytes = 100001;
      },
    ],
    [
      "overrun past total_bytes",
      (b, i) => {
        if (i === 1) {
          const data = syntheticBytes(65536, 65536);
          b.data_b64 = data.toString("base64");
          b.length = data.length;
        }
      },
    ],
    [
      "early eof",
      (b, i) => {
        if (i === 0) b.eof = true;
      },
    ],
    [
      "late eof",
      (b, i) => {
        if (i === 1) {
          b.eof = false;
        }
      },
    ],
    [
      "length differs from the data",
      (b, i) => {
        if (i === 1) b.length = 10;
      },
    ],
    [
      "offset differs from what was written",
      (b, i) => {
        if (i === 1) b.offset = 1;
      },
    ],
    [
      "invalid base64",
      (b, i) => {
        if (i === 1) b.data_b64 = "!!!!";
      },
    ],
  ];
  for (const [label, patch] of protocolCases) {
    test(`${label} → [bridge.protocol_error], part and sidecar removed`, async () => {
      source.blobPatch = patch;
      await start();
      const r = await download();
      assert.equal(r.isError, true, label);
      assert.match(texts(r)[0] ?? "", /^\[bridge\.protocol_error\] /, label);
      assert.deepEqual(listDir(dl), [], label);
    });
  }

  test("sha256 mismatch → protocol error, nothing saved", async () => {
    source.blobPatch = (b) => {
      if (b.eof) b.sha256 = "0".repeat(64);
    };
    await start();
    const r = await download();
    assert.deepEqual(texts(r), ["[bridge.protocol_error] sha256 mismatch"]);
    assert.deepEqual(listDir(dl), []);
  });

  test("invalid next.args → protocol error", async () => {
    for (const next of [
      { args: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 } },
      { args: { offset: { nested: 1 } } },
      { args: [1] },
      {},
    ]) {
      source.tamper = (a) => {
        const reply = new DownloadSource(FILE).handler({
          method: "POST",
          path: "/",
          headers: {},
          body: JSON.stringify({ args: a }),
          aborted: false,
        });
        (reply.json as { mcp: { next: unknown } }).mcp.next = next;
        return reply;
      };
      await start();
      const r = await download();
      assert.match(
        texts(r)[0] ?? "",
        /^\[bridge\.protocol_error\] /,
        JSON.stringify(next),
      );
      assert.deepEqual(listDir(dl), []);
      await bridge?.close();
    }
  });

  test("iteration cap: blobs that never advance → protocol error", async () => {
    source.tamper = () => ({
      json: {
        success: true,
        data: {},
        mcp: {
          v: 1,
          content: [],
          blob: {
            data_b64: "",
            offset: 0,
            length: 0,
            total_bytes: 10,
            eof: false,
            file_name: "f.bin",
          },
          next: { args: { offset: 0 } },
        },
      },
    });
    await start();
    const r = await download();
    assert.deepEqual(texts(r), [
      "[bridge.protocol_error] the dashboard did not continue the download",
    ]);
    // ceil(10 / max(0, 1)) + 4 = 14 follow-ups after the first reply.
    assert.equal(source.calls.length, 15);
  });

  test("a file over the cap → [bridge.local_file_too_large]", async () => {
    tools = [downloadTool("demo_download", { ...WRITE_SPEC, max_bytes: 1000 })];
    await start();
    const r = await download();
    assert.match(
      texts(r)[0] ?? "",
      /^\[bridge\.local_file_too_large\] the file is 100000 bytes/,
    );
    assert.deepEqual(listDir(dl), []);
  });

  test("process total cap (2 GiB, here 100000 bytes)", async () => {
    await start({}, { processLimitBytes: 100000 });
    let r = await download();
    assert.equal(r.isError, undefined);
    r = await download({ path: "g.bin" });
    assert.equal(r.isError, true);
    assert.match(
      texts(r)[0] ?? "",
      /^\[bridge\.local_file_too_large\] process limit/,
    );
    assert.deepEqual(listDir(dl), ["f.bin.bin"]);
  });

  test("timeout keeps the part; a repeated call resumes from the sidecar", async () => {
    source.tamper = (_a, i) =>
      i === 1 ? { delayMs: 1500, json: { success: false } } : undefined;
    await start({}, { timeoutMs: () => 300 });
    const r = await download();
    assert.equal(r.isError, true);
    assert.match(
      texts(r)[0] ?? "",
      /^\[bridge\.timeout\] "demo_download" exceeded 1 s/,
    );
    assert.deepEqual(listDir(dl), [
      `.agentfy-${KEY_D_TEST}.json`,
      `.agentfy-${KEY_D_TEST}.part`,
    ]);
    assert.equal(
      fs.statSync(path.join(dl, `.agentfy-${KEY_D_TEST}.part`)).size,
      65536,
    );
    assert.deepEqual(
      JSON.parse(
        fs.readFileSync(path.join(dl, `.agentfy-${KEY_D_TEST}.json`), "utf8"),
      ),
      { total_bytes: 100000, written: 65536 },
    );

    source.tamper = undefined;
    source.calls.length = 0;
    const again = await download();
    assert.equal(again.isError, undefined);
    assert.deepEqual(source.calls, [
      { device_id: "d-test", path: "f.bin", offset: 65536 },
    ]);
    assert.deepEqual(fs.readFileSync(path.join(dl, "f.bin.bin")), FILE);
    assert.deepEqual(listDir(dl), ["f.bin.bin"]);
  });

  test("a resume whose total changed on the device restarts from 0", async () => {
    const real = fs.realpathSync.native(
      (fs.mkdirSync(dl, { recursive: true }), dl),
    );
    fs.writeFileSync(
      path.join(real, `.agentfy-${KEY_D_TEST}.part`),
      FILE.subarray(0, 65536),
    );
    fs.writeFileSync(
      path.join(real, `.agentfy-${KEY_D_TEST}.json`),
      JSON.stringify({ total_bytes: 90000, written: 65536 }),
    );
    await start();
    const r = await download();
    assert.equal(r.isError, undefined);
    assert.deepEqual(
      source.calls.map((c) => c.offset ?? 0),
      [65536, 0, 65536],
    );
    assert.deepEqual(fs.readFileSync(path.join(real, "f.bin.bin")), FILE);
  });

  test("a resume answered with an error restarts from 0", async () => {
    fs.mkdirSync(dl, { recursive: true });
    fs.writeFileSync(
      path.join(dl, `.agentfy-${KEY_D_TEST}.part`),
      FILE.subarray(0, 65536),
    );
    fs.writeFileSync(
      path.join(dl, `.agentfy-${KEY_D_TEST}.json`),
      JSON.stringify({ total_bytes: 100000, written: 65536 }),
    );
    source.tamper = (a) =>
      a.offset === 65536 && source.calls.length === 1
        ? {
            status: 409,
            json: {
              success: false,
              error_code: "files.changed_during_transfer",
              message: "changed",
            },
          }
        : undefined;
    await start();
    const r = await download();
    assert.equal(r.isError, undefined);
    assert.deepEqual(
      source.calls.map((c) => c.offset ?? 0),
      [65536, 0, 65536],
    );
  });

  test("an inconsistent sidecar is discarded (fresh download)", async () => {
    fs.mkdirSync(dl, { recursive: true });
    fs.writeFileSync(
      path.join(dl, `.agentfy-${KEY_D_TEST}.part`),
      FILE.subarray(0, 500),
    );
    fs.writeFileSync(
      path.join(dl, `.agentfy-${KEY_D_TEST}.json`),
      JSON.stringify({ total_bytes: 100000, written: 65536 }),
    );
    await start();
    const r = await download();
    assert.equal(r.isError, undefined);
    assert.equal(source.calls[0]?.offset, undefined);
    assert.deepEqual(listDir(dl), ["f.bin.bin"]);
  });

  test("parts and sidecars older than 1 h are deleted before a download", async () => {
    fs.mkdirSync(dl, { recursive: true });
    const stale = path.join(dl, ".agentfy-0123456789abcdef.part");
    const staleJson = path.join(dl, ".agentfy-0123456789abcdef.json");
    const fresh = path.join(dl, ".agentfy-fedcba9876543210.part");
    for (const p of [stale, staleJson, fresh]) fs.writeFileSync(p, "x");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(staleJson, old, old);
    fs.writeFileSync(path.join(dl, "unrelated.part"), "x");
    fs.utimesSync(path.join(dl, "unrelated.part"), old, old);
    await start();
    await download();
    assert.deepEqual(listDir(dl), [
      ".agentfy-fedcba9876543210.part",
      "f.bin.bin",
      "unrelated.part",
    ]);
  });

  test("cancel removes the part and sidecar", async () => {
    source.tamper = (_a, i) =>
      i === 1 ? { delayMs: 3000, json: { success: false } } : undefined;
    await start();
    assert.ok(bridge);
    const ctl = new AbortController();
    const pending = bridge.mcp
      .callTool(
        {
          name: "demo_download",
          arguments: { device_id: "d-test", path: "f.bin" },
        },
        undefined,
        { signal: ctl.signal },
      )
      .catch((e: unknown) => e);
    await waitFor(() => source.calls.length === 2, 3000);
    await settle(50);
    assert.equal(listDir(dl).length, 2, "part + sidecar while running");
    ctl.abort();
    await pending;
    await waitFor(() => listDir(dl).length === 0, 3000);
    await waitFor(() => dash.requests.some((q) => q.aborted), 3000);
  });

  test("a download without a blob renders the reply (no file)", async () => {
    source.tamper = () => ({
      status: 404,
      json: {
        success: false,
        error_code: "files.not_found",
        message: "no such file",
      },
    });
    await start();
    const r = await download();
    assert.deepEqual(texts(r), ["[files.not_found] no such file"]);
    assert.deepEqual(listDir(dl), []);
  });

  test("Zone.Identifier is written on win32 (mocked platform)", async () => {
    const written: Array<[string, string]> = [];
    const spy = spyFs({
      writeFile: async (p, d) => {
        written.push([p, d]);
      },
    });
    await start({}, { fs: spy.fs, platform: "win32" });
    const r = await download();
    assert.equal(r.isError, undefined);
    const saved = path.join(fs.realpathSync.native(dl), "f.bin.bin");
    assert.deepEqual(written, [
      [`${saved}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n"],
    ]);
  });

  test("no Zone.Identifier on other platforms", async () => {
    const spy = spyFs();
    await start({}, { fs: spy.fs, platform: "darwin" });
    await download();
    assert.equal(spy.count("writeFile"), 0);
  });

  test("--no-download: the tool is unavailable", async () => {
    await start({
      caps: ["wire-v2", "content-v1"],
      localFiles: localFiles({ downloadDir: null }),
    });
    const r = await download();
    assert.match(texts(r)[0] ?? "", /^\[bridge\.downloads_disabled\]/);
    assert.equal(source.calls.length, 0);
  });
});

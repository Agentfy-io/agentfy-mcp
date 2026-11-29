import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import type { ConfirmUploads, LocalFilesConfig } from "../src/config.js";
import type { BridgeCap } from "../src/http.js";
import {
  confineRead,
  nodeFs,
  type ReadConfig,
  sanitizeBasename,
  SECRET_NAME_RE,
} from "../src/localfiles.js";
import { canonicalJSON } from "../src/utils/json.js";
import { READ_SPEC, uploadTool, v2Body, v2Tool } from "./helpers/catalogues.js";
import { startBridge, texts, type TestBridge } from "./helpers/bridge.js";
import { syntheticBytes } from "./helpers/fixtures.js";
import { errno, spyFs } from "./helpers/fs-spy.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";
import { sha256, UploadSink } from "./helpers/transfers.js";

const CAPS: BridgeCap[] = [
  "wire-v2",
  "content-v1",
  "local-read-v1",
  "local-write-v1",
];
const canFifo = process.platform !== "win32";

let tmp: string;
let root: string;
let outside: string;
let home: string;

function write(rel: string, data: string | Buffer = "x"): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}

before(() => {
  tmp = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-read-")),
  );
  root = path.join(tmp, "allowed");
  outside = path.join(tmp, "outside");
  home = path.join(tmp, "home");
  for (const d of [root, outside, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside");
  write("ok.txt", "hello");
  write("sub/nested.txt", "nested");
  write("f.bin", syntheticBytes(100000));
  write("empty.bin", "");
  write(".env", "SECRET=1");
  write(".hidden/x.txt", "x");
  for (const n of [
    "id_rsa",
    "id_ed25519.pub",
    "AuthKey_X.p8",
    "a.mobileprovision",
    "x.tfstate",
    "server.PEM",
    "credentials",
    "credentials.json",
    "my-service-account-1.json",
    "Login Data",
    "wallet.dat",
  ])
    write(path.join("secrets", n));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape"));
  fs.symlinkSync(path.join(root, "chain2"), path.join(root, "chain1"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "chain2"));
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "visible"));
  fs.symlinkSync(
    path.join(root, "secrets", "id_rsa"),
    path.join(root, "notes.txt"),
  );
  fs.symlinkSync(path.join(root, "ok.txt"), path.join(root, "ok-link.txt"));
  fs.symlinkSync(root, path.join(tmp, "allowed-link"));
  write("hard1.txt", "linked");
  fs.linkSync(path.join(root, "hard1.txt"), path.join(root, "hard2.txt"));
  if (canFifo) execFileSync("mkfifo", [path.join(root, "fifo")]);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function cfg(extra: Partial<ReadConfig> = {}): ReadConfig {
  return {
    roots: [{ configured: root, real: root }],
    allowDotfiles: false,
    home,
    ...extra,
  };
}

async function refused(input: unknown, c: ReadConfig = cfg()): Promise<string> {
  const r = await confineRead(input, c);
  if (r.ok) {
    await r.file.close();
    assert.fail(`expected ${JSON.stringify(input)} to be refused`);
  }
  assert.equal(r.code, "bridge.local_file_denied");
  return r.reason;
}

describe("C3.3 confine(p): allowed files", () => {
  test("an allowed file opens; size, sanitized basename, reads and sha256", async () => {
    const r = await confineRead(path.join(root, "f.bin"), cfg());
    assert.ok(r.ok);
    try {
      assert.equal(r.file.size, 100000);
      assert.equal(r.file.basename, "f.bin");
      assert.deepEqual(await r.file.read(65536, 10), syntheticBytes(10, 65536));
      assert.equal(await r.file.sha256(), sha256(syntheticBytes(100000)));
    } finally {
      await r.file.close();
    }
  });

  test("relative paths resolve against the first allowed folder; ~/ expands", async () => {
    for (const input of ["sub/nested.txt", "./sub/nested.txt"]) {
      const r = await confineRead(input, cfg());
      assert.ok(r.ok, input);
      assert.equal(r.file.realPath, path.join(root, "sub", "nested.txt"));
      await r.file.close();
    }
    const homeRoot = cfg({
      roots: [{ configured: root, real: root }],
      home: tmp,
    });
    const r = await confineRead("~/allowed/ok.txt", homeRoot);
    assert.ok(r.ok);
    await r.file.close();
  });

  test("a symlink inside the folder to an allowed file is fine", async () => {
    const r = await confineRead(path.join(root, "ok-link.txt"), cfg());
    assert.ok(r.ok);
    assert.equal(r.file.basename, "ok.txt");
    await r.file.close();
  });

  test("the configured (symlinked) form of a root is accepted lexically", async () => {
    const link = path.join(tmp, "allowed-link");
    const r = await confineRead(
      path.join(link, "ok.txt"),
      cfg({ roots: [{ configured: link, real: root }] }),
    );
    assert.ok(r.ok);
    assert.equal(r.file.realPath, path.join(root, "ok.txt"));
    await r.file.close();
  });

  test("--allow-dotfiles permits dot files and folders (not secrets)", async () => {
    const c = cfg({ allowDotfiles: true });
    for (const p of [".env", ".hidden/x.txt", "visible"]) {
      const r = await confineRead(p, c);
      assert.ok(r.ok, p);
      await r.file.close();
    }
    await refused("secrets/id_rsa", c);
  });

  test("the size-0 file opens", async () => {
    const r = await confineRead("empty.bin", cfg());
    assert.ok(r.ok);
    assert.equal(r.file.size, 0);
    assert.equal(await r.file.sha256(), sha256(Buffer.alloc(0)));
    await r.file.close();
  });
});

describe("C3.3 confine(p): refusals", () => {
  test("outside the folder, .. traversal, absolute elsewhere", async () => {
    for (const p of [
      path.join(outside, "secret.txt"),
      path.join(root, "..", "outside", "secret.txt"),
      "../outside/secret.txt",
      "sub/../../outside/secret.txt",
      root,
      "/etc/passwd",
      "~/anything.txt",
      "~",
    ]) {
      assert.match(await refused(p), /not inside a folder allowed/, p);
    }
  });

  test("symlink escape and symlink chain", async () => {
    for (const p of ["escape", "chain1"]) {
      assert.match(await refused(p), /resolves outside/, p);
    }
  });

  test("dotfile, dot-dir, and a symlink to a dotfile", async () => {
    assert.match(await refused(".env"), /hidden files/);
    assert.match(await refused(".hidden/x.txt"), /hidden files/);
    assert.match(await refused("visible"), /hidden files/);
  });

  test("deny-list names, also behind an innocent symlink", async () => {
    for (const n of fs.readdirSync(path.join(root, "secrets"))) {
      assert.match(
        await refused(path.join("secrets", n)),
        /looks like a key or credential/,
        n,
      );
    }
    assert.match(await refused("notes.txt"), /looks like a key or credential/);
  });

  test("deny list regex: case-insensitive, exact names only", () => {
    for (const n of [
      "AUTHKEY_ABC.P8",
      "Cookies",
      "known_hosts",
      "authorized_keys",
      "vault.kdbx",
      "x.keychain-db",
      "id_rsa.pub",
      "release.keystore",
      "creds.age",
    ]) {
      assert.ok(SECRET_NAME_RE.test(n), n);
    }
    for (const n of [
      "photo.jpg",
      "keys.txt",
      "my_id_rsa_notes.txt",
      "credentials_backup.txt",
      "notes.json",
    ]) {
      assert.ok(!SECRET_NAME_RE.test(n), n);
    }
  });

  test("a directory and a hard-linked file (nlink 2)", async () => {
    assert.match(await refused("sub"), /is a folder/);
    assert.match(await refused("hard1.txt"), /more than one hard link/);
  });

  test(
    "a FIFO is refused without opening it (no hang)",
    { skip: !canFifo },
    async () => {
      const spy = spyFs();
      assert.match(
        await refused("fifo", cfg({ fs: spy.fs })),
        /not a regular file/,
      );
      assert.equal(spy.count("open"), 0);
    },
  );

  test("missing file, NUL, empty, non-string, over 4096 bytes", async () => {
    assert.match(await refused("nope.txt"), /does not exist/);
    assert.match(await refused("ok\0.txt"), /NUL/);
    assert.match(await refused(""), /non-empty string/);
    assert.match(await refused(42), /non-empty string/);
    assert.match(await refused("a/".repeat(2049)), /longer than 4096 bytes/);
  });

  test("no allowed folder → bridge.local_read_disabled", async () => {
    const r = await confineRead("ok.txt", cfg({ roots: [] }));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, "bridge.local_read_disabled");
  });
});

describe("C3.3 lexical checks make no filesystem call", () => {
  const win: ReadConfig = {
    roots: [{ configured: "C:\\allowed", real: "C:\\allowed" }],
    allowDotfiles: false,
    home: "C:\\Users\\me",
    platform: "win32",
  };

  test("win32: UNC, device, drive-relative and ADS forms", async () => {
    for (const [p, rule] of [
      ["\\\\host\\s\\x", /UNC/],
      ["\\\\?\\C:\\x", /UNC/],
      ["\\\\.\\pipe\\x", /UNC/],
      ["//host/s/x", /UNC/],
      ["C:foo", /drive-relative/],
      ["x.txt:ads", /alternate data streams/],
      ["C:\\allowed\\x.txt:secret", /alternate data streams/],
      ["C:\\other\\x.txt", /not inside a folder allowed/],
      ["C:\\allowed\\..\\other\\x.txt", /not inside a folder allowed/],
      ["D:\\allowed\\x.txt", /not inside a folder allowed/],
      ["C:\\allowed\\.git\\config", /hidden files/],
      ["C:\\allowed\\id_rsa", /key or credential/],
    ] as const) {
      const spy = spyFs();
      assert.match(await refused(p, { ...win, fs: spy.fs }), rule, p);
      assert.equal(spy.count(), 0, `${p}: no fs call`);
    }
  });

  test("posix: /net, /Volumes, automount and other paths outside every root", async () => {
    for (const p of [
      "/net/host/x",
      "/Volumes/disk/x",
      "/private/var/automount/x",
      path.join(outside, "secret.txt"),
      "../outside/secret.txt",
      "~/x",
      ".env",
      "secrets/AuthKey_X.p8",
    ]) {
      const spy = spyFs();
      await refused(p, cfg({ fs: spy.fs, platform: "linux" }));
      assert.equal(spy.count(), 0, `${p}: no fs call`);
    }
  });
});

describe("C3.3 rule 7: races between the checks and open", () => {
  test("inode swap between lstat and open → refused", async () => {
    const target = write("swap.txt", "original");
    const other = write("swap-other.txt", "replacement");
    let swapped = false;
    const spy = spyFs({
      open: async (p, flags, mode) => {
        if (p === target && !swapped) {
          swapped = true;
          fs.renameSync(other, target);
        }
        return nodeFs.open(p, flags, mode);
      },
    });
    assert.match(
      await refused("swap.txt", cfg({ fs: spy.fs })),
      /changed while it was being opened/,
    );
    assert.equal(spy.count("handle.close"), 1, "descriptor closed");
  });

  test("swapped for a symlink before open → O_NOFOLLOW refuses it", async () => {
    const target = write("swap-link.txt", "original");
    const spy = spyFs({
      open: async (p, flags, mode) => {
        if (p === target) {
          fs.unlinkSync(target);
          fs.symlinkSync(path.join(outside, "secret.txt"), target);
        }
        return nodeFs.open(p, flags, mode);
      },
    });
    assert.match(
      await refused("swap-link.txt", cfg({ fs: spy.fs })),
      /symbolic link/,
    );
  });

  test(
    "swapped for a FIFO before open → refused without hanging",
    { skip: !canFifo },
    async () => {
      const target = write("swap-fifo.txt", "original");
      const spy = spyFs({
        open: async (p, flags, mode) => {
          if (p === target) {
            fs.unlinkSync(target);
            execFileSync("mkfifo", [target]);
          }
          return nodeFs.open(p, flags, mode);
        },
      });
      assert.match(
        await refused("swap-fifo.txt", cfg({ fs: spy.fs })),
        /changed while it was being opened/,
      );
    },
  );

  test("a file that shrinks after the checks fails the read", async () => {
    const p = write("shrink.bin", syntheticBytes(1000));
    const r = await confineRead(p, cfg());
    assert.ok(r.ok);
    fs.truncateSync(p, 10);
    await assert.rejects(r.file.sha256(), { name: "LocalFileChanged" });
    await r.file.close();
  });
});

test("sanitizeBasename (rule 8)", () => {
  const cases: Array<[string, string]> = [
    ["f.bin", "f.bin"],
    ["My Photo (1).JPG", "My Photo (1).JPG"],
    ["名前-テスト.png", "名前-テスト.png"],
    ["Cafe\u0301.txt", "Café.txt"],
    ["a:b*c?.txt", "a_b_c_.txt"],
    ["evil\u202Etxt.exe", "evil_txt.exe"],
    [".bashrc", "bashrc"],
    ["...", ""],
    ["trailing. . ", "trailing"],
  ];
  for (const [input, want] of cases)
    assert.equal(sanitizeBasename(input), want, input);
  const long = sanitizeBasename("x".repeat(300) + ".txt");
  assert.equal(Array.from(long).length, 200);
  assert.ok(long.endsWith(".txt"));
});

test("sanitizeBasename: ≤ 200 UTF-16 units, so astral letters fit the wire bound", () => {
  // The wire `source_name` bound counts UTF-16 code units; an astral
  // letter (U+1D400) is one code point but two units.
  const astral = "\u{1D400}";
  const many = sanitizeBasename(astral.repeat(150) + ".jpg");
  assert.ok(many.length <= 200, `${many.length} UTF-16 units`);
  assert.ok(many.endsWith(".jpg"));
  assert.ok(many.startsWith(astral));
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(many),
    "no lone surrogate",
  );

  // A name a filesystem allows (255 UTF-8 bytes, 174 code points, 201 units).
  const mixed = astral.repeat(27) + "a".repeat(143) + ".jpg";
  assert.equal(Buffer.byteLength(mixed), 255);
  assert.equal(mixed.length, 201);
  const fitted = sanitizeBasename(mixed);
  assert.ok(fitted.length <= 200, `${fitted.length} UTF-16 units`);
  assert.ok(fitted.endsWith(".jpg"));

  // ASCII names of 200 characters are unchanged.
  const ascii = "b".repeat(196) + ".txt";
  assert.equal(sanitizeBasename(ascii), ascii);
});

// ─── The C3.1 loop through the server ─────────────────────────────────

describe("C3.1 upload loop", () => {
  let dash: MockDashboard;
  let sink: UploadSink;
  let bridge: TestBridge;
  let tools = [uploadTool(), v2Tool("tool_a")];

  const localFiles = (
    extra: Partial<LocalFilesConfig> = {},
  ): LocalFilesConfig => ({
    allowRoots: [{ configured: root, real: root }],
    allowDotfiles: false,
    downloadDir: null,
    maxFileBytes: 200 * 1024 * 1024,
    ...extra,
  });
  const start = (o: Parameters<typeof startBridge>[1] = {}) =>
    startBridge(dash, {
      caps: CAPS,
      localFiles: localFiles(),
      confirmUploads: "never",
      ...o,
    });
  const upload = (args: Record<string, unknown>) =>
    bridge.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d-test", ...args },
    });
  const expectedId = (sha: string, base: Record<string, unknown>) =>
    createHash("sha256")
      .update(`${sha}:${canonicalJSON(base)}`)
      .digest("hex")
      .slice(0, 32);

  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: v2Body(tools, { caps: CAPS }) });
  });
  after(() => dash.close());
  beforeEach(async () => {
    await bridge?.close();
    dash.requests.length = 0;
    tools = [uploadTool(), v2Tool("tool_a")];
    sink = new UploadSink();
    dash.invoke = sink.handler;
  });

  test("E5: 100000 bytes in 65536-byte chunks, deterministic upload_id", async () => {
    bridge = await start();
    const r = await upload({ local_path: path.join(root, "f.bin") });
    assert.equal(r.isError, undefined);
    assert.deepEqual(texts(r), [
      "Uploaded f.bin (100000 bytes) to sandbox path `f.bin`.",
    ]);
    const file = syntheticBytes(100000);
    const sha = sha256(file);
    const uploadId = expectedId(sha, { device_id: "d-test" });
    assert.deepEqual(sink.calls, [
      {
        device_id: "d-test",
        data_b64: file.subarray(0, 65536).toString("base64"),
        offset: 0,
        total_bytes: 100000,
        final: false,
        upload_id: uploadId,
        source_name: "f.bin",
        sha256: sha,
      },
      {
        device_id: "d-test",
        data_b64: file.subarray(65536).toString("base64"),
        offset: 65536,
        total_bytes: 100000,
        final: true,
        upload_id: uploadId,
        source_name: "f.bin",
        sha256: sha,
      },
    ]);
    assert.deepEqual(sink.completed.get("f.bin"), file);
  });

  test("only the basename leaves the machine (no local path in any request)", async () => {
    bridge = await start();
    await upload({ local_path: path.join(root, "sub", "nested.txt") });
    await upload({ local_path: "f.bin" });
    const posts = dash.requests.filter((r) => r.method === "POST");
    assert.ok(posts.length >= 3);
    for (const req of posts) {
      assert.ok(!req.body.includes(tmp), "no tmp path");
      assert.ok(!req.body.includes("local_path"), "no bridge property");
      assert.ok(!req.body.includes("sub/"), "no folder names");
    }
    assert.equal(sink.calls[0]?.source_name, "nested.txt");
  });

  test("wire-only names passed by the caller are replaced, not forwarded", async () => {
    bridge = await start();
    await upload({
      local_path: "f.bin",
      offset: 99,
      final: true,
      data_b64: "AAAA",
      upload_id: "attacker",
      source_name: "../../x",
      sha256: "0".repeat(64),
    });
    const sha = sha256(syntheticBytes(100000));
    assert.equal(sink.calls[0]?.offset, 0);
    assert.equal(sink.calls[0]?.final, false);
    assert.equal(sink.calls[0]?.source_name, "f.bin");
    assert.equal(sink.calls[0]?.sha256, sha);
    assert.equal(
      sink.calls[0]?.upload_id,
      expectedId(sha, { device_id: "d-test" }),
    );
  });

  test("other arguments are kept and are part of the upload_id", async () => {
    bridge = await start();
    await upload({ local_path: "f.bin", dest_path: "dir/x.bin" });
    const sha = sha256(syntheticBytes(100000));
    assert.equal(sink.calls[0]?.dest_path, "dir/x.bin");
    assert.equal(
      sink.calls[0]?.upload_id,
      expectedId(sha, { device_id: "d-test", dest_path: "dir/x.bin" }),
    );
  });

  test("a repeated call resumes from the dashboard's offset with the same upload_id", async () => {
    write("big.bin", syntheticBytes(200000));
    bridge = await start();
    sink.tamper = (_a, i) =>
      i === 1
        ? {
            status: 503,
            json: {
              success: false,
              error_code: "devices.tunnel_not_connected",
              message: "device offline",
              retryable: true,
            },
          }
        : undefined;
    const first = await upload({ local_path: "big.bin" });
    assert.equal(first.isError, true);
    assert.deepEqual(texts(first), [
      "[devices.tunnel_not_connected] device offline (retryable) (sent 65536 of 200000 bytes)",
    ]);

    sink.tamper = undefined;
    sink.calls.length = 0;
    const second = await upload({ local_path: "big.bin" });
    assert.equal(second.isError, undefined);
    // The bridge remembers the acknowledged offset: no chunk-0 probe.
    assert.deepEqual(
      sink.calls.map((c) => c.offset),
      [65536, 131072, 196608],
    );
    const ids = new Set(sink.calls.map((c) => c.upload_id));
    assert.equal(ids.size, 1);
    assert.deepEqual(sink.completed.get("big.bin"), syntheticBytes(200000));
  });

  test("next.local_offset jumps are followed (dashboard-side resume)", async () => {
    bridge = await start();
    const file = syntheticBytes(100000);
    sink.tamper = (a, i) => {
      if (i === 0) {
        // Pretend 65536 bytes were already staged by an earlier call.
        sink.staged.set(String(a.upload_id), file.subarray(0, 65536));
        return {
          json: {
            success: true,
            data: { received: 65536 },
            mcp: { v: 1, content: [], next: { local_offset: 65536 } },
          },
        };
      }
      return undefined;
    };
    const r = await upload({ local_path: "f.bin" });
    assert.equal(r.isError, undefined);
    assert.deepEqual(
      sink.calls.map((c) => [c.offset, c.final]),
      [
        [0, false],
        [65536, true],
      ],
    );
  });

  test("iteration cap: an offset that never advances → protocol error", async () => {
    bridge = await start();
    sink.tamper = () => ({
      json: {
        success: true,
        data: {},
        mcp: { v: 1, content: [], next: { local_offset: 0 } },
      },
    });
    const r = await upload({ local_path: "f.bin" });
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [
      "[bridge.protocol_error] the upload is not making progress (sent 0 of 100000 bytes)",
    ]);
    // maxIter = ceil(100000 / 65536) * 2 + 4 = 8 followed offsets, then stop.
    assert.equal(sink.calls.length, 9);
  });

  test("invalid local_offset values → protocol error", async () => {
    bridge = await start();
    for (const bad of [100001, -1, 1.5]) {
      sink.tamper = () => ({
        json: {
          success: true,
          mcp: { v: 1, content: [], next: { local_offset: bad } },
        },
      });
      const r = await upload({ local_path: "f.bin" });
      assert.equal(r.isError, true);
      assert.match(
        texts(r)[0] ?? "",
        /^\[bridge\.protocol_error\] the dashboard sent an invalid upload offset/,
        String(bad),
      );
    }
  });

  test("a non-final chunk without next → protocol error", async () => {
    bridge = await start();
    sink.tamper = () => ({ json: { success: true, data: { ok: 1 } } });
    const r = await upload({ local_path: "f.bin" });
    assert.deepEqual(texts(r), [
      "[bridge.protocol_error] dashboard did not continue the upload (sent 0 of 100000 bytes)",
    ]);
  });

  test("a size-0 file is exactly one call with empty data and final:true", async () => {
    bridge = await start();
    const r = await upload({ local_path: "empty.bin" });
    assert.equal(r.isError, undefined);
    assert.equal(sink.calls.length, 1);
    assert.equal(sink.calls[0]?.data_b64, "");
    assert.equal(sink.calls[0]?.offset, 0);
    assert.equal(sink.calls[0]?.total_bytes, 0);
    assert.equal(sink.calls[0]?.final, true);
    assert.equal(sink.calls[0]?.sha256, sha256(Buffer.alloc(0)));
  });

  test("oversize: the spec's max_bytes and --max-file-mb", async () => {
    tools = [uploadTool("demo_upload", { ...READ_SPEC, max_bytes: 1000 })];
    bridge = await start();
    let r = await upload({ local_path: "f.bin" });
    assert.deepEqual(texts(r), [
      "[bridge.local_file_too_large] f.bin is 100000 bytes; the limit is 1000 bytes",
    ]);
    await bridge.close();
    tools = [uploadTool()];
    bridge = await start({ localFiles: localFiles({ maxFileBytes: 5000 }) });
    r = await upload({ local_path: "f.bin" });
    assert.match(
      texts(r)[0] ?? "",
      /^\[bridge\.local_file_too_large\].*limit is 5000 bytes/,
    );
    assert.equal(sink.calls.length, 0);
  });

  test("refusals come back as [bridge.local_file_denied] and nothing is sent", async () => {
    bridge = await start();
    for (const p of [
      "../outside/secret.txt",
      "escape",
      ".env",
      "secrets/id_rsa",
      "sub",
      "hard1.txt",
    ]) {
      const r = await upload({ local_path: p });
      assert.equal(r.isError, true, p);
      assert.match(texts(r)[0] ?? "", /^\[bridge\.local_file_denied\] /, p);
    }
    assert.equal(sink.calls.length, 0);
  });

  test("an error reply carries the sent-bytes suffix after hint and retryable", async () => {
    bridge = await start();
    sink.tamper = () => ({
      status: 409,
      json: {
        success: false,
        error_code: "files.exists",
        message: "the file exists",
        hint: "pass overwrite=true",
      },
    });
    const r = await upload({ local_path: "f.bin" });
    assert.deepEqual(texts(r), [
      "[files.exists] the file exists\nHint: pass overwrite=true (sent 0 of 100000 bytes)",
    ]);
  });

  test("without an allowed folder the tool is unavailable (local_read_disabled)", async () => {
    bridge = await start({
      caps: ["wire-v2", "content-v1", "local-write-v1"],
      localFiles: localFiles({ allowRoots: [] }),
    });
    const r = await upload({ local_path: "f.bin" });
    assert.match(texts(r)[0] ?? "", /^\[bridge\.local_read_disabled\]/);
    assert.equal(sink.calls.length, 0);
  });

  test("a missing required local path is refused locally", async () => {
    bridge = await start();
    const r = await upload({});
    assert.deepEqual(texts(r), [
      '[bridge.local_file_denied] "local_path" is required',
    ]);
    assert.equal(dash.requests.filter((q) => q.method === "POST").length, 0);
  });

  test("an optional local path that is absent → a plain invoke without it", async () => {
    const t = uploadTool();
    const schema = t.inputSchema as { required: string[] };
    schema.required = ["device_id"];
    tools = [t];
    dash.invoke = () => ({ json: { success: true, data: "plain" } });
    bridge = await start();
    const r = await upload({ offset: 3 });
    assert.deepEqual(texts(r), ["plain"]);
    const post = dash.requests.find((q) => q.method === "POST");
    assert.deepEqual(JSON.parse(post?.body ?? "{}"), {
      args: { device_id: "d-test" },
    });
  });
});

// ─── Upload confirmation (elicitation) ────────────────────────────────

describe("upload confirmation: --confirm-uploads × client support × answer", () => {
  let dash: MockDashboard;
  let sink: UploadSink;
  let bridge: TestBridge;

  before(async () => {
    dash = await MockDashboard.start();
    dash.catalogue = () => ({ json: v2Body([uploadTool()], { caps: CAPS }) });
  });
  after(() => dash.close());
  beforeEach(async () => {
    await bridge?.close();
    sink = new UploadSink();
    dash.invoke = sink.handler;
  });

  const ACCEPT: ElicitResult = { action: "accept", content: { confirm: true } };
  const cases: Array<{
    mode: ConfirmUploads;
    supported: boolean;
    answer?: ElicitResult;
    prompted: boolean;
    uploaded: boolean;
    text?: string;
  }> = [
    {
      mode: "auto",
      supported: true,
      answer: ACCEPT,
      prompted: true,
      uploaded: true,
    },
    {
      mode: "auto",
      supported: true,
      answer: { action: "decline" },
      prompted: true,
      uploaded: false,
      text: "[bridge.upload_declined] the user declined the upload",
    },
    {
      mode: "auto",
      supported: true,
      answer: { action: "accept", content: { confirm: false } },
      prompted: true,
      uploaded: false,
      text: "[bridge.upload_declined] the user declined the upload",
    },
    {
      mode: "auto",
      supported: true,
      answer: { action: "cancel" },
      prompted: true,
      uploaded: false,
      text: "[bridge.upload_declined] the user declined the upload",
    },
    { mode: "auto", supported: false, prompted: false, uploaded: true },
    {
      mode: "always",
      supported: true,
      answer: ACCEPT,
      prompted: true,
      uploaded: true,
    },
    {
      mode: "always",
      supported: true,
      answer: { action: "decline" },
      prompted: true,
      uploaded: false,
      text: "[bridge.upload_declined] the user declined the upload",
    },
    {
      mode: "always",
      supported: false,
      prompted: false,
      uploaded: false,
      text: "[bridge.upload_declined] this bridge requires confirmation but the client cannot ask",
    },
    {
      mode: "never",
      supported: true,
      answer: { action: "decline" },
      prompted: false,
      uploaded: true,
    },
    { mode: "never", supported: false, prompted: false, uploaded: true },
  ];

  for (const c of cases) {
    const label = `${c.mode} · ${c.supported ? "elicitation" : "no elicitation"} · ${c.answer ? `${c.answer.action}${c.answer.content ? JSON.stringify(c.answer.content) : ""}` : "-"}`;
    test(label, async () => {
      const spy = spyFs();
      let readsAtPrompt = -1;
      bridge = await startBridge(dash, {
        caps: CAPS,
        localFiles: {
          allowRoots: [{ configured: root, real: root }],
          allowDotfiles: false,
          downloadDir: null,
          maxFileBytes: 200 * 1024 * 1024,
        },
        confirmUploads: c.mode,
        testing: { fs: spy.fs },
        ...(c.supported
          ? {
              clientCapabilities: { elicitation: {} },
              onElicit: () => {
                readsAtPrompt = spy.count("handle.read");
                return c.answer ?? ACCEPT;
              },
            }
          : {}),
      });
      const r = await bridge.mcp.callTool({
        name: "demo_upload",
        arguments: {
          device_id: "d-test",
          local_path: path.join(root, "f.bin"),
        },
      });
      assert.equal(bridge.elicitations.length, c.prompted ? 1 : 0);
      if (c.prompted) {
        assert.equal(
          bridge.elicitations[0]?.message,
          "Upload f.bin (100.0 kB) from this computer to an Agentfy device?",
        );
        const params = bridge.elicitations[0] as
          | { requestedSchema?: unknown }
          | undefined;
        assert.deepEqual(params?.requestedSchema, {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Upload" } },
          required: ["confirm"],
        });
        assert.equal(readsAtPrompt, 0, "no byte read before the prompt");
      }
      if (c.uploaded) {
        assert.equal(r.isError, undefined);
        assert.equal(sink.completed.size, 1);
      } else {
        assert.equal(r.isError, true);
        assert.deepEqual(texts(r), [c.text]);
        assert.equal(sink.calls.length, 0);
        assert.equal(spy.count("handle.read"), 0);
      }
    });
  }

  test("the prompt never shows the local path", async () => {
    bridge = await startBridge(dash, {
      caps: CAPS,
      localFiles: {
        allowRoots: [{ configured: root, real: root }],
        allowDotfiles: false,
        downloadDir: null,
        maxFileBytes: 200 * 1024 * 1024,
      },
      clientCapabilities: { elicitation: {} },
    });
    await bridge.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d-test", local_path: "sub/nested.txt" },
    });
    assert.ok(!String(bridge.elicitations[0]?.message).includes(tmp));
    assert.ok(String(bridge.elicitations[0]?.message).includes("nested.txt"));
  });

  test("a failing elicitation counts as declined", async () => {
    bridge = await startBridge(dash, {
      caps: CAPS,
      localFiles: {
        allowRoots: [{ configured: root, real: root }],
        allowDotfiles: false,
        downloadDir: null,
        maxFileBytes: 200 * 1024 * 1024,
      },
      clientCapabilities: { elicitation: {} },
      onElicit: () => {
        throw errno("EBOOM");
      },
    });
    const r = await bridge.mcp.callTool({
      name: "demo_upload",
      arguments: { device_id: "d-test", local_path: "f.bin" },
    });
    assert.deepEqual(texts(r), [
      "[bridge.upload_declined] the user declined the upload",
    ]);
  });
});

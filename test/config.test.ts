import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import {
  checkNodeVersion,
  ConfigError,
  isForbiddenRoot,
  parseArgs,
  resolveLocalFiles,
  ROOTS_REFUSED_MESSAGE,
  SSE_REMOVED_MESSAGE,
  type BridgeOptions,
  type RootContext,
} from "../src/config.js";

const HOME = "/home/tester";
const BASE_ENV = {
  DASHBOARD_URL: "https://dash.example.test",
  DASHBOARD_API_KEY: "k-test",
};

function run(
  argv: string[],
  env: NodeJS.ProcessEnv = BASE_ENV,
): {
  options: BridgeOptions;
  warnings: string[];
} {
  const r = parseArgs(argv, env, HOME);
  assert.equal(r.kind, "run");
  if (r.kind !== "run") throw new Error("unreachable");
  return { options: r.options, warnings: r.warnings };
}

function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    assert.ok(
      err instanceof ConfigError,
      `expected ConfigError, got ${String(err)}`,
    );
    return err;
  }
  assert.fail("expected a ConfigError");
}

describe("parseArgs: flags and env forms", () => {
  test("defaults", () => {
    const { options, warnings } = run([]);
    assert.deepEqual(warnings, []);
    assert.equal(options.dashboardUrl, "https://dash.example.test");
    assert.equal(options.apiKey, "k-test");
    assert.equal(options.logLevel, "info");
    assert.equal(options.timeoutMs, undefined);
    assert.deepEqual(options.allowDirs, []);
    assert.equal(options.allowDotfiles, false);
    assert.equal(
      options.downloadDir,
      path.join(HOME, "Downloads", "agentfy-mcp"),
    );
    assert.equal(options.maxFileMb, 200);
    assert.equal(options.maxCallS, 45);
    assert.equal(options.confirmUploads, "auto");
    assert.equal(options.noImages, false);
    assert.equal(options.catalogRefreshS, undefined);
    assert.equal(options.allowInsecureHttp, false);
    assert.deepEqual(options.filters, {
      includeTags: [],
      excludeTags: [],
      includeTools: [],
      excludeTools: [],
      readOnly: false,
    });
  });

  test("every flag, including --flag=value", () => {
    const { options } = run([
      "--api-key=cli-key",
      "--dashboard-url",
      "https://other.example.test/prefix/",
      "--log-level",
      "debug",
      "--timeout-ms",
      "60000",
      "--allow-dir",
      "~/proj",
      "--allow-dir=/data/in",
      "--allow-dotfiles",
      "--download-dir",
      "~/dl",
      "--max-file-mb",
      "50",
      "--max-call-s",
      "120",
      "--confirm-uploads",
      "always",
      "--no-images",
      "--include-tags",
      "core,screen",
      "--include-tags",
      "files",
      "--exclude-tags",
      "admin",
      "--include-tools",
      "tool_a, tool_b",
      "--exclude-tools",
      "tool_c",
      "--read-only",
      "--catalog-refresh-s",
      "0",
      "--transport",
      "stdio",
    ]);
    assert.equal(options.apiKey, "cli-key");
    assert.equal(options.dashboardUrl, "https://other.example.test/prefix");
    assert.equal(options.logLevel, "debug");
    assert.equal(options.timeoutMs, 60000);
    assert.deepEqual(options.allowDirs, [path.join(HOME, "proj"), "/data/in"]);
    assert.equal(options.allowDotfiles, true);
    assert.equal(options.downloadDir, path.join(HOME, "dl"));
    assert.equal(options.maxFileMb, 50);
    assert.equal(options.maxCallS, 120);
    assert.equal(options.confirmUploads, "always");
    assert.equal(options.noImages, true);
    assert.deepEqual(options.filters, {
      includeTags: ["core", "screen", "files"],
      excludeTags: ["admin"],
      includeTools: ["tool_a", "tool_b"],
      excludeTools: ["tool_c"],
      readOnly: true,
    });
    assert.equal(options.catalogRefreshS, 0);
  });

  test("env forms", () => {
    const { options } = run([], {
      ...BASE_ENV,
      MCP_LOG_LEVEL: "warn",
      AGENTFY_TIMEOUT_MS: "45000",
      AGENTFY_ALLOW_DIRS: ["/a", "~/b", ""].join(path.delimiter),
      AGENTFY_DOWNLOAD_DIR: "/tmp/agentfy-dl",
      AGENTFY_MAX_CALL_S: "30",
      AGENTFY_CONFIRM_UPLOADS: "never",
      AGENTFY_NO_IMAGES: "1",
    });
    assert.equal(options.logLevel, "warn");
    assert.equal(options.timeoutMs, 45000);
    assert.deepEqual(options.allowDirs, ["/a", path.join(HOME, "b")]);
    assert.equal(options.downloadDir, "/tmp/agentfy-dl");
    assert.equal(options.maxCallS, 30);
    assert.equal(options.confirmUploads, "never");
    assert.equal(options.noImages, true);
  });

  test("CLI wins over env; --allow-dir replaces AGENTFY_ALLOW_DIRS", () => {
    const { options } = run(["--allow-dir", "/cli", "--max-call-s", "20"], {
      ...BASE_ENV,
      AGENTFY_ALLOW_DIRS: "/env",
      AGENTFY_MAX_CALL_S: "300",
    });
    assert.deepEqual(options.allowDirs, ["/cli"]);
    assert.equal(options.maxCallS, 20);
  });

  test("--no-download / AGENTFY_NO_DOWNLOAD=1 disable downloads", () => {
    assert.equal(run(["--no-download"]).options.downloadDir, null);
    assert.equal(
      run([], { ...BASE_ENV, AGENTFY_NO_DOWNLOAD: "true" }).options.downloadDir,
      null,
    );
    const { options, warnings } = run([
      "--no-download",
      "--download-dir",
      "/x",
    ]);
    assert.equal(options.downloadDir, null);
    assert.match(warnings[0] ?? "", /--download-dir is ignored/);
  });

  test("NaN guards: non-numeric numbers are refused (exit 2)", () => {
    for (const argv of [
      ["--timeout-ms", "abc"],
      ["--max-call-s", ""],
      ["--max-file-mb", "1.5"],
      ["--catalog-refresh-s", "soon"],
    ]) {
      const e = configError(() => parseArgs(argv, BASE_ENV, HOME));
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /whole number/);
    }
    const e = configError(() =>
      parseArgs([], { ...BASE_ENV, AGENTFY_TIMEOUT_MS: "NaN" }, HOME),
    );
    assert.match(e.message, /AGENTFY_TIMEOUT_MS must be a whole number/);
  });

  test("out-of-range numbers are clamped with a warning", () => {
    const { options, warnings } = run([
      "--max-file-mb",
      "500",
      "--max-call-s",
      "5",
      "--timeout-ms",
      "999999",
      "--catalog-refresh-s",
      "5",
    ]);
    assert.equal(options.maxFileMb, 200);
    assert.equal(options.maxCallS, 10);
    assert.equal(options.timeoutMs, 120000);
    assert.equal(options.catalogRefreshS, 30);
    assert.equal(warnings.length, 4);
  });

  test("enums and env booleans are validated", () => {
    assert.equal(
      configError(() =>
        parseArgs(["--confirm-uploads", "maybe"], BASE_ENV, HOME),
      ).exitCode,
      2,
    );
    assert.equal(
      configError(() => parseArgs(["--log-level", "loud"], BASE_ENV, HOME))
        .exitCode,
      2,
    );
    assert.match(
      configError(() =>
        parseArgs([], { ...BASE_ENV, AGENTFY_NO_IMAGES: "sometimes" }, HOME),
      ).message,
      /AGENTFY_NO_IMAGES must be 1 or 0/,
    );
    assert.equal(
      run([], { ...BASE_ENV, AGENTFY_NO_IMAGES: "0" }).options.noImages,
      false,
    );
  });

  test("--transport sse and --port exit 2 with the SSE removal message", () => {
    for (const argv of [
      ["--transport", "sse"],
      ["--port", "3001"],
      ["--transport=sse"],
    ]) {
      const e = configError(() => parseArgs(argv, BASE_ENV, HOME));
      assert.equal(e.exitCode, 2);
      assert.equal(e.message, SSE_REMOVED_MESSAGE);
    }
    assert.equal(
      configError(() => parseArgs(["--transport", "ws"], BASE_ENV, HOME))
        .exitCode,
      2,
    );
  });

  test("--allow-roots exits 2", () => {
    const e = configError(() => parseArgs(["--allow-roots"], BASE_ENV, HOME));
    assert.equal(e.exitCode, 2);
    assert.equal(e.message, ROOTS_REFUSED_MESSAGE);
  });

  test("unknown arguments and missing values", () => {
    const unknown = configError(() =>
      parseArgs(["--frobnicate"], BASE_ENV, HOME),
    );
    assert.equal(unknown.exitCode, 1);
    assert.equal(unknown.showHelp, true);
    assert.equal(
      configError(() => parseArgs(["--allow-dir"], BASE_ENV, HOME)).exitCode,
      2,
    );
    assert.equal(
      configError(() => parseArgs(["--read-only=yes"], BASE_ENV, HOME))
        .exitCode,
      2,
    );
  });

  test("help and version need no credentials", () => {
    assert.deepEqual(parseArgs(["--help"], {}, HOME), { kind: "help" });
    assert.deepEqual(parseArgs(["-v"], {}, HOME), { kind: "version" });
  });

  test("missing URL or key exits 1", () => {
    assert.equal(
      configError(() => parseArgs([], { DASHBOARD_API_KEY: "k" }, HOME))
        .exitCode,
      1,
    );
    assert.equal(
      configError(() =>
        parseArgs([], { DASHBOARD_URL: "https://x.test" }, HOME),
      ).exitCode,
      1,
    );
  });

  test("HTTPS rule: http:// only for loopback or with --allow-insecure-http", () => {
    for (const url of [
      "http://127.0.0.1:3000",
      "http://localhost:3000/",
      "http://[::1]:8080",
    ]) {
      assert.equal(
        run([], { ...BASE_ENV, DASHBOARD_URL: url }).options.dashboardUrl,
        url.replace(/\/$/, ""),
      );
    }
    const refused = configError(() =>
      parseArgs(
        [],
        { ...BASE_ENV, DASHBOARD_URL: "http://dash.example.test" },
        HOME,
      ),
    );
    assert.equal(refused.exitCode, 2);
    assert.match(refused.message, /plain http/);
    assert.equal(
      run(["--allow-insecure-http"], {
        ...BASE_ENV,
        DASHBOARD_URL: "http://dash.example.test",
      }).options.dashboardUrl,
      "http://dash.example.test",
    );
    for (const url of [
      "ftp://x.test",
      "https://u:p@x.test",
      "https://x.test/?a=1",
      "not a url",
    ]) {
      assert.equal(
        configError(() =>
          parseArgs([], { ...BASE_ENV, DASHBOARD_URL: url }, HOME),
        ).exitCode,
        2,
      );
    }
  });
});

describe("isForbiddenRoot", () => {
  const posix: RootContext = { home: "/Users/me", platform: "darwin", env: {} };

  test("posix rules", () => {
    assert.match(isForbiddenRoot("/", posix, false) ?? "", /filesystem root/);
    assert.match(
      isForbiddenRoot("/Users/me", posix, false) ?? "",
      /home folder/,
    );
    assert.match(isForbiddenRoot("/Users", posix, false) ?? "", /home folder/);
    assert.match(
      isForbiddenRoot("/Users/me/Library/x", posix, false) ?? "",
      /~\/Library/,
    );
    assert.match(
      isForbiddenRoot("/Users/me/.ssh", posix, false) ?? "",
      /hidden/,
    );
    assert.match(
      isForbiddenRoot("/Users/me/work/.git/x", posix, false) ?? "",
      /hidden/,
    );
    assert.equal(isForbiddenRoot("/Users/me/.config/x", posix, true), null);
    assert.equal(isForbiddenRoot("/Users/me/Desktop/proj", posix, false), null);
    assert.equal(isForbiddenRoot("/Users/me/..data", posix, true), null);
    assert.equal(
      isForbiddenRoot("/srv/.hidden", posix, false),
      null,
      "dot rule applies under home only",
    );
    assert.equal(isForbiddenRoot("/srv/data", posix, false), null);
  });

  test("homeReal is checked too", () => {
    const ctx: RootContext = {
      home: "/home/me",
      homeReal: "/mnt/h/me",
      platform: "linux",
      env: {},
    };
    assert.match(isForbiddenRoot("/mnt/h", ctx, false) ?? "", /home folder/);
    assert.match(isForbiddenRoot("/mnt/h/me/.aws", ctx, false) ?? "", /hidden/);
  });

  test("win32 rules", () => {
    const win: RootContext = {
      home: "C:\\Users\\me",
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      },
    };
    assert.match(isForbiddenRoot("C:\\", win, false) ?? "", /filesystem root/);
    assert.match(isForbiddenRoot("C:\\Users", win, false) ?? "", /home folder/);
    assert.match(
      isForbiddenRoot("c:\\users\\ME", win, false) ?? "",
      /home folder/,
    );
    assert.match(
      isForbiddenRoot("C:\\Users\\me\\AppData\\Roaming\\x", win, false) ?? "",
      /APPDATA/,
    );
    assert.match(
      isForbiddenRoot("C:\\Users\\me\\.ssh", win, false) ?? "",
      /hidden/,
    );
    assert.equal(
      isForbiddenRoot("C:\\Users\\me\\Documents\\proj", win, false),
      null,
    );
    assert.equal(
      isForbiddenRoot("D:\\data", win, false),
      null,
      "another drive does not contain home",
    );
  });

  test("darwin: /System/Volumes/Data is a filesystem root and its names of home folders are checked too", () => {
    const data = "/System/Volumes/Data";
    assert.match(isForbiddenRoot(data, posix, false) ?? "", /filesystem root/);
    assert.match(
      isForbiddenRoot(`${data}/Users`, posix, false) ?? "",
      /home folder/,
    );
    assert.match(
      isForbiddenRoot(`${data}/Users/me`, posix, false) ?? "",
      /home folder/,
    );
    assert.match(
      isForbiddenRoot(`${data}/Users/me/Library/Preferences`, posix, false) ??
        "",
      /~\/Library/,
    );
    assert.match(
      isForbiddenRoot(`${data}/Users/me/.config`, posix, false) ?? "",
      /hidden/,
    );
    assert.equal(
      isForbiddenRoot(`${data}/Users/me/agentfy-share`, posix, false),
      null,
    );
    assert.equal(
      isForbiddenRoot(
        `${data}/Users/me`,
        { ...posix, platform: "linux" },
        false,
      ),
      null,
      "the firmlink rule is macOS only",
    );
  });

  test("darwin: a folder above the data volume contains home through it", () => {
    // /System/Volumes/Data/Users/me is home, so /System/Volumes holds it.
    for (const r of ["/System/Volumes", "/System"]) {
      assert.match(isForbiddenRoot(r, posix, false) ?? "", /home folder/, r);
      assert.equal(
        isForbiddenRoot(r, { ...posix, platform: "linux" }, false),
        null,
        "macOS only",
      );
    }
    const real: RootContext = { ...posix, homeReal: "/Users/me" };
    assert.match(
      isForbiddenRoot("/System/Volumes", real, false) ?? "",
      /home folder/,
    );
    assert.equal(isForbiddenRoot("/System/Library", posix, false), null);
    assert.equal(
      isForbiddenRoot("/System/Volumes/Preboot", posix, false),
      null,
    );
  });
});

describe("resolveLocalFiles: startup checks", () => {
  let tmp: string;
  let home: string;
  let ctx: RootContext;

  before(() => {
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "agentfy-cfg-")),
    );
    home = path.join(tmp, "home", "me");
    for (const d of [
      "proj",
      "Library/x",
      ".ssh",
      "work/.hidden",
      "Downloads",
    ]) {
      fs.mkdirSync(path.join(home, d), { recursive: true });
    }
    fs.writeFileSync(path.join(home, "proj", "file.txt"), "x");
    fs.symlinkSync(path.join(home, "proj"), path.join(home, "proj-link"));
    ctx = { home, platform: process.platform, env: {} };
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const opts = (allowDirs: string[], extra: Partial<BridgeOptions> = {}) => ({
    allowDirs,
    allowDotfiles: false,
    downloadDir: null as string | null,
    maxFileMb: 200,
    ...extra,
  });

  test("an allowed folder passes and is stored as configured + realpath", () => {
    const r = resolveLocalFiles(opts([path.join(home, "proj-link")]), ctx);
    assert.deepEqual(r.allowRoots, [
      {
        configured: path.join(home, "proj-link"),
        real: path.join(home, "proj"),
      },
    ]);
    assert.equal(r.maxFileBytes, 200 * 1024 * 1024);
  });

  test("duplicate roots collapse", () => {
    const r = resolveLocalFiles(
      opts([path.join(home, "proj"), path.join(home, "proj-link")]),
      ctx,
    );
    assert.equal(r.allowRoots.length, 1);
  });

  for (const [label, dir, rule] of [
    ["/", () => "/", /filesystem root/],
    ["$HOME", () => home, /home folder/],
    ["the parent of home", () => path.dirname(home), /home folder/],
    ["~/Library/x", () => path.join(home, "Library", "x"), /Library/],
    ["~/.ssh", () => path.join(home, ".ssh"), /hidden/],
    [
      "a dot folder below home",
      () => path.join(home, "work", ".hidden"),
      /hidden/,
    ],
  ] as const) {
    test(`refuses allow-dir ${label} (exit 2, names the rule)`, () => {
      const e = configError(() => resolveLocalFiles(opts([dir()]), ctx));
      assert.equal(e.exitCode, 2);
      assert.match(e.message, rule);
    });
  }

  test("--allow-dotfiles permits a dot folder below home", () => {
    const r = resolveLocalFiles(
      opts([path.join(home, ".ssh")], { allowDotfiles: true }),
      ctx,
    );
    assert.equal(r.allowRoots.length, 1);
  });

  test("allow-dir must exist and be a folder", () => {
    assert.match(
      configError(() => resolveLocalFiles(opts([path.join(home, "nope")]), ctx))
        .message,
      /does not exist/,
    );
    assert.match(
      configError(() =>
        resolveLocalFiles(opts([path.join(home, "proj", "file.txt")]), ctx),
      ).message,
      /not a folder/,
    );
  });

  test("download dir is checked lexically with no filesystem call", () => {
    const downloadDir = path.join(home, "Downloads", "agentfy-mcp-not-created");
    const spies = (
      [
        "realpathSync",
        "statSync",
        "lstatSync",
        "mkdirSync",
        "existsSync",
        "accessSync",
        "openSync",
      ] as const
    ).map((m) => mock.method(fs, m));
    const native = mock.method(fs.realpathSync, "native");
    try {
      const r = resolveLocalFiles(opts([], { downloadDir }), ctx);
      assert.equal(r.downloadDir, downloadDir);
      for (const s of [...spies, native]) assert.equal(s.mock.callCount(), 0);
    } finally {
      for (const s of [...spies, native]) s.mock.restore();
    }
    assert.equal(fs.existsSync(downloadDir), false, "not created at startup");
  });

  /**
   * Runs `fn` while lstat of each alias reports the identity of its
   * target, the way a bind mount or a firmlink does.
   */
  const withAliases = <T>(aliases: Record<string, string>, fn: () => T): T => {
    const lstatSync = fs.lstatSync;
    const m = mock.method(fs, "lstatSync", ((
      p: fs.PathLike,
      o?: fs.StatSyncOptions,
    ) =>
      lstatSync.call(fs, aliases[String(p)] ?? p, o)) as typeof fs.lstatSync);
    try {
      return fn();
    } finally {
      m.mock.restore();
    }
  };

  test("another name for home, its parent, ~/Library or a dot folder under home is refused (dev/ino)", () => {
    const bind = path.join(tmp, "bind");
    const parentBind = path.join(tmp, "parent-bind");
    const libBind = path.join(tmp, "lib-bind");
    const sshBind = path.join(tmp, "ssh-bind");
    for (const d of [
      path.join(bind, "proj"),
      path.join(bind, "work", ".hidden"),
      parentBind,
      path.join(libBind, "x"),
      sshBind,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const aliases = {
      [bind]: home,
      [parentBind]: path.dirname(home),
      [libBind]: path.join(home, "Library"),
      [sshBind]: path.join(home, ".ssh"),
    };
    withAliases(aliases, () => {
      for (const [dir, rule] of [
        [bind, /home folder/],
        [parentBind, /home folder/],
        [libBind, /~\/Library/],
        [path.join(libBind, "x"), /~\/Library/],
        [sshBind, /hidden/],
        [path.join(bind, "work", ".hidden"), /hidden/],
      ] as const) {
        const e = configError(() => resolveLocalFiles(opts([dir]), ctx));
        assert.equal(e.exitCode, 2);
        assert.match(e.message, rule, dir);
      }
      const ok = resolveLocalFiles(opts([path.join(bind, "proj")]), ctx);
      assert.equal(
        ok.allowRoots.length,
        1,
        "a project folder under it is fine",
      );
      const dots = resolveLocalFiles(
        opts([sshBind, path.join(bind, "work", ".hidden")], {
          allowDotfiles: true,
        }),
        ctx,
      );
      assert.equal(dots.allowRoots.length, 2, "--allow-dotfiles permits both");
    });
  });

  /**
   * Runs `fn` while every folder in or below a `mounts` entry reports
   * another device (a mount point on home's chain), and lstat of each
   * alias reports its target, the way the source of a bind mount does.
   */
  const withMounts = <T>(
    mounts: readonly string[],
    aliases: Record<string, string>,
    fn: () => T,
  ): T => {
    const lstatSync = fs.lstatSync;
    const realpath = fs.realpathSync.native;
    const m = mock.method(fs, "lstatSync", ((
      p: fs.PathLike,
      o?: fs.StatSyncOptions,
    ) => {
      const target = aliases[String(p)] ?? String(p);
      const st = lstatSync.call(fs, target, o) as fs.BigIntStats;
      let real = target;
      try {
        real = path.join(realpath(path.dirname(target)), path.basename(target));
      } catch {
        /* keep target */
      }
      const shifted = mounts.some(
        (mp) => real === mp || real.startsWith(mp + path.sep),
      );
      if (!shifted || !o?.bigint) return st;
      return Object.create(st, { dev: { value: st.dev + 1000n } });
    }) as typeof fs.lstatSync);
    try {
      return fn();
    } finally {
      m.mock.restore();
    }
  };

  test("a folder holding the source of a mount on home's chain, under the mount point's name, is refused", () => {
    // home is a mount point bound from <disk-a>/me.
    const diskA = path.join(tmp, "disk-a");
    fs.mkdirSync(path.join(diskA, "me"), { recursive: true });
    fs.mkdirSync(path.join(diskA, "other"), { recursive: true });
    withMounts([home], { [path.join(diskA, "me")]: home }, () => {
      const e = configError(() => resolveLocalFiles(opts([diskA]), ctx));
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /home folder/);
      const ok = resolveLocalFiles(opts([path.join(diskA, "other")]), ctx);
      assert.equal(ok.allowRoots.length, 1, "a sibling of the source is fine");
    });

    // home's parent is a mount point bound from <disk-b>/home; a symlink
    // named like it inside a root does not put home inside that root.
    const parent = path.dirname(home);
    const diskB = path.join(tmp, "disk-b");
    const linkRoot = path.join(tmp, "link-root");
    fs.mkdirSync(path.join(diskB, "home", "me"), { recursive: true });
    fs.mkdirSync(linkRoot);
    fs.symlinkSync(parent, path.join(linkRoot, path.basename(parent)));
    withMounts(
      [parent],
      {
        [path.join(diskB, "home")]: parent,
        [path.join(diskB, "home", "me")]: home,
      },
      () => {
        const e = configError(() => resolveLocalFiles(opts([diskB]), ctx));
        assert.match(e.message, /home folder/);
        const ok = resolveLocalFiles(opts([linkRoot]), ctx);
        assert.equal(ok.allowRoots.length, 1, "a symlink is not a mount");
      },
    );
  });

  test("win32: network and device paths are refused as written, before anything touches them", () => {
    const win: RootContext = {
      home: "C:\\Users\\me",
      platform: "win32",
      env: {},
    };
    const spies = (
      ["realpathSync", "statSync", "lstatSync", "readdirSync"] as const
    ).map((m) => mock.method(fs, m));
    const native = mock.method(fs.realpathSync, "native");
    try {
      for (const dir of [
        "\\\\localhost\\C$\\Users\\me",
        "//server/share/proj",
        "\\\\?\\C:\\Users\\me\\proj",
        "\\\\.\\C:\\proj",
      ]) {
        const e = configError(() => resolveLocalFiles(opts([dir]), win));
        assert.equal(e.exitCode, 2);
        assert.match(e.message, /network \(UNC\) or device path/, dir);
      }
      const e = configError(() =>
        resolveLocalFiles(
          opts([], { downloadDir: "\\\\localhost\\C$\\Users\\me\\dl" }),
          win,
        ),
      );
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /^Download folder .* network \(UNC\)/);
      for (const s of [...spies, native]) {
        for (const c of s.mock.calls) {
          assert.doesNotMatch(String(c.arguments[0]), /^[\\/]{2}/);
        }
      }
    } finally {
      for (const s of [...spies, native]) s.mock.restore();
    }
  });

  test(
    "macOS: /System/Volumes/Data names of home and its folders are refused",
    { skip: process.platform !== "darwin" },
    () => {
      // tmp lives under /private, which the data volume holds too, so
      // `${data}${tmp}` is the same folder by another name.
      const data = "/System/Volumes/Data";
      for (const [dir, rule] of [
        [data, /filesystem root/],
        ["/System/Volumes", /home folder/],
        ["/System", /home folder/],
        [data + home, /home folder/],
        [data + path.dirname(home), /home folder/],
        [data + path.join(home, "Library", "x"), /~\/Library/],
        [data + path.join(home, ".ssh"), /hidden/],
        [data + path.join(home, "work", ".hidden"), /hidden/],
      ] as const) {
        const e = configError(() => resolveLocalFiles(opts([dir]), ctx));
        assert.match(e.message, rule, dir);
      }
      const ok = resolveLocalFiles(opts([data + path.join(home, "proj")]), ctx);
      assert.equal(ok.allowRoots.length, 1);

      // The real home folder (read-only checks).
      const me = os.homedir();
      const real: RootContext = { home: me, platform: "darwin", env: {} };
      const dirs = [
        "/System/Volumes",
        data + me,
        data + path.dirname(me),
        data + path.join(me, "Library", "Preferences"),
      ].filter((d) => fs.existsSync(d));
      for (const dir of dirs) {
        const e = configError(() => resolveLocalFiles(opts([dir]), real));
        assert.match(e.message, /home folder|~\/Library/, dir);
      }
    },
  );

  test("a forbidden download dir stops the bridge (exit 2)", () => {
    for (const d of [
      home,
      path.join(home, "Library", "dl"),
      path.join(home, ".cache"),
      "/",
    ]) {
      const e = configError(() =>
        resolveLocalFiles(opts([], { downloadDir: d }), ctx),
      );
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /Download folder/);
    }
  });
});

test("checkNodeVersion", () => {
  assert.equal(checkNodeVersion("20.3.0"), null);
  assert.equal(checkNodeVersion("22.11.0"), null);
  assert.match(checkNodeVersion("20.2.9") ?? "", /needs Node\.js 20\.3\.0/);
  assert.match(checkNodeVersion("18.20.4") ?? "", /needs Node\.js/);
});

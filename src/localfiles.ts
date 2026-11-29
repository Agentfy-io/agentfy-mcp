// Local file access for bridge-filled parameters (spec C3.3).
//
// Reads (upload direction), `confineRead()`:
//   1. a string of ≤ 4096 bytes without NUL;
//   2. lexical checks BEFORE any filesystem call: win32 UNC / device /
//      drive-relative / alternate-data-stream forms, `~/` expansion,
//      relative paths against the first allowed folder, containment in an
//      allowed folder (as configured or as its startup realpath), no dot
//      segments, the secret-name deny list;
//   3. realpath, containment of the realpath in an allowed folder's
//      realpath, dot segments and the deny list again;
//   4. lstat: a regular file with one link; open with O_NOFOLLOW |
//      O_NONBLOCK; after open the realpath is unchanged and fstat matches
//      lstat (dev, ino, size). Every later read uses that descriptor only.
// Residual race (documented): someone with local write access inside an
// allowed folder can still change the file's contents after the checks;
// the dashboard's sha256 check then fails the upload.
//
// Writes (download direction), `DownloadStore`: the folder is created on
// the first download only (mode 0700); isForbiddenRoot and the identity
// rules run on the path it would resolve to before it is created and on
// its realpath after, and a refusal names the rule; names are sanitized
// and get `.bin` unless their extension is on the allowlist; data goes to
// `.agentfy-<key>.part` (O_EXCL, 0600) with a `.agentfy-<key>.json`
// sidecar for resuming; the final file is hard-linked into place (never
// overwriting) with mode 0644.
//
// Only sanitized basenames ever leave this machine; full paths are logged
// at debug level only.

import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AllowedRoot,
  ancestry,
  buildRootGuards,
  defaultRootContext,
  guardTargets,
  identityRule,
  isForbiddenRoot,
  NOT_A_FOLDER_RULE,
  type RootContext,
  type RootGuards,
  type StatIdentity,
  type TailProbe,
} from "./config.js";
import { logger } from "./utils/logger.js";

// ─── Filesystem seam ──────────────────────────────────────────────────
// Everything below goes through this interface so tests can count calls
// (the lexical checks must make none) and inject failures.

export interface LocalHandle {
  /** pread; returns the bytes read. */
  read(
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<number>;
  /** pwrite; returns the bytes written. */
  write(
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<number>;
  stat(): Promise<BigIntStats>;
  chmod(mode: number): Promise<void>;
  close(): Promise<void>;
}

export interface LocalFs {
  /** realpath(3) semantics (`fs.realpath.native`). */
  realpath(p: string): Promise<string>;
  lstat(p: string): Promise<BigIntStats>;
  open(p: string, flags: number, mode?: number): Promise<LocalHandle>;
  /** `mkdir -p` with `mode` for the folders it creates. */
  mkdir(p: string, mode: number): Promise<void>;
  readdir(p: string): Promise<string[]>;
  /** Hard link; fails with EEXIST when `target` exists. */
  link(existing: string, target: string): Promise<void>;
  /** Copy that fails with EEXIST when `target` exists. */
  copyFileExclusive(src: string, target: string): Promise<void>;
  unlink(p: string): Promise<void>;
  writeFile(p: string, data: string): Promise<void>;
}

class NodeHandle implements LocalHandle {
  constructor(private readonly fh: fsp.FileHandle) {}
  async read(
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<number> {
    return (await this.fh.read(buf, offset, length, position)).bytesRead;
  }
  async write(
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<number> {
    return (await this.fh.write(buf, offset, length, position)).bytesWritten;
  }
  stat(): Promise<BigIntStats> {
    return this.fh.stat({ bigint: true });
  }
  chmod(mode: number): Promise<void> {
    return this.fh.chmod(mode);
  }
  close(): Promise<void> {
    return this.fh.close();
  }
}

/** The real filesystem (`fs/promises`; realpath is the native one). */
export const nodeFs: LocalFs = {
  realpath: (p) => fsp.realpath(p),
  lstat: (p) => fsp.lstat(p, { bigint: true }),
  open: async (p, flags, mode) =>
    new NodeHandle(await fsp.open(p, flags, mode)),
  mkdir: async (p, mode) => {
    await fsp.mkdir(p, { recursive: true, mode });
  },
  readdir: (p) => fsp.readdir(p),
  link: (existing, target) => fsp.link(existing, target),
  copyFileExclusive: (src, target) =>
    fsp.copyFile(src, target, fs.constants.COPYFILE_EXCL),
  unlink: (p) => fsp.unlink(p),
  writeFile: (p, data) => fsp.writeFile(p, data),
};

const C = fs.constants;
// Flags that do not exist on the platform are 0 (C3.3 rule 7).
const O_NOFOLLOW = C.O_NOFOLLOW ?? 0;
const O_NONBLOCK = C.O_NONBLOCK ?? 0;
const READ_FLAGS = C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

// ─── Names ────────────────────────────────────────────────────────────

/** C3.3 rule 6 (always applied, case-insensitive). */
export const SECRET_NAME_RE =
  /^(id_[a-z0-9_]+(\.pub)?|.*\.(pem|key|p12|pfx|p8|kdbx|ovpn|ppk|keychain|keychain-db|mobileprovision|keystore|jks|gpg|tfstate|age)|authkey_.*|credentials(\..*)?|.*service-account.*\.json|known_hosts|authorized_keys|cookies|login data|wallet\.dat)$/i;

/** C3.3 write rule 2: extensions kept as they are; anything else gets `.bin`. */
export const DOWNLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  "jpg",
  "jpeg",
  "png",
  "heic",
  "heif",
  "gif",
  "webp",
  "mp4",
  "mov",
  "m4v",
  "txt",
  "log",
  "json",
  "csv",
  "xml",
  "pdf",
  "db",
  "sqlite",
]);

export const MAX_NAME_CHARS = 200;
/** Leaves room for " (99)" and ".bin" under the usual 255-byte limit. */
const MAX_DOWNLOAD_NAME_BYTES = 200;
const DEFAULT_DOWNLOAD_NAME = "agentfy-download";
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

function extensionOf(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/**
 * Cuts `name` to `maxChars` UTF-16 code units (the unit the dashboard's
 * schema counts; it also bounds code points) and `maxBytes` UTF-8 bytes,
 * keeping a short extension. Whole code points are removed, so no lone
 * surrogate is left.
 */
function fitName(name: string, maxChars: number, maxBytes: number): string {
  const fits = (s: string) =>
    s.length <= maxChars && Buffer.byteLength(s) <= maxBytes;
  if (fits(name)) return name;
  const { stem, ext } = extensionOf(name);
  const keepExt = ext.length > 0 && ext.length <= 16 ? ext : "";
  const chars = Array.from(keepExt ? stem : name);
  while (chars.length > 0 && !fits(chars.join("") + keepExt)) chars.pop();
  return chars.join("") + keepExt;
}

/**
 * C3.3 rule 8: `[A-Za-z0-9 ._()-]` and Unicode letters are kept (after
 * NFC normalization), everything else becomes `_`; no leading dot (or
 * space); trailing dots and spaces are removed; ≤ 200 UTF-16 code units.
 * May return "".
 */
export function sanitizeBasename(raw: string): string {
  const cleaned = raw
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}A-Za-z0-9 ._()-]/gu, "_")
    .replace(/^[. ]+/, "")
    .replace(/[. ]+$/, "");
  return fitName(cleaned, MAX_NAME_CHARS, Number.POSITIVE_INFINITY);
}

/**
 * C3.3 write rule 2: the sanitized name, `agentfy-download` when empty,
 * `.bin` appended unless the extension is on the allowlist (so `.zip` →
 * `.zip.bin`); win32 device names get a `_` prefix.
 */
export function downloadFileName(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  let name = sanitizeBasename(raw ?? "") || DEFAULT_DOWNLOAD_NAME;
  const ext = extensionOf(name).ext.slice(1).toLowerCase();
  if (!DOWNLOAD_EXTENSIONS.has(ext)) name += ".bin";
  if (platform === "win32" && WIN_RESERVED_RE.test(name)) name = "_" + name;
  return fitName(name, MAX_NAME_CHARS, MAX_DOWNLOAD_NAME_BYTES);
}

/** `name (n).ext` for the n-th collision (C3.3 write rule 4). */
export function numberedName(name: string, n: number): string {
  if (n === 0) return name;
  const { stem, ext } = extensionOf(name);
  return `${stem} (${n})${ext}`;
}

// ─── Reads (confine) ──────────────────────────────────────────────────

export type DenyCode =
  | "bridge.local_file_denied"
  | "bridge.local_read_disabled";

export class LocalFileChanged extends Error {
  override readonly name = "LocalFileChanged";
}

export class TransferAborted extends Error {
  override readonly name = "TransferAborted";
}

/** An allowed, opened local file. Reads use the descriptor only. */
export interface LocalFile {
  readonly size: number;
  /** Sanitized basename (the only part of the path sent to the dashboard). */
  readonly basename: string;
  /** Realpath (debug logging only). */
  readonly realPath: string;
  /** Exactly `length` bytes at `position`; {@link LocalFileChanged} on a short read. */
  read(position: number, length: number): Promise<Buffer>;
  /** Lowercase hex sha256 of the whole file (streamed over the descriptor). */
  sha256(signal?: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export type Confined =
  | { readonly ok: true; readonly file: LocalFile }
  | { readonly ok: false; readonly code: DenyCode; readonly reason: string };

export interface ReadConfig {
  readonly roots: readonly AllowedRoot[];
  readonly allowDotfiles: boolean;
  /** For `~/` expansion; defaults to the OS home folder. */
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly fs?: LocalFs;
}

export const MAX_PATH_BYTES = 4096;
const SHA_BLOCK = 1024 * 1024;

const DOTFILE_REASON =
  "hidden files and folders are not allowed (start the bridge with --allow-dotfiles to permit them)";
const OUTSIDE_REASON =
  "the file is not inside a folder allowed with --allow-dir";

function deny(reason: string): Confined {
  return { ok: false, code: "bridge.local_file_denied", reason };
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** C3.3 rule 4: `rel = relative(R, x)` is non-empty, not `..`-led, not absolute. */
function relativeInside(
  root: string,
  target: string,
  p: path.PlatformPath,
): string | null {
  const rel = p.relative(root, target);
  if (rel === "" || rel.startsWith("..") || p.isAbsolute(rel)) return null;
  return rel;
}

function hasDotSegment(rel: string, p: path.PlatformPath): boolean {
  return rel.split(p.sep).some((s) => s.startsWith("."));
}

/** Lexical win32 refusals (rule 2), before anything touches the disk. */
function win32LexicalProblem(input: string): string | null {
  if (/^[\\/]{2}/.test(input))
    return "network (UNC) and device paths are not allowed";
  if (/^[A-Za-z]:(?![\\/])/.test(input))
    return "drive-relative paths (like C:file) are not allowed";
  const rest = /^[A-Za-z]:/.test(input) ? input.slice(2) : input;
  if (rest.includes(":"))
    return "alternate data streams (name:stream) are not allowed";
  return null;
}

function expandTilde(
  input: string,
  home: string,
  p: path.PlatformPath,
): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || (p === path.win32 && input.startsWith("~\\")))
    return p.join(home, input.slice(2));
  return input;
}

/**
 * C3.3 `confine(p)`. Returns an opened {@link LocalFile} or the rule that
 * refused the path. Lexical refusals make no filesystem call at all.
 */
export async function confineRead(
  input: unknown,
  cfg: ReadConfig,
): Promise<Confined> {
  // 1. Shape.
  if (typeof input !== "string" || input.length === 0)
    return deny("the path must be a non-empty string");
  if (Buffer.byteLength(input) > MAX_PATH_BYTES)
    return deny(`the path is longer than ${MAX_PATH_BYTES} bytes`);
  if (input.includes("\0")) return deny("the path contains a NUL character");
  if (cfg.roots.length === 0) {
    return {
      ok: false,
      code: "bridge.local_read_disabled",
      reason:
        "reading local files is disabled; start the bridge with --allow-dir <folder> (or AGENTFY_ALLOW_DIRS)",
    };
  }

  // 2. Lexical checks (no filesystem call).
  const platform = cfg.platform ?? process.platform;
  const p = pathFor(platform);
  if (platform === "win32") {
    const problem = win32LexicalProblem(input);
    if (problem) return deny(problem);
  }
  const expanded = expandTilde(input, cfg.home ?? os.homedir(), p);
  const first = cfg.roots[0] as AllowedRoot;
  const lex = p.isAbsolute(expanded)
    ? p.resolve(expanded)
    : p.resolve(first.configured, expanded);
  let lexRel: string | null = null;
  for (const r of cfg.roots) {
    lexRel =
      relativeInside(r.configured, lex, p) ?? relativeInside(r.real, lex, p);
    if (lexRel !== null) break;
  }
  if (lexRel === null) return deny(OUTSIDE_REASON);
  if (!cfg.allowDotfiles && hasDotSegment(lexRel, p))
    return deny(DOTFILE_REASON);
  if (SECRET_NAME_RE.test(p.basename(lex)))
    return deny(
      "the file name looks like a key or credential; such files are never uploaded",
    );

  const lfs = cfg.fs ?? nodeFs;

  // 3. Realpath.
  let real: string;
  try {
    real = await lfs.realpath(lex);
  } catch (err) {
    return deny(
      errnoOf(err) === "ENOENT"
        ? "the file does not exist"
        : "the file cannot be accessed",
    );
  }

  // 4–6. Containment of the realpath, dot segments, deny list.
  let rel: string | null = null;
  for (const r of cfg.roots) {
    rel = relativeInside(r.real, real, p);
    if (rel !== null) break;
  }
  if (rel === null)
    return deny(
      "the path resolves outside the folders allowed with --allow-dir (symbolic link?)",
    );
  if (!cfg.allowDotfiles && hasDotSegment(rel, p)) return deny(DOTFILE_REASON);
  if (SECRET_NAME_RE.test(p.basename(real)))
    return deny(
      "the file name looks like a key or credential; such files are never uploaded",
    );

  // 7. A single-link regular file, opened without following links.
  let st: BigIntStats;
  try {
    st = await lfs.lstat(real);
  } catch {
    return deny("the file cannot be accessed");
  }
  if (st.isDirectory()) return deny("the path is a folder, not a file");
  if (!st.isFile()) return deny("the path is not a regular file");
  if (st.nlink !== 1n) return deny("the file has more than one hard link");

  let handle: LocalHandle;
  try {
    handle = await lfs.open(real, READ_FLAGS);
  } catch (err) {
    return deny(
      errnoOf(err) === "ELOOP"
        ? "the path is a symbolic link"
        : "the file cannot be opened",
    );
  }
  try {
    const again = await lfs.realpath(real);
    const fst = await handle.stat();
    if (
      again !== real ||
      !fst.isFile() ||
      fst.nlink !== 1n ||
      fst.dev !== st.dev ||
      fst.ino !== st.ino ||
      fst.size !== st.size
    ) {
      await handle.close().catch(() => undefined);
      return deny("the file changed while it was being opened");
    }
  } catch {
    await handle.close().catch(() => undefined);
    return deny("the file changed while it was being opened");
  }

  const size = Number(st.size);
  const basename = sanitizeBasename(p.basename(real)) || "file";
  return { ok: true, file: openedFile(handle, size, basename, real) };
}

function openedFile(
  handle: LocalHandle,
  size: number,
  basename: string,
  realPath: string,
): LocalFile {
  let closed = false;
  const readExact = async (position: number, length: number) => {
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = await handle.read(buf, done, length - done, position + done);
      if (n <= 0) throw new LocalFileChanged("short read");
      done += n;
    }
    return buf;
  };
  return {
    size,
    basename,
    realPath,
    read: (position, length) => readExact(position, length),
    async sha256(signal?: AbortSignal): Promise<string> {
      const hash = createHash("sha256");
      for (let pos = 0; pos < size; pos += SHA_BLOCK) {
        if (signal?.aborted) throw new TransferAborted("cancelled");
        hash.update(await readExact(pos, Math.min(SHA_BLOCK, size - pos)));
      }
      return hash.digest("hex");
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await handle.close().catch(() => undefined);
    },
  };
}

/** The `code` of a Node.js system error (e.g. `ENOENT`), if any. */
export function errnoOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

// ─── Writes (download folder) ─────────────────────────────────────────

export const PART_MAX_AGE_MS = 60 * 60 * 1000;
/** C3.3 write rule 5: bytes written per bridge process. */
export const PROCESS_DOWNLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const PART_FILE_RE = /^\.agentfy-([0-9a-f]{16})\.(part|json)$/;
const SIDECAR_MAX_BYTES = 4096;
const ZONE_IDENTIFIER = "[ZoneTransfer]\r\nZoneId=3\r\n";

export interface DownloadStoreOptions {
  /** Absolute download folder as configured (created lazily). */
  readonly dir: string;
  readonly allowDotfiles: boolean;
  readonly fs?: LocalFs;
  readonly platform?: NodeJS.Platform;
  readonly rootContext?: RootContext;
  readonly now?: () => number;
  readonly processLimitBytes?: number;
}

export type EnsureResult =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly text: string };

export interface Resume {
  readonly part: PartFile;
  readonly total: number;
  readonly written: number;
}

export class DownloadDuplicate extends Error {
  override readonly name = "DownloadDuplicate";
}

/** Download folder state shared by every call of one bridge process. */
export class DownloadStore {
  readonly dir: string;
  readonly platform: NodeJS.Platform;
  private readonly fs: LocalFs;
  private readonly allowDotfiles: boolean;
  private readonly rootContext: RootContext;
  private readonly now: () => number;
  private readonly processLimit: number;
  private processTotal = 0;
  private readonly active = new Set<string>();

  constructor(o: DownloadStoreOptions) {
    // No filesystem call here: the folder is created on the first download.
    this.dir = o.dir;
    this.fs = o.fs ?? nodeFs;
    this.platform = o.platform ?? process.platform;
    this.allowDotfiles = o.allowDotfiles;
    this.rootContext = o.rootContext ?? defaultRootContext();
    this.now = o.now ?? Date.now;
    this.processLimit = o.processLimitBytes ?? PROCESS_DOWNLOAD_LIMIT;
  }

  /** True when `bytes` more stay within the process-lifetime cap. */
  canWrite(bytes: number): boolean {
    return this.processTotal + bytes <= this.processLimit;
  }

  /** Counts written bytes against the process-lifetime cap. */
  count(bytes: number): void {
    this.processTotal += bytes;
  }

  /** Serializes downloads of the same key within this process. */
  lock(key: string): boolean {
    if (this.active.has(key)) return false;
    this.active.add(key);
    return true;
  }

  unlock(key: string): void {
    this.active.delete(key);
  }

  /**
   * C3.3 write rule 1. Runs before every download, never at startup.
   * isForbiddenRoot and the identity rules first run on the folder as it
   * would resolve (the realpath of its nearest existing ancestor plus the
   * missing names), so `mkdir -p` (0700) never creates anything inside a
   * refused folder; a folder that had to be created is checked again by
   * its realpath. A refusal names the rule; any other failure is reported
   * as a write failure.
   */
  async ensureDir(): Promise<EnsureResult> {
    try {
      const homeReal = await this.fs
        .realpath(this.rootContext.home)
        .catch(() => undefined);
      const check = this.folderCheck(homeReal);
      const planned = await this.plannedRealpath();
      let rule = await check(planned.real);
      if (rule) return this.refused(rule);
      let real = planned.real;
      if (planned.missing) {
        await this.fs.mkdir(this.dir, 0o700);
        real = await this.fs.realpath(this.dir);
        rule = await check(real);
        if (rule) return this.refused(rule);
      }
      if (!(await this.fs.lstat(real)).isDirectory())
        return this.refused(NOT_A_FOLDER_RULE);
      return { ok: true, dir: real };
    } catch (err) {
      logger.debug(`download folder: ${errnoOf(err) ?? String(err)}`);
      return {
        ok: false,
        text:
          `[bridge.downloads_disabled] cannot write ${this.dir} (macOS privacy settings?); ` +
          "start the bridge with --download-dir <folder>",
      };
    }
  }

  private refused(rule: string): EnsureResult {
    logger.warn(`Download folder refused: ${rule}.`);
    return {
      ok: false,
      text:
        `[bridge.downloads_disabled] ${this.dir} refused: ${rule}; ` +
        "start the bridge with --download-dir <folder>",
    };
  }

  /**
   * The download folder's realpath as it would be after `mkdir -p`: the
   * realpath of its nearest existing ancestor joined with the names still
   * missing. `missing` is false when the folder itself resolves.
   */
  private async plannedRealpath(): Promise<{
    real: string;
    missing: boolean;
  }> {
    const platform = this.rootContext.platform;
    const p = pathFor(platform);
    const chain = ancestry(this.dir, platform);
    for (const [i, dir] of chain.entries()) {
      let real: string;
      try {
        real = await this.fs.realpath(dir);
      } catch {
        continue;
      }
      const rest = p.relative(dir, this.dir);
      return { real: rest ? p.join(real, rest) : real, missing: i > 0 };
    }
    // Nothing resolves, not even the filesystem root: mkdir reports why.
    return { real: this.dir, missing: true };
  }

  /**
   * isForbiddenRoot, then the identity rules (C3.3), for absolute folder
   * paths, through the fs seam; the guard identities are read once.
   */
  private folderCheck(
    homeReal: string | undefined,
  ): (r: string) => Promise<string | null> {
    const ctx: RootContext = {
      ...this.rootContext,
      ...(homeReal ? { homeReal } : {}),
    };
    let guards: Promise<RootGuards> | undefined;
    return async (r) => {
      const lexical = isForbiddenRoot(r, ctx, this.allowDotfiles);
      if (lexical) return lexical;
      guards ??= this.rootGuards(ctx, homeReal ?? ctx.home);
      const g = await guards;
      const p = pathFor(ctx.platform);
      const [chain, tails] = await Promise.all([
        Promise.all(
          ancestry(r, ctx.platform).map((d) => this.identityOf(d, false)),
        ),
        Promise.all(g.homeTails.map((t) => this.tailProbe(p.join(r, t)))),
      ]);
      return identityRule(r, chain, g, this.allowDotfiles, ctx.platform, tails);
    };
  }

  private async rootGuards(
    ctx: RootContext,
    homeReal: string,
  ): Promise<RootGuards> {
    const entries = this.allowDotfiles
      ? []
      : await this.fs.readdir(homeReal).catch(() => [] as string[]);
    const t = guardTargets(ctx, homeReal, entries, this.allowDotfiles);
    return buildRootGuards(
      t,
      await Promise.all(t.homeChain.map((d) => this.identityOf(d, false))),
      await Promise.all(t.inside.map((g) => this.identityOf(g.path, g.follow))),
      ctx.platform,
    );
  }

  private async tailProbe(p: string): Promise<TailProbe | undefined> {
    try {
      const real = await this.fs.realpath(p);
      return { real, st: await this.identityOf(real, false) };
    } catch {
      return undefined;
    }
  }

  private async identityOf(
    p: string,
    follow: boolean,
  ): Promise<StatIdentity | undefined> {
    try {
      return await this.fs.lstat(follow ? await this.fs.realpath(p) : p);
    } catch {
      return undefined;
    }
  }

  /** Deletes part files and sidecars older than 1 h (not ones in use here). */
  async cleanup(dir: string): Promise<void> {
    let names: string[];
    try {
      names = await this.fs.readdir(dir);
    } catch {
      return;
    }
    const cutoff = this.now() - PART_MAX_AGE_MS;
    for (const name of names) {
      const m = PART_FILE_RE.exec(name);
      if (!m || this.active.has(m[1] as string)) continue;
      const p = path.join(dir, name);
      try {
        const st = await this.fs.lstat(p);
        if (Number(st.mtimeMs) < cutoff) await this.fs.unlink(p);
      } catch {
        /* gone already */
      }
    }
  }

  partPath(dir: string, key: string): string {
    return path.join(dir, `.agentfy-${key}.part`);
  }

  sidecarPath(dir: string, key: string): string {
    return path.join(dir, `.agentfy-${key}.json`);
  }

  /**
   * C3.2 `readSidecar`: a resumable part exists when the part file is a
   * single-link regular file younger than 1 h whose size equals the
   * sidecar's `written` (> 0, ≤ `total_bytes` ≤ cap). Anything else is
   * discarded. The part is reopened (O_RDWR | O_NOFOLLOW) and checked
   * against the lstat result.
   */
  async openResume(
    dir: string,
    key: string,
    cap: number,
  ): Promise<Resume | null> {
    const partPath = this.partPath(dir, key);
    const sidecarPath = this.sidecarPath(dir, key);
    let st: BigIntStats;
    try {
      st = await this.fs.lstat(partPath);
    } catch {
      await this.unlinkQuiet(sidecarPath);
      return null;
    }
    const discard = async () => {
      await this.unlinkQuiet(partPath);
      await this.unlinkQuiet(sidecarPath);
      return null;
    };
    if (
      !st.isFile() ||
      st.nlink !== 1n ||
      Number(st.mtimeMs) < this.now() - PART_MAX_AGE_MS
    )
      return discard();

    const meta = await this.readSidecarFile(sidecarPath);
    if (
      !meta ||
      meta.written <= 0 ||
      meta.written > meta.total ||
      meta.total > cap ||
      BigInt(meta.written) !== st.size
    )
      return discard();

    let handle: LocalHandle;
    try {
      handle = await this.fs.open(partPath, C.O_RDWR | O_NOFOLLOW);
    } catch {
      return discard();
    }
    try {
      const fst = await handle.stat();
      if (
        !fst.isFile() ||
        fst.nlink !== 1n ||
        fst.dev !== st.dev ||
        fst.ino !== st.ino ||
        fst.size !== st.size
      ) {
        await handle.close().catch(() => undefined);
        return discard();
      }
    } catch {
      await handle.close().catch(() => undefined);
      return discard();
    }
    return {
      part: new PartFile(this, dir, key, handle),
      total: meta.total,
      written: meta.written,
    };
  }

  /** C3.3 write rule 3: a new part (O_EXCL, 0600, never following links). */
  async createPart(dir: string, key: string): Promise<PartFile> {
    let handle: LocalHandle;
    try {
      handle = await this.fs.open(
        this.partPath(dir, key),
        C.O_RDWR | C.O_CREAT | C.O_EXCL | O_NOFOLLOW,
        0o600,
      );
    } catch (err) {
      if (errnoOf(err) === "EEXIST")
        throw new DownloadDuplicate("part file exists");
      throw err;
    }
    return new PartFile(this, dir, key, handle);
  }

  /** Removes a part and its sidecar by path (no open handle needed). */
  async discardPaths(dir: string, key: string): Promise<void> {
    await this.unlinkQuiet(this.partPath(dir, key));
    await this.unlinkQuiet(this.sidecarPath(dir, key));
  }

  /** @internal */
  async writeSidecar(
    dir: string,
    key: string,
    total: number,
    written: number,
  ): Promise<void> {
    const h = await this.fs.open(
      this.sidecarPath(dir, key),
      C.O_WRONLY | C.O_CREAT | C.O_TRUNC | O_NOFOLLOW,
      0o600,
    );
    try {
      const buf = Buffer.from(JSON.stringify({ total_bytes: total, written }));
      await writeAll(h, buf, 0);
    } finally {
      await h.close().catch(() => undefined);
    }
  }

  /** @internal */
  async unlinkQuiet(p: string): Promise<void> {
    try {
      await this.fs.unlink(p);
    } catch {
      /* already gone */
    }
  }

  /** @internal */
  get localFs(): LocalFs {
    return this.fs;
  }

  private async readSidecarFile(
    p: string,
  ): Promise<{ total: number; written: number } | null> {
    let h: LocalHandle;
    try {
      h = await this.fs.open(p, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch {
      return null;
    }
    try {
      const st = await h.stat();
      if (!st.isFile() || st.size > BigInt(SIDECAR_MAX_BYTES)) return null;
      const buf = Buffer.alloc(Number(st.size));
      let done = 0;
      while (done < buf.length) {
        const n = await h.read(buf, done, buf.length - done, done);
        if (n <= 0) break;
        done += n;
      }
      const parsed = JSON.parse(
        buf.subarray(0, done).toString("utf8"),
      ) as unknown;
      if (parsed === null || typeof parsed !== "object") return null;
      const { total_bytes: total, written } = parsed as Record<string, unknown>;
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(written))
        return null;
      return { total: total as number, written: written as number };
    } catch {
      return null;
    } finally {
      await h.close().catch(() => undefined);
    }
  }
}

async function writeAll(
  h: LocalHandle,
  buf: Buffer,
  position: number,
): Promise<void> {
  let done = 0;
  while (done < buf.length) {
    const n = await h.write(buf, done, buf.length - done, position + done);
    if (n <= 0) throw new Error("short write");
    done += n;
  }
}

/** An open `.agentfy-<key>.part` file. */
export class PartFile {
  private closed = false;

  constructor(
    private readonly store: DownloadStore,
    private readonly dir: string,
    private readonly key: string,
    private readonly handle: LocalHandle,
  ) {}

  /** Writes `data` at `position`, then records `{total_bytes, written}`. */
  async write(data: Buffer, position: number, total: number): Promise<void> {
    await writeAll(this.handle, data, position);
    await this.store.writeSidecar(
      this.dir,
      this.key,
      total,
      position + data.length,
    );
  }

  /** sha256 hex of the first `length` bytes (read through the open handle). */
  async sha256(length: number): Promise<string> {
    const hash = createHash("sha256");
    const block = Buffer.alloc(Math.min(SHA_BLOCK, Math.max(length, 1)));
    for (let pos = 0; pos < length; ) {
      const want = Math.min(block.length, length - pos);
      const n = await this.handle.read(block, 0, want, pos);
      if (n <= 0) throw new LocalFileChanged("part file shrank");
      hash.update(block.subarray(0, n));
      pos += n;
    }
    return hash.digest("hex");
  }

  /** Closes the handle and keeps part + sidecar (resumable). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => undefined);
  }

  /** Closes the handle and deletes part + sidecar. */
  async discard(): Promise<void> {
    await this.close();
    await this.store.discardPaths(this.dir, this.key);
  }

  /**
   * C3.3 write rule 4: mode 0644, hard-link to `name`, `name (1).ext` …
   * `name (99).ext` on EEXIST (never overwriting), then remove the part
   * and the sidecar. Falls back to an exclusive copy where hard links are
   * unsupported. Returns the final absolute path, or null when every
   * candidate name exists.
   */
  async finalize(name: string): Promise<string | null> {
    const lfs = this.store.localFs;
    const partPath = this.store.partPath(this.dir, this.key);
    const st = await this.handle.stat();
    await this.handle.chmod(0o644);
    let finalPath: string | null = null;
    for (let i = 0; i <= 99 && finalPath === null; i++) {
      const target = path.join(this.dir, numberedName(name, i));
      try {
        await lfs.link(partPath, target);
      } catch (err) {
        if (errnoOf(err) === "EEXIST") continue;
        // No hard links here (e.g. FAT/exFAT): copy, still never overwriting.
        try {
          await lfs.copyFileExclusive(partPath, target);
          finalPath = target;
          continue;
        } catch (copyErr) {
          if (errnoOf(copyErr) === "EEXIST") continue;
          throw copyErr;
        }
      }
      let same = false;
      try {
        const t = await lfs.lstat(target);
        same = t.ino === st.ino && t.dev === st.dev;
      } catch {
        same = false;
      }
      if (!same) {
        // The part path was replaced behind our back; never publish it.
        await this.store.unlinkQuiet(target);
        throw new LocalFileChanged("part file replaced");
      }
      finalPath = target;
    }
    if (finalPath === null) return null;
    await this.discard();
    if (this.store.platform === "win32") {
      try {
        await lfs.writeFile(`${finalPath}:Zone.Identifier`, ZONE_IDENTIFIER);
      } catch (err) {
        logger.debug(
          `Zone.Identifier not written: ${errnoOf(err) ?? String(err)}`,
        );
      }
    }
    return finalPath;
  }
}

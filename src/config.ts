// Bridge configuration (§F flags, C3.3 allowed roots).
//
//   parseArgs()          CLI flags + env forms → BridgeOptions (pure; no fs)
//   resolveLocalFiles()  startup checks for --allow-dir (realpath) and the
//                        download folder (lexical only: it is created lazily
//                        on the first download, never at startup)
//   resolveIdentity()    GET /api/auth/mcp-me → tenant / user / allowlist
//
// Every flag that has an env form also works from the environment, so
// published MCP client configs can use env vars (which 5.0.0 ignores
// instead of exiting on an unknown argument). CLI values win over env.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type DashboardClient,
  HttpError,
  ME_PATH,
  nonJsonErrorText,
  normalizeDashboardUrl,
} from "./http.js";
import { LOG_LEVELS, type LogLevel } from "./utils/logger.js";
import { isPlainObject } from "./utils/json.js";

export type ConfirmUploads = "auto" | "always" | "never";

export interface ToolFilters {
  readonly includeTags: readonly string[];
  readonly excludeTags: readonly string[];
  readonly includeTools: readonly string[];
  readonly excludeTools: readonly string[];
  /** Only tools whose `annotations.readOnlyHint === true`. */
  readonly readOnly: boolean;
}

export interface BridgeOptions {
  /** Normalized origin (+ optional path prefix), no trailing slash. */
  readonly dashboardUrl: string;
  readonly apiKey: string;
  readonly logLevel: LogLevel;
  /** AGENTFY_TIMEOUT_MS: floor for every per-call HTTP timeout; undefined = none. */
  readonly timeoutMs: number | undefined;
  /** --allow-dir values (`~` expanded, not yet resolved). */
  readonly allowDirs: readonly string[];
  readonly allowDotfiles: boolean;
  /** Absolute download folder, or null with --no-download. */
  readonly downloadDir: string | null;
  /** Per-file cap in MiB, 1..200. */
  readonly maxFileMb: number;
  /** Per tools/call time budget for transfer loops, 10..600 s. */
  readonly maxCallS: number;
  readonly confirmUploads: ConfirmUploads;
  readonly noImages: boolean;
  readonly filters: ToolFilters;
  /** undefined = the dashboard's `refresh_after_s`; 0 = no timer. */
  readonly catalogRefreshS: number | undefined;
  readonly allowInsecureHttp: boolean;
}

export type ParseResult =
  | {
      readonly kind: "run";
      readonly options: BridgeOptions;
      readonly warnings: string[];
    }
  | { readonly kind: "help" }
  | { readonly kind: "version" };

/** A configuration problem; the CLI prints `message` and exits with `exitCode`. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  constructor(
    message: string,
    readonly exitCode: number = 2,
    readonly showHelp: boolean = false,
  ) {
    super(message);
  }
}

export const SSE_REMOVED_MESSAGE =
  "SSE transport was removed in 6.0.0 for security (it exposed your API key on the network). " +
  "Use stdio; for Docker: docker run -i --rm -e DASHBOARD_URL -e DASHBOARD_API_KEY agentfy-mcp-server";

export const ROOTS_REFUSED_MESSAGE =
  "MCP roots do not grant file access; use --allow-dir <folder>";

export const MIN_NODE_VERSION = "20.3.0";

export const DEFAULT_MAX_FILE_MB = 200;
export const DEFAULT_MAX_CALL_S = 45;

const MISSING_URL_MESSAGE = "DASHBOARD_URL (or --dashboard-url) must be set.";
const MISSING_KEY_MESSAGE =
  "DASHBOARD_API_KEY (or --api-key) must be set. Mint one in the dashboard's " +
  'Settings → API Keys page and toggle "Expose over MCP" before using it here.';

/** Returns an error message when the running Node is older than {@link MIN_NODE_VERSION}. */
export function checkNodeVersion(
  version: string = process.versions.node,
): string | null {
  const parse = (v: string) =>
    v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const have = parse(version);
  const need = parse(MIN_NODE_VERSION);
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0;
    const b = need[i] ?? 0;
    if (a > b) return null;
    if (a < b) {
      return `agentfy-mcp-server needs Node.js ${MIN_NODE_VERSION} or newer (running ${version}); Node 22 is recommended.`;
    }
  }
  return null;
}

// ─── CLI parsing ──────────────────────────────────────────────────────

interface CliValues {
  apiKey?: string;
  dashboardUrl?: string;
  logLevel?: string;
  timeoutMs?: string;
  allowDirs: string[];
  allowDotfiles: boolean;
  downloadDir?: string;
  noDownload: boolean;
  maxFileMb?: string;
  maxCallS?: string;
  confirmUploads?: string;
  noImages: boolean;
  includeTags: string[];
  excludeTags: string[];
  includeTools: string[];
  excludeTools: string[];
  readOnly: boolean;
  catalogRefreshS?: string;
  allowInsecureHttp: boolean;
}

/**
 * Parses CLI arguments and env vars. Throws {@link ConfigError} on any
 * invalid input (non-numeric numbers, unknown enum values, removed
 * transports, unknown arguments). Touches no filesystem.
 */
export function parseArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): ParseResult {
  const cli: CliValues = {
    allowDirs: [],
    allowDotfiles: false,
    noDownload: false,
    noImages: false,
    includeTags: [],
    excludeTags: [],
    includeTools: [],
    excludeTools: [],
    readOnly: false,
    allowInsecureHttp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined)
        throw new ConfigError(`${flag} needs a value.`, 2, true);
      i++;
      return next;
    };
    const toggle = (): true => {
      if (inline !== undefined)
        throw new ConfigError(`${flag} does not take a value.`, 2, true);
      return true;
    };

    switch (flag) {
      case "--help":
      case "-h":
        return { kind: "help" };
      case "--version":
      case "-v":
        return { kind: "version" };
      case "--api-key":
      case "--dashboard-api-key":
        cli.apiKey = value();
        break;
      case "--dashboard-url":
        cli.dashboardUrl = value();
        break;
      case "--log-level":
        cli.logLevel = value();
        break;
      case "--timeout-ms":
        cli.timeoutMs = value();
        break;
      case "--allow-dir":
        cli.allowDirs.push(value());
        break;
      case "--allow-dotfiles":
        cli.allowDotfiles = toggle();
        break;
      case "--download-dir":
        cli.downloadDir = value();
        break;
      case "--no-download":
        cli.noDownload = toggle();
        break;
      case "--max-file-mb":
        cli.maxFileMb = value();
        break;
      case "--max-call-s":
        cli.maxCallS = value();
        break;
      case "--confirm-uploads":
        cli.confirmUploads = value();
        break;
      case "--no-images":
        cli.noImages = toggle();
        break;
      case "--include-tags":
        cli.includeTags.push(...splitList(value()));
        break;
      case "--exclude-tags":
        cli.excludeTags.push(...splitList(value()));
        break;
      case "--include-tools":
        cli.includeTools.push(...splitList(value()));
        break;
      case "--exclude-tools":
        cli.excludeTools.push(...splitList(value()));
        break;
      case "--read-only":
        cli.readOnly = toggle();
        break;
      case "--catalog-refresh-s":
        cli.catalogRefreshS = value();
        break;
      case "--allow-insecure-http":
        cli.allowInsecureHttp = toggle();
        break;
      case "--transport": {
        const t = value();
        if (t === "sse") throw new ConfigError(SSE_REMOVED_MESSAGE, 2);
        if (t !== "stdio") {
          throw new ConfigError(
            `Unknown transport "${t}"; only stdio is supported.`,
            2,
          );
        }
        break;
      }
      case "--port":
        throw new ConfigError(SSE_REMOVED_MESSAGE, 2);
      case "--allow-roots":
        throw new ConfigError(ROOTS_REFUSED_MESSAGE, 2);
      default:
        throw new ConfigError(`Unknown argument: ${arg}`, 1, true);
    }
  }

  return { kind: "run", ...buildOptions(cli, env, home) };
}

function buildOptions(
  cli: CliValues,
  env: NodeJS.ProcessEnv,
  home: string,
): { options: BridgeOptions; warnings: string[] } {
  const warnings: string[] = [];

  const dashboardUrlRaw = pick(
    cli.dashboardUrl,
    "--dashboard-url",
    env,
    "DASHBOARD_URL",
  );
  if (!dashboardUrlRaw || dashboardUrlRaw.value.trim() === "") {
    throw new ConfigError(MISSING_URL_MESSAGE, 1);
  }
  const apiKey = pick(cli.apiKey, "--api-key", env, "DASHBOARD_API_KEY");
  if (!apiKey || apiKey.value.trim() === "")
    throw new ConfigError(MISSING_KEY_MESSAGE, 1);

  const allowInsecureHttp = cli.allowInsecureHttp;
  const url = normalizeDashboardUrl(dashboardUrlRaw.value, allowInsecureHttp);
  if (!url.ok) throw new ConfigError(url.reason, 2);

  const logLevel = parseEnum(
    pick(cli.logLevel, "--log-level", env, "MCP_LOG_LEVEL"),
    LOG_LEVELS,
    "info",
  );

  const timeoutMs = parseInteger(
    pick(cli.timeoutMs, "--timeout-ms", env, "AGENTFY_TIMEOUT_MS"),
    1_000,
    120_000,
    warnings,
  );

  const allowDirs =
    cli.allowDirs.length > 0
      ? cli.allowDirs
      : splitPathList(nonEmpty(env.AGENTFY_ALLOW_DIRS) ?? "");
  const expandedAllowDirs = allowDirs
    .map((d) => expandHome(d.trim(), home))
    .filter(Boolean);

  const noDownload =
    cli.noDownload ||
    parseEnvBool(env.AGENTFY_NO_DOWNLOAD, "AGENTFY_NO_DOWNLOAD");
  const downloadDirRaw = pick(
    cli.downloadDir,
    "--download-dir",
    env,
    "AGENTFY_DOWNLOAD_DIR",
  );
  if (noDownload && downloadDirRaw) {
    warnings.push(
      `${downloadDirRaw.source} is ignored because downloads are disabled.`,
    );
  }
  const downloadDir = noDownload
    ? null
    : path.resolve(
        expandHome(
          downloadDirRaw?.value.trim() ||
            path.join(home, "Downloads", "agentfy-mcp"),
          home,
        ),
      );

  const maxFileMb =
    parseInteger(
      cli.maxFileMb === undefined
        ? undefined
        : { value: cli.maxFileMb, source: "--max-file-mb" },
      1,
      DEFAULT_MAX_FILE_MB,
      warnings,
    ) ?? DEFAULT_MAX_FILE_MB;

  const maxCallS =
    parseInteger(
      pick(cli.maxCallS, "--max-call-s", env, "AGENTFY_MAX_CALL_S"),
      10,
      600,
      warnings,
    ) ?? DEFAULT_MAX_CALL_S;

  const confirmUploads = parseEnum(
    pick(
      cli.confirmUploads,
      "--confirm-uploads",
      env,
      "AGENTFY_CONFIRM_UPLOADS",
    ),
    ["auto", "always", "never"] as const,
    "auto",
  );

  const noImages =
    cli.noImages || parseEnvBool(env.AGENTFY_NO_IMAGES, "AGENTFY_NO_IMAGES");

  const refreshRaw =
    cli.catalogRefreshS === undefined
      ? undefined
      : { value: cli.catalogRefreshS, source: "--catalog-refresh-s" };
  let catalogRefreshS = parseInteger(refreshRaw, 0, 86_400, warnings);
  if (
    catalogRefreshS !== undefined &&
    catalogRefreshS > 0 &&
    catalogRefreshS < 30
  ) {
    warnings.push(
      "--catalog-refresh-s raised to 30 (use 0 to disable refreshing).",
    );
    catalogRefreshS = 30;
  }

  const options: BridgeOptions = {
    dashboardUrl: url.url,
    apiKey: apiKey.value,
    logLevel,
    timeoutMs,
    allowDirs: expandedAllowDirs,
    allowDotfiles: cli.allowDotfiles,
    downloadDir,
    maxFileMb,
    maxCallS,
    confirmUploads,
    noImages,
    filters: {
      includeTags: dedupe(cli.includeTags),
      excludeTags: dedupe(cli.excludeTags),
      includeTools: dedupe(cli.includeTools),
      excludeTools: dedupe(cli.excludeTools),
      readOnly: cli.readOnly,
    },
    catalogRefreshS,
    allowInsecureHttp,
  };
  return { options, warnings };
}

interface Picked {
  readonly value: string;
  /** Flag or env var name, for error messages. */
  readonly source: string;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

function pick(
  cliValue: string | undefined,
  flag: string,
  env: NodeJS.ProcessEnv,
  envName: string,
): Picked | undefined {
  if (cliValue !== undefined) return { value: cliValue, source: flag };
  const e = nonEmpty(env[envName]);
  return e === undefined ? undefined : { value: e, source: envName };
}

function parseEnum<T extends string>(
  raw: Picked | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (!raw) return fallback;
  const v = raw.value.trim().toLowerCase();
  if ((allowed as readonly string[]).includes(v)) return v as T;
  throw new ConfigError(
    `${raw.source} must be one of ${allowed.join(", ")} (got "${raw.value}").`,
  );
}

/** Integer in [min, max]; non-numeric → ConfigError, out of range → clamped with a warning. */
function parseInteger(
  raw: Picked | undefined,
  min: number,
  max: number,
  warnings: string[],
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.value.trim();
  const n = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new ConfigError(
      `${raw.source} must be a whole number (got "${raw.value}").`,
    );
  }
  if (n < min || n > max) {
    const clamped = Math.min(Math.max(n, min), max);
    warnings.push(
      `${raw.source} ${n} is outside ${min}..${max}; using ${clamped}.`,
    );
    return clamped;
  }
  return n;
}

function parseEnvBool(raw: string | undefined, name: string): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "0" || v === "false" || v === "no" || v === "off")
    return false;
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  throw new ConfigError(`${name} must be 1 or 0 (got "${raw}").`);
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function splitPathList(raw: string): string[] {
  return raw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Expands a leading `~` (JSON client configs are not shell-expanded). */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\"))
    return path.join(home, p.slice(2));
  return p;
}

// ─── Allowed roots (C3.3) ─────────────────────────────────────────────

export interface RootContext {
  /** Home folder as reported by the OS (lexical). */
  readonly home: string;
  /** Realpath of the home folder, when known. */
  readonly homeReal?: string;
  readonly platform: NodeJS.Platform;
  /** Source of %APPDATA% / %LOCALAPPDATA%. */
  readonly env: NodeJS.ProcessEnv;
}

export function defaultRootContext(): RootContext {
  return { home: os.homedir(), platform: process.platform, env: process.env };
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** True when `child` is `parent` or lies inside it (lexical). */
function isWithin(
  parent: string,
  child: string,
  p: path.PlatformPath,
): boolean {
  const rel = p.relative(parent, child);
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false; // different drive / root
  return rel !== ".." && !rel.startsWith(".." + p.sep);
}

const ROOT_RULE = "it is a filesystem root";
/** DownloadStore: something other than a folder is at the download path. */
export const NOT_A_FOLDER_RULE = "it is not a folder";
const HOME_RULE = "it is or contains your home folder";
const HIDDEN_RULE =
  "it is a hidden (dot) folder or inside one (start the bridge with --allow-dotfiles to permit it)";

/**
 * macOS: the data volume that `/Users`, `/private`, … are firmlinked
 * into, so `/System/Volumes/Data/Users/me` is `/Users/me` by another
 * name (realpath keeps whichever name it was given).
 */
const DARWIN_DATA_VOLUME = "/System/Volumes/Data";

/**
 * C3.3: returns the violated rule for a folder that must never be an
 * allowed root or the download folder, or null when it is acceptable.
 * `r` must already be absolute (realpath for allow-dirs; resolved
 * lexically for the download folder). Lexical only; aliases that need
 * the filesystem to recognise are {@link identityRule}'s job.
 */
export function isForbiddenRoot(
  r: string,
  ctx: RootContext,
  allowDotfiles: boolean,
): string | null {
  const p = pathFor(ctx.platform);
  if (p.parse(r).root === r) return ROOT_RULE;

  if (ctx.platform === "darwin") {
    if (r === DARWIN_DATA_VOLUME) return ROOT_RULE;
    if (r.startsWith(DARWIN_DATA_VOLUME + "/")) {
      const rule = isForbiddenRoot(
        r.slice(DARWIN_DATA_VOLUME.length),
        ctx,
        allowDotfiles,
      );
      if (rule) return rule;
    }
  }

  const homes = [
    ...new Set([ctx.home, ctx.homeReal].filter((h): h is string => !!h)),
  ];
  // macOS: the data volume holds home under a second name, so a folder
  // above it (`/System/Volumes`, `/System`) contains home too.
  const homeNames =
    ctx.platform === "darwin"
      ? [
          ...homes,
          ...homes
            .filter(
              (h) => h.startsWith("/") && !isWithin(DARWIN_DATA_VOLUME, h, p),
            )
            .map((h) => DARWIN_DATA_VOLUME + h),
        ]
      : homes;
  for (const home of homeNames) {
    if (isWithin(r, home, p)) return HOME_RULE;
  }

  const sensitive: Array<[string, string]> = homes.map((h) => [
    p.join(h, "Library"),
    "~/Library",
  ]);
  if (ctx.env.APPDATA) sensitive.push([ctx.env.APPDATA, "%APPDATA%"]);
  if (ctx.env.LOCALAPPDATA)
    sensitive.push([ctx.env.LOCALAPPDATA, "%LOCALAPPDATA%"]);
  for (const [dir, label] of sensitive) {
    if (isWithin(dir, r, p)) return `it is inside ${label}`;
  }

  if (!allowDotfiles) {
    for (const home of homes) {
      if (!isWithin(home, r, p)) continue;
      const segments = p.relative(home, r).split(p.sep);
      if (segments.some((s) => s.startsWith("."))) return HIDDEN_RULE;
    }
  }
  return null;
}

/**
 * C3.3 (win32): an allow-dir or download-dir value naming a network
 * share or device (`\\server\share`, `//server`, `\\?\…`, `\\.\…`) is
 * refused as written, before anything touches it, like a read path.
 */
export function networkPathRule(
  value: string,
  platform: NodeJS.Platform,
): string | null {
  if (platform === "win32" && /^[\\/]{2}/.test(value))
    return "it is a network (UNC) or device path";
  return null;
}

// ─── Allowed roots: identity rules (C3.3) ─────────────────────────────
// The lexical rules compare path strings, so another name for the same
// folder (a bind mount, a macOS firmlink, an admin share) can pass them.
// These rules compare (dev, ino) instead. They need the filesystem, so
// they run only where the bridge may touch it: the allow-dir startup
// check and the download folder's lazy creation.

/** The identity fields of a stat result. */
export interface StatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  isDirectory(): boolean;
}

/** Map key of a folder's identity; undefined when there is no inode number to compare. */
export function identityKey(st: StatIdentity | undefined): string | undefined {
  if (!st || st.ino === 0n) return undefined;
  return `${st.dev}:${st.ino}`;
}

/** `dir` followed by each of its parents up to the filesystem root. */
export function ancestry(dir: string, platform: NodeJS.Platform): string[] {
  const p = pathFor(platform);
  const out = [dir];
  for (let d = dir, up = p.dirname(d); up !== d; d = up, up = p.dirname(d))
    out.push(up);
  return out;
}

/** One folder whose identity guards roots, with how to stat it. */
export interface GuardTarget {
  readonly path: string;
  /** Rule text when a root is this folder or lies inside it; unset for the home chain. */
  readonly rule?: string;
  /** Stat through a symbolic link (realpath, then lstat). */
  readonly follow: boolean;
  /** Only counts when it is a directory. */
  readonly dirOnly: boolean;
}

/**
 * What {@link buildRootGuards} needs stat results for. `homeChain` is the
 * home folder's realpath and its ancestors; `inside` lists `~/Library`,
 * `%APPDATA%`, `%LOCALAPPDATA%` and, unless `allowDotfiles`, every dot
 * entry directly under home (`homeEntries` is a listing of that folder).
 */
export function guardTargets(
  ctx: RootContext,
  homeReal: string,
  homeEntries: readonly string[],
  allowDotfiles: boolean,
): { homeChain: string[]; inside: GuardTarget[] } {
  const p = pathFor(ctx.platform);
  const inside: GuardTarget[] = [
    {
      path: p.join(homeReal, "Library"),
      rule: "it is inside ~/Library",
      follow: true,
      dirOnly: false,
    },
  ];
  if (ctx.env.APPDATA)
    inside.push({
      path: ctx.env.APPDATA,
      rule: "it is inside %APPDATA%",
      follow: true,
      dirOnly: false,
    });
  if (ctx.env.LOCALAPPDATA)
    inside.push({
      path: ctx.env.LOCALAPPDATA,
      rule: "it is inside %LOCALAPPDATA%",
      follow: true,
      dirOnly: false,
    });
  if (!allowDotfiles) {
    for (const name of homeEntries) {
      // Not followed: a symlinked dot entry is just a name, and following
      // it could put an ordinary folder (or `/`) on the guarded list.
      if (name.startsWith("."))
        inside.push({
          path: p.join(homeReal, name),
          rule: HIDDEN_RULE,
          follow: false,
          dirOnly: true,
        });
    }
  }
  return { homeChain: ancestry(homeReal, ctx.platform), inside };
}

export interface RootGuards {
  /** Identity of the home folder. */
  readonly home: string | undefined;
  /** The home folder and each of its ancestors. */
  readonly containsHome: ReadonlySet<string>;
  /** Folders a root must not be or lie in → the rule text. */
  readonly inside: ReadonlyMap<string, string>;
  /**
   * One relative path per mount point on home's chain (a folder whose
   * device differs from its parent's): the mount point's name and the
   * rest of the way to home. A root holding the mount's source under that
   * name (`/mnt/disk` when `/home` is bound from `/mnt/disk/home`) reaches
   * home at `<root>/<tail>` (here `home/<me>`). See {@link TailProbe}.
   * A bind mount within one filesystem keeps its parent's device, so it
   * adds no tail and its source's parent is not detected.
   */
  readonly homeTails: readonly string[];
}

/** Assembles {@link RootGuards} from stat results in {@link guardTargets} order. */
export function buildRootGuards(
  targets: { homeChain: readonly string[]; inside: readonly GuardTarget[] },
  homeChainStats: ReadonlyArray<StatIdentity | undefined>,
  insideStats: ReadonlyArray<StatIdentity | undefined>,
  platform: NodeJS.Platform,
): RootGuards {
  const p = pathFor(platform);
  const containsHome = new Set<string>();
  for (const st of homeChainStats) {
    const k = identityKey(st);
    if (k) containsHome.add(k);
  }
  const chain = targets.homeChain;
  const homeTails: string[] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    const a = homeChainStats[i];
    const b = homeChainStats[i + 1];
    if (a && b && a.dev !== b.dev)
      homeTails.push(p.relative(chain[i + 1] as string, chain[0] as string));
  }
  const inside = new Map<string, string>();
  targets.inside.forEach((t, i) => {
    const st = insideStats[i];
    if (t.dirOnly && !st?.isDirectory()) return;
    const k = identityKey(st);
    if (k && t.rule && !inside.has(k)) inside.set(k, t.rule);
  });
  return {
    home: identityKey(homeChainStats[0]),
    containsHome,
    inside,
    homeTails,
  };
}

/** `<root>/<tail>` for one of {@link RootGuards.homeTails}, resolved. */
export interface TailProbe {
  /** Its realpath. */
  readonly real: string;
  /** lstat of that realpath. */
  readonly st: StatIdentity | undefined;
}

/**
 * The identity rules for `r` (absolute, a realpath). `chainStats` are
 * lstat results for {@link ancestry}(r), r first; `tails` are probes of
 * `r` joined with each of `guards.homeTails` (undefined when it does not
 * resolve). Refuses r when it is the home folder, an ancestor of it or
 * the filesystem root; when a probe that stays inside r is the home
 * folder (r holds the source of a mount on home's chain); when r or an
 * ancestor is a guarded folder; and, unless `allowDotfiles`, when the
 * part of r below an ancestor that is the home folder has a dot segment.
 */
export function identityRule(
  r: string,
  chainStats: ReadonlyArray<StatIdentity | undefined>,
  guards: RootGuards,
  allowDotfiles: boolean,
  platform: NodeJS.Platform,
  tails: ReadonlyArray<TailProbe | undefined> = [],
): string | null {
  const p = pathFor(platform);
  const chain = ancestry(r, platform);
  const keys = chain.map((_, i) => identityKey(chainStats[i]));
  if (keys[0] && guards.containsHome.has(keys[0])) return HOME_RULE;
  for (const t of tails) {
    // A probe that resolves outside r went through a symlink, and reads
    // never follow one out of r.
    if (
      t &&
      guards.home &&
      identityKey(t.st) === guards.home &&
      isWithin(r, t.real, p)
    )
      return HOME_RULE;
  }
  for (const k of keys) {
    const rule = k ? guards.inside.get(k) : undefined;
    if (rule) return rule;
  }
  if (!allowDotfiles && guards.home) {
    for (let i = 1; i < keys.length; i++) {
      if (keys[i] !== guards.home) continue;
      const below = p.relative(chain[i] as string, r).split(p.sep);
      if (below.some((s) => s.startsWith("."))) return HIDDEN_RULE;
    }
  }
  return null;
}

function statIdentitySync(
  p: string,
  follow: boolean,
): StatIdentity | undefined {
  try {
    return follow
      ? fs.statSync(p, { bigint: true })
      : fs.lstatSync(p, { bigint: true });
  } catch {
    return undefined;
  }
}

/** {@link guardTargets} + {@link buildRootGuards} with synchronous fs calls (startup). */
function rootGuardsSync(
  ctx: RootContext,
  homeReal: string,
  allowDotfiles: boolean,
): RootGuards {
  let entries: string[] = [];
  if (!allowDotfiles) {
    try {
      entries = fs.readdirSync(homeReal);
    } catch {
      /* no listing: the dot entries stay unguarded by identity */
    }
  }
  const t = guardTargets(ctx, homeReal, entries, allowDotfiles);
  return buildRootGuards(
    t,
    t.homeChain.map((d) => statIdentitySync(d, false)),
    t.inside.map((g) => statIdentitySync(g.path, g.follow)),
    ctx.platform,
  );
}

/** {@link TailProbe} with synchronous fs calls (startup). */
function tailProbeSync(p: string): TailProbe | undefined {
  const real = realpathOrUndefined(p);
  return real === undefined
    ? undefined
    : { real, st: statIdentitySync(real, false) };
}

export interface AllowedRoot {
  /** `path.resolve`d as configured. */
  readonly configured: string;
  /** `realpathSync.native` at startup. */
  readonly real: string;
}

export interface LocalFilesConfig {
  /** Empty ⇒ local reads disabled. */
  readonly allowRoots: readonly AllowedRoot[];
  readonly allowDotfiles: boolean;
  /** Lexically checked, not created; null ⇒ downloads disabled. */
  readonly downloadDir: string | null;
  readonly maxFileBytes: number;
}

/**
 * Startup checks (C3.3). Each allow-dir must exist, be a folder and pass
 * {@link isForbiddenRoot} and {@link identityRule} after realpath; the
 * download folder is only checked lexically (no filesystem call touches
 * it here; the identity rules run when it is created). On win32 both
 * refuse network and device paths as written. Any refusal is a
 * {@link ConfigError} with exit code 2 naming the rule.
 */
export function resolveLocalFiles(
  options: Pick<
    BridgeOptions,
    "allowDirs" | "allowDotfiles" | "downloadDir" | "maxFileMb"
  >,
  ctx: RootContext = defaultRootContext(),
): LocalFilesConfig {
  const roots: AllowedRoot[] = [];

  if (options.allowDirs.length > 0) {
    const rootCtx: RootContext = {
      ...ctx,
      homeReal: ctx.homeReal ?? realpathOrUndefined(ctx.home),
    };
    let guards: RootGuards | undefined;
    const refuse = (dir: string, rule: string) =>
      new ConfigError(
        `Allowed folder "${dir}" refused: ${rule}. Allow a specific project folder instead.`,
        2,
      );
    for (const dir of options.allowDirs) {
      const network = networkPathRule(dir, ctx.platform);
      if (network) throw refuse(dir, network);
      const configured = path.resolve(expandHome(dir, ctx.home));
      let real: string;
      try {
        real = fs.realpathSync.native(configured);
      } catch {
        throw new ConfigError(
          `Allowed folder "${dir}" (--allow-dir / AGENTFY_ALLOW_DIRS) does not exist.`,
          2,
        );
      }
      if (!fs.statSync(real).isDirectory()) {
        throw new ConfigError(`Allowed folder "${dir}" is not a folder.`, 2);
      }
      let rule = isForbiddenRoot(real, rootCtx, options.allowDotfiles);
      if (!rule) {
        guards ??= rootGuardsSync(
          rootCtx,
          rootCtx.homeReal ?? ctx.home,
          options.allowDotfiles,
        );
        rule = identityRule(
          real,
          ancestry(real, ctx.platform).map((d) => statIdentitySync(d, false)),
          guards,
          options.allowDotfiles,
          ctx.platform,
          guards.homeTails.map((t) =>
            tailProbeSync(pathFor(ctx.platform).join(real, t)),
          ),
        );
      }
      if (rule) throw refuse(dir, rule);
      if (!roots.some((r) => r.real === real)) roots.push({ configured, real });
    }
  }

  if (options.downloadDir !== null) {
    const rule =
      networkPathRule(options.downloadDir, ctx.platform) ??
      isForbiddenRoot(
        options.downloadDir,
        { ...ctx, homeReal: undefined },
        options.allowDotfiles,
      );
    if (rule) {
      throw new ConfigError(
        `Download folder "${options.downloadDir}" refused: ${rule}. ` +
          "Pass --download-dir <folder>, or --no-download.",
        2,
      );
    }
  }

  return {
    allowRoots: roots,
    allowDotfiles: options.allowDotfiles,
    downloadDir: options.downloadDir,
    maxFileBytes: options.maxFileMb * 1024 * 1024,
  };
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

// ─── Identity (/api/auth/mcp-me) ──────────────────────────────────────

export interface Identity {
  readonly tenantId: number;
  /** null for service tokens without a user binding. */
  readonly userId: number | null;
  /** null means full-tenant scope. */
  readonly deviceAllowlist: readonly string[] | null;
}

/**
 * Validates the API key and resolves the tenant it grants. Throws
 * {@link ConfigError} (exit 1) so a half-authenticated stdio client
 * never silently gets an empty tool set.
 */
export async function resolveIdentity(
  client: DashboardClient,
): Promise<Identity> {
  let res;
  try {
    res = await client.getIdentity();
  } catch (err) {
    if (err instanceof HttpError) {
      throw new ConfigError(
        `Dashboard at ${client.baseUrl}: ${err.message}`,
        1,
      );
    }
    throw err;
  }

  if (res.status === 401) {
    throw new ConfigError(
      `API key rejected by ${client.baseUrl} (401). Check the key is correct and not expired.`,
      1,
    );
  }
  if (res.status === 403) {
    throw new ConfigError(
      `API key rejected by ${client.baseUrl} (403). The token is authentic but lacks ` +
        'the "Expose over MCP" opt-in — toggle it on the API Keys page in the dashboard.',
      1,
    );
  }
  if (!res.ok || !res.isJson) {
    const detail = res.isJson
      ? res.text.slice(0, 300)
      : nonJsonErrorText(res.status, res.text);
    throw new ConfigError(
      `Dashboard responded ${res.status} from ${ME_PATH}: ${detail}`,
      1,
    );
  }

  const body = res.json;
  const data =
    isPlainObject(body) && body.success === true ? body.data : undefined;
  const tenant = isPlainObject(data) ? data.tenant : undefined;
  const tenantId = isPlainObject(tenant) ? tenant.id : undefined;
  if (!isPlainObject(data) || typeof tenantId !== "number") {
    throw new ConfigError(
      `Unexpected ${ME_PATH} body — expected { success: true, data: { tenant: { id } } }.`,
      1,
    );
  }
  const user = data.user;
  const userId =
    isPlainObject(user) && typeof user.id === "number" ? user.id : null;
  const allowlist = data.device_allowlist;
  const deviceAllowlist = Array.isArray(allowlist)
    ? allowlist.filter((d): d is string => typeof d === "string")
    : null;
  return { tenantId, userId, deviceAllowlist };
}

// ─── Help ─────────────────────────────────────────────────────────────

export function helpText(): string {
  return `
Agentfy MCP Server — open-source MCP bridge for the Agentfy cloud
platform. The bridge fetches its tool catalogue from your dashboard; it
does not bundle any tool schemas itself. stdio transport only.

Usage: agentfy-mcp-server [options]

Required (flag or env):
  --api-key <key>              Dashboard API key with "Expose over MCP" on.
                               (env DASHBOARD_API_KEY)
  --dashboard-url <url>        Dashboard origin, https:// required.
                               (env DASHBOARD_URL)

Local files (off unless you allow a folder):
  --allow-dir <folder>         Allow uploads FROM this folder. Repeatable.
                               (env AGENTFY_ALLOW_DIRS, ${path.delimiter}-separated)
  --allow-dotfiles             Allow hidden files and folders inside it.
  --confirm-uploads <mode>     auto (ask when the client supports it) |
                               always | never. Default auto.
                               (env AGENTFY_CONFIRM_UPLOADS)
  --download-dir <folder>      Where downloads are saved
                               (default ~/Downloads/agentfy-mcp, created on
                               first use). (env AGENTFY_DOWNLOAD_DIR)
  --no-download                Disable downloads. (env AGENTFY_NO_DOWNLOAD=1)
  --max-file-mb <n>            Per-file limit, at most 200. Default 200.

Tool list:
  --include-tags <a,b>         Only tools with one of these tags.
  --exclude-tags <a,b>         Hide tools with any of these tags.
  --include-tools <n1,n2>      Only these tools (combined with
                               --include-tags as a union).
  --exclude-tools <n1,n2>      Hide these tools.
  --read-only                  Only read-only tools.
  --no-images                  Do not pass images to the client (for
                               text-only models). (env AGENTFY_NO_IMAGES=1)
  --catalog-refresh-s <n>      Tool list refresh interval in seconds
                               (default: the dashboard's; 0 disables).

Timeouts:
  --timeout-ms <n>             Minimum per-request timeout, 1000..120000.
                               (env AGENTFY_TIMEOUT_MS)
  --max-call-s <n>             Pause long transfers after n seconds per call
                               (10..600, default 45); call again to resume.
                               (env AGENTFY_MAX_CALL_S)

Other:
  --allow-insecure-http        Allow http:// to a non-loopback dashboard.
  --log-level <level>          debug|info|warn|error (env MCP_LOG_LEVEL)
  --version, -v                Print version and exit
  --help, -h                   Print this help

Claude Desktop config:
  {
    "mcpServers": {
      "agentfy": {
        "command": "npx",
        "args": ["-y", "agentfy-mcp-server"],
        "env": {
          "DASHBOARD_URL": "https://app.agentfy.io",
          "DASHBOARD_API_KEY": "<your key>"
        }
      }
    }
  }
`;
}

// Tool catalogue (spec C1 mode selection, C2, §F).
//
// Fetches `GET /api/mcp/tools`, decides the wire mode, turns every
// dashboard tool into what MCP clients see (vendor keys stripped,
// annotations, title fallback, filters) and keeps it fresh:
//   - a timer (`refresh_after_s` or --catalog-refresh-s, ±20 % jitter)
//     with `If-None-Match` while a v2 list is held (304 = unchanged);
//   - an `X-Agentfy-Catalog` response header that differs from the held
//     hash (observeResponse);
//   - `mcp.catalog_stale` / a v2 route-404 (the invoke layer awaits
//     refresh());
//   - a `404 mcp.tool_not_found`, at most once per 60 s.
// Whenever the visible set, the mode or the hash changes, the served
// list is replaced first and then `onChange` (→ tools/list_changed)
// runs; a failed refresh keeps the old list. Every served tool whose
// contract key (mode, invoke path, wire caps, wire entry) a refresh
// changed is remembered until its next call, which the invoke layer
// refuses once with `[bridge.catalog_changed]` (consumeChanged): the
// model may still hold the old coordinates or arguments.

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolFilters } from "./config.js";
import {
  type BridgeCap,
  type DashboardClient,
  HttpError,
  LEGACY_MODE,
  MCP_PATH_PREFIX,
  nonJsonErrorText,
  type WireMode,
} from "./http.js";
import {
  deriveAnnotations,
  extractLocalFileSpecs,
  isValidInputSchema,
  type LocalFileSpecs,
  NO_FILTERS,
  passesFilters,
  sanitizeAnnotations,
  SchemaError,
  stripVendorKeys,
  titleFromName,
  type ToolAnnotations,
} from "./schema.js";
import { canonicalJSON, isPlainObject } from "./utils/json.js";
import { logger } from "./utils/logger.js";

/** Default timer interval when the dashboard does not supply one. */
export const DEFAULT_REFRESH_S = 600;
/** Server instructions longer than this are cut (Appendix B budget). */
export const MAX_INSTRUCTIONS_CHARS = 3800;
/** `404 mcp.tool_not_found` triggers at most one refresh per this window. */
export const TOOL_NOT_FOUND_REFRESH_MS = 60_000;

const TOOL_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CATALOG_HASH_RE = /^[A-Za-z0-9._-]{1,128}$/;
const INVOKE_SUFFIX_RE = /^[a-z0-9_/-]{1,64}\/$/;
const CAP_TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CATALOG_HEADER = "x-agentfy-catalog";

/** A tool as this bridge serves it. */
export interface CatalogueTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** Served schema (`x-agentfy-*` removed). */
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: ToolAnnotations;
  readonly meta?: Record<string, unknown>;
  /** Wire `timeout_ms` (v2), used for the per-call HTTP timeout. */
  readonly timeoutMs?: number;
  readonly tags: readonly string[];
  readonly scope?: string;
  readonly safety?: string;
  /** Bridge-filled parameters (C3); empty for ordinary tools. */
  readonly localFiles: LocalFileSpecs;
}

export type ToolLookup =
  | { readonly kind: "listed"; readonly tool: CatalogueTool }
  | {
      readonly kind: "filtered";
      readonly name: string;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "unavailable";
      readonly name: string;
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "unknown"; readonly name: string };

export interface CatalogueSnapshot {
  readonly mode: WireMode;
  /** `data.wire.caps` (effective caps the dashboard accepted); [] in legacy mode. */
  readonly wireCaps: readonly string[];
  /** `data.wire.refresh_after_s` (clamped 60..3600); null in legacy mode. */
  readonly refreshAfterS: number | null;
  /** Tools served in tools/list, in dashboard order. */
  readonly tools: readonly CatalogueTool[];
  /** Every tool name the dashboard sent → how the bridge treats it. */
  readonly entries: ReadonlyMap<string, ToolLookup>;
  /** Canonical JSON of each wire entry's contract (stale-list comparison). */
  readonly contracts: ReadonlyMap<string, string>;
  /** Dashboard-authored server instructions (v2 only; sanitized). */
  readonly instructions?: string;
  readonly server?: { readonly name?: string; readonly version?: string };
  readonly tenantId?: number;
  readonly userId?: number | null;
  readonly deviceAllowlist?: readonly string[] | null;
  /** What clients see + the mode; a change triggers tools/list_changed. */
  readonly fingerprint: string;
  readonly fetchedAt: number;
}

export interface BuildContext {
  readonly bridgeCaps: readonly BridgeCap[];
  readonly filters: ToolFilters;
  readonly now: number;
}

export class CatalogueError extends Error {
  override readonly name = "CatalogueError";
}

/** C1: a catalogue-supplied invoke path must stay under `/api/mcp/`. */
export function isValidInvokePath(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.startsWith(MCP_PATH_PREFIX) &&
    INVOKE_SUFFIX_RE.test(p.slice(MCP_PATH_PREFIX.length))
  );
}

/**
 * C1 mode selection: v2 iff `wire.version === 2`, `wire.invoke_path`
 * is valid and a usable `catalog_hash` is present; otherwise legacy.
 */
export function selectWireMode(data: Record<string, unknown>): {
  mode: WireMode;
  wireCaps: string[];
  refreshAfterS: number | null;
} {
  const wire = data.wire;
  if (
    isPlainObject(wire) &&
    wire.version === 2 &&
    isValidInvokePath(wire.invoke_path) &&
    typeof wire.catalog_hash === "string" &&
    CATALOG_HASH_RE.test(wire.catalog_hash)
  ) {
    const caps = Array.isArray(wire.caps)
      ? wire.caps.filter(
          (c): c is string => typeof c === "string" && CAP_TOKEN_RE.test(c),
        )
      : [];
    const r = wire.refresh_after_s;
    const refreshAfterS =
      typeof r === "number" && Number.isFinite(r)
        ? Math.min(Math.max(Math.round(r), 60), 3600)
        : DEFAULT_REFRESH_S;
    return {
      mode: {
        kind: "v2",
        invokePath: wire.invoke_path,
        catalogHash: wire.catalog_hash,
      },
      wireCaps: [...new Set(caps)].slice(0, 16),
      refreshAfterS,
    };
  }
  return { mode: LEGACY_MODE, wireCaps: [], refreshAfterS: null };
}

function sanitizeInstructions(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .slice(0, MAX_INSTRUCTIONS_CHARS)
    .trim();
  return clean.length > 0 ? clean : undefined;
}

function readTags(raw: unknown, scope: string | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter(
        (t): t is string =>
          typeof t === "string" && t.length > 0 && t.length <= 64,
      )
      .slice(0, 32);
  }
  return scope ? [scope] : [];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/**
 * Builds a snapshot from a `GET /api/mcp/tools` body. Pure; throws
 * {@link CatalogueError} when the body is not a catalogue at all.
 * Individual bad tools are dropped (logged) instead.
 */
export function buildSnapshot(
  body: unknown,
  ctx: BuildContext,
): CatalogueSnapshot {
  if (
    !isPlainObject(body) ||
    body.success !== true ||
    !isPlainObject(body.data) ||
    !Array.isArray(body.data.tools)
  ) {
    throw new CatalogueError(
      "unexpected catalogue body — expected { success: true, data: { tools: [...] } }",
    );
  }
  const data = body.data;
  const { mode, wireCaps, refreshAfterS } = selectWireMode(data);
  const v2 = mode.kind === "v2";
  const caps = new Set<string>(ctx.bridgeCaps);

  const tools: CatalogueTool[] = [];
  const entries = new Map<string, ToolLookup>();
  const contracts = new Map<string, string>();
  const rawTools: unknown[] = data.tools as unknown[];

  for (const raw of rawTools) {
    if (
      !isPlainObject(raw) ||
      typeof raw.name !== "string" ||
      !TOOL_NAME_RE.test(raw.name)
    ) {
      logger.warn("Dropping a catalogue entry without a valid tool name.");
      continue;
    }
    const name = raw.name;
    if (entries.has(name)) {
      logger.warn(`Dropping duplicate catalogue entry "${name}".`);
      continue;
    }
    contracts.set(
      name,
      canonicalJSON({
        name,
        description: raw.description ?? null,
        inputSchema: raw.inputSchema ?? null,
        annotations: raw.annotations ?? null,
        scope: raw.scope ?? null,
        safety: raw.safety ?? null,
      }),
    );

    const unavailable = (
      code: string,
      message: string,
      warn?: string,
    ): void => {
      if (warn) logger.warn(`Dropping tool "${name}": ${warn}`);
      entries.set(name, { kind: "unavailable", name, code, message });
    };

    if (!isValidInputSchema(raw.inputSchema)) {
      unavailable(
        "bridge.protocol_error",
        `"${name}" has an invalid input schema; it is not available through this bridge`,
        "invalid inputSchema",
      );
      continue;
    }
    const rawSchema = raw.inputSchema;

    const specResult = extractLocalFileSpecs(rawSchema);
    if (!specResult.ok) {
      unavailable(
        "bridge.protocol_error",
        `"${name}" uses an unsupported local-file parameter; update the Agentfy bridge`,
        `unsupported local-file spec (${specResult.reason})`,
      );
      continue;
    }
    const localFiles = specResult.specs;
    if (localFiles.read || localFiles.write) {
      if (!v2) {
        unavailable(
          "bridge.protocol_error",
          `"${name}" transfers local files, which this dashboard connection does not support`,
          "local-file tools need wire v2",
        );
        continue;
      }
      if (localFiles.read && !caps.has("local-read-v1")) {
        unavailable(
          "bridge.local_read_disabled",
          "reading local files is disabled; start the bridge with --allow-dir <folder> (or AGENTFY_ALLOW_DIRS)",
        );
        continue;
      }
      if (localFiles.write && !caps.has("local-write-v1")) {
        unavailable(
          "bridge.downloads_disabled",
          "downloads are disabled in this bridge (started with --no-download)",
        );
        continue;
      }
    }

    let inputSchema: Record<string, unknown>;
    try {
      inputSchema = stripVendorKeys(rawSchema);
    } catch (err) {
      unavailable(
        "bridge.protocol_error",
        `"${name}" has an invalid input schema; it is not available through this bridge`,
        err instanceof SchemaError
          ? err.message
          : "schema could not be processed",
      );
      continue;
    }

    const scope = str(raw.scope);
    const safety = str(raw.safety);
    const rawTitle = str(raw.title);
    const title =
      v2 && rawTitle && rawTitle.length > 0 ? rawTitle : titleFromName(name);
    const annotations =
      v2 && isPlainObject(raw.annotations)
        ? sanitizeAnnotations(raw.annotations, title)
        : deriveAnnotations(safety, scope, title);
    const timeout = raw.timeout_ms;
    const tool: CatalogueTool = {
      name,
      title,
      description: str(raw.description) ?? "",
      inputSchema,
      annotations,
      ...(v2 && isPlainObject(raw._meta) ? { meta: raw._meta } : {}),
      ...(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? { timeoutMs: timeout }
        : {}),
      tags: readTags(raw.tags, scope),
      ...(scope ? { scope } : {}),
      ...(safety ? { safety } : {}),
      localFiles,
    };

    if (!passesFilters(tool, ctx.filters)) {
      entries.set(name, {
        kind: "filtered",
        name,
        code: "bridge.tool_filtered",
        message: `"${name}" is disabled by this bridge's tool filters`,
      });
      continue;
    }
    entries.set(name, { kind: "listed", tool });
    tools.push(tool);
  }

  const server = isPlainObject(data.server)
    ? { name: str(data.server.name), version: str(data.server.version) }
    : undefined;
  const allowlist = data.device_allowlist;
  const instructions = v2 ? sanitizeInstructions(data.instructions) : undefined;

  return {
    mode,
    wireCaps,
    refreshAfterS,
    tools,
    entries,
    contracts,
    ...(instructions ? { instructions } : {}),
    ...(server ? { server } : {}),
    ...(typeof data.tenant_id === "number" ? { tenantId: data.tenant_id } : {}),
    ...(typeof data.user_id === "number" || data.user_id === null
      ? { userId: data.user_id as number | null }
      : {}),
    ...(Array.isArray(allowlist) || allowlist === null
      ? {
          deviceAllowlist: Array.isArray(allowlist)
            ? allowlist.filter((d): d is string => typeof d === "string")
            : null,
        }
      : {}),
    fingerprint: canonicalJSON({
      mode: mode.kind,
      invokePath: mode.kind === "v2" ? mode.invokePath : null,
      catalogHash: mode.kind === "v2" ? mode.catalogHash : null,
      wireCaps,
      tools: tools.map(toMcpTool),
    }),
    fetchedAt: ctx.now,
  };
}

/** The `tools/list` entry for a tool. */
export function toMcpTool(t: CatalogueTool): Tool {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema as Tool["inputSchema"],
    annotations: { ...t.annotations },
    ...(t.meta ? { _meta: t.meta } : {}),
  };
}

/**
 * C1 stale-list comparison key for `name`: mode, invoke path, wire caps
 * and the tool's wire entry. Equal keys before and after a refresh mean
 * a retry with the new hash is safe.
 */
export function contractKey(snap: CatalogueSnapshot, name: string): string {
  return canonicalJSON({
    mode: snap.mode.kind,
    invokePath: snap.mode.kind === "v2" ? snap.mode.invokePath : null,
    wireCaps: snap.wireCaps,
    tool: snap.contracts.get(name) ?? null,
  });
}

export type RefreshReason =
  | "timer"
  | "header"
  | "stale"
  | "route404"
  | "notfound"
  | "manual";

export interface RefreshOutcome {
  /** False when the fetch failed; the previous list is kept. */
  readonly ok: boolean;
  /** The served list, mode or hash changed (tools/list_changed was sent). */
  readonly changed: boolean;
  /** 304: the held v2 list is current. */
  readonly notModified: boolean;
  readonly snapshot: CatalogueSnapshot;
  readonly error?: string;
}

interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CatalogueOptions {
  readonly client: Pick<DashboardClient, "getCatalogue">;
  readonly bridgeCaps: readonly BridgeCap[];
  readonly filters?: ToolFilters;
  /** --catalog-refresh-s; undefined = the dashboard's value; 0 = no timer. */
  readonly refreshS?: number;
  /** Called after the served list changed (wire it to sendToolListChanged). */
  onChange?: () => void | Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly timers?: TimerApi;
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class Catalogue {
  /** Wire this to `server.sendToolListChanged()`. */
  onChange?: () => void | Promise<void>;

  private readonly client: Pick<DashboardClient, "getCatalogue">;
  private readonly bridgeCaps: readonly BridgeCap[];
  private readonly filters: ToolFilters;
  private readonly refreshS?: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timers: TimerApi;
  private current?: CatalogueSnapshot;
  private inflight?: Promise<RefreshOutcome>;
  private timer?: unknown;
  private started = false;
  private lastNotFoundRefresh = Number.NEGATIVE_INFINITY;
  private lastHeaderMismatch?: { value: string; at: number };
  /** Served tools whose contract changed since the model last called them. */
  private readonly pendingChanged = new Set<string>();

  constructor(opts: CatalogueOptions) {
    this.client = opts.client;
    this.bridgeCaps = opts.bridgeCaps;
    this.filters = opts.filters ?? NO_FILTERS;
    this.refreshS = opts.refreshS;
    this.onChange = opts.onChange;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.timers = opts.timers ?? defaultTimers;
  }

  /** The current snapshot. Throws before {@link load} succeeded. */
  get snapshot(): CatalogueSnapshot {
    if (!this.current) throw new CatalogueError("catalogue not loaded");
    return this.current;
  }

  get mode(): WireMode {
    return this.snapshot.mode;
  }

  /** Initial fetch (startup). Throws {@link CatalogueError} on failure. */
  async load(): Promise<CatalogueSnapshot> {
    let res;
    try {
      res = await this.client.getCatalogue();
    } catch (err) {
      throw new CatalogueError(
        `cannot fetch the tool catalogue: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok || !res.isJson) {
      throw new CatalogueError(
        `cannot fetch the tool catalogue: ${describeFailure(res)}`,
      );
    }
    const snap = buildSnapshot(res.json, this.buildContext());
    this.current = snap;
    this.logSummary(snap);
    this.schedule();
    return snap;
  }

  /** Arms the refresh timer. */
  start(): void {
    this.started = true;
    this.schedule();
  }

  /** Disarms the refresh timer (shutdown). */
  stop(): void {
    this.started = false;
    this.clearTimer();
  }

  /** MCP `tools/list` result. */
  listTools(): Tool[] {
    return this.snapshot.tools.map(toMcpTool);
  }

  lookup(name: string): ToolLookup {
    return this.snapshot.entries.get(name) ?? { kind: "unknown", name };
  }

  /**
   * C1: true once for a tool whose contract a refresh changed since its
   * last call (the caller then refuses the call with
   * `[bridge.catalog_changed]` without sending it); false otherwise.
   */
  consumeChanged(name: string): boolean {
    return this.pendingChanged.delete(name);
  }

  /**
   * Re-fetches the catalogue (single-flight: concurrent callers share
   * one request). Never throws; on failure the old list stays.
   */
  refresh(reason: RefreshReason = "manual"): Promise<RefreshOutcome> {
    if (!this.inflight) {
      this.inflight = this.doRefresh(reason).finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  /**
   * Call with the headers of every dashboard response in v2 mode: an
   * `X-Agentfy-Catalog` different from the held hash starts a refresh
   * (the same mismatching value at most once per 60 s). Returns the
   * refresh promise when one was started.
   */
  observeResponse(headers: {
    get(name: string): string | null;
  }): Promise<RefreshOutcome> | undefined {
    const snap = this.current;
    if (!snap || snap.mode.kind !== "v2") return undefined;
    const value = headers.get(CATALOG_HEADER);
    if (!value || value === snap.mode.catalogHash) return undefined;
    const t = this.now();
    const last = this.lastHeaderMismatch;
    if (last && last.value === value && t - last.at < 60_000) return undefined;
    this.lastHeaderMismatch = { value, at: t };
    return this.refresh("header");
  }

  /** After a `404 mcp.tool_not_found`: refresh at most once per 60 s. */
  noteToolNotFound(): Promise<RefreshOutcome> | undefined {
    const t = this.now();
    if (t - this.lastNotFoundRefresh < TOOL_NOT_FOUND_REFRESH_MS)
      return undefined;
    this.lastNotFoundRefresh = t;
    return this.refresh("notfound");
  }

  private buildContext(): BuildContext {
    return {
      bridgeCaps: this.bridgeCaps,
      filters: this.filters,
      now: this.now(),
    };
  }

  private async doRefresh(reason: RefreshReason): Promise<RefreshOutcome> {
    const prev = this.snapshot;
    const held = prev.mode.kind === "v2" ? prev.mode.catalogHash : undefined;
    try {
      let res;
      try {
        res = await this.client.getCatalogue(held);
      } catch (err) {
        return this.failed(
          prev,
          err instanceof HttpError
            ? `[${err.code}] ${err.message}`
            : String(err),
        );
      }
      if (res.status === 304) {
        if (!held)
          return this.failed(prev, "unexpected 304 without If-None-Match");
        const kept: CatalogueSnapshot = { ...prev, fetchedAt: this.now() };
        this.current = kept;
        logger.debug(`Tool catalogue unchanged (${reason}).`);
        return { ok: true, changed: false, notModified: true, snapshot: kept };
      }
      if (!res.ok || !res.isJson)
        return this.failed(prev, describeFailure(res));

      let next: CatalogueSnapshot;
      try {
        next = buildSnapshot(res.json, this.buildContext());
      } catch (err) {
        return this.failed(
          prev,
          err instanceof Error ? err.message : String(err),
        );
      }
      const changed = next.fingerprint !== prev.fingerprint;
      // Only tools the model was given can be called with a stale idea
      // of their contract; a mode or wire-caps switch changes every key.
      for (const t of prev.tools) {
        if (contractKey(prev, t.name) !== contractKey(next, t.name))
          this.pendingChanged.add(t.name);
      }
      this.current = next;
      if (changed) {
        this.logSummary(next, reason);
        await this.notify();
      }
      return { ok: true, changed, notModified: false, snapshot: next };
    } finally {
      this.schedule();
    }
  }

  private failed(prev: CatalogueSnapshot, error: string): RefreshOutcome {
    logger.warn(
      `Tool catalogue refresh failed (keeping the current list): ${error}`,
    );
    return {
      ok: false,
      changed: false,
      notModified: false,
      snapshot: prev,
      error,
    };
  }

  private async notify(): Promise<void> {
    try {
      await this.onChange?.();
    } catch (err) {
      logger.debug(
        `tools/list_changed not delivered: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.started || !this.current) return;
    const base =
      this.refreshS ?? this.current.refreshAfterS ?? DEFAULT_REFRESH_S;
    if (!(base > 0)) return;
    const delayMs = base * 1000 * (0.8 + 0.4 * this.random());
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.refresh("timer");
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private logSummary(snap: CatalogueSnapshot, reason?: RefreshReason): void {
    let filtered = 0;
    let unavailable = 0;
    for (const e of snap.entries.values()) {
      if (e.kind === "filtered") filtered++;
      if (e.kind === "unavailable") unavailable++;
    }
    logger.info(
      `Tool catalogue${reason ? ` updated (${reason})` : ""}: ${snap.tools.length} tools, ` +
        `wire ${snap.mode.kind === "v2" ? "v2" : "legacy"}` +
        (filtered ? `, ${filtered} filtered` : "") +
        (unavailable ? `, ${unavailable} unavailable` : "") +
        ".",
    );
  }
}

function describeFailure(res: {
  status: number;
  isJson: boolean;
  json: unknown;
  text: string;
}): string {
  if (!res.isJson) return nonJsonErrorText(res.status, res.text);
  const body = res.json;
  if (isPlainObject(body)) {
    const code = str(body.error_code) ?? `http_${res.status}`;
    const message =
      str(body.message) ?? str(body.error) ?? `HTTP ${res.status}`;
    return `[${code}] ${message}`;
  }
  return `HTTP ${res.status}`;
}

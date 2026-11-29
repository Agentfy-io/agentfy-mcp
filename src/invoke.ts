// tools/call → dashboard invoke (spec C1 stale lists, C3.1/C3.2 loops,
// C4.3 rendering, §F timeouts / cancellation / progress / --max-call-s).
//
//   plain tools     one invoke (+ one silent retry after a stale list),
//                   rendered per C4.3; a progress heartbeat every 10 s
//   mode:"read"     confine → size cap → confirm → sha256 → chunk loop
//                   following `mcp.next.local_offset`, starting at the
//                   offset the dashboard last acknowledged for the same
//                   upload_id in this process; pauses between chunks to
//                   stay inside --max-call-s, but only after a chunk was
//                   accepted in this call (every call makes progress)
//   mode:"write"    resume from the sidecar → blob loop following
//                   `mcp.next.args`; part file kept on timeout, removed
//                   on protocol errors and cancellation
//
// The bridge-filled property (e.g. a local path) is removed from the
// arguments before anything is sent; only sanitized basenames leave the
// machine. Generic: no tool names, only the C1–C4 protocol keys.

import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ContentBlock,
  ProgressNotification,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type Catalogue,
  type CatalogueTool,
  contractKey,
} from "./catalogue.js";
import {
  type ConfirmUploads,
  DEFAULT_MAX_CALL_S,
  type LocalFilesConfig,
  type RootContext,
} from "./config.js";
import { confirmUpload, type ElicitationHost } from "./confirm.js";
import {
  appendToFirstText,
  BASE64_RE,
  capResultSize,
  contentOf,
  type Envelope,
  errorCodeOf,
  errorResult,
  isCatalogStale,
  isRouteNotFound,
  MIME_RE,
  parseEnvelope,
  type RenderOptions,
  renderEnvelope,
  RESOURCE_LINK_MIN_PROTOCOL,
  textResult,
  type ToolResult,
} from "./content.js";
import {
  type DashboardClient,
  HttpError,
  type HttpResponse,
  httpErrorText,
  invokeTimeoutMs,
} from "./http.js";
import {
  confineRead,
  DownloadDuplicate,
  downloadFileName,
  DownloadStore,
  errnoOf,
  LocalFileChanged,
  type LocalFile,
  type LocalFs,
  type PartFile,
  TransferAborted,
} from "./localfiles.js";
import type {
  LocalFileBinding,
  LocalFileReadSpec,
  LocalFileWriteSpec,
} from "./schema.js";
import { canonicalJSON, isPlainObject } from "./utils/json.js";
import { logger } from "./utils/logger.js";

export const CATALOG_CHANGED_TEXT =
  "[bridge.catalog_changed] the Agentfy tool list changed; re-read the tool descriptions before acting";
const CANCELLED_TEXT = httpErrorText(
  new HttpError("cancelled", "the call was cancelled"),
  "",
);

/** §F: heartbeat interval for calls that are not transfers. */
export const PROGRESS_INTERVAL_MS = 10_000;
/** C4.2: `blob.data_b64` bound. */
export const MAX_BLOB_BASE64 = 3_145_728;
/** C4.2: `next.args` carries at most this many primitive values. */
export const MAX_NEXT_ARGS = 8;
/** C3.1 warm resume: uploads whose acknowledged offset is remembered. */
export const RESUME_OFFSETS_MAX = 32;
/** C3.1 warm resume: how long an offset is remembered (the staging TTL). */
export const RESUME_OFFSET_TTL_MS = 600_000;

const SHA256_RE = /^[0-9a-f]{64}$/;
const NEXT_ARG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Hooks for tests; production code never sets them. */
export interface InvokerTestHooks {
  /** Monotonic clock in ms (default `performance.now`). */
  readonly now?: () => number;
  readonly progressIntervalMs?: number;
  /** Overrides the per-invoke HTTP timeout. */
  readonly timeoutMs?: (wireTimeoutMs: number | undefined) => number;
  readonly fs?: LocalFs;
  readonly platform?: NodeJS.Platform;
  /** Home folder for `~/` expansion and the download-folder checks. */
  readonly rootContext?: RootContext;
  /** Wall clock for part-file ages (default `Date.now`). */
  readonly wallClock?: () => number;
  readonly processLimitBytes?: number;
  readonly confirmTimeoutMs?: number;
}

export interface InvokerDeps {
  readonly catalogue: Catalogue;
  readonly client: Pick<DashboardClient, "invoke" | "baseUrl" | "caps">;
  /** AGENTFY_TIMEOUT_MS floor for per-call HTTP timeouts. */
  readonly timeoutFloorMs?: number;
  /** --max-call-s (default 45). */
  readonly maxCallS?: number;
  /** Allowed folders / download folder; undefined = both disabled. */
  readonly localFiles?: LocalFilesConfig;
  /** --confirm-uploads (default auto). */
  readonly confirmUploads?: ConfirmUploads;
  /** The MCP server (elicitation for upload confirmation). */
  readonly elicitation?: ElicitationHost;
  /** Negotiated MCP protocol version (resource_link downgrade). */
  readonly protocolVersion?: () => string | undefined;
  readonly testing?: InvokerTestHooks;
}

/** Per tools/call context from the SDK request handler. */
export interface CallContext {
  /** Client cancellation (`extra.signal`). */
  readonly signal: AbortSignal;
  /** `params._meta.progressToken`; no progress is sent without it. */
  readonly progressToken?: string | number;
  readonly sendNotification?: (n: ProgressNotification) => Promise<void>;
}

/** Everything a download loop needs besides the call. */
interface DownloadJob {
  readonly spec: LocalFileWriteSpec;
  /** Arguments without the bridge property and the offset argument. */
  readonly base: Record<string, unknown>;
  /** The caller's file name (bridge property), if given. */
  readonly rawName: string | undefined;
  readonly store: DownloadStore;
  /** Realpath of the download folder. */
  readonly dir: string;
  /** Part-file key: first 16 hex of sha256(canonicalJSON(base)). */
  readonly key: string;
  /** min(spec.max_bytes, --max-file-mb). */
  readonly cap: number;
}

/** One tools/call in flight. */
interface Call {
  readonly name: string;
  readonly signal: AbortSignal;
  /** When the tools/call arrived (monotonic ms). */
  readonly start: number;
  readonly progress: Progress;
}

type Exchange =
  | { readonly kind: "reply"; readonly env: Envelope; readonly ms: number }
  | {
      readonly kind: "failed";
      readonly result: ToolResult;
      /** An HTTP failure that may still have reached the device (timeout). */
      readonly timeout: boolean;
      /** The client cancelled this tools/call. */
      readonly cancelled: boolean;
    };

/** Monotonic progress notifications for one call (§F). */
class Progress {
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly token: string | number | undefined,
    private readonly send: CallContext["sendNotification"],
    private readonly now: () => number,
    private readonly intervalMs: number,
  ) {}

  /** Sends `{progress, total?}` when it is larger than the last value sent. */
  report(progress: number, total?: number): void {
    if (this.token === undefined || !this.send || !(progress > this.last))
      return;
    this.last = progress;
    this.send({
      method: "notifications/progress",
      params: {
        progressToken: this.token,
        progress,
        ...(total !== undefined ? { total } : {}),
      },
    }).catch(() => undefined);
  }

  /** `{progress: elapsed_ms}` every interval until the returned stop(). */
  heartbeat(start: number): () => void {
    if (this.token === undefined || !this.send) return () => undefined;
    const timer = setInterval(
      () => this.report(Math.round(this.now() - start)),
      this.intervalMs,
    );
    timer.unref?.();
    return () => clearInterval(timer);
  }
}

interface Blob {
  readonly data: Buffer;
  readonly offset: number;
  readonly length: number;
  readonly total: number;
  readonly eof: boolean;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly sha256?: string;
}

/**
 * upload_id → the offset the dashboard last acknowledged (C3.1), so a
 * repeated call continues there instead of re-sending chunk 0 to learn
 * it. Bounded (LRU of {@link RESUME_OFFSETS_MAX}); an entry expires
 * {@link RESUME_OFFSET_TTL_MS} after its last update. A wrong offset is
 * harmless: the dashboard answers with the right one.
 */
export class ResumeOffsets {
  private readonly entries = new Map<string, { offset: number; at: number }>();

  constructor(private readonly now: () => number) {}

  get(id: string): number | undefined {
    const e = this.entries.get(id);
    if (!e) return undefined;
    this.entries.delete(id);
    if (this.now() - e.at > RESUME_OFFSET_TTL_MS) return undefined;
    this.entries.set(id, e); // most recently used
    return e.offset;
  }

  set(id: string, offset: number): void {
    this.entries.delete(id);
    this.entries.set(id, { offset, at: this.now() });
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= RESUME_OFFSETS_MAX) break;
      this.entries.delete(oldest);
    }
  }

  delete(id: string): void {
    this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** `mcp.blob`: null when absent, "invalid" when malformed (C3.2 shape). */
function parseBlob(raw: unknown): Blob | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return "invalid";
  const b64 = raw.data_b64;
  if (
    typeof b64 !== "string" ||
    b64.length > MAX_BLOB_BASE64 ||
    b64.length % 4 !== 0 ||
    !BASE64_RE.test(b64)
  )
    return "invalid";
  if (
    !isCount(raw.offset) ||
    !isCount(raw.length) ||
    !isCount(raw.total_bytes) ||
    typeof raw.eof !== "boolean"
  )
    return "invalid";
  if (raw.sha256 !== undefined && raw.sha256 !== null) {
    if (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256))
      return "invalid";
  }
  return {
    data: Buffer.from(b64, "base64"),
    offset: raw.offset,
    length: raw.length,
    total: raw.total_bytes,
    eof: raw.eof,
    ...(typeof raw.file_name === "string" ? { fileName: raw.file_name } : {}),
    ...(typeof raw.mime_type === "string" && MIME_RE.test(raw.mime_type)
      ? { mimeType: raw.mime_type }
      : {}),
    ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256 } : {}),
  };
}

/** `mcp.next.args`: a plain object of ≤ 8 string|number|boolean values. */
function parseNextArgs(next: unknown): Record<string, unknown> | null {
  if (!isPlainObject(next) || !isPlainObject(next.args)) return null;
  const entries = Object.entries(next.args);
  if (entries.length > MAX_NEXT_ARGS) return null;
  for (const [k, v] of entries) {
    if (!NEXT_ARG_KEY_RE.test(k)) return null;
    const t = typeof v;
    if (
      t !== "string" &&
      t !== "boolean" &&
      !(t === "number" && Number.isFinite(v))
    )
      return null;
  }
  return { ...next.args };
}

function omit(
  args: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (!keys.includes(k)) out[k] = v;
  return out;
}

function sha256hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function sentSuffix(offset: number, size: number): string {
  return ` (sent ${offset} of ${size} bytes)`;
}

function pausedText(
  kind: "upload" | "download",
  done: number,
  total: number,
  tool: string,
): string {
  const head =
    kind === "upload"
      ? `Transferred ${done} of ${total} bytes`
      : `Saved ${done} of ${total} bytes so far`;
  return (
    `${head}; paused to stay within the client's time limit. ` +
    `Call ${tool} again with the same arguments to continue.`
  );
}

export class Invoker {
  private readonly deps: InvokerDeps;
  private readonly now: () => number;
  private readonly maxCallMs: number;
  private readonly dashboardOrigin: string;
  private readonly downloads?: DownloadStore;
  private readonly resume: ResumeOffsets;

  constructor(deps: InvokerDeps) {
    this.deps = deps;
    this.now = deps.testing?.now ?? (() => performance.now());
    this.resume = new ResumeOffsets(this.now);
    this.maxCallMs = (deps.maxCallS ?? DEFAULT_MAX_CALL_S) * 1000;
    this.dashboardOrigin = new URL(deps.client.baseUrl).origin;
    const lf = deps.localFiles;
    if (lf?.downloadDir) {
      // No filesystem call: the folder is created on the first download.
      this.downloads = new DownloadStore({
        dir: lf.downloadDir,
        allowDotfiles: lf.allowDotfiles,
        fs: deps.testing?.fs,
        platform: deps.testing?.platform,
        rootContext: deps.testing?.rootContext,
        now: deps.testing?.wallClock,
        processLimitBytes: deps.testing?.processLimitBytes,
      });
    }
  }

  /**
   * Handles one MCP tools/call. Never throws. Every result passes the
   * serialized-size guard ({@link capResultSize}) on the way out.
   */
  async call(
    name: string,
    args: unknown,
    ctx: CallContext,
  ): Promise<ToolResult> {
    const result = await this.dispatch(name, args, ctx);
    const capped = capResultSize(result);
    if (capped !== result)
      logger.warn(`tools/call ${name}: result over the size limit, refused`);
    return capped;
  }

  private async dispatch(
    name: string,
    args: unknown,
    ctx: CallContext,
  ): Promise<ToolResult> {
    const call: Call = {
      name,
      signal: ctx.signal,
      start: this.now(),
      progress: new Progress(
        ctx.progressToken,
        ctx.sendNotification,
        this.now,
        this.deps.testing?.progressIntervalMs ?? PROGRESS_INTERVAL_MS,
      ),
    };
    try {
      const found = this.deps.catalogue.lookup(name);
      if (found.kind === "filtered" || found.kind === "unavailable")
        return errorResult(`[${found.code}] ${found.message}`);
      const tool = found.kind === "listed" ? found.tool : undefined;
      const a = args ?? {};
      if (!isPlainObject(a))
        return errorResult(
          "[bridge.protocol_error] tool arguments must be an object",
        );

      const { read, write } = tool?.localFiles ?? {};
      if (read && write) {
        return errorResult(
          `[bridge.protocol_error] "${name}" combines an upload and a download parameter, which this bridge does not support`,
        );
      }
      if (read) return await this.upload(call, read, a);
      if (write) return await this.download(call, write, a);
      return await this.plain(call, a);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`tools/call ${name} failed: ${message}`);
      return errorResult(`[bridge.protocol_error] ${message}`);
    }
  }

  private renderOptions(): RenderOptions {
    return {
      dashboardOrigin: this.dashboardOrigin,
      protocolVersion: this.deps.protocolVersion?.(),
      richContent: this.deps.client.caps.includes("content-v1"),
    };
  }

  private timeoutFor(tool: CatalogueTool | undefined): number {
    const override = this.deps.testing?.timeoutMs;
    return override
      ? override(tool?.timeoutMs)
      : invokeTimeoutMs(tool?.timeoutMs, this.deps.timeoutFloorMs);
  }

  /**
   * One invoke with the C1 stale-list rule: on 409 `mcp.catalog_stale`
   * or a v2 route-404 the catalogue is re-fetched; when the mode, wire
   * caps and the tool's contract are unchanged the invoke is retried
   * once with the new hash, otherwise `[bridge.catalog_changed]`. A
   * tool whose contract an earlier (background) refresh changed is
   * refused the same way once, without sending anything.
   */
  private async exchange(
    call: Call,
    wireArgs: Record<string, unknown>,
  ): Promise<Exchange> {
    const { catalogue, client } = this.deps;
    let retried = false;
    for (;;) {
      if (call.signal.aborted) return this.cancelled();
      if (catalogue.consumeChanged(call.name)) return this.catalogChanged();
      const snap = catalogue.snapshot;
      const mode = snap.mode;
      const entry = snap.entries.get(call.name);
      const tool = entry?.kind === "listed" ? entry.tool : undefined;
      const started = this.now();
      let res: HttpResponse;
      try {
        res = await client.invoke(call.name, wireArgs, mode, {
          timeoutMs: this.timeoutFor(tool),
          signal: call.signal,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          return {
            kind: "failed",
            result: errorResult(httpErrorText(err, call.name)),
            timeout: err.kind === "timeout",
            cancelled: err.kind === "cancelled" && call.signal.aborted,
          };
        }
        throw err;
      }
      const ms = this.now() - started;
      catalogue.observeResponse(res.headers);
      const env = parseEnvelope(res, mode);
      logger.debug(
        `tool ${call.name} → ${res.status} (${res.bytes} bytes, ${Math.round(ms)} ms)`,
      );

      if (env.status === 404 && errorCodeOf(env) === "mcp.tool_not_found")
        void catalogue.noteToolNotFound();

      const stale = mode.kind === "v2" && isCatalogStale(env);
      const routeGone = mode.kind === "v2" && isRouteNotFound(env);
      if (!stale && !routeGone) return { kind: "reply", env, ms };
      if (retried) return { kind: "reply", env, ms }; // rendered as an error
      const before = contractKey(snap, call.name);
      const outcome = await catalogue.refresh(stale ? "stale" : "route404");
      if (!outcome.ok) return { kind: "reply", env, ms };
      if (contractKey(outcome.snapshot, call.name) !== before) {
        catalogue.consumeChanged(call.name); // refused here; not again
        return this.catalogChanged();
      }
      retried = true;
    }
  }

  private catalogChanged(): Exchange {
    return {
      kind: "failed",
      result: errorResult(CATALOG_CHANGED_TEXT),
      timeout: false,
      cancelled: false,
    };
  }

  private cancelled(): Exchange {
    return {
      kind: "failed",
      result: errorResult(CANCELLED_TEXT),
      timeout: false,
      cancelled: true,
    };
  }

  // ─── Plain tools ────────────────────────────────────────────────────

  private async plain(
    call: Call,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const stop = call.progress.heartbeat(call.start);
    try {
      const ex = await this.exchange(call, args);
      if (ex.kind === "failed") return ex.result;
      return renderEnvelope(ex.env, this.renderOptions());
    } finally {
      stop();
    }
  }

  // ─── C3.1 uploads (mode:"read") ─────────────────────────────────────

  private async upload(
    call: Call,
    bind: LocalFileBinding<LocalFileReadSpec>,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const spec = bind.spec;
    const input = args[bind.prop];
    // Wire-only names are filled by the bridge; never let the caller set them.
    const base = omit(args, [
      bind.prop,
      spec.content_arg,
      spec.offset_arg,
      spec.total_arg,
      spec.final_arg,
      spec.upload_id_arg,
      spec.name_arg,
      spec.sha256_arg,
    ]);
    if (input === undefined) {
      if (bind.required)
        return errorResult(
          `[bridge.local_file_denied] "${bind.prop}" is required`,
        );
      return this.plain(call, base);
    }
    const lf = this.deps.localFiles;
    const confined = await confineRead(input, {
      roots: lf?.allowRoots ?? [],
      allowDotfiles: lf?.allowDotfiles ?? false,
      home: this.deps.testing?.rootContext?.home,
      platform: this.deps.testing?.platform,
      fs: this.deps.testing?.fs,
    });
    if (!confined.ok)
      return errorResult(`[${confined.code}] ${confined.reason}`);
    const file = confined.file;
    try {
      return await this.uploadFile(call, spec, base, file, lf?.maxFileBytes);
    } catch (err) {
      if (err instanceof LocalFileChanged)
        return errorResult(
          "[bridge.local_file_denied] the file changed while it was being read",
        );
      if (err instanceof TransferAborted) return errorResult(CANCELLED_TEXT);
      const code = errnoOf(err);
      if (code)
        return errorResult(
          `[bridge.local_file_denied] the file cannot be read (${code})`,
        );
      throw err;
    } finally {
      await file.close();
    }
  }

  private async uploadFile(
    call: Call,
    spec: LocalFileReadSpec,
    base: Record<string, unknown>,
    file: LocalFile,
    maxFileBytes: number | undefined,
  ): Promise<ToolResult> {
    const size = file.size;
    const cap = Math.min(spec.max_bytes, maxFileBytes ?? spec.max_bytes);
    if (size > cap) {
      return errorResult(
        `[bridge.local_file_too_large] ${file.basename} is ${size} bytes; the limit is ${cap} bytes`,
      );
    }

    const confirmed = await confirmUpload({
      mode: this.deps.confirmUploads ?? "auto",
      host: this.deps.elicitation,
      basename: file.basename,
      size,
      signal: call.signal,
      timeoutMs: this.deps.testing?.confirmTimeoutMs,
    });
    if (!confirmed.ok) return errorResult(confirmed.text);
    // The budget counts from the arrival of the tools/call, prompt
    // included: the client's request timer keeps running while the user
    // answers. The pause rule still lets the first chunk go out.
    const callStart = call.start;

    const sha = await file.sha256(call.signal);
    const uploadId = sha256hex(`${sha}:${canonicalJSON(base)}`).slice(0, 32);
    logger.info(`upload ${file.basename} ${size} bytes`);
    logger.debug(`upload source ${file.realPath}`);

    const opts = this.renderOptions();
    const maxIter = Math.ceil(Math.max(size, 1) / spec.chunk_bytes) * 2 + 4;
    const remembered = this.resume.get(uploadId);
    let offset =
      remembered !== undefined && remembered <= size ? remembered : 0;
    let iter = 0;
    /** Duration of the last exchange that accepted bytes. */
    let lastMs = 0;
    /** A chunk was accepted in this call (the pause rule applies). */
    let accepted = false;
    const protocolError = (text: string, suffix: string): ToolResult => {
      this.resume.delete(uploadId);
      return errorResult(`[bridge.protocol_error] ${text}${suffix}`);
    };
    for (;;) {
      if (call.signal.aborted)
        return errorResult(CANCELLED_TEXT + sentSuffix(offset, size));
      // Pausing before any chunk was accepted could leave every repeated
      // call without progress; a call costs at most one offset correction
      // plus one chunk over its budget.
      if (accepted && this.now() - callStart + 1.5 * lastMs > this.maxCallMs)
        return textResult(pausedText("upload", offset, size, call.name));

      const len = Math.min(spec.chunk_bytes, size - offset);
      const chunk = await file.read(offset, len);
      const final = offset + len === size;
      const wire: Record<string, unknown> = {
        ...base,
        [spec.content_arg]: chunk.toString("base64"),
        [spec.offset_arg]: offset,
        [spec.total_arg]: size,
        [spec.final_arg]: final,
        [spec.upload_id_arg]: uploadId,
        [spec.name_arg]: file.basename,
        [spec.sha256_arg]: sha,
      };
      const ex = await this.exchange(call, wire);
      const suffix = sentSuffix(offset, size);
      // Timeouts, cancellation and errors keep the remembered offset: the
      // staged bytes stay resumable.
      if (ex.kind === "failed") return appendToFirstText(ex.result, suffix);
      if (!ex.env.ok)
        return appendToFirstText(renderEnvelope(ex.env, opts), suffix);

      const next = ex.env.mcp?.next;
      const n = isPlainObject(next) ? next.local_offset : undefined;
      if (typeof n === "number") {
        if (!Number.isInteger(n) || n < 0 || n > size)
          return protocolError(
            "the dashboard sent an invalid upload offset",
            suffix,
          );
        if (++iter > maxIter)
          return protocolError("the upload is not making progress", suffix);
        // `n !== offset + len` only corrects the offset (a resume, or
        // staging lost → 0): no bytes moved, so its time does not
        // predict the next chunk's.
        if (n === offset + len) {
          accepted = true;
          lastMs = ex.ms;
        }
        this.resume.set(uploadId, n);
        call.progress.report(n, size);
        offset = n;
        continue;
      }
      if (!final)
        return protocolError("dashboard did not continue the upload", suffix);
      this.resume.delete(uploadId);
      call.progress.report(size, size);
      return renderEnvelope(ex.env, opts);
    }
  }

  // ─── C3.2 downloads (mode:"write") ──────────────────────────────────

  private async download(
    call: Call,
    bind: LocalFileBinding<LocalFileWriteSpec>,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const spec = bind.spec;
    const rawName = args[bind.prop];
    if (rawName !== undefined && typeof rawName !== "string")
      return errorResult(
        `[bridge.local_file_denied] "${bind.prop}" must be a file name`,
      );
    const base = omit(args, [bind.prop, spec.offset_arg]);
    const store = this.downloads;
    const lf = this.deps.localFiles;
    if (!store || !lf) {
      return errorResult(
        "[bridge.downloads_disabled] downloads are disabled in this bridge (started with --no-download)",
      );
    }
    const key = sha256hex(canonicalJSON(base)).slice(0, 16);
    const cap = Math.min(spec.max_bytes, lf.maxFileBytes);

    const ensured = await store.ensureDir();
    if (!ensured.ok) return errorResult(ensured.text);
    const dir = ensured.dir;
    if (!store.lock(key)) {
      return errorResult(
        "[bridge.local_file_denied] the same download is already running; wait for it to finish",
      );
    }
    try {
      await store.cleanup(dir);
      return await this.downloadLoop(call, {
        spec,
        base,
        rawName,
        store,
        dir,
        key,
        cap,
      });
    } catch (err) {
      const code = errnoOf(err);
      if (code) {
        // Local I/O failure (e.g. ENOSPC); a kept part file stays resumable.
        return errorResult(
          `[bridge.downloads_disabled] cannot write ${store.dir} (${code})`,
        );
      }
      throw err;
    } finally {
      store.unlock(key);
    }
  }

  private async downloadLoop(
    call: Call,
    job: DownloadJob,
  ): Promise<ToolResult> {
    const { spec, base, rawName, store, dir, key, cap } = job;
    const opts = this.renderOptions();
    let resume = await store.openResume(dir, key, cap);
    let part: PartFile | undefined = resume?.part;
    let written = resume?.written ?? 0;
    let total: number | null = null;
    let iter = 0;
    let lastMs = 0;
    let first = true;
    let keepPart = true;

    const restart = async (): Promise<Exchange> => {
      await part?.discard();
      part = undefined;
      resume = null;
      written = 0;
      return this.exchange(call, base);
    };
    const fail = async (text: string): Promise<ToolResult> => {
      keepPart = false;
      await part?.discard();
      if (!part) await store.discardPaths(dir, key);
      part = undefined;
      return errorResult(text);
    };

    let ex = await this.exchange(
      call,
      resume ? { ...base, [spec.offset_arg]: resume.written } : base,
    );
    try {
      for (;;) {
        if (ex.kind === "failed") {
          if (ex.cancelled) return await fail(CANCELLED_TEXT);
          return ex.result; // timeout / network / catalogue change: resumable
        }
        if (call.signal.aborted) return await fail(CANCELLED_TEXT);
        lastMs = ex.ms;

        const blob = ex.env.ok ? parseBlob(ex.env.mcp?.blob) : null;
        if (blob === "invalid")
          return await fail(
            "[bridge.protocol_error] the dashboard sent an invalid file chunk",
          );
        if (blob === null) {
          if (resume && first) {
            first = false;
            ex = await restart();
            continue;
          }
          return renderEnvelope(ex.env, opts); // no file (e.g. an error)
        }
        if (
          resume &&
          first &&
          (blob.offset !== written || blob.total !== resume.total)
        ) {
          first = false;
          ex = await restart();
          continue;
        }
        first = false;

        total ??= blob.total;
        if (total > cap) {
          return await fail(
            `[bridge.local_file_too_large] the file is ${total} bytes; this bridge saves at most ${cap} bytes (--max-file-mb)`,
          );
        }
        if (
          blob.total !== total ||
          blob.offset !== written ||
          blob.length !== blob.data.length ||
          written + blob.length > total ||
          blob.eof !== (written + blob.length === total)
        ) {
          return await fail(
            "[bridge.protocol_error] the dashboard sent an inconsistent file chunk",
          );
        }
        if (!store.canWrite(blob.length)) {
          return await fail(
            "[bridge.local_file_too_large] process limit: this bridge process has reached its download limit (2 GiB); restart it to download more",
          );
        }

        try {
          part ??= await store.createPart(dir, key);
        } catch (err) {
          if (err instanceof DownloadDuplicate) {
            keepPart = false;
            return errorResult(
              "[bridge.local_file_denied] the same download is already running; wait for it to finish",
            );
          }
          throw err;
        }
        await part.write(blob.data, written, total);
        written += blob.length;
        store.count(blob.length);
        call.progress.report(written, total);

        if (blob.eof) {
          const sha = await part.sha256(written);
          if (blob.sha256 && blob.sha256 !== sha)
            return await fail("[bridge.protocol_error] sha256 mismatch");
          const finalPath = await part.finalize(
            downloadFileName(rawName ?? blob.fileName, store.platform),
          );
          if (finalPath === null) {
            return await fail(
              "[bridge.local_file_denied] the file name and its numbered variants (1)–(99) already exist in the download folder; pass another name",
            );
          }
          part = undefined; // finalize() removed the part and the sidecar
          return this.savedResult(
            ex.env,
            opts,
            finalPath,
            written,
            sha,
            blob.mimeType,
          );
        }

        if (this.now() - call.start + 1.5 * lastMs > this.maxCallMs)
          return textResult(pausedText("download", written, total, call.name));

        const na = parseNextArgs(ex.env.mcp?.next);
        if (!na || ++iter > Math.ceil(total / Math.max(blob.length, 1)) + 4)
          return await fail(
            "[bridge.protocol_error] the dashboard did not continue the download",
          );
        ex = await this.exchange(call, { ...base, ...na });
      }
    } catch (err) {
      if (err instanceof LocalFileChanged)
        return await fail(
          "[bridge.protocol_error] the partial download changed on disk",
        );
      throw err;
    } finally {
      if (part) {
        if (keepPart) await part.close();
        else await part.discard();
      }
    }
  }

  private savedResult(
    env: Envelope,
    opts: RenderOptions,
    finalPath: string,
    written: number,
    sha: string,
    mimeType: string | undefined,
  ): ToolResult {
    const name = path.basename(finalPath);
    const content: ContentBlock[] = [
      {
        type: "text",
        text: `Saved ${name} (${written} bytes, sha256 ${sha.slice(0, 12)}) to ${finalPath}`,
      },
    ];
    const pv = opts.protocolVersion;
    if (typeof pv === "string" && pv >= RESOURCE_LINK_MIN_PROTOCOL) {
      content.push({
        type: "resource_link",
        uri: pathToFileURL(finalPath).href,
        name,
        ...(mimeType ? { mimeType } : {}),
        size: written,
      });
    }
    for (const b of contentOf(env, opts).blocks)
      if (b.type === "text") content.push(b);
    logger.info(`download ${name} ${written} bytes`);
    logger.debug(`download saved to ${finalPath}`);
    return { content };
  }
}

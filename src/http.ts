// Dashboard HTTP client (spec C1, C4.3 rule 1, §F).
//
// Every request:
//   - refuses redirects (`redirect: "manual"`; any 3xx except 304 is an
//     error) so the API key is never forwarded to another origin;
//   - requires https:// unless the dashboard is on a loopback host or the
//     user passed --allow-insecure-http;
//   - has its own timeout, composed with the caller's and the process
//     shutdown signal;
//   - reads the body exactly once, with a size cap, then JSON-parses it.
//
// Headers follow C1: catalogue fetches always carry the bridge caps;
// invokes carry them (plus catalog, session and client headers) only in
// wire-v2 mode.

import { randomUUID } from "node:crypto";
import { PACKAGE_NAME, VERSION } from "./version.js";
import { logger } from "./utils/logger.js";

/** The only dashboard endpoints this bridge knows (ADR 23: generic plumbing). */
export const ME_PATH = "/api/auth/mcp-me";
export const TOOLS_PATH = "/api/mcp/tools";
export const LEGACY_INVOKE_PATH = "/api/mcp/invoke/";
/** Required prefix of a catalogue-supplied `wire.invoke_path`. */
export const MCP_PATH_PREFIX = "/api/mcp/";

export type BridgeCap =
  | "wire-v2"
  | "content-v1"
  | "local-read-v1"
  | "local-write-v1";

/** Mode the bridge is in; decides the invoke path and headers (C1). */
export type WireMode =
  | { readonly kind: "legacy" }
  | {
      readonly kind: "v2";
      readonly invokePath: string;
      readonly catalogHash: string;
    };

export const LEGACY_MODE: WireMode = Object.freeze({ kind: "legacy" });

/** One id per bridge process (`X-Agentfy-MCP-Session`). */
export const BRIDGE_SESSION_ID: string = randomUUID();

/** `X-Agentfy-Bridge` value, e.g. `agentfy-mcp-server/6.0.0`. */
export const BRIDGE_ID = `${PACKAGE_NAME}/${VERSION}`;

/** C4.3: response bodies are read once, capped at 32 MiB. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Timeout for identity and catalogue fetches. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const HEADER_BRIDGE = "X-Agentfy-Bridge";
const HEADER_CAPS = "X-Agentfy-Bridge-Caps";
const HEADER_CATALOG = "X-Agentfy-Catalog";
const HEADER_SESSION = "X-Agentfy-MCP-Session";
const HEADER_CLIENT = "X-Agentfy-MCP-Client";

/**
 * Caps this bridge advertises (C1 table). `wire-v2` always; `content-v1`
 * unless --no-images; `local-read-v1` when at least one allowed folder
 * passed the startup checks; `local-write-v1` unless --no-download.
 */
export function computeBridgeCaps(o: {
  noImages: boolean;
  localRead: boolean;
  localWrite: boolean;
}): BridgeCap[] {
  const caps: BridgeCap[] = ["wire-v2"];
  if (!o.noImages) caps.push("content-v1");
  if (o.localRead) caps.push("local-read-v1");
  if (o.localWrite) caps.push("local-write-v1");
  return caps;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

export type UrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates and normalizes the dashboard URL (origin plus optional path
 * prefix, no trailing slash). Plain http is accepted only for loopback
 * hosts or with --allow-insecure-http.
 */
export function normalizeDashboardUrl(
  raw: string,
  allowInsecureHttp: boolean,
): UrlCheck {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: `Dashboard URL "${trimmed}" is not a valid URL.`,
    };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, reason: "Dashboard URL must start with https://." };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "Dashboard URL must not contain credentials." };
  }
  if (u.search || u.hash) {
    return {
      ok: false,
      reason: "Dashboard URL must not contain a query string or fragment.",
    };
  }
  if (
    u.protocol === "http:" &&
    !allowInsecureHttp &&
    !isLoopbackHost(u.hostname)
  ) {
    return {
      ok: false,
      reason:
        `Refusing to send the API key over plain http:// to ${u.host}. ` +
        "Use https:// (or --allow-insecure-http on a trusted network).",
    };
  }
  return { ok: true, url: u.origin + u.pathname.replace(/\/+$/, "") };
}

/**
 * Per-call HTTP timeout (§F): the tool's wire budget plus 5 s, raised to
 * the AGENTFY_TIMEOUT_MS floor, clamped to 5..120 s.
 */
export function invokeTimeoutMs(
  wireTimeoutMs: number | undefined,
  floorMs: number | undefined,
): number {
  const wire =
    typeof wireTimeoutMs === "number" &&
    Number.isFinite(wireTimeoutMs) &&
    wireTimeoutMs > 0
      ? wireTimeoutMs
      : 30_000;
  const floor =
    typeof floorMs === "number" && Number.isFinite(floorMs) && floorMs > 0
      ? floorMs
      : 0;
  return Math.min(Math.max(Math.max(wire + 5_000, floor), 5_000), 120_000);
}

export type HttpErrorKind =
  | "redirect"
  | "timeout"
  | "cancelled"
  | "unreachable"
  | "oversize";

/** A request that produced no usable HTTP response. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  constructor(
    readonly kind: HttpErrorKind,
    message: string,
    /** HTTP status for `redirect`. */
    readonly status?: number,
    /** Effective timeout for `timeout`. */
    readonly timeoutMs?: number,
  ) {
    super(message);
  }

  /** Error code used in `[code] message` texts. */
  get code(): string {
    switch (this.kind) {
      case "redirect":
        return `http_${this.status ?? 0}`;
      case "timeout":
        return "bridge.timeout";
      case "cancelled":
        return "bridge.cancelled";
      case "unreachable":
        return "dashboard.unreachable";
      case "oversize":
        return "bridge.result_invalid";
    }
  }
}

/** Tool-result text for an {@link HttpError} raised while invoking `toolName`. */
export function httpErrorText(err: HttpError, toolName: string): string {
  if (err.kind === "timeout") {
    const s = Math.max(1, Math.round((err.timeoutMs ?? 0) / 1000));
    return (
      `[bridge.timeout] "${toolName}" exceeded ${s} s. The action may still have ` +
      "completed on the device — look at the screen before retrying."
    );
  }
  return `[${err.code}] ${err.message}`;
}

/**
 * C4.3 rule 1: a non-JSON body renders as `[http_<status>] <first 300
 * chars, tags stripped>`.
 */
export function nonJsonErrorText(status: number, text: string): string {
  const snippet = text
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return `[http_${status}] ${snippet || `HTTP ${status}`}`;
}

export interface HttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /** The body as read (once). */
  readonly text: string;
  /** Parsed body when `isJson`. */
  readonly json: unknown;
  readonly isJson: boolean;
  readonly bytes: number;
  readonly ms: number;
}

export interface RequestOptions {
  /** Defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Caller cancellation (e.g. the MCP request's `extra.signal`). */
  signal?: AbortSignal;
  /** Defaults to {@link MAX_RESPONSE_BYTES}. */
  maxBodyBytes?: number;
}

export interface DashboardClientOptions {
  baseUrl: string;
  apiKey: string;
  caps: readonly BridgeCap[];
  allowInsecureHttp?: boolean;
  /** Aborts every in-flight request when the bridge shuts down. */
  shutdownSignal?: AbortSignal;
  /** Injectable for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

type RequestKind = "identity" | "catalogue" | "invoke";

const TIMEOUT_REASON = Object.freeze({ bridgeTimeout: true });

/** `X-Agentfy-MCP-Client` value, restricted to the dashboard's accepted charset. */
export function clientHeaderValue(
  info: { name?: string; version?: string } | undefined,
): string | undefined {
  if (!info) return undefined;
  const raw = `${info.name ?? "unknown"}/${info.version ?? "unknown"}`;
  const value = raw
    .replace(/[^A-Za-z0-9._@/ -]/g, "_")
    .slice(0, 64)
    .trim();
  return value.length > 0 ? value : undefined;
}

export class DashboardClient {
  readonly baseUrl: string;
  readonly caps: readonly BridgeCap[];
  private readonly apiKey: string;
  private readonly shutdownSignal?: AbortSignal;
  private readonly fetchImpl: typeof fetch;
  private clientHeader?: string;

  constructor(opts: DashboardClientOptions) {
    const check = normalizeDashboardUrl(
      opts.baseUrl,
      opts.allowInsecureHttp === true,
    );
    if (!check.ok) throw new Error(check.reason);
    this.baseUrl = check.url;
    this.apiKey = opts.apiKey;
    this.caps = Object.freeze([...opts.caps]);
    this.shutdownSignal = opts.shutdownSignal;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Called after MCP `initialize` with the client's `clientInfo`. */
  setClientInfo(info: { name?: string; version?: string } | undefined): void {
    this.clientHeader = clientHeaderValue(info);
  }

  /** C1 header set for one request. Exposed for tests. */
  headersFor(
    kind: RequestKind,
    opts: { mode?: WireMode; ifNoneMatch?: string } = {},
  ): Record<string, string> {
    const h: Record<string, string> = {
      "X-API-Key": this.apiKey,
      [HEADER_BRIDGE]: BRIDGE_ID,
      Accept: "application/json",
    };
    if (kind === "catalogue") {
      h[HEADER_CAPS] = this.caps.join(", ");
      if (opts.ifNoneMatch) h["If-None-Match"] = `"${opts.ifNoneMatch}"`;
    }
    if (kind === "invoke") {
      h["Content-Type"] = "application/json";
      const mode = opts.mode ?? LEGACY_MODE;
      if (mode.kind === "v2") {
        h[HEADER_CAPS] = this.caps.join(", ");
        h[HEADER_CATALOG] = mode.catalogHash;
        h[HEADER_SESSION] = BRIDGE_SESSION_ID;
        if (this.clientHeader) h[HEADER_CLIENT] = this.clientHeader;
      }
    }
    return h;
  }

  /** `GET /api/auth/mcp-me`. */
  getIdentity(opts?: RequestOptions): Promise<HttpResponse> {
    return this.request(
      "GET",
      ME_PATH,
      this.headersFor("identity"),
      undefined,
      opts,
    );
  }

  /**
   * `GET /api/mcp/tools`. Pass the held catalog hash (v2 lists only) to
   * send `If-None-Match`; a 304 then means "unchanged".
   */
  getCatalogue(
    ifNoneMatch?: string,
    opts?: RequestOptions,
  ): Promise<HttpResponse> {
    return this.request(
      "GET",
      TOOLS_PATH,
      this.headersFor("catalogue", { ifNoneMatch }),
      undefined,
      opts,
    );
  }

  /** `POST <invoke path><name>` with `{"args": …}`, path and headers per mode. */
  invoke(
    name: string,
    args: unknown,
    mode: WireMode,
    opts?: RequestOptions,
  ): Promise<HttpResponse> {
    const base = mode.kind === "v2" ? mode.invokePath : LEGACY_INVOKE_PATH;
    return this.request(
      "POST",
      base + encodeURIComponent(name),
      this.headersFor("invoke", { mode }),
      JSON.stringify({ args: args ?? {} }),
      opts,
    );
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string>,
    body: string | undefined,
    opts: RequestOptions = {},
  ): Promise<HttpResponse> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const maxBodyBytes = opts.maxBodyBytes ?? MAX_RESPONSE_BYTES;
    const timeoutCtl = new AbortController();
    const timer = setTimeout(() => timeoutCtl.abort(TIMEOUT_REASON), timeoutMs);
    const signals = [timeoutCtl.signal];
    if (opts.signal) signals.push(opts.signal);
    if (this.shutdownSignal) signals.push(this.shutdownSignal);
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const started = performance.now();

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers,
          body,
          redirect: "manual",
          signal,
        });
      } catch (err) {
        throw this.failure(err, signal, timeoutMs);
      }

      if (
        res.type === "opaqueredirect" ||
        (res.status >= 300 && res.status < 400 && res.status !== 304)
      ) {
        await res.body?.cancel().catch(() => undefined);
        throw new HttpError(
          "redirect",
          "dashboard redirected; refusing to forward the API key",
          res.status,
        );
      }

      let raw: Uint8Array;
      try {
        raw = await readBodyCapped(res, maxBodyBytes);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw this.failure(err, signal, timeoutMs);
      }

      const text = new TextDecoder("utf-8").decode(raw);
      let json: unknown;
      let isJson = false;
      if (text.length > 0) {
        try {
          json = JSON.parse(text);
          isJson = true;
        } catch {
          /* rendered by the caller as [http_<status>] … */
        }
      }
      const ms = Math.round(performance.now() - started);
      logger.debug(
        `${method} ${path} → ${res.status} (${raw.byteLength} bytes, ${ms} ms)`,
      );
      return {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        text,
        json,
        isJson,
        bytes: raw.byteLength,
        ms,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private failure(
    err: unknown,
    signal: AbortSignal,
    timeoutMs: number,
  ): HttpError {
    if (signal.aborted) {
      if (signal.reason === TIMEOUT_REASON) {
        return new HttpError(
          "timeout",
          `request timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s`,
          undefined,
          timeoutMs,
        );
      }
      return new HttpError("cancelled", "the call was cancelled");
    }
    return new HttpError(
      "unreachable",
      `cannot reach the dashboard: ${describeFetchError(err)}`,
    );
  }
}

async function readBodyCapped(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body.cancel().catch(() => undefined);
    throw oversize(maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw oversize(maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function oversize(maxBytes: number): HttpError {
  return new HttpError(
    "oversize",
    `the dashboard response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB`,
  );
}

function describeFetchError(err: unknown): string {
  const cause = (
    err as { cause?: { code?: unknown; message?: unknown } } | undefined
  )?.cause;
  if (cause && typeof cause.code === "string") return cause.code;
  if (cause && typeof cause.message === "string") return cause.message;
  return err instanceof Error ? err.message : String(err);
}

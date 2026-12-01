// Dashboard reply → MCP CallToolResult (spec C4.3).
//
//   parseEnvelope()   one HTTP response → status, body and (wire v2 only)
//                     the `mcp` envelope
//   errorText()       rule 3: `[code] message` + hint + "(retryable)"
//   validateContent() rule 4: block types, base64, mime allowlist, size
//                     budget, https dashboard-origin resource_link, and the
//                     resource_link → text downgrade for old protocols
//   renderEnvelope()  rules 1, 3, 4 and 5 (rule 2, the stale-list
//                     handling, and rule 6, the local-file loops, live in
//                     src/invoke.ts)
//   capResultSize()   final guard on every result: over 8 MiB of JSON →
//                     `[bridge.result_too_large]` (the stdio line limit)
//
// Generic: no tool names, only the C4 protocol keys.

import type {
  CallToolResult,
  ContentBlock,
} from "@modelcontextprotocol/sdk/types.js";
import { type HttpResponse, nonJsonErrorText, type WireMode } from "./http.js";
import { isPlainObject } from "./utils/json.js";

/** The SDK's non-task CallToolResult variant. */
export type ToolResult = Extract<CallToolResult, { content: unknown[] }>;

/** C4.2 bounds. */
export const MAX_CONTENT_BLOCKS = 32;
export const MAX_TEXT_CHARS = 65_536;
export const MAX_IMAGE_BASE64_TOTAL = 3_145_728;
export const IMAGE_MIME_TYPES: readonly string[] = ["image/jpeg", "image/png"];
/** First protocol revision with `resource_link` content blocks. */
export const RESOURCE_LINK_MIN_PROTOCOL = "2025-06-18";

/** C4.3 base64 alphabet (no `data:` prefix, no whitespace). */
export const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
/** A plain `type/subtype` media type. */
export const MIME_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const ERROR_CODE_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** The `mcp` sibling of `data` (wire v2 only, `v === 1`). */
export interface McpEnvelope {
  readonly content?: readonly unknown[];
  readonly blob?: unknown;
  readonly next?: unknown;
}

/** One dashboard reply, read once. */
export interface Envelope {
  readonly status: number;
  /** 2xx, JSON, a plain-object body and `success === true`. */
  readonly ok: boolean;
  readonly isJson: boolean;
  /** Raw body text (used for non-JSON replies). */
  readonly text: string;
  readonly body?: Record<string, unknown>;
  /** Only in wire-v2 mode and only when `mcp.v === 1`. */
  readonly mcp?: McpEnvelope;
}

export interface RenderOptions {
  /** `new URL(dashboardUrl).origin`; resource links must point there. */
  readonly dashboardOrigin: string;
  /** Negotiated MCP protocol version; undefined = unknown (treated as old). */
  readonly protocolVersion?: string;
  /** The bridge advertised `content-v1` (not started with --no-images). */
  readonly richContent: boolean;
}

/** Parses a dashboard reply. `mcp` is ignored entirely in legacy mode (C1). */
export function parseEnvelope(res: HttpResponse, mode: WireMode): Envelope {
  const body = res.isJson && isPlainObject(res.json) ? res.json : undefined;
  const ok = res.ok && body !== undefined && body.success === true;
  let mcp: McpEnvelope | undefined;
  if (mode.kind === "v2" && body && isPlainObject(body.mcp)) {
    const m = body.mcp;
    if (m.v === 1) {
      mcp = {
        ...(Array.isArray(m.content) ? { content: m.content } : {}),
        blob: m.blob,
        next: m.next,
      };
    }
  }
  return {
    status: res.status,
    ok,
    isJson: res.isJson,
    text: res.text,
    ...(body ? { body } : {}),
    ...(mcp ? { mcp } : {}),
  };
}

/** The reply's `error_code` when it is a usable string. */
export function errorCodeOf(env: Envelope): string | undefined {
  const code = env.body?.error_code;
  return typeof code === "string" && ERROR_CODE_RE.test(code)
    ? code
    : undefined;
}

/** C1: 409 `mcp.catalog_stale`. */
export function isCatalogStale(env: Envelope): boolean {
  return env.status === 409 && env.body?.error_code === "mcp.catalog_stale";
}

/** C1: an HTTP 404 whose JSON has no string `error_code` (a missing route). */
export function isRouteNotFound(env: Envelope): boolean {
  return (
    env.status === 404 && env.isJson && typeof env.body?.error_code !== "string"
  );
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * C4.3 rule 3 text: `[<error_code ?? "tool_error">] <message ?? error ??
 * "HTTP <status>">`, then `\nHint: <hint>` unless the message already
 * contains it, then ` (retryable)` when `retryable === true`.
 */
export function errorText(env: Envelope): string {
  if (!env.isJson) return nonJsonErrorText(env.status, env.text);
  const body = env.body ?? {};
  const code = errorCodeOf(env) ?? "tool_error";
  const message = (
    nonEmptyString(body.message) ??
    nonEmptyString(body.error) ??
    `HTTP ${env.status}`
  ).slice(0, MAX_TEXT_CHARS);
  const hint = nonEmptyString(body.hint)?.slice(0, MAX_TEXT_CHARS);
  let text = `[${code}] ${message}`;
  if (hint && !message.includes(hint)) text += `\nHint: ${hint}`;
  if (body.retryable === true) text += " (retryable)";
  return text;
}

export interface ValidatedContent {
  readonly blocks: ContentBlock[];
  /** Number of blocks dropped (invalid, over a bound or not allowed). */
  readonly dropped: number;
}

function isBase64(s: string): boolean {
  return s.length > 0 && s.length % 4 === 0 && BASE64_RE.test(s);
}

function protocolAtLeast(version: string | undefined, min: string): boolean {
  // MCP protocol versions are ISO dates, so string order is date order.
  return typeof version === "string" && version >= min;
}

function validResourceLinkUri(uri: unknown, origin: string): string | null {
  if (typeof uri !== "string" || uri.length > 4096) return null;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.origin !== origin) return null;
  if (u.username || u.password) return null;
  return u.href;
}

/**
 * C4.3 rule 4 validation. Valid blocks keep only their known fields;
 * invalid ones are counted in `dropped`. Blocks beyond the first
 * {@link MAX_CONTENT_BLOCKS} and images beyond the base64 budget are
 * dropped too. `image` / `resource_link` blocks need `content-v1`.
 */
export function validateContent(
  raw: readonly unknown[],
  opts: RenderOptions,
): ValidatedContent {
  const blocks: ContentBlock[] = [];
  let dropped = 0;
  let imageChars = 0;
  const linksAsText = !protocolAtLeast(
    opts.protocolVersion,
    RESOURCE_LINK_MIN_PROTOCOL,
  );

  raw.forEach((item, index) => {
    if (index >= MAX_CONTENT_BLOCKS || !isPlainObject(item)) {
      dropped++;
      return;
    }
    switch (item.type) {
      case "text": {
        if (typeof item.text !== "string" || item.text.length > MAX_TEXT_CHARS)
          break;
        blocks.push({ type: "text", text: item.text });
        return;
      }
      case "image": {
        if (!opts.richContent) break;
        const { data, mimeType } = item;
        if (typeof data !== "string" || !isBase64(data)) break;
        if (
          typeof mimeType !== "string" ||
          !IMAGE_MIME_TYPES.includes(mimeType)
        )
          break;
        if (imageChars + data.length > MAX_IMAGE_BASE64_TOTAL) break;
        imageChars += data.length;
        blocks.push({ type: "image", data, mimeType });
        return;
      }
      case "resource_link": {
        if (!opts.richContent) break;
        const uri = validResourceLinkUri(item.uri, opts.dashboardOrigin);
        const name = nonEmptyString(item.name);
        if (!uri || !name || name.length > 1024) break;
        if (linksAsText) {
          blocks.push({ type: "text", text: `${name}: ${uri}` });
          return;
        }
        const link: ContentBlock = { type: "resource_link", uri, name };
        if (typeof item.title === "string") link.title = item.title;
        if (typeof item.description === "string")
          link.description = item.description;
        if (typeof item.mimeType === "string" && MIME_RE.test(item.mimeType))
          link.mimeType = item.mimeType;
        if (
          typeof item.size === "number" &&
          Number.isSafeInteger(item.size) &&
          item.size >= 0
        )
          link.size = item.size;
        blocks.push(link);
        return;
      }
      default:
        break;
    }
    dropped++;
  });
  return { blocks, dropped };
}

/** `[bridge.result_invalid] <n> block(s) dropped`. */
export function droppedNotice(n: number): ContentBlock {
  return {
    type: "text",
    text: `[bridge.result_invalid] ${n} block(s) dropped`,
  };
}

/** Validated `mcp.content` of a reply plus the drop notice, if any. */
export function contentOf(
  env: Envelope,
  opts: RenderOptions,
): ValidatedContent {
  const raw = env.mcp?.content;
  if (!raw || raw.length === 0) return { blocks: [], dropped: 0 };
  return validateContent(raw, opts);
}

function withNotice(v: ValidatedContent): ContentBlock[] {
  return v.dropped > 0 ? [...v.blocks, droppedNotice(v.dropped)] : v.blocks;
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Largest serialized tools/call result, in UTF-8 bytes. The SDK's stdio
 * reader closes the connection on a line over 10 MiB; this leaves room
 * for the JSON-RPC envelope.
 */
export const MAX_RESULT_BYTES = 8 * 1024 * 1024;

/**
 * Final guard on every tools/call result: one whose JSON is over
 * `max` UTF-8 bytes is replaced by `[bridge.result_too_large]`, so an
 * oversized reply fails one call instead of the client connection.
 */
export function capResultSize(
  result: ToolResult,
  max = MAX_RESULT_BYTES,
): ToolResult {
  const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  if (bytes <= max) return result;
  return errorResult(
    `[bridge.result_too_large] the result is ${bytes} bytes, over the ${max}-byte limit of the stdio transport; narrow the query (limit / filters)`,
  );
}

/** Compact JSON (no indentation) of `data`; strings pass through as-is. */
export function compactText(data: unknown): string {
  return typeof data === "string" ? data : (JSON.stringify(data) ?? "null");
}

/**
 * C4.3 rules 1, 3, 4 and 5 for one reply (the stale-list rule 2 is
 * handled by the caller before rendering).
 */
export function renderEnvelope(env: Envelope, opts: RenderOptions): ToolResult {
  // Rule 1: non-JSON.
  if (!env.isJson) return errorResult(nonJsonErrorText(env.status, env.text));

  // Rule 3: errors, followed by any valid content blocks.
  if (!env.ok) {
    const extra = withNotice(contentOf(env, opts));
    return {
      content: [{ type: "text", text: errorText(env) }, ...extra],
      isError: true,
    };
  }

  // Rule 4: rich content.
  const raw = env.mcp?.content;
  if (raw && raw.length > 0) {
    const v = validateContent(raw, opts);
    if (v.blocks.length === 0) {
      return { content: [droppedNotice(v.dropped)], isError: true };
    }
    return { content: withNotice(v) };
  }

  // Rule 5: compact JSON.
  return textResult(compactText(env.body?.data));
}

/** Appends `suffix` to the first text block of a result. */
export function appendToFirstText(
  result: ToolResult,
  suffix: string,
): ToolResult {
  const [first, ...rest] = result.content;
  if (first && first.type === "text") {
    return {
      ...result,
      content: [{ ...first, text: first.text + suffix }, ...rest],
    };
  }
  return {
    ...result,
    content: [{ type: "text", text: suffix.trim() }, ...result.content],
  };
}

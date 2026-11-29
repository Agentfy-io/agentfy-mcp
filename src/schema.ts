// Tool schema plumbing (spec C2, C3, §F "tools/list").
//
//   stripVendorKeys()        removes every `x-agentfy-*` key, recursively
//   extractLocalFileSpecs()  reads and validates `x-agentfy-local-file`
//   deriveAnnotations()      safety/scope → MCP annotations (legacy wire)
//   passesFilters()          --include/--exclude tags/tools, --read-only
//
// Everything here is generic: no tool names, only the protocol keys.

import { isPlainObject } from "./utils/json.js";
import type { ToolFilters } from "./config.js";

export const VENDOR_KEY_PREFIX = "x-agentfy-";
export const LOCAL_FILE_KEY = "x-agentfy-local-file";

/** C3.1 `mode:"read"` spec (upload direction). */
export interface LocalFileReadSpec {
  readonly v: 1;
  readonly mode: "read";
  readonly content_arg: string;
  readonly offset_arg: string;
  readonly total_arg: string;
  readonly final_arg: string;
  readonly upload_id_arg: string;
  readonly name_arg: string;
  readonly sha256_arg: string;
  readonly chunk_bytes: number;
  readonly max_bytes: number;
}

/** C3.2 `mode:"write"` spec (download direction). */
export interface LocalFileWriteSpec {
  readonly v: 1;
  readonly mode: "write";
  readonly max_bytes: number;
  readonly offset_arg: string;
}

export interface LocalFileBinding<S> {
  /** Top-level property the bridge fills (never sent to the dashboard). */
  readonly prop: string;
  /** Listed in the schema's `required`. */
  readonly required: boolean;
  readonly spec: S;
}

export interface LocalFileSpecs {
  readonly read?: LocalFileBinding<LocalFileReadSpec>;
  readonly write?: LocalFileBinding<LocalFileWriteSpec>;
}

export type SpecResult =
  | { readonly ok: true; readonly specs: LocalFileSpecs }
  | { readonly ok: false; readonly reason: string };

/** MCP tool annotations (only the keys the MCP schema defines). */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

const ANNOTATION_HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

const READ_SPEC_ARGS = [
  "content_arg",
  "offset_arg",
  "total_arg",
  "final_arg",
  "upload_id_arg",
  "name_arg",
  "sha256_arg",
] as const;

// C3.1 says ^[a-z_]{1,32}$, but its own canonical values (data_b64, sha256)
// contain digits; digits are allowed so the E1 fixture validates.
const ARG_NAME_RE = /^[a-z0-9_]{1,32}$/;
const MAX_SCHEMA_DEPTH = 64;

export class SchemaError extends Error {
  override readonly name = "SchemaError";
}

/**
 * Deep copy of `value` without any object key that starts with
 * `x-agentfy-` (C3: the bridge never shows vendor keys to clients).
 */
export function stripVendorKeys<T>(value: T): T {
  return strip(value, 0) as T;
}

function strip(value: unknown, depth: number): unknown {
  if (depth > MAX_SCHEMA_DEPTH)
    throw new SchemaError("schema nesting is too deep");
  if (Array.isArray(value)) return value.map((v) => strip(v, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith(VENDOR_KEY_PREFIX)) continue;
      out[k] = strip(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** True when any object key anywhere in `value` starts with `x-agentfy-`. */
export function hasVendorKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasVendorKeys);
  if (isPlainObject(value)) {
    return Object.entries(value).some(
      ([k, v]) => k.startsWith(VENDOR_KEY_PREFIX) || hasVendorKeys(v),
    );
  }
  return false;
}

function countLocalFileKeys(value: unknown, depth: number): number {
  if (depth > MAX_SCHEMA_DEPTH) return 0;
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (n, v) => n + countLocalFileKeys(v, depth + 1),
      0,
    );
  }
  if (isPlainObject(value)) {
    let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (k === LOCAL_FILE_KEY) n++;
      n += countLocalFileKeys(v, depth + 1);
    }
    return n;
  }
  return 0;
}

/**
 * MCP requires `inputSchema` to be an object schema whose `properties`
 * values are objects and whose `required` is a string array; anything
 * else would make clients reject the whole tool list.
 */
export function isValidInputSchema(
  schema: unknown,
): schema is Record<string, unknown> {
  if (!isPlainObject(schema) || schema.type !== "object") return false;
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) return false;
    if (!Object.values(schema.properties).every(isPlainObject)) return false;
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return false;
    if (!schema.required.every((r) => typeof r === "string")) return false;
  }
  return true;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

function parseReadSpec(
  raw: Record<string, unknown>,
): LocalFileReadSpec | string {
  for (const key of READ_SPEC_ARGS) {
    const v = raw[key];
    if (typeof v !== "string" || !ARG_NAME_RE.test(v))
      return `${key} is missing or invalid`;
  }
  const chunk = raw.chunk_bytes;
  if (!isSafeInt(chunk) || chunk < 65_536 || chunk > 2_097_152) {
    return "chunk_bytes must be an integer in 65536..2097152";
  }
  const max = raw.max_bytes;
  if (!isSafeInt(max) || max < 1) return "max_bytes must be a positive integer";
  return {
    v: 1,
    mode: "read",
    content_arg: raw.content_arg as string,
    offset_arg: raw.offset_arg as string,
    total_arg: raw.total_arg as string,
    final_arg: raw.final_arg as string,
    upload_id_arg: raw.upload_id_arg as string,
    name_arg: raw.name_arg as string,
    sha256_arg: raw.sha256_arg as string,
    chunk_bytes: chunk,
    max_bytes: max,
  };
}

function parseWriteSpec(
  raw: Record<string, unknown>,
): LocalFileWriteSpec | string {
  const max = raw.max_bytes;
  if (!isSafeInt(max) || max < 1) return "max_bytes must be a positive integer";
  const offsetArg = raw.offset_arg;
  if (typeof offsetArg !== "string" || !ARG_NAME_RE.test(offsetArg)) {
    return "offset_arg is missing or invalid";
  }
  return { v: 1, mode: "write", max_bytes: max, offset_arg: offsetArg };
}

/**
 * Reads the `x-agentfy-local-file` specs of a tool (C3). The key may
 * appear only on top-level properties, at most once per mode; a spec
 * that is malformed, nested, duplicated or of an unknown version makes
 * the whole tool unusable (the caller drops it and logs a warning).
 */
export function extractLocalFileSpecs(
  inputSchema: Record<string, unknown>,
): SpecResult {
  const total = countLocalFileKeys(inputSchema, 0);
  if (total === 0) return { ok: true, specs: {} };

  const properties = isPlainObject(inputSchema.properties)
    ? inputSchema.properties
    : {};
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required
    : [];
  let read: LocalFileBinding<LocalFileReadSpec> | undefined;
  let write: LocalFileBinding<LocalFileWriteSpec> | undefined;
  let topLevel = 0;

  for (const [prop, def] of Object.entries(properties)) {
    if (!isPlainObject(def) || !(LOCAL_FILE_KEY in def)) continue;
    topLevel++;
    const raw = def[LOCAL_FILE_KEY];
    if (!isPlainObject(raw))
      return { ok: false, reason: `${prop}: spec is not an object` };
    if (raw.v !== 1)
      return { ok: false, reason: `${prop}: unsupported spec version` };
    const isRequired = required.includes(prop);
    if (raw.mode === "read") {
      if (read) return { ok: false, reason: "more than one read property" };
      const spec = parseReadSpec(raw);
      if (typeof spec === "string")
        return { ok: false, reason: `${prop}: ${spec}` };
      read = { prop, required: isRequired, spec };
    } else if (raw.mode === "write") {
      if (write) return { ok: false, reason: "more than one write property" };
      const spec = parseWriteSpec(raw);
      if (typeof spec === "string")
        return { ok: false, reason: `${prop}: ${spec}` };
      write = { prop, required: isRequired, spec };
    } else {
      return { ok: false, reason: `${prop}: unsupported mode` };
    }
  }

  if (topLevel !== total) {
    return {
      ok: false,
      reason: "local-file spec outside a top-level property",
    };
  }
  return {
    ok: true,
    specs: { ...(read ? { read } : {}), ...(write ? { write } : {}) },
  };
}

/** snake_case → Title Case, e.g. `tool_a` → `Tool A` (C2 title fallback). */
export function titleFromName(name: string): string {
  return name
    .split(/[_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * C2 table, used for legacy dashboards (and v2 entries without
 * annotations): `read` / `input` / `destructive` → hints;
 * `openWorldHint = scope === "device"`. An unknown safety class sets
 * no read/destructive hints, so MCP's conservative defaults apply.
 */
export function deriveAnnotations(
  safety: unknown,
  scope: unknown,
  title: string,
): ToolAnnotations {
  const a: ToolAnnotations = { title };
  if (safety === "read") {
    a.readOnlyHint = true;
    a.destructiveHint = false;
    a.idempotentHint = true;
  } else if (safety === "input") {
    a.readOnlyHint = false;
    a.destructiveHint = false;
    a.idempotentHint = false;
  } else if (safety === "destructive") {
    a.readOnlyHint = false;
    a.destructiveHint = true;
    a.idempotentHint = false;
  }
  a.openWorldHint = scope === "device";
  return a;
}

/** Keeps only the MCP annotation keys with the right types. */
export function sanitizeAnnotations(
  raw: Record<string, unknown>,
  title: string,
): ToolAnnotations {
  const a: ToolAnnotations = {
    title:
      typeof raw.title === "string" && raw.title.length > 0 ? raw.title : title,
  };
  for (const key of ANNOTATION_HINTS) {
    const v = raw[key];
    if (typeof v === "boolean") a[key] = v;
  }
  return a;
}

/**
 * Generic tool-count management (§F). Excludes always win; when any
 * include filter is given a tool must match `--include-tools` or
 * `--include-tags` (union); `--read-only` keeps only
 * `annotations.readOnlyHint === true`.
 */
export function passesFilters(
  tool: { name: string; tags: readonly string[]; annotations: ToolAnnotations },
  f: ToolFilters,
): boolean {
  if (f.excludeTools.includes(tool.name)) return false;
  if (tool.tags.some((t) => f.excludeTags.includes(t))) return false;
  if (f.readOnly && tool.annotations.readOnlyHint !== true) return false;
  const hasInclude = f.includeTags.length > 0 || f.includeTools.length > 0;
  if (!hasInclude) return true;
  return (
    f.includeTools.includes(tool.name) ||
    tool.tags.some((t) => f.includeTags.includes(t))
  );
}

export const NO_FILTERS: ToolFilters = Object.freeze({
  includeTags: [],
  excludeTags: [],
  includeTools: [],
  excludeTools: [],
  readOnly: false,
});

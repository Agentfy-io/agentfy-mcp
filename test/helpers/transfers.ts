// Dashboard-side halves of the C3 transfer protocol for bridge tests:
// an upload sink (C3.1 / E5 replies, resumable staging) and a download
// source (C3.2 / E6 blobs). Tool names stay synthetic (ADR 23).

import { createHash } from "node:crypto";
import fs from "node:fs";
import type { MockReply, RecordedRequest } from "./mock-dashboard.js";

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** The `args` object of an invoke request body. */
export function argsOf(req: RecordedRequest): Record<string, unknown> {
  const body = JSON.parse(req.body) as { args?: Record<string, unknown> };
  return body.args ?? {};
}

function ok(data: unknown, content: unknown[], next: unknown): MockReply {
  return {
    json: {
      success: true,
      data,
      mcp: { v: 1, content, blob: null, next },
    },
  };
}

/** Staging dashboard for `mode:"read"` tools (spec E.2/E.3 semantics). */
export class UploadSink {
  /** upload_id → bytes staged so far. */
  readonly staged = new Map<string, Buffer>();
  /** Args of every invoke, in order. */
  readonly calls: Record<string, unknown>[] = [];
  /** Completed uploads (path → bytes). */
  readonly completed = new Map<string, Buffer>();
  /** Optional per-call override (return a reply to short-circuit). */
  tamper?: (
    args: Record<string, unknown>,
    index: number,
  ) => MockReply | undefined;

  readonly handler = (req: RecordedRequest): MockReply => {
    const a = argsOf(req);
    this.calls.push(a);
    const t = this.tamper?.(a, this.calls.length - 1);
    if (t) return t;

    const id = String(a.upload_id);
    const offset = Number(a.offset);
    const total = Number(a.total_bytes);
    const data = Buffer.from(String(a.data_b64), "base64");
    const have = this.staged.get(id) ?? Buffer.alloc(0);
    if (offset !== have.length) {
      // files.offset_mismatch → resume at the staged offset (E.2).
      return ok(
        { received: have.length, total_bytes: total },
        [
          {
            type: "text",
            text: `uploaded ${have.length}/${total} bytes`,
          },
        ],
        { local_offset: have.length },
      );
    }
    const now = Buffer.concat([have, data]);
    this.staged.set(id, now);
    if (a.final !== true) {
      return ok(
        { received: now.length, total_bytes: total },
        [{ type: "text", text: `uploaded ${now.length}/${total} bytes` }],
        { local_offset: now.length },
      );
    }
    this.staged.delete(id);
    if (now.length !== total || sha256(now) !== a.sha256) {
      return {
        status: 422,
        json: {
          success: false,
          error_code: "files.sha256_mismatch",
          message: "sha256 mismatch",
        },
      };
    }
    const path = String(a.source_name);
    this.completed.set(path, now);
    return ok(
      {
        path,
        absolute_path: `/var/mobile/Documents/Agentfy/uploads/${path}`,
        bytes: total,
        sha256: a.sha256,
      },
      [
        {
          type: "text",
          text: `Uploaded ${path} (${total} bytes) to sandbox path \`${path}\`.`,
        },
      ],
      null,
    );
  };
}

/** A device file served in blobs (`mode:"write"` tools, E6 shape). */
export class DownloadSource {
  readonly calls: Record<string, unknown>[] = [];
  /** Optional per-call override of the reply (or of the blob fields). */
  tamper?: (
    args: Record<string, unknown>,
    index: number,
  ) => MockReply | undefined;
  blobPatch?: (blob: Record<string, unknown>, index: number) => void;
  /** Extra text blocks on the final reply. */
  finalContent: unknown[] = [];

  constructor(
    public file: Buffer,
    public chunk = 65536,
    public fileName = "f.bin",
    public mimeType = "application/octet-stream",
  ) {}

  readonly handler = (req: RecordedRequest): MockReply => {
    const a = argsOf(req);
    this.calls.push(a);
    const index = this.calls.length - 1;
    const t = this.tamper?.(a, index);
    if (t) return t;
    const offset = typeof a.offset === "number" ? a.offset : 0;
    const size = this.file.length;
    const len = Math.max(0, Math.min(this.chunk, size - offset));
    const eof = offset + len >= size;
    const blob: Record<string, unknown> = {
      data_b64: this.file.subarray(offset, offset + len).toString("base64"),
      offset,
      length: len,
      total_bytes: size,
      eof,
      file_name: this.fileName,
      mime_type: this.mimeType,
      ...(eof ? { sha256: sha256(this.file) } : {}),
    };
    this.blobPatch?.(blob, index);
    return {
      json: {
        success: true,
        data: { path: a.path, offset, length: len, size },
        mcp: {
          v: 1,
          content: eof ? this.finalContent : [],
          blob,
          next: eof
            ? null
            : { args: { offset: offset + len, expect_size: size } },
        },
      },
    };
  };
}

/** Names in `dir` (sorted), or [] when it does not exist. */
export function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

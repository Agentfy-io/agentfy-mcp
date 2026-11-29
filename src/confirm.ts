// Upload confirmation through MCP elicitation (spec §F, D35).
//
// --confirm-uploads (env AGENTFY_CONFIRM_UPLOADS):
//   auto    ask when the client advertised form elicitation, else proceed
//   always  ask; refuse when the client cannot ask
//   never   never ask
// The prompt runs after the local confinement checks and before any byte
// of the file is read or sent. A paused transfer's continuation call asks
// again (every tools/call is confirmed on its own).

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ConfirmUploads } from "./config.js";
import { isPlainObject } from "./utils/json.js";
import { logger } from "./utils/logger.js";

/** The part of the SDK Server used here (injectable for tests). */
export type ElicitationHost = Pick<
  Server,
  "getClientCapabilities" | "elicitInput"
>;

export const UPLOAD_DECLINED_TEXT =
  "[bridge.upload_declined] the user declined the upload";
export const UPLOAD_CANNOT_ASK_TEXT =
  "[bridge.upload_declined] this bridge requires confirmation but the client cannot ask";

/** How long the bridge waits for the user to answer the prompt. */
export const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

export type ConfirmOutcome =
  | { readonly ok: true; readonly prompted: boolean }
  | { readonly ok: false; readonly cancelled: boolean; readonly text: string };

/** True when the client advertised form-mode elicitation. */
export function clientCanElicit(host: ElicitationHost | undefined): boolean {
  const caps = host?.getClientCapabilities();
  const e: unknown = caps?.elicitation;
  return isPlainObject(e) && isPlainObject(e.form);
}

/** Human-readable size for the prompt, e.g. `512 bytes`, `2.4 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function uploadPromptMessage(basename: string, size: number): string {
  return `Upload ${basename} (${formatSize(size)}) from this computer to an Agentfy device?`;
}

export interface ConfirmRequest {
  readonly mode: ConfirmUploads;
  readonly host?: ElicitationHost;
  /** Sanitized basename (never the full path). */
  readonly basename: string;
  readonly size: number;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Asks the user (when the mode and the client allow it). Anything but
 * `action: "accept"` with `confirm: true` declines; a cancelled tools/call
 * reports `cancelled`.
 */
export async function confirmUpload(
  r: ConfirmRequest,
): Promise<ConfirmOutcome> {
  if (r.mode === "never") return { ok: true, prompted: false };
  if (!r.host || !clientCanElicit(r.host)) {
    return r.mode === "always"
      ? { ok: false, cancelled: false, text: UPLOAD_CANNOT_ASK_TEXT }
      : { ok: true, prompted: false };
  }
  try {
    const answer = await r.host.elicitInput(
      {
        message: uploadPromptMessage(r.basename, r.size),
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Upload" } },
          required: ["confirm"],
        },
      },
      { signal: r.signal, timeout: r.timeoutMs ?? CONFIRM_TIMEOUT_MS },
    );
    if (answer.action === "accept" && answer.content?.confirm === true) {
      return { ok: true, prompted: true };
    }
    return { ok: false, cancelled: false, text: UPLOAD_DECLINED_TEXT };
  } catch (err) {
    if (r.signal.aborted) {
      return {
        ok: false,
        cancelled: true,
        text: "[bridge.cancelled] the call was cancelled",
      };
    }
    logger.warn(
      `Upload confirmation failed (treated as declined): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, cancelled: false, text: UPLOAD_DECLINED_TEXT };
  }
}

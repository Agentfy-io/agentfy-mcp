// Synthetic catalogue bodies (legacy and wire v2) for bridge tests.
// Tool names are synthetic on purpose (ADR 23): tool_a, tool_b,
// demo_upload, demo_download.

import { createHash } from "node:crypto";

export type WireTool = Record<string, unknown> & { name: string };

export function deviceSchema(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "object",
    properties: { device_id: { type: "string", maxLength: 64 }, ...extra },
    required: ["device_id"],
    additionalProperties: false,
  };
}

/** A tool entry as a legacy (5.x-era) dashboard sends it. */
export function legacyTool(
  name: string,
  extra: Partial<WireTool> = {},
): WireTool {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: deviceSchema(),
    scope: "device",
    safety: "input",
    cost_hint: "low",
    ...extra,
  };
}

/** A wire-v2 tool entry. */
export function v2Tool(name: string, extra: Partial<WireTool> = {}): WireTool {
  return {
    ...legacyTool(name),
    title: `${name} title`,
    annotations: {
      title: `${name} title`,
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    timeout_ms: 30000,
    tags: ["input"],
    ...extra,
  };
}

export const READ_SPEC = {
  v: 1,
  mode: "read",
  content_arg: "data_b64",
  offset_arg: "offset",
  total_arg: "total_bytes",
  final_arg: "final",
  upload_id_arg: "upload_id",
  name_arg: "source_name",
  sha256_arg: "sha256",
  chunk_bytes: 65536,
  max_bytes: 209715200,
} as const;

export const WRITE_SPEC = {
  v: 1,
  mode: "write",
  max_bytes: 209715200,
  offset_arg: "offset",
} as const;

export function uploadTool(
  name = "demo_upload",
  spec: unknown = READ_SPEC,
): WireTool {
  return v2Tool(name, {
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string", maxLength: 64 },
        local_path: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          description: "local file",
          "x-agentfy-local-file": spec,
        },
      },
      required: ["device_id", "local_path"],
      additionalProperties: false,
    },
    safety: "destructive",
    tags: ["files"],
  });
}

export function downloadTool(
  name = "demo_download",
  spec: unknown = WRITE_SPEC,
): WireTool {
  return v2Tool(name, {
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string", maxLength: 64 },
        path: { type: "string", minLength: 1, maxLength: 1024 },
        save_as: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "save as",
          "x-agentfy-local-file": spec,
        },
      },
      required: ["device_id", "path"],
      additionalProperties: false,
    },
    safety: "read",
    tags: ["files"],
  });
}

export function legacyBody(tools: WireTool[]): Record<string, unknown> {
  return {
    success: true,
    data: {
      server: { name: "agentfy", version: "0.0.0-test" },
      tenant_id: 1,
      user_id: 2,
      device_allowlist: null,
      tools,
    },
  };
}

export interface V2Options {
  caps?: string[];
  hash?: string;
  invokePath?: string;
  refreshAfterS?: number;
  instructions?: string;
  version?: number;
}

/** C2 formula: first 16 hex of sha256(JSON.stringify({wire_caps, invoke_path, instructions, tools})). */
export function catalogHash(data: {
  wire: { caps: unknown; invoke_path: unknown };
  instructions?: unknown;
  tools: unknown;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        wire_caps: data.wire.caps,
        invoke_path: data.wire.invoke_path,
        instructions: data.instructions,
        tools: data.tools,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

export function v2Body(
  tools: WireTool[],
  o: V2Options = {},
): Record<string, unknown> {
  const wire: {
    caps: unknown;
    invoke_path: unknown;
    catalog_hash: string;
  } & Record<string, unknown> = {
    version: o.version ?? 2,
    caps: o.caps ?? ["wire-v2", "content-v1", "local-write-v1"],
    catalog_hash: "",
    refresh_after_s: o.refreshAfterS ?? 600,
    invoke_path: o.invokePath ?? "/api/mcp/v2/invoke/",
  };
  const data = {
    server: { name: "agentfy", version: "0.0.0-test" },
    wire,
    instructions: o.instructions ?? "test instructions",
    tenant_id: 1,
    user_id: 2,
    device_allowlist: null,
    tools,
  };
  wire.catalog_hash = o.hash ?? catalogHash(data);
  return { success: true, data };
}

// Open-source MCP bridge for the Agentfy cloud platform.
//
// At startup the bridge calls
//   GET /api/mcp/tools
// on the user-supplied dashboard, receives a list of MCP-shaped tool
// definitions (name, description, inputSchema as JSON Schema), and serves
// `tools/list` + `tools/call` directly via the low-level Server API. We
// can't use the high-level McpServer.tool() helper because it only accepts
// Zod schemas — we have raw JSON Schema, so we drop a level and own the
// JSON-RPC handlers ourselves.
//
// All schema and dispatch logic lives server-side. The bridge carries
// only protocol plumbing — adding, removing, or reshaping tools on the
// dashboard does not require a bridge release; the MCP client just needs
// a restart to pick up the new catalogue.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ServerConfig } from "./config.js";
import { logger } from "./utils/logger.js";
import { VERSION } from "./version.js";

interface DashboardToolWire {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  scope?: "device" | "tenant" | "admin";
  safety?: "read" | "input" | "destructive";
  cost_hint?: "low" | "medium" | "high";
}

interface DashboardToolsResponse {
  success: boolean;
  data?: {
    server?: { name?: string; version?: string };
    tenant_id?: number;
    user_id?: number | null;
    device_allowlist?: string[] | null;
    tools?: DashboardToolWire[];
  };
  error?: string;
  error_code?: string;
  message?: string;
}

interface DashboardInvokeResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  error_code?: string;
  message?: string;
}

// Pinned to the SDK's narrower (non-task) CallToolResult shape so the
// setRequestHandler return-type union resolves cleanly. The "task"
// variant is for streaming/async tools we don't use.
type ToolResult = Extract<CallToolResult, { content: unknown[] }>;

/**
 * Fetch the live tool list from the dashboard, then build + return a
 * fully-configured Server. Callers attach a transport (stdio or SSE)
 * and call server.connect(transport).
 */
export async function createServer(config: ServerConfig): Promise<Server> {
  const tools = await fetchToolsFromDashboard(config);

  const server = new Server(
    { name: "agentfy", version: VERSION },
    { capabilities: { tools: {} } },
  );

  const abortCtl = new AbortController();
  process.on("SIGINT", () => abortCtl.abort());
  process.on("SIGTERM", () => abortCtl.abort());

  // tools/list — return the dashboard's catalogue verbatim. The SDK
  // forwards inputSchema to the MCP client as JSON Schema, which is
  // already the wire format the dashboard sends us.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  // tools/call — generic dispatcher. The dashboard re-validates args
  // against the canonical zod schema before executing, so we don't
  // need to validate on this side.
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    return invokeTool(name, args, config, abortCtl.signal);
  });

  logger.info(
    `MCP server ready: ${tools.length} tools registered ` +
      `(tenant ${config.tenantId}` +
      (config.deviceAllowlist
        ? `, ${config.deviceAllowlist.length}-device allowlist`
        : ", full tenant scope") +
      ").",
  );
  return server;
}

async function fetchToolsFromDashboard(
  config: ServerConfig,
): Promise<DashboardToolWire[]> {
  const url = `${config.dashboardUrl}/api/mcp/tools`;
  logger.info(`Fetching tool catalogue from ${url} …`);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        "X-API-Key": config.dashboardApiKey,
        Accept: "application/json",
      },
    });
  } catch (err) {
    throw new Error(
      `Failed to reach dashboard at ${config.dashboardUrl}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  if (!res.ok) {
    let body = "";
    try {
      body = await res.text();
    } catch {
      /* ignore */
    }
    throw new Error(`${url} responded ${res.status}: ${body.slice(0, 300)}`);
  }

  const parsed = (await res.json()) as DashboardToolsResponse;
  if (!parsed.success || !parsed.data?.tools) {
    throw new Error(
      `Unexpected ${url} body — expected { success: true, data: { tools: [...] } }, got ` +
        JSON.stringify(parsed).slice(0, 300),
    );
  }
  return parsed.data.tools;
}

async function invokeTool(
  name: string,
  args: unknown,
  config: ServerConfig,
  abortSignal: AbortSignal,
): Promise<ToolResult> {
  const url = `${config.dashboardUrl}/api/mcp/invoke/${encodeURIComponent(name)}`;
  const timeoutCtl = new AbortController();
  const handle = setTimeout(() => timeoutCtl.abort(), config.timeoutMs);
  const composedAbort = (
    AbortSignal as unknown as { any: (s: AbortSignal[]) => AbortSignal }
  ).any([abortSignal, timeoutCtl.signal]);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "X-API-Key": config.dashboardApiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ args: args ?? {} }),
      signal: composedAbort,
    });

    let parsed: DashboardInvokeResponse;
    try {
      parsed = (await res.json()) as DashboardInvokeResponse;
    } catch {
      const text = await res.text().catch(() => "");
      return errorResult(`HTTP ${res.status}: ${text.slice(0, 500)}`);
    }

    if (!res.ok || !parsed.success) {
      const msg = parsed.message ?? parsed.error ?? `HTTP ${res.status}`;
      return errorResult(`[${parsed.error_code ?? "tool_error"}] ${msg}`);
    }
    return {
      content: [
        {
          type: "text",
          text:
            typeof parsed.data === "string"
              ? parsed.data
              : JSON.stringify(parsed.data, null, 2),
        },
      ],
    };
  } catch (err) {
    if ((err as { name?: string })?.name === "AbortError") {
      return errorResult(
        `Tool "${name}" timed out after ${config.timeoutMs}ms or was aborted.`,
      );
    }
    return errorResult(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(handle);
  }
}

function errorResult(message: string): ToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

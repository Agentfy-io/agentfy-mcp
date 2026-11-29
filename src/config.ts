// Tenant-scope bootstrap.
//
// The server reads exactly one credential — a dashboard API key — and
// resolves the tenant + device allowlist via /api/auth/mcp-me. Tool
// schemas are *not* loaded here; createServer() in server.ts hits
// /api/mcp/tools at startup once the config is known to be valid.

import { logger } from "./utils/logger.js";

const ME_PATH = "/api/auth/mcp-me";

export interface ServerConfig {
  /** Dashboard origin, e.g. https://app.agentfy.io (no trailing /). */
  dashboardUrl: string;
  /** Raw API key secret — passed as X-API-Key. */
  dashboardApiKey: string;
  /** Resolved at boot from /api/auth/mcp-me. */
  tenantId: number;
  /** Resolved at boot — null for service tokens without a user binding. */
  userId: number | null;
  /** Resolved at boot — the device allowlist attached to this API
   *  key when it was minted. null means full-tenant scope. */
  deviceAllowlist: string[] | null;
  /** Per-tool fetch timeout (ms). */
  timeoutMs: number;
}

interface AuthMeResponse {
  success: boolean;
  data?: {
    tenant?: { id: number };
    user?: { id: number } | null;
    source?: string;
    device_allowlist?: string[] | null;
  };
  error?: string;
  error_code?: string;
  message?: string;
}

function bail(reason: string): never {
  logger.error(reason);
  process.exit(1);
}

/**
 * Validate the API key + resolve the tenant / user / device allowlist
 * it grants. Bails the process on any failure so a half-authenticated
 * stdio client doesn't silently drop to an empty tool set.
 */
export async function bootstrapConfig(): Promise<ServerConfig> {
  const dashboardUrl = process.env.DASHBOARD_URL?.replace(/\/+$/, "");
  const dashboardApiKey = process.env.DASHBOARD_API_KEY;
  if (!dashboardUrl) {
    bail("DASHBOARD_URL (or --dashboard-url) must be set.");
  }
  if (!dashboardApiKey) {
    bail(
      "DASHBOARD_API_KEY (or --api-key) must be set. Mint one in the dashboard's " +
        'Settings → API Keys page and toggle "Expose over MCP" before using it here.',
    );
  }

  const timeoutMs = Number.parseInt(
    process.env.AGENTFY_TIMEOUT_MS ?? "30000",
    10,
  );

  const meUrl = `${dashboardUrl}${ME_PATH}`;
  logger.info(`Resolving tenant via ${meUrl} …`);

  let resp: Response;
  try {
    resp = await fetch(meUrl, {
      headers: {
        "X-API-Key": dashboardApiKey,
        Accept: "application/json",
      },
    });
  } catch (err) {
    bail(
      `Failed to reach dashboard at ${dashboardUrl}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  if (!resp.ok) {
    let body = "";
    try {
      body = await resp.text();
    } catch {
      /* ignore */
    }
    if (resp.status === 401) {
      bail(
        `API key rejected by ${meUrl} (401). Check the key is correct and not expired.`,
      );
    }
    if (resp.status === 403) {
      bail(
        `API key rejected by ${meUrl} (403). The token is authentic but lacks ` +
          'the "Expose over MCP" opt-in — toggle it on /tokens in the dashboard SPA.',
      );
    }
    bail(
      `Dashboard responded ${resp.status} from ${ME_PATH}: ${body.slice(0, 300)}`,
    );
  }

  const parsed = (await resp.json()) as AuthMeResponse;
  if (!parsed.success || !parsed.data?.tenant?.id) {
    bail(
      `Unexpected ${ME_PATH} body — expected { success: true, data: { tenant: { id } } }.`,
    );
  }

  const tenantId = parsed.data.tenant.id;
  const userId = parsed.data.user?.id ?? null;
  const deviceAllowlist = parsed.data.device_allowlist ?? null;

  logger.info(
    `Tenant ${tenantId}${userId ? ` (user ${userId})` : " (service token)"} ` +
      `with ${
        deviceAllowlist === null
          ? "full device scope"
          : `${deviceAllowlist.length}-device allowlist`
      }.`,
  );

  return {
    dashboardUrl: dashboardUrl as string,
    dashboardApiKey: dashboardApiKey as string,
    tenantId,
    userId,
    deviceAllowlist,
    timeoutMs,
  };
}

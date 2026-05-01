#!/usr/bin/env node
// Agentfy MCP Server v5 — open-source bridge.
//
// Usage:
//   agentfy-mcp-server --api-key <key> --dashboard-url <origin>
//                      [--transport stdio|sse] [--port 3001]
//                      [--log-level debug|info|warn|error]
//
// Tool list and dispatch logic come from the dashboard at runtime
// (see src/server.ts). This binary is a protocol bridge — it does not
// bundle any tool schemas itself. See README.md for the architecture.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createServer as createHttpServer } from "http";
import { bootstrapConfig, type ServerConfig } from "./config.js";
import { createServer } from "./server.js";
import { logger } from "./utils/logger.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let transport: "stdio" | "sse" = "stdio";
  let ssePort = 3001;
  let i = 0;

  while (i < args.length) {
    switch (args[i]) {
      case "--dashboard-url":
        process.env.DASHBOARD_URL = args[++i];
        break;
      case "--api-key":
      case "--dashboard-api-key":
        process.env.DASHBOARD_API_KEY = args[++i];
        break;
      case "--transport":
        transport = args[++i] as "stdio" | "sse";
        break;
      case "--port":
        ssePort = Number.parseInt(args[++i], 10);
        break;
      case "--log-level":
        process.env.MCP_LOG_LEVEL = args[++i];
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      case "--version":
      case "-v":
        // Read directly from package.json so we don't drift on bumps.
        // dist/ ships next to package.json so a relative read is safe.
        process.stdout.write(getPackageVersion() + "\n");
        process.exit(0);
        break;
      default:
        logger.error(`Unknown argument: ${args[i]}`);
        printHelp();
        process.exit(1);
    }
    i++;
  }

  const config = await bootstrapConfig();
  const mcpServer = await createServer(config);

  if (transport === "sse") {
    await startSSE(mcpServer, ssePort, config);
  } else {
    await startStdio(mcpServer);
  }
}

async function startStdio(
  mcpServer: Awaited<ReturnType<typeof createServer>>,
): Promise<void> {
  const t = new StdioServerTransport();
  logger.info("Starting Agentfy MCP Server (stdio transport)…");
  await mcpServer.connect(t);

  const shutdown = async (): Promise<void> => {
    logger.info("Shutting down…");
    await mcpServer.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function startSSE(
  mcpServer: Awaited<ReturnType<typeof createServer>>,
  port: number,
  _config: ServerConfig,
): Promise<void> {
  let currentTransport: SSEServerTransport | null = null;

  const httpServer = createHttpServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ status: "ok", transport: "sse", version: "5.0.0" }),
      );
      return;
    }

    if (req.url === "/sse" && req.method === "GET") {
      logger.info("SSE client connected");
      const sseTransport = new SSEServerTransport("/messages", res);
      currentTransport = sseTransport;
      await mcpServer.connect(sseTransport);
      return;
    }

    if (
      req.method === "POST" &&
      (req.url === "/messages" || req.url?.startsWith("/messages?"))
    ) {
      if (!currentTransport) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No SSE connection active" }));
        return;
      }
      await currentTransport.handlePostMessage(req, res);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  httpServer.listen(port, () => {
    logger.info(`Agentfy MCP Server (SSE) listening on port ${port}`);
  });

  const shutdown = (): void => {
    logger.info("Shutting down SSE server…");
    httpServer.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Bumped manually alongside package.json. We avoid a runtime read on
// package.json to keep the bundle dependency-free; npm publish is the
// canonical truth and CI checks that this string matches.
const VERSION = "5.0.0";

function getPackageVersion(): string {
  return process.env.npm_package_version ?? VERSION;
}

function printHelp(): void {
  console.error(`
Agentfy MCP Server — open-source MCP bridge for the Agentfy cloud
platform. The bridge fetches its tool catalogue from the dashboard at
startup; it does not bundle any tool schemas itself.

Usage: agentfy-mcp-server --api-key <key> --dashboard-url <origin> [options]

Required:
  --api-key <key>            Dashboard API key. Mint one from the
                             Settings → API Keys page and toggle
                             "Expose over MCP" before using it here.
                             (Env: DASHBOARD_API_KEY)
  --dashboard-url <url>      Dashboard origin (no trailing slash).
                             (Env: DASHBOARD_URL)

Options:
  --transport <mode>         stdio (default) | sse
  --port <n>                 SSE port (default: 3001)
  --log-level <level>        debug|info|warn|error
  --version, -v              Print version and exit
  --help, -h                 Print this help

Transport:
  stdio    For Claude Desktop / Claude Code / Cursor / Cline /
           any process-oriented MCP client. This is the recommended
           transport.
  sse      HTTP + Server-Sent Events. Useful for web clients and
           remote-access scenarios.

Device scope:
  Tool calls take a 'device_id' parameter. If the API key has a
  device_allowlist set on the dashboard, the tool catalogue narrows
  the device_id JSON Schema to that exact set, so an MCP client
  literally cannot ask for a device it isn't allowed to touch.
  To constrain a key to a single device, list exactly one device
  in its allowlist when minting.

Claude Desktop config:
  {
    "mcpServers": {
      "agentfy": {
        "command": "npx",
        "args": ["-y", "agentfy-mcp-server",
                 "--api-key", "\${DASHBOARD_API_KEY}",
                 "--dashboard-url", "https://app.agentfy.io"]
      }
    }
  }
`);
}

main().catch((err) => {
  logger.error("Fatal error:", err);
  process.exit(1);
});

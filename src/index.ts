#!/usr/bin/env node
// Agentfy MCP Server — open-source bridge (stdio only).
//
// Usage: agentfy-mcp-server [options]   (see --help; every option that
// matters in an MCP client config also has an env form)
//
// Tool list and dispatch logic come from the dashboard at runtime (see
// src/catalogue.ts and src/server.ts). This binary is a protocol bridge;
// it does not bundle any tool schemas itself. See README.md.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Catalogue, CatalogueError } from "./catalogue.js";
import {
  checkNodeVersion,
  ConfigError,
  helpText,
  parseArgs,
  resolveIdentity,
  resolveLocalFiles,
} from "./config.js";
import { computeBridgeCaps, DashboardClient } from "./http.js";
import { createServer } from "./server.js";
import { logger, setLogLevel } from "./utils/logger.js";
import { VERSION } from "./version.js";

async function main(): Promise<void> {
  const nodeProblem = checkNodeVersion();
  if (nodeProblem) {
    process.stderr.write(nodeProblem + "\n");
    process.exit(1);
  }

  const parsed = parseArgs(process.argv.slice(2), process.env);
  if (parsed.kind === "help") {
    process.stdout.write(helpText());
    process.exit(0);
  }
  if (parsed.kind === "version") {
    process.stdout.write(VERSION + "\n");
    process.exit(0);
  }

  const { options } = parsed;
  setLogLevel(options.logLevel);
  for (const w of parsed.warnings) logger.warn(w);

  const localFiles = resolveLocalFiles(options);
  const caps = computeBridgeCaps({
    noImages: options.noImages,
    localRead: localFiles.allowRoots.length > 0,
    localWrite: localFiles.downloadDir !== null,
  });

  const shutdownCtl = new AbortController();
  const client = new DashboardClient({
    baseUrl: options.dashboardUrl,
    apiKey: options.apiKey,
    caps,
    allowInsecureHttp: options.allowInsecureHttp,
    shutdownSignal: shutdownCtl.signal,
  });

  logger.info(`Connecting to ${client.baseUrl} …`);
  const identity = await resolveIdentity(client);
  logger.info(
    `Tenant ${identity.tenantId}${identity.userId !== null ? ` (user ${identity.userId})` : " (service token)"} ` +
      `with ${
        identity.deviceAllowlist === null
          ? "full device scope"
          : `${identity.deviceAllowlist.length}-device allowlist`
      }.`,
  );

  const catalogue = new Catalogue({
    client,
    bridgeCaps: caps,
    filters: options.filters,
    refreshS: options.catalogRefreshS,
  });
  await catalogue.load();

  const server = createServer({
    catalogue,
    client,
    timeoutFloorMs: options.timeoutMs,
    maxCallS: options.maxCallS,
    localFiles,
    confirmUploads: options.confirmUploads,
  });
  await server.connect(new StdioServerTransport());
  catalogue.start();
  logger.info("Agentfy MCP Server ready (stdio).");

  const shutdown = async (): Promise<void> => {
    logger.info("Shutting down…");
    catalogue.stop();
    shutdownCtl.abort();
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    logger.error(err.message);
    if (err.showHelp) process.stderr.write(helpText());
    process.exit(err.exitCode);
  }
  if (err instanceof CatalogueError) {
    logger.error(err.message);
    process.exit(1);
  }
  logger.error("Fatal error:", err);
  process.exit(1);
});

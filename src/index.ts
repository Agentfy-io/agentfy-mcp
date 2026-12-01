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

/** Upper bound for flushing stdout/stderr before exiting. */
const FLUSH_TIMEOUT_MS = 2000;

/**
 * Exits once stdout and stderr are flushed: writes to a pipe can be
 * asynchronous (they are on macOS), and `process.exit()` right after a
 * write can cut the message (e.g. the SSE removal notice) short.
 */
async function exitAfterFlush(code: number): Promise<never> {
  const flush = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => {
      if (stream.destroyed || !stream.writable) return resolve();
      // A closed pipe (EPIPE) or a reader that stopped reading must not
      // keep the process alive.
      stream.once("error", () => resolve());
      setTimeout(resolve, FLUSH_TIMEOUT_MS).unref();
      stream.write("", () => resolve());
    });
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(code);
}

async function main(): Promise<void> {
  const nodeProblem = checkNodeVersion();
  if (nodeProblem) {
    process.stderr.write(nodeProblem + "\n");
    return exitAfterFlush(1);
  }

  const parsed = parseArgs(process.argv.slice(2), process.env);
  if (parsed.kind === "help") {
    process.stdout.write(helpText());
    return exitAfterFlush(0);
  }
  if (parsed.kind === "version") {
    process.stdout.write(VERSION + "\n");
    return exitAfterFlush(0);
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

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down…");
    catalogue.stop();
    shutdownCtl.abort();
    await server.close().catch(() => undefined);
    await exitAfterFlush(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // MCP stdio: the client ends the session by closing our stdin.
  process.stdin.once("end", () => void shutdown());
}

main().catch(async (err: unknown) => {
  if (err instanceof ConfigError) {
    logger.error(err.message);
    if (err.showHelp) process.stderr.write(helpText());
    return exitAfterFlush(err.exitCode);
  }
  if (err instanceof CatalogueError) {
    logger.error(err.message);
    return exitAfterFlush(1);
  }
  logger.error("Fatal error:", err);
  return exitAfterFlush(1);
});

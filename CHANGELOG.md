# Changelog

All notable changes to `agentfy-mcp-server`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## 6.0.0 — unreleased

The bridge learns to show device screens, transfer files and keep its tool list current, and drops the network transport.

### Breaking

- **SSE transport removed.** It relayed your API key to anyone who could reach its port. `--transport sse` and `--port` now exit with code 2 and an explanation; `--transport stdio` is accepted and does nothing. Docker users run the image with `docker run -i` (the image no longer exposes a port).
- **Node.js 20.3 or newer** is required (checked at startup); Node 22 is recommended.
- **HTTPS required** for non-loopback dashboards unless `--allow-insecure-http` is passed.
- **Redirects are refused** so the API key never follows one; use the dashboard's final URL.
- **Compact JSON** text results (no indentation).
- `--help` prints to stdout.

### Added

- Capability negotiation with the dashboard (`X-Agentfy-Bridge`, `X-Agentfy-Bridge-Caps`). Against a current dashboard the bridge uses its versioned catalogue (wire v2): tool titles, annotations, per-tool timeouts, tags, `_meta`, server instructions, and rich results (images, resource links) with validation. Older dashboards get exactly the 5.x behaviour.
- Tool list refresh: a timer (with `ETag` / `304`), refresh when the dashboard reports a changed list, `notifications/tools/list_changed`, and a safe retry-once (or `[bridge.catalog_changed]`) when the list changed under a call; after a background update the first call of each changed tool is answered with `[bridge.catalog_changed]` without being run.
- Local files: uploads from folders allowed with `--allow-dir` / `AGENTFY_ALLOW_DIRS` (off by default, confined, confirmed through the client with `--confirm-uploads`), downloads into `~/Downloads/agentfy-mcp` (`--download-dir`, `--no-download`), chunked and resumable, up to 200 MB per file (`--max-file-mb`).
- `--max-call-s` time budget per tool call: long transfers pause before typical client timeouts and resume on the next identical call.
- Cancellation from the client reaches the dashboard request; progress notifications when the client asks for them; `[bridge.timeout]` / `[bridge.cancelled]` messages.
- Tool filters: `--include-tags`, `--exclude-tags`, `--include-tools`, `--exclude-tools`, `--read-only`; `--no-images` for text-only models; `--catalog-refresh-s`; `--timeout-ms` / `AGENTFY_TIMEOUT_MS`.
- Environment forms for the options that belong in client configs (`AGENTFY_ALLOW_DIRS`, `AGENTFY_DOWNLOAD_DIR`, `AGENTFY_NO_DOWNLOAD`, `AGENTFY_MAX_CALL_S`, `AGENTFY_CONFIRM_UPLOADS`, `AGENTFY_NO_IMAGES`, `AGENTFY_TIMEOUT_MS`).
- The bridge exits when the client closes its stdin.
- `CONTRIBUTING.md`, a generic-source check (`scripts/check-generic.mjs`) run by `npm test`, and a protocol test suite against a mock dashboard.

### Changed

- `@modelcontextprotocol/sdk` ^1.32.2 (still the only runtime dependency).
- Error results read `[code] message`, plus `Hint: …` and `(retryable)` when the dashboard sends them; bridge-side errors use `bridge.*` codes.
- Docker image: `node:22-alpine`, runs as the `node` user, `CMD ["node", "dist/index.js"]`; downloads are off unless you mount a folder and pass `-e AGENTFY_NO_DOWNLOAD=0` (files saved inside the container would be lost when it exits).
- Example configs use environment variables instead of command-line flags.

## 5.0.0

- Runtime tool discovery: the bridge fetches the tool list from the dashboard (`GET /api/mcp/tools`) and forwards calls (`POST /api/mcp/invoke/<name>`); it no longer bundles tool schemas. Requires a dashboard that ships both endpoints.

Earlier versions: see the git history.

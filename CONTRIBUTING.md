# Contributing to agentfy-mcp-server

Thanks for helping. This package is a small binary that runs on users' machines with their API key and, when they allow it, access to local folders. Changes are judged first on safety and on keeping the bridge generic.

## Development

```bash
npm install
npm run build       # regenerates src/version.ts from package.json, then tsc
npm test            # node:test suites + scripts/check-generic.mjs
npm run typecheck   # type-checks src/ and test/
npm run dev         # tsx watch src/index.ts (needs DASHBOARD_URL / DASHBOARD_API_KEY)
```

Node 22 is recommended; the bridge supports Node 20.3 and newer. Tests need no network and no dashboard: they run the real server against a mock dashboard on `127.0.0.1` and an SDK client over an in-memory transport (`test/helpers/`).

## Layout

| File                | Role                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `src/index.ts`      | CLI entry: flags, startup checks, stdio transport, shutdown.                                    |
| `src/config.ts`     | Flags and environment forms, allowed-folder startup checks, identity check.                     |
| `src/http.ts`       | Dashboard client: headers per mode, HTTPS rule, redirect refusal, timeouts, bounded body reads. |
| `src/catalogue.ts`  | Tool list: mode selection, refresh (timer, `ETag`, change signals), `tools/list_changed`.       |
| `src/schema.ts`     | Vendor-key stripping, local-file specs, annotations, filters.                                   |
| `src/invoke.ts`     | `tools/call`: stale-list retry, timeouts, cancellation, progress, transfer loops.               |
| `src/content.ts`    | Result rendering and validation of rich content.                                                |
| `src/localfiles.ts` | Local file confinement, download folder, part files.                                            |
| `src/confirm.ts`    | Upload confirmation through MCP elicitation.                                                    |
| `src/server.ts`     | MCP server wiring and server instructions.                                                      |

## Rules

### The bridge stays generic

The bridge is protocol plumbing between MCP clients and the Agentfy dashboard. Tools are defined, validated and executed by the dashboard, so new tools never need a bridge release.

- **No tool names.** Never special-case, list or mention a dashboard tool by name in code, comments, tests, docs or examples. Describe behaviour generically ("view the screen", "upload a file"). If a change needs to know which tool is being called, it belongs on the dashboard side, usually as a field in the catalogue.
- **Tests use synthetic names** only: `tool_a`, `tool_b`, `demo_upload`, `demo_download`.
- **Endpoint literals are fixed.** `src/` may spell out only `/api/auth/mcp-me`, `/api/mcp/tools`, `/api/mcp/invoke/` and the `/api/mcp/` prefix that a catalogue-supplied invoke path must start with.
- `scripts/check-generic.mjs` (part of `npm test`) enforces the endpoint rule and rejects snake_case string literals in `src/` unless they are wire-contract field names on its allowlist. Add a key to that allowlist only when it is part of the wire contract, never a tool or argument name.
- Maintainers run an additional check against the dashboard's tool registry before every release. No list of dashboard tool names is committed to this repository.

### Dependencies

`@modelcontextprotocol/sdk` is the only runtime dependency, and it should stay that way. Use Node built-ins; a new runtime dependency needs a strong justification in the pull request.

### Security

- Never log tool arguments, payloads, file contents or the API key. Full local paths are logged only at `debug`.
- Changes to local file handling (`src/localfiles.ts`, `src/confirm.ts`) need tests for the refusal they add or change. Lexical checks stay before the first filesystem call (there are tests that count filesystem calls), and every byte of an upload is read from the one descriptor opened after the checks.
- Do not add network listeners, new transports that accept connections, or anything that follows redirects with the API key.
- Report vulnerabilities privately to the maintainers instead of opening a public issue.

### Wire fixtures

`test/fixtures/wire-v2/` holds this repository's copies of the dashboard ↔ bridge contract fixtures; the dashboard runs the same scenarios on its side. Do not edit them to make a test pass. If one looks wrong, say so in the pull request (see `test/fixtures/wire-v2/README.md`).

## Pull requests

- One topic per pull request, with tests. Run `npm test` and `npm run typecheck` before pushing, and `prettier --write` on changed files.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat: …`, `fix: …`, `docs: …`).
- User-visible changes get a line in `CHANGELOG.md`.
- Releases are made by the maintainers (`npm publish` runs `prepublishOnly`: clean, build, test).

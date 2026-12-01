# agentfy-mcp-server

Open-source [Model Context Protocol](https://modelcontextprotocol.io/) bridge for the [Agentfy](https://agentfy.io) cloud platform. It lets Claude Desktop, Claude Code, Cursor, Cline and any other MCP client control remote iOS devices through your Agentfy dashboard: look at device screens, tap, swipe and type, and move files between this computer and a device.

```
┌──────────────────────┐   stdio MCP   ┌──────────────────────┐   HTTPS (X-API-Key)   ┌──────────────────────┐
│ Claude Desktop /     │ ◀───────────▶ │ agentfy-mcp-server   │ ────────────────────▶ │ Agentfy dashboard    │
│ Claude Code / Cursor │               │ (this package)       │                       │ (app.agentfy.io or   │
│ / Cline / ...        │               │                      │                       │  your own instance)  │
└──────────────────────┘               └──────────┬───────────┘                       └──────────┬───────────┘
                                                  │ only folders you allow                       │ device tunnel
                                                  ▼                                              ▼
                                       ┌──────────────────────┐                       ┌──────────────────────┐
                                       │ files on this        │                       │ iOS device(s)        │
                                       │ computer             │                       │                      │
                                       └──────────────────────┘                       └──────────────────────┘
```

The bridge is protocol plumbing only. It fetches the tool list from your dashboard at startup and keeps it up to date; it bundles no tool definitions and contains no tool-specific code. Which tools you see depends on your dashboard version, your API key (role, device allowlist) and the Agentfy app version on each device.

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Client setup](#client-setup)
- [Local files](#local-files)
- [Options](#options)
- [Security model](#security-model)
- [What is sent where](#what-is-sent-where)
- [How it works](#how-it-works)
- [Client tips](#client-tips)
- [Docker](#docker)
- [Migrating from 5.x to 6.0](#migrating-from-5x-to-60)
- [Building from source](#building-from-source)
- [Contributing](#contributing)

## Requirements

- Node.js **20.3 or newer** (Node 22 recommended). The bridge refuses to start on older versions.
- An Agentfy dashboard API key with **Expose over MCP** turned on.

## Quick start

1. **Mint an API key** in your dashboard under _Settings → API Keys_ and turn on **Expose over MCP**. Optionally restrict the key to a device allowlist.
2. **Add the bridge to your MCP client.** For Claude Desktop, edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

   ```json
   {
     "mcpServers": {
       "agentfy": {
         "command": "npx",
         "args": ["-y", "agentfy-mcp-server"],
         "env": {
           "DASHBOARD_URL": "https://app.agentfy.io",
           "DASHBOARD_API_KEY": "your-key-from-the-dashboard"
         }
       }
     }
   }
   ```

3. **Restart the client.** The Agentfy tools appear in its tool list. Try _"List my online devices and show me the screen of the first one."_

Put settings in `env`, not in `args`: every option below has an environment form where it matters for client configs, and older bridge versions ignore unknown environment variables instead of refusing to start. Ready-made snippets are in [`examples/`](./examples).

## Client setup

**Claude Code**

```bash
claude mcp add agentfy \
  -e DASHBOARD_URL=https://app.agentfy.io \
  -e DASHBOARD_API_KEY=your-key-from-the-dashboard \
  -- npx -y agentfy-mcp-server
```

**Cursor** (`~/.cursor/mcp.json`), **Cline**, **Windsurf** and other clients use the same `command` / `args` / `env` shape as the Claude Desktop snippet above.

## Local files

The bridge can upload files from this computer to a device and save device files on this computer. The bytes travel between the bridge and the dashboard directly; they never pass through the model.

**Reading (uploads) is off by default.** Allow one or more dedicated folders:

```json
"env": {
  "DASHBOARD_URL": "https://app.agentfy.io",
  "DASHBOARD_API_KEY": "your-key-from-the-dashboard",
  "AGENTFY_ALLOW_DIRS": "/Users/you/agentfy-share"
}
```

Separate several folders with `:` (macOS, Linux) or `;` (Windows), or repeat `--allow-dir`. Only files inside these folders can be uploaded; paths may be absolute, start with `~/`, or be relative to the first allowed folder. MCP client "roots" never grant access. The bridge refuses to start when an allowed folder is a filesystem root, your home folder or a folder containing it, inside `~/Library` / `%APPDATA%` / `%LOCALAPPDATA%`, or a hidden (dot) folder inside your home folder (unless `--allow-dotfiles`). These checks also compare the folders themselves (device and inode), so such a folder is refused under another name too, such as a bind mount. On macOS, a path under `/System/Volumes/Data` is also checked lexically (by name, without touching the disk) with that prefix removed (`/System/Volumes/Data/Users/you` is `/Users/you`), and the folders above it, such as `/System/Volumes`, count as containing your home folder. On Windows, allowed and download folders written as network or device paths (`\\server\share`, `\\?\…`) are refused. [Security model](#security-model) lists what these checks cannot see. Inside an allowed folder it still refuses hidden files, symlinks that lead outside, hard-linked files, anything that is not a regular file, and names that look like secrets (SSH keys, `.pem` / `.p12` / `.key` files, credentials, keychains, wallet and cookie files, and similar).

Before each upload the bridge asks you to confirm in the client when the client supports it (`AGENTFY_CONFIRM_UPLOADS=auto`, the default). `always` refuses uploads when the client cannot ask; `never` skips the question.

**Downloads are on by default** (except in the [Docker](#docker) image) and go to `~/Downloads/agentfy-mcp` (created on the first download, readable only by you). The download folder follows the same folder rules: one that breaks them stops the bridge at startup, or, when only its resolved location does (through a symlink, for example), the download fails with `[bridge.downloads_disabled] … refused: <rule>` and nothing is created. Change the folder with `AGENTFY_DOWNLOAD_DIR`, or turn downloads off with `AGENTFY_NO_DOWNLOAD=1`. Existing files are never overwritten (`name (1).ext`, …); file types outside a short list of media, text and data formats get an extra `.bin` extension so nothing executable or auto-extracting lands on your disk; on Windows, downloads carry the "downloaded from the internet" mark.

Files are limited to 200 MB each (`--max-file-mb` lowers it) and downloads to 2 GiB per bridge run. Older Agentfy iOS apps allow smaller transfers; the dashboard tells you when a device needs an update. Large transfers are resumable: when a transfer pauses to stay within the client's time limit, calling the same tool again with the same arguments continues where it stopped.

## Options

Command-line flags win over environment variables.

| Flag                       | Environment               | Default                   | Meaning                                                                                                   |
| -------------------------- | ------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `--dashboard-url <url>`    | `DASHBOARD_URL`           | required                  | Dashboard origin. `https://` is required except for `localhost`, `127.0.0.1` and `::1`.                   |
| `--api-key <key>`          | `DASHBOARD_API_KEY`       | required                  | Dashboard API key with **Expose over MCP** on.                                                            |
| `--allow-dir <folder>`     | `AGENTFY_ALLOW_DIRS`      | none (uploads off)        | Folder uploads may read from. Repeatable; the env form is a path-delimiter list.                          |
| `--allow-dotfiles`         |                           | off                       | Also allow hidden files and folders inside allowed folders (secret-like names stay refused).              |
| `--confirm-uploads <mode>` | `AGENTFY_CONFIRM_UPLOADS` | `auto`                    | `auto` (ask when the client can), `always` (refuse when it cannot), `never`.                              |
| `--download-dir <folder>`  | `AGENTFY_DOWNLOAD_DIR`    | `~/Downloads/agentfy-mcp` | Where downloads are saved.                                                                                |
| `--no-download`            | `AGENTFY_NO_DOWNLOAD=1`   | downloads on              | Disable downloads.                                                                                        |
| `--max-file-mb <n>`        |                           | 200                       | Per-file limit (1..200).                                                                                  |
| `--max-call-s <n>`         | `AGENTFY_MAX_CALL_S`      | 45                        | Time budget per tool call for transfers (10..600); a longer transfer pauses and resumes on the next call. |
| `--timeout-ms <n>`         | `AGENTFY_TIMEOUT_MS`      | per tool                  | Minimum per-request timeout (1000..120000).                                                               |
| `--no-images`              | `AGENTFY_NO_IMAGES=1`     | images on                 | Do not pass images to the client (for text-only models).                                                  |
| `--include-tags <a,b>`     |                           | all                       | Only tools with one of these tags (union with `--include-tools`).                                         |
| `--exclude-tags <a,b>`     |                           | none                      | Hide tools with any of these tags.                                                                        |
| `--include-tools <n1,n2>`  |                           | all                       | Only these tools.                                                                                         |
| `--exclude-tools <n1,n2>`  |                           | none                      | Hide these tools (excludes always win).                                                                   |
| `--read-only`              |                           | off                       | Only tools the dashboard marks read-only (a filter, not a permission; see below).                         |
| `--catalog-refresh-s <n>`  |                           | the dashboard's (600)     | Tool list refresh interval in seconds; `0` disables the timer.                                            |
| `--allow-insecure-http`    |                           | off                       | Allow `http://` to a non-loopback dashboard (sends your key unencrypted).                                 |
| `--log-level <level>`      | `MCP_LOG_LEVEL`           | `info`                    | `debug`, `info`, `warn` or `error`. Logs go to stderr.                                                    |
| `--version`, `-v`          |                           |                           | Print the version.                                                                                        |
| `--help`, `-h`             |                           |                           | Print help.                                                                                               |

Invalid values stop the bridge with a message naming the flag or variable (exit code 2); out-of-range numbers are clamped with a warning. Filtered-out tools are not listed, and calling one anyway returns `[bridge.tool_filtered]`. `--read-only` filters the tools the bridge lists. It is not an authorization boundary; for a strictly look-only agent, use a viewer-role API key. The filter flags have no environment form; a config that uses them needs this major version, e.g. `"args": ["-y", "agentfy-mcp-server@6", "--include-tags", "core,screen,input"]`.

## Security model

- **No network listener.** The bridge speaks MCP over stdio only. The SSE transport was removed in 6.0.0 because it relayed your API key to anyone who could reach the port.
- **Your API key goes only to your dashboard**, over HTTPS (plain `http://` only for loopback addresses or with `--allow-insecure-http`). Redirects are refused, so the key never follows a redirect to another host. The key is never logged.
- **Device content is untrusted.** Screens, text, clipboard contents and files from a device can contain instructions written by anyone. The dashboard's server instructions and tool results say so, but review what the agent does, keep confirmation prompts for destructive tools on, and prefer API keys limited to the devices the agent needs.
- **Local reads are opt-in and confined** to the folders you allow, with the checks listed under [Local files](#local-files). Paths are checked lexically before the filesystem is touched (network shares, device paths and alternate data streams are refused on Windows), then resolved, then the file is opened without following symlinks and checked again after opening; every byte is read from that one open file. Only the file name is sent to the dashboard, never the path.
- **Uploads are confirmed** through the client when it supports MCP elicitation.
- **Downloads never overwrite** and never create executable names; partial downloads live in the download folder as hidden `.agentfy-*` files (so an interrupted transfer can resume); ones older than an hour are removed before the next download.
- **No telemetry.** The bridge talks to your dashboard URL and nothing else.

Remaining risks you should know about: anyone who can already write inside an allowed folder can race the checks; an agent that can control a device can type out anything it can read; and images you view are sent to your MCP client and its model provider like any other tool result.

The folder checks cannot see every other name of your home folder. They recognise a refused folder under another name and the folders above home itself. They also recognise a folder that holds the source of a mount on your home folder's path under the mount point's own name (`/mnt/disk` when `/home` is bound from `/mnt/disk/home`), but only when the mount point is on a different device than the folder above it, such as a separate disk or partition. A bind mount within one filesystem keeps its parent's device and is not detected: in that example, `/mnt/disk` is accepted when it is a plain folder on the same filesystem as `/`. A folder that holds a mount's source under another name or further down (`/mnt` in that example) is accepted too. Uploads could then read your home folder through such a folder. Only folders you pass yourself (`--allow-dir`, `AGENTFY_ALLOW_DIRS`, `--download-dir`, `AGENTFY_DOWNLOAD_DIR`) can do this: allow a dedicated folder, never a disk, a mount root or a folder a mount is bound from.

## What is sent where

| Data                                                                                                              | Goes to                                                                           |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| API key and bridge name/version                                                                                   | Dashboard, on every request (`X-API-Key`, `X-Agentfy-Bridge`)                     |
| What this bridge supports (`X-Agentfy-Bridge-Caps`)                                                               | Dashboard, when fetching the tool list and on tool calls to a current dashboard   |
| A random session id (one per bridge run) and your MCP client's name/version                                       | Dashboard, on tool calls to a current dashboard (audit log)                       |
| Tool arguments the model chose                                                                                    | Dashboard (local file paths are removed first)                                    |
| Bytes, sanitized name and SHA-256 of a file you upload                                                            | Dashboard → the device's Agentfy sandbox                                          |
| Device files you download                                                                                         | The download folder on this computer                                              |
| Server instructions on a current dashboard, including the allowed folders and the download folder as full paths   | Your MCP client, and through it the model provider, at the start of every session |
| Tool results (text, device screenshots, saved-file paths)                                                         | Your MCP client, and through it the model provider                                |
| Logs (tool, duration, status, sizes; never arguments, file contents or the key; full local paths only at `debug`) | stderr of the bridge process                                                      |

The dashboard keeps an audit log of every tool call made with your key, including file transfers.

## How it works

1. **Startup.** The bridge checks the key with `GET /api/auth/mcp-me`, then fetches the tool list with `GET /api/mcp/tools`, telling the dashboard what it supports (`wire-v2`, `content-v1` unless `--no-images`, `local-read-v1` when a folder is allowed, `local-write-v1` unless downloads are off).
2. **Modes.** A current dashboard answers with a versioned catalogue (wire v2): tool titles, annotations (read-only, destructive, …), timeouts, tags, server instructions, rich results (images, links) and file transfers. An older dashboard answers with the plain list; the bridge then works exactly like 5.x (text results, no local files).
3. **Tool calls** are forwarded to the dashboard. Errors arrive as `[error.code] message`, with a hint and `(retryable)` when the dashboard provides them; errors produced by the bridge itself start with `[bridge.…]`. A result larger than 8 MiB is replaced by `[bridge.result_too_large]` (MCP clients drop the whole connection on very long stdio messages); narrow the query instead.
4. **Staying current.** The bridge re-fetches the tool list periodically (cheap when unchanged) and whenever the dashboard says it changed, and notifies the client (`notifications/tools/list_changed`). If the list changed under a call, the bridge either retries once (nothing relevant changed) or returns `[bridge.catalog_changed]` so the model re-reads the tool descriptions. After a background update, the first call of each tool whose definition changed gets the same `[bridge.catalog_changed]` answer without being run.
5. **Timeouts, cancellation and progress.** Each tool has its own timeout from the dashboard. Cancelling a call in the client cancels the request to the dashboard. Long calls report progress when the client asks for it.

## Client tips

- **Tool limits.** Some clients cap the number of tools. Keep the ones you need, e.g. `--include-tags core,screen,input,gesture,text,apps,files`.
- **Text-only models.** Start the bridge with `AGENTFY_NO_IMAGES=1` (or `--no-images`); the dashboard then offers text-based alternatives where it has them.
- **Large results in Claude Code.** Screenshots count against Claude Code's MCP output limit; raise it with `MAX_MCP_OUTPUT_TOKENS` (e.g. `MAX_MCP_OUTPUT_TOKENS=50000 claude`).
- **Slow tools.** Many clients stop waiting after 60 s. Transfers pause before that (`--max-call-s`, default 45) and resume on the next call; time spent answering an upload prompt counts against the client's request timeout, so a slow answer leaves room for fewer chunks. A few dashboard tools can take longer than 60 s; in Claude Code raise the limit with `MCP_TOOL_TIMEOUT` (milliseconds), other clients have similar settings.
- **Debugging.** Set `MCP_LOG_LEVEL=debug` and check the client's MCP log (Claude Desktop: _Settings → Developer_).

## Docker

The image runs the same stdio bridge; it needs `-i` and never opens a port.

```bash
docker build -t agentfy-mcp-server .
```

```json
{
  "mcpServers": {
    "agentfy": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "DASHBOARD_URL",
        "-e",
        "DASHBOARD_API_KEY",
        "agentfy-mcp-server"
      ],
      "env": {
        "DASHBOARD_URL": "https://app.agentfy.io",
        "DASHBOARD_API_KEY": "your-key-from-the-dashboard"
      }
    }
  }
}
```

For uploads, mount a folder and point the bridge at the mount point, e.g. `-v /Users/you/agentfy-share:/share:ro -e AGENTFY_ALLOW_DIRS=/share`.

**Downloads are off in the image** (`AGENTFY_NO_DOWNLOAD=1`): without a mounted folder, files would be saved inside the container and lost when it exits (`--rm`). To turn them on, mount a download folder and add `-e AGENTFY_NO_DOWNLOAD=0 -v /Users/you/Downloads/agentfy-mcp:/downloads -e AGENTFY_DOWNLOAD_DIR=/downloads` to `args`, before the image name. The container runs as the unprivileged `node` user; on Linux also add `--user "$(id -u):$(id -g)"` so it can write to the mounted folder.

## Migrating from 5.x to 6.0

- **SSE is gone.** `--transport sse` and `--port` now exit with an explanation. Run the bridge as a stdio command (Docker: `docker run -i`, see above).
- **Node.js 20.3+** is required (Node 22 recommended).
- **Existing configs keep working.** `--api-key` and `--dashboard-url` are unchanged; the environment forms are now recommended. `--help` prints to stdout.
- **HTTPS and redirects.** A non-loopback `http://` dashboard URL needs `--allow-insecure-http`. A dashboard URL that redirects is refused; use the final URL.
- **Results are compact JSON** (no indentation), which saves tokens.
- **New with a current dashboard:** device screens as images, tool annotations and titles, local file transfers, per-tool timeouts, cancellation, progress, automatic tool-list updates and the filter flags. Against an older dashboard 6.0 behaves like 5.x.
- **Rollback:** `npx -y agentfy-mcp-server@5` still works with every dashboard.

## Self-hosted dashboards

Point `DASHBOARD_URL` at your instance (a path prefix such as `https://example.com/agentfy` is fine) and use a key minted there. For a development dashboard on your own machine, `http://localhost:<port>` works without extra flags.

## Building from source

```bash
git clone https://github.com/Agentfy-io/agentfy-mcp.git
cd agentfy-mcp
npm install
npm run build
npm test
DASHBOARD_URL=https://app.agentfy.io DASHBOARD_API_KEY=your-key node dist/index.js
```

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](./CONTRIBUTING.md). In short: the bridge stays generic (no tool-specific code), the SDK stays the only runtime dependency, and security-relevant changes come with tests. Release notes are in [CHANGELOG.md](./CHANGELOG.md).

## License

MIT — see [LICENSE](./LICENSE).

## Links

- **Agentfy** — <https://agentfy.io>
- **Model Context Protocol** — <https://modelcontextprotocol.io>

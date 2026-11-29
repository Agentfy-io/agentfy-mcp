# Standalone Dockerfile — single-repo build context. The bridge has no
# internal package dependencies; everything it needs is on npm.
#
# The bridge speaks MCP over stdio only (6.0.0 removed SSE), so the
# container must run attached to the MCP client's stdin/stdout (-i) and
# never listens on a port.
#
# Build:
#   docker build -t agentfy-mcp-server .
#
# Run (as the "command" of an MCP client; the values come from the
# client's environment):
#   docker run -i --rm -e DASHBOARD_URL -e DASHBOARD_API_KEY agentfy-mcp-server
#
# Local files: mount a folder and point the bridge at it, e.g.
#   -v "$HOME/agentfy-share:/share:ro" -e AGENTFY_ALLOW_DIRS=/share
#
# Downloads are off in this image (AGENTFY_NO_DOWNLOAD=1 below): without
# a mounted folder they would be saved inside the container and lost when
# it exits. To turn them on, mount a host folder:
#   -e AGENTFY_NO_DOWNLOAD=0
#   -v "$HOME/Downloads/agentfy-mcp:/downloads" -e AGENTFY_DOWNLOAD_DIR=/downloads
# On Linux also pass --user "$(id -u):$(id -g)" so the bridge can write
# to the mounted folder.

# ─── Build ─────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

# ─── Production ────────────────────────────────────────────────────
FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production
ENV AGENTFY_NO_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY README.md CHANGELOG.md LICENSE ./
USER node
CMD ["node", "dist/index.js"]

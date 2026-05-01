# Standalone Dockerfile — single-repo build context. The bridge has
# no internal package dependencies; everything it needs is on npm.
#
# Build:
#   docker build -t agentfy-mcp-server .
#
# Run (SSE; for stdio just exec the binary directly from your shell):
#   docker run --rm -p 3001:3001 \
#     -e DASHBOARD_URL=https://app.agentfy.io \
#     -e DASHBOARD_API_KEY=<your-key> \
#     agentfy-mcp-server

FROM node:20-alpine AS base
WORKDIR /app

# ─── Dependencies ──────────────────────────────────────────────────
FROM base AS deps
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund --omit=dev || npm install --no-audit --no-fund

# ─── Build ─────────────────────────────────────────────────────────
FROM deps AS build
# Re-install incl. dev deps so tsc is available.
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ─── Production ────────────────────────────────────────────────────
FROM base AS production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json README.md LICENSE ./
COPY examples ./examples

EXPOSE 3001
# Containerised default = SSE on 3001. stdio mode needs an interactive
# stdio peer (Claude Desktop / Cursor / etc), which doesn't fit a
# detached container; users that want stdio install via npm/npx instead.
CMD ["node", "dist/index.js", "--transport", "sse", "--port", "3001"]

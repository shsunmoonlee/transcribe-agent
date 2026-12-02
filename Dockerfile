# transcribe.so MCP server over stdio (`transcribe-so mcp`), built from this repository.
# Without TRANSCRIBE_API_KEY it lists the tools and answers calls with a setup message;
# with a key it forwards every request to https://transcribe.so/mcp.
#   docker build -t transcribe-so-mcp .
#   docker run -i --rm -e TRANSCRIBE_API_KEY transcribe-so-mcp
FROM node:22-alpine AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN pnpm run build && pnpm prune --prod

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js", "mcp"]

# Cloud Run 用のコンテナ（docs/features/202612_mcp_server.md）。Node のバージョンは mise.toml の node と合わせる
# （MCP Server CI が確かめる）。Node は TypeScript の型を取り除いてそのまま実行するので、ビルドの手順はない。
FROM node:22.24.0-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

USER node
CMD ["node", "src/main.ts"]

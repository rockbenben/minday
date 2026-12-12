# 构建阶段固定在原生平台：产物是与架构无关的 JS，多架构构建时 arm64 不必在 QEMU 下重跑一遍 npm ci / tsc / vite。
# 最终运行阶段仍按目标架构打镜像（docker.yml 推 linux/amd64 + linux/arm64）。
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./

FROM deps AS build
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.server.json tsconfig.client.json vite.config.ts ./
COPY src/ src/
RUN npm run build

FROM deps AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata gosu \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production IN_DOCKER=1 PORT=3000 TZ=Asia/Shanghai DATA_DIR=/app/data
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh \
  && mkdir -p /app/data \
  && chown -R node:node /app/data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server/index.js"]

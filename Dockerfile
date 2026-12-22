# 多阶段构建：deps → runtime
# deps 仅安装纯 JS 依赖，使用构建机平台可在 amd64 上交叉构建 arm64 镜像
FROM --platform=$BUILDPLATFORM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0

# 仅复制运行时所需文件（--chown=node:node 归属非 root 用户 node）
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node server.js ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node routes ./routes
COPY --chown=node:node utils ./utils
COPY --chown=node:node public ./public
COPY --chown=node:node middleware ./middleware

# 数据卷：存放 config.json（凭据）+ 快照/历史（运行时生成）
# 创建 /app/data 并归属 node 用户（uid 1000），避免容器内以 root 写入宿主卷
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]

# 非 root 运行：node:22-alpine 内置 node 用户（uid/gid 1000）
USER node

EXPOSE 8787

# wget 用于 healthcheck（alpine 自带 busybox 提供 wget），以 node 用户可执行
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["node", "server.js"]

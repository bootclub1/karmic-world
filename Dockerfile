# ══════════════════════════════════════════════════════════════
#  aibot 容器镜像
#  零依赖项目，镜像只需 Node 运行时 + 源码
# ══════════════════════════════════════════════════════════════
FROM node:22-alpine

LABEL org.opencontainers.image.title="aibot" \
      org.opencontainers.image.description="本地仓库智能体" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# 先复制元数据，利用层缓存（本项目无依赖，仅为习惯）
COPY package.json ./
RUN npm pkg get version > /dev/null 2>&1 || true

# 复制源码与配置
COPY src/ ./src/
COPY docs/ ./docs/
COPY aibot.config.json ./
COPY README.md LICENSE ./

# 会话与工作区挂载点
VOLUME ["/workspace"]
WORKDIR /workspace

# 以非 root 运行
USER node

ENTRYPOINT ["node", "/app/src/cli.mjs"]
CMD ["--help"]
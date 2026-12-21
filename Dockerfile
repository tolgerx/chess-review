FROM debian:bookworm-slim AS sf-fetcher
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates tar && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH}" in \
      arm64) SF_ASSET="stockfish-linux-arm64-universal.tar.gz" ;; \
      amd64) SF_ASSET="stockfish-linux-x86-64-universal.tar.gz" ;; \
      *) echo "Unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/official-stockfish/Stockfish/releases/download/sf_19/${SF_ASSET}" -o /tmp/sf.tar.gz; \
    mkdir -p /tmp/sf; \
    tar -xzf /tmp/sf.tar.gz -C /tmp/sf; \
    BIN="$(find /tmp/sf -type f -executable -name 'stockfish*' | head -n 1)"; \
    test -n "$BIN"; \
    install -m 0755 "$BIN" /usr/local/bin/stockfish; \
    printf 'uci\nquit\n' | /usr/local/bin/stockfish | grep -q '^uciok'; \
    rm -rf /tmp/sf /tmp/sf.tar.gz

FROM node:22-bookworm-slim

WORKDIR /app

COPY --from=sf-fetcher /usr/local/bin/stockfish /usr/local/bin/stockfish
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY aliases.json template.html ./
COPY pieces_neo_webp ./pieces_neo_webp
COPY sounds ./sounds
COPY public ./public
COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    SF_BIN=/usr/local/bin/stockfish

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "src/server.js"]

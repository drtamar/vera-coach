# VERA server. No npm dependencies at runtime: Node's own http, crypto and sqlite.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    VERA_DATA_DIR=/data \
    VERA_TRUST_PROXY=1

# only what the server runs and serves — never tests, data or local settings
COPY package.json ./
COPY server ./server
COPY app ./app
COPY registry ./registry
COPY studio ./studio
COPY bin ./bin

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/app.mjs"]

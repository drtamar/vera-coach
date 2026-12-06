# VERA server: Node's own http, crypto and sqlite, plus the Claude SDK for the Claude provider.
FROM node:22-slim

WORKDIR /app
# VERA_TRUST_PROXY is set by docker-compose, where Caddy sits in front and sets the client
# address itself. Run without a proxy, the image must not trust a header anyone can send.
ENV NODE_ENV=production \
    PORT=8080 \
    VERA_DATA_DIR=/data

# the Claude SDK (an optional dependency); dev tools like the test browser are left out
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
 && node -e "import('@anthropic-ai/sdk').catch(() => { console.error('The Claude SDK did not install (npm skips optional packages it cannot download). Check the server can reach registry.npmjs.org.'); process.exit(1); })"

# only what the server runs and serves — never tests, data or local settings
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

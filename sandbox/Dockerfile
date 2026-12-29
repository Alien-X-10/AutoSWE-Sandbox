FROM node:24-alpine

RUN apk add --no-cache g++ \
 && addgroup -S sandbox \
 && adduser -S -G sandbox sandbox

ENV NODE_ENV=production \
    SANDBOX_PORT=8080 \
    ALLOW_CLOUD_FALLBACK=false \
    TMPDIR=/tmp

WORKDIR /app

COPY sandbox/package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
 && npm cache clean --force

COPY sandbox/sandbox-server.js ./

USER sandbox

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SANDBOX_PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "sandbox-server.js"]

FROM node:22-alpine

ENV NODE_ENV=production \
    INTERNAL_RELAY_HOST=0.0.0.0 \
    INTERNAL_RELAY_PORT=8788 \
    INTERNAL_RELAY_DATA_DIR=/data

WORKDIR /app

COPY server.mjs /app/server.mjs

RUN mkdir -p /data && chown -R node:node /app /data

USER node

EXPOSE 8788
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.INTERNAL_RELAY_PORT || 8788) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "/app/server.mjs"]

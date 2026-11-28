FROM node:24.13.0-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Richany/kdyzm" \
      org.opencontainers.image.title="kdyzm-web" \
      org.opencontainers.image.description="Personal multi-account parcel Web console with built-in browser login (forked from zsdd2/kdyzm)" \
      org.opencontainers.image.version="3.2.8"
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      fonts-wqy-zenhei \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts/confirm-shipment-replacement.mjs ./scripts/confirm-shipment-replacement.mjs
COPY public ./public
COPY licenses ./licenses
COPY LICENSE ./LICENSE
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    AUTH_MODE=readonly \
    HOME=/tmp \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "src/main.mjs"]

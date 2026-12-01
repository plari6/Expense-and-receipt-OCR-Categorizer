FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production OUT_DIR=/data/receipts-out CACHE_DIR=/data/cache HOST=0.0.0.0 PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY receipts.config.example.json .env.example ./
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
ENTRYPOINT ["node", "bin/receipts.js"]
CMD ["serve"]

# Build from the repository root: docker build -f worker/Dockerfile .
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app/worker
COPY worker/package.json worker/package-lock.json ./
RUN npm ci --omit=dev
COPY worker/index.ts worker/sender.ts ./
COPY lib/email /app/lib/email
USER node
# Run node directly, not through npm, so it receives Railway's stop signal.
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "index.ts"]

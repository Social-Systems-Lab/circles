FROM node:22-bookworm-slim
WORKDIR /gateway
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs call.js transcribe.js speech-input.js ./
USER node
ENV NODE_ENV=production
CMD ["node", "server.mjs", "--gateway"]

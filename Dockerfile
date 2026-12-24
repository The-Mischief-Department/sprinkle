# Spice rack: API + desktop page + kitchen screen + MCP, one small Node image.
# Dependencies are pure JS, so they install on the build platform and the final arm64 stage only copies files
# (no emulation needed when building for the all-arm64 cluster from an amd64 runner).
FROM --platform=$BUILDPLATFORM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
ENV NODE_ENV=production PORT=8080 KIOSK_PORT=8081
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY src src
COPY public public
USER node
EXPOSE 8080 8081
CMD ["node", "src/server.js"]

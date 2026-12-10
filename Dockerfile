# syntax=docker/dockerfile:1
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts/build-web.mjs ./scripts/build-web.mjs
RUN npx tsc -p tsconfig.json && node scripts/build-web.mjs

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY package.json ./
COPY db ./db
RUN chmod -R a+rX /app
USER node
EXPOSE 8080
# 384 MB old space inside the 512 MB container limit (the rest is buffers and the runtime).
CMD ["node", "--max-old-space-size=384", "dist/server/main.js"]

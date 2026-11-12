# syntax=docker/dockerfile:1
FROM node:24.20.0-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci

FROM deps AS build
COPY . .
RUN npx prisma generate && npx nest build

FROM deps AS prod-deps
RUN npm prune --omit=dev

FROM node:24.20.0-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN mkdir -p /data/uploads && chown node:node /data/uploads
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
CMD ["node", "--import", "./dist/tracing.js", "dist/main.api.js"]

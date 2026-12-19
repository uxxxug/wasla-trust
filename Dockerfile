# WASLA Trust image. One image, three processes started with different commands
# (deploy/compose.yaml):
#   node dist/http/main.js                 API
#   node dist/ops/outbox-relay.js --loop   outbox relay (trust_outbox -> CORE)
#   node scripts/db-migrate.mjs up         one-shot migrations, as wasla_trust_owner
# Base images are pinned by digest; bumping one is a reviewed change.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY contracts ./contracts
RUN npm run build

FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY contracts ./contracts
COPY scripts/db-migrate.mjs ./scripts/db-migrate.mjs
COPY migrations ./migrations
# Native account page (src/http/boot.ts serves web/account in TRUST_AUTH_MODE=native).
COPY web/app.css ./web/app.css
COPY web/account ./web/account
USER node
EXPOSE 8090
CMD ["node", "dist/http/main.js"]

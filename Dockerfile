# Una imagen por proceso: docker build --target servidor|web|copias .
# `servidor` sirve para la API y para el worker; cambia la orden y las variables (docs/12).
FROM node:22-alpine AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

FROM base AS construccion
RUN npm ci
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN npm run build

FROM base AS modulos-servidor
RUN npm ci --omit=dev -w @nexus/contracts -w @nexus/server

FROM base AS modulos-web
RUN npm ci --omit=dev -w @nexus/contracts -w @nexus/web

FROM node:22-alpine AS servidor
WORKDIR /app
ENV NODE_ENV=production
COPY --from=modulos-servidor /app ./
COPY --from=construccion /app/packages/contracts/dist packages/contracts/dist
COPY --from=construccion /app/apps/server/dist apps/server/dist
COPY db db
USER node
CMD ["node", "apps/server/dist/main.api.js"]

FROM node:22-alpine AS web
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=modulos-web /app ./
COPY --from=construccion /app/packages/contracts/dist packages/contracts/dist
COPY --from=construccion /app/apps/web/next.config.ts apps/web/
COPY --from=construccion --chown=node:node /app/apps/web/.next apps/web/.next
USER node
WORKDIR /app/apps/web
CMD ["node", "/app/node_modules/next/dist/bin/next", "start", "-p", "3000"]

# Parte de PostgreSQL para tener `pg_dump` de la misma versión que la base de datos.
FROM postgres:17-alpine AS copias
WORKDIR /app
COPY --from=node:22-alpine /usr/local/bin/node /usr/local/bin/
COPY --from=servidor /app ./
USER postgres
ENTRYPOINT []
CMD ["node", "apps/server/dist/cli/copia.js"]

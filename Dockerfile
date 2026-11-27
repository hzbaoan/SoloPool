FROM node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS build
RUN npm install --global npm@12.2.3 --ignore-scripts --no-audit --no-fund
WORKDIR /app
COPY package.json package-lock.json ./
COPY ui/package.json ./ui/
COPY packages/shared/package.json ./packages/shared/
COPY scripts/prepare-dependencies.cjs ./scripts/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run check:deployment && npm run build

FROM build AS production-dependencies
RUN npm ci --omit=dev --workspace @solo-pool/shared --include-workspace-root --no-audit --no-fund \
    && node scripts/audit-production.cjs

FROM node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/ui/dist/solo-pool ./ui/dist/solo-pool
COPY --from=build --chown=node:node /app/packages/shared/package.json ./packages/shared/
COPY --from=build --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=build --chown=node:node /app/package.json /app/LICENSE.txt ./
COPY --from=build --chown=node:node /app/scripts/healthcheck.cjs /app/scripts/load-config.cjs /app/scripts/check-native-runtime.cjs /app/scripts/bitcoin-data.cjs ./scripts/
RUN mkdir -p /app/DB && chown node:node /app/DB
USER node
RUN node scripts/check-native-runtime.cjs
EXPOSE 3333 3334
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node scripts/healthcheck.cjs
CMD ["node", "dist/main.js"]

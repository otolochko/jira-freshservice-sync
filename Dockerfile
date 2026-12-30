# Keep in sync with .nvmrc (22.24.0). Tag pinned; no digest pinned (not verified).
# Each build stage copies only its own inputs, so an edit reruns only the stages that read it:
# package*.json -> deps (and everything); src/web -> css, web; public/** -> css;
# src/types and the shared src/services files named in the web stage -> web, server; other server code and tsconfig*.json -> server;
# src/tests, docs -> nothing.
FROM node:22.24.0-alpine AS deps

WORKDIR /app

# Install build dependencies for better-sqlite3 native compilation
RUN apk add --no-cache python3 make g++

# Manifests only: a source or config edit never reinstalls dependencies.
COPY package.json package-lock.json ./
RUN npm ci

# Runtime dependencies depend on the manifests only, so code edits reuse this layer.
FROM deps AS prod-deps
RUN npm prune --omit=dev

# Tailwind scans public/index.html, public/login.html and src/web/**/*.ts (content in tailwind.config.cjs);
# keep these COPY lines in step with it. The chmod repairs local file modes for the non-root runtime user.
FROM deps AS css
COPY tailwind.config.cjs ./
COPY public ./public
COPY src/web ./src/web
RUN npm run build:css && chmod -R a+rX ./public

# Browser bundles: src/web, the shared API types it imports (src/types), the operating schedule check the rule
# editor's preview shares with the server (scheduleHelper.ts), the field mapping and visibility rules its warnings and
# data visibility report share with it (fieldMapping.ts, contentVisibility.ts), the condition texts of its field rows
# (triggerFilterText.ts), the status and priority rules its
# mapping diagram shares with it (statusPriorityRules.ts), and the rule folder and tag
# normalization the Sync rules page shares with it (ruleOrganization.ts), and the error category the diagnostic summary
# shares with it (errorCategory.ts), and the CSV cell of the bulk rule preview's export and the CSV linking report (csv.ts). Each of them imports
# only src/types.
FROM deps AS web
COPY scripts/build-web.mjs ./scripts/
COPY src/types ./src/types
COPY src/services/sync/scheduleHelper.ts src/services/sync/fieldMapping.ts src/services/sync/triggerFilterText.ts src/services/sync/contentVisibility.ts src/services/sync/statusPriorityRules.ts ./src/services/sync/
COPY src/services/config/ruleOrganization.ts ./src/services/config/
COPY src/services/queue/errorCategory.ts ./src/services/queue/
COPY src/services/http/csv.ts ./src/services/http/
COPY src/web ./src/web
RUN npm run build:web

# Server: the src entries tsconfig.build.json compiles (not web, tests or fixtures). Add a new top-level src entry here.
FROM deps AS server
COPY tsconfig.json tsconfig.build.json ./
COPY src/server.ts ./src/
COPY src/types ./src/types
COPY src/db ./src/db
COPY src/routes ./src/routes
COPY src/services ./src/services
COPY src/cli ./src/cli
RUN npx tsc -p tsconfig.build.json

# Production runtime image
FROM node:22.24.0-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/sync.db

RUN apk add --no-cache tzdata

# Directory for SQLite database persistence
RUN mkdir -p /app/data && chown -R node:node /app/data

# Least to most often changed: an edit rebuilds only the layers from its own down.
# Reuse native modules compiled on the same Node/Alpine image.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package*.json LICENSE ./
COPY --from=css /app/public ./public
COPY --from=web /app/public/assets ./public/assets
COPY --from=server /app/dist ./dist

# Build shown in the dashboard and the startup log (`git describe`; .git is not in the build context).
# Last, so a new value reuses every layer above.
ARG APP_BUILD=
ENV APP_BUILD=$APP_BUILD

USER node
EXPOSE 3000

# /api/health is public; busybox wget ships with alpine (no extra packages).
# wget exits non-zero on non-2xx responses. Shell form so ${PORT} expands.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["node", "dist/server.js"]

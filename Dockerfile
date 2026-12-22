# Node as in package.json's engines and auth/Dockerfile (pinned by digest); dependencies from package-lock.json.
FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS base
# curl: src/fetch.ts (BZP over HTTPS) and the app's healthcheck (compose.yaml); ca-certificates: only a recommendation
# of curl's library, without it every HTTPS fetch fails (curl 77); util-linux: flock(1), the fetch lock
# deploy/sync_raw.sh shares
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl util-linux \
    && rm -rf /var/lib/apt/lists/* && test -s /etc/ssl/certs/ca-certificates.crt

# the panel (React + shadcn, ADR 0004 § 1): built here, only its static files reach the app image
FROM base AS panel
WORKDIR /app
# the panel type-checks against the API contract src/panel-api.ts (import type) and what that imports (zod, lodash,
# smol-toml, node's types): the root's dependencies and src sit beside it, as in the checkout; only types reach the build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY auth/src/products.json ./auth/src/products.json
WORKDIR /app/panel
COPY panel/package.json panel/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY panel ./
RUN npm run build

FROM base AS app
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY profile.example.toml ./
# the products, their words and document versions (src/products.ts imports it; the auth service reads the same file)
COPY auth/src/products.json ./auth/src/products.json
# where src/server.ts serves /panel from, and the MCP Apps card list (src/web.ts cardsApp, one self-contained page)
COPY --from=panel /app/panel/dist ./panel/dist
COPY --from=panel /app/panel/karty/dist ./panel/karty/dist
# `przetargi <command>` (compose services, deploy/*.sh): node runs the .ts directly, no build step (ADR 0004 § 1)
RUN chmod +x src/cli.ts && ln -s /app/src/cli.ts /usr/local/bin/przetargi
CMD ["przetargi", "--help"]

# `docker compose run --rm convert` (ADR 0002 § 2.5): the app plus the document converters, in a container without
# network, secrets or the database. RAR needs the unRAR codec, which Debian ships only in non-free (7zip-rar, for
# /usr/lib/7zip/7z; the standalone 7zz has no RAR). Each tool runs under coreutils' `timeout` (convert.ts)
FROM app AS convert
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
        coreutils libreoffice-writer-nogui libreoffice-calc-nogui poppler-utils 7zip 7zip-rar \
    && rm -rf /var/lib/apt/lists/*

# The converter tests against the real tools (`npm run test:convert`), never deployed: the convert image plus the dev
# dependencies the tests build archives with (yazl, tar-stream), installed from the lockfile for this platform, and
# the tests. Run without network, as convert runs:
#   docker build --target convert-test -t przetargi-convert-test . && docker run --rm --network none przetargi-convert-test
FROM convert AS convert-test
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY tests ./tests
COPY tsconfig.json ./
USER node
CMD ["npm", "run", "test:convert"]

# the default target stays the app image (`docker compose build`, `docker build .`)
FROM app

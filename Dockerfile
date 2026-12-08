# Forja: studio + app server in one image.
#   docker build -t forja .
#   docker run -p 4100:4100 -v forja-data:/app/data -e SECRETS_KEY=... -e DATABASE_URL=postgres://... forja
# BROWSER=0 leaves out Chromium (browser_test then reports it is unavailable): a ~300 MB smaller image.

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ARG BROWSER=1
ENV NODE_ENV=production \
    PORT=4100 \
    DATA_DIR=/app/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
# tsx runs the server from source, so the full node_modules travels (it is a dev dependency).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY contracts ./contracts
COPY server ./server
COPY sdk ./sdk
COPY --from=build /app/dist ./dist
RUN if [ "$BROWSER" = "1" ]; then npx playwright-core install --with-deps chromium-headless-shell && rm -rf /var/lib/apt/lists/*; fi \
 && mkdir -p /app/data /app/node_modules/.forja-deps /app/node_modules/.cache \
 && chown -R node:node /app/data /app/node_modules/.forja-deps /app/node_modules/.cache
ENV FORJA_BROWSER=${BROWSER}
# Graphify powers the project brain (question tool): local AST extraction, no LLM.
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv \
 && python3 -m venv /opt/graphify && /opt/graphify/bin/pip install --no-cache-dir graphifyy==0.9.103 \
 && rm -rf /var/lib/apt/lists/*
ENV GRAPHIFY_BIN=/opt/graphify/bin/graphify
# Java/Spring Boot backends for generated apps (docs/language-runtimes.md). JAVA=0 leaves them out.
# bubblewrap isolates each build/JVM; the slim image lacks the man dir the JDK postinst expects.
ARG JAVA=1
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap \
 && if [ "$JAVA" = "1" ]; then mkdir -p /usr/share/man/man1 && apt-get install -y --no-install-recommends openjdk-17-jdk-headless maven; fi \
 && rm -rf /var/lib/apt/lists/*
# Toolchains for forja.json "runtime" components (docs/stacks.md). Node and Python 3 are always
# there; Go (~250 MB) and Rust (~600 MB) are opt-in. They live under /usr/local, which the sandbox sees.
ARG GO=0
ARG GO_VERSION=1.23.4
ARG RUST=0
RUN if [ "$GO" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz \
 && rm -rf /var/lib/apt/lists/*; fi \
 && if [ "$RUST" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gcc libc6-dev \
 && curl -fsSL https://sh.rustup.rs | RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo sh -s -- -y --profile minimal --no-modify-path \
 && chmod -R a+rX /usr/local/rustup /usr/local/cargo && rm -rf /var/lib/apt/lists/*; fi
ENV PATH=/usr/local/go/bin:/usr/local/cargo/bin:$PATH \
    RUSTUP_HOME=/usr/local/rustup
USER node
VOLUME /app/data
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--import", "tsx", "server/bootstrap/server.ts"]

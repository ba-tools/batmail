# syntax=docker/dockerfile:1
# One image, four commands: `web` runs the Next.js server, `worker` the job
# worker, `migrate` applies migrations once before both, and `init` writes an
# env file. Nothing install-specific is built in: every setting comes from the
# environment when a container starts.

FROM node:24.22.2-bookworm-slim AS build
# Prisma's migration engine reads the system OpenSSL version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
COPY . .
RUN NODE_ENV=production BATMAIL_IMAGE_BUILD=1 npm run build && rm -rf .next/cache

FROM node:24.22.2-bookworm-slim AS runtime
# Prisma's migration engine reads the system OpenSSL version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
COPY --from=build --chown=node:node /app /app
# No USER: the entrypoint starts as root only to give the node user (id 1000)
# the backups folder, then runs every command as node. Started with --user,
# it runs as that user.
EXPOSE 3000
# The "--" keeps Node from reading a command's --env-file as its own option.
ENTRYPOINT ["node", "docker/app/entrypoint.mjs", "--"]
CMD ["web"]

# ─── Stage 1: Builder ────────────────────────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npx prisma generate
RUN npm run build


# ─── Stage 2: Runner ─────────────────────────────────────────────────────────
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=development

# Install all deps (dev deps needed for ts-node used by prisma db seed)
COPY package*.json ./
RUN npm ci

# Copy built app + prisma schema/migrations
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# Copy src so ts-node can resolve imports used by prisma/seed.ts at runtime
COPY --from=builder /app/src ./src

# Copy and prepare entrypoint
COPY entrypoint.sh ./entrypoint.sh
RUN chmod +x ./entrypoint.sh

EXPOSE 3000

# Install wget for healthcheck
RUN apk add --no-cache wget

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -q --spider http://localhost:${PORT:-3000}/api/v1/health || exit 1

CMD ["./entrypoint.sh"]
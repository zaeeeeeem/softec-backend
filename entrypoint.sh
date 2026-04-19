#!/bin/sh
set -e

echo ""
echo "=========================================="
echo "  Finance System — Backend Startup"
echo "=========================================="
echo ""

# ── 1. Run migrations (always, safe to re-run) ─────────────────────────────
echo ">>> [1/3] Running database migrations..."
npx prisma migrate deploy
echo ">>> Migrations applied."
echo ""

# ── 2. Seed only if the database is empty ──────────────────────────────────
echo ">>> [2/3] Checking if seed is needed..."
TENANT_COUNT=$(node -e "
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
p.tenant.count()
  .then(n => { console.log(n); return p.\$disconnect(); })
  .catch(e => { console.error('DB check failed:', e.message); console.log(0); });
")

if [ "$TENANT_COUNT" = "0" ]; then
  echo ">>> Database is empty — running seed (this takes ~10s)..."
  npx prisma db seed
  echo ">>> Seed complete."
else
  echo ">>> Database already has $TENANT_COUNT tenant(s) — skipping seed."
  echo ">>> To reset: run 'docker-compose down -v && docker-compose up'"
fi
echo ""

# ── 3. Start the application ────────────────────────────────────────────────
echo ">>> [3/3] Starting application..."
echo ""
exec node dist/main.js

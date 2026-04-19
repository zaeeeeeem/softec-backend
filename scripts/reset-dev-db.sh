#!/bin/bash
# reset-dev-db.sh
# Resets the development database to a clean state.
# WARNING: Destroys all data. Development use only.

set -e

if [ "$NODE_ENV" = "production" ]; then
  echo "ERROR: This script must not be run in production."
  exit 1
fi

echo "Dropping and recreating dev database..."
npx prisma migrate reset --force --skip-seed

echo "Running migrations..."
npx prisma migrate deploy

echo "Done. Database is clean."

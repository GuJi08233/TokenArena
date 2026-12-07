#!/bin/sh

set -eu

if [ "${RUN_MIGRATIONS_ON_START:-true}" = "true" ]; then
  echo "Running Prisma migrations..."
  (
    cd /opt/prisma-migrate
    ./node_modules/.bin/prisma migrate deploy
  )
fi

exec node /app/web/server.js

#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "🚀 tokenarena Quick Start"
echo ""

# Verify required tools before creating or modifying .env
for cmd in openssl curl docker; do
    if ! command -v "$cmd" > /dev/null 2>&1; then
        echo "❌ Required tool '$cmd' is not installed. Please install it first." >&2
        exit 1
    fi
done

if ! docker compose version > /dev/null 2>&1; then
    echo "❌ Docker Compose is not available. Please install Docker Compose." >&2
    exit 1
fi

write_env_atomically() {
    local src_file="$1"
    shift
    local tmp_env
    tmp_env="$(umask 077 && mktemp "${SCRIPT_DIR}/.env.tmp.XXXXXX")"
    trap 'rm -f "$tmp_env"' RETURN
    sed "$@" "$src_file" > "$tmp_env"
    chmod 600 "$tmp_env"
    mv "$tmp_env" .env
    trap - RETURN
}

# Create .env atomically with owner-only permissions if missing
if [ ! -f .env ]; then
    echo "📝 Creating .env file from .env.example..."
    # Generate a secure secret and hex database password (safe in DATABASE_URL without escaping)
    SECRET="$(openssl rand -base64 32)"
    DB_PASSWORD="$(openssl rand -hex 24)"

    write_env_atomically .env.example \
        -e "s|your-secret-key-here|$SECRET|g" \
        -e "s|^POSTGRES_PASSWORD=postgres$|POSTGRES_PASSWORD=$DB_PASSWORD|" \
        -e "s|postgresql://postgres:postgres@|postgresql://postgres:$DB_PASSWORD@|"

    echo "✅ Generated BETTER_AUTH_SECRET"
    echo "✅ Generated POSTGRES_PASSWORD (also written into DATABASE_URL for token_arena)"
    echo "   Reusing an existing database volume? Set both back to its password."
    echo ""
    echo "⚠️  Please edit .env to configure:"
    echo "   - BETTER_AUTH_URL: Your public URL (default: http://localhost:3000)"
    echo "   - DATABASE_URL: Your database connection (for docker compose use host: db, db: token_arena)"
    echo "   - AUTH_MODE: self-hosted or production"
    echo "   - OAuth provider credentials (only if AUTH_MODE=production)"
    echo ""
else
    chmod 600 .env
    if grep -q "your-secret-key-here" .env; then
        SECRET="$(openssl rand -base64 32)"
        write_env_atomically .env -e "s|your-secret-key-here|$SECRET|g"
        echo "✅ Replaced placeholder BETTER_AUTH_SECRET in existing .env"
        echo ""
    fi
fi

echo "🐳 Starting services with Docker Compose..."
docker compose up -d

echo ""
echo "⏳ Waiting for services to be ready..."
sleep 5

# Check if web is healthy
for i in {1..30}; do
    if curl -fsS http://127.0.0.1:3000 > /dev/null 2>&1; then
        echo "✅ Web service is ready!"
        break
    fi
    if [ "$i" -eq 30 ]; then
        echo "⚠️  Web service might still be starting. Check logs: docker compose logs web"
    fi
    sleep 2
done

echo ""
echo "🎉 Setup complete!"
echo ""
echo "📍 Open your browser: http://localhost:3000"
echo ""
echo "📋 Useful commands:"
echo "   View logs:    docker compose logs -f"
echo "   Stop:         docker compose down"
echo "   Update:       docker compose pull && docker compose up -d"
echo ""

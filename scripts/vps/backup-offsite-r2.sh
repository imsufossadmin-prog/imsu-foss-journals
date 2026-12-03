#!/usr/bin/env bash
set -euo pipefail

# IMSUFOSS Phase 4 — Daily Automated Offsite Backup to Cloudflare R2 (Run on VPS via cron/systemd)
#
# Performs:
#   1. PostgreSQL 17 custom-format pg_dump (--no-owner --no-privileges) via docker exec
#   2. Archive integrity verification via pg_restore --list (rejects corrupt/empty dumps)
#   3. Uploads daily DB dump + SHA-256 checksum to Cloudflare R2
#   4. Incremental rclone sync of /data/imsufoss-storage to Cloudflare R2 with --backup-dir
#      (soft-archives deleted/overwritten files under storage-archive/<date> instead of purging)
#   5. Prunes local temporary DB dumps older than LOCAL_RETENTION_DAYS
#
# Configuration: load from /etc/imsufoss/backup.env (chmod 600, root-owned)
#   PG_CONTAINER="coolify-postgres-container-name"
#   PG_USER="postgres"
#   PG_DB="imsufoss"
#   STORAGE_DIR="/data/imsufoss-storage"
#   LOCAL_BACKUP_DIR="/var/backups/imsufoss"
#   LOCAL_RETENTION_DAYS="14"
#   RCLONE_REMOTE="r2:imsufoss-backups"

CONFIG_FILE="${BACKUP_CONFIG_FILE:-/etc/imsufoss/backup.env}"
if [[ -f "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi

: "${PG_CONTAINER:?PG_CONTAINER must be set in $CONFIG_FILE or environment}"
: "${PG_USER:?PG_USER must be set in $CONFIG_FILE or environment}"
: "${PG_DB:?PG_DB must be set in $CONFIG_FILE or environment}"
: "${RCLONE_REMOTE:?RCLONE_REMOTE must be set (e.g. r2:imsufoss-backups)}"

STORAGE_DIR="${STORAGE_DIR:-/data/imsufoss-storage}"
LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-/var/backups/imsufoss}"
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-14}"
LOCK_FILE="/var/lock/imsufoss-backup.lock"

mkdir -p "$LOCAL_BACKUP_DIR/database" "$(dirname "$LOCK_FILE")"
chmod 700 "$LOCAL_BACKUP_DIR" "$LOCAL_BACKUP_DIR/database"

# Prevent overlapping runs
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Backup already running; exiting." >&2
  exit 0
fi

TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
DATE_BUCKET="$(date -u +%Y-%m-%d)"
DUMP_PATH="$LOCAL_BACKUP_DIR/database/imsufoss_public_${TIMESTAMP}.dump"
SHA_PATH="${DUMP_PATH}.sha256"

echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Starting IMSUFOSS daily offsite backup..."

# 1. Dump public schema from isolated PostgreSQL 17 container
docker exec "$PG_CONTAINER" pg_dump \
  -U "$PG_USER" \
  -d "$PG_DB" \
  --schema=public \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges > "$DUMP_PATH"
chmod 600 "$DUMP_PATH"

# 2. Verify archive integrity via pg_restore --list
if [[ ! -s "$DUMP_PATH" ]]; then
  echo "Error: Generated database dump is empty!" >&2
  rm -f "$DUMP_PATH"
  exit 1
fi

TABLE_COUNT=$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$DUMP_PATH" | grep -c "TABLE DATA public " || true)
if [[ "$TABLE_COUNT" -lt 35 ]]; then
  echo "Error: Dump integrity check failed (found $TABLE_COUNT public tables, expected >= 35)." >&2
  exit 1
fi

sha256sum "$DUMP_PATH" > "$SHA_PATH"
chmod 600 "$SHA_PATH"
echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Database dump verified ($TABLE_COUNT tables, $(du -h "$DUMP_PATH" | cut -f1))."

# 3. Upload verified database dump & checksum to Cloudflare R2
rclone copy "$DUMP_PATH" "$RCLONE_REMOTE/database/$DATE_BUCKET/" --transfers 2
rclone copy "$SHA_PATH" "$RCLONE_REMOTE/database/$DATE_BUCKET/" --transfers 2
echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Database dump uploaded to $RCLONE_REMOTE/database/$DATE_BUCKET/."

# 4. Incremental sync of /data/imsufoss-storage to Cloudflare R2
#    Using --backup-dir preserves any modified/removed files safely in a dated archive folder.
if [[ ! -d "$STORAGE_DIR/published-articles" ]]; then
  echo "Error: Expected storage directory missing: $STORAGE_DIR/published-articles" >&2
  exit 1
fi

rclone sync "$STORAGE_DIR" "$RCLONE_REMOTE/storage" \
  --backup-dir "$RCLONE_REMOTE/storage-archive/$TIMESTAMP" \
  --fast-list \
  --checksum \
  --transfers 8 \
  --checkers 16 \
  --retries 3 \
  --low-level-retries 5 \
  --stats-one-line \
  --stats 30s
echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Storage incremental sync complete."

# 5. Prune local DB dumps older than LOCAL_RETENTION_DAYS (R2 retention managed via R2 Bucket Lifecycle Rule)
find "$LOCAL_BACKUP_DIR/database" -type f -name "imsufoss_public_*.dump*" -mtime +"$LOCAL_RETENTION_DAYS" -delete

echo "[$(date -u +'%Y-%m-%dT%H:%M:%SZ')] Daily offsite backup finished successfully."

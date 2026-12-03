#!/usr/bin/env bash
set -euo pipefail

# IMSUFOSS Phase 4 — Isolated PostgreSQL 17 Restore & Verification Script (Run on VPS)
# Restores a custom-format pg_dump (.dump) into a Coolify PostgreSQL 17 container
# without exposing PostgreSQL publicly or printing credentials.
#
# Required environment variables:
#   PG_CONTAINER   Docker container name/ID of the Coolify PostgreSQL 17 service
#   PG_USER        PostgreSQL username inside the container (e.g. postgres or imsufoss)
#   PG_DB          Target PostgreSQL database name inside the container
#   DUMP_FILE      Path to .dump file on the VPS host (e.g. /tmp/imsufoss_public_20261201_181314.dump)
#
# Usage:
#   PG_CONTAINER="<container>" PG_USER="postgres" PG_DB="imsufoss" \
#   DUMP_FILE="/tmp/imsufoss_public_20261201_181314.dump" \
#   bash scripts/vps/restore-db.sh

: "${PG_CONTAINER:?PG_CONTAINER is required}"
: "${PG_USER:?PG_USER is required}"
: "${PG_DB:?PG_DB is required}"
: "${DUMP_FILE:?DUMP_FILE is required}"

if [[ ! -f "$DUMP_FILE" ]]; then
  echo "Error: Dump file not found: $DUMP_FILE" >&2
  exit 1
fi

echo "=== 1. Verifying PostgreSQL container version ==="
PG_VERSION=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tAc "SELECT version();")
echo "Container PostgreSQL: $PG_VERSION"
if [[ "$PG_VERSION" != *"PostgreSQL 17."* ]]; then
  echo "Warning: Target container is not PostgreSQL 17.x. Aborting for safety." >&2
  exit 1
fi

echo "=== 2. Verifying archive TOC before restoring ==="
TABLE_COUNT=$(docker exec -i "$PG_CONTAINER" pg_restore --list < "$DUMP_FILE" | grep -c "TABLE DATA public " || true)
echo "Archive TABLE DATA public entries: $TABLE_COUNT"
if [[ "$TABLE_COUNT" -lt 35 ]]; then
  echo "Error: Expected at least 35 public tables in archive, found $TABLE_COUNT." >&2
  exit 1
fi

echo "=== 3. Restoring custom dump into $PG_DB (--clean --if-exists --no-owner --no-privileges --exit-on-error) ==="
docker exec -i "$PG_CONTAINER" pg_restore \
  -U "$PG_USER" \
  -d "$PG_DB" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --exit-on-error < "$DUMP_FILE"

echo "=== 4. Running ANALYZE and verifying restored record counts ==="
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -c '
  ANALYZE;
  SELECT
    (SELECT count(*) FROM public."User") AS users,
    (SELECT count(*) FROM public."Department") AS departments,
    (SELECT count(*) FROM public."Journal") AS journals,
    (SELECT count(*) FROM public."Volume") AS volumes,
    (SELECT count(*) FROM public."Issue") AS issues,
    (SELECT count(*) FROM public."Article") AS articles,
    (SELECT count(*) FROM public."ArticleAuthor") AS article_authors,
    (SELECT count(*) FROM public."StoredFile") AS stored_files,
    (SELECT count(*) FROM public."Submission") AS submissions,
    (SELECT count(*) FROM public."SubmissionRequest") AS requests,
    (SELECT count(*) FROM public."Announcement") AS announcements;
'

echo "=== 5. Checking referential integrity orphans ==="
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -c '
  SELECT
    (SELECT count(*) FROM public."ReviewRound" rr LEFT JOIN public."SubmissionVersion" sv ON rr."submissionVersionId" = sv.id WHERE sv.id IS NULL) AS orphaned_review_rounds,
    (SELECT count(*) FROM public."SubmissionVersion" sv LEFT JOIN public."Submission" s ON sv."submissionId" = s.id WHERE s.id IS NULL) AS orphaned_versions,
    (SELECT count(*) FROM public."ReviewAssignment" ra LEFT JOIN public."ReviewRound" rr ON ra."reviewRoundId" = rr.id WHERE rr.id IS NULL) AS orphaned_assignments;
'

echo "✅ Database restore and verification complete."
echo "Reminder: remove temporary dump file once verified: rm -f \"$DUMP_FILE\""

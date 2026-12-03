#!/usr/bin/env bash
set -euo pipefail

# IMSUFOSS Phase 4 — Staging & Pre-Cutover Verification Script
# Usage: bash scripts/vps/verify-staging.sh https://staging.imsufoss.com

BASE_URL="${1:-}"
if [[ -z "$BASE_URL" ]]; then
  echo "Usage: $0 <base-url>  (e.g. https://staging.imsufoss.com)" >&2
  exit 1
fi
BASE_URL="${BASE_URL%/}"
GOOGLEBOT_UA="Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

pass() { echo "  [PASS] $*"; }
fail() { echo "  [FAIL] $*" >&2; exit 1; }

echo "================================================================"
echo " IMSUFOSS VPS Staging & Google Scholar Verification"
echo " Target: $BASE_URL"
echo "================================================================"

# 1. Health Endpoint
echo "1. Checking /api/health..."
HEALTH_STATUS=$(curl -sS -o "$TMP_DIR/health.json" -w "%{http_code}" "$BASE_URL/api/health")
[[ "$HEALTH_STATUS" == "200" ]] || fail "/api/health returned HTTP $HEALTH_STATUS"
grep -q '"status":"ok"' "$TMP_DIR/health.json" || fail "/api/health body missing status ok"
pass "/api/health returned HTTP 200 OK"

# 2. robots.txt
echo "2. Checking /robots.txt..."
ROBOTS_STATUS=$(curl -sS -o "$TMP_DIR/robots.txt" -w "%{http_code}" "$BASE_URL/robots.txt")
[[ "$ROBOTS_STATUS" == "200" ]] || fail "/robots.txt returned HTTP $ROBOTS_STATUS"
grep -q "/api/articles/" "$TMP_DIR/robots.txt" || fail "/robots.txt missing Allow: /api/articles/"
grep -q "/api/media/" "$TMP_DIR/robots.txt" || fail "/robots.txt missing Allow: /api/media/"
grep -qi "Sitemap:" "$TMP_DIR/robots.txt" || fail "/robots.txt missing Sitemap directive"
pass "/robots.txt allows academic crawl paths and declares sitemap"

# 3. sitemap.xml
echo "3. Checking /sitemap.xml..."
SITEMAP_STATUS=$(curl -sS -o "$TMP_DIR/sitemap.xml" -w "%{http_code}" "$BASE_URL/sitemap.xml")
[[ "$SITEMAP_STATUS" == "200" ]] || fail "/sitemap.xml returned HTTP $SITEMAP_STATUS"
ISSUE_COUNT=$(grep -c '/issues/' "$TMP_DIR/sitemap.xml" || true)
ARTICLE_COUNT=$(grep -c '/articles/' "$TMP_DIR/sitemap.xml" || true)
[[ "$ISSUE_COUNT" -ge 1 ]] || fail "/sitemap.xml contains 0 issue TOC URLs"
[[ "$ARTICLE_COUNT" -ge 100 ]] || fail "/sitemap.xml contains too few article URLs ($ARTICLE_COUNT)"
pass "/sitemap.xml lists $ISSUE_COUNT issue TOC URLs and $ARTICLE_COUNT article URLs"

SAMPLE_SLUG=$(grep -oE '/articles/[^<]+' "$TMP_DIR/sitemap.xml" | sed -n '1p' | sed 's|^/articles/||')
SAMPLE_ISSUE_PATH=$(grep -oE '/journals/[^<]+/issues/[^<]+' "$TMP_DIR/sitemap.xml" | sed -n '1p')
[[ -n "$SAMPLE_SLUG" ]] || fail "Could not extract sample article slug from sitemap"
[[ -n "$SAMPLE_ISSUE_PATH" ]] || fail "Could not extract sample issue path from sitemap"

# 4. Article HTML, Google Scholar <head> tags, public Cache-Control, zero Set-Cookie
echo "4. Checking Google Scholar <head> metadata & cache headers on /articles/$SAMPLE_SLUG..."
ART_STATUS=$(curl -sS -D "$TMP_DIR/art.headers" -o "$TMP_DIR/art.html" -w "%{http_code}" \
  -A "$GOOGLEBOT_UA" "$BASE_URL/articles/$SAMPLE_SLUG")
[[ "$ART_STATUS" == "200" ]] || fail "/articles/$SAMPLE_SLUG returned HTTP $ART_STATUS"

if grep -qi '^set-cookie:' "$TMP_DIR/art.headers"; then
  fail "Public article page emitted Set-Cookie header"
fi
if grep -qi '^cache-control:.*no-store' "$TMP_DIR/art.headers"; then
  fail "Public article page emitted Cache-Control: no-store"
fi
pass "Article returned HTTP 200 with public cache headers and zero Set-Cookie"

node -e '
  const fs = require("node:fs");
  const html = fs.readFileSync(process.argv[1], "utf8");
  const headEnd = html.indexOf("</head>");
  if (headEnd === -1) { console.error("Missing </head>"); process.exit(1); }
  const head = html.slice(0, headEnd);
  const body = html.slice(headEnd);
  const tags = [
    "citation_title",
    "citation_author",
    "citation_publication_date",
    "citation_journal_title",
    "citation_publisher",
    "citation_volume",
    "citation_issue",
    "citation_abstract_html_url",
    "citation_pdf_url",
  ];
  for (const tag of tags) {
    if (!head.includes(`name="${tag}"`)) {
      console.error(`Missing ${tag} inside <head>`);
      process.exit(1);
    }
    if (body.includes(`name="${tag}"`)) {
      console.error(`${tag} was streamed into <body> instead of <head>`);
      process.exit(1);
    }
  }
' "$TMP_DIR/art.html"
pass "All required Highwire Press citation_* tags present statically in <head> (0 in <body>)"

# 5. Issue TOC SSR Page
echo "5. Checking Issue TOC SSR page ($SAMPLE_ISSUE_PATH)..."
ISSUE_STATUS=$(curl -sS -D "$TMP_DIR/issue.headers" -o "$TMP_DIR/issue.html" -w "%{http_code}" \
  -A "$GOOGLEBOT_UA" "$BASE_URL$SAMPLE_ISSUE_PATH")
[[ "$ISSUE_STATUS" == "200" ]] || fail "$SAMPLE_ISSUE_PATH returned HTTP $ISSUE_STATUS"
grep -q '/articles/' "$TMP_DIR/issue.html" || fail "Issue TOC page missing plain /articles/ links"
pass "Issue TOC page returned HTTP 200 with plain article links"

# 6. Direct PDF Delivery (HEAD 200, Range 206, %PDF- header, zero redirects)
PDF_URL="$BASE_URL/articles/$SAMPLE_SLUG/$SAMPLE_SLUG.pdf"
echo "6. Checking direct PDF delivery on $PDF_URL..."
HEAD_STATUS=$(curl -sS -I -D "$TMP_DIR/pdf.head" -o /dev/null -w "%{http_code}" "$PDF_URL")
[[ "$HEAD_STATUS" == "200" ]] || fail "PDF HEAD returned HTTP $HEAD_STATUS (expected 200, no redirect)"
grep -qi '^content-type:.*application/pdf' "$TMP_DIR/pdf.head" || fail "PDF HEAD missing Content-Type: application/pdf"
grep -qi '^accept-ranges:.*bytes' "$TMP_DIR/pdf.head" || fail "PDF HEAD missing Accept-Ranges: bytes"
grep -qi '^x-robots-tag:.*all' "$TMP_DIR/pdf.head" || fail "PDF HEAD missing X-Robots-Tag: all"
pass "PDF HEAD returned HTTP 200 (application/pdf, Accept-Ranges: bytes, X-Robots-Tag: all)"

RANGE_STATUS=$(curl -sS -D "$TMP_DIR/pdf.range.headers" -o "$TMP_DIR/pdf.range.bin" -w "%{http_code}" \
  -H "Range: bytes=0-15" "$PDF_URL")
[[ "$RANGE_STATUS" == "206" ]] || fail "PDF Range request returned HTTP $RANGE_STATUS (expected 206)"
MAGIC=$(head -c 5 "$TMP_DIR/pdf.range.bin")
[[ "$MAGIC" == "%PDF-" ]] || fail "PDF byte range did not start with %PDF- (got: $MAGIC)"
pass "PDF Range bytes=0-15 returned HTTP 206 starting with %PDF- (zero redirects)"

# 7. Public Local Media Route (/api/media/...)
echo "7. Checking /api/media/ cover image delivery..."
COVER_PATH=$(grep -oE '/api/media/[^"]+' "$TMP_DIR/art.html" | sed -n '1p' || true)
if [[ -n "$COVER_PATH" ]]; then
  MEDIA_STATUS=$(curl -sS -I -D "$TMP_DIR/media.head" -o /dev/null -w "%{http_code}" "$BASE_URL$COVER_PATH")
  [[ "$MEDIA_STATUS" == "200" ]] || fail "$COVER_PATH returned HTTP $MEDIA_STATUS"
  grep -qi '^cache-control:.*immutable' "$TMP_DIR/media.head" || fail "$COVER_PATH missing immutable Cache-Control"
  pass "$COVER_PATH returned HTTP 200 with immutable cache headers"
else
  echo "  [INFO] Sample article had no cover image; checking /api/media traversal guard..."
fi

TRAVERSAL_STATUS=$(curl -sS --path-as-is -o /dev/null -w "%{http_code}" "$BASE_URL/api/media/../academic-private/test.docx")
[[ "$TRAVERSAL_STATUS" == "400" || "$TRAVERSAL_STATUS" == "404" ]] || fail "Traversal guard returned unexpected HTTP $TRAVERSAL_STATUS"
pass "Path traversal guard rejected request with HTTP $TRAVERSAL_STATUS"

echo "================================================================"
echo " ALL VERIFICATION CHECKS PASSED"
echo "================================================================"

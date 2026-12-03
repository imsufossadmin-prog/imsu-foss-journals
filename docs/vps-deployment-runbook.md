# IMSUFOSS — Hetzner VPS & Coolify Deployment & Operations Runbook

> **Scope:** Phase 4 Migration from Vercel + Supabase DB/Storage to Hetzner VPS (Ubuntu 24.04 LTS + Docker + Coolify + PostgreSQL 17 + Local Persistent Storage `/data/imsufoss-storage`) with daily Cloudflare R2 offsite backups.  
> **Authentication:** Supabase Auth remains untouched and authoritative throughout this phase.  
> **Safety Rule:** Validate everything on `https://staging.imsufoss.com` before changing any production DNS record for `imsufoss.com`.

---

## Prerequisites & Inputs

| Item                               | Verified Artifact / Requirement                                                                                         |
| :--------------------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| **Target Server**                  | Hetzner Cloud VPS running **Ubuntu 24.04 LTS** (recommended >= 2 vCPU, 4 GB RAM, 40+ GB NVMe SSD)                       |
| **Database Backup**                | `~/imsufoss-backups/database/imsufoss_public_20261201_181314.dump` (866 KB, PG 17.12, verified 36 tables)               |
| **Storage Backup**                 | `~/imsufoss-backups/storage/` (1,081 files / 446.01 MB across `published-articles/` & `academic-private/`)              |
| **Master Checksums**               | `~/imsufoss-backups/manifests/MASTER_CHECKSUMS_20261201_181314.sha256`                                                  |
| **Helper Scripts**                 | `scripts/vps/restore-db.sh`, `scripts/vps/verify-staging.sh`, `scripts/vps/backup-offsite-r2.sh`                        |
| **DNS Subdomains (Staging/Admin)** | `coolify.imsufoss.com` (Coolify UI) and `staging.imsufoss.com` (staging app) — **do not alter apex `imsufoss.com` yet** |

---

## Step 1: Ubuntu 24.04 Hardening, Coolify Install & Dashboard Lockdown

### 1.1 Hetzner Cloud Firewall (Primary Perimeter — Essential with Docker)

> [!IMPORTANT]
> Docker modifies `iptables` directly and can bypass UFW on published container ports. Always enforce port lockdown at the **Hetzner Cloud Firewall** layer in addition to UFW.

In **Hetzner Cloud Console -> Firewalls**, attach a firewall to the VPS allowing **inbound only**:

- `TCP 22` (SSH — ideally restricted to your admin IP or VPN)
- `TCP 80` (HTTP — Let's Encrypt ACME + HTTPS redirect)
- `TCP 443` (HTTPS — Traefik ingress)
- **Do NOT open `5432` (PostgreSQL)** ever.
- **Avoid opening `8000` publicly** by using an SSH tunnel during initial setup (Step 1.3). If you temporarily open `8000` during bootstrap, remove that rule immediately in Step 1.4.

### 1.2 Base OS Hardening & Coolify v4 Installation

SSH into the Ubuntu 24.04 VPS as `root` (SSH key authentication only):

```bash
# 1. Update packages and enable basic firewall + fail2ban
apt-get update && apt-get upgrade -y
apt-get install -y ufw fail2ban curl rsync rclone ca-certificates gnupg

# 2. Configure UFW
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# 3. Disable SSH password auth (ensure your SSH key is already in ~/.ssh/authorized_keys!)
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
systemctl reload ssh

# 4. Install Coolify v4 (installs Docker Engine, Compose, Traefik proxy, and Coolify)
curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash
```

### 1.3 Lock Down Coolify Dashboard Behind Subdomain + SSL

1. In **Cloudflare DNS**, add an **A record** for `coolify.imsufoss.com` pointing to `<VPS_IP>` (**DNS only / grey cloud** first so Traefik's Let's Encrypt ACME HTTP-01 challenge succeeds cleanly; optionally enable orange cloud afterward with SSL/TLS mode **Full (Strict)**).
2. From your Mac, open a temporary SSH tunnel to complete initial setup without exposing port `8000`:
   ```bash
   ssh -N -L 8000:127.0.0.1:8000 root@<VPS_IP>
   ```
3. Browse to `http://127.0.0.1:8000`, create the Coolify admin account (strong unique password + enable 2FA immediately).
4. In Coolify UI, go to **Settings -> Configuration -> Instance's Domain** and set:
   ```text
   https://coolify.imsufoss.com
   ```
5. Click **Save**. Wait ~30 seconds for Traefik to provision the TLS certificate, then verify `https://coolify.imsufoss.com` loads over valid HTTPS.
6. Close the SSH tunnel (`Ctrl+C`).

### 1.4 Verify Raw Port 8000 Is Closed Externally

If you temporarily opened port `8000` on UFW or Hetzner Cloud Firewall, close it now:

```bash
# On VPS (if temporarily added)
ufw delete allow 8000/tcp 2>/dev/null || true
ufw status numbered
```

Also remove any temporary `TCP 8000` rule in **Hetzner Cloud Firewall**, then verify from your Mac that raw port `8000` is unreachable:

```bash
nc -zv -w 3 <VPS_IP> 8000   # Expected: timeout / connection refused
```

---

## Step 2: Provision Isolated PostgreSQL 17 in Coolify & Restore Backup

### 2.1 Create the PostgreSQL 17 Resource (Internal Docker Network Only)

1. In Coolify (`https://coolify.imsufoss.com`), create a project **`IMSUFOSS`** (environments: `staging`, `production` — or start in `production` with a staging domain until cutover).
2. Click **+ New Resource -> Database -> PostgreSQL**.
3. Configure:
   - **Image:** `postgres:17` _(exact major-version match for Supabase PG 17.6 and our PG 17.12 backup)_
   - **Database Name:** `imsufoss`
   - **Username:** `imsufoss` _(or `postgres`)_
   - **Publicly Available:** **OFF / Disabled** _(never bind port `5432` to the host)_
4. Click **Start** and copy the **Internal Postgres URL** (e.g. `postgresql://imsufoss:<generated-password>@<pg-container-name>:5432/imsufoss`) for Step 4.
5. Note the running Docker container name on the VPS:
   ```bash
   docker ps --filter "ancestor=postgres:17" --format "{{.Names}}"
   ```

### 2.2 Transfer and Restore the Verified Production Dump

From your Mac, securely copy the verified Phase 2 dump and helper script to the VPS:

```bash
scp ~/imsufoss-backups/database/imsufoss_public_20261201_181314.dump root@<VPS_IP>:/tmp/
scp scripts/vps/restore-db.sh root@<VPS_IP>:/tmp/
```

On the VPS, lock permissions and execute the restore + verification script:

```bash
chmod 600 /tmp/imsufoss_public_20261201_181314.dump

PG_CONTAINER="<pg-container-name-from-docker-ps>" \
PG_USER="imsufoss" \
PG_DB="imsufoss" \
DUMP_FILE="/tmp/imsufoss_public_20261201_181314.dump" \
bash /tmp/restore-db.sh
```

> [!NOTE]
> `scripts/vps/restore-db.sh` executes:
> `pg_restore -U "$PG_USER" -d "$PG_DB" --clean --if-exists --no-owner --no-privileges --exit-on-error`
> and automatically verifies PostgreSQL 17.x, TOC table count (>= 35), `ANALYZE`, record counts (**Users: 23, Journals: 10, Volumes: 12, Issues: 42, Articles: 922, ArticleAuthors: 2,257, StoredFiles: 967, Submissions: 7**), and **0** referential integrity orphans.

Once verified, remove the temporary dump from `/tmp`:

```bash
rm -f /tmp/imsufoss_public_20261201_181314.dump /tmp/restore-db.sh
```

---

## Step 3: Transfer Storage Files to Persistent Host Volume (`/data/imsufoss-storage`)

### 3.1 Create Host Storage Directories on VPS

```bash
mkdir -p /data/imsufoss-storage/published-articles /data/imsufoss-storage/academic-private
```

### 3.2 Rsync Exported Buckets from Mac to VPS

From your Mac (preserving exact bucket-relative object paths):

```bash
rsync -avz --progress --stats \
  ~/imsufoss-backups/storage/ \
  root@<VPS_IP>:/data/imsufoss-storage/
```

### 3.3 Verify Byte-for-Byte Integrity with Phase 2 SHA-256 Checksums

Copy only the storage lines of `MASTER_CHECKSUMS` to the VPS and verify all **1,081** files:

```bash
# From your Mac
grep '  storage/' ~/imsufoss-backups/manifests/MASTER_CHECKSUMS_20261201_181314.sha256 \
  | sed 's|  storage/|  |' \
  | ssh root@<VPS_IP> 'cd /data/imsufoss-storage && sha256sum -c --quiet && echo "✅ All 1,081 storage files verified (0 mismatches)"'
```

### 3.4 Set Ownership & Permissions for Non-Root `nextjs` Container User (`UID 1001`)

Our `Dockerfile` runs Next.js as non-root `nextjs:nodejs` (`UID 1001`, `GID 1001`). Set ownership and tight permissions on the host volume so the container can read/write uploads without root privileges:

```bash
# On VPS
chown -R 1001:1001 /data/imsufoss-storage
find /data/imsufoss-storage -type d -exec chmod 750 {} +
find /data/imsufoss-storage -type f -exec chmod 640 {} +

# Verify file counts and ownership
ls -ld /data/imsufoss-storage /data/imsufoss-storage/published-articles /data/imsufoss-storage/academic-private
find /data/imsufoss-storage -type f | wc -l   # Expected: 1081
```

---

## Step 4: Configure & Deploy IMSUFOSS in Coolify (Staging First)

### 4.1 Create the Application Resource in Coolify

1. In Coolify (`IMSUFOSS` project), click **+ New Resource -> Public/Private Git Repository** and connect the IMSUFOSS repo & branch containing Phase 3B commits.
2. **Build Pack:** Select **`Dockerfile`** (Dockerfile Location: `/Dockerfile`).
3. **Ports Exposes:** `3000`.
4. **Domain (Staging First — Do NOT set `imsufoss.com` yet):**
   - Add an **A record** in Cloudflare DNS for `staging.imsufoss.com` -> `<VPS_IP>` (DNS only initially for TLS issuance, or proxied with Full Strict).
   - Set Coolify Application **Domains** to: `https://staging.imsufoss.com`.

### 4.2 Environment Variables (Names Only — Enter Values in Coolify UI)

Mark all `NEXT_PUBLIC_*` variables as **Available at Buildtime & Runtime**; keep server-only secrets **Runtime only**:

| Variable Name                          | Scope           | Value Guidance                                                                                      |
| :------------------------------------- | :-------------- | :-------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                             | Runtime         | `production`                                                                                        |
| `NEXT_PUBLIC_APP_URL`                  | Build + Runtime | `https://staging.imsufoss.com` _(change to `https://imsufoss.com` at cutover)_                      |
| `DATABASE_URL`                         | Runtime         | Coolify internal PostgreSQL 17 URL from Step 2.1                                                    |
| `DATABASE_POOL_MAX`                    | Runtime         | `15` _(tuned for persistent Node process talking to local PG 17)_                                   |
| `STORAGE_DRIVER`                       | Runtime         | `local`                                                                                             |
| `LOCAL_STORAGE_ROOT`                   | Runtime         | `/data/imsufoss-storage`                                                                            |
| `NEXT_PUBLIC_SUPABASE_URL`             | Build + Runtime | Existing Supabase project URL _(Auth only — unchanged)_                                             |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Build + Runtime | Existing Supabase publishable key _(Auth only — unchanged)_                                         |
| `BREAK_GLASS_SUPERADMIN_EMAILS`        | Runtime         | Existing break-glass superadmin email list                                                          |
| `LEAD_SYSTEM_OWNER_EMAILS`             | Runtime         | Existing lead owner email list (if configured)                                                      |
| `CLOUDFLARE_ZONE_ID`                   | Runtime         | Existing Cloudflare Zone ID _(leave blank on staging if you don't want staging purging prod cache)_ |
| `CLOUDFLARE_API_TOKEN`                 | Runtime         | Existing Cloudflare Cache Purge token _(omit on staging)_                                           |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`         | Build + Runtime | Existing Web Push public key                                                                        |
| `VAPID_PRIVATE_KEY`                    | Runtime         | Existing Web Push private key                                                                       |
| `VAPID_SUBJECT`                        | Runtime         | Existing Web Push contact URI                                                                       |

> [!NOTE]
> `SUPABASE_SECRET_KEY` is **not required** at runtime when `STORAGE_DRIVER=local` (omitting it reduces blast radius on the VPS).

### 4.3 Persistent Volume Mount

In Coolify Application -> **Storages -> + Add -> Bind Mount**:

- **Name:** `imsufoss-storage`
- **Source Path (Host):** `/data/imsufoss-storage`
- **Destination Path (Container):** `/data/imsufoss-storage`

### 4.4 Reverse Proxy Max Body Size >= 50 MB (Traefik Labels in Coolify)

IMSUFOSS allows manuscript & proof uploads up to `25 MB` (`next.config.ts` `bodySizeLimit: "25mb"`). In Coolify Application -> **Configuration -> Advanced -> Custom Docker Labels** (or Traefik labels section), add a `50 MB` (`52428800` bytes) buffering middleware so Traefik never rejects legitimate manuscript uploads while protecting against oversized payloads:

```text
traefik.http.middlewares.imsufoss-body-limit.buffering.maxRequestBodyBytes=52428800
traefik.http.middlewares.imsufoss-body-limit.buffering.memRequestBodyBytes=5242880
```

Attach `imsufoss-body-limit` to the application's HTTPS router middlewares list in Coolify's auto-generated Traefik labels (e.g. `traefik.http.routers.<router-name>.middlewares=gzip,imsufoss-body-limit`).

### 4.5 Healthcheck Configuration

In Coolify Application -> **Healthcheck**:

- **Enabled:** `true`
- **Method:** `GET` | **Path:** `/api/health` | **Port:** `3000`
- **Interval:** `15s` | **Timeout:** `5s` | **Retries:** `5` | **Start Period:** `20s`

### 4.6 Deploy & Run Automated Staging Verification

1. Click **Deploy** in Coolify and confirm the build finishes cleanly and container status turns **Running (healthy)**.
2. From your Mac, run the automated verification suite against staging:
   ```bash
   bash scripts/vps/verify-staging.sh https://staging.imsufoss.com
   ```
   This verifies:
   - `/api/health` (`200 OK`)
   - `/robots.txt` (`Allow: /api/articles/`, `/api/media/`, `Sitemap:`)
   - `/sitemap.xml` (all published issue TOCs + articles)
   - Googlebot `<head>` check: all 9 required Highwire Press `citation_*` tags statically inside `<head>` (0 streamed into `<body>`), public `Cache-Control`, zero `Set-Cookie`
   - Issue TOC SSR page (`200 OK` with plain `/articles/` links)
   - Direct PDF delivery (`HEAD 200`, `Range: bytes=0-15` -> `206 Partial Content`, `%PDF-` header, `X-Robots-Tag: all`, zero redirects)
   - Local cover media delivery (`/api/media/...` -> `200 OK`, `immutable`) + path-traversal rejection (`400`/`404`)
3. **Manual Staging Smoke Checks (Before Any Production Cutover):**
   - Browse `/`, `/archives`, `/current-issue`, `/journals/ajsbs`, `/journals/njcp`, and an Issue TOC page on `https://staging.imsufoss.com` and verify cover images load from `/api/media/...`.
   - _(Optional auth test on staging)_ Temporarily add `https://staging.imsufoss.com/auth/callback` to Supabase Auth **Redirect URLs**, test Google login, upload a test draft manuscript (verify file lands under `/data/imsufoss-storage/academic-private/`), download it via the authenticated route, and delete the test draft. Remove the staging callback URL afterward.

---

## Step 5: Automated Daily Offsite Backups (Cloudflare R2) & One-Command Rollback

### 5.1 Configure Cloudflare R2 & `rclone` on the VPS

1. In **Cloudflare Dashboard -> R2 Object Storage**:
   - Create a private bucket named **`imsufoss-backups`**.
   - Under **Bucket Settings -> Lifecycle Rules**, add two retention rules:
     - Prefix `database/`: expire objects after **30 days** (keeps 30 daily verified PG 17 dumps).
     - Prefix `storage-archive/`: expire objects after **90 days** (soft-delete safety net for modified/removed files).
   - Create an **R2 API Token** with **Object Read & Write** scoped strictly to bucket `imsufoss-backups`.
2. On the VPS, configure `/root/.config/rclone/rclone.conf` (`chmod 600`):
   ```ini
   [r2]
   type = s3
   provider = Cloudflare
   access_key_id = <R2_ACCESS_KEY_ID>
   secret_access_key = <R2_SECRET_ACCESS_KEY>
   endpoint = https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com
   acl = private
   no_check_bucket = true
   ```
   Test connectivity (lists bucket without printing secrets):
   ```bash
   chmod 600 /root/.config/rclone/rclone.conf
   rclone lsd r2:imsufoss-backups
   ```

### 5.2 Install Backup Script & Schedule Daily Cron (`02:30 UTC`)

1. Copy `scripts/vps/backup-offsite-r2.sh` to `/opt/imsufoss/backup-offsite-r2.sh`:
   ```bash
   # From Mac
   ssh root@<VPS_IP> 'mkdir -p /opt/imsufoss /etc/imsufoss && chmod 700 /opt/imsufoss /etc/imsufoss'
   scp scripts/vps/backup-offsite-r2.sh root@<VPS_IP>:/opt/imsufoss/backup-offsite-r2.sh
   ssh root@<VPS_IP> 'chmod 700 /opt/imsufoss/backup-offsite-r2.sh'
   ```
2. Create `/etc/imsufoss/backup.env` (`chmod 600`) on the VPS:
   ```bash
   cat <<'EOF' > /etc/imsufoss/backup.env
   PG_CONTAINER="<coolify-postgres-17-container-name>"
   PG_USER="imsufoss"
   PG_DB="imsufoss"
   STORAGE_DIR="/data/imsufoss-storage"
   LOCAL_BACKUP_DIR="/var/backups/imsufoss"
   LOCAL_RETENTION_DAYS="14"
   RCLONE_REMOTE="r2:imsufoss-backups"
   EOF
   chmod 600 /etc/imsufoss/backup.env
   ```
3. Run a manual dry verification of the backup job first and verify artifacts in R2:
   ```bash
   /opt/imsufoss/backup-offsite-r2.sh
   rclone ls r2:imsufoss-backups/database/
   rclone size r2:imsufoss-backups/storage/
   ```
4. Register the daily cron job (`02:30 UTC` every day):
   ```bash
   (crontab -l 2>/dev/null; echo "30 2 * * * /opt/imsufoss/backup-offsite-r2.sh >> /var/log/imsufoss-backup.log 2>&1") | crontab -
   ```

---

### 5.3 Production Cutover Preview & One-Command Rollback Plan

> [!WARNING]
> **Do not execute cutover yet.** Keep Vercel and Supabase live and untouched during a **7–14 day soak window** after cutover (keep `.github/workflows/keep-alive.yml` pointing at the Vercel preview URL during the soak window so Supabase never auto-pauses).

#### Cutover Outline (Phase 4B — After Staging Approval)

1. Lower Cloudflare DNS TTL for `imsufoss.com` and `www.imsufoss.com` to `120s` (or Auto if proxied).
2. Run a final delta `pg_dump` + incremental `scripts/export-production-storage.ts` + `rsync` to capture any writes since December 1.
3. Update Coolify domain to `https://imsufoss.com` and `NEXT_PUBLIC_APP_URL=https://imsufoss.com`, redeploy, and re-run `scripts/vps/verify-staging.sh https://imsufoss.com`.
4. Switch Cloudflare DNS `imsufoss.com` to `<VPS_IP>` and purge Cloudflare zone cache.

#### One-Command Rollback Back to Vercel + Supabase (< 30 Seconds)

If any critical issue occurs after DNS cutover, roll `imsufoss.com` back to Vercel immediately using the Cloudflare DNS API (all credentials supplied via environment variables — never hardcoded) and purge edge cache:

```bash
# Required env vars in your local shell (record your pre-cutover Vercel target + Record ID beforehand):
#   CF_ZONE_ID, CF_API_TOKEN, CF_APEX_RECORD_ID, VERCEL_APEX_TARGET (e.g. "76.76.21.21" or CNAME target), CF_APEX_RECORD_TYPE ("A" or "CNAME")

curl -fsSX PUT "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/dns_records/${CF_APEX_RECORD_ID}" \
  -H "Authorization: Bearer ${CF_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data "{\"type\":\"${CF_APEX_RECORD_TYPE}\",\"name\":\"imsufoss.com\",\"content\":\"${VERCEL_APEX_TARGET}\",\"ttl\":120,\"proxied\":true}" \
&& curl -fsSX POST "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache" \
  -H "Authorization: Bearer ${CF_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data '{"purge_everything":true}'
```

**Post-Rollback Check:**

1. Verify `curl -sI https://imsufoss.com/api/health` returns `200 OK` from Vercel (`x-vercel-id` header present).
2. Because Vercel still uses `STORAGE_DRIVER=supabase` (default) and Supabase `DATABASE_URL`, the site is immediately operational with zero code rollback required.
3. If any new submissions or articles were created during the brief VPS window before rollback, export them from the VPS PostgreSQL 17 container and `/data/imsufoss-storage` before decommissioning the VPS deployment.

import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";

const UNSPECIFIED_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1";
}

function isUnspecifiedHostname(hostname: string): boolean {
  return UNSPECIFIED_HOSTS.has(hostname.trim().toLowerCase());
}

function firstHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first || null;
}

export function getApplicationUrl() {
  const configured =
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!configured) {
    throw new Error("BETTER_AUTH_URL or NEXT_PUBLIC_APP_URL is required.");
  }

  const url = new URL(configured);
  if (!(["http:", "https:"] as string[]).includes(url.protocol)) {
    throw new Error("Application URL must use HTTP or HTTPS.");
  }
  if (isUnspecifiedHostname(url.hostname)) {
    throw new Error("Application URL cannot use an unspecified host.");
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

function tryGetApplicationUrl(): URL | null {
  try {
    return getApplicationUrl();
  } catch {
    return null;
  }
}

/**
 * Resolves the canonical public origin for server-side redirects behind a reverse proxy
 * (e.g., Traefik / Coolify / Docker where `request.url` is `http://0.0.0.0:3000/...`).
 *
 * Resolution order:
 * 1. Validated `x-forwarded-proto` + `x-forwarded-host` (or `host`) when it matches the
 *    configured application host or local development (`localhost`/`127.0.0.1`), and is
 *    never `0.0.0.0` / `[::]`.
 * 2. Configured `BETTER_AUTH_URL` / `NEXT_PUBLIC_APP_URL` / `NEXT_PUBLIC_SITE_URL`.
 * 3. `request.url` origin only if it is not an unspecified bind address (`0.0.0.0` / `[::]`).
 */
export function resolvePublicOrigin(request?: Request): string {
  const configuredAppUrl = tryGetApplicationUrl();

  if (request) {
    const forwardedHost = firstHeaderValue(
      request.headers.get("x-forwarded-host"),
    );
    const hostHeader = firstHeaderValue(request.headers.get("host"));
    const candidateHost = forwardedHost ?? hostHeader;

    if (candidateHost) {
      const forwardedProto = firstHeaderValue(
        request.headers.get("x-forwarded-proto"),
      )?.toLowerCase();
      const candidateProto =
        forwardedProto === "http" || forwardedProto === "https"
          ? forwardedProto
          : candidateHost.startsWith("localhost") ||
              candidateHost.startsWith("127.0.0.1")
            ? "http"
            : "https";

      try {
        const parsed = new URL(`${candidateProto}://${candidateHost}`);
        if (!isUnspecifiedHostname(parsed.hostname)) {
          if (
            isLocalHostname(parsed.hostname) ||
            (configuredAppUrl && parsed.host === configuredAppUrl.host) ||
            !configuredAppUrl
          ) {
            return parsed.origin;
          }
        }
      } catch {
        // Fall through to configured application URL
      }
    }
  }

  if (configuredAppUrl) {
    return configuredAppUrl.origin;
  }

  if (request) {
    try {
      const parsed = new URL(request.url);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !isUnspecifiedHostname(parsed.hostname)
      ) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed request URL
    }
  }

  return "http://localhost:3000";
}

/**
 * Builds an absolute public redirect URL for a relative path (or already-absolute URL),
 * guaranteeing reverse-proxied Docker containers never redirect to `http://0.0.0.0:3000`.
 */
export function buildPublicRedirectUrl(path: string, request?: Request): URL {
  const origin = resolvePublicOrigin(request);
  return new URL(path, `${origin}/`);
}

/**
 * Returns the relative post-OAuth landing path (`/auth/callback` with optional
 * validated `?next=...`) that Better Auth redirects to after `/api/auth/callback/google`
 * finishes establishing the session cookie.
 */
export function getPostAuthCallbackPath(returnTo?: unknown): string {
  const safeReturn = getSafeLoginReturnPath(returnTo);
  if (!safeReturn) return "/auth/callback";
  const params = new URLSearchParams({ next: safeReturn });
  return `/auth/callback?${params.toString()}`;
}

export function getOAuthCallbackUrl(
  returnTo: unknown,
  originOverride?: string | null,
) {
  let base: URL;

  if (originOverride) {
    try {
      const parsed = new URL(originOverride);
      const isLocal = isLocalHostname(parsed.hostname);
      const appUrl = getApplicationUrl();
      const isConfiguredHost = parsed.host === appUrl.host;

      if (
        !isUnspecifiedHostname(parsed.hostname) &&
        (isLocal || isConfiguredHost) &&
        (parsed.protocol === "http:" || parsed.protocol === "https:")
      ) {
        parsed.pathname = "/";
        parsed.search = "";
        parsed.hash = "";
        base = parsed;
      } else {
        base = appUrl;
      }
    } catch {
      base = getApplicationUrl();
    }
  } else {
    base = getApplicationUrl();
  }

  const callback = new URL("/auth/callback", base);
  const safeReturn = getSafeLoginReturnPath(returnTo);
  if (safeReturn) callback.searchParams.set("next", safeReturn);
  return callback.toString();
}

import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";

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
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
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
      const isLocal =
        parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      const appUrl = getApplicationUrl();
      const isConfiguredHost = parsed.host === appUrl.host;

      if (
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

import { NextResponse, type NextRequest } from "next/server";

const AUTH_SESSION_PREFIXES = [
  "/admin",
  "/author",
  "/editor",
  "/workspaces",
  "/account",
  "/login",
  "/auth",
  "/unauthorized",
  "/submit",
  "/notifications",
  "/api/auth",
  "/api/author",
  "/api/admin",
  "/api/editor",
  "/api/requests",
  "/api/notifications",
] as const;

/**
 * Determines whether an incoming request belongs to an authenticated or auth-flow path.
 * Public crawlable routes (`/`, `/articles/*`, `/issues/*`, `/journals/*`, `/archives`,
 * `/current-issue`, `/announcements`, `/sitemap.xml`, `/robots.txt`, `/api/articles/*`,
 * `/api/issues/*`, `/api/media/*`, `/api/health`) MUST return `false` so Googlebot and
 * reverse proxies never receive `Set-Cookie` headers or auth overhead.
 */
export function isAuthSessionPath(pathname: string): boolean {
  const normalized = pathname.trim();
  return AUTH_SESSION_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export async function handleAuthProxy(request: NextRequest) {
  if (!isAuthSessionPath(request.nextUrl.pathname)) {
    return NextResponse.next();
  }

  // Better Auth sessions are verified server-side against PostgreSQL inside
  // route handlers and server components without issuing cookies in proxy middleware.
  return NextResponse.next({ request });
}

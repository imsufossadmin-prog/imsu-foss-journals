import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import {
  getSupabaseEnvironment,
  hasSupabaseEnvironment,
} from "@/lib/supabase/config";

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
  "/api/author",
  "/api/admin",
  "/api/editor",
  "/api/requests",
  "/api/notifications",
] as const;

/**
 * Determines whether an incoming request needs Supabase Auth session cookie refresh.
 * Public crawlable routes (`/`, `/articles/*`, `/journals/*`, `/archives`, `/current-issue`,
 * `/announcements`, `/sitemap.xml`, `/robots.txt`, `/api/articles/*`, `/api/issues/*`,
 * `/api/media/*`, `/api/health`) return `false` so crawlers and public readers avoid
 * unnecessary auth round-trips and receive clean public cache headers.
 */
export function shouldRefreshSupabaseSession(pathname: string): boolean {
  const normalized = pathname.trim();
  return AUTH_SESSION_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export async function updateSession(request: NextRequest) {
  if (!shouldRefreshSupabaseSession(request.nextUrl.pathname)) {
    return NextResponse.next();
  }

  if (!hasSupabaseEnvironment()) {
    return NextResponse.next({ request });
  }

  let response = NextResponse.next({ request });
  const { url, publishableKey } = getSupabaseEnvironment();
  const supabase = createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        cookiesToSet.forEach(({ name, value }) => {
          request.cookies.set(name, value);
        });
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
        Object.entries(headers).forEach(([name, value]) => {
          response.headers.set(name, value);
        });
      },
    },
  });

  await supabase.auth.getUser();

  return response;
}

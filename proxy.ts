import type { NextRequest } from "next/server";

import { handleAuthProxy } from "@/lib/auth/proxy";

export async function proxy(request: NextRequest) {
  return handleAuthProxy(request);
}

export const config = {
  matcher: [
    "/admin/:path*",
    "/author/:path*",
    "/editor/:path*",
    "/workspaces/:path*",
    "/account/:path*",
    "/login/:path*",
    "/auth/:path*",
    "/unauthorized/:path*",
    "/submit/:path*",
    "/notifications/:path*",
    "/api/auth/:path*",
    "/api/author/:path*",
    "/api/admin/:path*",
    "/api/editor/:path*",
    "/api/requests/:path*",
    "/api/notifications/:path*",
  ],
};

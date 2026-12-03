import type { NextRequest } from "next/server";

import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  return updateSession(request);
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
    "/api/author/:path*",
    "/api/admin/:path*",
    "/api/editor/:path*",
    "/api/requests/:path*",
    "/api/notifications/:path*",
  ],
};

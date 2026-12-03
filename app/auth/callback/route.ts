import { NextResponse, type NextRequest } from "next/server";

import { auth } from "@/lib/auth";
import { buildPublicRedirectUrl } from "@/lib/auth/oauth";
import { provisionAuthenticatedUser } from "@/lib/auth/provisioning";
import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";
import { getPostLoginDestination } from "@/lib/auth/workspaces";

function localRedirect(request: NextRequest, path: string) {
  return NextResponse.redirect(buildPublicRedirectUrl(path, request));
}

export async function GET(request: NextRequest) {
  const next = getSafeLoginReturnPath(request.nextUrl.searchParams.get("next"));

  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user?.id) {
      return localRedirect(request, "/login?error=google-sign-in-failed");
    }

    const user = await provisionAuthenticatedUser({
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
    });

    if (!user.isActive) {
      const signOutResponse = await auth.api.signOut({
        headers: request.headers,
        asResponse: true,
      });
      const redirectResponse = localRedirect(
        request,
        "/unauthorized?reason=inactive",
      );
      const setCookies = signOutResponse.headers.getSetCookie?.() ?? [];
      for (const cookie of setCookies) {
        redirectResponse.headers.append("set-cookie", cookie);
      }
      return redirectResponse;
    }

    return localRedirect(request, getPostLoginDestination(user, next));
  } catch {
    return localRedirect(request, "/login?error=google-sign-in-failed");
  }
}

"use client";

import { useState } from "react";

import { authClient } from "@/lib/auth-client";
import { getPostAuthCallbackPath } from "@/lib/auth/oauth";

function getErrorMessage(code?: string): string | null {
  if (!code) return null;
  if (code === "google-sign-in-not-configured") {
    return "Google sign-in is not configured on this environment yet.";
  }
  if (code === "account_not_linked") {
    return "We could not link your Google account automatically. Please contact an administrator.";
  }
  return "Google sign-in could not be completed right now. Please try again shortly.";
}

export function LoginForm({
  returnTo,
  oauthError,
  isGoogleConfigured = true,
}: {
  returnTo?: string;
  oauthError?: string;
  isGoogleConfigured?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);

  const errorMessage =
    clientError ??
    getErrorMessage(oauthError) ??
    (!isGoogleConfigured
      ? getErrorMessage("google-sign-in-not-configured")
      : null);

  async function handleGoogleSignIn() {
    if (pending) return;
    if (!isGoogleConfigured) {
      setClientError(getErrorMessage("google-sign-in-not-configured"));
      return;
    }

    setPending(true);
    setClientError(null);

    try {
      const callbackURL = getPostAuthCallbackPath(returnTo);
      const errorCallbackURL = returnTo
        ? `/login?error=google-sign-in-failed&next=${encodeURIComponent(returnTo)}`
        : "/login?error=google-sign-in-failed";

      const result = await authClient.signIn.social({
        provider: "google",
        callbackURL,
        errorCallbackURL,
      });

      if (result?.error) {
        setClientError(
          result.error.message ||
            "Google sign-in is unavailable right now. Please try again shortly.",
        );
        setPending(false);
      }
    } catch {
      setClientError(
        "Google sign-in is unavailable right now. Please try again shortly.",
      );
      setPending(false);
    }
  }

  return (
    <div className="mt-9">
      <button
        type="button"
        onClick={handleGoogleSignIn}
        disabled={pending || !isGoogleConfigured}
        className="button-primary relative flex w-full items-center justify-center gap-3 disabled:cursor-wait disabled:opacity-75"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5">
          <path
            fill="#4285F4"
            d="M21.6 12.2c0-.7-.1-1.5-.2-2.2H12v4.3h5.4a4.6 4.6 0 0 1-2 3v2.8h3.3c1.9-1.8 2.9-4.4 2.9-7.9Z"
          />
          <path
            fill="#34A853"
            d="M12 22c2.7 0 5-.9 6.7-2.4l-3.3-2.8c-.9.6-2.1 1-3.4 1a5.9 5.9 0 0 1-5.5-4.1H3.1v2.9A10 10 0 0 0 12 22Z"
          />
          <path
            fill="#FBBC05"
            d="M6.5 13.7a6 6 0 0 1 0-3.8V7H3.1a10 10 0 0 0 0 9.6l3.4-2.9Z"
          />
          <path
            fill="#EA4335"
            d="M12 5.8c1.5 0 2.8.5 3.8 1.5l2.9-2.8A9.7 9.7 0 0 0 3.1 7l3.4 2.9A5.9 5.9 0 0 1 12 5.8Z"
          />
        </svg>
        <span>{pending ? "Opening Google…" : "Continue with Google"}</span>
      </button>

      <div aria-live="polite" className="min-h-12 pt-3">
        {errorMessage ? (
          <p
            role="alert"
            className="rounded-[var(--radius-md)] border border-[color:var(--color-danger-border)] bg-[color:var(--color-danger-surface)] px-3.5 py-3 text-xs leading-5 font-medium text-[color:var(--color-danger)]"
          >
            {errorMessage}
          </p>
        ) : null}
      </div>
    </div>
  );
}

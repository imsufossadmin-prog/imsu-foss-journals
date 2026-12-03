import "server-only";

import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";

import { ensureUserRolesForAuthIdentity } from "@/lib/auth/provisioning";
import { prisma } from "@/lib/db/prisma";

function resolveAuthBaseUrl(): string {
  const candidates = [
    process.env.BETTER_AUTH_URL,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
  ];

  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.origin;
      }
    } catch {
      // Ignore invalid URL candidate
    }
  }

  return "http://localhost:3000";
}

function resolveTrustedOrigins(): string[] {
  const origins = new Set<string>([resolveAuthBaseUrl()]);
  for (const raw of [
    process.env.BETTER_AUTH_URL,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
  ]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === "http:" || url.protocol === "https:") {
        origins.add(url.origin);
      }
    } catch {
      // Ignore invalid URL candidate
    }
  }
  return [...origins];
}

export function isGoogleAuthConfigured(): boolean {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() &&
    process.env.GOOGLE_CLIENT_SECRET?.trim() &&
    process.env.BETTER_AUTH_SECRET?.trim(),
  );
}

function resolveAuthSecret(): string | undefined {
  const configured = process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  if (
    process.env.NODE_ENV !== "production" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return "imsufoss-build-or-dev-only-secret-never-used-at-runtime-0000";
  }
  return undefined;
}

const baseURL = resolveAuthBaseUrl();

export const auth = betterAuth({
  appName: "IMSU FOSS Journals",
  baseURL,
  basePath: "/api/auth",
  secret: resolveAuthSecret(),
  trustedOrigins: resolveTrustedOrigins(),
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
  emailAndPassword: {
    enabled: false,
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID?.trim() || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || "",
      prompt: "select_account",
    },
  },
  user: {
    fields: {
      name: "displayName",
    },
    additionalFields: {
      isActive: {
        type: "boolean",
        required: false,
        defaultValue: true,
        input: false,
      },
      institution: {
        type: "string",
        required: false,
        input: false,
      },
      department: {
        type: "string",
        required: false,
        input: false,
      },
    },
  },
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ["google"],
      allowDifferentEmails: false,
      updateUserInfoOnLink: false,
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh session expiry at most once per 24h
  },
  advanced: {
    database: {
      generateId: "uuid",
    },
    useSecureCookies: baseURL.startsWith("https://"),
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const normalizedEmail = user.email.trim().toLowerCase();
          const fallbackName =
            normalizedEmail.split("@")[0]?.replace(/[._-]+/g, " ") || "Author";
          const displayName = (user.name?.trim() || fallbackName).slice(0, 160);
          return {
            data: {
              ...user,
              email: normalizedEmail,
              name: displayName,
            },
          };
        },
        after: async (user) => {
          await ensureUserRolesForAuthIdentity({
            userId: user.id,
            email: user.email,
          });
        },
      },
    },
    account: {
      create: {
        after: async (account) => {
          const existing = await prisma.user.findUnique({
            where: { id: account.userId },
            select: { id: true, email: true },
          });
          if (existing) {
            await ensureUserRolesForAuthIdentity({
              userId: existing.id,
              email: existing.email,
            });
          }
        },
      },
    },
  },
  plugins: [nextCookies()],
});

import "server-only";

import type { Prisma } from "@prisma/client";

const provisionedUserInclude = {
  globalRoles: true,
  journalRoles: {
    include: {
      journal: {
        select: {
          id: true,
          slug: true,
          name: true,
          shortName: true,
          isActive: true,
          department: {
            select: { id: true, slug: true, name: true, isActive: true },
          },
        },
      },
    },
  },
} as const;

export type TrustedAuthIdentity = {
  id: string;
  email?: string | null;
  name?: string | null;
  displayName?: string | null;
  user_metadata?: {
    full_name?: unknown;
    name?: unknown;
    [key: string]: unknown;
  };
};

export type AuthorProfileInput = {
  id: string;
  email: string;
  displayName: string;
};

export type ProvisionedApplicationUser = Prisma.UserGetPayload<{
  include: typeof provisionedUserInclude;
}>;

export type AuthorProvisioningStore = {
  ensureAuthorProfile(
    input: AuthorProfileInput,
  ): Promise<ProvisionedApplicationUser>;
};

function trustedDisplayName(identity: TrustedAuthIdentity, email: string) {
  const metadataName = [
    identity.displayName,
    identity.name,
    identity.user_metadata?.full_name,
    identity.user_metadata?.name,
  ].find((value) => typeof value === "string" && value.trim());
  const fallback = email.split("@")[0]?.replace(/[._-]+/g, " ") || "Author";

  return String(metadataName ?? fallback)
    .trim()
    .slice(0, 160);
}

export function getAuthorProfileInput(identity: TrustedAuthIdentity) {
  const email = identity.email?.trim().toLowerCase();
  if (!email) throw new Error("The authenticated Google account has no email.");

  return {
    id: identity.id,
    email,
    displayName: trustedDisplayName(identity, email),
  };
}

const DEFAULT_SUPERADMIN_EMAILS = [
  "imsufossadmin@gmail.com",
  "martinzkiziztto@gmail.com",
  "martinzkizitto@gmail.com",
];

export function getBreakGlassSuperAdminEmails(): Set<string> {
  const raw = process.env.BREAK_GLASS_SUPERADMIN_EMAILS ?? "";
  const envEmails = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  return new Set([...DEFAULT_SUPERADMIN_EMAILS, ...envEmails]);
}

export function isBreakGlassSuperAdminEmail(
  email: string | null | undefined,
): boolean {
  if (!email) return false;
  return getBreakGlassSuperAdminEmails().has(email.trim().toLowerCase());
}

/**
 * Ensures an already-persisted User row has the baseline AUTHOR role
 * (and SUPER_ADMIN if listed as a break-glass superadmin email) without
 * altering existing JournalRoleAssignment or UserGlobalRole records.
 */
export async function ensureUserRolesForAuthIdentity(input: {
  userId: string;
  email?: string | null;
}) {
  const { prisma } = await import("@/lib/db/prisma");
  const isBreakGlass = isBreakGlassSuperAdminEmail(input.email);

  await prisma.userGlobalRole.upsert({
    where: { userId_role: { userId: input.userId, role: "AUTHOR" } },
    update: {},
    create: { userId: input.userId, role: "AUTHOR" },
  });

  if (isBreakGlass) {
    await prisma.user.update({
      where: { id: input.userId },
      data: { isActive: true },
    });

    await prisma.userGlobalRole.upsert({
      where: { userId_role: { userId: input.userId, role: "SUPER_ADMIN" } },
      update: {},
      create: { userId: input.userId, role: "SUPER_ADMIN" },
    });
  }
}

const prismaAuthorProvisioningStore: AuthorProvisioningStore = {
  async ensureAuthorProfile(input) {
    const { prisma } = await import("@/lib/db/prisma");
    const isBreakGlass = isBreakGlassSuperAdminEmail(input.email);

    // Match by primary UUID first; if not found, check existing email so
    // pre-existing users never fail on unique email or get duplicated.
    const existingById = await prisma.user.findUnique({
      where: { id: input.id },
      select: { id: true },
    });

    let resolvedUserId = input.id;

    if (existingById) {
      await prisma.user.update({
        where: { id: input.id },
        data: {
          email: input.email,
          emailVerified: true,
          ...(isBreakGlass ? { isActive: true } : {}),
        },
      });
    } else {
      const existingByEmail = await prisma.user.findUnique({
        where: { email: input.email },
        select: { id: true },
      });

      if (existingByEmail) {
        resolvedUserId = existingByEmail.id;
        await prisma.user.update({
          where: { id: resolvedUserId },
          data: {
            emailVerified: true,
            ...(isBreakGlass ? { isActive: true } : {}),
          },
        });
      } else {
        await prisma.user.create({
          data: {
            id: input.id,
            email: input.email,
            displayName: input.displayName,
            emailVerified: true,
            isActive: true,
          },
        });
      }
    }

    await ensureUserRolesForAuthIdentity({
      userId: resolvedUserId,
      email: input.email,
    });

    return prisma.user.findUniqueOrThrow({
      where: { id: resolvedUserId },
      include: provisionedUserInclude,
    });
  },
};

export function provisionAuthenticatedUser(
  identity: TrustedAuthIdentity,
  store: AuthorProvisioningStore = prismaAuthorProvisioningStore,
) {
  return store.ensureAuthorProfile(getAuthorProfileInput(identity));
}

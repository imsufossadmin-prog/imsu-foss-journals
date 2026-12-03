import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { handleOAuthUserInfo } from "better-auth/oauth2";

import { GET as authCallbackGet } from "@/app/auth/callback/route";
import { auth } from "@/lib/auth";
import {
  buildPublicRedirectUrl,
  getPostAuthCallbackPath,
  resolvePublicOrigin,
} from "@/lib/auth/oauth";
import {
  provisionAuthenticatedUser,
  type AuthorProfileInput,
  type AuthorProvisioningStore,
  type ProvisionedApplicationUser,
} from "@/lib/auth/provisioning";
import { handleAuthProxy, isAuthSessionPath } from "@/lib/auth/proxy";
import { config as proxyConfig } from "@/proxy";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("Better Auth Migration (Google Sign-In Only)", () => {
  describe("Server Configuration Invariants", () => {
    it("enforces Google OAuth only (email/password disabled) with UUID IDs and displayName mapping", () => {
      assert.equal(auth.options.emailAndPassword?.enabled, false);
      assert.ok(auth.options.socialProviders?.google);
      assert.equal(auth.options.basePath, "/api/auth");
      assert.equal(auth.options.user?.fields?.name, "displayName");
      assert.equal(auth.options.advanced?.database?.generateId, "uuid");
      assert.equal(auth.options.account?.accountLinking?.enabled, true);
      assert.deepEqual(auth.options.account?.accountLinking?.trustedProviders, [
        "google",
      ]);
      assert.equal(
        auth.options.account?.accountLinking?.allowDifferentEmails,
        false,
      );
      assert.equal(
        auth.options.account?.accountLinking?.updateUserInfoOnLink,
        false,
      );
    });

    it("sanitizes post-OAuth callback paths and blocks open redirects", () => {
      assert.equal(getPostAuthCallbackPath(), "/auth/callback");
      assert.equal(
        getPostAuthCallbackPath("/author/submissions/new"),
        "/auth/callback?next=%2Fauthor%2Fsubmissions%2Fnew",
      );
      assert.equal(
        getPostAuthCallbackPath("/author/requests/new"),
        "/auth/callback?next=%2Fauthor%2Frequests%2Fnew",
      );
      assert.equal(
        getPostAuthCallbackPath("https://evil.example/phish"),
        "/auth/callback",
      );
      assert.equal(
        getPostAuthCallbackPath("//evil.example/phish"),
        "/auth/callback",
      );
    });
  });

  describe("Existing User Linking & Role Preservation", () => {
    it("links first-time Google OAuth login directly onto an existing migrated User UUID without creating duplicates", async () => {
      const existingUserId = "67744985-cfc4-4954-942f-48d08e644999";
      const existingDisplayName = "Prof. Adaeze Okafor";
      const existingEmail = "imsufossadmin@gmail.com";

      const db = {
        user: [
          {
            id: existingUserId,
            email: existingEmail,
            displayName: existingDisplayName,
            emailVerified: true,
            image: null,
            isActive: true,
            createdAt: new Date("2026-08-21T22:24:19.000Z"),
            updatedAt: new Date("2026-08-21T22:24:19.000Z"),
          },
        ],
        session: [] as Record<string, unknown>[],
        account: [] as Record<string, unknown>[],
        verification: [] as Record<string, unknown>[],
      };

      const testAuth = betterAuth({
        baseURL: "https://staging.imsufoss.com",
        secret: "test-secret-for-linking-verification-32-bytes",
        database: memoryAdapter(db),
        emailAndPassword: { enabled: false },
        socialProviders: {
          google: {
            clientId: "test-google-client-id",
            clientSecret: "test-google-client-secret",
          },
        },
        user: {
          fields: {
            name: "displayName",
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
        advanced: {
          database: {
            generateId: "uuid",
          },
        },
      });

      const ctx = await testAuth.$context;
      const result = await handleOAuthUserInfo(
        {
          context: ctx,
          headers: new Headers(),
          setCookie: () => {},
          getCookie: () => undefined,
        } as unknown as Parameters<typeof handleOAuthUserInfo>[0],
        {
          userInfo: {
            id: "google-sub-103064966742637586961",
            email: "IMSUFOSSADMIN@gmail.com",
            name: "Different Google Name",
            emailVerified: true,
            image: "https://lh3.googleusercontent.com/avatar.png",
          },
          account: {
            providerId: "google",
            accountId: "google-sub-103064966742637586961",
            accessToken: "mock-access-token",
          },
        },
      );

      assert.equal(result.error, null);
      assert.equal(result.isRegister, false);
      assert.equal(result.data?.user.id, existingUserId);
      assert.equal(db.user.length, 1, "Must not create a duplicate User row");
      assert.equal(
        db.user[0].displayName,
        existingDisplayName,
        "Must preserve curated existing User.displayName on link",
      );
      assert.equal(db.account.length, 1);
      assert.equal(db.account[0].userId, existingUserId);
      assert.equal(db.account[0].providerId, "google");
      assert.equal(db.account[0].accountId, "google-sub-103064966742637586961");

      // Brand-new Google user creates a valid UUID User row
      const newUserResult = await handleOAuthUserInfo(
        {
          context: ctx,
          headers: new Headers(),
          setCookie: () => {},
          getCookie: () => undefined,
        } as unknown as Parameters<typeof handleOAuthUserInfo>[0],
        {
          userInfo: {
            id: "google-sub-new-author-999",
            email: "fresh.author@imsu.edu.ng",
            name: "Dr. Fresh Author",
            emailVerified: true,
          },
          account: {
            providerId: "google",
            accountId: "google-sub-new-author-999",
            accessToken: "mock-access-token-2",
          },
        },
      );

      assert.equal(newUserResult.error, null);
      assert.equal(newUserResult.isRegister, true);
      assert.ok(UUID_RE.test(newUserResult.data?.user.id ?? ""));
      assert.equal(db.user.length, 2);
      assert.equal(db.user[1].displayName, "Dr. Fresh Author");
      assert.equal(db.account.length, 2);
      assert.equal(db.account[1].userId, newUserResult.data?.user.id);
    });

    it("preserves existing SUPER_ADMIN and JOURNAL_ADMIN roles when provisioning an existing user", async () => {
      const existingId = "f04e6d7f-aa51-4c61-b49f-b90c88fb7687";
      const existingGlobalRoles = new Set(["AUTHOR", "SUPER_ADMIN"]);
      const existingJournalRoles = [
        {
          id: "jr-1",
          userId: existingId,
          journalId: "j-ajsbs",
          role: "JOURNAL_ADMIN" as const,
          createdAt: new Date(),
          journal: {
            id: "j-ajsbs",
            slug: "ajsbs",
            name: "AJSBS",
            shortName: "AJSBS",
            isActive: true,
            department: {
              id: "dept-psych",
              slug: "psychology",
              name: "Psychology",
              isActive: true,
            },
          },
        },
      ];

      const store: AuthorProvisioningStore = {
        async ensureAuthorProfile(input: AuthorProfileInput) {
          existingGlobalRoles.add("AUTHOR");
          return {
            id: input.id,
            email: input.email,
            displayName: "Richards Ebeh",
            emailVerified: true,
            image: null,
            isActive: true,
            institution: "IMSU",
            department: "Psychology",
            createdAt: new Date(),
            updatedAt: new Date(),
            globalRoles: [...existingGlobalRoles].map((role) => ({
              id: role,
              userId: input.id,
              role: role as "AUTHOR" | "SUPER_ADMIN",
              createdAt: new Date(),
            })),
            journalRoles: existingJournalRoles,
          } as ProvisionedApplicationUser;
        },
      };

      const user = await provisionAuthenticatedUser(
        {
          id: existingId,
          email: "richebeh@gmail.com",
          name: "Richards Ebeh",
        },
        store,
      );

      assert.equal(user.id, existingId);
      assert.deepEqual(user.globalRoles.map((r) => r.role).sort(), [
        "AUTHOR",
        "SUPER_ADMIN",
      ]);
      assert.equal(user.journalRoles.length, 1);
      assert.equal(user.journalRoles[0].role, "JOURNAL_ADMIN");
      assert.equal(user.journalRoles[0].journal.slug, "ajsbs");
    });
  });

  describe("Zero Auth Cookies on Public Crawlable Routes", () => {
    const publicCrawlablePaths = [
      "/",
      "/articles/ajsbs-v16-i6-1-sample",
      "/articles/ajsbs-v16-i6-1-sample/ajsbs-v16-i6-1-sample.pdf",
      "/issues/issue-123",
      "/journals/ajsbs",
      "/journals/ajsbs/issues/issue-123",
      "/archives",
      "/current-issue",
      "/api/media/published-covers/ajsbs/v16-i6/cover.jpg",
      "/api/articles/sample/pdf",
      "/sitemap.xml",
      "/robots.txt",
      "/api/health",
    ];

    it("never classifies public crawlable routes as auth paths and emits zero Set-Cookie headers", async () => {
      for (const path of publicCrawlablePaths) {
        assert.equal(
          isAuthSessionPath(path),
          false,
          `Public route ${path} must not be classified as an auth session path`,
        );

        const req = new NextRequest(`https://staging.imsufoss.com${path}`, {
          headers: {
            "user-agent":
              "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          },
        });
        const res = await handleAuthProxy(req);
        assert.equal(
          res.headers.get("set-cookie"),
          null,
          `Public route ${path} must emit zero Set-Cookie headers`,
        );
      }
    });

    it("proxy matcher excludes all public crawlable prefixes", () => {
      const matchers = proxyConfig.matcher;
      for (const forbidden of [
        "/articles",
        "/issues",
        "/journals",
        "/api/media",
        "/sitemap",
        "/robots",
      ]) {
        assert.equal(
          matchers.some((m) => m.startsWith(forbidden)),
          false,
          `proxy matcher must not intercept ${forbidden}`,
        );
      }
    });
  });

  describe("Reverse-Proxy Public Origin Redirects (Never 0.0.0.0:3000)", () => {
    it("redirects to https://staging.imsufoss.com/admin when Docker sees request.url as http://0.0.0.0:3000", () => {
      const prevBetterAuthUrl = process.env.BETTER_AUTH_URL;
      const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
      try {
        process.env.BETTER_AUTH_URL = "https://staging.imsufoss.com";
        process.env.NEXT_PUBLIC_APP_URL = "https://staging.imsufoss.com";

        // 1. With Traefik x-forwarded-* headers over Docker 0.0.0.0:3000 request URL
        const proxiedReq = new NextRequest(
          "http://0.0.0.0:3000/auth/callback",
          {
            headers: {
              host: "0.0.0.0:3000",
              "x-forwarded-proto": "https",
              "x-forwarded-host": "staging.imsufoss.com",
            },
          },
        );
        assert.equal(
          resolvePublicOrigin(proxiedReq),
          "https://staging.imsufoss.com",
        );
        assert.equal(
          buildPublicRedirectUrl("/admin", proxiedReq).toString(),
          "https://staging.imsufoss.com/admin",
        );

        // 2. Without forwarded headers (only 0.0.0.0:3000 host) falls back to BETTER_AUTH_URL
        const bareDockerReq = new NextRequest(
          "http://0.0.0.0:3000/auth/callback",
          {
            headers: { host: "0.0.0.0:3000" },
          },
        );
        assert.equal(
          buildPublicRedirectUrl("/admin", bareDockerReq).toString(),
          "https://staging.imsufoss.com/admin",
        );

        // 3. Rejects spoofed untrusted x-forwarded-host
        const spoofedReq = new NextRequest(
          "http://0.0.0.0:3000/auth/callback",
          {
            headers: {
              "x-forwarded-proto": "https",
              "x-forwarded-host": "evil.example",
            },
          },
        );
        assert.equal(
          buildPublicRedirectUrl("/admin", spoofedReq).toString(),
          "https://staging.imsufoss.com/admin",
        );

        // 4. Local development localhost request preserves localhost origin
        const localReq = new NextRequest("http://0.0.0.0:3000/auth/callback", {
          headers: {
            host: "localhost:3000",
            "x-forwarded-proto": "http",
          },
        });
        assert.equal(
          buildPublicRedirectUrl("/admin", localReq).toString(),
          "http://localhost:3000/admin",
        );
      } finally {
        if (prevBetterAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevBetterAuthUrl;
        if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
      }
    });

    it("/auth/callback route handler never emits 0.0.0.0:3000 in its Location header", async () => {
      const prevBetterAuthUrl = process.env.BETTER_AUTH_URL;
      const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
      try {
        process.env.BETTER_AUTH_URL = "https://staging.imsufoss.com";
        process.env.NEXT_PUBLIC_APP_URL = "https://staging.imsufoss.com";

        const req = new NextRequest("http://0.0.0.0:3000/auth/callback", {
          headers: {
            host: "0.0.0.0:3000",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "staging.imsufoss.com",
          },
        });

        const res = await authCallbackGet(req);
        const location = res.headers.get("location") ?? "";
        assert.ok(
          location.startsWith("https://staging.imsufoss.com/"),
          `Expected public staging origin in Location header, got: ${location}`,
        );
        assert.equal(location.includes("0.0.0.0"), false);
      } finally {
        if (prevBetterAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevBetterAuthUrl;
        if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
      }
    });
  });
});

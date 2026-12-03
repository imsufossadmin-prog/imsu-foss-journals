import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://imsufoss.com";

  return {
    rules: [
      {
        userAgent: "*",
        allow: [
          "/",
          "/about",
          "/editorial-board",
          "/current-issue",
          "/archives",
          "/journals/",
          "/articles/",
          "/announcements/",
          "/submit",
          "/submissions",
          "/apply-reviewer",
          "/contact",
          "/api/articles/", // Allows Google Scholar & public academic crawlers to stream PDFs
          "/api/issues/", // Allows crawling of public TOC files
          "/api/media/", // Allows crawling of public cover images & posters
        ],
        disallow: [
          "/admin",
          "/author",
          "/editor",
          "/workspaces",
          "/account",
          "/login",
          "/unauthorized",
          "/auth/",
          "/api/",
        ],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}

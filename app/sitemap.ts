import type { MetadataRoute } from "next";
import {
  getFeaturedCombos,
  examNameToSlug,
  slugify,
} from "@/lib/catalog";
import {
  getSyllabusExamSlugs,
  getSyllabusSubjects,
  getSyllabusTopicRoutes,
} from "@/lib/syllabus";
import { listPublishedSlugs } from "@/lib/blogStore";
import { SITE_URL } from "@/lib/site";

/**
 * The sitemap reads the published blog posts, so it is cached and refreshed the
 * same way the blog pages are: `POST /api/admin/blog` calls
 * `revalidatePath("/sitemap.xml")` on every publish, rename and hide. The window
 * below is only a backstop for edits made outside the API.
 */
export const revalidate = 300;

/**
 * Sitemap.
 *
 * The syllabus tree adds ~1,260 URLs (index + 2 exam boards + 86 subjects + 1,171
 * topics) on top of the existing routes. Topic entries come last on purpose: they
 * are the long-tail pages, so the index and subject URLs still get crawled first
 * if a consumer truncates a long sitemap.
 *
 * Blog posts sit with the static routes rather than at the tail — they are few,
 * they change often, and they are the pages a search engine most wants to re-read.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date();

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: SITE_URL, lastModified: now, changeFrequency: "weekly", priority: 1 },
    { url: `${SITE_URL}/cbt`, lastModified: now, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/practice`, lastModified: now, changeFrequency: "weekly", priority: 0.8 },
    { url: `${SITE_URL}/syllabus`, lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${SITE_URL}/blog`, lastModified: now, changeFrequency: "weekly", priority: 0.8 },
    { url: `${SITE_URL}/contact`, lastModified: now, changeFrequency: "monthly", priority: 0.5 },
    { url: `${SITE_URL}/profile`, lastModified: now, changeFrequency: "weekly", priority: 0.6 },
  ];

  // A database hiccup returns an empty list rather than throwing: a sitemap that
  // is missing its newest posts is a smaller problem than a 500 on /sitemap.xml.
  const blogRoutes: MetadataRoute.Sitemap = (await listPublishedSlugs()).map(
    (post) => ({
      url: `${SITE_URL}/blog/${post.slug}`,
      lastModified: post.updatedAt ? new Date(post.updatedAt) : now,
      changeFrequency: "monthly" as const,
      priority: 0.7,
    }),
  );

  const questionRoutes: MetadataRoute.Sitemap = getFeaturedCombos().map((c) => ({
    url: `${SITE_URL}/${examNameToSlug(c.exam)}/${slugify(c.subject)}/${c.year}`,
    lastModified: now,
    changeFrequency: "yearly",
    priority: 0.7,
  }));

  const syllabusRoutes: MetadataRoute.Sitemap = [
    ...getSyllabusExamSlugs().map((exam) => ({
      url: `${SITE_URL}/syllabus/${exam}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.8,
    })),
    ...getSyllabusSubjects().map((subject) => ({
      url: `${SITE_URL}/syllabus/${subject.examSlug}/${subject.slug}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.8,
    })),
    ...getSyllabusTopicRoutes().map(({ topic }) => ({
      url: `${SITE_URL}${topic.href}`,
      lastModified: now,
      changeFrequency: "yearly" as const,
      priority: 0.6,
    })),
  ];

  return [...staticRoutes, ...blogRoutes, ...questionRoutes, ...syllabusRoutes];
}

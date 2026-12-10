import type { Metadata } from "next";
import BlogIndex from "@/components/blog/BlogIndex";
import { BLOG_PAGE_SIZE } from "@/lib/blog";
import { countPublishedPosts, listPublishedPosts } from "@/lib/blogStore";

/**
 * The blog index, page one.
 *
 * ISR rather than `force-dynamic`: reading a page of posts is two index hits, and
 * `POST /api/admin/blog` revalidates `/blog` and its subtree the moment a post is
 * published, renamed or hidden. A reader therefore gets a cached render, and a
 * post published ten seconds ago is already on the page — the one staleness bug
 * nobody would think to blame on caching.
 *
 * The wall clock is the backstop for anything that bypasses the API (a manual
 * edit in the database, a restored backup).
 */
export const revalidate = 300;

const DESCRIPTION =
  "Study guides, syllabus changes and exam-day advice for JAMB, WAEC and POST UTME candidates — written by the team behind CBT-Practice.";

export const metadata: Metadata = {
  title: "Study guides and syllabus updates",
  description: DESCRIPTION,
  alternates: { canonical: "/blog" },
  openGraph: {
    title: "Study guides and syllabus updates",
    description: DESCRIPTION,
    url: "/blog",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Study guides and syllabus updates",
    description: DESCRIPTION,
  },
};

export default async function BlogPage() {
  const [posts, total] = await Promise.all([
    listPublishedPosts({ page: 1, pageSize: BLOG_PAGE_SIZE }),
    countPublishedPosts(),
  ]);

  return <BlogIndex posts={posts} total={total} page={1} />;
}

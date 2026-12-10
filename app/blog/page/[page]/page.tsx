import type { Metadata } from "next";
import { notFound } from "next/navigation";
import BlogIndex from "@/components/blog/BlogIndex";
import { BLOG_PAGE_SIZE } from "@/lib/blog";
import { countPublishedPosts, listPublishedPosts } from "@/lib/blogStore";

/**
 * Blog index, page two and beyond.
 *
 * A separate route rather than `/blog?page=2` so the index stays statically
 * cacheable: a page that reads `searchParams` is rendered per request, which
 * would put a Mongo round-trip in front of every visitor for a list that changes
 * once a week. It also gives each page a real URL to canonicalise to.
 */
export const revalidate = 300;

export const dynamicParams = true;

type PageProps = { params: Promise<{ page: string }> };

/**
 * `2`, `3`, `17` are pages; `1` is not (it is `/blog`), and neither is `0`,
 * `-1`, `2.5` or `page`. Rejecting page 1 with a redirect would be friendlier,
 * but `/blog/page/1` should never have been linked in the first place and a 404
 * keeps one address per page — the alternative is the same list of posts
 * reachable at two URLs and a crawler's choice of which to index.
 */
function parsePageParam(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const page = Number(raw);
  return Number.isSafeInteger(page) && page >= 2 ? page : null;
}

function pageTitle(page: number): string {
  return `Study guides and syllabus updates — page ${page}`;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { page: raw } = await params;
  const page = parsePageParam(raw);
  if (!page) {
    return { title: "Page not found", robots: { index: false, follow: false } };
  }

  const description = `Page ${page} of the CBT-Practice blog: study guides, syllabus changes and exam-day advice for JAMB, WAEC and POST UTME candidates.`;
  return {
    title: pageTitle(page),
    description,
    alternates: { canonical: `/blog/page/${page}` },
    openGraph: {
      title: pageTitle(page),
      description,
      url: `/blog/page/${page}`,
      type: "website",
    },
  };
}

export default async function BlogPagedPage({ params }: PageProps) {
  const { page: raw } = await params;
  const page = parsePageParam(raw);
  if (!page) notFound();

  const [posts, total] = await Promise.all([
    listPublishedPosts({ page, pageSize: BLOG_PAGE_SIZE }),
    countPublishedPosts(),
  ]);

  // Past the last page there is nothing to show, and an empty grid is a worse
  // answer than a 404: it looks like the blog lost its posts.
  if (posts.length === 0) notFound();

  return <BlogIndex posts={posts} total={total} page={page} />;
}

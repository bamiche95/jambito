import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import SiteHeader from "@/components/SiteHeader";
import SiteFooter from "@/components/SiteFooter";
import Breadcrumbs from "@/components/syllabus/Breadcrumbs";
import JsonLd from "@/components/syllabus/JsonLd";
import PostCard from "@/components/blog/PostCard";
import { BLOG_PAGE_SIZE, postDateIso } from "@/lib/blog";
import type { BlogPostSummary } from "@/lib/blog";
import { SITE_URL } from "@/lib/site";

/**
 * URL of page N.
 *
 * Page 1 is the bare `/blog` rather than `/blog/page/1`, so there is exactly one
 * address for the newest page and no duplicate for a crawler to pick between.
 */
export function blogPageHref(page: number): string {
  return page <= 1 ? "/blog" : `/blog/page/${page}`;
}

/**
 * The blog index, shared by `/blog` and `/blog/page/[page]`.
 *
 * One component rather than two near-identical pages: the paged route and the
 * root differ only in which slice of posts they were handed, and a second copy
 * of this markup is how the hero on page two drifts out of step with page one.
 *
 * Server-rendered with no client state; pagination is a pair of links, so the
 * browser downloads no JavaScript to read a list of posts.
 */
export default function BlogIndex({
  posts,
  total,
  page,
}: {
  posts: BlogPostSummary[];
  total: number;
  page: number;
}) {
  const totalPages = Math.max(1, Math.ceil(total / BLOG_PAGE_SIZE));
  const hasPrev = page > 1;
  const hasNext = page < totalPages;
  const canonical = `${SITE_URL}${blogPageHref(page)}`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Blog",
    name: "CBT-Practice Blog",
    description:
      "Study guides, syllabus changes and exam-day advice for JAMB, WAEC and POST UTME candidates.",
    url: canonical,
    isPartOf: { "@id": `${SITE_URL}/blog` },
    blogPost: posts.map((post) => ({
      "@type": "BlogPosting",
      headline: post.title,
      url: `${SITE_URL}/blog/${post.slug}`,
      datePublished: postDateIso(post.publishedAt) || undefined,
      dateModified: postDateIso(post.updatedAt) || undefined,
      author: { "@type": "Organization", name: post.author },
    })),
  };

  return (
    <div className="flex flex-1 flex-col bg-cream">
      <JsonLd data={jsonLd} />
      <SiteHeader />
      <main className="flex-1">
        <section className="border-b border-slate-200/80 bg-cream-deep">
          <div className="mx-auto w-full max-w-6xl px-4 py-10 sm:py-14">
            <Breadcrumbs
              items={
                page > 1
                  ? [
                      { label: "Home", href: "/" },
                      { label: "Blog", href: "/blog" },
                      { label: `Page ${page}` },
                    ]
                  : [{ label: "Home", href: "/" }, { label: "Blog" }]
              }
            />
            <p className="mt-5 text-xs font-bold uppercase tracking-[0.14em] text-brand-orange">
              Blog
            </p>
            <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-900 sm:text-4xl">
              {page > 1
                ? `More guides — page ${page}`
                : "Guides, syllabus updates and study plans"}
            </h1>
            <p className="mt-3 max-w-2xl text-base leading-7 text-slate-600">
              What changed this year, what the examiners actually ask, and how to
              plan the weeks before the exam. Written for candidates sitting JAMB,
              WAEC or a POST UTME screening.
            </p>
          </div>
        </section>

        <div className="mx-auto w-full max-w-6xl px-4 py-10 sm:py-12">
          {posts.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
              <h2 className="text-lg font-bold text-slate-900">No posts yet</h2>
              <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-600">
                Nothing has been published here yet. In the meantime, the{" "}
                <Link href="/syllabus" className="font-semibold text-brand-blue">
                  syllabus library
                </Link>{" "}
                covers every topic the exams can ask, and you can start{" "}
                <Link href="/practice" className="font-semibold text-brand-blue">
                  practising past questions
                </Link>{" "}
                right away.
              </p>
            </div>
          ) : (
            <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {posts.map((post, index) => (
                <li key={post.slug} className="flex">
                  <PostCard post={post} priority={index === 0 && page === 1} />
                </li>
              ))}
            </ul>
          )}

          {totalPages > 1 ? (
            <nav
              aria-label="Blog pages"
              className="mt-10 flex items-center justify-between gap-3 border-t border-slate-200 pt-6"
            >
              {hasPrev ? (
                <Link
                  href={blogPageHref(page - 1)}
                  rel="prev"
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:border-brand-blue/40 hover:text-brand-blue"
                >
                  <ArrowLeft aria-hidden className="h-4 w-4" />
                  Newer posts
                </Link>
              ) : (
                <span aria-hidden />
              )}

              <p className="text-xs font-medium text-slate-500">
                Page {page} of {totalPages}
              </p>

              {hasNext ? (
                <Link
                  href={blogPageHref(page + 1)}
                  rel="next"
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:border-brand-blue/40 hover:text-brand-blue"
                >
                  Older posts
                  <ArrowRight aria-hidden className="h-4 w-4" />
                </Link>
              ) : (
                <span aria-hidden />
              )}
            </nav>
          ) : null}
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}

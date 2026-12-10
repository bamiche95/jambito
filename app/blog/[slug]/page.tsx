import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { ArrowLeft, Clock3, UserRound } from "lucide-react";
import SiteHeader from "@/components/SiteHeader";
import SiteFooter from "@/components/SiteFooter";
import Breadcrumbs from "@/components/syllabus/Breadcrumbs";
import JsonLd from "@/components/syllabus/JsonLd";
import PostCard, { PostTags } from "@/components/blog/PostCard";
import { formatPostDate, formatReadingTime, postDateIso } from "@/lib/blog";
import {
  findLiveSlugForHistory,
  getPublishedPost,
  listRelatedPosts,
} from "@/lib/blogStore";
import { SITE_URL } from "@/lib/site";

/**
 * One post.
 *
 * `dynamicParams` is left at its default (on) so a post published after the last
 * build renders on first request and is then cached for `revalidate` seconds —
 * which the admin route cuts short with `revalidatePath("/blog/<slug>")`. There
 * is deliberately no `generateStaticParams`: it would render every post during a
 * build that has no business talking to the production database.
 */
export const revalidate = 300;

type PageProps = { params: Promise<{ slug: string }> };

/**
 * A dynamic segment arrives percent-encoded, and a slug outside our own
 * character set is not a slug at all — but `decodeURIComponent` throws on a
 * malformed sequence (`/blog/%`), and a thrown URIError inside a page is a 500
 * where a 404 is the honest answer.
 */
function readSlug(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Absolute URL for og:image; a cover is normally already absolute, but may be a path. */
function absoluteUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value, SITE_URL).toString();
  } catch {
    return undefined;
  }
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPublishedPost(readSlug(slug));

  if (!post) {
    // A draft must not be discoverable, and neither must the page that used to
    // be here before the slug changed: no canonical, no index.
    return { title: "Post not found", robots: { index: false, follow: false } };
  }

  const url = `/blog/${post.slug}`;
  const description = post.excerpt || post.title;
  const image = absoluteUrl(post.coverUrl);
  const publishedTime = postDateIso(post.publishedAt) || undefined;
  const modifiedTime = postDateIso(post.updatedAt) || publishedTime;

  return {
    title: post.title,
    description,
    keywords: post.tags,
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      title: post.title,
      description,
      url,
      siteName: "CBT-Practice",
      publishedTime,
      modifiedTime,
      authors: [post.author],
      tags: post.tags,
      images: image ? [{ url: image, alt: post.coverAlt || post.title }] : undefined,
    },
    twitter: {
      card: image ? "summary_large_image" : "summary",
      title: post.title,
      description,
      images: image ? [image] : undefined,
    },
  };
}


export default async function BlogPostPage({ params }: PageProps) {
  const { slug: rawSlug } = await params;
  const slug = readSlug(rawSlug);

  const post = await getPublishedPost(slug);

  if (!post) {
    // The post may simply have been renamed. A permanent redirect (308) is what
    // keeps a link that was already shared — or indexed — working after the
    // admin edits the slug, instead of turning it into a 404 overnight.
    const renamed = await findLiveSlugForHistory(slug);
    if (renamed) permanentRedirect(`/blog/${renamed}`);
    notFound();
  }

  const related = await listRelatedPosts({
    slug: post.slug,
    tags: post.tags,
    limit: 3,
  });

  const url = `${SITE_URL}/blog/${post.slug}`;
  const published = postDateIso(post.publishedAt);
  const updated = postDateIso(post.updatedAt);
  const wasUpdated = Boolean(updated && updated !== published);
  const reading = formatReadingTime(post.readingMinutes);
  const image = absoluteUrl(post.coverUrl);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BlogPosting",
        "@id": `${url}#post`,
        headline: post.title,
        description: post.excerpt || post.title,
        url,
        mainEntityOfPage: { "@type": "WebPage", "@id": url },
        datePublished: published || undefined,
        dateModified: updated || published || undefined,
        author: { "@type": "Organization", name: post.author },
        publisher: {
          "@type": "Organization",
          name: "CBT-Practice",
          url: SITE_URL,
        },
        image,
        keywords: post.tags.length ? post.tags.join(", ") : undefined,
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${url}#breadcrumbs`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: SITE_URL },
          {
            "@type": "ListItem",
            position: 2,
            name: "Blog",
            item: `${SITE_URL}/blog`,
          },
          { "@type": "ListItem", position: 3, name: post.title, item: url },
        ],
      },
    ],
  };

  return (
    <div className="flex flex-1 flex-col bg-cream">
      <JsonLd data={jsonLd} />
      <SiteHeader />
      <main className="flex-1">
        <article>
          <header className="border-b border-slate-200/80 bg-cream-deep">
            <div className="mx-auto w-full max-w-3xl px-4 py-10 sm:py-14">
              <Breadcrumbs
                items={[
                  { label: "Home", href: "/" },
                  { label: "Blog", href: "/blog" },
                  { label: post.title },
                ]}
              />
              <PostTags tags={post.tags} limit={4} className="mt-5" />
              <h1 className="mt-3 text-3xl font-extrabold leading-tight tracking-tight text-slate-900 sm:text-4xl">
                {post.title}
              </h1>
              {post.excerpt ? (
                <p className="mt-4 text-base leading-7 text-slate-600">
                  {post.excerpt}
                </p>
              ) : null}
              <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs font-medium text-slate-500">
                <span className="inline-flex items-center gap-1.5">
                  <UserRound aria-hidden className="h-3.5 w-3.5" />
                  {post.author}
                </span>
                {published ? (
                  <time dateTime={published}>
                    {formatPostDate(post.publishedAt)}
                  </time>
                ) : null}
                {reading ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Clock3 aria-hidden className="h-3.5 w-3.5" />
                    {reading}
                  </span>
                ) : null}
              </div>
            </div>
          </header>
          {post.coverUrl ? (
            <div className="mx-auto w-full max-w-3xl px-4 pt-8">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={post.coverUrl}
                alt={post.coverAlt || post.title}
                className="aspect-[16/9] w-full rounded-2xl border border-slate-200 object-cover shadow-sm"
              />
            </div>
          ) : null}

          <div className="mx-auto w-full max-w-3xl px-4 py-10 sm:py-12">
            {/* Cleaned on write and again on read — see lib/richText.js. */}
            <div
              className="blog-body"
              dangerouslySetInnerHTML={{ __html: post.bodyHtml }}
            />

            {wasUpdated && updated ? (
              <p className="mt-10 border-t border-slate-200 pt-4 text-xs font-medium text-slate-500">
                Updated{" "}
                <time dateTime={updated}>
                  {formatPostDate(post.updatedAt)}
                </time>
              </p>
            ) : null}

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                href="/blog"
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:border-brand-blue/40 hover:text-brand-blue"
              >
                <ArrowLeft aria-hidden className="h-4 w-4" />
                All posts
              </Link>
              <Link
                href="/practice"
                className="inline-flex items-center gap-2 rounded-xl bg-brand-orange px-4 py-2.5 text-sm font-bold text-white transition hover:bg-brand-orange-soft"
              >
                Start practising
              </Link>
            </div>
          </div>
        </article>

        {related.length > 0 ? (
          <section className="border-t border-slate-200 bg-cream-deep">
            <div className="mx-auto w-full max-w-6xl px-4 py-10 sm:py-12">
              <h2 className="text-xl font-extrabold tracking-tight text-slate-900">
                Keep reading
              </h2>
              <ul className="mt-6 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                {related.map((item) => (
                  <li key={item.slug} className="flex">
                    <PostCard post={item} />
                  </li>
                ))}
              </ul>
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter />
    </div>
  );
}

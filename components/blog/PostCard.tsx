import Link from "next/link";
import { formatPostDate, formatReadingTime, postDateIso } from "@/lib/blog";
import type { BlogPostSummary } from "@/lib/blog";
import { cn } from "@/lib/utils";

/**
 * Tag pills.
 *
 * Two at most on a card: the full list is on the post itself, and a card whose
 * heading is pushed down by six tags reads as navigation rather than as a
 * summary. The colours are the brand orange at 10% so a pill never competes with
 * the title for attention.
 */
export function PostTags({
  tags,
  className,
  limit = 2,
}: {
  tags: string[];
  className?: string;
  limit?: number;
}) {
  if (!Array.isArray(tags) || tags.length === 0) return null;
  return (
    <ul className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {tags.slice(0, limit).map((tag) => (
        <li
          key={tag}
          className="rounded-full bg-brand-orange/10 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-brand-orange"
        >
          {tag}
        </li>
      ))}
    </ul>
  );
}

/**
 * One post in a list.
 *
 * A plain server component with no state, so the index page ships no JavaScript
 * for its cards. The whole card is not one big link: the title and the image are
 * separate links to the same place, which keeps the accessible name of each link
 * meaningful ("JAMB 2026 changes", not "read more").
 */
export default function PostCard({
  post,
  priority = false,
}: {
  post: BlogPostSummary;
  /** The first card on a page is above the fold; let it load eagerly. */
  priority?: boolean;
}) {
  const href = `/blog/${post.slug}`;
  const published = postDateIso(post.publishedAt);
  const reading = formatReadingTime(post.readingMinutes);

  return (
    <article className="group flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-cream-deep shadow-sm transition hover:border-brand-blue/40 hover:shadow-md">
      {post.coverUrl ? (
        <Link
          href={href}
          tabIndex={-1}
          aria-hidden
          className="block aspect-[16/9] overflow-hidden bg-slate-100"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={post.coverUrl}
            alt=""
            loading={priority ? "eager" : "lazy"}
            decoding="async"
            className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.02]"
          />
        </Link>
      ) : (
        <div
          aria-hidden
          className="aspect-[16/9] bg-gradient-to-br from-navy via-navy-deep to-brand-blue/70"
        />
      )}

      <div className="flex flex-1 flex-col p-5">
        <PostTags tags={post.tags} />
        <h3 className="mt-2 text-base font-bold leading-snug text-slate-900">
          <Link href={href} className="transition hover:text-brand-blue">
            {post.title}
          </Link>
        </h3>
        {post.excerpt ? (
          <p className="mt-2 line-clamp-3 text-sm leading-6 text-slate-600">
            {post.excerpt}
          </p>
        ) : null}

        <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-4 text-xs font-medium text-slate-500">
          {published ? <time dateTime={published}>{formatPostDate(post.publishedAt)}</time> : null}
          {published && reading ? <span aria-hidden>·</span> : null}
          {reading ? <span>{reading}</span> : null}
        </div>
      </div>
    </article>
  );
}

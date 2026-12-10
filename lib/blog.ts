/**
 * Blog types and shared constants.
 *
 * One module for both sides of the fence: the admin editor is a client
 * component and the store/API are server-side, and they must agree about what a
 * status is called, how long a title may be and how a date is formatted. Pure
 * functions only — importing this from a client component pulls in no Mongo, no
 * fs and no secrets.
 */

/**
 * What a post's visibility is.
 *
 *   draft     — never published (or unpublished back to draft). Not public.
 *   published — live at /blog/<slug>, listed on /blog, in the sitemap.
 *   hidden    — was public, deliberately taken down. Same 404 for the public as
 *               a draft, but `publishedAt` is kept so the admin can see when it
 *               last ran and re-publishing returns it to the same date position.
 *
 * Draft and hidden both 404 rather than 410: the URL may well come back, and a
 * 404 does not tell a search engine (or a competitor) how many posts were
 * pulled.
 */
export type BlogStatus = "draft" | "published" | "hidden";

export const BLOG_STATUSES: readonly BlogStatus[] = [
  "draft",
  "published",
  "hidden",
];

export const BLOG_STATUS_LABELS: Record<BlogStatus, string> = {
  draft: "Draft",
  published: "Published",
  hidden: "Hidden",
};

export const BLOG_STATUS_HINTS: Record<BlogStatus, string> = {
  draft: "Only visible in this dashboard. Not on /blog, not in the sitemap.",
  published: "Live on /blog, its own page, and the sitemap.",
  hidden: "Taken down: the public gets a 404, the post stays here for editing.",
};

/** Posts per page on /blog. Also the cap on the index page's list. */
export const BLOG_PAGE_SIZE = 12;

/** Reading speed used for `readingMinutes`; see lib/richText.js. */
export const WORDS_PER_MINUTE = 200;

/**
 * Field limits, enforced in the API (the browser copy is only feedback).
 * `bodyHtml` is capped because sanitizing is the expensive part of a save and an
 * unbounded POST body is a cheap way to stall a server.
 */
export const BLOG_LIMITS = {
  title: 140,
  slug: 80,
  excerpt: 300,
  author: 60,
  coverAlt: 200,
  coverUrl: 500,
  tagLength: 24,
  tags: 8,
  bodyHtml: 400_000,
} as const;

/**
 * A slug is lowercase alphanumerics separated by single hyphens.
 *
 * Stricter than "whatever the browser sent" on purpose: the slug is a URL path
 * segment that is concatenated into the sitemap, passed to `revalidatePath`, and
 * stored as a MongoDB value. Restricting it to this character set means none of
 * those three has to escape anything.
 */
export const BLOG_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const BLOG_SLUG_MESSAGE =
  "Use lowercase letters, numbers and single hyphens (for example jamb-2026-changes).";

export function isBlogStatus(value: unknown): value is BlogStatus {
  return (
    typeof value === "string" && BLOG_STATUSES.includes(value as BlogStatus)
  );
}

export function isValidBlogSlug(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= BLOG_LIMITS.slug &&
    BLOG_SLUG_PATTERN.test(value)
  );
}

/**
 * Turns a title into a slug candidate: NFD-decompose, drop the combining marks
 * so "Étude" keeps its "e", then collapse anything that is not a-z0-9 into
 * single hyphens. Returns "" for a title with no Latin characters at all, which
 * the caller must treat as "type a slug yourself" rather than as a valid slug.
 */
export function slugifyTitle(input: string): string {
  return (input ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, BLOG_LIMITS.slug)
    .replace(/-+$/g, "");
}

/**
 * Formats a post date for display.
 *
 * Fixed to en-GB and UTC so the string is identical on the server and in the
 * browser: a locale- or zone-dependent render is a hydration mismatch waiting to
 * happen, and Nigerian time is UTC+1, which would shift a date by a day around
 * midnight for a reader in another zone.
 */
export function formatPostDate(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/** Machine-readable publication date for `<time dateTime>` and JSON-LD. */
export function postDateIso(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString();
}

/** "4 min read" — omitted entirely for a post with no body. */
export function formatReadingTime(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "";
  return `${minutes} min read`;
}

/**
 * What a card and the index page need. `excerpt` arrives resolved
 * server-side (the admin's excerpt, else the head of the body), so no UI
 * component ever has to parse HTML to render a summary.
 */
export interface BlogPostSummary {
  slug: string;
  title: string;
  excerpt: string;
  coverUrl: string | null;
  coverAlt: string;
  tags: string[];
  author: string;
  readingMinutes: number;
  publishedAt: string | null;
  updatedAt: string | null;
}

/** A full post, ready to render. */
export interface BlogPost extends BlogPostSummary {
  /** Sanitized on write AND again on read — see lib/richText.js. */
  bodyHtml: string;
}

/** A post as the admin list sees it: the public shape plus moderation fields. */
export interface AdminBlogPost extends BlogPost {
  id: string;
  status: BlogStatus;
  slugHistory: string[];
  createdAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
}

/** Response of `GET /api/admin/blog`: one page of posts plus the query. */
export interface AdminBlogPayload {
  posts: AdminBlogPost[];
  total: number;
  status: BlogStatus | "all";
  search: string;
  page: number;
  limit: number;
  hasMore: boolean;
  /** The author a new post is credited to until the admin types another. */
  defaultAuthor?: string;
}

/**
 * Response of `POST /api/admin/blog` for a single-post action (save/status).
 * `previousSlug` is what the post was called before the save, so the panel can
 * confirm which old URL now redirects here.
 */
export interface BlogPostPayload {
  post: AdminBlogPost;
  previousSlug?: string | null;
  message?: string;
}

/** Body of `POST /api/admin/blog` with `action: "save"`. */
export interface BlogPostInput {
  id?: string;
  slug?: string;
  title: string;
  excerpt?: string;
  bodyHtml: string;
  coverUrl?: string;
  coverAlt?: string;
  tags?: string[] | string;
  author?: string;
  status?: BlogStatus;
}

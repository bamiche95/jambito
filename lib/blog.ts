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
 * The image types the blog accepts, and the ceiling on one upload.
 *
 * `maxBytes` is 4 MB because Vercel refuses a request body over 4.5 MB before any
 * of our code runs: a serverless function never sees the file, and the admin
 * would get an opaque 413 from the platform instead of a message from us. Four
 * leaves room for multipart overhead. It is also the reason there is no client
 * side resizing — a 4 MB cap is a resize instruction the admin can follow.
 *
 * `accept` is what the file picker filters on; the real check is the magic-byte
 * sniff in lib/mediaStore.js, because a `Content-Type` from the browser is a
 * claim, not evidence. SVG is deliberately absent from both lists: it is XML that
 * can carry `<script>`, and serving one from our own origin would be stored XSS
 * against every admin session.
 */
export const BLOG_MEDIA = {
  maxBytes: 4 * 1024 * 1024,
  /** Value for `<input type="file" accept>`. */
  accept: "image/png,image/jpeg,image/webp,image/gif,image/avif",
  /** Human sentence for the editor and for upload errors. */
  label: "PNG, JPEG, WebP, GIF or AVIF, up to 4 MB",
  types: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"],
} as const;

/**
 * Where an uploaded image lives.
 *
 * The id is the SHA-256 of the bytes, so the same file uploaded twice is one
 * document, one URL, and one cache entry — and because the bytes behind a URL
 * can never change, that URL is served `immutable`.
 */
export const MEDIA_PATH_PREFIX = "/media/";

/** Public path for an uploaded image, e.g. `/media/3f9a…`. */
export function mediaPath(id: string): string {
  return `${MEDIA_PATH_PREFIX}${id}`;
}

/**
 * True for a cover or body image that points at our own upload endpoint.
 *
 * Root-relative on purpose: the same post is served from localhost, a preview
 * deployment and the real domain, and only a relative path is right on all
 * three. `og:image` is made absolute at render time — see app/blog/[slug]/page.tsx.
 */
export function isMediaPath(value: unknown): boolean {
  return typeof value === "string" && /^\/media\/[a-f0-9]{64}$/.test(value);
}

/**
 * "820 KB" / "1.4 MB".
 *
 * Shared by the upload endpoint (its error and success messages) and the
 * editor's client-side size check, so the same file is described the same way
 * whether the refusal came from the browser or the server.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

/**
 * Response of `POST /api/admin/blog/media`: one stored image.
 *
 * `url` is the root-relative `/media/<sha256>` path, ready to drop into the cover
 * field or an `<img src>`. `created` is false when the bytes were already stored,
 * which is not an error — the admin uploaded the same picture twice and gets the
 * same URL back.
 */
export interface BlogMediaPayload {
  id: string;
  url: string;
  contentType: string;
  bytes: number;
  created: boolean;
  message?: string;
}

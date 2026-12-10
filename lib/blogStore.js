import { ObjectId } from "mongodb";
import { getMongoClient } from "@/lib/mongodb";
import {
  BLOG_LIMITS,
  BLOG_PAGE_SIZE,
  BLOG_SLUG_MESSAGE,
  isBlogStatus,
  isMediaPath,
  isValidBlogSlug,
  slugifyTitle,
} from "@/lib/blog";
import {
  deriveExcerpt,
  estimateReadingMinutes,
  richTextToPlainText,
  sanitizeRichText,
} from "@/lib/richText";

/**
 * Blog storage.
 *
 *   db "jambito", collection "posts"
 *   { _id, slug, slugHistory[], title, excerpt, bodyHtml, coverUrl, coverAlt,
 *     tags[], author, status, readingMinutes, publishedAt, createdAt,
 *     createdBy, updatedAt, updatedBy }
 *
 * Two rules hold everywhere in this file:
 *
 *   1. Reads never throw at the public site. A Mongo blip on /blog must render
 *      an empty list, not a 500 — a monitoring failure is not a reason to serve
 *      an error page to a student. Every read is wrapped; the admin list is the
 *      one exception, because there a silent empty table would look like "no
 *      posts exist" and invite a destructive fix.
 *   2. The store, not the route, decides what a valid post is. The route only
 *      shapes HTTP; see savePost() for the whole rule set.
 */

const DB_NAME = "jambito";
const POSTS_COLLECTION = "posts";

/** Used when a post has no author; overridable per post in the editor. */
export const DEFAULT_AUTHOR =
  process.env.BLOG_DEFAULT_AUTHOR?.trim() || "CBT Practice";

/** How many old slugs one post may keep. Bounded so a document cannot grow. */
const MAX_SLUG_HISTORY = 20;

/** Admin list page size. Deliberately smaller than the public page. */
export const ADMIN_PAGE_SIZE = 20;

export async function getPostsCollection() {
  const client = await getMongoClient();
  return client.db(DB_NAME).collection(POSTS_COLLECTION);
}

let indexPromise = null;

/**
 * Creates the indexes the public queries and `scripts/ensure-indexes.mjs`
 * rely on. Once per process, failures logged rather than thrown — a missing
 * index slows a read, it does not corrupt one.
 *
 * `slug_unique` is the real guard on the URL space: two posts can never share a
 * path, even if two admins save the same title in the same second (the loser
 * gets a duplicate-key error, which savePost turns into "that slug is taken").
 */
export async function ensureBlogIndexes() {
  if (!indexPromise) {
    indexPromise = (async () => {
      const posts = await getPostsCollection();
      await Promise.allSettled([
        posts.createIndex({ slug: 1 }, { name: "slug_unique", unique: true }),
        posts.createIndex(
          { status: 1, publishedAt: -1 },
          { name: "status_publishedAt" }
        ),
        posts.createIndex({ slugHistory: 1 }, { name: "slugHistory" }),
        // Related posts match a post's tags against the published set. Multikey,
        // so the entry fans out over each tag rather than the array as a whole.
        posts.createIndex({ tags: 1 }, { name: "tags" }),
        posts.createIndex({ updatedAt: -1 }, { name: "updatedAt_desc" }),
      ]);
    })().catch((error) => {
      console.error("[blogStore] could not create indexes:", error);
    });
  }
  return indexPromise;
}

function toISO(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * The fields a card, the JSON-LD and the sitemap share.
 *
 * `excerpt` is resolved here rather than in the UI: the stored excerpt may be
 * empty, in which case the head of the body is used, and `bodyHtml` is
 * sanitized before it is read for that fallback.
 */
function summary(doc) {
  const bodyHtml = sanitizeRichText(doc?.bodyHtml);
  return {
    slug: String(doc?.slug ?? ""),
    title: String(doc?.title ?? ""),
    excerpt: deriveExcerpt({ excerpt: doc?.excerpt, bodyHtml }),
    coverUrl: doc?.coverUrl ?? null,
    coverAlt: String(doc?.coverAlt ?? ""),
    tags: Array.isArray(doc?.tags) ? doc.tags.filter((t) => typeof t === "string") : [],
    author: String(doc?.author ?? DEFAULT_AUTHOR),
    readingMinutes:
      Number(doc?.readingMinutes) || estimateReadingMinutes(bodyHtml),
    publishedAt: toISO(doc?.publishedAt),
    updatedAt: toISO(doc?.updatedAt),
  };
}

/** A public post: the summary plus its cleaned body. */
export function serializePost(doc) {
  if (!doc) return null;
  return { ...summary(doc), bodyHtml: sanitizeRichText(doc.bodyHtml) };
}

/** A post as the admin panel sees it: the public field set plus moderation. */
export function serializeAdminPost(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    ...summary(doc),
    bodyHtml: sanitizeRichText(doc.bodyHtml),
    status: isBlogStatus(doc.status) ? doc.status : "draft",
    slugHistory: Array.isArray(doc.slugHistory)
      ? doc.slugHistory.filter((s) => typeof s === "string")
      : [],
    createdAt: toISO(doc.createdAt),
    createdBy: doc.createdBy ?? null,
    updatedBy: doc.updatedBy ?? null,
  };
}

/** Only `published` is public. Draft and hidden are indistinguishable to a visitor. */
const PUBLISHED = { status: "published" };

/** Newest first, with `_id` breaking ties so paging is stable. */
const NEWEST_FIRST = { publishedAt: -1, _id: -1 };

/**
 * One page of live posts.
 *
 * Returns summaries, not full posts: a card needs a title, a date and an
 * excerpt, and shipping every body to render a list of twelve is what turns a
 * blog index into a slow page.
 */
export async function listPublishedPosts({
  page = 1,
  pageSize = BLOG_PAGE_SIZE,
} = {}) {
  const size = Math.min(Math.max(Math.floor(Number(pageSize) || BLOG_PAGE_SIZE), 1), 50);
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const docs = await posts
      .find(PUBLISHED)
      .sort(NEWEST_FIRST)
      .skip((safePage - 1) * size)
      .limit(size)
      .toArray();
    return docs.map((doc) => summary(doc));
  } catch (error) {
    console.error("[blogStore] could not list posts:", error);
    return [];
  }
}

/**
 * How many live posts exist. Used for the next/previous links between pages and
 * to decide whether /blog/page/2 should exist at all.
 */
export async function countPublishedPosts() {
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    return await posts.countDocuments(PUBLISHED);
  } catch (error) {
    console.error("[blogStore] could not count posts:", error);
    return 0;
  }
}

/**
 * One live post, by slug. `null` for anything that is not published — the page
 * then calls `notFound()`, so a draft's URL and a typo behave identically.
 */
export async function getPublishedPost(slug) {
  if (typeof slug !== "string" || !slug) return null;
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const doc = await posts.findOne({ ...PUBLISHED, slug });
    return serializePost(doc);
  } catch (error) {
    console.error("[blogStore] could not read post:", error);
    return null;
  }
}

/**
 * Resolves a URL that used to belong to a live post, after its slug changed.
 *
 * The caller answers with `permanentRedirect()` (308/301), which is what keeps
 * an already-indexed link working instead of turning it into a 404 the day
 * someone renames a post.
 */
export async function findLiveSlugForHistory(slug) {
  if (typeof slug !== "string" || !isValidBlogSlug(slug)) return null;
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const doc = await posts.findOne(
      { ...PUBLISHED, slugHistory: slug },
      { projection: { slug: 1 } }
    );
    return doc?.slug && doc.slug !== slug ? doc.slug : null;
  } catch (error) {
    console.error("[blogStore] could not read slug history:", error);
    return null;
  }
}

/**
 * Posts to read next: shared tags first, then whatever else is recent.
 *
 * Two queries rather than an aggregation: the second only runs when the tag
 * match did not fill the list, and "recent" is an index hit.
 *
 * `@param` is spelled out because this is a JavaScript module consumed by
 * TypeScript pages (`app/blog/[slug]`), and a bare destructuring pattern gives
 * the compiler no type for `slug` — so passing one is a type error even though
 * the function needs it.
 *
 * @param {{ slug?: string, tags?: string[], limit?: number }} [options]
 * @returns {Promise<Array<{
 *   slug: string, title: string, excerpt: string, coverUrl: string | null,
 *   coverAlt: string, tags: string[], author: string, readingMinutes: number,
 *   publishedAt: string | null, updatedAt: string | null
 * }>>}
 */
export async function listRelatedPosts({ slug, tags = [], limit = 3 } = {}) {
  const size = Math.min(Math.max(Math.floor(Number(limit) || 3), 1), 6);
  const exclude = { ...PUBLISHED, slug: { $ne: slug } };
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();

    const chosen = [];
    const seen = new Set([slug]);

    if (Array.isArray(tags) && tags.length) {
      const tagged = await posts
        .find({ ...exclude, tags: { $in: tags } })
        .sort(NEWEST_FIRST)
        .limit(size)
        .toArray();
      for (const doc of tagged) {
        chosen.push(summary(doc));
        seen.add(doc.slug);
      }
    }

    if (chosen.length < size) {
      const recent = await posts
        .find({ ...exclude, slug: { $nin: [...seen] } })
        .sort(NEWEST_FIRST)
        .limit(size - chosen.length)
        .toArray();
      chosen.push(...recent.map((doc) => summary(doc)));
    }

    return chosen.slice(0, size);
  } catch (error) {
    console.error("[blogStore] could not list related posts:", error);
    return [];
  }
}

/**
 * Every live slug, newest first — the sitemap and `generateStaticParams` input.
 *
 * Deliberately not a full read: `updatedAt` is all the sitemap needs, and a
 * sitemap that loads every body would be the one request that pulls the whole
 * collection through a serverless function.
 *
 * @returns {Promise<Array<{
 *   slug: string, publishedAt: string | null, updatedAt: string | null
 * }>>}
 */
export async function listPublishedSlugs() {
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const docs = await posts
      .find(PUBLISHED, { projection: { slug: 1, publishedAt: 1, updatedAt: 1 } })
      .sort(NEWEST_FIRST)
      .toArray();
    return docs.map((doc) => ({
      slug: String(doc.slug ?? ""),
      publishedAt: toISO(doc.publishedAt),
      updatedAt: toISO(doc.updatedAt),
    })).filter((entry) => entry.slug);
  } catch (error) {
    console.error("[blogStore] could not list slugs:", error);
    return [];
  }
}

/* ------------------------------------------------------------------ admin -- */

/** `*` and friends are escaped so a search for "c++" is not treated as a regex. */
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The admin list: every status, optionally filtered, searchable by title, slug
 * or excerpt, with the full body included so opening a post for editing needs no
 * second request.
 *
 * Unlike the public reads this one THROWS. A dashboard that renders an empty
 * table because Mongo hiccuped is worse than an error message: it looks like the
 * posts were lost, and the obvious fix for that is destructive.
 */
export async function listAdminPosts({
  status = "all",
  search = "",
  page = 1,
  limit = ADMIN_PAGE_SIZE,
} = {}) {
  await ensureBlogIndexes();
  const posts = await getPostsCollection();

  const safeLimit = Math.min(
    Math.max(Math.floor(Number(limit) || ADMIN_PAGE_SIZE), 1),
    100
  );
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const term = typeof search === "string" ? search.trim().slice(0, 80) : "";

  const filter = {};
  if (isBlogStatus(status)) filter.status = status;
  if (term) {
    const rx = new RegExp(escapeRegex(term), "i");
    filter.$or = [{ title: rx }, { slug: rx }, { excerpt: rx }];
  }

  const [docs, total] = await Promise.all([
    posts
      .find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .toArray(),
    posts.countDocuments(filter),
  ]);

  return {
    posts: docs.map(serializeAdminPost),
    total,
    page: safePage,
    limit: safeLimit,
    hasMore: safePage * safeLimit < total,
    status: isBlogStatus(status) ? status : "all",
    search: term,
  };
}

/**
 * Tags: an array or a comma-separated string, trimmed, deduplicated
 * case-insensitively, capped. The cap exists because the tag list is rendered on
 * every card — a post with forty tags is a layout bug, not a taxonomy.
 */
function normalizeTags(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, BLOG_LIMITS.tagLength);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= BLOG_LIMITS.tags) break;
  }
  return out;
}

/**
 * Cover image URLs must be absolute http(s), or one of our own uploads.
 *
 * Checked here rather than only in the editor because a cover is printed into
 * `og:image` and a JSON-LD `image`, neither of which has a base URL to resolve a
 * relative path against — and `javascript:` in an `img src` is exactly what an
 * allow-list exists to refuse.
 *
 * The one relative form accepted is `/media/<sha256>`, produced by the upload
 * endpoint (app/api/admin/blog/media/route.js). It is matched strictly — 64
 * lowercase hex characters and nothing else — so it cannot be used as a general
 * hole for `//evil.example`, `/api/admin/...` or a path traversal. Keeping it
 * relative is deliberate: the same post renders on localhost, on a preview
 * deployment and on the live domain, and only a relative path is right on all
 * three. `og:image` is made absolute at render time from SITE_URL.
 */
function normalizeCoverUrl(value) {
  if (value === null || value === undefined) return { ok: true, url: null };
  const raw = String(value).trim();
  if (!raw) return { ok: true, url: null };
  if (raw.length > BLOG_LIMITS.coverUrl) {
    return { ok: false, message: "The cover image URL is too long." };
  }
  if (isMediaPath(raw)) return { ok: true, url: raw };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      message:
        "The cover image must be a full URL starting with https://, or an image uploaded here.",
    };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      message:
        "The cover image must be a full URL starting with https://, or an image uploaded here.",
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Validates and normalizes everything an admin can type.
 *
 * Returns `{ ok: false, code, message }` carrying a message the admin can act
 * on, or `{ ok: true, fields }` ready for Mongo. Slug uniqueness is NOT checked
 * here — that needs the database, so it lives in savePost.
 *
 * `status` comes back as `null` when the input does not name one, so an update
 * that does not touch visibility keeps the stored status instead of silently
 * reverting a published post to draft.
 */
function parsePostInput(input = {}) {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) {
    return { ok: false, code: "invalid_title", message: "Give the post a title." };
  }
  if (title.length > BLOG_LIMITS.title) {
    return {
      ok: false,
      code: "invalid_title",
      message: `The title cannot be longer than ${BLOG_LIMITS.title} characters.`,
    };
  }

  if (
    typeof input.bodyHtml === "string" &&
    input.bodyHtml.length > BLOG_LIMITS.bodyHtml
  ) {
    return {
      ok: false,
      code: "body_too_long",
      message: "That post is too large to save. Split it into two posts.",
    };
  }

  const bodyHtml = sanitizeRichText(input.bodyHtml);
  const plain = richTextToPlainText(bodyHtml);
  // An image-only post is legitimate, so an <img> counts as content.
  if (!plain && !/<img\s/i.test(bodyHtml)) {
    return {
      ok: false,
      code: "empty_body",
      message: "Add some content to the post before saving.",
    };
  }

  const cover = normalizeCoverUrl(input.coverUrl);
  if (!cover.ok) {
    return { ok: false, code: "invalid_cover", message: cover.message };
  }

  const excerpt =
    typeof input.excerpt === "string"
      ? input.excerpt.replace(/\s+/g, " ").trim().slice(0, BLOG_LIMITS.excerpt)
      : "";

  const authorRaw = typeof input.author === "string" ? input.author.trim() : "";

  return {
    ok: true,
    fields: {
      title,
      slug:
        typeof input.slug === "string" ? input.slug.trim().toLowerCase() : null,
      excerpt,
      bodyHtml,
      coverUrl: cover.url,
      coverAlt: (
        typeof input.coverAlt === "string" ? input.coverAlt.trim() : ""
      ).slice(0, BLOG_LIMITS.coverAlt),
      tags: normalizeTags(input.tags),
      author: authorRaw.slice(0, BLOG_LIMITS.author) || DEFAULT_AUTHOR,
      status: isBlogStatus(input.status) ? input.status : null,
      readingMinutes: estimateReadingMinutes(bodyHtml),
    },
  };
}

/**
 * Creates or updates a post. `id` present means update, absent means create.
 *
 * The whole rule set, in one place, because the editor, the API and any future
 * caller must not each invent half of it:
 *
 *   - the slug is derived from the title on create, but NEVER re-derived on
 *     update: silently moving a published URL because a typo was fixed in the
 *     title would break every existing link and search result;
 *   - a changed slug is pushed onto `slugHistory`, and the new slug is pulled
 *     off it, so /blog/<old> 301s to /blog/<new> while /blog/<new> itself stays
 *     the canonical page;
 *   - `publishedAt` is stamped on the first publish and kept from then on, so
 *     taking a post down for a week and putting it back does not jump it to the
 *     top of the blog;
 *   - a duplicate slug returns `slug_taken` rather than letting the unique index
 *     throw a 500.
 */
export async function savePost({ id = null, input = {}, actor = null } = {}) {
  const parsed = parsePostInput(input);
  if (!parsed.ok) return parsed;
  const fields = parsed.fields;

  let posts;
  try {
    await ensureBlogIndexes();
    posts = await getPostsCollection();
  } catch (error) {
    console.error("[blogStore] could not reach the database:", error);
    return {
      ok: false,
      code: "store_unavailable",
      message: "Could not reach the database. Try again in a moment.",
    };
  }

  let existing = null;
  if (id) {
    if (!ObjectId.isValid(String(id))) {
      return {
        ok: false,
        code: "not_found",
        message: "That post no longer exists. Refresh the list.",
      };
    }
    existing = await posts.findOne({ _id: new ObjectId(String(id)) });
    if (!existing) {
      return {
        ok: false,
        code: "not_found",
        message: "That post no longer exists. Refresh the list.",
      };
    }
  }

  const slug = fields.slug || (existing ? existing.slug : slugifyTitle(fields.title));
  if (!isValidBlogSlug(slug)) {
    return { ok: false, code: "invalid_slug", message: BLOG_SLUG_MESSAGE };
  }

  const clash = await posts.findOne(
    { slug, _id: { $ne: existing?._id ?? null } },
    { projection: { _id: 1, title: 1 } }
  );
  if (clash) {
    return {
      ok: false,
      code: "slug_taken",
      message: `Another post already uses /blog/${slug}. Pick a different slug.`,
    };
  }

  const now = new Date();
  const actorEmail =
    (typeof actor?.email === "string" && actor.email) || actor?.uid || null;
  const previousSlug = existing?.slug ?? null;
  const status = fields.status ?? existing?.status ?? "draft";

  let publishedAt = existing?.publishedAt ?? null;
  if (status === "published" && !publishedAt) publishedAt = now;

  // Keep the current slug out of its own history (see the header note) and
  // remember only slugs this post has actually been live at.
  const priorHistory = Array.isArray(existing?.slugHistory)
    ? existing.slugHistory.filter((value) => typeof value === "string")
    : [];
  const historySource =
    previousSlug && previousSlug !== slug
      ? [previousSlug, ...priorHistory]
      : priorHistory;
  const slugHistory = [...new Set(historySource)].filter(
    (value) => value && value !== slug
  ).slice(0, MAX_SLUG_HISTORY);

  const shared = {
    slug,
    slugHistory,
    title: fields.title,
    excerpt: fields.excerpt,
    bodyHtml: fields.bodyHtml,
    coverUrl: fields.coverUrl,
    coverAlt: fields.coverAlt,
    tags: fields.tags,
    author: fields.author,
    status,
    readingMinutes: fields.readingMinutes,
    publishedAt,
    updatedAt: now,
    updatedBy: actorEmail,
  };

  try {
    if (!existing) {
      const doc = { ...shared, createdAt: now, createdBy: actorEmail };
      const result = await posts.insertOne(doc);
      return {
        ok: true,
        post: serializeAdminPost({ ...doc, _id: result.insertedId }),
        previousSlug: null,
        created: true,
      };
    }

    await posts.updateOne({ _id: existing._id }, { $set: shared });
    const fresh = await posts.findOne({ _id: existing._id });
    return {
      ok: true,
      post: serializeAdminPost(fresh),
      previousSlug,
      created: false,
    };
  } catch (error) {
    if (error?.code === 11000) {
      return {
        ok: false,
        code: "slug_taken",
        message: `Another post already uses /blog/${slug}. Pick a different slug.`,
      };
    }
    console.error("[blogStore] could not save post:", error);
    return {
      ok: false,
      code: "save_failed",
      message: "Could not save the post. Try again in a moment.",
    };
  }
}

/**
 * Changes only a post's visibility — the "Publish" / "Hide" / "Unpublish"
 * buttons, which must not go through savePost (and therefore must not need a
 * valid body or revalidate a slug the admin did not touch).
 *
 * Returns `previousStatus` so the route knows which URLs to revalidate: taking a
 * post down has to clear /blog/<slug>, and publishing has to fill it.
 */
export async function setPostStatus({ id, status, actor = null } = {}) {
  if (!isBlogStatus(status)) {
    return {
      ok: false,
      code: "invalid_status",
      message: "That is not a status a post can have.",
    };
  }
  if (!ObjectId.isValid(String(id))) {
    return {
      ok: false,
      code: "not_found",
      message: "That post no longer exists. Refresh the list.",
    };
  }

  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const _id = new ObjectId(String(id));
    const existing = await posts.findOne({ _id });
    if (!existing) {
      return {
        ok: false,
        code: "not_found",
        message: "That post no longer exists. Refresh the list.",
      };
    }

    const now = new Date();
    const set = {
      status,
      updatedAt: now,
      updatedBy:
        (typeof actor?.email === "string" && actor.email) || actor?.uid || null,
    };
    // First publish only. Re-publishing later keeps the original date, so a post
    // returns to its old place in the list instead of jumping to the top.
    if (status === "published" && !existing.publishedAt) set.publishedAt = now;

    await posts.updateOne({ _id }, { $set: set });
    const fresh = await posts.findOne({ _id });

    return {
      ok: true,
      post: serializeAdminPost(fresh),
      previousStatus: isBlogStatus(existing.status) ? existing.status : "draft",
      slug: fresh?.slug ?? existing.slug ?? null,
    };
  } catch (error) {
    console.error("[blogStore] could not change post status:", error);
    return {
      ok: false,
      code: "save_failed",
      message: "Could not update the post. Try again in a moment.",
    };
  }
}

/**
 * Deletes one post and returns the deleted document, which the route needs for
 * two things: the audit entry, and the slug whose page must now 404.
 *
 * A hard delete, not a soft one: a blog post that was removed on purpose has no
 * reader-facing state to preserve, and a deleted document cannot linger in a
 * sitemap. The audit entry records the title and slug, so the loss is
 * recoverable by retyping rather than by a database restore.
 */
export async function deletePost({ id } = {}) {
  if (!ObjectId.isValid(String(id))) {
    return {
      ok: false,
      code: "not_found",
      message: "That post no longer exists. Refresh the list.",
    };
  }
  try {
    await ensureBlogIndexes();
    const posts = await getPostsCollection();
    const doc = await posts.findOneAndDelete({ _id: new ObjectId(String(id)) });
    if (!doc) {
      return {
        ok: false,
        code: "not_found",
        message: "That post no longer exists. Refresh the list.",
      };
    }
    return { ok: true, post: serializeAdminPost(doc) };
  } catch (error) {
    console.error("[blogStore] could not delete post:", error);
    return {
      ok: false,
      code: "save_failed",
      message: "Could not delete the post. Try again in a moment.",
    };
  }
}






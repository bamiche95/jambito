"use client";

import { useMemo, useState } from "react";
import {
  ArrowLeft,
  ExternalLink,
  Loader2,
  Save,
  Tag,
  Upload,
} from "lucide-react";
import {
  adminPost,
  adminUpload,
  formatDateTime,
} from "@/lib/adminClient";
import {
  BLOG_LIMITS,
  BLOG_MEDIA,
  BLOG_SLUG_MESSAGE,
  BLOG_STATUSES,
  BLOG_STATUS_HINTS,
  BLOG_STATUS_LABELS,
  formatBytes,
  isValidBlogSlug,
  slugifyTitle,
  type AdminBlogPost,
  type BlogMediaPayload,
  type BlogPostPayload,
  type BlogStatus,
} from "@/lib/blog";
import { cn } from "@/lib/utils";
import { NoticeBar } from "./AdminUi";
import AdminRichTextEditor from "./AdminRichTextEditor";

/**
 * The post editor.
 *
 * The one asymmetry worth knowing before reading the code: the slug is derived
 * from the title while it is untouched, and stops being derived the moment the
 * admin types in the slug field. A post's URL must not change because someone
 * fixed a typo in its headline — `savePost` pushes a changed slug onto
 * `slugHistory` and the old path 308s to the new one, but a URL nobody asked to
 * move is still a URL that moved.
 *
 * Nothing here validates "for real": `lib/blogStore.js` re-checks every rule and
 * answers with the message to show. The checks below exist so the obvious
 * mistakes ("no title", "no body", "that is not a slug") are caught without a
 * round trip.
 */
export default function AdminBlogEditor({
  token,
  post,
  defaultAuthor,
  onSaved,
  onCancel,
}: {
  token: string | null;
  post: AdminBlogPost | null;
  defaultAuthor: string;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(post?.title ?? "");
  const [slug, setSlug] = useState(post?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(Boolean(post));
  const [excerpt, setExcerpt] = useState(post?.excerpt ?? "");
  const [bodyHtml, setBodyHtml] = useState(post?.bodyHtml ?? "");
  const [coverUrl, setCoverUrl] = useState(post?.coverUrl ?? "");
  const [coverAlt, setCoverAlt] = useState(post?.coverAlt ?? "");
  const [tags, setTags] = useState((post?.tags ?? []).join(", "));
  const [author, setAuthor] = useState(post?.author ?? defaultAuthor);
  const [status, setStatus] = useState<BlogStatus>(post?.status ?? "draft");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // What the URL will be if this save goes through. Derived, not stored: the
  // admin sees the consequence of their typing before they commit to it.
  const effectiveSlug = useMemo(
    () => (slugTouched ? slug.trim() : slugifyTitle(title)),
    [slugTouched, slug, title]
  );
  const slugInvalid = effectiveSlug.length > 0 && !isValidBlogSlug(effectiveSlug);

  async function submit(nextStatus?: BlogStatus) {
    if (!token || saving) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setError("Give the post a title.");
      return;
    }
    if (!bodyHtml.trim() || bodyHtml === "<p></p>") {
      setError("Add some content to the post before saving.");
      return;
    }
    const cleanSlug = slugTouched ? slug.trim().toLowerCase() : "";
    if (cleanSlug && !isValidBlogSlug(cleanSlug)) {
      setError(BLOG_SLUG_MESSAGE);
      return;
    }

    setSaving(true);
    setError(null);
    const res = await adminPost<BlogPostPayload>("/api/admin/blog", token, {
      action: "save",
      post: {
        id: post?.id ?? undefined,
        title: cleanTitle,
        // Omitted while untouched, so the server keeps the stored slug on an
        // edit and derives one from the title on a create.
        slug: cleanSlug || undefined,
        excerpt: excerpt.trim(),
        bodyHtml,
        coverUrl: coverUrl.trim(),
        coverAlt: coverAlt.trim(),
        tags,
        author: author.trim(),
        status: nextStatus ?? status,
      },
    });
    setSaving(false);

    if (!res.ok || !res.data) {
      setError(res.message);
      return;
    }
    onSaved(res.data.message ?? "Post saved.");
  }

  /**
   * Uploads the chosen file and puts the returned path in the cover field.
   *
   * The size is checked here as well as on the server so an oversized file is
   * refused instantly instead of spending a minute of a slow connection to
   * upload 8 MB that will be rejected. The server check is the one that counts:
   * this one is only politeness.
   */
  async function uploadCover(file: File) {
    if (!token || uploading) return;
    if (file.size > BLOG_MEDIA.maxBytes) {
      setUploadError(
        `That image is ${formatBytes(file.size)}. The limit is ${formatBytes(
          BLOG_MEDIA.maxBytes
        )}.`
      );
      return;
    }
    setUploading(true);
    setUploadError(null);
    const res = await adminUpload<BlogMediaPayload>(
      "/api/admin/blog/media",
      token,
      file
    );
    setUploading(false);
    if (!res.ok || !res.data) {
      setUploadError(res.message);
      return;
    }
    setCoverUrl(res.data.url);
    setError(null);
  }

  return (
    <section className="mt-6 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={onCancel}
          className="flex items-center gap-1.5 text-sm font-medium text-slate-600 transition hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" />
          All posts
        </button>

        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={onCancel}
            className="rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-600 transition hover:bg-slate-50"
          >
            Cancel
          </button>
          {status !== "published" && (
            <button
              onClick={() => submit("published")}
              disabled={saving}
              className="rounded-lg border border-green-200 px-3 py-2 text-sm font-semibold text-green-700 transition hover:bg-green-50 disabled:opacity-50"
            >
              Save &amp; publish
            </button>
          )}
          <button
            onClick={() => submit()}
            disabled={saving}
            className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            {post ? "Save changes" : "Create post"}
          </button>
        </div>
      </div>

      <div>
        <h2 className="text-lg font-semibold text-slate-900">
          {post ? "Edit post" : "New post"}
        </h2>
        <p className="mt-0.5 text-xs text-slate-500">
          {post
            ? `Last saved ${formatDateTime(post.updatedAt)}${
                post.updatedBy ? ` by ${post.updatedBy}` : ""
              }.`
            : "Nothing is saved until you press create — a new post starts as a draft."}
        </p>
      </div>

      {error && (
        <NoticeBar
          notice={{ kind: "error", text: error }}
          onDismiss={() => setError(null)}
        />
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <label
              htmlFor="blog-title"
              className="text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              Title
            </label>
            <input
              id="blog-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={BLOG_LIMITS.title}
              placeholder="What the post is called"
              className="mt-1.5 w-full cursor-text rounded-lg border border-slate-200 px-3 py-2 text-lg font-semibold text-slate-900 caret-blue-600 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="mt-1 text-right text-[11px] text-slate-400">
              {title.length}/{BLOG_LIMITS.title}
            </p>

            <label
              htmlFor="blog-slug"
              className="mt-3 block text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              URL
            </label>
            <div className="mt-1.5 flex items-center overflow-hidden rounded-lg border border-slate-200">
              <span className="shrink-0 bg-slate-50 px-2.5 py-2 font-mono text-xs text-slate-500">
                /blog/
              </span>
              <input
                id="blog-slug"
                value={slugTouched ? slug : effectiveSlug}
                onChange={(event) => {
                  setSlugTouched(true);
                  setSlug(event.target.value.toLowerCase().replace(/\s+/g, "-"));
                }}
                placeholder="auto-from-the-title"
                className="w-full px-2 py-2 font-mono text-sm text-slate-800 focus:outline-none"
              />
            </div>
            <p
              className={cn(
                "mt-1 text-[11px]",
                slugInvalid ? "text-red-600" : "text-slate-400"
              )}
            >
              {slugInvalid
                ? BLOG_SLUG_MESSAGE
                : slugTouched
                  ? "Changing this moves the post. The old URL keeps working and redirects here permanently."
                  : "Taken from the title. Edit it to pin a URL before the first save."}
            </p>
            {post && post.slugHistory.length > 0 && (
              <p className="mt-1 text-[11px] text-slate-400">
                Old URLs still redirecting here:{" "}
                <span className="font-mono">
                  {post.slugHistory.map((old) => `/blog/${old}`).join(", ")}
                </span>
              </p>
            )}

            <label
              htmlFor="blog-excerpt"
              className="mt-3 block text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              Excerpt
            </label>
            <textarea
              id="blog-excerpt"
              value={excerpt}
              onChange={(event) => setExcerpt(event.target.value)}
              rows={3}
              maxLength={BLOG_LIMITS.excerpt}
              placeholder="One or two sentences for the card and search results"
              className="mt-1.5 w-full cursor-text rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 caret-blue-600 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="mt-1 flex items-center justify-between gap-3 text-[11px] text-slate-400">
              <span>Left empty, the first paragraph of the body is used.</span>
              <span className="shrink-0">
                {excerpt.length}/{BLOG_LIMITS.excerpt}
              </span>
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Body
              </p>
              <p className="text-[11px] text-slate-400">
                {bodyHtml.length.toLocaleString("en-GB")} characters
              </p>
            </div>
            <AdminRichTextEditor
              key={post?.id ?? "new"}
              value={post?.bodyHtml ?? ""}
              token={token}
              onChange={setBodyHtml}
            />
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <label
              htmlFor="blog-tags"
              className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              <Tag className="h-3.5 w-3.5" />
              Tags
            </label>
            <input
              id="blog-tags"
              value={tags}
              onChange={(event) => setTags(event.target.value)}
              placeholder="jamb-2026, study-plan, utme"
              className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:border-blue-400 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              Comma separated, up to {BLOG_LIMITS.tags}, {BLOG_LIMITS.tagLength}{" "}
              characters each. They decide which posts are suggested together.
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Visibility
            </p>
            <div className="mt-2 space-y-1.5">
              {BLOG_STATUSES.map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setStatus(value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition",
                    status === value
                      ? "border-blue-300 bg-blue-50 font-semibold text-blue-800"
                      : "border-slate-200 text-slate-600 hover:bg-slate-50"
                  )}
                >
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      value === "published"
                        ? "bg-green-500"
                        : value === "hidden"
                          ? "bg-amber-500"
                          : "bg-slate-300"
                    )}
                  />
                  {BLOG_STATUS_LABELS[value]}
                </button>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
              {BLOG_STATUS_HINTS[status]}
            </p>
            {post?.publishedAt && (
              <p className="mt-1 text-[11px] text-slate-400">
                First published {formatDateTime(post.publishedAt)}.
              </p>
            )}
            {post?.status === "published" && (
              <a
                href={`/blog/${post.slug}`}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:underline"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                View the live page
              </a>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <label
              htmlFor="blog-author"
              className="text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              Author
            </label>
            <input
              id="blog-author"
              value={author}
              onChange={(event) => setAuthor(event.target.value)}
              maxLength={BLOG_LIMITS.author}
              placeholder={defaultAuthor}
              className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:border-blue-400 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              Shown as “By …”. Left empty, it falls back to {defaultAuthor}.
            </p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-start justify-between gap-2">
              <label
                htmlFor="blog-cover"
                className="text-xs font-semibold uppercase tracking-wide text-slate-500"
              >
                Cover image
              </label>
              {coverUrl.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setCoverUrl("");
                    setUploadError(null);
                  }}
                  className="text-[11px] font-semibold text-slate-400 transition hover:text-rose-600"
                >
                  Remove
                </button>
              )}
            </div>

            {/*
              A <label for> rather than a button that calls input.click(): the
              browser opens the picker itself, so it works with a keyboard, on a
              phone, and in a browser that blocks synthetic clicks. The input is
              hidden visually, not from assistive tech.
            */}
            <div className="mt-2">
              <label
                htmlFor="blog-cover-file"
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100",
                  (uploading || !token) && "pointer-events-none opacity-60"
                )}
              >
                {uploading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {uploading ? "Uploading…" : "Upload image"}
              </label>
              <input
                id="blog-cover-file"
                type="file"
                accept={BLOG_MEDIA.accept}
                disabled={uploading || !token}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  // Cleared before the await, so choosing the same file again
                  // still fires a change event.
                  event.target.value = "";
                  if (file) void uploadCover(file);
                }}
                className="sr-only"
              />
              <span className="ml-2 text-[11px] text-slate-400">
                {BLOG_MEDIA.label}
              </span>
            </div>

            {uploadError && (
              <p className="mt-2 rounded-lg bg-rose-50 px-2 py-1.5 text-[11px] font-semibold text-rose-700">
                {uploadError}
              </p>
            )}

            <label
              htmlFor="blog-cover"
              className="mt-3 block text-[11px] font-semibold text-slate-400"
            >
              …or paste an image URL
            </label>
            <input
              id="blog-cover"
              value={coverUrl}
              onChange={(event) => setCoverUrl(event.target.value)}
              maxLength={BLOG_LIMITS.coverUrl}
              placeholder="https://…"
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:border-blue-400 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              Optional — no image, no banner. Uploads are served from this site;
              a full https:// URL is also accepted.
            </p>

            <label
              htmlFor="blog-cover-alt"
              className="mt-3 block text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              Cover description
            </label>
            <input
              id="blog-cover-alt"
              value={coverAlt}
              onChange={(event) => setCoverAlt(event.target.value)}
              maxLength={BLOG_LIMITS.coverAlt}
              placeholder="What the image shows, for screen readers"
              className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:border-blue-400 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              Worth filling in: it is the image&apos;s alt text and its caption
              credit.
            </p>

            {coverUrl.trim() && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={coverUrl.trim()}
                alt={coverAlt.trim() || "Cover preview"}
                className="mt-3 h-28 w-full rounded-lg border border-slate-200 object-cover"
              />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

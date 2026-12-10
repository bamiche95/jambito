"use client";

import { useEffect, useState } from "react";
import {
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Newspaper,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import {
  adminGet,
  adminPost,
  adminQuery,
  formatDateTime,
} from "@/lib/adminClient";
import {
  BLOG_STATUS_LABELS,
  type AdminBlogPayload,
  type AdminBlogPost,
  type BlogPostPayload,
  type BlogStatus,
} from "@/lib/blog";
import { cn } from "@/lib/utils";
import { NoticeBar } from "./AdminUi";
import AdminBlogEditor from "./AdminBlogEditor";

type Notice = { kind: "ok" | "error" | "info"; text: string };

const STATUS_STYLES: Record<BlogStatus, string> = {
  draft: "bg-slate-100 text-slate-600",
  published: "bg-green-100 text-green-700",
  hidden: "bg-amber-100 text-amber-800",
};

const FILTERS: { id: BlogStatus | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "published", label: "Published" },
  { id: "draft", label: "Drafts" },
  { id: "hidden", label: "Hidden" },
];

/**
 * The blog dashboard: one list, one editor, and the three actions that change
 * what the public sees.
 *
 * The list comes back with full bodies so opening a post for editing costs no
 * second request. That is a deliberate trade: a page of twenty posts with bodies
 * is a few hundred kilobytes on an admin screen, and it is the difference
 * between clicking a title and waiting again.
 *
 * Publishing, hiding and deleting each revalidate the public pages server-side
 * (see app/api/admin/blog/route.js), so what this panel reports is what /blog
 * serves the moment the request returns — no cache window to explain away.
 */
export default function AdminBlogPanel({
  token,
  onNotice,
}: {
  token: string | null;
  onNotice: (message: string, kind?: Notice["kind"]) => void;
}) {
  const [data, setData] = useState<AdminBlogPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<BlogStatus | "all">("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const [editing, setEditing] = useState<AdminBlogPost | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    async function load() {
      setLoading(true);
      const res = await adminGet<AdminBlogPayload>(
        `/api/admin/blog${adminQuery({ status, search, page })}`,
        token
      );
      if (cancelled) return;
      setLoading(false);
      if (!res.ok || !res.data) {
        setError(res.message);
        return;
      }
      setError(null);
      setData(res.data);
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [token, status, search, page, reloadKey]);

  async function changeStatus(post: AdminBlogPost, next: BlogStatus) {
    if (!token) return;
    setBusy(`status:${post.id}`);
    const res = await adminPost<BlogPostPayload>("/api/admin/blog", token, {
      action: "status",
      id: post.id,
      status: next,
    });
    setBusy(null);
    if (!res.ok || !res.data) {
      setNotice({ kind: "error", text: res.message });
      return;
    }
    setNotice({ kind: "ok", text: res.message });
    onNotice(res.message, "ok");
    setReloadKey((key) => key + 1);
  }

  async function remove(post: AdminBlogPost) {
    if (!token) return;
    setBusy(`delete:${post.id}`);
    const res = await adminPost<{ deleted: string | null; slug: string | null }>(
      "/api/admin/blog",
      token,
      { action: "delete", id: post.id }
    );
    setBusy(null);
    setConfirmId(null);
    if (!res.ok || !res.data) {
      setNotice({ kind: "error", text: res.message });
      return;
    }
    setNotice({ kind: "ok", text: res.message });
    onNotice(res.message, "ok");
    setReloadKey((key) => key + 1);
  }

  function saved(message: string) {
    setEditing(null);
    setNotice({ kind: "ok", text: message });
    onNotice(message, "ok");
    setReloadKey((key) => key + 1);
  }

  if (editing) {
    return (
      <AdminBlogEditor
        key={editing === "new" ? "new" : editing.id}
        token={token}
        post={editing === "new" ? null : editing}
        defaultAuthor={data?.defaultAuthor ?? "CBT Practice"}
        onSaved={saved}
        onCancel={() => setEditing(null)}
      />
    );
  }

  return (
    <section className="mt-6 space-y-4">
      {notice && <NoticeBar notice={notice} onDismiss={() => setNotice(null)} />}

      <div className="flex flex-wrap items-center gap-2">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(searchInput.trim());
            setPage(1);
          }}
          className="flex items-center gap-2"
        >
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search titles, slugs, excerpts"
              aria-label="Search posts"
              className="pl-9 pr-3 py-2 w-64 rounded-lg border border-slate-200 text-sm"
            />
          </div>
          <button
            type="submit"
            className="px-3 py-2 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
          >
            Search
          </button>
        </form>

        <div className="flex gap-1">
          {FILTERS.map((filter) => (
            <button
              key={filter.id}
              onClick={() => {
                setStatus(filter.id);
                setPage(1);
              }}
              className={cn(
                "px-3 py-1.5 rounded-full text-xs font-semibold transition",
                status === filter.id
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              )}
            >
              {filter.label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={() => setReloadKey((key) => key + 1)}
            className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-600 hover:bg-slate-50 transition"
          >
            <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
            Refresh
          </button>
          <button
            onClick={() => setEditing("new")}
            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 transition"
          >
            <Plus className="w-4 h-4" />
            New post
          </button>
        </div>
      </div>

      {error && <NoticeBar notice={{ kind: "error", text: error }} />}

      {!data && loading && (
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading the posts…
          </p>
        </div>
      )}

      {data && (
        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
            <p className="flex items-center gap-2 text-sm text-slate-600">
              <Newspaper className="w-4 h-4 text-slate-400" />
              {data.total} post{data.total === 1 ? "" : "s"}
            </p>
            <p className="text-xs text-slate-500">Page {data.page}</p>
          </div>

          {data.posts.length === 0 ? (
            <p className="px-5 py-12 text-center text-sm text-slate-500">
              {search
                ? `No post matches “${search}”.`
                : status === "all"
                  ? "No posts yet. Write the first one."
                  : `No ${BLOG_STATUS_LABELS[status].toLowerCase()} posts.`}
            </p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.posts.map((post) => (
                <BlogRow
                  key={post.id}
                  post={post}
                  busy={busy}
                  confirming={confirmId === post.id}
                  onEdit={() => setEditing(post)}
                  onStatus={(next) => changeStatus(post, next)}
                  onAskDelete={() => setConfirmId(post.id)}
                  onCancelDelete={() => setConfirmId(null)}
                  onDelete={() => remove(post)}
                />
              ))}
            </ul>
          )}

          <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-3">
            <button
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={data.page <= 1 || loading}
              className="px-3 py-1.5 rounded-lg border border-slate-200 text-sm text-slate-600 disabled:opacity-40 hover:bg-slate-50"
            >
              Previous
            </button>
            <button
              onClick={() => setPage((current) => current + 1)}
              disabled={!data.hasMore || loading}
              className="px-3 py-1.5 rounded-lg border border-slate-200 text-sm text-slate-600 disabled:opacity-40 hover:bg-slate-50"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * One row of the list. It owns nothing: every action is a callback so the panel
 * can keep a single `busy`/`confirming` state and one reload path.
 */
function BlogRow({
  post,
  busy,
  confirming,
  onEdit,
  onStatus,
  onAskDelete,
  onCancelDelete,
  onDelete,
}: {
  post: AdminBlogPost;
  busy: string | null;
  confirming: boolean;
  onEdit: () => void;
  onStatus: (next: BlogStatus) => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
}) {
  const pendingStatus = busy === `status:${post.id}`;
  const pendingDelete = busy === `delete:${post.id}`;
  const live = post.status === "published";

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide",
                STATUS_STYLES[post.status]
              )}
            >
              {BLOG_STATUS_LABELS[post.status]}
            </span>
            <p className="truncate text-sm font-semibold text-slate-900">
              {post.title}
            </p>
          </div>

          <p className="mt-1 font-mono text-xs text-slate-500">/blog/{post.slug}</p>

          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
            <span>{formatDateTime(post.updatedAt)}</span>
            {post.readingMinutes > 0 && <span>{post.readingMinutes} min read</span>}
            {post.tags.length > 0 && <span>{post.tags.join(" · ")}</span>}
            {post.slugHistory.length > 0 && (
              <span className="text-slate-400">
                {post.slugHistory.length} old URL
                {post.slugHistory.length === 1 ? "" : "s"} redirect here
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            onClick={onEdit}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </button>

          <button
            onClick={() => onStatus(live ? "hidden" : "published")}
            disabled={pendingStatus}
            className={cn(
              "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50",
              live
                ? "border-amber-200 text-amber-800 hover:bg-amber-50"
                : "border-green-200 text-green-700 hover:bg-green-50"
            )}
          >
            {pendingStatus ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : live ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            {live ? "Hide" : "Publish"}
          </button>

          {live && (
            <a
              href={`/blog/${post.slug}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              View
            </a>
          )}

          {confirming ? (
            <span className="flex items-center gap-1.5">
              <button
                onClick={onDelete}
                disabled={pendingDelete}
                className="flex items-center gap-1.5 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-red-700 disabled:opacity-50"
              >
                {pendingDelete && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Delete for good
              </button>
              <button
                onClick={onCancelDelete}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Keep
              </button>
            </span>
          ) : (
            <button
              onClick={onAskDelete}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-red-600 transition hover:bg-red-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

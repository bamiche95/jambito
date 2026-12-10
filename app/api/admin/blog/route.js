import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/serverAuth";
import { writeAudit } from "@/lib/adminUsers";
import {
  DEFAULT_AUTHOR,
  deletePost,
  listAdminPosts,
  savePost,
  setPostStatus,
} from "@/lib/blogStore";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The blog dashboard.
 *
 * GET  /api/admin/blog?status=&search=&page=  -> one page of posts, all statuses
 * POST /api/admin/blog { action: "save",   post: { ... } }
 * POST /api/admin/blog { action: "status", id, status }
 * POST /api/admin/blog { action: "delete", id }
 *
 * Separate from /api/admin (the per-user dispatcher) for the same reason as
 * /api/admin/pricing: a post has no target account. The audit entry goes to the
 * same trail, with the before/after in `details`.
 *
 * Every mutation revalidates the slugs it touched. The blog pages are ISR-cached
 * and so is the sitemap, so without this a freshly published post would 404 at
 * its own URL until the revalidate window elapsed — the one failure an admin
 * would never think to attribute to caching.
 */
export async function GET(request) {
  const auth = await requireAdmin(request);
  if (!auth) return forbidden();

  const { searchParams } = new URL(request.url);
  try {
    const result = await listAdminPosts({
      status: searchParams.get("status") ?? "all",
      search: searchParams.get("search") ?? "",
      page: searchParams.get("page") ?? 1,
      limit: searchParams.get("limit") ?? undefined,
    });
    return NextResponse.json(
      { success: true, ...result, defaultAuthor: DEFAULT_AUTHOR },
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error("GET /api/admin/blog error:", error);
    return NextResponse.json(
      {
        success: false,
        message:
          "Could not load the posts. The database did not answer — try again.",
      },
      { status: 503, headers: NO_STORE }
    );
  }
}

export async function POST(request) {
  const auth = await requireAdmin(request);
  if (!auth) return forbidden();

  const body = await request.json().catch(() => ({}));
  const actor = {
    uid: auth.decoded.uid,
    email: auth.decoded.email ?? auth.user?.email ?? null,
  };
  const action = typeof body?.action === "string" ? body.action : "save";

  try {
    if (action === "save") {
      // The editor sends the post under `post`; accepting a flat body too keeps
      // curl and any older caller working.
      const input = body?.post && typeof body.post === "object" ? body.post : body;
      const result = await savePost({ id: input?.id ?? null, input, actor });

      if (!result.ok) return failure(result);

      const post = result.post;
      revalidatePost(post?.slug);
      if (result.previousSlug && result.previousSlug !== post?.slug) {
        revalidatePost(result.previousSlug);
      }

      await writeAudit({
        actor,
        action: result.created ? "createPost" : "updatePost",
        details: {
          slug: post?.slug ?? null,
          previousSlug: result.previousSlug ?? null,
          title: post?.title ?? null,
          status: post?.status ?? null,
        },
      });

      return NextResponse.json(
        {
          success: true,
          post,
          previousSlug: result.previousSlug ?? null,
          message: result.created
            ? `Post created at /blog/${post?.slug}.`
            : `Post saved. ${
                post?.status === "published"
                  ? "It is live."
                  : "It is not public."
              }`,
        },
        { headers: NO_STORE }
      );
    }

    if (action === "status") {
      const result = await setPostStatus({
        id: body?.id,
        status: body?.status,
        actor,
      });

      if (!result.ok) return failure(result);

      const post = result.post;
      revalidatePost(post?.slug ?? result.slug);

      await writeAudit({
        actor,
        action: "setPostStatus",
        details: {
          slug: post?.slug ?? null,
          title: post?.title ?? null,
          from: result.previousStatus,
          to: post?.status ?? null,
        },
      });

      return NextResponse.json(
        {
          success: true,
          post,
          message:
            post?.status === "published"
              ? `Published at /blog/${post?.slug}.`
              : post?.status === "hidden"
                ? `Hidden: /blog/${post?.slug} now returns 404.`
                : "Moved back to drafts. It is no longer public.",
        },
        { headers: NO_STORE }
      );
    }

    if (action === "delete") {
      const result = await deletePost({ id: body?.id });
      if (!result.ok) return failure(result);

      const post = result.post;
      revalidatePost(post?.slug);

      await writeAudit({
        actor,
        action: "deletePost",
        details: {
          slug: post?.slug ?? null,
          title: post?.title ?? null,
          status: post?.status ?? null,
        },
      });

      return NextResponse.json(
        {
          success: true,
          deleted: post?.id ?? null,
          slug: post?.slug ?? null,
          message: `Deleted “${post?.title ?? "the post"}”.`,
        },
        { headers: NO_STORE }
      );
    }

    return NextResponse.json(
      { success: false, message: `Unknown action: ${action}` },
      { status: 400, headers: NO_STORE }
    );
  } catch (error) {
    console.error(`POST /api/admin/blog (${action}) error:`, error);
    return NextResponse.json(
      { success: false, message: "Failed to update the blog" },
      { status: 500, headers: NO_STORE }
    );
  }
}

/**
 * Clears every cached artefact that mentions one slug.
 *
 * The index, the post page and the sitemap are three separate caches; missing
 * any one of them leaves a post that exists but cannot be found, or a sitemap
 * that advertises a 404.
 */
function revalidatePost(slug) {
  revalidatePath("/blog");
  revalidatePath("/sitemap.xml");
  if (typeof slug === "string" && slug) revalidatePath(`/blog/${slug}`);
}

function failure(result) {
  return NextResponse.json(
    {
      success: false,
      code: result.code,
      message: result.message,
      post: result.post ?? null,
    },
    { status: 400, headers: NO_STORE }
  );
}

function forbidden() {
  return NextResponse.json(
    { success: false, message: "Forbidden" },
    { status: 403, headers: NO_STORE }
  );
}


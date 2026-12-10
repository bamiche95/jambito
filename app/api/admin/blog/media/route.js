import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/serverAuth";
import { writeAudit } from "@/lib/adminUsers";
import { BLOG_MEDIA, formatBytes, mediaPath } from "@/lib/blog";
import { saveMedia } from "@/lib/mediaStore";

export const dynamic = "force-dynamic";

/**
 * Image upload for the blog editor.
 *
 *   POST /api/admin/blog/media   (multipart/form-data, field `file`)
 *   -> { success, id, url, contentType, bytes, created }
 *
 * `multipart/form-data` rather than a JSON base64 body: base64 inflates a 4 MB
 * image to 5.4 MB and would push the request over the platform's 4.5 MB limit,
 * so the format the browser sends natively is also the only one that fits. That
 * is why lib/adminClient.ts has a separate `adminUpload` — the shared
 * `adminRequest` sets `Content-Type: application/json` whenever there is a body,
 * and the browser must be allowed to set the boundary itself.
 *
 * The file itself is validated in lib/mediaStore.js by its magic bytes, not by
 * the `Content-Type` the browser supplied, and the audit entry records the
 * upload without the bytes.
 */

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Vercel's hard cap is 4.5 MB on the whole request body; anything past this
 * cannot be a legal upload and is refused before `formData()` buffers it. The
 * slack covers multipart headers and the other fields.
 */
const MAX_REQUEST_BYTES = BLOG_MEDIA.maxBytes + 128 * 1024;

export async function POST(request) {
  const auth = await requireAdmin(request);
  if (!auth) return forbidden();

  const actor = {
    uid: auth.decoded.uid,
    email: auth.decoded.email ?? auth.user?.email ?? null,
  };

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    return NextResponse.json(
      { success: false, code: "too_large", message: tooLargeMessage() },
      { status: 413, headers: NO_STORE }
    );
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      {
        success: false,
        code: "invalid_body",
        message: "Send the image as multipart/form-data under the field “file”.",
      },
      { status: 400, headers: NO_STORE }
    );
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json(
      { success: false, code: "no_file", message: "Choose an image to upload." },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const data = Buffer.from(await file.arrayBuffer());
    const result = await saveMedia({
      data,
      actor,
      originalName: file.name,
    });

    if (!result.ok) {
      return NextResponse.json(
        { success: false, code: result.code, message: result.message },
        { status: result.code === "too_large" ? 413 : 400, headers: NO_STORE }
      );
    }

    const { id, contentType, bytes, created } = result.media;
    const url = mediaPath(id);

    await writeAudit({
      actor,
      action: "uploadBlogMedia",
      details: {
        id,
        url,
        contentType,
        bytes,
        // False means the identical bytes were already stored; worth knowing in
        // the trail, because it is the one upload that cost nothing.
        deduplicated: !created,
        filename: typeof file.name === "string" ? file.name.slice(0, 200) : null,
      },
    });

    return NextResponse.json(
      {
        success: true,
        id,
        url,
        contentType,
        bytes,
        created,
        message: created
          ? `Uploaded (${formatBytes(bytes)}).`
          : "That image was already uploaded; the same URL is reused.",
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error("POST /api/admin/blog/media error:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Could not store the image. Try again in a moment.",
      },
      { status: 500, headers: NO_STORE }
    );
  }
}

function tooLargeMessage() {
  return `That image is larger than ${formatBytes(BLOG_MEDIA.maxBytes)}. Resize it and try again.`;
}

function forbidden() {
  return NextResponse.json(
    { success: false, message: "Forbidden" },
    { status: 403, headers: NO_STORE }
  );
}

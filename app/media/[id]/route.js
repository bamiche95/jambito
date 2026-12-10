import { getMediaById } from "@/lib/mediaStore";

/**
 * Serves one uploaded blog image.
 *
 *   GET /media/<sha256>  -> the bytes, cached forever
 *
 * Public and unauthenticated by design: a post is a public page, and a cover
 * that needs a token would render as a broken image for every reader and for
 * every crawler fetching `og:image`.
 *
 * The cache header is `immutable` because the URL is the SHA-256 of the content
 * (see lib/mediaStore.js). Nothing can ever be served at this path except the
 * bytes it names, so a year-long cache is a statement of fact rather than a
 * guess about how long the file will stay current — and a re-upload of a revised
 * picture necessarily produces a different id and therefore a different URL.
 *
 * `X-Content-Type-Options: nosniff` matters more here than on a static asset:
 * the `Content-Type` comes from our own magic-byte sniff rather than from the
 * file extension, and nosniff stops a browser from second-guessing it.
 */

/** Long enough to be "forever" for a browser; `immutable` makes it a no-op. */
const ONE_YEAR = 31_536_000;

const NOT_FOUND = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export async function GET(request, { params }) {
  const { id } = await params;

  let media;
  try {
    media = await getMediaById(id);
  } catch (error) {
    // A database blip is not a 404: answer 503 and refuse to cache it, so the
    // next request gets a real answer instead of a pinned error.
    console.error("GET /media/[id] error:", error);
    return new Response("Image unavailable", {
      status: 503,
      headers: { ...NOT_FOUND, "Retry-After": "30" },
    });
  }

  if (!media) {
    return new Response("Not found", { status: 404, headers: NOT_FOUND });
  }

  // The id is the checksum of the bytes, so it is also the strongest possible
  // validator: if the client already holds this version, there is nothing to send.
  const etag = `"${media.id}"`;
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": `public, max-age=${ONE_YEAR}, immutable`,
      },
    });
  }

  const extension = media.contentType.split("/")[1] ?? "bin";

  return new Response(media.bytes, {
    status: 200,
    headers: {
      "Content-Type": media.contentType,
      "Content-Length": String(media.size),
      "Content-Disposition": `inline; filename="${media.id}.${extension}"`,
      ETag: etag,
      "Cache-Control": `public, max-age=${ONE_YEAR}, immutable`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

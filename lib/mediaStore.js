import { createHash, randomUUID } from "node:crypto";
import { getMongoClient } from "@/lib/mongodb";
import { BLOG_MEDIA } from "@/lib/blog";

/**
 * Blog image storage.
 *
 *   db "jambito", collection "blogMedia"
 *   { _id: "<sha256 hex>", contentType, bytes, size, uploadedAt, uploadedBy,
 *     originalName, uploadId }
 *
 * Images live in MongoDB rather than on disk because the app is deployed to
 * Vercel, where the filesystem is read-only apart from `/tmp` and no two
 * invocations share it. The database is already the one piece of state the app
 * owns, and a cover image is stored next to the post that points at it, so a
 * restore restores both. A 4 MB ceiling keeps every document comfortably under
 * Mongo's 16 MB limit.
 *
 * `_id` is the SHA-256 of the bytes, which buys three things at once:
 *
 *   1. Dedupe. Re-uploading the same picture is an upsert onto the same row, so
 *      the collection does not fill with copies of one logo.
 *   2. Immutability by construction. The URL names the content, so the content
 *      behind a URL can never change — which is what makes
 *      `Cache-Control: immutable` (app/media/[id]/route.js) honest rather than
 *      a promise a later re-upload could break.
 *   3. A free integrity check: the id is the checksum of what was stored.
 *
 * Trade-off, stated plainly: an upload that is never attached to a post stays
 * here. A new post has no id at upload time, so the file cannot be tied to a
 * draft before it is saved, and a "delete the orphans" sweep would risk deleting
 * an image pasted into a post whose save has not happened yet. Four-megabyte
 * orphans are cheaper than the failure mode of a cover that 404s.
 */

const DB_NAME = "jambito";
const MEDIA_COLLECTION = "blogMedia";

/** An id is a lowercase hex SHA-256 and nothing else. */
const MEDIA_ID_PATTERN = /^[a-f0-9]{64}$/;

export async function getMediaCollection() {
  const client = await getMongoClient();
  return client.db(DB_NAME).collection(MEDIA_COLLECTION);
}

let indexPromise = null;

/**
 * `uploadedAt` backs the "what is in storage, and how much of it" listing an
 * operator will eventually want. The `_id` index is free (Mongo creates it) and
 * is the only one the read path uses, so this is deliberately just the one.
 */
export async function ensureMediaIndexes() {
  if (!indexPromise) {
    indexPromise = (async () => {
      const media = await getMediaCollection();
      await media.createIndex({ uploadedAt: -1 }, { name: "uploadedAt_desc" });
    })().catch((error) => {
      console.error("[mediaStore] could not create indexes:", error);
    });
  }
  return indexPromise;
}

/**
 * What the bytes actually are, as opposed to what the browser claimed.
 *
 * Every accepted format starts with a fixed signature, so the parser only has to
 * read a handful of bytes. Returning `null` for anything else is the whole
 * allow-list — notably SVG, which is a document that can run script on our own
 * origin, and HTML mislabelled as an image, which is the same problem wearing a
 * different extension.
 */
function sniffImageType(buffer) {
  const at = (offset, length) =>
    buffer.length >= offset + length
      ? buffer.subarray(offset, offset + length)
      : Buffer.alloc(0);
  const ascii = (offset, length) => at(offset, length).toString("latin1");

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "image/png";
  }
  // JPEG: FF D8 FF, the start-of-image marker every JPEG begins with.
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "image/jpeg";
  }
  // GIF: "GIF87a" or "GIF89a".
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") {
    return "image/gif";
  }
  // WebP: a RIFF container whose form type is WEBP.
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    return "image/webp";
  }
  // AVIF: an ISO base-media file (`ftyp` box) whose brand is avif/avis. The
  // brand may also be listed later as a compatible brand, which is how some
  // encoders write it — so scan the box's brand list rather than just the
  // primary brand.
  if (ascii(4, 4) === "ftyp") {
    const boxSize = Math.min(at(0, 4).readUInt32BE(0) || 0, buffer.length);
    const brands = ascii(8, Math.max(0, boxSize - 8));
    if (brands.includes("avif") || brands.includes("avis")) return "image/avif";
  }
  return null;
}


/**
 * Stores one upload and returns the URL to put in a post.
 *
 * The order matters for cost: emptiness and size are two comparisons, the MIME
 * sniff reads at most a few dozen bytes, and only a file that survives both is
 * hashed in full. A rejected upload never allocates a digest or touches Mongo.
 */
export async function saveMedia({ data, actor = null, originalName = null } = {}) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  if (buffer.length === 0) {
    return { ok: false, code: "empty_file", message: "That file is empty." };
  }
  if (buffer.length > BLOG_MEDIA.maxBytes) {
    const mb = Math.floor(BLOG_MEDIA.maxBytes / (1024 * 1024));
    return {
      ok: false,
      code: "too_large",
      message: `That image is larger than ${mb} MB. Resize it and try again.`,
    };
  }

  const contentType = sniffImageType(buffer);
  if (!contentType) {
    return {
      ok: false,
      code: "unsupported_type",
      message: `That file is not a supported image. Use ${BLOG_MEDIA.label}.`,
    };
  }

  const id = createHash("sha256").update(buffer).digest("hex");
  const collection = await getMediaCollection();

  // `$setOnInsert` rather than `$set`: the first upload of a picture records who
  // sent it and when; every later identical upload leaves that record alone,
  // because nothing about the stored document has changed.
  const result = await collection.updateOne(
    { _id: id },
    {
      $setOnInsert: {
        contentType,
        bytes: buffer,
        size: buffer.length,
        originalName:
          typeof originalName === "string" ? originalName.slice(0, 200) : null,
        uploadedAt: new Date(),
        uploadedBy: actor?.email ?? actor?.uid ?? null,
        uploadId: randomUUID(),
      },
    },
    { upsert: true }
  );

  // Not awaited before the write above: the index is a convenience for future
  // admin listings and must not be able to fail an upload.
  await ensureMediaIndexes();

  return {
    ok: true,
    media: {
      id,
      contentType,
      bytes: buffer.length,
      created: result.upsertedCount > 0,
    },
  };
}

/**
 * One stored image, or `null`.
 *
 * A malformed id is answered without a database round trip: `/media/../../etc`
 * is not a document and never will be, and asking Mongo about it only turns a
 * cheap 404 into a query. Everything that reaches the collection is 64 hex
 * characters, so the value is safe to pass through as a query as-is.
 */
export async function getMediaById(id) {
  if (typeof id !== "string" || !MEDIA_ID_PATTERN.test(id)) return null;

  const collection = await getMediaCollection();
  const doc = await collection.findOne(
    { _id: id },
    { projection: { contentType: 1, bytes: 1 } }
  );
  if (!doc?.bytes) return null;

  // The driver hands back BSON Binary for what was written as a Buffer; both
  // expose the same underlying bytes, so normalise once here.
  const body = Buffer.isBuffer(doc.bytes)
    ? doc.bytes
    : Buffer.from(doc.bytes.buffer ?? doc.bytes);

  return {
    id,
    contentType:
      typeof doc.contentType === "string" ? doc.contentType : "application/octet-stream",
    bytes: body,
    size: body.length,
  };
}

export { MEDIA_ID_PATTERN };

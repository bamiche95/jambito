import sanitizeHtml from "sanitize-html";

/**
 * Rich-text handling for blog posts.
 *
 * The admin editor sends HTML, and HTML from a form field is exactly as
 * trustworthy as a query-string parameter — admin-only does not mean
 * well-formed. So the stored body is never the string the browser sent: it is
 * this module's output, produced by an allow-list sanitizer that runs on the
 * server, in the API route, before the value ever reaches Mongo. The public
 * pages then re-sanitize on read as well, because the database can hold
 * documents written by an older version of this file (or by hand).
 *
 * Only two things need guarding, and both are covered by an allow-list:
 *   - element/attribute names  -> `allowedTags` / `allowedAttributes`
 *   - URL schemes              -> `allowedSchemes`, so `javascript:` and `data:`
 *                                 hrefs are dropped, not merely escaped
 *
 * Anything not named below is removed. Text inside a removed tag is kept
 * (`disallowedTagsMode: "discard"`), except inside script-like tags, whose
 * *contents* sanitize-html drops as a whole.
 */

/**
 * Allowed elements.
 *
 * Deliberately a subset of what the Tiptap toolbar can produce, plus the inline
 * formatting a paste can introduce. Notably absent:
 *   - `h1` — the page owns the single `<h1>` (the post title), so body headings
 *            start at `h2`; pasted `h1`s are demoted rather than duplicated
 *   - `script`, `style`, `iframe`, `object`, `embed`, `form` — never content
 *   - `style` attributes anywhere: a pasted `color`/`position` pair is how a
 *     "formatted" post breaks the layout of every page it appears on
 */
const ALLOWED_TAGS = [
  "h2",
  "h3",
  "h4",
  "p",
  "ul",
  "ol",
  "li",
  "blockquote",
  "strong",
  "em",
  "u",
  "s",
  "a",
  "code",
  "pre",
  "br",
  "hr",
  "img",
];

/**
 * Allowed attributes per element — nothing global.
 *
 * `rel` and `target` are listed on links only so the transform below can
 * rewrite them; the values the admin typed are never trusted verbatim.
 */
const ALLOWED_ATTRIBUTES = {
  a: ["href", "title", "target", "rel"],
  img: ["src", "alt", "title", "width", "height", "loading"],
  code: ["class"],
};

/**
 * Classes are allowed ONLY on `code`, and only syntax-highlighting ones
 * (`language-js`). No other element has `class` in `allowedAttributes`, so this
 * cannot leak a layout class into the post body.
 */
const ALLOWED_CLASSES = { code: ["language-*"] };

/**
 * URL schemes. `http`/`https`/`mailto`/`tel` for links; images are narrowed to
 * `http`/`https` because `mailto:` in an `src` is nonsense, and a `data:` URI is
 * a script-adjacent payload vector — a base64 SVG can carry script.
 *
 * `allowProtocolRelative: false` rejects `//evil.example/x`, which inherits the
 * page scheme and is easy to overlook when eyeballing a URL.
 */
const ALLOWED_SCHEMES = ["http", "https", "mailto", "tel"];
const ALLOWED_SCHEMES_BY_TAG = { img: ["http", "https"] };

/**
 * Per-element rewrites, applied before attribute filtering:
 *
 *   - `h1`/`h5`/`h6` are demoted so the heading outline never skips a level
 *     (the title is the `h1`, so `h4` is the deepest level a body may use)
 *   - `b`/`i` become `strong`/`em`, so stored HTML has one spelling per meaning
 *     and the prose CSS only has to style two selectors
 *   - links always get `rel="noopener noreferrer"`; `target` survives only when
 *     it is exactly `_blank`, so another value cannot address a browsing context
 *   - images are forced to `loading="lazy"` and given an empty `alt` when the
 *     admin left it blank — a missing `alt` is an accessibility bug, an empty
 *     one is a correct "decorative" claim
 */
const TRANSFORM_TAGS = {
  h1: () => ({ tagName: "h2", attribs: {} }),
  h5: () => ({ tagName: "h4", attribs: {} }),
  h6: () => ({ tagName: "h4", attribs: {} }),
  b: () => ({ tagName: "strong", attribs: {} }),
  i: () => ({ tagName: "em", attribs: {} }),
  a: (tagName, attribs) => ({
    tagName,
    attribs: {
      ...attribs,
      rel: "noopener noreferrer",
      ...(attribs.target === "_blank" ? { target: "_blank" } : {}),
    },
  }),
  img: (tagName, attribs) => ({
    tagName,
    attribs: {
      ...attribs,
      alt: typeof attribs.alt === "string" ? attribs.alt : "",
      loading: "lazy",
    },
  }),
};

const BASE_OPTIONS = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: ALLOWED_ATTRIBUTES,
  allowedClasses: ALLOWED_CLASSES,
  allowedSchemes: ALLOWED_SCHEMES,
  allowedSchemesByTag: ALLOWED_SCHEMES_BY_TAG,
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  transformTags: TRANSFORM_TAGS,
  /**
   * An `<img>` whose `src` was just rejected — a `data:` URI or a protocol the
   * allow-list refuses — would otherwise survive as a broken-image icon.
   * Dropping the element keeps the body honest.
   *
   * Note that a ROOT-RELATIVE `src` survives this filter: sanitize-html only
   * applies the scheme allow-list to absolute URLs, which is exactly what the
   * blog wants, because uploads are served from `/media/<sha256>` on this same
   * origin (app/media/[id]/route.js). A `//host/x` protocol-relative URL is
   * still refused by `allowProtocolRelative: false`, and `data:` is refused by
   * `ALLOWED_SCHEMES_BY_TAG`.
   */
  exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
};

/**
 * Cleans a post body. The only function that may produce HTML destined for
 * `dangerouslySetInnerHTML`.
 *
 * Accepts anything (a JSON body can hold numbers, arrays, nulls) and always
 * returns a string, so callers never have to guard before rendering.
 */
export function sanitizeRichText(html) {
  if (typeof html !== "string" || html.trim() === "") return "";
  return sanitizeHtml(html, BASE_OPTIONS);
}

/**
 * The body as plain text — tags removed, entities decoded, whitespace collapsed
 * to single spaces.
 *
 * This is what the word count, the fallback excerpt and the "is this post
 * actually empty?" check all read: a body of `<p></p>` is valid HTML but no
 * content, and shipping it would put a blank post on /blog.
 */
export function richTextToPlainText(html) {
  if (typeof html !== "string" || html.trim() === "") return "";
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} });
  return text.replace(/\s+/g, " ").trim();
}

/** Word count of a body, measured by whitespace runs in the plain text. */
export function countWords(html) {
  const text = richTextToPlainText(html);
  if (!text) return 0;
  return text.split(" ").length;
}

/**
 * Reading time in whole minutes, floored at 1.
 *
 * 200 words per minute is the commonly quoted adult prose average; the floor
 * exists so a two-line post never claims to be a 0-minute read.
 */
export function estimateReadingMinutes(html) {
  const words = countWords(html);
  if (words === 0) return 0;
  return Math.max(1, Math.round(words / 200));
}

/**
 * Cuts text at a word boundary at or below `max`, appending an ellipsis only
 * when something was actually removed.
 */
export function truncateText(text, max = 200) {
  const value = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!value || value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const body = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${body.replace(/[\s,;:.!?-]+$/, "")}…`;
}

/**
 * A meta-description-sized summary of a post.
 *
 * Prefers the admin's excerpt and falls back to the opening of the body, so a
 * post can never ship with an empty description — Google then invents its own
 * snippet, which is worse than a truncated one. `description` is the shorter
 * target for `<meta name="description">`; the card excerpt has more room.
 */
export function deriveExcerpt({ excerpt, bodyHtml, max = 200 } = {}) {
  const given =
    typeof excerpt === "string" ? excerpt.replace(/\s+/g, " ").trim() : "";
  if (given) return truncateText(given, max);
  return truncateText(richTextToPlainText(bodyHtml), max);
}


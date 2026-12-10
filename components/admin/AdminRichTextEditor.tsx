"use client";

import { useState, type ReactNode } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import {
  Bold,
  Code2,
  Eraser,
  Heading2,
  Heading3,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Minus,
  Quote,
  Redo2,
  Strikethrough,
  Underline,
  Undo2,
  Upload,
} from "lucide-react";
import { adminUpload } from "@/lib/adminClient";
import {
  BLOG_MEDIA,
  formatBytes,
  isMediaPath,
  type BlogMediaPayload,
} from "@/lib/blog";
import { cn } from "@/lib/utils";

/**
 * The post body editor.
 *
 * Tiptap, configured to emit only what `lib/richText.js` allows: the toolbar
 * offers the same set (h2-h4, lists, quote, code, http(s) links, hosted
 * images) and nothing the server would strip. That is the reason the body is
 * WYSIWYG at all — an admin who watches their formatting survive the save does
 * not have to guess what the sanitizer did to it.
 *
 * `value` seeds the document once, on mount: the panel keys this component per
 * post, so switching posts remounts the editor instead of patching a document
 * under a live cursor.
 *
 * The editing surface carries the same `.blog-body` class as the published
 * post, so the spacing and heading sizes here are the reader's, not a second
 * approximation of them.
 */
export default function AdminRichTextEditor({
  value,
  token,
  onChange,
}: {
  value: string;
  token: string | null;
  onChange: (html: string) => void;
}) {
  const editor = useEditor({
    // Next renders this on the server first; without this the editor would
    // also mount on the client during hydration and React reports a mismatch.
    immediatelyRender: false,
    // Tiptap 3 no longer re-renders the component per transaction, which would
    // leave the toolbar showing the marks of the previous cursor position.
    shouldRerenderOnTransaction: true,
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3, 4] },
        link: {
          // A link inside an editor is something to edit, not to follow.
          openOnClick: false,
          autolink: true,
          HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
        },
      }),
      // Base64 images are refused by the sanitizer, so the panel accepts a
      // hosted URL or an upload of our own — never an inline data: URI, which
      // would bloat the post document and could carry a script-bearing SVG.
      Image.configure({ allowBase64: false }),
    ],
    content: value,
    editorProps: {
      attributes: {
        class: "blog-body min-h-[22rem] px-4 py-3 focus:outline-none",
        "aria-label": "Post body",
      },
    },
    onUpdate: ({ editor: instance }) => onChange(instance.getHTML()),
  });

  const [panel, setPanel] = useState<"link" | "image" | null>(null);
  const [linkInput, setLinkInput] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [imageAlt, setImageAlt] = useState("");
  const [panelError, setPanelError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  if (!editor) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white px-4 py-6 text-sm text-slate-400">
        Loading the editor…
      </div>
    );
  }

  function togglePanel(next: "link" | "image") {
    setPanelError(null);
    setPanel((current) => (current === next ? null : next));
    if (next === "link" && panel !== "link") {
      setLinkInput(editor?.getAttributes("link").href ?? "");
    }
    if (next === "image" && panel !== "image") {
      setImageUrl("");
      setImageAlt("");
    }
  }

  /** `https://` and `mailto:` survive the sanitizer; a bare domain does not. */
  function normalizeHref(raw: string): string | null {
    const url = raw.trim();
    if (!url) return null;
    if (/^(https?:\/\/|mailto:|tel:)/i.test(url)) return url;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url)) return `mailto:${url}`;
    if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(url)) return `https://${url}`;
    return null;
  }

  function applyLink() {
    if (!editor) return;
    const href = normalizeHref(linkInput);
    if (!href) {
      setPanelError("Use a full link, such as https://example.com/page.");
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    setPanel(null);
    setLinkInput("");
    setPanelError(null);
  }

  function removeLink() {
    if (!editor) return;
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
    setPanel(null);
    setLinkInput("");
    setPanelError(null);
  }

  /**
   * Uploads a file and inserts it straight into the body.
   *
   * Inserted immediately rather than parked in the URL field, because the panel
   * closes on insert: an admin who picked a file has already made the decision
   * the URL field exists to express.
   */
  async function uploadImage(file: File) {
    if (!editor || !token || uploading) return;
    if (file.size > BLOG_MEDIA.maxBytes) {
      setPanelError(
        `That image is ${formatBytes(file.size)}. The limit is ${formatBytes(
          BLOG_MEDIA.maxBytes
        )}.`
      );
      return;
    }
    setUploading(true);
    setPanelError(null);
    const res = await adminUpload<BlogMediaPayload>(
      "/api/admin/blog/media",
      token,
      file
    );
    setUploading(false);
    if (!res.ok || !res.data) {
      setPanelError(res.message);
      return;
    }
    // The alt text the admin typed is kept for the image that just landed; the
    // URL field is cleared because it no longer describes what is on screen.
    editor
      .chain()
      .focus()
      .setImage({ src: res.data.url, alt: imageAlt.trim() })
      .run();
    setImageUrl("");
    setPanelError(null);
  }

  function insertImage() {
    if (!editor) return;
    const typed = imageUrl.trim();
    // Our own uploads are stored as a root-relative `/media/<sha256>`, which
    // `normalizeHref` would otherwise turn into a nonsense https:// URL. It is
    // matched strictly — the same shape lib/blogStore.js accepts for a cover —
    // so the relative case cannot be used to smuggle in anything else.
    const src = isMediaPath(typed) ? typed : normalizeHref(typed);
    if (!src || !/^(https?:\/\/|\/media\/)/i.test(src)) {
      setPanelError(
        "An image needs a full https:// URL, or upload one from this panel."
      );
      return;
    }
    editor.chain().focus().setImage({ src, alt: imageAlt.trim() }).run();
    setPanel(null);
    setImageUrl("");
    setImageAlt("");
    setPanelError(null);
  }

  const chain = editor.chain().focus();

  return (
    <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 px-2 py-1.5">
        <ToolButton
          label="Bold"
          active={editor.isActive("bold")}
          onClick={() => chain.toggleBold().run()}
        >
          <Bold className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Italic"
          active={editor.isActive("italic")}
          onClick={() => chain.toggleItalic().run()}
        >
          <Italic className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Underline"
          active={editor.isActive("underline")}
          onClick={() => chain.toggleUnderline().run()}
        >
          <Underline className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Strikethrough"
          active={editor.isActive("strike")}
          onClick={() => chain.toggleStrike().run()}
        >
          <Strikethrough className="h-4 w-4" />
        </ToolButton>

        <ToolDivider />

        <ToolButton
          label="Heading"
          active={editor.isActive("heading", { level: 2 })}
          onClick={() => chain.toggleHeading({ level: 2 }).run()}
        >
          <Heading2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Subheading"
          active={editor.isActive("heading", { level: 3 })}
          onClick={() => chain.toggleHeading({ level: 3 }).run()}
        >
          <Heading3 className="h-4 w-4" />
        </ToolButton>

        <ToolDivider />

        <ToolButton
          label="Bullet list"
          active={editor.isActive("bulletList")}
          onClick={() => chain.toggleBulletList().run()}
        >
          <List className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Numbered list"
          active={editor.isActive("orderedList")}
          onClick={() => chain.toggleOrderedList().run()}
        >
          <ListOrdered className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Quote"
          active={editor.isActive("blockquote")}
          onClick={() => chain.toggleBlockquote().run()}
        >
          <Quote className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Code block"
          active={editor.isActive("codeBlock")}
          onClick={() => chain.toggleCodeBlock().run()}
        >
          <Code2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Divider"
          active={false}
          onClick={() => chain.setHorizontalRule().run()}
        >
          <Minus className="h-4 w-4" />
        </ToolButton>

        <ToolDivider />

        <ToolButton
          label="Link"
          active={editor.isActive("link") || panel === "link"}
          onClick={() => togglePanel("link")}
        >
          <Link2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Image"
          active={panel === "image"}
          onClick={() => togglePanel("image")}
        >
          <ImagePlus className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Clear formatting"
          active={false}
          onClick={() => chain.unsetAllMarks().clearNodes().run()}
        >
          <Eraser className="h-4 w-4" />
        </ToolButton>

        <ToolDivider />

        <ToolButton
          label="Undo"
          active={false}
          onClick={() => chain.undo().run()}
        >
          <Undo2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Redo"
          active={false}
          onClick={() => chain.redo().run()}
        >
          <Redo2 className="h-4 w-4" />
        </ToolButton>


      </div>
      {panel === "link" && (
        <div className="border-b border-slate-200 bg-slate-50 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="url"
              value={linkInput}
              onChange={(event) => setLinkInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  applyLink();
                }
              }}
              placeholder="https://example.com/page"
              aria-label="Link URL"
              className="min-w-[16rem] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/20"
            />
            <button
              type="button"
              onClick={applyLink}
              className="rounded-lg bg-navy px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-navy-deep"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={removeLink}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
            >
              Remove
            </button>
            <button
              type="button"
              onClick={() => setPanel(null)}
              className="rounded-lg px-2 py-1.5 text-sm font-semibold text-slate-500 transition hover:text-slate-800"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {panel === "image" && (
        <div className="border-b border-slate-200 bg-slate-50 px-3 py-2">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <label
              htmlFor="rte-image-file"
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100",
                (uploading || !token) && "pointer-events-none opacity-60"
              )}
            >
              {uploading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" />
              )}
              {uploading ? "Uploading…" : "Upload image"}
            </label>
            <input
              id="rte-image-file"
              type="file"
              accept={BLOG_MEDIA.accept}
              disabled={uploading || !token}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void uploadImage(file);
              }}
              className="sr-only"
            />
            <span className="text-xs text-slate-400">{BLOG_MEDIA.label}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="url"
              value={imageUrl}
              onChange={(event) => setImageUrl(event.target.value)}
              placeholder="https://…/image.jpg"
              aria-label="Image URL"
              className="min-w-[16rem] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/20"
            />
            <input
              type="text"
              value={imageAlt}
              onChange={(event) => setImageAlt(event.target.value)}
              placeholder="Describe the image"
              aria-label="Image description"
              className="min-w-[12rem] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/20"
            />
            <button
              type="button"
              onClick={insertImage}
              className="rounded-lg bg-navy px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-navy-deep"
            >
              Insert
            </button>
            <button
              type="button"
              onClick={() => setPanel(null)}
              className="rounded-lg px-2 py-1.5 text-sm font-semibold text-slate-500 transition hover:text-slate-800"
            >
              Cancel
            </button>
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            Alt text is required in practice: a post image without it is unread
            to anyone using a screen reader.
          </p>
        </div>
      )}

      {panelError && (
        <p className="border-b border-rose-100 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">
          {panelError}
        </p>
      )}

      <EditorContent editor={editor} />
    </div>
  );
}

/**
 * A toolbar button. `onMouseDown` is cancelled so the click does not move the
 * selection out of the document before the command runs — without it, toggling
 * a mark would apply to nothing.
 */
function ToolButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-lg border transition",
        active
          ? "border-brand-blue/30 bg-brand-blue/10 text-brand-blue"
          : "border-transparent text-slate-600 hover:bg-slate-100 hover:text-slate-900"
      )}
    >
      {children}
    </button>
  );
}

function ToolDivider() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px bg-slate-200" />;
}


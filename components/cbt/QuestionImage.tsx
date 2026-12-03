"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";

interface QuestionImageProps {
  src: string;
  /** Read aloud by screen readers in place of the picture. */
  alt: string;
  className?: string;
}

/**
 * A diagram that shipped with a question.
 *
 * The provider hands these out as token URLs on its own origin
 * (`https://api.myquest.com.ng/api/image.php?token=…`) rather than as files we
 * host, which is why this is a plain <img> and not `next/image`. The optimiser
 * would need that host in `images.remotePatterns`, and it would pull every JPEG
 * through our own server to re-serve it, turning a direct browser fetch into an
 * extra hop on our bill for images that arrive already sized for the page.
 * Browsers fetch them directly instead, and the service worker keeps the copy
 * for offline reads (the `question-images` rule in app/sw.ts).
 *
 * `onError` drops the figure entirely: tokens can expire or be rotated, and a
 * broken-image icon in the middle of a question reads worse than no diagram.
 */
export default function QuestionImage({
  src,
  alt,
  className,
}: QuestionImageProps) {
  const [failed, setFailed] = useState(false);

  if (failed) return null;

  return (
    <figure className={cn("flex justify-center", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- signed provider URL, see the note above */}
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="max-h-72 w-auto max-w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white object-contain"
      />
    </figure>
  );
}

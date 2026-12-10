"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  BadgeCheck,
  Divide,
  Globe,
  GraduationCap,
  Minus,
  Plus,
  X,
  type LucideIcon,
} from "lucide-react";
import { EXAMS, examNameToSlug, examLabel } from "@/lib/catalog";

/**
 * Per-board identity colour. The cards are otherwise identical, so the accent
 * is the only thing that tells a student which board they are about to open.
 * Derived from the exam name rather than hardcoded per card, so a board the
 * provider starts returning tomorrow still renders (with the neutral fallback).
 */
interface BoardAccent {
  /** Card border — the board's colour in the grid. */
  border: string;
  /** Icon tile background and glyph colour. */
  tile: string;
  /** The "Choose year" call to action. */
  cta: string;
  icon: LucideIcon;
  /**
   * POST-UTME is drawn as a 2x2 grid of maths marks rather than one glyph;
   * `Plus` in `icon` is then just a placeholder for the type.
   */
  glyphGrid?: boolean;
}

const BOARD_ACCENTS: Record<string, BoardAccent> = {
  JAMB: {
    border: "border-blue-500",
    tile: "bg-blue-100 text-blue-600",
    cta: "text-blue-600",
    icon: GraduationCap,
  },
  WAEC: {
    border: "border-orange-500",
    tile: "bg-orange-100 text-orange-600",
    cta: "text-orange-600",
    icon: BadgeCheck,
  },
  GCE: {
    border: "border-emerald-500",
    tile: "bg-emerald-100 text-emerald-600",
    cta: "text-emerald-600",
    icon: Globe,
  },
  POSTUTME: {
    border: "border-pink-400",
    tile: "bg-pink-100 text-pink-600",
    cta: "text-pink-600",
    icon: Plus,
    glyphGrid: true,
  },
  NECO: {
    border: "border-pink-400",
    tile: "bg-pink-100 text-pink-600",
    cta: "text-pink-600",
    icon: BadgeCheck,
  },
  GST: {
    border: "border-purple-400",
    tile: "bg-purple-100 text-purple-600",
    cta: "text-purple-600",
    icon: Globe,
  },
};

const FALLBACK_ACCENT: BoardAccent = {
  border: "border-slate-300",
  tile: "bg-slate-900 text-white",
  cta: "text-brand-blue",
  icon: GraduationCap,
};

/**
 * Normalises a provider board name to a comparison key: the provider returns
 * "jamb", "POST UTME" and "post-utme" for the same board.
 */
function boardKey(exam: string): string {
  return String(exam ?? "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

function accentFor(exam: string): BoardAccent {
  return BOARD_ACCENTS[boardKey(exam)] ?? FALLBACK_ACCENT;
}

/** The maths-mark tile used for POST-UTME. */
function MathGlyphs() {
  return (
    <span className="grid grid-cols-2 gap-0.5">
      <Plus className="h-3.5 w-3.5" aria-hidden />
      <Minus className="h-3.5 w-3.5" aria-hidden />
      <X className="h-3.5 w-3.5" aria-hidden />
      <Divide className="h-3.5 w-3.5" aria-hidden />
    </span>
  );
}

/**
 * Exam board picker. Fetches the available exam boards from the proxy API and
 * links each one to its year list under /practice/[exam]. Falls back to the
 * static catalog if the API is unreachable, so the section always renders (and
 * the home page stays statically prerendered).
 *
 * Cards always sit in a fixed grid — 2-up on phones, 3-up from `sm` — so every
 * board fits the viewport width and the section never produces a horizontal
 * scrollbar, on the landing page or on /practice.
 */
export default function ExamPicker() {
  const [exams, setExams] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  /**
   * Boards that actually have questions stored, keyed by `boardKey`.
   *
   * `null` means "not known" (the fetch failed or nothing is seeded yet), and
   * every board keeps its normal link: a coverage problem must never turn the
   * whole picker into a wall of "coming soon".
   */
  const [ready, setReady] = useState<Set<string> | null>(null);

  /* Cards and skeletons share this, so the loading state never reflows the page
     when the real boards arrive. The grid is fixed (columns never exceed the
     viewport), which is what keeps the section inside the screen width. */
  const gridClass = "mt-7 grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5";

  useEffect(() => {
    let cancelled = false;
    fetch("/api/questions?get=exam")
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        const list = Array.isArray(json?.data)
          ? json.data.filter((e: unknown) => typeof e === "string" && e)
          : [];
        setExams(list.length ? list : [...EXAMS]);
      })
      .catch(() => {
        if (!cancelled) setExams([...EXAMS]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    /*
     * Which boards have questions stored. The provider lists GCE and NECO but
     * refuses their questions (403, no content yet), so a plain list of exam
     * names offers links that can only fail. Board names that are missing from
     * a non-empty coverage list render as "coming soon" instead.
     */
    fetch("/api/questions?get=coverage")
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        const rows: Array<{ exam?: string; sets?: number }> = Array.isArray(
          json?.data
        )
          ? json.data
          : [];
        setReady(
          rows.length
            ? new Set(
                rows
                  .filter((row) => Number(row?.sets) > 0 && row?.exam)
                  .map((row) => boardKey(String(row.exam)))
              )
            : null
        );
      })
      .catch(() => {
        if (!cancelled) setReady(null);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <div className={gridClass}>
        {Array.from({ length: 3 }).map((_, i) => (
          <div
            key={i}
            className="h-36 animate-pulse rounded-2xl border border-slate-200 bg-slate-50"
          />
        ))}
      </div>
    );
  }

  return (
    <div className={gridClass}>
      {exams.map((exam) => {
        const accent = accentFor(exam);
        const AccentIcon = accent.icon;
        const isReady = ready ? ready.has(boardKey(exam)) : true;

        const header = (
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <span
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${accent.tile}`}
            >
              {accent.glyphGrid ? (
                <MathGlyphs />
              ) : (
                <AccentIcon className="h-6 w-6" aria-hidden />
              )}
            </span>
            <div>
              <h3 className="text-sm font-bold text-slate-900 sm:text-base">
                {examLabel(exam)}
              </h3>
              <p className="text-xs leading-4 text-slate-500">
                Past questions &amp; answers
              </p>
            </div>
          </div>
        );

        if (!isReady) {
          /*
           * No questions stored for this board yet. Rendered as a card, not a
           * link: offering "Choose year" here sends the learner through a year
           * list to a provider error. It is a plain div rather than a disabled
           * link so screen readers do not announce a destination that does not
           * exist.
           */
          return (
            <div
              key={exam}
              className={`relative flex min-h-36 flex-col justify-between rounded-2xl border-2 border-dashed bg-slate-50 p-4 sm:p-5 ${accent.border}`}
            >
              {header}
              <span className="mt-4 inline-flex items-center gap-1 text-sm font-semibold text-slate-400 sm:mt-6">
                Coming soon
              </span>
            </div>
          );
        }

        return (
          <Link
            key={exam}
            href={`/practice/${examNameToSlug(exam)}`}
            className={`group relative flex min-h-36 flex-col justify-between rounded-2xl border-2 bg-white p-4 transition hover:-translate-y-0.5 hover:shadow-lg active:translate-y-0 active:scale-[0.98] sm:p-5 ${accent.border}`}
          >
            {header}
            <span
              className={`mt-4 inline-flex items-center gap-1 text-sm font-semibold sm:mt-6 ${accent.cta}`}
            >
              Choose year{" "}
              <ArrowRight
                className="h-4 w-4 transition group-hover:translate-x-0.5"
                aria-hidden
              />
            </span>
          </Link>
        );
      })}
    </div>
  );
}

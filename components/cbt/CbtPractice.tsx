"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  Clock,
  RotateCcw,
  Lock,
  Bookmark,
  CheckCircle2,
  XCircle,
} from "lucide-react";
import type { PracticeQuestion, PracticeSession } from "@/lib/types";
import { cn } from "@/lib/utils";
import { usePricing } from "@/lib/pricing";
import { TRIAL_LIMIT } from "@/lib/plans";
import PushOptInCard from "@/components/PushOptInCard";
import QuestionImage from "@/components/cbt/QuestionImage";

export type { PracticeQuestion };

interface CbtPracticeProps {
  title?: string;
  /**
   * Full questions, or a locked teaser set whose answer key was stripped by the
   * API. Anything that grades or reveals an answer must check for that.
   */
  questions: PracticeQuestion[];
  durationMinutes?: number;
  /** When true, option selection is disabled (trial exhausted). */
  locked?: boolean;
  /**
   * Seconds a locked visitor may read the set before the paywall overlay
   * covers it. `0` (the default) covers it immediately.
   */
  previewSeconds?: number;
  /** Called once when the user answers a question for the first time. */
  onAnswer?: (questionId: PracticeQuestion["id"]) => void;
  /** Called when the test is submitted with the final score. */
  onSubmit?: (score: number, total: number, sessionId: string) => void | Promise<void>;
  sessionKey?: string;
  exam?: string;
  subject?: string;
  year?: string;
  initialSession?: PracticeSession | null;
  onSessionUpdate?: (session: PracticeSession) => void | Promise<void>;
  bookmarks?: Set<string>;
  onToggleBookmark?: (questionId: PracticeQuestion["id"]) => void;
  canRetake?: boolean;
  onSubscribe?: () => void;
}

function createSessionId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function CbtPractice({
  title = "Past Questions Practice",
  questions,
  durationMinutes = 10,
  locked = false,
  previewSeconds = 0,
  onAnswer,
  onSubmit,
  sessionKey = "",
  exam = "",
  subject = "",
  year = "",
  initialSession = null,
  onSessionUpdate,
  bookmarks,
  onToggleBookmark,
  canRetake = false,
  onSubscribe,
}: CbtPracticeProps) {
  const { plan } = usePricing();
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string>>(
    () => initialSession?.answers ?? {}
  );
  const selectedAnswersRef = useRef(selectedAnswers);
  const [timeLeft, setTimeLeft] = useState(
    () => initialSession?.remainingSeconds ?? durationMinutes * 60
  );
  const timeLeftRef = useRef(timeLeft);
  const scrollYRef = useRef(initialSession?.scrollY ?? 0);
  const sessionIdRef = useRef(initialSession?.id ?? createSessionId());
  const submittedRef = useRef(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [pageVisible, setPageVisible] = useState(true);
  // True once the paywall overlay covers the set (trial exhausted).
  const [previewDone, setPreviewDone] = useState(false);
  // Restart the preview window whenever the set becomes locked (React's
  // "adjust state when props change" pattern — no effect needed).
  const [wasLocked, setWasLocked] = useState(locked);
  if (wasLocked !== locked) {
    setWasLocked(locked);
    setPreviewDone(false);
  }

  // A trial-exhausted visitor gets a short readable preview, then the overlay
  // covers everything so the questions can't keep being read for free.
  useEffect(() => {
    if (!locked || previewDone || previewSeconds <= 0) return;
    const timer = setTimeout(() => setPreviewDone(true), previewSeconds * 1000);
    return () => clearTimeout(timer);
  }, [locked, previewDone, previewSeconds]);

  const covered = locked && (previewSeconds <= 0 || previewDone);

  useEffect(() => {
    if (!initialSession?.scrollY) return;
    const frame = requestAnimationFrame(() => {
      window.scrollTo({ top: initialSession.scrollY, behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialSession]);

  useEffect(() => {
    const onScroll = () => {
      scrollYRef.current = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, "0")}:${secs
      .toString()
      .padStart(2, "0")}`;
  };

  const answeredCount = Object.keys(selectedAnswers).length;

  const persistProgress = useCallback(
    (
      answers = selectedAnswersRef.current,
      remainingSeconds = timeLeftRef.current
    ) => {
      if (submittedRef.current || locked || !sessionKey || !onSessionUpdate) return;
      const session: PracticeSession = {
        id: sessionIdRef.current,
        key: sessionKey,
        exam,
        subject,
        year,
        answers,
        remainingSeconds,
        durationSeconds:
          initialSession?.durationSeconds ?? durationMinutes * 60,
        scrollY: typeof window === "undefined" ? scrollYRef.current : window.scrollY,
        // Lets History and the reminder emails say "12 of 40 answered" rather
        // than only counting the answers that happen to be stored.
        total: questions.length || initialSession?.total,
        updatedAt: new Date().toISOString(),
      };
      void onSessionUpdate(session);
    },
    [
      durationMinutes,
      exam,
      initialSession?.durationSeconds,
      initialSession?.total,
      locked,
      onSessionUpdate,
      questions.length,
      sessionKey,
      subject,
      year,
    ]
  );

  useEffect(() => {
    const updateVisibility = () => {
      const visible = document.visibilityState === "visible";
      setPageVisible(visible);
      if (!visible) persistProgress();
    };
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, [persistProgress]);

  const handleSelectOption = (
    questionId: PracticeQuestion["id"],
    key: string
  ) => {
    if (isSubmitted || locked) return;
    const id = String(questionId);
    const wasUnanswered = !selectedAnswersRef.current[id];
    const nextAnswers = { ...selectedAnswersRef.current, [id]: key };
    selectedAnswersRef.current = nextAnswers;
    setSelectedAnswers(nextAnswers);
    persistProgress(nextAnswers);
    if (wasUnanswered) onAnswer?.(questionId);
  };

  const calculateScore = useCallback(() => {
    let score = 0;
    questions.forEach((q) => {
      // Teaser questions have no answer key: `undefined === undefined` must
      // never be scored as a correct answer.
      if (
        q.correctAnswer !== undefined &&
        selectedAnswers[q.id as string] === q.correctAnswer
      ) {
        score++;
      }
    });
    return score;
  }, [questions, selectedAnswers]);

  const completeTest = useCallback(() => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    setIsSubmitted(true);
    void onSubmit?.(calculateScore(), questions.length, sessionIdRef.current);
  }, [calculateScore, onSubmit, questions.length]);

  const handleSubmit = () => completeTest();

  const resetTest = () => {
    submittedRef.current = false;
    selectedAnswersRef.current = {};
    const resetTime = durationMinutes * 60;
    timeLeftRef.current = resetTime;
    sessionIdRef.current = createSessionId();
    setSelectedAnswers({});
    setTimeLeft(resetTime);
    setIsSubmitted(false);
    persistProgress({}, resetTime);
  };

  useEffect(() => {
    if (isSubmitted || covered || !pageVisible || timeLeftRef.current <= 0) return;
    let secondsSinceSave = 0;
    const timer = setInterval(() => {
      const nextTime = Math.max(0, timeLeftRef.current - 1);
      timeLeftRef.current = nextTime;
      setTimeLeft(nextTime);
      secondsSinceSave++;
      if (nextTime === 0) {
        clearInterval(timer);
      } else if (secondsSinceSave >= 5) {
        secondsSinceSave = 0;
        persistProgress(selectedAnswersRef.current, nextTime);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [covered, isSubmitted, pageVisible, persistProgress]);

  useEffect(() => {
    if (timeLeft === 0 && !isSubmitted) completeTest();
  }, [completeTest, isSubmitted, timeLeft]);

  useEffect(
    () => () => {
      persistProgress();
    },
    [persistProgress]
  );

  if (!questions || questions.length === 0) {
    return <div className="p-6 text-center">No questions provided.</div>;
  }

  const score = calculateScore();

  return (
    <div
      className={cn(
        "max-w-4xl mx-auto p-4 md:p-6 space-y-6 transition-all duration-300",
        covered && "pointer-events-none select-none blur-sm"
      )}
      aria-hidden={covered || undefined}
      inert={covered || undefined}
    >
      {/* Sticky header: title + timer + submit */}
      <div className="sticky top-0 z-30 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-white dark:bg-slate-900 p-4 rounded-xl shadow-sm border border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-lg font-bold text-slate-800 dark:text-slate-100">
            {title}
          </h1>
          <p className="text-sm text-slate-500">
            {answeredCount} of {questions.length} answered
            {isSubmitted && ` · Score: ${score}/${questions.length}`}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div
            className={cn(
              "flex items-center gap-2 px-3 py-1.5 rounded-lg font-mono font-bold text-sm",
              timeLeft < 180
                ? "bg-red-100 text-red-600 dark:bg-red-950/40 dark:text-red-400 animate-pulse"
                : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200"
            )}
          >
            <Clock className="w-4 h-4" />
            <span>{formatTime(timeLeft)}</span>
          </div>
          {!isSubmitted && (
            <button
              onClick={handleSubmit}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white font-medium rounded-lg text-sm transition"
            >
              Submit Test
            </button>
          )}
        </div>
      </div>

      {locked && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 p-4 rounded-xl">
          <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200 text-sm">
            <Lock className="w-4 h-4" />
            You&apos;ve reached your {TRIAL_LIMIT}-question free trial limit.
          </div>
          <button
            onClick={onSubscribe}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition"
          >
           Unlock unlimited access to past questions and answers
          </button>
        </div>
      )}
      {isSubmitted && (
        <div className="bg-white dark:bg-slate-900 p-6 rounded-xl border border-slate-200 dark:border-slate-800 text-center space-y-4">
          <h2 className="text-2xl font-bold text-slate-800 dark:text-slate-100">
            Test Completed!
          </h2>
          <div className="inline-block p-6 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
            <span className="text-4xl font-extrabold text-blue-600 dark:text-blue-400">
              {score} / {questions.length}
            </span>
            <p className="text-sm text-slate-500 mt-1">
              Score: {Math.round((score / questions.length) * 100)}%
            </p>
          </div>
          <div className="flex justify-center gap-4">
            {canRetake ? (
              <button
                onClick={resetTest}
                className="flex items-center gap-2 px-6 py-2.5 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition"
              >
                <RotateCcw className="w-4 h-4" /> Retake Test
              </button>
            ) : (
              <button
                onClick={onSubscribe}
                className="flex items-center gap-2 px-6 py-2.5 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition"
              >
                <Lock className="w-4 h-4" /> Unlock unlimited access to past questions and answers
              </button>
            )}
          </div>
        </div>
      )}
      {/*
        The value moment: the set is finished and the score is on screen. This
        is the one point in the flow where a reminder is obviously useful, and
        the tap is a user gesture, which iOS requires before it will show the
        permission prompt. It renders nothing once permission is decided or the
        device is already subscribed (or after "Not now" this session).
      */}
      {isSubmitted && <PushOptInCard variant="nudge" />}
      <div className="space-y-6">
        {questions.map((q, index) => {
          const userAnswer = selectedAnswers[q.id as string];
          const isBookmarked = bookmarks?.has(String(q.id)) ?? false;

          return (
            <article
              key={q.id}
              className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-6"
            >
              <div className="flex items-start justify-between gap-3 mb-4">
                <h2 className="font-semibold text-slate-800 dark:text-slate-100">
                  <span className="text-blue-600 mr-2">Q{index + 1}.</span>
                  {q.question}
                </h2>
                <button
                  onClick={() => onToggleBookmark?.(q.id)}
                  className="p-1 rounded-md text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                  aria-label="Bookmark question"
                >
                  <Bookmark
                    className={cn(
                      "w-5 h-5",
                      isBookmarked && "fill-current text-blue-600"
                    )}
                  />
                </button>
              </div>

              {/*
                Only the newest provider sets (JAMB 2025/2026) carry diagrams —
                roughly 2-10 of every 40 questions — so this stays conditional.
                It sits above the options because that is where the question
                refers to it from, and it is inert on the answer key: a locked
                teaser still ships the image, which is fine, since the picture
                is part of the question rather than part of the answer.
              */}
              {q.image && (
                <QuestionImage
                  src={q.image}
                  alt={`Figure for question ${index + 1}`}
                  className="mb-4"
                />
              )}

              <div className="space-y-2">
                {Object.entries(q.options).map(([key, value]) => {
                  const isSelected = userAnswer === key;
                  const isCorrectOption = key === q.correctAnswer;

                  let style =
                    "border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 bg-white dark:bg-slate-900";

                  if (isSubmitted) {
                    if (isCorrectOption) {
                      style =
                        "border-green-500 bg-green-50 dark:bg-green-950/20";
                    } else if (isSelected && !isCorrectOption) {
                      style = "border-red-500 bg-red-50 dark:bg-red-950/20";
                    }
                  } else if (isSelected) {
                    style =
                      "border-blue-500 bg-blue-50 dark:bg-blue-900/20";
                  }

                  return (
                    <button
                      key={key}
                      onClick={() => handleSelectOption(q.id, key)}
                      disabled={locked}
                      className={cn(
                        "w-full text-left p-3.5 rounded-lg border transition flex items-start gap-3",
                        style,
                        locked && "opacity-60 cursor-not-allowed"
                      )}
                    >
                      <span className="font-bold text-sm px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 shrink-0">
                        {key}
                      </span>
                      <span className="flex-1 text-slate-800 dark:text-slate-200">
                        {value}
                      </span>
                      {isSubmitted && isCorrectOption && (
                        <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0 mt-0.5" />
                      )}
                      {isSubmitted && isSelected && !isCorrectOption && (
                        <XCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                      )}
                    </button>
                  );
                })}
              </div>

              {isSubmitted && q.explanation && (
                <div className="mt-4 p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-1">
                    Explanation
                  </p>
                  <p className="text-sm text-slate-700 dark:text-slate-300">
                    {q.explanation}
                  </p>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/*
        Portaled to <body> so the blurred wrapper above (a `filter` on an
        ancestor becomes the containing block for `position: fixed`) doesn't
        reposition the overlay. z-40 clears the sticky SiteHeader; the z-50
        PaywallModal and z-100 AuthModal still paint on top of it.
      */}
      {covered &&
        createPortal(
          <div className="fixed inset-0 z-40 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="cbt-trial-overlay-title"
              className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl shadow-2xl p-6 text-center space-y-4"
            >
              <div className="mx-auto w-12 h-12 rounded-full bg-blue-100 dark:bg-blue-950/40 flex items-center justify-center">
                <Lock className="w-6 h-6 text-blue-600 dark:text-blue-400" />
              </div>
              <h2
                id="cbt-trial-overlay-title"
                className="text-xl font-bold text-slate-800 dark:text-slate-100"
              >
                You&apos;ve reached your {TRIAL_LIMIT}-question free trial limit
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                Unlock unlimited access to past questions and
                answers with a single ₦{plan.priceNaira.toLocaleString()}{" "}
                payment.
              </p>
              <button
                onClick={onSubscribe}
                className="w-full px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition"
              >
                Unlock unlimited access to past questions and answers
              </button>
              <Link
                href="/"
                className="block text-sm text-slate-500 hover:text-blue-600 underline"
              >
                Browse other subjects
              </Link>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

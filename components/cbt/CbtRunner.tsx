"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Loader2,
  WifiOff,
  AlertTriangle,
  Lock,
  ShieldOff,
  PauseCircle,
} from "lucide-react";
import CbtPractice from "./CbtPractice";
import PaywallModal from "./PaywallModal";
import AuthModal from "@/components/auth/AuthModal";
import { useAuth } from "@/lib/auth";
import {
  questionKey,
  saveQuestions,
  getCachedQuestions,
  deleteCachedQuestions,
  clearAllCachedQuestions,
  getBookmarkIds,
  getEntitlement,
  isEntitlementLocked,
  toggleBookmark,
} from "@/lib/offlineStore";
import { examSlugToName, deslugify, titleCase } from "@/lib/catalog";
import {
  loadPracticeSession,
  persistPracticeSession,
  recordAttempt,
} from "@/lib/practiceRepo";
import { usePricing } from "@/lib/pricing";
import { TRIAL_LIMIT, TRIAL_PREVIEW_SECONDS } from "@/lib/plans";
import {
  ACCOUNT_STATUS_LABELS,
  accountStatusFromCode,
  accountStatusMessage,
  type AccountStatus,
} from "@/lib/accountStatus";
import type { PracticeQuestion, PracticeSession } from "@/lib/types";

interface CbtRunnerProps {
  exam?: string;
  subject?: string;
  year?: string;
}

export default function CbtRunner({ exam, subject, year }: CbtRunnerProps) {
  const examName = examSlugToName(exam ?? "JAMB");
  const subjectName = deslugify(subject ?? "physics");
  const yearName = year ?? "2023";
  const storageKey = questionKey(examName, subjectName, yearName);

  const {
    user,
    loading: authLoading,
    isSubscribed,
    trialRemaining,
    entitlementKnown,
    accountState,
    accountLocked,
    refreshStatus,
    getIdToken,
  } = useAuth();

  const { plan } = usePricing();

  const [questions, setQuestions] = useState<PracticeQuestion[]>([]);
  const [savedSession, setSavedSession] = useState<PracticeSession | null>(null);
  const [sessionLoadedKey, setSessionLoadedKey] = useState<string | null>(null);
  const sessionLoading = sessionLoadedKey !== storageKey;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  // The API answered 402: this account's trial is spent (authoritative).
  const [teaserOnly, setTeaserOnly] = useState(false);
  // The API answered 403 with an `account_*` code: this account is locked out.
  // The auth context carries the same verdict, but the response is what the
  // user just triggered, so the notice appears immediately.
  const [accountNotice, setAccountNotice] = useState<AccountStatus | null>(null);
  // Non-blocking notice shown when the quota couldn't be verified.
  const [quotaWarning, setQuotaWarning] = useState<string | null>(null);
  // The provider has no content for this set, or is throttling us. The API
  // answers 503 with `provider_unavailable` / `provider_rate_limited` for those
  // two cases, and they are "come back later", not "your selection is broken":
  // keeping them apart from `error` is what lets a cached set stay on screen.
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [showPaywall, setShowPaywall] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  // Bumped after subscribing so the full set is fetched again.
  const [reloadKey, setReloadKey] = useState(0);
  const [bookmarks, setBookmarks] = useState<Set<string>>(new Set());
  // Local mirror of the quota, decremented on every answer so an offline
  // (unverifiable) session still fails closed at 0. Dropped as soon as the
  // provider reports a fresh number.
  const [optimisticRemaining, setOptimisticRemaining] = useState<number | null>(
    null
  );
  const [statusRemaining, setStatusRemaining] = useState(trialRemaining);
  if (statusRemaining !== trialRemaining) {
    setStatusRemaining(trialRemaining);
    setOptimisticRemaining(null);
  }
  const remaining = optimisticRemaining ?? trialRemaining;
  // Locked when the global trial is exhausted and the user isn't subscribed. A
  // 402 from the API is authoritative; the remaining count is only trusted once
  // the server confirmed it, so a blind default can never unlock paid content.
  const locked =
    !isSubscribed && (teaserOnly || (entitlementKnown && remaining <= 0));

  useEffect(() => {
    let cancelled = false;
    loadPracticeSession(storageKey)
      .then((session) => {
        if (cancelled) return;
        setSavedSession(session);
        setSessionLoadedKey(storageKey);
      })
      .catch(() => {
        if (cancelled) return;
        setSavedSession(null);
        setSessionLoadedKey(storageKey);
      });
    return () => {
      cancelled = true;
    };
  }, [storageKey]);

  useEffect(() => {
    getBookmarkIds().then((ids) => setBookmarks(new Set(ids.map(String))));
  }, []);

  useEffect(() => {
    if (authLoading || !user) return;
    let cancelled = false;
    const accountUid = user.uid;

    /**
     * Fetches the set from the API.
     *
     * The outcome is classified rather than a bare boolean, because the caller
     * has to know whether an explanation is already on screen: a 401, a locked
     * account and a 503 all show their own message, and the old boolean made
     * `load()` overwrite all three with "You're offline".
     *
     *   { ok: true }                                questions are on screen
     *   { ok: false, reason: "offline" }            network failed, nothing shown
     *   { ok: false, reason: "handled" }            its message is already set
     *   { ok: false, reason: "provider", message } a 503 the caller must decide on
     */
    async function fetchFresh(): Promise<
      | { ok: true }
      | { ok: false; reason: "offline" }
      | { ok: false; reason: "handled" }
      | { ok: false; reason: "provider"; message: string }
    > {
      try {
        const token = await getIdToken();
        const res = await fetch("/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            exam: examName,
            exam_year_id: yearName,
            subject: subjectName,
            page: 1,
          }),
        });
        const json = await res.json().catch(() => null);

        // Trial spent: the API answers 402 with the same set minus every answer
        // key, so the locked preview shows the real list before it is covered.
        if (res.status === 402 && json?.code === "trial_exhausted") {
          if (!cancelled) {
            const teaser = json.teaser?.questions ?? [];
            setQuestions(teaser);
            setTeaserOnly(true);
            setOffline(false);
            if (!teaser.length) {
              setError(json.message || "You've reached your free trial limit.");
            }
          }
          // A full set cached before the trial ran out must not be replayable.
          await deleteCachedQuestions(storageKey);
          refreshStatus();
          return { ok: true };
        }

        if (res.status === 401) {
          if (!cancelled) {
            setQuestions([]);
            setError("Your session expired. Please sign in again to continue.");
          }
          return { ok: false, reason: "handled" };
        }

        // Blocked / deactivated / deleted account: the server refuses all
        // content. Never fall back to the cached set here — it was downloaded
        // while the account still had access and includes the answer key.
        const accountStatus = accountStatusFromCode(json?.code);
        if (accountStatus) {
          if (!cancelled) {
            setQuestions([]);
            setError(null);
            setTeaserOnly(false);
            setAccountNotice(accountStatus);
          }
          await clearAllCachedQuestions();
          refreshStatus();
          return { ok: false, reason: "handled" };
        }

        // The provider has nothing for this board yet (GCE and NECO answer 403
        // upstream) or is throttling us. Both arrive as 503 with a code because
        // neither is an outage. Nothing is cleared here: whether the message
        // replaces screen content is the caller's decision, since a cached set
        // is still worth showing.
        if (
          res.status === 503 &&
          (json?.code === "provider_unavailable" ||
            json?.code === "provider_rate_limited")
        ) {
          return {
            ok: false,
            reason: "provider",
            message:
              json?.message ||
              (json.code === "provider_unavailable"
                ? "This board's questions are not available yet."
                : "The question service is busy. Try again in a minute."),
          };
        }

        if (json?.success && json.data?.questions?.length) {
          await saveQuestions(storageKey, {
            questions: json.data.questions,
            pagination: json.data.pagination,
            source: json.source,
          });
          if (!cancelled) {
            setQuestions(json.data.questions);
            setTeaserOnly(false);
            setOffline(false);
          }
          return { ok: true };
        }

        if (!cancelled) {
          setError(
            json?.message ||
              (res.ok
                ? "No questions found for this selection."
                : `Couldn't load questions (error ${res.status}).`)
          );
        }
        return { ok: false, reason: "handled" };
      } catch {
        // Network failure — the caller decides whether the cache may stand in.
        return { ok: false, reason: "offline" };
      }
    }

    async function load() {
      setLoading(true);
      setError(null);
      setTeaserOnly(false);
      setProviderNotice(null);

      // The account is locked (status confirmed by /api/trial). Don't even look
      // at the cache: it holds full sets that are no longer allowed.
      if (accountLocked) {
        setQuestions([]);
        if (!cancelled) setLoading(false);
        return;
      }

      // Last status the server confirmed for this account. Cached responses
      // can't be re-verified offline, so they are only replayed while that
      // status says the account is still entitled.
      const lastKnown = getEntitlement(accountUid);
      const cached = isEntitlementLocked(lastKnown)
        ? null
        : await getCachedQuestions(storageKey);

      if (cached?.questions?.length) {
        if (!cancelled) {
          setQuestions(cached.questions);
          setOffline(true);
          setLoading(false);
        }
        const fresh = await fetchFresh();
        if (cancelled) return;
        if (fresh.ok) {
          setOffline(false);
        } else if (fresh.reason === "provider") {
          // The saved set is still valid; the provider problem is a banner, not
          // a reason to throw the questions away.
          setProviderNotice(fresh.message);
        }
        return;
      }

      const fresh = await fetchFresh();
      if (!cancelled && !isEntitlementLocked(lastKnown)) {
        if (fresh.ok === false && fresh.reason === "offline") {
          setError(
            "You're offline and no cached questions are available for this subject."
          );
        } else if (fresh.ok === false && fresh.reason === "provider") {
          // Nothing to show: the reason becomes the whole screen, labelled with
          // what actually happened rather than "offline".
          setError(fresh.message);
          setProviderNotice(null);
        }
      }
      if (!cancelled) setLoading(false);
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [
    authLoading,
    user,
    storageKey,
    examName,
    subjectName,
    yearName,
    getIdToken,
    refreshStatus,
    reloadKey,
    accountLocked,
  ]);

  const handleAnswer = useCallback(async () => {
    if (isSubscribed) return;
    // Charge the answer locally first: when the server can't confirm the quota
    // the session still stops at 0 instead of answering for free.
    setOptimisticRemaining((prev) => Math.max(0, (prev ?? trialRemaining) - 1));
    const token = await getIdToken();
    if (!token) return;
    try {
      const res = await fetch("/api/trial", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        // Session expired or the quota service is unavailable: keep the local
        // count (fail closed) and tell the user instead of swallowing it.
        setQuotaWarning(
          json?.message ||
            "We couldn't verify your free trial. Your remaining questions are counting down locally."
        );
        return;
      }
      setQuotaWarning(null);
      if (json.subscribed) {
        setOptimisticRemaining(null);
      } else if (typeof json.remaining === "number") {
        setOptimisticRemaining(json.remaining);
      }
      if (json.allowed === false) setShowPaywall(true);
      refreshStatus();
    } catch {
      // Offline — the local decrement above already paid for this answer.
      setQuotaWarning(
        "You're offline — your free questions are counting down locally."
      );
    }
  }, [isSubscribed, getIdToken, refreshStatus, trialRemaining]);

  const handleSubmit = useCallback(
    async (score: number, total: number, sessionId: string) => {
      // Persists locally and queues the server write; the session is deleted on
      // both sides by the repo.
      await recordAttempt({
        key: storageKey,
        exam: examName,
        subject: subjectName,
        year: yearName,
        score,
        total,
        percentage: total ? Math.round((score / total) * 100) : 0,
        date: new Date().toISOString(),
        sessionId,
      });
      setSavedSession(null);
    },
    [storageKey, examName, subjectName, yearName]
  );

  const handleSessionUpdate = useCallback((session: PracticeSession) => {
    return persistPracticeSession(session).catch(() => undefined);
  }, []);

  const handleToggleBookmark = useCallback(async (id: string | number) => {
    const nowBookmarked = await toggleBookmark(id);
    setBookmarks((prev) => {
      const next = new Set(prev);
      if (nowBookmarked) next.add(String(id));
      else next.delete(String(id));
      return next;
    });
  }, []);

  const title = `${examName} ${titleCase(subjectName)} ${yearName} Past Questions`;
  // A locked account is never a paywall: the trial/paywall branches below would
  // be actively misleading, so this state is resolved first.
  const lockedOut: AccountStatus | null =
    accountNotice ?? (accountLocked ? accountState : null);

  if (authLoading) {
    return (
      <main className="min-h-screen bg-slate-50 dark:bg-slate-950 py-20 flex flex-col items-center gap-3 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin" />
        <p>Preparing your practice session…</p>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="min-h-screen bg-slate-50 dark:bg-slate-950 py-20">
        <div className="max-w-md mx-auto text-center px-6">
          <Lock className="w-10 h-10 mx-auto mb-4 text-slate-400" />
          <h2 className="text-xl font-bold text-slate-900">Sign in to practice</h2>
          <p className="text-slate-500 mt-2">
            You need an account to start your free {TRIAL_LIMIT}-question
            trial. Sign in with Google or email to continue.
          </p>
          <button
            onClick={() => setShowAuth(true)}
            className="mt-6 px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition"
          >
            Continue with Google or Email
          </button>
        </div>
        <AuthModal
          open={showAuth}
          onClose={() => setShowAuth(false)}
          onSuccess={() => setShowAuth(false)}
        />
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-slate-50 dark:bg-slate-950 py-10">
      {loading || sessionLoading ? (
        <div className="flex flex-col items-center justify-center py-20 text-slate-500 gap-3">
          <Loader2 className="w-8 h-8 animate-spin" />
          <p>Loading questions…</p>
        </div>
      ) : lockedOut ? (
        <AccountLockedPanel
          status={lockedOut}
          onSubscribe={() => setShowPaywall(true)}
        />
      ) : locked && !questions.length ? (
        <div className="max-w-md mx-auto text-center py-20 px-6">
          <Lock className="w-10 h-10 mx-auto mb-4 text-amber-500" />
          <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            You&apos;ve reached your {TRIAL_LIMIT}-question free trial limit
          </h2>
          <p className="text-slate-500 dark:text-slate-400 mt-2">
            Unlock unlimited access to past questions and answers
            with a single ₦{plan.priceNaira.toLocaleString()} payment.
          </p>
          <button
            onClick={() => setShowPaywall(true)}
            className="mt-6 px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition"
          >
            Unlock unlimited access to past questions and answers
          </button>
          <Link
            href="/"
            className="inline-block mt-4 text-blue-600 font-medium underline"
          >
            Browse other subjects
          </Link>
        </div>
      ) : error ? (
        <div className="max-w-md mx-auto text-center py-20 px-6">
          <AlertTriangle className="w-10 h-10 mx-auto mb-4 text-amber-500" />
          <p className="text-slate-600 dark:text-slate-300">{error}</p>
          <Link
            href="/"
            className="inline-block mt-4 text-blue-600 font-medium underline"
          >
            Choose a different subject
          </Link>
        </div>
      ) : (
        <>
          {offline && (
            <div className="max-w-4xl mx-auto px-4 mb-4">
              <div className="flex items-center gap-2 text-sm bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 px-4 py-2 rounded-lg">
                <WifiOff className="w-4 h-4" />
                You&apos;re offline — showing cached questions.
              </div>
            </div>
          )}
          {quotaWarning && (
            <div className="max-w-4xl mx-auto px-4 mb-4">
              <div className="flex items-center gap-2 text-sm bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 px-4 py-2 rounded-lg">
                <AlertTriangle className="w-4 h-4" />
                {quotaWarning}
              </div>
            </div>
          )}
          {providerNotice && (
            <div className="max-w-4xl mx-auto px-4 mb-4">
              <div className="flex items-center gap-2 text-sm bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 px-4 py-2 rounded-lg">
                <AlertTriangle className="w-4 h-4" />
                {providerNotice}
              </div>
            </div>
          )}
          {!isSubscribed && entitlementKnown && remaining > 0 && (
            <div className="max-w-4xl mx-auto px-4 mb-4">
              <div className="text-sm text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-4 py-2 rounded-lg">
                Free trial: <strong>{remaining}</strong> question
                {remaining === 1 ? "" : "s"} left.
              </div>
            </div>
          )}
          <CbtPractice
            key={storageKey}
            title={title}
            questions={questions}
            durationMinutes={Math.max(1, Math.min(30, Math.ceil(questions.length * 2)))}
            sessionKey={storageKey}
            exam={examName}
            subject={subjectName}
            year={yearName}
            initialSession={locked ? null : savedSession}
            onSessionUpdate={handleSessionUpdate}
            locked={locked}
            previewSeconds={TRIAL_PREVIEW_SECONDS}
            onAnswer={handleAnswer}
            onSubmit={handleSubmit}
            bookmarks={bookmarks}
            onToggleBookmark={handleToggleBookmark}
            canRetake={!locked}
            onSubscribe={() => setShowPaywall(true)}
          />
        </>
      )}

      <PaywallModal
        open={showPaywall}
        onClose={() => setShowPaywall(false)}
        onSubscribed={async () => {
          setShowPaywall(false);
          await refreshStatus();
          // Re-fetch so the new subscriber gets the full set, not the teaser.
          setReloadKey((key) => key + 1);
        }}
      />
    </main>
  );
}

/**
 * Shown instead of the question set (and instead of the paywall) when the
 * server reports the account is blocked, deactivated or deleted.
 *
 * Deactivated accounts get a route back in because paying is what reactivates
 * them; blocked and deleted accounts do not, and must never be offered a
 * purchase that the payment endpoint will refuse.
 */
function AccountLockedPanel({
  status,
  onSubscribe,
}: {
  status: AccountStatus;
  onSubscribe: () => void;
}) {
  const { plan } = usePricing();
  const deactivated = status === "deactivated";
  return (
    <div className="max-w-md mx-auto text-center py-20 px-6">
      {deactivated ? (
        <PauseCircle className="w-10 h-10 mx-auto mb-4 text-amber-500" />
      ) : (
        <ShieldOff className="w-10 h-10 mx-auto mb-4 text-red-500" />
      )}
      <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
        Account {ACCOUNT_STATUS_LABELS[status].toLowerCase()}
      </h2>
      <p className="text-slate-500 dark:text-slate-400 mt-2">
        {accountStatusMessage(status)}
      </p>
      {deactivated && (
        <button
          onClick={onSubscribe}
          className="mt-6 px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition"
        >
          Pay ₦{plan.priceNaira.toLocaleString()} to restore access
        </button>
      )}
      <Link
        href="/"
        className="inline-block mt-4 text-blue-600 font-medium underline"
      >
        Back to home
      </Link>
    </div>
  );
}

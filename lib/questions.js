import { getMongoClient } from "@/lib/mongodb";
import {
  aggregateKeyFor,
  cacheKeyFor,
  norm,
  normalizeQuestionsResponse,
} from "@/lib/questionsShape";

/**
 * Server-side data layer for the MyQuest question provider, with a
 * MongoDB Atlas cache in front of it.
 *
 * Every read checks the `jambito.questions` collection first (source: "cache")
 * and falls back to the MyQuest API (source: "api"), persisting the result.
 *
 * The key/question shape lives in lib/questionsShape.js, shared with
 * scripts/seed-questions.mjs, so a bulk seed and a live request write
 * interchangeable documents.
 */

const MYQUEST_BASE = "https://api.myquest.com.ng/api/questions";

/**
 * A provider failure the API layer can tell apart from our own bugs.
 *
 * `code` is the only thing routes branch on:
 *   not_subscribed — this app may not read that board's questions (HTTP 403).
 *                    GCE and NECO answer this way; the provider has confirmed
 *                    they carry no content yet, so this is "not available",
 *                    not "broken".
 *   rate_limited   — the provider throttled us (HTTP 429).
 *   provider_error — anything else the provider refused with.
 */
export class ProviderError extends Error {
  constructor(message, { status, code = "provider_error", detail } = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

async function callMyQuest(query, body) {
  const url = MYQUEST_BASE + (query ? `?${query}` : "");
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.MYQUEST_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
  });

  if (!res.ok) {
    // The provider explains a 403 in the body ("not subscribed to this
    // particular exam"). Throwing a generic error here turned a subscription
    // problem into a 502 that looked exactly like an outage.
    const text = await res.text().catch(() => "");
    let message = `MyQuest request failed with status ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.message) message = String(parsed.message);
    } catch {
      // Not JSON: keep the status-only message.
    }
    throw new ProviderError(message, {
      status: res.status,
      code:
        res.status === 403
          ? "not_subscribed"
          : res.status === 429
            ? "rate_limited"
            : "provider_error",
      detail: text.slice(0, 400),
    });
  }

  return res.json();
}

async function getQuestionsCollection() {
  const client = await getMongoClient();
  return client.db("jambito").collection("questions");
}

async function cachedOrFetch(cacheKey, fetchFn, normalize) {
  const collection = await getQuestionsCollection();
  const cached = await collection.findOne({ cacheKey });
  if (cached && cached.data) {
    return { data: cached.data, source: "cache" };
  }

  const raw = await fetchFn();
  if (!raw || raw.success === false) {
    throw new Error("Provider returned an unsuccessful response");
  }
  const data = normalize(raw);
  await collection.updateOne(
    { cacheKey },
    { $set: { cacheKey, data, createdAt: new Date() } },
    { upsert: true }
  );
  return { data, source: "api" };
}
// List endpoints (exam / year / subject)
// ---------------------------------------------------------------------------

export async function getExams() {
  return cachedOrFetch(
    "list_exams",
    () => callMyQuest("get=exam"),
    (raw) => raw.data ?? []
  );
}

export async function getYears(exam) {
  return cachedOrFetch(
    `list_years_${norm(exam)}`,
    () => callMyQuest("get=exam_year_id", { exam }),
    (raw) => raw.data ?? []
  );
}

export async function getSubjects(exam, year) {
  return cachedOrFetch(
    `list_subjects_${norm(exam)}_${norm(year)}`,
    () => callMyQuest("get=subject", { exam, exam_year_id: String(year) }),
    (raw) => raw.data ?? []
  );
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

export async function getQuestions({ exam, exam_year_id, subject, page = 1 }) {
  const wantedPage = Number(page) || 1;
  const collection = await getQuestionsCollection();

  // Page 1 prefers the merged "every page" document when one has been seeded.
  // WAEC publishes 50-question sets while the CBT screen reads a single page,
  // so serving page 1 alone would silently hide the last 10 questions.
  if (wantedPage === 1) {
    const whole = await collection.findOne({
      cacheKey: aggregateKeyFor({ exam, exam_year_id, subject }),
    });
    if (whole && whole.data) {
      return { data: whole.data, source: "cache" };
    }
  }

  const cacheKey = cacheKeyFor({
    exam,
    exam_year_id,
    subject,
    page: wantedPage,
  });

  const cached = await collection.findOne({ cacheKey });
  if (cached && cached.data) {
    return { data: cached.data, source: "cache" };
  }

  const raw = await callMyQuest("", {
    exam,
    // Sent exactly as the catalogue spelled it. Year ids are not always
    // numeric ("gst", "ent", "yabatechpostutme"); Number() turned those into
    // NaN and the provider answered 400 "Missing required parameters".
    exam_year_id,
    subject,
    page: wantedPage,
  });

  if (!raw || raw.success === false || !raw.data) {
    throw new Error("Provider returned an unsuccessful response");
  }

  const data = normalizeQuestionsResponse(raw.data);
  await collection.updateOne(
    { cacheKey },
    { $set: { cacheKey, data, createdAt: new Date() } },
    { upsert: true }
  );
  return { data, source: "api" };
}

// ---------------------------------------------------------------------------
// Coverage (which boards actually have questions stored)
// ---------------------------------------------------------------------------

/**
 * Per-board totals from the seeded cache, e.g. `[{ exam: "JAMB", sets: 377,
 * questions: 15080 }]`.
 *
 * Only seeded (`page: "all"`) documents are counted, so a board with nothing
 * stored simply does not appear — which is what lets the UI label it "coming
 * soon" instead of offering a link that ends in a provider error. GCE and NECO
 * are in exactly that state today.
 */
export async function getCoverage() {
  const collection = await getQuestionsCollection();
  const rows = await collection
    .aggregate([
      { $match: { page: "all", exam: { $exists: true } } },
      {
        $group: {
          _id: "$exam",
          sets: { $sum: 1 },
          questions: { $sum: { $ifNull: ["$data.pagination.total", 0] } },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();

  return rows.map((row) => ({
    exam: row._id,
    sets: row.sets,
    questions: row.questions,
  }));
}

// ---------------------------------------------------------------------------

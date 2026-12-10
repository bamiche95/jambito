#!/usr/bin/env node
/**
 * Integrity check: does a stored set still match what the provider serves?
 *
 * `questions-coverage.mjs` answers "is every set present?". This answers the
 * different question "is what we stored *correct*?" — it picks whole seeded
 * sets, re-fetches every page from the provider, and compares the stored
 * questions with the live ones on the only fields a learner actually sees:
 * the question text, its options, and the correct answer.
 *
 * Questions are compared by content, not by index. The provider inserts and
 * reorders questions over time, so an index-by-index diff would report noise
 * everywhere; a content diff reports exactly the two things worth knowing:
 *
 *   stale  — a stored question the provider no longer serves (removed/edited)
 *   missed — a question the provider serves that we never stored (the set grew
 *            or changed since it was seeded, so re-run with --force)
 *
 * A seeded set that only grew is not a defect in what we did: it is a cache
 * that has aged, and it is reported as such rather than as a failure.
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-questions.mjs
 *   node --env-file=.env.local scripts/verify-questions.mjs --sample 10
 *   node --env-file=.env.local scripts/verify-questions.mjs --key questions_waec_2025_government_all
 *   node --env-file=.env.local scripts/verify-questions.mjs --exam JAMB --sample 5
 *   node --env-file=.env.local scripts/verify-questions.mjs --json
 *
 * Exit codes: 0 every checked set matches, 1 configuration error,
 * 2 a stored set no longer matches the provider.
 */

import { MongoClient } from "mongodb";
import {
  aggregateKeyFor,
  mergeQuestionPages,
  norm,
  normalizeQuestionsResponse,
} from "../lib/questionsShape.js";

const BASE = "https://api.myquest.com.ng/api/questions";
const DB_NAME = process.env.MONGODB_DB ?? "jambito";
const COLLECTION = "questions";
/** Matches the seeder: no set has more than 10 pages. */
const MAX_PAGES_PER_SET = 10;

const argv = process.argv.slice(2);
const wantsJson = argv.includes("--json");

/** Reads `--name value` / `--name=value`; returns true for a bare `--name`. */
function arg(name) {
  const inline = argv.find((entry) => entry.startsWith(`--${name}=`));
  if (inline) {
    const value = inline.slice(name.length + 3);
    return value === "" ? true : value;
  }
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) return true;
  return next;
}

function intArg(name, fallback) {
  const value = arg(name);
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Repeatable flag: `--key a --key b`, plus comma lists. */
function listArg(name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    if (entry === `--${name}`) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) values.push(next);
    } else if (entry.startsWith(`--${name}=`)) {
      values.push(entry.slice(name.length + 3));
    }
  }
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}

const options = {
  sample: Math.max(1, intArg("sample", 3)),
  keys: listArg("key"),
  exams: listArg("exam"),
  rate: Math.max(0, intArg("rate", 1200)),
  diffs: Math.max(1, intArg("diffs", 3)),
};

const log = (...args) => {
  if (!wantsJson) console.log(...args);
};
const warn = (...args) => {
  if (!wantsJson) console.warn(...args);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/** Matches the seeder's pacer, so a verification run is no burstier than a seed. */
let nextSlotAt = 0;
async function pace() {
  if (options.rate <= 0) return;
  const now = Date.now();
  const wait = Math.max(0, nextSlotAt - now);
  nextSlotAt = Math.max(now, nextSlotAt) + options.rate;
  if (wait > 0) await sleep(wait);
}

const BACKOFF_MS = [5000, 15000, 30000];

/** One provider call. 403 means "nothing published", which is a per-set finding. */
async function callProvider(query, body) {
  const url = BASE + (query ? `?${query}` : "");
  let lastError = null;

  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt += 1) {
    await pace();
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.MYQUEST_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      lastError = error;
      if (attempt === BACKOFF_MS.length) break;
      warn(`  retry ${attempt + 1}/${BACKOFF_MS.length}: ${error.message}`);
      await sleep(BACKOFF_MS[attempt]);
      continue;
    }

    if (response.ok) {
      const payload = await response.json();
      if (!payload || payload.success === false || !payload.data) {
        throw new Error("provider returned an unsuccessful response");
      }
      return { ok: true, status: response.status, data: payload.data };
    }

    const text = await response.text().catch(() => "");
    const detail = text.slice(0, 200);
    if (response.status === 403) {
      return { ok: false, status: 403, error: "provider 403 (no content)" };
    }
    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`HTTP ${response.status} ${detail}`);
      if (attempt === BACKOFF_MS.length) break;
      warn(`  retry ${attempt + 1}/${BACKOFF_MS.length} after HTTP ${response.status}`);
      await sleep(BACKOFF_MS[attempt]);
      continue;
    }
    throw new Error(`HTTP ${response.status} ${detail}`);
  }

  throw lastError ?? new Error("provider call failed");
}

/** Fetches every page of one set exactly the way the seeder did. */
async function fetchLiveSet(set) {
  /** callProvider reports a refusal as a value; here it is a thrown finding. */
  const page = async (number) => {
    const result = await callProvider("", { ...set, page: number });
    if (!result.ok) {
      const error = new Error(result.error ?? `HTTP ${result.status}`);
      error.status = result.status;
      throw error;
    }
    return normalizeQuestionsResponse(result.data);
  };

  const first = await page(1);

  const pages = [first];
  const pagination = first.pagination ?? {};
  const declared = Number(pagination.total_pages);
  const pageCount =
    Number.isFinite(declared) && declared >= 1
      ? Math.min(Math.floor(declared), MAX_PAGES_PER_SET)
      : first.questions.length
        ? 1
        : 0;

  for (let number = 2; number <= pageCount; number += 1) {
    pages.push(await page(number));
  }

  return mergeQuestionPages(pages).questions;
}

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

/**
 * Identity of one question for comparison: text, options and answer, normed.
 *
 * Anything the learner can see counts. The explanation is included only when
 * the provider supplies one, so a provider that starts returning explanations
 * does not read as every question having changed.
 */
function contentKey(question) {
  const optionsPart = Object.keys(question.options ?? {})
    .sort()
    .map((letter) => `${letter}:${norm(question.options[letter])}`)
    .join("|");
  const text = norm(question.question).replace(/\s+/g, " ");
  const explanation = norm(question.explanation);
  return `${text}::${optionsPart}::${norm(question.correctAnswer)}` +
    (explanation ? `::${explanation}` : "");
}

/** Compares stored questions with freshly fetched ones, by content. */
function compareQuestions(stored, live) {
  const storedKeys = stored.map(contentKey);
  const liveKeys = live.map(contentKey);
  const liveSet = new Set(liveKeys);
  const storedSet = new Set(storedKeys);

  const stale = [];
  const missed = [];
  stored.forEach((question, index) => {
    if (!liveSet.has(storedKeys[index])) stale.push({ index, question });
  });
  live.forEach((question, index) => {
    if (!storedSet.has(liveKeys[index])) missed.push({ index, question });
  });

  const sameOrder =
    storedKeys.length === liveKeys.length &&
    storedKeys.every((key, index) => key === liveKeys[index]);

  return { stored: stored.length, live: live.length, stale, missed, sameOrder };
}

// ---------------------------------------------------------------------------
// Choosing what to check
// ---------------------------------------------------------------------------

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Picks whole seeded sets to verify: either the exact `--key`s given, or a
 * random sample. `$sample` is used so repeated runs cover the corpus instead of
 * re-checking the same first document, which is what a `find().limit()` does.
 */
async function pickTargets(collection) {
  const wholeSets = { page: "all" };

  if (options.keys.length) {
    return collection.find({ ...wholeSets, cacheKey: { $in: options.keys } }).toArray();
  }

  if (options.exams.length) {
    wholeSets.exam = {
      $in: options.exams.map(
        (exam) => new RegExp(`^${escapeRegex(exam)}$`, "i")
      ),
    };
  }

  return collection
    .aggregate([{ $match: wholeSets }, { $sample: { size: options.sample } }])
    .toArray();
}

// ---------------------------------------------------------------------------
// Verifying one set
// ---------------------------------------------------------------------------

/**
 * Checks one stored `_all` document against a live re-fetch of its set.
 *
 * `status` is the whole point of classifying rather than comparing counts:
 *   ok        — same questions, same content
 *   reordered — same questions, different order (harmless for a CBT test)
 *   outdated  — the provider now serves more than we stored (the cache aged;
 *               re-run the seeder with --force, nothing was ever wrong)
 *   changed   — we hold questions the provider no longer serves, so our copy
 *               cannot be trusted
 *   blocked   — the provider refuses the set now (403); nothing to compare
 */
async function verifyOne(doc) {
  const set = { exam: doc.exam, exam_year_id: doc.year, subject: doc.subject };
  const stored = Array.isArray(doc?.data?.questions) ? doc.data.questions : [];
  const result = {
    key: doc.cacheKey,
    exam: doc.exam,
    year: doc.year,
    subject: doc.subject,
    stored: stored.length,
    live: null,
    status: "ok",
    stale: [],
    missed: [],
    note: null,
  };

  // The key itself has to match the set it claims to describe, or nothing below
  // means anything: this is the drift the shared shape module exists to prevent.
  const expectedKey = aggregateKeyFor(set);
  if (expectedKey !== doc.cacheKey) {
    result.status = "changed";
    result.note = `key drift: stored under ${doc.cacheKey}, shape says ${expectedKey}`;
    return result;
  }

  let live;
  try {
    live = await fetchLiveSet(set);
  } catch (error) {
    result.status = error?.status === 403 ? "blocked" : "unreadable";
    result.note = error?.message ?? String(error);
    return result;
  }

  const diff = compareQuestions(stored, live);
  result.live = diff.live;
  result.stale = diff.stale;
  result.missed = diff.missed;

  // Page 1 is served from this document (lib/questions.js prefers the `_all`
  // key), so its pagination has to describe the merged list. A seeded `_all`
  // that still says `total: 40` over 50 questions is exactly how the last ten
  // would disappear from a 50-question WAEC set without any error anywhere.
  const pagination = doc?.data?.pagination ?? null;
  const paginationOk =
    !pagination ||
    (Number(pagination.total) === stored.length &&
      Number(pagination.total_pages) === 1);

  if (diff.stale.length) result.status = "changed";
  else if (!paginationOk) {
    result.status = "changed";
    result.note =
      `page-1 aggregate reports total ${pagination.total} / ` +
      `total_pages ${pagination.total_pages} over ${stored.length} question(s)`;
  } else if (diff.live !== diff.stored) result.status = "outdated";
  else if (!diff.sameOrder) result.status = "reordered";

  return result;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function preview(question) {
  const text = String(question?.question ?? "").replace(/\s+/g, " ").trim();
  return text.length > 78 ? `${text.slice(0, 78)}…` : text;
}

function printResults(results) {
  log("=== Verification: stored sets vs a live re-fetch ===");

  const counts = {
    ok: 0,
    reordered: 0,
    outdated: 0,
    changed: 0,
    blocked: 0,
    unreadable: 0,
  };

  log("");
  const rows = results.map((result) => {
    counts[result.status] = (counts[result.status] ?? 0) + 1;
    return {
      result,
      label: `${result.exam} ${result.year} ${result.subject}`,
      numbers: `${result.live ?? "?"} live / ${result.stored} stored`,
    };
  });

  // Long labels are normal (POST-UTME year tokens are words), so the columns are
  // sized from the data rather than a fixed width that would collide.
  const labelWidth = Math.max(24, ...rows.map((row) => row.label.length + 2));
  const numbersWidth = Math.max(18, ...rows.map((row) => row.numbers.length + 2));

  for (const row of rows) {
    log(
      `  ${row.label.padEnd(labelWidth)}${row.numbers.padEnd(numbersWidth)}` +
        row.result.status
    );
    if (row.result.note) log(`    ${row.result.note}`);
  }

  const broken = results.filter((result) => result.status === "changed");

  for (const result of broken) {
    warn(`\n${result.exam} ${result.year} ${result.subject}`);
    for (const entry of result.stale.slice(0, options.diffs)) {
      warn(`  stored but not served (#${entry.index + 1}): ${preview(entry.question)}`);
    }
    if (result.stale.length > options.diffs) {
      warn(`  ... and ${result.stale.length - options.diffs} more stale question(s)`);
    }
    for (const entry of result.missed.slice(0, options.diffs)) {
      warn(`  served but not stored (#${entry.index + 1}): ${preview(entry.question)}`);
    }
    if (result.missed.length > options.diffs) {
      warn(`  ... and ${result.missed.length - options.diffs} more new question(s)`);
    }
  }

  // An aged cache is worth saying out loud, but it is not corruption: the
  // questions we hold are all still real, there are simply newer ones upstream.
  const aged = results.filter((result) => result.status === "outdated");
  if (aged.length) {
    log(
      `\n  ${aged.length} set(s) grew on the provider since seeding — ` +
        "re-run npm run seed:questions -- --force to refresh them"
    );
  }

  log(
    `\n  ${results.length} set(s) checked: ${counts.ok} ok, ` +
      `${counts.reordered} reordered, ${counts.outdated} outdated, ` +
      `${counts.changed} changed, ${counts.blocked} blocked, ` +
      `${counts.unreadable} unreadable`
  );

  if (!results.length) {
    warn("\n  Nothing to check: the collection holds no seeded set documents.");
  } else if (!broken.length) {
    log("\nNo stored question contradicts the provider.");
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  if (!process.env.MYQUEST_API_KEY) {
    console.error(
      "MYQUEST_API_KEY is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/verify-questions.mjs"
    );
    return 1;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "MONGODB_URI is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/verify-questions.mjs"
    );
    return 1;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const collection = client.db(DB_NAME).collection(COLLECTION);

  const targets = await pickTargets(collection);
  await client.close();

  if (options.keys.length && targets.length !== options.keys.length) {
    const found = new Set(targets.map((doc) => doc.cacheKey));
    for (const key of options.keys) {
      if (!found.has(key)) warn(`  no stored set with cacheKey ${key}`);
    }
  }

  const results = [];
  for (const doc of targets) {
    results.push(await verifyOne(doc));
  }

  if (wantsJson) {
    console.log(
      JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2)
    );
  } else {
    printResults(results);
  }

  const failed = results.some(
    (result) => result.status === "changed" || result.status === "unreadable"
  );
  return failed ? 2 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("\nVerification failed:", error);
    process.exitCode = 1;
  });

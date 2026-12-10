#!/usr/bin/env node
/**
 * Seeds `jambito.questions` with every question set the MyQuest provider
 * advertises, so a learner's first tap never waits on the provider.
 *
 * The catalogue is read live on every run (get=exam -> get=exam_year_id ->
 * get=subject -> pages 1..total_pages). Nothing is hardcoded, so a board or a
 * year that appears upstream tomorrow is picked up by tomorrow's run without a
 * code change. A board the provider refuses (HTTP 403) is recorded as empty
 * instead of failing the run: GCE and NECO answer 403 today and the provider
 * has confirmed they carry no content yet.
 *
 * Resumable by construction. A set whose merged document already exists is
 * skipped (pass --force to refresh it), so there is no state file to corrupt:
 * Ctrl-C at any moment and re-run to continue where it stopped.
 *
 * Two documents are written per set, both keyed through lib/questionsShape.js
 * so they are exactly what the live request path reads:
 *
 *   questions_<exam>_<year>_<subject>_p<N>   one per provider page
 *   questions_<exam>_<year>_<subject>_all    every page merged. Served for
 *                                            page 1, which is what stops a
 *                                            50-question WAEC set from being
 *                                            truncated to 40 on the CBT screen.
 *
 * Usage:
 *   node --env-file=.env.local scripts/seed-questions.mjs
 *   node --env-file=.env.local scripts/seed-questions.mjs --dry-run
 *   node --env-file=.env.local scripts/seed-questions.mjs --exam GST
 *   node --env-file=.env.local scripts/seed-questions.mjs --exam WAEC --year 2025
 *   node --env-file=.env.local scripts/seed-questions.mjs --limit 20 --force
 *
 * Exit codes: 0 everything seeded, 1 configuration error, 2 some sets failed.
 */

import { MongoClient } from "mongodb";
import {
  aggregateKeyFor,
  cacheKeyFor,
  mergeQuestionPages,
  norm,
  normalizeQuestionsResponse,
} from "../lib/questionsShape.js";

const BASE = "https://api.myquest.com.ng/api/questions";
const DB_NAME = process.env.MONGODB_DB ?? "jambito";
const COLLECTION = "questions";

/** A set that claims more pages than this is almost certainly a bad response. */
const MAX_PAGES_PER_SET = 50;

const argv = process.argv.slice(2);
const wantsJson = argv.includes("--json");
const wantsHelp = argv.includes("--help") || argv.includes("-h");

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

/** Repeatable flag: `--exam JAMB --exam WAEC`, plus comma lists. */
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
  exams: listArg("exam"),
  years: listArg("year"),
  subjects: listArg("subject"),
  rate: Math.max(0, intArg("rate", 1500)),
  concurrency: Math.max(1, Math.min(4, intArg("concurrency", 1))),
  limit: Math.max(0, intArg("limit", 0)),
  force: argv.includes("--force"),
  dryRun: argv.includes("--dry-run"),
};

const HELP = `Seed the jambito.questions cache from the MyQuest provider.

Usage:
  node --env-file=.env.local scripts/seed-questions.mjs [flags]

Flags:
  --exam <name>       only this board (repeatable, or comma separated)
  --year <year>       only this year (repeatable; matched case-insensitively)
  --subject <name>    only this subject (repeatable)
  --rate <ms>         pause between provider calls (default 1500, 0 = no pause)
  --concurrency <n>   sets seeded in parallel (default 1, max 4)
  --limit <n>         stop after n sets that actually needed fetching
  --force             re-fetch sets that are already stored
  --dry-run           print the plan, fetch no questions, write nothing
  --json              print only the JSON summary
  --help              show this text

The run is resumable: stored sets are skipped, so re-running continues where the
last run stopped. Exit codes: 0 clean, 1 configuration error, 2 partial.`;

const log = (...args) => {
  if (!wantsJson) console.log(...args);
};
const warn = (...args) => {
  if (!wantsJson) console.warn(...args);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Provider access: paced, retried, and honest about a refused board
// ---------------------------------------------------------------------------

const stats = {
  requests: 0,
  rateLimited: 0,
  retries: 0,
  failedRequests: 0,
};

/**
 * A board the provider will not serve us (HTTP 403).
 *
 * Not retried: the same key gets the same answer, so retrying only burns time
 * and risks a throttle. It is recorded as "no content" and the run continues,
 * because one unavailable board must not stop 700 available sets.
 */
class ProviderBlocked extends Error {
  constructor(message) {
    super(message);
    this.name = "ProviderBlocked";
  }
}

/**
 * Global pacer. Requests queue behind `nextSlotAt` rather than sleeping a flat
 * amount each time, so retries do not drift into a burst. Measured behaviour:
 * 429s arrive on bursts and clear in under 65s, with no Retry-After header to
 * honour, so the backoff below is a fixed ladder rather than a header read.
 */
let nextSlotAt = 0;
async function pace() {
  if (options.rate <= 0) return;
  const now = Date.now();
  const wait = Math.max(0, nextSlotAt - now);
  nextSlotAt = Math.max(now, nextSlotAt) + options.rate;
  if (wait > 0) await sleep(wait);
}

const BACKOFF_MS = [5000, 10000, 20000, 40000, 60000];

/**
 * One provider call, with the retry policy the probe pointed at:
 *   429 + 5xx + network/timeout -> retried on the backoff ladder
 *   403                         -> ProviderBlocked (no retry)
 *   other 4xx                   -> thrown (a 400 means our request is wrong)
 */
async function callProvider(query, body) {
  const url = BASE + (query ? `?${query}` : "");
  let lastError = null;

  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt += 1) {
    await pace();
    stats.requests += 1;

    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.MYQUEST_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
        // A hung socket would otherwise stall the whole seed at 698/701.
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      lastError = error;
      stats.failedRequests += 1;
      if (attempt === BACKOFF_MS.length) break;
      stats.retries += 1;
      warn(`  retry ${attempt + 1}/${BACKOFF_MS.length}: ${error.message}`);
      await sleep(BACKOFF_MS[attempt]);
      continue;
    }

    if (response.status === 403) {
      throw new ProviderBlocked(
        "provider refused this board with 403 (no content on the provider yet)"
      );
    }

    if (response.ok) {
      try {
        return await response.json();
      } catch (error) {
        throw new Error(`provider returned unparseable JSON: ${error.message}`);
      }
    }

    const text = await response.text().catch(() => "");
    const detail = text.slice(0, 300);
    if (response.status === 429) stats.rateLimited += 1;

    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`HTTP ${response.status} ${detail}`);
      stats.failedRequests += 1;
      if (attempt === BACKOFF_MS.length) break;
      stats.retries += 1;
      warn(
        `  retry ${attempt + 1}/${BACKOFF_MS.length} after HTTP ${response.status}`
      );
      await sleep(BACKOFF_MS[attempt]);
      continue;
    }

    throw new Error(`HTTP ${response.status} ${detail}`);
  }

  throw lastError ?? new Error("provider call failed");
}

// ---------------------------------------------------------------------------
// Reading the provider payloads
// ---------------------------------------------------------------------------

/** Keys that can name a row in the list endpoints, most specific first. */
const LIST_LABEL_KEYS = [
  "exam",
  "exam_year_id",
  "year",
  "subject",
  "name",
  "title",
  "label",
  "value",
  "slug",
  "id",
];

const LIST_CONTAINER_KEYS = [
  "exams",
  "years",
  "subjects",
  "items",
  "results",
  "list",
  "data",
];

/** The list endpoints have returned a bare array, `{data: []}` and named keys. */
function asList(payload) {
  if (!payload || typeof payload !== "object") return [];
  const root = payload.data ?? payload.result ?? payload;
  if (Array.isArray(root)) return root;
  if (root && typeof root === "object") {
    for (const key of LIST_CONTAINER_KEYS) {
      if (Array.isArray(root[key])) return root[key];
    }
  }
  return [];
}

function labelOf(item) {
  if (item == null) return "";
  if (typeof item === "string" || typeof item === "number") return String(item);
  if (typeof item === "object") {
    for (const key of LIST_LABEL_KEYS) {
      const value = item[key];
      if (value != null && value !== "") return String(value);
    }
  }
  return "";
}

function unique(values) {
  return [...new Set(values.filter((value) => value !== ""))];
}

/**
 * One page of one set, already normalized.
 *
 * `exam_year_id` goes out as the string the catalogue returned. Year tokens are
 * not always numeric — `gst`, `ent`, `yabatechpostutme` are real ids — and the
 * Number() cast the request path used to do turned them into NaN, which the
 * provider rejects with 400 "Missing required parameters".
 */
async function fetchPage(set, page) {
  const payload = await callProvider("", {
    exam: set.exam,
    exam_year_id: set.year,
    subject: set.subject,
    page,
  });
  if (!payload || payload.success === false || !payload.data) {
    throw new Error("provider returned an unsuccessful response");
  }
  return normalizeQuestionsResponse(payload.data);
}

/** How many pages this set really has, from the provider's own pagination. */
function totalPagesOf(data) {
  const pagination = data?.pagination ?? {};
  const totalPages = Number(pagination.total_pages);
  if (Number.isFinite(totalPages) && totalPages >= 1) {
    return Math.min(Math.floor(totalPages), MAX_PAGES_PER_SET);
  }
  const perPage = Number(pagination.per_page);
  const total = Number(pagination.total);
  if (perPage > 0 && total > 0) {
    return Math.min(Math.ceil(total / perPage), MAX_PAGES_PER_SET);
  }
  return data?.questions?.length ? 1 : 0;
}

/**
 * Removes repeats *across* pages. Page windows can overlap when questions are
 * inserted between two page requests, and storing both copies would show a
 * learner the same question twice in one test.
 */
function dedupeQuestions(questions) {
  const seen = new Set();
  const out = [];
  for (const question of questions) {
    const optionsKey = Object.keys(question.options ?? {})
      .sort()
      .map((letter) => `${letter}:${norm(question.options[letter])}`)
      .join(",");
    const key = `${norm(question.question).replace(/\s+/g, " ")}|${optionsKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(question);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The catalogue: what does the provider say exists?
// ---------------------------------------------------------------------------

/**
 * Reads exams -> years -> subjects live. Filters are applied while walking, so
 * `--exam GST` costs 2 requests instead of ~50.
 *
 * A board that answers 403 is recorded as blocked and skipped; an empty subject
 * list is recorded as "nothing published yet". Neither is an error: 9 of
 * POST-UTME's 10 year tokens legitimately return zero subjects.
 */
async function walkCatalogue() {
  const allExams = unique(asList(await callProvider("get=exam")).map(labelOf));
  if (!allExams.length) {
    throw new Error("the provider listed no boards at all");
  }

  const exams = options.exams.length
    ? allExams.filter((exam) =>
        options.exams.some((wanted) => norm(wanted) === norm(exam))
      )
    : allExams;

  if (!exams.length) {
    throw new Error(
      `no board matched --exam ${options.exams.join(", ")}. ` +
        `The provider lists: ${allExams.join(", ")}`
    );
  }

  const catalogue = { allExams, exams: [], blocked: [] };

  for (const exam of exams) {
    try {
      const years = unique(
        asList(await callProvider("get=exam_year_id", { exam })).map(labelOf)
      );

      const wantedYears = options.years.length
        ? years.filter((year) =>
            options.years.some((wanted) => norm(wanted) === norm(year))
          )
        : years;

      const entry = { exam, years: wantedYears.length, sets: [], emptyYears: [] };

      for (const year of wantedYears) {
        // Year ids are strings, never numbers: "gst", "ent", "yabatechpostutme".
        const subjects = unique(
          asList(
            await callProvider("get=subject", {
              exam,
              exam_year_id: String(year),
            })
          ).map(labelOf)
        );

        if (!subjects.length) {
          entry.emptyYears.push(String(year));
          continue;
        }

        const wanted = options.subjects.length
          ? subjects.filter((subject) =>
              options.subjects.some((wanted) => norm(wanted) === norm(subject))
            )
          : subjects;

        for (const subject of wanted) {
          entry.sets.push({ exam, year: String(year), subject });
        }
      }

      catalogue.exams.push(entry);
    } catch (error) {
      if (error instanceof ProviderBlocked) {
        catalogue.blocked.push({ exam, reason: error.message });
        continue;
      }
      throw error;
    }
  }

  return catalogue;
}

// ---------------------------------------------------------------------------
// Seeding one set
// ---------------------------------------------------------------------------

/**
 * Fetches every page of one set and stores it.
 *
 * Resumability lives here: the merged `_all` document is the marker for "this
 * set is complete", so a re-run costs one MongoDB read per set and zero provider
 * calls. That is why there is no state file — the database is the state.
 */
async function seedSet(collection, set) {
  const pageKey = (page) =>
    cacheKeyFor({
      exam: set.exam,
      exam_year_id: set.year,
      subject: set.subject,
      page,
    });
  const aggregateKey = aggregateKeyFor({
    exam: set.exam,
    exam_year_id: set.year,
    subject: set.subject,
  });

  if (!options.force) {
    const stored = await collection.findOne(
      { cacheKey: aggregateKey },
      { projection: { _id: 1 } }
    );
    if (stored) return { status: "skipped" };
  }

  const first = await fetchPage(set, 1);
  const pageCount = totalPagesOf(first);
  const pages = [first];
  for (let page = 2; page <= pageCount; page += 1) {
    pages.push(await fetchPage(set, page));
  }

  // mergeQuestionPages rewrites pagination for the merged list (total: 50 over
  // both pages, not 40 over page 1) so nothing downstream believes there is a
  // page 2 left to fetch.
  const merged = mergeQuestionPages(pages);
  const deduped = dedupeQuestions(merged.questions);
  const duplicates = merged.questions.length - deduped.length;
  const data =
    duplicates > 0 ? mergeQuestionPages([{ questions: deduped }]) : merged;

  const now = new Date();
  const base = {
    createdAt: now,
    seededAt: now,
    exam: set.exam,
    year: set.year,
    subject: set.subject,
  };

  const operations = pages.map((pageData, index) => ({
    updateOne: {
      filter: { cacheKey: pageKey(index + 1) },
      update: {
        $set: {
          ...base,
          cacheKey: pageKey(index + 1),
          data: pageData,
          page: index + 1,
        },
      },
      upsert: true,
    },
  }));

  operations.push({
    updateOne: {
      filter: { cacheKey: aggregateKey },
      update: {
        $set: { ...base, cacheKey: aggregateKey, data, page: "all" },
      },
      upsert: true,
    },
  });

  // ordered: false — one bad document must not abandon the other pages of the
  // set, and a retried write is idempotent because every filter is a cacheKey.
  await collection.bulkWrite(operations, { ordered: false });

  return {
    status: "seeded",
    pages: pages.length,
    questions: data.questions.length,
    images: data.questions.filter((question) => question.image).length,
    duplicates,
    empty: data.questions.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function fmtDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function printPlan(catalogue, total) {
  log("\n=== Plan (questions are not fetched, nothing is written) ===");
  for (const entry of catalogue.exams) {
    const emptyNote = entry.emptyYears.length
      ? `, ${entry.emptyYears.length} year(s) with no subjects yet (${entry.emptyYears
          .slice(0, 6)
          .join(", ")}${entry.emptyYears.length > 6 ? ", ..." : ""})`
      : "";
    log(
      `  ${entry.exam}: ${entry.years} year(s), ${entry.sets.length} set(s)${emptyNote}`
    );
  }
  for (const blocked of catalogue.blocked) {
    log(`  ${blocked.exam}: no content on the provider (HTTP 403) - skipped`);
  }
  log(`\n  TOTAL: ${total} set(s), at least ${total} provider request(s)`);
}

function printSummary(summary) {
  log("\n=== Result ===");
  for (const [exam, board] of summary.perBoard) {
    log(
      `  ${exam}: ${board.seeded} seeded, ${board.skipped} already stored, ` +
        `${board.failed} failed — ${board.questions} question(s)`
    );
  }
  for (const blocked of summary.blocked) {
    log(`  ${blocked.exam}: no content on the provider (HTTP 403) - not seeded`);
  }

  log(
    `\n  sets: ${summary.seeded} seeded, ${summary.skipped} skipped, ` +
      `${summary.failed} failed of ${summary.total}` +
      (summary.emptySets ? ` (${summary.emptySets} came back empty)` : "")
  );
  log(`  questions stored: ${summary.questions}`);
  log(`  pages stored: ${summary.pages}`);
  log(
    `  images: ${summary.images} question(s) with an image` +
      (summary.images === 0 ? " (the provider sent none)" : "")
  );
  if (summary.duplicates) {
    log(`  duplicates dropped across page windows: ${summary.duplicates}`);
  }
  if (summary.blockedSets) {
    log(`  sets refused mid-run with 403: ${summary.blockedSets}`);
  }
  log(
    `  requests: ${summary.requests} (${summary.rateLimited} x 429, ` +
      `${summary.retries} retried, ${summary.failedRequests} failed)`
  );
  log(`  elapsed: ${fmtDuration(summary.elapsed)}`);

  if (summary.failures.length) {
    warn("\nFailures:");
    for (const failure of summary.failures.slice(0, 25)) {
      warn(`  ${failure.set}: ${failure.error}`);
    }
    if (summary.failures.length > 25) {
      warn(`  ... and ${summary.failures.length - 25} more`);
    }
    warn("Re-run to retry only the missing sets.");
    return 2;
  }

  log("\nDone. The cache is complete.");
  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  // --help is handled here rather than at module top level so the process is
  // never exited early: process.exit() can drop buffered stdout when it is a
  // pipe (`... --json > summary.json`).
  if (wantsHelp) {
    console.log(HELP);
    return 0;
  }

  if (!process.env.MYQUEST_API_KEY) {
    console.error(
      "MYQUEST_API_KEY is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/seed-questions.mjs"
    );
    return 1;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri && !options.dryRun) {
    console.error(
      "MONGODB_URI is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/seed-questions.mjs"
    );
    return 1;
  }

  log("MyQuest seeder");
  log(`Endpoint: ${BASE}`);
  log(
    `Pace: ${options.rate}ms between calls, concurrency ${options.concurrency}, ` +
      (options.force ? "--force (re-fetching stored sets)" : "resumable")
  );
  log("Reading the live catalogue (exams -> years -> subjects)...");

  const catalogue = await walkCatalogue();
  const sets = catalogue.exams.flatMap((entry) => entry.sets);
  const total = sets.length;

  for (const blocked of catalogue.blocked) {
    warn(`  ${blocked.exam}: no content on the provider (HTTP 403) - skipped`);
  }

  if (options.dryRun) {
    printPlan(catalogue, total);
    return 0;
  }

  if (!total) {
    warn("\nThe provider lists no sets to seed.");
    return 0;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const collection = client.db(DB_NAME).collection(COLLECTION);

  const startedAt = Date.now();
  const counters = {
    seeded: 0,
    skipped: 0,
    failed: 0,
    blockedSets: 0,
    emptySets: 0,
    questions: 0,
    images: 0,
    duplicates: 0,
    pages: 0,
  };
  const perBoard = new Map();
  const failures = [];

  const boardOf = (exam) => {
    if (!perBoard.has(exam)) {
      perBoard.set(exam, {
        seeded: 0,
        skipped: 0,
        failed: 0,
        questions: 0,
      });
    }
    return perBoard.get(exam);
  };

  let cursor = 0;
  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) return;
    stopping = true;
    warn(
      "\nInterrupted. Every set already stored is complete; re-run to continue."
    );
  });

  const progress = (set, result, elapsed) => {
    const done = counters.seeded + counters.skipped + counters.failed;
    const remaining = Math.max(0, total - done);
    const eta = done > 0 ? (elapsed / done) * remaining : 0;
    log(
      `[${String(done).padStart(4)}/${total}] ${set.exam} ${set.year} ` +
        `${set.subject}: ${result.questions}q in ${result.pages}p` +
        (result.duplicates ? ` (${result.duplicates} duplicate dropped)` : "") +
        ` - ${fmtDuration(elapsed)} elapsed, ETA ${fmtDuration(eta)}`
    );
  };

  const worker = async () => {
    while (!stopping) {
      if (options.limit && counters.seeded >= options.limit) return;

      const index = cursor;
      cursor += 1;
      if (index >= sets.length) return;

      const set = sets[index];
      const board = boardOf(set.exam);
      const label = `${set.exam} ${set.year} ${set.subject}`;

      try {
        const result = await seedSet(collection, set);
        if (result.status === "skipped") {
          counters.skipped += 1;
          board.skipped += 1;
          continue;
        }
        counters.seeded += 1;
        board.seeded += 1;
        counters.pages += result.pages;
        counters.questions += result.questions;
        counters.images += result.images;
        counters.duplicates += result.duplicates;
        board.questions += result.questions;
        if (result.empty) counters.emptySets += 1;
        progress(set, result, Date.now() - startedAt);
      } catch (error) {
        if (error instanceof ProviderBlocked) {
          // A 403 is "no content on the provider yet", not a failure: it must
          // not make the run exit 2 for a board that is simply unpublished.
          counters.blockedSets += 1;
          warn(`  403 ${label}: no content yet - skipped`);
          continue;
        }
        counters.failed += 1;
        board.failed += 1;
        failures.push({ set: label, error: error.message });
        warn(`  FAILED ${label}: ${error.message}`);
      }
    }
  };

  await Promise.all(
    Array.from({ length: options.concurrency }, () => worker())
  );
  await client.close();

  const summary = {
    generatedAt: new Date().toISOString(),
    total,
    ...counters,
    perBoard: [...perBoard.entries()],
    blocked: catalogue.blocked,
    failures,
    requests: stats.requests,
    rateLimited: stats.rateLimited,
    retries: stats.retries,
    failedRequests: stats.failedRequests,
    elapsed: Date.now() - startedAt,
  };

  if (wantsJson) {
    console.log(JSON.stringify(summary, null, 2));
  }
  return printSummary(summary);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("\nSeeding failed:", error);
    process.exitCode = 1;
  });


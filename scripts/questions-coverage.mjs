#!/usr/bin/env node
/**
 * Coverage report: how much of the corpus the provider advertises is actually
 * sitting in `jambito.questions`.
 *
 * Answers "are we done?" in one screen, and names the sets that are still
 * missing so `scripts/seed-questions.mjs` can be re-run until it prints none.
 *
 * The catalogue is read live (exams -> years -> subjects) and compared with the
 * stored documents, which also catches the two failure modes a plain count
 * hides:
 *   - a set that was stored but came back with 0 questions (provider empty)
 *   - a multi-page set whose page 1 is stored without its later pages
 *
 * The provider helpers below are deliberately NOT imported from the seeder: the
 * seeder throws on HTTP 403 to abandon a board, while this report has to record
 * it and keep walking. Same payload quirks, opposite failure policy.
 *
 * Usage:
 *   node --env-file=.env.local scripts/questions-coverage.mjs
 *   node --env-file=.env.local scripts/questions-coverage.mjs --exam POSTUTME
 *   node --env-file=.env.local scripts/questions-coverage.mjs --no-api
 *   node --env-file=.env.local scripts/questions-coverage.mjs --no-probe
 *   node --env-file=.env.local scripts/questions-coverage.mjs --json
 *
 * Exit codes: 0 every set the provider actually serves is stored, 1
 * configuration error, 2 something is missing or unreadable.
 */

import { MongoClient } from "mongodb";
import { aggregateKeyFor, norm } from "../lib/questionsShape.js";

const BASE = "https://api.myquest.com.ng/api/questions";
const DB_NAME = process.env.MONGODB_DB ?? "jambito";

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
  rate: Math.max(0, intArg("rate", 800)),
  show: Math.max(1, intArg("show", 8)),
  // Per-page size the provider was measured at; used only to spot a set whose
  // stored pages cannot possibly hold every question.
  perPage: Math.max(1, intArg("per-page", 40)),
  noApi: argv.includes("--no-api"),
  // Ask the provider about each unstored set, so a board it refuses (403) is
  // reported as blocked rather than as a cache gap.
  probe: !argv.includes("--no-probe"),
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

let nextSlotAt = 0;
async function pace() {
  if (options.rate <= 0) return;
  const now = Date.now();
  const wait = Math.max(0, nextSlotAt - now);
  nextSlotAt = Math.max(now, nextSlotAt) + options.rate;
  if (wait > 0) await sleep(wait);
}

/**
 * One provider call that never throws: a report must still print for the boards
 * it could read, and HTTP 403 for a board is a finding, not a crash.
 */
async function callProvider(query, body) {
  const url = BASE + (query ? `?${query}` : "");
  let lastError = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    await pace();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.MYQUEST_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(30_000),
      });

      if (response.ok) {
        return {
          ok: true,
          status: response.status,
          payload: await response.json(),
        };
      }

      const text = await response.text().catch(() => "");
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        await sleep([5000, 15000, 30000][attempt] ?? 30000);
        continue;
      }
      return {
        ok: false,
        status: response.status,
        error:
          response.status === 403 ? "no content (403)" : text.slice(0, 200),
      };
    } catch (error) {
      lastError = error.message;
      await sleep([5000, 15000, 30000][attempt] ?? 30000);
    }
  }

  return { ok: false, status: 0, error: lastError ?? "unreachable" };
}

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
 * Walks exams -> years -> subjects to collect the sets the provider advertises,
 * plus every board/year that could not be read.
 */
async function walkCatalogue() {
  const examsResult = await callProvider("get=exam");
  const allExams = unique(asList(examsResult.payload).map(labelOf));

  const catalogue = {
    allExams,
    exams: [],
    blocked: [],
    unreadable: examsResult.ok ? null : examsResult.error,
  };
  if (!examsResult.ok) return catalogue;

  const exams = options.exams.length
    ? allExams.filter((exam) =>
        options.exams.some((wanted) => norm(wanted) === norm(exam))
      )
    : allExams;

  for (const exam of exams) {
    const yearsResult = await callProvider("get=exam_year_id", { exam });
    if (!yearsResult.ok) {
      catalogue.blocked.push({ exam, reason: yearsResult.error });
      continue;
    }

    const years = unique(asList(yearsResult.payload).map(labelOf));
    const wantedYears = options.years.length
      ? years.filter((year) =>
          options.years.some((wanted) => norm(wanted) === norm(year))
        )
      : years;

    const entry = { exam, years: wantedYears.length, sets: [], emptyYears: [] };

    for (const year of wantedYears) {
      const subjectsResult = await callProvider("get=subject", {
        exam,
        exam_year_id: String(year),
      });
      if (!subjectsResult.ok) {
        entry.emptyYears.push({
          year: String(year),
          reason: subjectsResult.error,
        });
        continue;
      }

      const subjects = unique(asList(subjectsResult.payload).map(labelOf));
      if (!subjects.length) {
        entry.emptyYears.push({ year: String(year), reason: "no subjects" });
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
  }

  return catalogue;
}

// ---------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------

/**
 * Reads the counts without pulling the questions.
 *
 * A projection of every stored document would move ~20 MB to count things; the
 * aggregation below sends back one small row per document instead.
 */
async function readStored(collection) {
  const rows = await collection
    .aggregate([
      {
        $project: {
          cacheKey: 1,
          page: 1,
          exam: 1,
          year: 1,
          subject: 1,
          seededAt: 1,
          count: {
            $cond: [
              { $isArray: "$data.questions" },
              { $size: "$data.questions" },
              0,
            ],
          },
          total: "$data.pagination.total",
        },
      },
    ])
    .toArray();

  const sets = new Map();
  const pagesByBase = new Map();

  for (const row of rows) {
    if (!row.cacheKey) continue;
    if (row.page === "all") {
      const count = Number.isFinite(row.total) ? row.total : row.count;
      sets.set(row.cacheKey, { ...row, count });
    } else {
      const base = row.cacheKey.replace(/_p\d+$/, "");
      pagesByBase.set(base, (pagesByBase.get(base) ?? 0) + 1);
    }
  }

  return { sets, pagesByBase, documents: rows.length };
}

// ---------------------------------------------------------------------------
// Comparing the two
// ---------------------------------------------------------------------------

/** Compares advertised sets against stored ones, set by set. */
function buildReport(catalogue, stored) {
  const boards = [];
  const missing = [];
  const truncated = [];
  const emptyStored = [];
  const expectedKeys = new Set();
  let advertised = 0;
  let storedSets = 0;
  let questions = 0;

  for (const entry of catalogue.exams) {
    const board = {
      exam: entry.exam,
      years: entry.years,
      advertised: entry.sets.length,
      stored: 0,
      questions: 0,
      missing: 0,
      blocked: 0,
      emptyYears: entry.emptyYears,
    };

    for (const set of entry.sets) {
      advertised += 1;
      const key = aggregateKeyFor({
        exam: set.exam,
        exam_year_id: set.year,
        subject: set.subject,
      });
      expectedKeys.add(key);

      const doc = stored.sets.get(key);
      if (!doc) {
        board.missing += 1;
        missing.push({ ...set, key });
        continue;
      }

      board.stored += 1;
      storedSets += 1;
      board.questions += doc.count;
      questions += doc.count;

      if (doc.count === 0) emptyStored.push(set);

      // A stored set that claims more questions than its stored pages can hold
      // is the truncation failure: page 1 present, page 2 never written.
      const pages = stored.pagesByBase.get(key.replace(/_all$/, "")) ?? 0;
      const needed = Math.ceil(doc.count / options.perPage);
      if (doc.count > 0 && pages < needed) {
        truncated.push({ ...set, count: doc.count, pages, needed });
      }
    }

    boards.push(board);
  }

  // Only meaningful for a full walk: with --exam the other boards' stored
  // documents are not "stale", they are simply out of scope.
  const fullScope =
    !options.exams.length && !options.years.length && !options.subjects.length;
  const stale = fullScope
    ? [...stored.sets.keys()].filter((key) => !expectedKeys.has(key))
    : [];

  return {
    generatedAt: new Date().toISOString(),
    offline: false,
    advertised,
    stored: storedSets,
    questions,
    documents: stored.documents,
    boards,
    blocked: catalogue.blocked,
    unreadable: catalogue.unreadable,
    missing,
    truncated,
    emptyStored,
    stale,
    blockedSets: [],
  };
}

/**
 * Separates "the provider refuses this set" from "we failed to store it".
 *
 * GCE and NECO advertise years and subjects and then answer 403 on the questions
 * endpoint. A plain stored-vs-advertised diff therefore calls their 42 sets
 * "missing" forever and sends the next person re-running the seeder into a wall.
 * Each unstored set is asked for once: a 403 becomes a `blockedSets` finding
 * about the provider, and only a set the provider *does* serve stays `missing`.
 */
async function classifyUnstored(report) {
  const blockedSets = [];
  const missing = [];

  for (const set of report.missing) {
    if (!options.probe) {
      missing.push(set);
      continue;
    }

    const result = await callProvider("", {
      exam: set.exam,
      exam_year_id: set.year,
      subject: set.subject,
      page: 1,
    });

    if (result.status === 403) {
      blockedSets.push({ ...set, reason: "provider 403 (no content)" });
      const board = report.boards.find((entry) => entry.exam === set.exam);
      if (board) {
        // Move the set across so the per-board row agrees with the totals.
        board.missing -= 1;
        board.blocked += 1;
      }
      continue;
    }

    missing.push({
      ...set,
      reason: result.ok
        ? "provider served questions, nothing stored"
        : (result.error ?? "unreadable"),
    });
  }

  report.blockedSets = blockedSets;
  report.missing = missing;
}

/** --no-api: report only what the database holds, grouped by board. */
function offlineReport(stored) {
  const byExam = new Map();
  let questions = 0;

  for (const [key, doc] of stored.sets) {
    const exam = doc.exam ?? key.split("_")[1] ?? "(unlabelled)";
    if (!byExam.has(exam)) {
      byExam.set(exam, {
        exam,
        years: 0,
        advertised: null,
        stored: 0,
        questions: 0,
        missing: 0,
        blocked: 0,
        emptyYears: [],
      });
    }
    const board = byExam.get(exam);
    board.stored += 1;
    board.questions += doc.count;
    questions += doc.count;
  }

  return {
    generatedAt: new Date().toISOString(),
    offline: true,
    advertised: stored.sets.size,
    stored: stored.sets.size,
    questions,
    documents: stored.documents,
    boards: [...byExam.values()],
    blocked: [],
    unreadable: null,
    missing: [],
    truncated: [],
    emptyStored: [],
    stale: [],
    blockedSets: [],
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printReport(report) {
  const num = (value) => Number(value ?? 0).toLocaleString("en-US");

  log("=== Coverage: live catalogue vs jambito.questions ===");
  log(
    `\n  ${"board".padEnd(10)}${"years".padStart(6)}${"advertised".padStart(12)}` +
      `${"stored".padStart(9)}${"questions".padStart(12)}   status`
  );

  for (const board of report.boards) {
    const status = board.missing
      ? `${board.missing} missing`
      : board.blocked
        ? `${board.blocked} blocked (403)`
        : "ok";
    log(
      `  ${String(board.exam).padEnd(10)}${String(board.years).padStart(6)}` +
        `${String(board.advertised ?? "-").padStart(12)}` +
        `${String(board.stored).padStart(9)}` +
        `${num(board.questions).padStart(12)}   ${status}`
    );
  }

  for (const blocked of report.blocked) {
    log(`  ${String(blocked.exam).padEnd(10)}  no content on the provider (403)`);
  }

  for (const board of report.boards) {
    const nothingPublished = (board.emptyYears ?? []).filter(
      (entry) => entry.reason === "no subjects"
    );
    if (nothingPublished.length) {
      log(
        `  ${board.exam}: ${nothingPublished.length} year(s) with no subjects ` +
          `(${nothingPublished.map((entry) => entry.year).slice(0, 8).join(", ")})`
      );
    }
  }

  log(
    `\n  ${report.offline ? "stored" : "advertised"}: ${num(report.advertised)} set(s), ` +
      `stored: ${num(report.stored)}, questions: ${num(report.questions)}, ` +
      `documents: ${num(report.documents)}`
  );

  if (report.offline) {
    log("  (offline mode: the catalogue was not read, so nothing is compared)");
  } else {
    log(
      `  missing: ${report.missing.length}, blocked: ${(report.blockedSets ?? []).length}, ` +
        `truncated: ${report.truncated.length}, ` +
        `stored-but-empty: ${report.emptyStored.length}, stale keys: ${report.stale.length}`
    );
  }

  if ((report.blockedSets ?? []).length) {
    log(
      `\n  ${report.blockedSets.length} advertised set(s) are refused by the provider ` +
        "(HTTP 403, no content published) — not a gap in the cache"
    );
  }

  if (report.missing.length) {
    warn("\nMissing sets (re-run npm run seed:questions):");
    for (const set of report.missing.slice(0, options.show * 4)) {
      warn(
        `  ${set.exam} ${set.year} ${set.subject}` +
          (set.reason ? ` — ${set.reason}` : "")
      );
    }
    if (report.missing.length > options.show * 4) {
      warn(`  ... and ${report.missing.length - options.show * 4} more`);
    }
  }

  if (report.truncated.length) {
    warn("\nSets whose stored pages cannot hold all their questions:");
    for (const set of report.truncated.slice(0, options.show)) {
      warn(
        `  ${set.exam} ${set.year} ${set.subject}: ${set.count} questions ` +
          `but ${set.pages} page document(s), expected ${set.needed}`
      );
    }
  }

  if (report.emptyStored.length) {
    log(
      `\n  ${report.emptyStored.length} stored set(s) came back with no questions ` +
        "(provider empty at seed time)"
    );
  }

  if (report.stale.length) {
    warn(
      `\n  ${report.stale.length} stored key(s) are no longer advertised, e.g. ` +
        report.stale.slice(0, 3).join(", ")
    );
  }

  if (!report.offline && !report.missing.length && !report.truncated.length) {
    const blocked = (report.blockedSets ?? []).length;
    log(
      blocked
        ? `\nComplete: every set the provider serves is stored (${blocked} refused with 403).`
        : "\nComplete: every advertised set is stored."
    );
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  if (!options.noApi && !process.env.MYQUEST_API_KEY) {
    console.error(
      "MYQUEST_API_KEY is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/questions-coverage.mjs\n" +
        "(or pass --no-api to report only what is stored)"
    );
    return 1;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "MONGODB_URI is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/questions-coverage.mjs"
    );
    return 1;
  }

  const catalogue = options.noApi ? null : await walkCatalogue();
  if (catalogue && catalogue.unreadable) {
    console.error(
      `Could not read the exam list from the provider: ${catalogue.unreadable}`
    );
    return 2;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const stored = await readStored(client.db(DB_NAME).collection("questions"));
  await client.close();

  const report = catalogue
    ? buildReport(catalogue, stored)
    : offlineReport(stored);

  if (catalogue) await classifyUnstored(report);

  if (wantsJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }

  if (report.unreadable) return 2;
  if (report.missing.length || report.truncated.length) return 2;
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("\nCoverage report failed:", error);
    process.exitCode = 1;
  });

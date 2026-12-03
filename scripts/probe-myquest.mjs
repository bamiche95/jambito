#!/usr/bin/env node
/**
 * Read-only probe for the MyQuest question provider.
 *
 * Answers the four questions that decide whether the whole corpus can be pulled
 * into our own database — before a single question is written anywhere:
 *
 *  1. Does the `page` parameter actually work? A provider that ignores it (or
 *     caps at page 1) makes full extraction impossible; no crawler fixes that.
 *  2. How many questions come back per page?
 *  3. How many exam / year / subject combinations exist? The lists are read from
 *     the provider itself — lib/catalog.ts is only a UI/SEO hint and
 *     understates the real coverage (it hardcodes 3 exams, 27 years and 10
 *     "popular" subjects).
 *  4. Does a burst get throttled, and with what Retry-After?
 *
 * Nothing is written: there is no MongoDB import and no collection is touched,
 * so this is safe to point at the live key. It makes roughly
 * 1 + exams + (sampled years x exams) + a handful of page requests.
 *
 * The provider returns `data.questions` as a JSON *string*, which is why
 * lib/questions.js has normalizeQuestionsResponse(). This probe parses it the
 * same way — measuring the raw value would report "0 questions" and send us
 * chasing a bug that does not exist.
 *
 * Usage:
 *   node --env-file=.env.local scripts/probe-myquest.mjs
 *   node --env-file=.env.local scripts/probe-myquest.mjs --exam JAMB --year 2024
 *   node --env-file=.env.local scripts/probe-myquest.mjs --sample-years 3 --pages 5
 *   node --env-file=.env.local scripts/probe-myquest.mjs --burst 20 --json
 *
 * Exit codes: 0 ok, 1 configuration error, 2 the provider could not be read.
 */

import { createHash } from "node:crypto";

const BASE = "https://api.myquest.com.ng/api/questions";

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

function stringArg(name) {
  const value = arg(name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function intArg(name, fallback) {
  const value = arg(name);
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const options = {
  exam: stringArg("exam"),
  year: stringArg("year"),
  subject: stringArg("subject"),
  sampleYears: Math.max(1, Math.min(12, intArg("sample-years", 2))),
  pages: Math.max(1, Math.min(20, intArg("pages", 3))),
  burst: Math.max(0, Math.min(200, intArg("burst", 0))),
  key: stringArg("key"),
};

/**
 * The key actually sent.
 *
 * `--key` wins because the environment is not always the file: `node
 * --env-file` fills in variables that are missing, it never replaces one that is
 * already exported. A stale MYQUEST_API_KEY left in the shell therefore shadows
 * the real key in .env.local, and every request comes back 401 in a way that
 * looks like a provider problem rather than a shell problem.
 */
const API_KEY = options.key ?? process.env.MYQUEST_API_KEY ?? "";

const HELP = `Probe the MyQuest question provider (read-only, writes nothing).

Usage:
  node --env-file=.env.local scripts/probe-myquest.mjs [flags]

Flags:
  --exam <name>        only walk this exam (default: every exam listed)
  --year <year>        use this year for the pagination probe
  --subject <name>     use this subject for the pagination probe
  --sample-years <n>   years sampled per exam when counting subjects (default 2)
  --pages <n>          page numbers tested beyond page 1 (default 3)
  --burst <n>          extra page-1 requests, to observe throttling (default 0)
  --key <key>          send this API key instead of MYQUEST_API_KEY
  --json               print only the JSON report
  --help               show this text

What it reports:
  PAGINATION     real | capped | ignored    (does page=N return new questions?)
  PER_PAGE       questions returned per page
  COMBOS         exam x year x subject sets the provider advertises
  EST_REQUESTS   API calls a full crawl would take, at the observed page size
  RATE_LIMIT     whether a burst trips 429, and the Retry-After it sends
`;

// While --json is set the human log stays silent, so stdout stays valid JSON.
const log = (...args) => {
  if (!wantsJson) console.log(...args);
};
const warn = (...args) => {
  if (!wantsJson) console.warn(...args);
};

const stats = { calls: 0, failed: 0, rateLimited: 0, rateLimitHeaders: {} };

const RATE_HEADER_NAMES = [
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
];

/**
 * One provider call, shaped like callMyQuest() in lib/questions.js. Network
 * errors are returned rather than thrown: a probe should still print
 * everything it managed to learn before the failure.
 */
async function call(query, body) {
  const url = BASE + (query ? `?${query}` : "");
  const startedAt = Date.now();
  stats.calls += 1;

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body ?? {}),
    });
  } catch (error) {
    stats.failed += 1;
    return {
      url,
      status: 0,
      ok: false,
      ms: Date.now() - startedAt,
      headers: {},
      json: null,
      error: error.message,
    };
  }

  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  const headers = {};
  for (const name of RATE_HEADER_NAMES) {
    const value = response.headers.get(name);
    if (value != null) headers[name] = value;
  }
  if (Object.keys(headers).length) {
    stats.rateLimitHeaders = { ...stats.rateLimitHeaders, ...headers };
  }

  if (response.status === 429) stats.rateLimited += 1;
  if (!response.ok) stats.failed += 1;

  return {
    url,
    status: response.status,
    ok: response.ok,
    ms: Date.now() - startedAt,
    headers,
    json,
    // Keep a slice of a non-JSON body: that is where provider error text lives.
    text: json ? undefined : text.slice(0, 400),
    error: response.ok ? undefined : `HTTP ${response.status}`,
  };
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

const LIST_CONTAINER_KEYS = ["exams", "years", "subjects", "items", "results", "list", "data"];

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

function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `data.questions` may be a JSON string — never measure it before parsing. */
function questionsOf(payload) {
  let questions = payload?.data?.questions ?? payload?.questions;
  if (typeof questions === "string") {
    try {
      questions = JSON.parse(questions);
    } catch {
      questions = [];
    }
  }
  return Array.isArray(questions) ? questions : [];
}

function paginationOf(payload) {
  return payload?.data?.pagination ?? payload?.pagination ?? null;
}

const QUESTION_TEXT_KEYS = ["question", "question_text", "text", "body", "stem"];
const QUESTION_ID_KEYS = ["id", "_id", "question_id", "qid"];

function textOf(question) {
  if (question == null) return "";
  if (typeof question !== "object") return String(question);
  for (const key of QUESTION_TEXT_KEYS) {
    const value = question[key];
    if (value != null && value !== "") return String(value);
  }
  return "";
}

/** Normalised question texts — the reliable signal when ids are absent. */
function textsOf(questions) {
  return questions.map((question) =>
    textOf(question).trim().toLowerCase().replace(/\s+/g, " ")
  );
}

function idsOf(questions) {
  return questions.map((question) => {
    if (question && typeof question === "object") {
      for (const key of QUESTION_ID_KEYS) {
        const value = question[key];
        if (value != null && value !== "") return String(value);
      }
    }
    return null;
  });
}

function fingerprint(values) {
  return createHash("sha256").update(values.join("\u0000")).digest("hex").slice(0, 12);
}

function overlapRatio(a, b) {
  if (!a.length || !b.length) return 0;
  const seen = new Set(a);
  let hits = 0;
  for (const value of b) if (seen.has(value)) hits += 1;
  return hits / Math.max(a.length, b.length);
}

/** Trims a provider record down to something printable, keeping its shape. */
function shrink(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === "string") {
    return value.length > 140 ? `${value.slice(0, 137)}...` : value;
  }
  if (typeof value !== "object") return value;
  if (depth >= 2) return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  if (Array.isArray(value)) return value.slice(0, 3).map((entry) => shrink(entry, depth + 1));
  const out = {};
  for (const [key, entry] of Object.entries(value)) out[key] = shrink(entry, depth + 1);
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Step 1: what does the provider say exists?
// ---------------------------------------------------------------------------

const PREFERRED_SUBJECTS = [
  "use of english",
  "english language",
  "english",
  "mathematics",
  "maths",
  "physics",
];

/** Newest, oldest, then the middle year — spread out, so a count is not a guess. */
function pickSampleYears(years, count) {
  if (!years.length) return [];
  const sorted = [...years].sort((a, b) => {
    const left = Number(a);
    const right = Number(b);
    if (Number.isFinite(left) && Number.isFinite(right)) return right - left;
    return String(b).localeCompare(String(a));
  });

  const picked = [sorted[0], sorted[sorted.length - 1], sorted[Math.floor(sorted.length / 2)]];
  for (const year of sorted) {
    if (picked.length >= count) break;
    picked.push(year);
  }
  return unique(picked).slice(0, count);
}

function pickSubject(subjects) {
  for (const preferred of PREFERRED_SUBJECTS) {
    const hit = subjects.find((subject) => subject.toLowerCase() === preferred);
    if (hit) return hit;
  }
  // Loose match, for "Use of English (JAMB)" style labels.
  for (const preferred of PREFERRED_SUBJECTS) {
    const hit = subjects.find((subject) => subject.toLowerCase().includes(preferred));
    if (hit) return hit;
  }
  return subjects[0];
}

/**
 * Reads exams -> years -> subjects. Subjects are only sampled for the chosen
 * years, because year x subject is the expensive dimension: 3 exams with 27
 * years each would be 81 calls just to list subjects.
 */
async function walkCatalog() {
  const examsResponse = await call("get=exam");
  const exams = unique(asList(examsResponse.json).map(labelOf));

  const catalog = {
    scope: options.exam ?? "all exams",
    exams: {
      status: examsResponse.status,
      ok: examsResponse.ok,
      ms: examsResponse.ms,
      count: exams.length,
      values: exams,
      sampleRaw: shrink(asList(examsResponse.json)[0]),
      error: examsResponse.error ?? examsResponse.text ?? undefined,
    },
    byExam: [],
    target: null,
  };

  if (!examsResponse.ok || exams.length === 0) return catalog;

  const wanted = options.exam
    ? exams.filter((exam) => exam.toLowerCase() === options.exam.toLowerCase())
    : exams;
  const targetExams = wanted.length ? wanted : exams;

  for (const exam of targetExams) {
    const yearsResponse = await call("get=exam_year_id", { exam });
    const years = unique(asList(yearsResponse.json).map(labelOf));
    const sampledYears = [];

    // --year must work even when it is not one of the sampled years, otherwise
    // --year 2017 would probe nothing while --year 2024 worked.
    const requestedYear = options.year ? String(options.year) : null;
    let sampleYears = pickSampleYears(years, options.sampleYears);
    if (requestedYear && years.includes(requestedYear) && !sampleYears.includes(requestedYear)) {
      sampleYears = [...sampleYears, requestedYear];
    }

    for (const year of sampleYears) {
      // lib/questions.js casts the year with String(); keep the same shape.
      const subjectsResponse = await call("get=subject", {
        exam,
        exam_year_id: String(year),
      });
      const subjects = unique(asList(subjectsResponse.json).map(labelOf));
      sampledYears.push({
        year,
        status: subjectsResponse.status,
        ok: subjectsResponse.ok,
        ms: subjectsResponse.ms,
        count: subjects.length,
        values: subjects,
        sampleRaw: shrink(asList(subjectsResponse.json)[0]),
        error: subjectsResponse.error ?? subjectsResponse.text ?? undefined,
      });
    }

    const counted = sampledYears.filter((entry) => entry.ok && entry.count > 0);
    const averageSubjects = counted.length
      ? counted.reduce((sum, entry) => sum + entry.count, 0) / counted.length
      : 0;

    catalog.byExam.push({
      exam,
      years: {
        status: yearsResponse.status,
        ok: yearsResponse.ok,
        ms: yearsResponse.ms,
        count: years.length,
        values: years,
        error: yearsResponse.error ?? yearsResponse.text ?? undefined,
      },
      sampledYears,
      averageSubjects: Math.round(averageSubjects * 10) / 10,
    });

    if (!catalog.target) catalog.target = chooseTarget(exam, years, sampledYears);
  }

  return catalog;
}

/** The set used for the pagination probe: a real subject in a real year. */
function chooseTarget(exam, years, sampledYears) {
  const requestedYear = options.year ? String(options.year) : null;
  const year =
    requestedYear && years.includes(requestedYear)
      ? requestedYear
      : sampledYears.find((entry) => entry.count > 0)?.year ?? years[0] ?? sampledYears[0]?.year;

  if (!year) return null;

  const source = sampledYears.find((entry) => entry.year === String(year));
  const subjects = source?.values ?? [];

  if (options.subject) {
    const exact = subjects.find(
      (subject) => subject.toLowerCase() === options.subject.toLowerCase()
    );
    return { exam, year: String(year), subject: exact ?? options.subject };
  }

  const subject = pickSubject(subjects);
  return subject ? { exam, year: String(year), subject } : null;
}

// ---------------------------------------------------------------------------
// Step 2: does `page` do anything?
// ---------------------------------------------------------------------------

/**
 * Walks pages beyond page 1 and compares them with page 1. Texts, not ids,
 * are the signal: an id-less payload gives every question a positional id, so
 * an id-based check would happily "prove" pagination on a provider that
 * returns page 1 forever.
 */
async function probePagination(target) {
  const pageBody = (page) => ({
    exam: target.exam,
    exam_year_id: Number(target.year),
    subject: target.subject,
    page,
  });

  const first = await call("", pageBody(1));
  const firstQuestions = questionsOf(first.json);
  const pageOneTexts = textsOf(firstQuestions);
  const pagination = paginationOf(first.json);

  const report = {
    request: target,
    perPage: numOrNull(pagination?.per_page) ?? (firstQuestions.length || null),
    total: numOrNull(pagination?.total),
    totalPages: numOrNull(pagination?.total_pages),
    idCount: idsOf(firstQuestions).filter((id) => id != null).length,
    paginationShape: shrink(pagination),
    sampleRaw: shrink(firstQuestions[0]),
    pages: [
      {
        page: 1,
        status: first.status,
        ms: first.ms,
        count: firstQuestions.length,
        fingerprint: fingerprint(pageOneTexts),
        reportedCurrentPage: numOrNull(pagination?.current_page),
      },
    ],
    verdict: "unknown",
    reason: "",
    cappedAtPage: null,
    notes: [],
  };

  if (!first.ok) {
    report.verdict = "unreachable";
    report.reason = `page 1 returned ${first.status} — check MYQUEST_API_KEY, the exam name and the year`;
    report.error = first.text ?? first.error ?? null;
    return report;
  }

  if (report.total && report.perPage && report.total > report.perPage && report.totalPages === 1) {
    report.notes.push(
      "pagination.total exceeds per_page but total_pages is 1 — the advertised page count cannot be trusted"
    );
  }
  if (report.idCount === 0) {
    report.notes.push("questions carry no id field; pagination was judged on question text");
  }

  // Always test page 2 (the decisive one), then more, then the last page.
  const planned = new Set([2]);
  for (let page = 3; page <= options.pages + 1; page += 1) planned.add(page);
  if (report.totalPages && report.totalPages > Math.max(...planned)) {
    planned.add(Math.min(report.totalPages, 200));
  }

  let cappedAtPage = null;
  let repeated = false;
  let distinct = false;

  for (const page of [...planned].sort((left, right) => left - right)) {
    const response = await call("", pageBody(page));
    const questions = questionsOf(response.json);
    const texts = textsOf(questions);
    const entry = {
      page,
      status: response.status,
      ms: response.ms,
      count: questions.length,
      fingerprint: fingerprint(texts),
      reportedCurrentPage: numOrNull(paginationOf(response.json)?.current_page),
      overlapWithPage1: Number(overlapRatio(pageOneTexts, texts).toFixed(3)),
      identicalToPage1:
        texts.length > 0 &&
        texts.length === pageOneTexts.length &&
        texts.every((value, index) => value === pageOneTexts[index]),
      error: response.ok ? undefined : response.text ?? response.error ?? null,
    };
    report.pages.push(entry);

    if (!response.ok) {
      // A refused deep page is the "capped" signal.
      if (cappedAtPage == null) cappedAtPage = page - 1;
      continue;
    }
    if (entry.identicalToPage1 || entry.overlapWithPage1 >= 0.9) {
      repeated = true;
      continue;
    }
    if (questions.length > 0) distinct = true;
  }

  if (repeated) {
    report.verdict = "ignored";
    report.cappedAtPage = 1;
    report.reason =
      "page=N returns page 1's questions again — the page parameter is ignored or clamped, so a full crawl is impossible";
  } else if (distinct) {
    report.verdict = cappedAtPage ? "capped" : "real";
    report.cappedAtPage = cappedAtPage ?? null;
    report.reason = cappedAtPage
      ? `pages differ up to page ${cappedAtPage}, then deeper pages are refused`
      : "pages return distinct questions — a full crawl is possible";
  } else {
    report.verdict = "unknown";
    report.reason = "no page beyond 1 returned any questions";
  }

  return report;
}

// ---------------------------------------------------------------------------
// Step 3: how hard can we push?
// ---------------------------------------------------------------------------

/** Sequential identical requests: the cheapest way to find a throttle. */
async function probeBurst(target) {
  if (options.burst <= 0) return null;

  const requests = [];
  for (let index = 0; index < options.burst; index += 1) {
    const response = await call("", {
      exam: target.exam,
      exam_year_id: Number(target.year),
      subject: target.subject,
      page: 1,
    });
    const retryAfter = response.headers["retry-after"] ?? null;
    requests.push({
      index: index + 1,
      status: response.status,
      ms: response.ms,
      retryAfter,
      error: response.ok ? undefined : response.text ?? response.error ?? null,
    });

    if (response.status === 429) {
      const wait = Number(retryAfter);
      // Honour a short Retry-After so the run finishes; do not sleep for minutes.
      await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 5) * 1000 : 1000);
    }
  }

  const limited = requests.filter((entry) => entry.status === 429);
  return {
    requests: requests.length,
    rateLimited: limited.length,
    firstLimitedAtIndex: limited[0]?.index ?? null,
    retryAfter: limited.map((entry) => entry.retryAfter).filter(Boolean),
    averageMs: requests.length
      ? Math.round(requests.reduce((sum, entry) => sum + entry.ms, 0) / requests.length)
      : null,
    detail: requests,
  };
}

// ---------------------------------------------------------------------------
// Step 4: size the crawl
// ---------------------------------------------------------------------------

/**
 * combos = sum over exams of (years x average subjects in the sampled years).
 * An estimate, not a promise: subjects per year vary, and a partial walk
 * (--exam) only covers the exams it visited.
 */
function buildEstimates(catalog, pagination) {
  let combos = 0;
  for (const entry of catalog.byExam ?? []) {
    combos += entry.years.count * entry.averageSubjects;
  }

  // An ignored page parameter caps every set at page 1, whatever total_pages says.
  const pageIgnored = pagination?.verdict === "ignored";
  const observedPages = pagination?.totalPages;
  const assumedPagesPerSet = pageIgnored ? 1 : observedPages && observedPages > 0 ? observedPages : 1;
  const sets = Math.round(combos);

  return {
    scope: catalog.scope ?? "all exams",
    combos: sets,
    assumedPagesPerSet,
    pagesAssumption: pageIgnored
      ? "1 — the page parameter is ignored, so page 1 is all a crawl can reach"
      : observedPages
        ? "provider pagination.total_pages"
        : "1 — no total_pages reported, so multi-page sets would cost more",
    estRequests: Math.round(sets * assumedPagesPerSet),
    perExam: (catalog.byExam ?? []).map((entry) => ({
      exam: entry.exam,
      years: entry.years.count,
      averageSubjects: entry.averageSubjects,
      combos: Math.round(entry.years.count * entry.averageSubjects),
    })),
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function emit(report) {
  if (wantsJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printSummary(report);
}

function printSummary(report) {
  const catalog = report.catalog ?? { scope: "n/a", exams: { count: 0, values: [] }, byExam: [] };
  const pagination = report.pagination ?? {
    request: { exam: "-", year: "-", subject: "-" },
    verdict: "not run",
    reason: "the provider could not be read, so pagination was never tested",
    perPage: null,
    pages: [],
    notes: [],
  };

  log("\n=== Lists (read from the provider) ===");
  log(`exams (${catalog.exams.count}): ${catalog.exams.values.join(", ") || "-"}`);
  if (catalog.exams.error) warn(`  exams call: ${catalog.exams.error}`);
  for (const entry of catalog.byExam) {
    log(`  ${entry.exam}: ${entry.years.count} years, ~${entry.averageSubjects} subjects/year`);
    if (!entry.years.values.length && entry.years.error) {
      warn(`    years call: ${entry.years.error}`);
    }
    for (const sample of entry.sampledYears) {
      const subjects = sample.values.slice(0, 12).join(", ");
      log(
        `    ${sample.year}: ${sample.count} subjects${sample.count > 12 ? " (first 12)" : ""}` +
          `${subjects ? ` -> ${subjects}` : ""}${sample.error ? ` [${sample.error}]` : ""}`
      );
    }
  }

  log("\n=== Pagination probe ===");
  log(
    `request: ${pagination.request.exam} / ${pagination.request.year} / ${pagination.request.subject}`
  );
  if (pagination.paginationShape) {
    log(`pagination: ${JSON.stringify(pagination.paginationShape)}`);
  }
  for (const page of pagination.pages ?? []) {
    log(
      `  page ${page.page}: HTTP ${page.status} ${page.ms}ms, ${page.count} questions, ` +
        `fingerprint ${page.fingerprint}` +
        `${page.overlapWithPage1 != null ? `, overlap ${page.overlapWithPage1}` : ""}` +
        `${page.reportedCurrentPage != null ? `, current_page ${page.reportedCurrentPage}` : ""}` +
        `${page.error ? ` [${page.error}]` : ""}`
    );
  }
  for (const note of pagination.notes ?? []) warn(`  note: ${note}`);

  if (report.burst) {
    log("\n=== Rate limit ===");
    log(
      `requests: ${report.burst.requests}, 429s: ${report.burst.rateLimited}` +
        `${report.burst.firstLimitedAtIndex ? `, first at #${report.burst.firstLimitedAtIndex}` : ""}` +
        `${report.burst.retryAfter.length ? `, Retry-After: ${report.burst.retryAfter.join(", ")}` : ""}` +
        `${report.burst.averageMs ? `, avg ${report.burst.averageMs}ms` : ""}`
    );
  }

  const estimates = report.estimates;
  log("\n=== Verdict ===");
  log(`PAGINATION:     ${pagination.verdict}`);
  log(`  ${pagination.reason}`);
  log(`PER_PAGE:       ${pagination.perPage ?? "unknown"}`);
  if (estimates) {
    if (estimates.perExam.length) {
      for (const entry of estimates.perExam) {
        log(`  ${entry.exam}: ${entry.years} years x ~${entry.averageSubjects} subjects = ${entry.combos} sets`);
      }
    }
    log(`COMBOS:         ${estimates.combos} (${estimates.scope})`);
    log(
      `EST_REQUESTS:   ${estimates.estRequests} = ${estimates.combos} sets x ${estimates.assumedPagesPerSet} page(s)` +
        ` [pages from: ${estimates.pagesAssumption}]`
    );
  }
  log(
    `RATE_LIMIT:     ${
      report.burst && report.burst.rateLimited > 0
        ? `429 after ${report.burst.firstLimitedAtIndex} request(s)`
        : report.burst
          ? "none in the burst"
          : "not tested (pass --burst <n>)"
    }`
  );
  log(`REQUESTS_USED:  ${report.requests?.calls ?? 0} (${report.requests?.failed ?? 0} failed)`);

  if (pagination.verdict === "ignored") {
    log("\nA full mirror is NOT possible through this endpoint: every page returns page 1.");
    log("Either page the API differently (see the provider docs) or keep the subscription.");
  } else if (pagination.verdict === "real") {
    log("\nA full mirror is possible. Next: warm the cache key by key (lib/questions.js),");
    log("or write a question-level bank if you want per-question dedupe.");
  } else if (pagination.verdict === "capped") {
    log(`\nPartial mirror only: pages 1..${pagination.cappedAtPage} are reachable, deeper pages are refused.`);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  // --help is handled here, not at module top level, so the process is never
  // exited early: process.exit() can drop buffered stdout when it is a pipe
  // (`... --json > report.json`).
  if (wantsHelp) {
    console.log(HELP);
    return;
  }

  if (!API_KEY) {
    console.error(
      "MYQUEST_API_KEY is not set.\n" +
        "Run it with the local env file instead:\n" +
        "  node --env-file=.env.local scripts/probe-myquest.mjs"
    );
    process.exitCode = 1;
    return;
  }

  // The provider's keys are 64 characters. Anything shorter is almost always a
  // shell-level MYQUEST_API_KEY shadowing the one in .env.local: `--env-file`
  // fills in missing variables but never overrides exported ones, so the stale
  // value wins and every request 401s — an error that reads like a bad key
  // rather than a bad environment.
  if (API_KEY.length !== 64) {
    warn(
      `! MYQUEST_API_KEY is ${API_KEY.length} characters, expected 64. ` +
        "A shell variable may be shadowing .env.local " +
        "(`--env-file` does not override an exported variable). " +
        "Pass --key=<key>, or unset it and re-run."
    );
  }

  log("MyQuest probe — read-only, nothing is written");
  log(`Endpoint: ${BASE}`);
  log(`Scope: ${options.exam ?? "every exam the provider lists"}`);
  log(`Sampling ${options.sampleYears} year(s) per exam, testing ${options.pages} page(s) beyond page 1`);

  const report = {
    generatedAt: new Date().toISOString(),
    endpoint: BASE,
    options,
    catalog: null,
    pagination: null,
    burst: null,
    estimates: null,
    requests: null,
    rateLimitHeaders: null,
  };

  report.catalog = await walkCatalog();

  if (!report.catalog.exams.ok || report.catalog.exams.count === 0) {
    report.requests = { ...stats };
    report.rateLimitHeaders = stats.rateLimitHeaders;
    emit(report);
    console.error(
      `\nCould not read the exam list (HTTP ${report.catalog.exams.status}). ` +
        "Check MYQUEST_API_KEY and outbound network access."
    );
    process.exitCode = 2;
    return;
  }

  if (!report.catalog.target) {
    report.estimates = buildEstimates(report.catalog, null);
    report.requests = { ...stats };
    report.rateLimitHeaders = stats.rateLimitHeaders;
    emit(report);
    console.error(
      "\nNo exam/year/subject combination was found to probe. " +
        "Re-run with --exam/--year/--subject using the names printed above."
    );
    process.exitCode = 2;
    return;
  }

  const target = report.catalog.target;
  log(`\nProbing pagination on ${target.exam} / ${target.year} / ${target.subject}...`);
  report.pagination = await probePagination(target);

  if (options.burst > 0) {
    log(`Firing ${options.burst} identical request(s) to look for a rate limit...`);
    report.burst = await probeBurst(target);
  }

  report.estimates = buildEstimates(report.catalog, report.pagination);
  report.requests = { ...stats };
  report.rateLimitHeaders = stats.rateLimitHeaders;

  emit(report);

  if (report.pagination.verdict === "unreachable") process.exitCode = 2;
}

main().catch((error) => {
  console.error("Probe failed:", error);
  process.exitCode = 2;
});

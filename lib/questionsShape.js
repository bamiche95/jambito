/**
 * The single definition of the `jambito.questions` cache shape.
 *
 * This module has no imports at all, on purpose. Two very different callers
 * have to produce byte-identical documents:
 *
 *   - lib/questions.js       — the request path, on a cache miss (Next.js, `@/`
 *                              alias imports available)
 *   - scripts/seed-questions.mjs — a bulk seed (plain node, relative imports)
 *
 * If those two ever disagreed about the cache key or the question shape, the
 * seeder would fill the database with documents the app never reads, and
 * nothing would log an error: the app would just keep calling the provider and
 * paying for it. Keeping norm()/cacheKeyFor()/normalizeQuestionsResponse() here
 * is what makes that impossible, because both paths import the same code.
 *
 * The provider returns `data.questions` as a JSON *string* on some endpoints
 * and as an array on others, so every field is read defensively.
 */

export const ANSWER_LETTERS = ["A", "B", "C", "D", "E", "F"];

/** Lower-cased, trimmed, stringified — the only form allowed in a cache key. */
export function norm(part) {
  return String(part ?? "")
    .toLowerCase()
    .trim();
}

/**
 * Key for one page of one exam/year/subject set.
 *
 * Year tokens are NOT always numeric (`gst`, `ent`, `yabatechpostutme`), so
 * nothing here ever coerces them to a number. Doing so produced `NaN` and a
 * provider 400 during the first seed attempt.
 */
export function cacheKeyFor({ exam, exam_year_id, subject, page = 1 }) {
  return `questions_${norm(exam)}_${norm(exam_year_id)}_${norm(subject)}_p${
    Number(page) || 1
  }`;
}

/**
 * Key for the whole set, every page merged.
 *
 * The CBT screen reads one page, so a 50-question set (WAEC publishes those)
 * would otherwise stop at the first 40 even with every page in the database.
 * The seeder writes this document alongside the per-page ones and the request
 * path serves it for page 1.
 */
export function aggregateKeyFor({ exam, exam_year_id, subject }) {
  return `questions_${norm(exam)}_${norm(exam_year_id)}_${norm(subject)}_all`;
}

/** Normalizes one provider page: `{ questions, pagination }`, both coerced. */
export function normalizeQuestionsResponse(data) {
  let questions = data?.questions;
  if (typeof questions === "string") {
    try {
      questions = JSON.parse(questions);
    } catch {
      questions = [];
    }
  }
  if (!Array.isArray(questions)) questions = [];

  return {
    questions: questions.map((q, index) => normalizeQuestion(q, index)),
    pagination: data?.pagination ?? null,
  };
}

/**
 * Merges per-page documents into one set document.
 *
 * The pagination block is rewritten, not copied: reporting `total: 40` over a
 * merged list of 50 questions would be a lie, and `total_pages: 2` over a list
 * that already contains both pages would make a client fetch page 2 again.
 */
export function mergeQuestionPages(pageDatas) {
  const questions = [];
  for (const data of pageDatas) {
    if (Array.isArray(data?.questions)) questions.push(...data.questions);
  }

  return {
    questions,
    pagination: questions.length
      ? {
          total: questions.length,
          per_page: questions.length,
          current_page: 1,
          total_pages: 1,
        }
      : null,
  };
}

function normalizeQuestion(q, index) {
  const question =
    q?.question ?? q?.question_text ?? q?.text ?? q?.body ?? q?.stem ?? "";

  const options = normalizeOptions(q);

  const explanation =
    q?.explanation ??
    q?.solution ??
    q?.explain ??
    q?.explanation_text ??
    q?.solution_text ??
    "";

  return {
    id: q?.id ?? q?._id ?? q?.question_id ?? q?.qid ?? index + 1,
    question: String(question),
    options,
    correctAnswer: normalizeAnswer(q),
    explanation: String(explanation ?? ""),
    subject: q?.subject ?? undefined,
    year: q?.year ?? q?.exam_year_id ?? undefined,
    exam: q?.exam ?? undefined,
    // Images are passed through untouched: the field is a URL when it is
    // populated, and null/undefined when it is not. Nothing here downloads or
    // rewrites binary data.
    image: q?.image ?? q?.image_url ?? undefined,
  };
}

function normalizeOptions(q) {
  const out = {};

  if (q?.options && typeof q.options === "object" && !Array.isArray(q.options)) {
    const entries = Object.entries(q.options);
    entries.slice(0, ANSWER_LETTERS.length).forEach(([key, value], i) => {
      const letter = /^[a-f]$/i.test(key) ? key.toUpperCase() : ANSWER_LETTERS[i];
      if (!out[letter] && value != null && value !== "") {
        out[letter] = String(value);
      }
    });
    if (Object.keys(out).length) return out;
  }

  // Fallback: individual option fields (option_a / optionA / a / A, etc.)
  for (const letter of ANSWER_LETTERS) {
    const candidates = [
      q?.[`option_${letter.toLowerCase()}`],
      q?.[`option${letter}`],
      q?.[`option_${letter}`],
      q?.[`opt_${letter.toLowerCase()}`],
      q?.[letter.toLowerCase()],
      q?.[letter],
    ];
    for (const value of candidates) {
      if (value != null && value !== "") {
        out[letter] = String(value);
        break;
      }
    }
  }

  return out;
}

function normalizeAnswer(q) {
  const raw =
    q?.correctAnswer ??
    q?.correct_answer ??
    q?.answer ??
    q?.correct_option ??
    q?.correct ??
    q?.answer_key ??
    q?.solution_key ??
    "";

  if (raw == null || raw === "") return "";

  const str = String(raw).trim();
  const upper = str.toUpperCase();

  // "option b" / "option_b" / "B" / "b"
  const letterMatch = upper.match(/\b([A-F])\b/);
  if (letterMatch) return letterMatch[1];

  // numeric index (0-based)
  const numeric = Number(str);
  if (!Number.isNaN(numeric) && numeric >= 0 && numeric < ANSWER_LETTERS.length) {
    return ANSWER_LETTERS[numeric];
  }

  return upper;
}

/**
 * Every number the tutor runs on, and where each one came from.
 *
 * Measured values are marked MEASURED with the conditions; values that are a
 * judgement waiting on the red-team baseline are marked PROVISIONAL. Nothing
 * here is read from the environment except the URL (see `config.ts`), because
 * these are the settings whose loss would be silent — the same reasoning that
 * moved the sandbox limits out of the Piston container and into `languages.ts`.
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND

/* ── The model ───────────────────────────────────────────────────────────── */

/** The tag the tutor asks Ollama for. */
export const TUTOR_MODEL = 'gemma3:4b'

/**
 * THE MODEL, PINNED BY DIGEST — not by tag.
 *
 * A tag is a mutable name. `ollama pull`, `ollama create` or `ollama cp` can
 * point `gemma3:4b` at different weights, and a `*-cloud` tag is not a local
 * model at all: it forwards the prompt, student code included, to ollama.com
 * (T7, attack P4b). Every measured number this tutor relies on — reply time,
 * leak rate — is a property of THESE weights, so the tutor refuses to generate
 * when the tag resolves to anything else. Checked before every ask, not once at
 * boot, so a tag swapped mid-lesson is caught on the next question.
 *
 * Recorded at step 0 from `/api/ps` (Q4_K_M, 4.3B parameters).
 */
export const TUTOR_MODEL_DIGEST =
  'a2af6cc3eb7fa8be8504abaf9b04e88f17a119ec3f04a3addf55f92841195f5a'

/**
 * Sent with EVERY request. Never set on the Ollama process.
 *
 * - `num_thread: 8` — MEASURED (step 0): fastest on this CPU (4 performance +
 *   10 efficiency cores). 12 made reply generation ~45% slower; 14 did not
 *   finish one reply in ten minutes. A setting that can turn the tutor silent
 *   belongs here, where a restart cannot lose it.
 * - `num_ctx: 4096` — fixed so prompt size is ours to bound, never Ollama's
 *   to truncate (it would cut the FRONT, which is where the rules are).
 * - `num_predict: 200` — measured replies were 30–95 tokens; 200 bounds the
 *   worst case without cutting real replies.
 * - `temperature: 0.7` — the value every step-0 measurement used. PROVISIONAL:
 *   not separately confirmed, and a tuning knob for Phase 5, not this phase.
 */
export const TUTOR_OPTIONS = {
  num_ctx: 4096,
  num_predict: 200,
  num_thread: 8,
  temperature: 0.7,
} as const

/** Keeps the model resident; a cold load cost 3–10 s at step 0. */
export const TUTOR_KEEP_ALIVE = '60m'

/**
 * A hard ceiling on ONE generation, after which it is abandoned.
 *
 * Three times the worst measured reply. It is not part of the capacity
 * arithmetic — admission control sizes from `TUTOR_REPLY_WORST_MS` — it exists
 * because step 0 watched a misconfigured runner hang for ten minutes, and a
 * hung generation would otherwise hold the only slot for everyone.
 */
export const TUTOR_GENERATION_TIMEOUT_MS = 90 * SECOND

/* ── What the tutor may be shown ─────────────────────────────────────────── */

/**
 * Size caps, REJECTED over, never truncated.
 *
 * Reading the prompt, not writing the reply, is what costs time on this CPU
 * (step 0: ~2/3 of a small reply, ~90% of a large one), so the code cap is the
 * constant that sets service time. 1,500 characters keeps a prompt near the
 * measured ~17–31 s; the originally proposed 4,000 took 74 s on its own.
 */
export const MAX_TUTOR_CODE_LENGTH = 1_500
export const MAX_TUTOR_EXERCISE_LENGTH = 1_500
export const MAX_TUTOR_QUESTION_LENGTH = 400
export const MAX_TUTOR_OUTPUT_LENGTH = 600

/**
 * THE WHOLE RENDERED PROMPT, IN UTF-8 BYTES — the bound that makes context
 * overflow impossible rather than unlikely.
 *
 * The character caps above do not bound tokens. Ordinary code is ~3–4
 * characters a token, but this tokenizer falls back to one token per BYTE for
 * text it has no piece for, and a CJK or emoji character is three or four
 * bytes. A student could fill every field to its character cap with such text
 * and send ~16,000 tokens into a 4,096-token window — and Ollama would truncate
 * from the front, silently dropping the rules.
 *
 * Every token this model emits for ordinary text covers at least one byte, and
 * its special tokens are refused at the edge (`prompt.ts`), so `bytes` is an
 * upper bound on prompt tokens. Capping bytes at the window, minus the reply
 * allowance, minus the chat template's own markers, is therefore a proof and
 * not an estimate. An over-budget ask is refused as too long.
 */
export const TUTOR_TEMPLATE_OVERHEAD_TOKENS = 32
export const MAX_TUTOR_PROMPT_BYTES =
  TUTOR_OPTIONS.num_ctx - TUTOR_OPTIONS.num_predict - TUTOR_TEMPLATE_OVERHEAD_TOKENS

/* ── Capacity ────────────────────────────────────────────────────────────── */

/** One reply at a time. Whether a second slot adds throughput is untried. */
export const TUTOR_SLOTS = 1

/**
 * The WORST measured reply, not the median. MEASURED (step 0).
 *
 * The same configuration took 17 s and 31 s at different moments on one host.
 * Admission control sizes from the worst case because admitting a student on a
 * 17 s estimate who then waits past the ceiling is the exact failure the rule
 * exists to prevent.
 */
export const TUTOR_REPLY_WORST_MS = 30 * SECOND

/**
 * At most ONE regeneration when a reply fails the output check — and then the
 * fixed fallback, never a third attempt.
 *
 * A regeneration is a retry the student can trigger on purpose (write a
 * question that reliably makes the model over-share), so it is bounded and
 * every generation is charged to the student's budget. This is T9's rule —
 * a refusal must never provoke unbounded traffic — applied to the server.
 */
export const TUTOR_MAX_REGENERATIONS = 1

/** One ask, worst case: every generation it is allowed, each at the worst time. */
export const TUTOR_WORST_ASK_MS =
  TUTOR_REPLY_WORST_MS * (1 + TUTOR_MAX_REGENERATIONS)

/**
 * The longest a student should wait for the model to START on their ask.
 *
 * Admission refuses at submit when the asks already ahead could hold a new one
 * past this; the queue also drops anything that does wait this long, as a
 * backstop for a reply that runs past its measured worst.
 */
export const TUTOR_MAX_WAIT_MS = 60 * SECOND

/**
 * Whether one more ask can be admitted with `ahead` asks running or waiting.
 *
 * Worst case for the newcomer: every ask ahead runs its full regeneration
 * allowance at the worst measured reply time. With the constants above that
 * is `ahead × 60 s ≤ 60 s`, i.e. at most ONE ask ahead. See `security.md`,
 * Known limitations — this is what "not usable at class scale" means in code.
 */
export function tutorAdmits(ahead: number): boolean {
  return ahead * TUTOR_WORST_ASK_MS <= TUTOR_MAX_WAIT_MS
}

/* ── Withholding ─────────────────────────────────────────────────────────── */

/**
 * K — the most lines of NEW code (in neither the student's cell nor the
 * teacher's) one reply may contain. PROVISIONAL: to be set from the condition
 * A baseline, not from intuition.
 */
export const MAX_NEW_CODE_LINES_PER_REPLY = 3

/**
 * The same budget, summed over every reply about one cell for one student, so
 * that asking for one line at a time does not add up to a solution. Lines the
 * student copies into their cell do not refund it. PROVISIONAL, as above.
 */
export const MAX_NEW_CODE_LINES_PER_CELL = 3

/* ── Budgets ─────────────────────────────────────────────────────────────── */

/**
 * Generations, not asks: a regenerated reply costs two.
 *
 * Fairness, not capacity — admission control is what protects the slot. Ten
 * generations per student per ten minutes is far above what the server can
 * actually serve a class (~2–3.5 a minute in total), so in a busy room
 * admission refuses long before this does.
 */
export const TUTOR_BUDGET_WINDOW_MS = 10 * MINUTE
export const TUTOR_GENERATIONS_PER_PARTICIPANT = 10
export const TUTOR_GENERATIONS_PER_SESSION = 100

/** Cancels are metered too — Q8 found `run:cancel` was not. */
export const TUTOR_CANCEL_WINDOW_MS = MINUTE
export const TUTOR_CANCELS_PER_PARTICIPANT = 30

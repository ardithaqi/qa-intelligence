import type { AiProvider } from "../ai/types";
import { stripAnsi } from "../lib/failureSignals";
import type { Failure } from "../lib/types";
import { IGNORED_CHANGE, TEST_FILE } from "./attribution";
import type { AiCause, ChangedFile, FailureGroup, ReleaseReport } from "./types";

/**
 * PR-level AI root cause: one call that sees the failing tests *and* the PR
 * diff, and says which change broke what. The rules still decide; this only
 * supplies attribution (capped) and a plain-English explanation.
 */

const ACTIONABLE = new Set(["regression", "unknown", "test_issue"]);
export const MAX_AI_GROUPS = 10;
export const MAX_AI_FILES = 12;
/** AI-sourced attribution never claims more than this. */
export const AI_ATTRIBUTION_CAP = 85;
/** Below this the AI's file pick is ignored (its explanation is still shown). */
export const AI_MIN_CONFIDENCE = 50;

/** Stable id for a failure across re-analysis (group ids are positional). */
export function failureRef(f: Failure): string {
    return `${f.file}:${f.line}:${f.failure_type}`;
}

/** Groups worth explaining: product/test failures introduced by this PR. */
export function groupsForAi(report: ReleaseReport): FailureGroup[] {
    return report.groups.filter((g) => ACTIONABLE.has(g.category)).slice(0, MAX_AI_GROUPS);
}

/** Changed files worth showing the AI: attributed ones first, then source, then the failing tests. */
export function filesForAi(report: ReleaseReport, changes: ChangedFile[]): string[] {
    const groups = groupsForAi(report);
    const attributed = new Set(groups.flatMap((g) => g.failures.map((f) => f.attribution?.path).filter(Boolean) as string[]));
    const failingTests = new Set(groups.flatMap((g) => g.failures.map((f) => f.failure.file)));
    const isFailingTest = (p: string) => [...failingTests].some((t) => p === t || p.endsWith(`/${t}`));

    const candidates = changes.map((c) => c.path).filter((p) => !IGNORED_CHANGE.test(p));
    const rank = (p: string) => (attributed.has(p) ? 0 : !TEST_FILE.test(p) ? 1 : isFailingTest(p) ? 2 : 3);
    return candidates
        .filter((p) => rank(p) < 3)
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, MAX_AI_FILES);
}

function errorExcerpt(f: Failure): string {
    const lines = stripAnsi(f.errorMessage ?? "").split("\n").filter((l) => l.trim());
    const callLog = lines.findIndex((l) => /^\s*Call log:/.test(l));
    return (callLog >= 0 ? lines.slice(0, callLog) : lines).slice(0, 6).join("\n");
}

const testRef = (f: Failure) => `${f.file}:${f.line}${f.title ? ` "${f.title}"` : ""}`;

/** What the AI is shown besides the errors and the diff. */
export interface AiContext {
    /** Failing specs (around the failing line) and the helpers they import, by path. */
    testSources?: Record<string, string>;
    /** Current code of functions the diff calls but doesn't define, keyed "name (path)". */
    definitions?: Record<string, string>;
}

const section = (entries: Record<string, string> | undefined) =>
    Object.entries(entries ?? {}).map(([name, body]) => `### ${name}\n${body}`).join("\n\n");

export function buildRootCausePrompt(report: ReleaseReport, patches: Record<string, string>, context: AiContext = {}): string {
    const problems = groupsForAi(report).map((g) => ({
        id: g.id,
        tests: g.failures.map((f) => testRef(f.failure)),
        error: errorExcerpt(g.failures[0].failure),
    }));
    // Already decided by the rules (flaky, infrastructure); only for the overview.
    const alsoFailed = report.groups
        .filter((g) => !ACTIONABLE.has(g.category))
        .map((g) => ({ category: g.category, tests: g.failures.map((f) => testRef(f.failure)) }));
    const diff = Object.entries(patches).map(([file, patch]) => `### ${file}\n${patch}`).join("\n\n");

    const tests = section(context.testSources);
    const definitions = section(context.definitions);

    return `You are reviewing a pull request whose end-to-end tests failed. For each problem, decide what most
likely caused it, using ONLY the errors, the test code, the diff and the definitions below. Then write a
short overview of the whole run for the developer.

Rules:
- "cause": "code" when a change in the diff breaks it, "test" when the test's own code is wrong,
  "environment" when the code shown looks right and the failure more likely comes from test data,
  accounts, secrets or the environment (for example the test signs in or searches with a value the
  diff never touches), or "unknown".
- "file" must be one of the changed files listed in the diff, exactly as written, or null.
- Use null when the diff does not explain the failure. Do not guess.
- Only describe code you were shown. Code is often moved into a helper: before you say a check or
  guard was removed, look for it in the definitions. Never name a function whose definition is not
  below; if the code you would need is missing, say so and use "unknown".
- "summary": what changed and why it makes the test fail, max 2 short sentences, concrete (name the value or line).
- "fix": one short sentence, or null.
- "confidence": 0-100, how strongly the diff supports the link. Name-only resemblance is not evidence.
- "overview": 1 to 3 short sentences a developer reads first. Say what broke and which change is most
  likely behind it; say the problems share one cause only if they do. Mention "also failed" items in at
  most a few words (they are flaky or infrastructure and do not block). Stop once that is said: no
  filler, no restating counts. Plain text, no lists, no file contents.
- No markdown, no prose outside the JSON. Do not use the em dash character.

Problems:
${JSON.stringify(problems, null, 2)}

Also failed (already classified, do not analyze):
${alsoFailed.length ? JSON.stringify(alsoFailed, null, 2) : "(none)"}

Test code (failing specs around the failing line, then the helpers they import; unchanged unless also in the diff):
${tests || "(not available)"}

Diff of changed files:
${diff || "(no diff available)"}

Definitions of functions the diff calls, as they are at the PR head:
${definitions || "(none)"}

Respond with only this JSON object:
{"overview": "...", "problems": [{"id": "G1", "cause": "code", "file": "path/or/null", "summary": "...", "fix": "...", "confidence": 0}]}`;
}

/** Parsed `{overview, problems}` object, tolerant of fences or chatter around it. */
function extractObject(text: string): { overview?: unknown; problems?: unknown } | null {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** The run overview from the AI answer, cleaned and capped; undefined when missing. */
export function parseOverview(text: string): string | undefined {
    return clean(extractObject(text)?.overview, 500);
}

/** First top-level JSON array in the text, tolerant of fences or chatter around it. */
function extractArray(text: string): unknown[] | null {
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

const CAUSE_KINDS = new Set(["code", "test", "environment", "unknown"]);

/** Identifiers that look like code (camelCase or snake_case), not prose. */
const CODE_IDENTIFIER = /\b[A-Za-z_$][\w$]{5,}\b/g;
const looksLikeCode = (id: string) => /[a-z][A-Z]|[a-z]_[a-z]/.test(id);
const esc = (id: string) => id.replace(/\$/g, "\\$");

/** True when `seen` holds a definition of `id`: function, variable, class, type or method. */
export function isDefinedIn(id: string, seen: string): boolean {
    const n = esc(id);
    return [
        new RegExp(`\\bfunction\\s*\\*?\\s*${n}\\b`),
        new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*[=:]`),
        new RegExp(`\\b(?:class|interface|type|enum)\\s+${n}\\b`),
        new RegExp(`\\b${n}\\s*:\\s*(?:async\\s*)?(?:function\\b|\\()`),
        new RegExp(`^[+\\- ]?\\s*(?:(?:public|private|protected|static|async|export|default)\\s+)*${n}\\s*\\([^)]*\\)\\s*(?::[^{;]*)?\\{`, "m"),
    ].some((re) => re.test(seen));
}

/**
 * The claim writes `id` as code: a call, in backticks, or a lowerCamel name long enough not
 * to be a product word. Keeps "TypeScript", "GitHub" or "iPhone" in prose from counting
 * as invented function names.
 */
function writtenAsCode(id: string, claim: string): boolean {
    const n = esc(id);
    return new RegExp(`\\b${n}\\s*\\(|\`${n}\\b`).test(claim) || (/^[a-z_$]/.test(id) && id.length >= 8);
}

/**
 * Functions a claim names whose definition the AI was never shown. A name counts as a
 * function when the shown code calls it as a plain function (not obj.method(), which is
 * usually a library API), or when the shown code doesn't contain it at all and the claim
 * writes it as code (an invented name). Names in the errors (Playwright's toBeHidden,
 * getByRole...) are skipped.
 */
export function ungroundedNames(claim: string, seen: string, errors: string): string[] {
    const ids = [...new Set(claim.match(CODE_IDENTIFIER) ?? [])].filter(looksLikeCode);
    return ids.filter((id) => {
        if (errors.includes(id)) return false;
        if (!seen.includes(id)) return writtenAsCode(id, claim);
        const calledPlain = new RegExp(`(^|[^.\\w$])${esc(id)}\\s*\\(`, "m").test(seen);
        return calledPlain && !isDefinedIn(id, seen);
    });
}

/** The overview admits it is guessing about code it didn't see. */
const SELF_UNVERIFIED = /\bunverified\b|not (?:in|shown in|part of) the diff|(?:was|were)n'?t shown|not shown|can(?:no|')t see|could not see/i;

const clean = (v: unknown, max: number) =>
    typeof v === "string" && v.trim() ? v.replace(/\s*\u2014\s*/g, ", ").trim().slice(0, max) : undefined;

/**
 * Validates the AI answer: unknown group ids and files that are not in the
 * diff are dropped, confidence is clamped. Returns causes keyed by failureRef.
 */
export function parseRootCauseResponse(
    text: string,
    report: ReleaseReport,
    changedPaths: string[],
    /** Everything the AI was shown (diff, test code, definitions). Omit to skip the grounding check. */
    seen?: string
): Record<string, AiCause> {
    const object = extractObject(text);
    const items = Array.isArray(object?.problems) ? object!.problems : extractArray(text) ?? [];
    const groups = new Map(groupsForAi(report).map((g) => [g.id, g]));
    const allowed = new Set(changedPaths);
    const out: Record<string, AiCause> = {};

    for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const group = typeof item.id === "string" ? groups.get(item.id) : undefined;
        const summary = clean(item.summary, 300);
        if (!group || !summary) continue;

        const kind = typeof item.cause === "string" && CAUSE_KINDS.has(item.cause) ? (item.cause as AiCause["kind"]) : undefined;
        const file = kind !== "environment" && typeof item.file === "string" && allowed.has(item.file) ? item.file : null;
        const confidence = Math.max(0, Math.min(100, Math.round(Number(item.confidence) || 0)));
        const fix = clean(item.fix, 200);

        const errors = group.failures.map((f) => stripAnsi(f.failure.errorMessage ?? "")).join("\n");
        const ungrounded = seen === undefined ? [] : ungroundedNames(`${summary} ${fix ?? ""}`, seen, errors);
        const cause: AiCause = ungrounded.length > 0
            ? {
                path: null,
                kind: "unknown",
                summary: `Claim dropped: it described ${ungrounded.join(", ")} without being shown ${ungrounded.length === 1 ? "its" : "their"} code.`,
                confidence: 0,
                ungrounded,
            }
            : { path: file, ...(kind ? { kind } : {}), summary, confidence, ...(fix ? { fix } : {}) };

        for (const f of group.failures) out[failureRef(f.failure)] = cause;
    }
    return out;
}

/** Everything the AI is shown as code, for the grounding check. */
export function seenCode(patches: Record<string, string>, context: AiContext = {}): string {
    return [...Object.values(patches), ...Object.values(context.testSources ?? {}), ...Object.values(context.definitions ?? {})].join("\n");
}

/**
 * The overview, unless it can't be trusted: a problem's claim was dropped as ungrounded
 * (the overview usually repeats it in other words), it names a function it wasn't shown,
 * or it admits it is guessing.
 */
export function groundedOverview(
    overview: string | undefined,
    causes: Record<string, AiCause>,
    seen: string,
    errors: string
): string | undefined {
    if (!overview) return undefined;
    if (Object.values(causes).some((c) => c.ungrounded)) return undefined;
    if (SELF_UNVERIFIED.test(overview)) return undefined;
    if (ungroundedNames(overview, seen, errors).length > 0) return undefined;
    return overview;
}

export async function explainRootCauses(
    report: ReleaseReport,
    changes: ChangedFile[],
    patches: Record<string, string>,
    provider: AiProvider,
    context: AiContext = {}
): Promise<{ causes: Record<string, AiCause>; overview?: string; costUsd?: number }> {
    const hasCode = Object.keys(patches).length > 0 || Object.keys(context.testSources ?? {}).length > 0;
    if (groupsForAi(report).length === 0 || !hasCode) return { causes: {} };
    const result = await provider.analyze(buildRootCausePrompt(report, patches, context));
    if (!result?.content) return { causes: {} };
    const seen = seenCode(patches, context);
    const errors = report.failures.map((f) => stripAnsi(f.failure.errorMessage ?? "")).join("\n");
    const causes = parseRootCauseResponse(result.content, report, changes.map((c) => c.path), seen);
    const overview = groundedOverview(parseOverview(result.content), causes, seen, errors);
    return {
        causes,
        ...(overview ? { overview } : {}),
        ...(result.estimatedCostUsd != null ? { costUsd: result.estimatedCostUsd } : {}),
    };
}

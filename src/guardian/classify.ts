import { INFRASTRUCTURE_PATTERN, TEST_ISSUE_PATTERN, stripAnsi } from "../lib/failureSignals";
import type { Failure, FlakyWatchlistEntry } from "../lib/types";
import { isGrounded } from "./attribution";
import type { AiCause, Attribution, Classification, FailureLifecycle, TestCode } from "./types";

export interface ClassifyInput {
    failure: Failure;
    lifecycle: FailureLifecycle;
    attribution?: Attribution;
    /** Pass/fail flip stats for this test file from the history cache, if any. */
    history?: FlakyWatchlistEntry;
    /** The failing spec and its helpers, and which of them this PR changed. Unknown when omitted. */
    testCode?: TestCode;
    /** What the AI root-cause step read the failure as (only after its grounding check). */
    aiKind?: AiCause["kind"];
}

const DETERMINISTIC_TYPES = new Set(["assertion_mismatch", "selector_not_found", "navigation_failure"]);

const clamp = (n: number) => Math.max(5, Math.min(97, Math.round(n)));

function historyReason(h: FlakyWatchlistEntry): string {
    return `Intermittent in ${h.failCount} of the last ${h.totalRuns} CI runs.`;
}

function browserSuffix(f: Failure): string {
    return f.project ? ` on ${f.project}` : "";
}

/**
 * Deterministic, rule-based classification. Rules run in priority order and
 * every result carries the evidence that produced it. AI output is used only
 * as one input (failure_type, confidence) - never as the verdict itself.
 */
export function classifyFailure(input: ClassifyInput): Classification {
    const { failure, lifecycle, attribution, history, testCode, aiKind } = input;
    const message = stripAnsi(failure.errorMessage ?? "");
    const attempts = (failure.retry ?? 0) + 1;
    // Only grounded links (path in the error, or the AI reading the diff) count as a source change.
    const sourceAttribution = isGrounded(attribution) ? attribution : undefined;
    // Hard evidence: the changed path is in the error output. An AI link alone is a reading of
    // the diff, which can be wrong with full confidence, so it never makes a failure blockable.
    const hardEvidence = attribution?.kind === "error_output" ? attribution : undefined;
    const aiOnly = attribution?.kind === "ai" ? attribution : undefined;
    const nameHint = attribution?.kind === "naming" ? attribution : undefined;
    const testFileChanged = attribution?.kind === "test_file";
    const helpersChanged = (testCode?.changed ?? []).filter((p) => p !== testCode?.files[0]);

    // 1. Passed on retry in this very run - the strongest flakiness evidence there is.
    if (failure.is_flaky_suspected) {
        const reasons = [`Failed, then passed on retry${browserSuffix(failure)}.`];
        let confidence = 88;
        if (history) {
            reasons.push(historyReason(history));
            confidence += 7;
        } else if ((failure.occurrence_count ?? 0) >= 3) {
            reasons.push(`Seen ${failure.occurrence_count} times in recent CI history.`);
            confidence += 4;
        }
        return { category: "flaky", confidence: clamp(confidence), reasons };
    }

    // 2. Environment / network / browser startup.
    if (INFRASTRUCTURE_PATTERN.test(message) || failure.failure_type === "environment_error") {
        const matched = INFRASTRUCTURE_PATTERN.test(message);
        return {
            category: "infrastructure",
            confidence: matched ? 85 : 65,
            reasons: [
                matched
                    ? `Error matches an environment/network signature${browserSuffix(failure)}: "${firstLine(message)}".`
                    : "AI analysis classified this as an environment error.",
            ],
        };
    }

    // 3. The test code itself is broken.
    if (TEST_ISSUE_PATTERN.test(message)) {
        return {
            category: "test_issue",
            confidence: 75,
            reasons: [`Error points at the test code, not the product: "${firstLine(message)}".`],
        };
    }
    if (
        lifecycle === "new" &&
        (testFileChanged || helpersChanged.length > 0) &&
        !sourceAttribution &&
        failure.failure_type === "selector_not_found"
    ) {
        return {
            category: "test_issue",
            confidence: 55,
            reasons: [
                testFileChanged
                    ? "The failing test file was edited in this PR and its locator no longer resolves."
                    : `Test helpers it imports were edited in this PR (${helpersChanged.join(", ")}) and its locator no longer resolves.`,
                "No related application change was found.",
            ],
        };
    }

    // 4. Already failing on the base branch - real or not, this PR did not introduce it.
    if (lifecycle === "existing") {
        if (history) {
            return {
                category: "flaky",
                confidence: 60,
                reasons: ["Also failing on the base branch.", historyReason(history)],
            };
        }
        return {
            category: DETERMINISTIC_TYPES.has(failure.failure_type) ? "regression" : "unknown",
            confidence: 60,
            reasons: ["Also failing on the base branch, so this PR did not introduce it."],
        };
    }

    // 5. New, deterministic failure.
    const reasons: string[] = ["New failure: not failing on the base branch."];
    if (attempts > 1) reasons.push(`Failed on all ${attempts} attempts${browserSuffix(failure)}.`);
    else reasons.push("Ran once (no retries), so flakiness can't be ruled out.");

    let confidence: number;
    // The AI read the diff and blames the failing test's own code: a broken test, not unclear.
    // Only for failures the rules can't place; capped so it never outranks hard evidence.
    const aiBlamesTest =
        attribution?.kind === "test_file" &&
        attribution.evidence.startsWith("AI read the diff") &&
        attribution.confidence >= 70 &&
        !DETERMINISTIC_TYPES.has(failure.failure_type);
    if (aiBlamesTest && !history) {
        reasons.push(`AI traced it to the test's own code in this PR: ${attribution!.evidence.replace(/^AI read the diff( and agrees)?: /, "")}`);
        return { category: "test_issue", confidence: 60, reasons };
    }

    // Nothing in the PR is grounded to it and its test code didn't change (or the AI reads it as
    // test data / environment): a secret, account or seeded record may have changed outside git.
    // Reported as unexplained, never as a regression, so it can't block on its own.
    const testCodeUnchanged = testCode !== undefined && testCode.changed.length === 0;
    const aiSaysEnvironment = aiKind === "environment" && !testFileChanged && helpersChanged.length === 0;
    if (!hardEvidence && !testFileChanged && !history && (testCodeUnchanged || aiSaysEnvironment)) {
        reasons.push(aiOnly ? "Nothing in the error output links it to changed code." : "No changed code is linked to it.");
        if (testCodeUnchanged) {
            const helpers = testCode!.files.length - 1;
            reasons.push(
                `The test${helpers > 0 ? ` and the ${helpers} helper file${helpers === 1 ? "" : "s"} it imports` : ""} did not change in this PR, ` +
                "so something outside git (test accounts, secrets, seeded data, the environment) may have changed. Check that first."
            );
        }
        if (aiSaysEnvironment) reasons.push("AI reads it as test data or environment, not a code change.");
        if (aiOnly) reasons.push(aiGuessReason(aiOnly));
        if (nameHint) reasons.push(nameHintReason(nameHint));
        return { category: "unknown", confidence: 45, reasons, possibleEnvironment: true };
    }

    if (DETERMINISTIC_TYPES.has(failure.failure_type)) {
        confidence = 65;
    } else if (failure.failure_type === "timeout") {
        if (!hardEvidence || history) {
            reasons.push("Timed out with no other evidence. Could be slowness, the environment or a regression.");
            if (history) reasons.push(historyReason(history));
            if (aiOnly) reasons.push(aiGuessReason(aiOnly));
            return { category: history ? "flaky" : "unknown", confidence: history ? 60 : 40, reasons };
        }
        confidence = 50;
    } else {
        if (!hardEvidence) {
            reasons.push("Error type could not be determined.");
            if (aiOnly) reasons.push(aiGuessReason(aiOnly));
            return { category: "unknown", confidence: 35, reasons };
        }
        confidence = 45;
    }

    if (attempts === 1) confidence -= 10;
    if (sourceAttribution) {
        reasons.push(`Likely related change: ${sourceAttribution.path} (${sourceAttribution.evidence})`);
        confidence += sourceAttribution.confidence >= 50 ? 15 : 10;
    } else if (nameHint) {
        // A shared word in two paths is where to look, not evidence: no confidence.
        reasons.push(nameHintReason(nameHint));
    }
    if (failure.source === "ai" && failure.confidence >= 80) {
        reasons.push(`AI analysis agrees (${failure.failure_type}, ${failure.confidence}% confidence).`);
        confidence += 5;
    }
    if (history) {
        reasons.push(historyReason(history));
        confidence -= 15;
    }

    // An AI-only link may point at a file, but never lifts a regression to blocking confidence.
    if (!hardEvidence && aiOnly) confidence = Math.min(confidence, AI_ONLY_REGRESSION_CAP);
    return { category: "regression", confidence: clamp(confidence), reasons };
}

/** Below decision.ts BLOCK_CONFIDENCE (70): an AI reading alone is never enough to block. */
export const AI_ONLY_REGRESSION_CAP = 65;

function aiGuessReason(ai: Attribution): string {
    return `AI guess, not evidence: ${ai.path} (${ai.evidence.replace(/^AI read the diff( and agrees)?: /, "")})`;
}

function nameHintReason(hint: Attribution): string {
    return `Possibly related by file name only, not evidence: ${hint.path}.`;
}

function firstLine(message: string): string {
    const line = message.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

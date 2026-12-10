import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Failure } from "../lib/types";
import { classifyFailure } from "./classify";
import type { Attribution } from "./types";

const base = (over: Partial<Failure> = {}): Failure => ({
    file: "tests/login.spec.ts",
    line: 10,
    failure_type: "assertion_mismatch",
    severity: "medium",
    confidence: 60,
    retry: 1,
    errorMessage: "expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500",
    source: "heuristic",
    ...over,
});

const sourceAttr: Attribution = {
    path: "src/auth/session.ts",
    kind: "error_output",
    confidence: 55,
    evidence: "The changed file path appears in the error output.",
};

describe("classifyFailure", () => {
    it("flaky when it passed on retry, stronger with history", () => {
        const plain = classifyFailure({ failure: base({ is_flaky_suspected: true }), lifecycle: "new" });
        assert.equal(plain.category, "flaky");

        const withHistory = classifyFailure({
            failure: base({ is_flaky_suspected: true, project: "webkit" }),
            lifecycle: "new",
            history: { testFile: "tests/login.spec.ts", failCount: 12, totalRuns: 20, failRate: 0.6 },
        });
        assert.equal(withHistory.category, "flaky");
        assert.ok(withHistory.confidence > plain.confidence);
        assert.ok(withHistory.reasons.some((r) => r.includes("12 of the last 20")));
        assert.ok(withHistory.reasons[0].includes("webkit"));
    });

    it("infrastructure for network / browser startup errors", () => {
        const r = classifyFailure({
            failure: base({ errorMessage: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000" }),
            lifecycle: "new",
        });
        assert.equal(r.category, "infrastructure");
        assert.ok(r.confidence >= 80);
    });

    it("test_issue for strict-mode violations and syntax errors", () => {
        for (const errorMessage of [
            "locator.click: Error: strict mode violation: getByRole('button') resolved to 2 elements",
            "SyntaxError: Unexpected token '}'",
        ]) {
            assert.equal(classifyFailure({ failure: base({ errorMessage }), lifecycle: "new" }).category, "test_issue");
        }
    });

    it("test_issue when only the test file changed and its locator broke", () => {
        const r = classifyFailure({
            failure: base({ failure_type: "selector_not_found", errorMessage: "Expected: visible\nReceived: <element(s) not found>" }),
            lifecycle: "new",
            attribution: { path: "playwright/tests/login.spec.ts", kind: "test_file", confidence: 50, evidence: "x" },
        });
        assert.equal(r.category, "test_issue");
    });

    it("regression for a new deterministic assertion failure; related change raises confidence", () => {
        const without = classifyFailure({ failure: base(), lifecycle: "new" });
        const withChange = classifyFailure({ failure: base(), lifecycle: "new", attribution: sourceAttr });
        assert.equal(without.category, "regression");
        assert.equal(withChange.category, "regression");
        assert.ok(withChange.confidence > without.confidence);
        assert.ok(withChange.confidence >= 70, "attributed, retried regression should be blocking-grade");
        assert.ok(without.confidence < 70, "unattributed regression alone should not be blocking-grade");
    });

    it("a file-name match is a hint only: no confidence, never a likely related change", () => {
        const naming: Attribution = { ...sourceAttr, kind: "naming", evidence: 'Name match only: changed file shares "session" with the failing test.' };
        const without = classifyFailure({ failure: base(), lifecycle: "new" });
        const named = classifyFailure({ failure: base(), lifecycle: "new", attribution: naming });
        assert.equal(named.confidence, without.confidence);
        assert.ok(!named.reasons.some((r) => r.startsWith("Likely related change")));
        assert.ok(named.reasons.some((r) => r.includes("file name only")));
    });

    it("lower confidence when there were no retries", () => {
        const retried = classifyFailure({ failure: base({ retry: 1 }), lifecycle: "new" });
        const once = classifyFailure({ failure: base({ retry: 0 }), lifecycle: "new" });
        assert.ok(once.confidence < retried.confidence);
        assert.ok(once.reasons.some((r) => r.includes("no retries")));
    });

    it("a timeout with no other evidence is unknown, not a regression", () => {
        const r = classifyFailure({
            failure: base({ failure_type: "timeout", errorMessage: "Test timeout of 30000ms exceeded." }),
            lifecycle: "new",
        });
        assert.equal(r.category, "unknown");
    });

    it("a timeout in a historically intermittent test is flaky", () => {
        const r = classifyFailure({
            failure: base({ failure_type: "timeout", errorMessage: "Test timeout of 30000ms exceeded." }),
            lifecycle: "new",
            history: { testFile: "tests/login.spec.ts", failCount: 4, totalRuns: 10, failRate: 0.4 },
        });
        assert.equal(r.category, "flaky");
    });

    it("pre-existing failures are labelled as such", () => {
        const r = classifyFailure({ failure: base(), lifecycle: "existing" });
        assert.equal(r.category, "regression");
        assert.ok(r.reasons[0].includes("base branch"));
    });

    it("AI agreement adds a little confidence and says so", () => {
        const heuristic = classifyFailure({ failure: base(), lifecycle: "new" });
        const ai = classifyFailure({ failure: base({ source: "ai", confidence: 92 }), lifecycle: "new" });
        assert.ok(ai.confidence > heuristic.confidence);
        assert.ok(ai.reasons.some((r) => r.startsWith("AI analysis agrees")));
    });

    it("never reports 100% confidence", () => {
        const r = classifyFailure({
            failure: base({ is_flaky_suspected: true }),
            lifecycle: "new",
            history: { testFile: "tests/login.spec.ts", failCount: 19, totalRuns: 20, failRate: 0.95 },
        });
        assert.ok(r.confidence < 100);
    });
});

describe("classifyFailure with AI root cause", () => {
    const timeout = base({ failure_type: "timeout", errorMessage: "Test timeout of 1000ms exceeded." });
    const aiOnTest: Attribution = {
        path: "playwright/tests/login.spec.ts", kind: "test_file", confidence: 80,
        evidence: "AI read the diff: the test sets setTimeout(1000) but waits 3000ms.",
    };

    it("an unclear timeout the AI traces to the test's own code is a broken test", () => {
        const r = classifyFailure({ failure: timeout, lifecycle: "new", attribution: aiOnTest });
        assert.equal(r.category, "test_issue");
        assert.equal(r.confidence, 60);
        assert.ok(r.reasons.some((x) => x.includes("setTimeout(1000)")));
    });

    it("needs the AI to be confident", () => {
        const r = classifyFailure({ failure: timeout, lifecycle: "new", attribution: { ...aiOnTest, confidence: 60 } });
        assert.equal(r.category, "unknown");
    });

    it("never overrides a clear assertion regression", () => {
        const r = classifyFailure({ failure: base(), lifecycle: "new", attribution: aiOnTest });
        assert.notEqual(r.category, "test_issue");
    });

    it("a plain naming match on the test file does not count", () => {
        const r = classifyFailure({ failure: timeout, lifecycle: "new", attribution: { ...aiOnTest, evidence: "The failing test file itself was changed in this PR." } });
        assert.equal(r.category, "unknown");
    });
});

describe("classifyFailure: test code unchanged", () => {
    const unchanged = { files: ["tests/login.spec.ts", "tests/support/auth.ts"], changed: [] };

    it("a new failure nothing grounded links to is unexplained, possibly environment, never a regression", () => {
        const r = classifyFailure({ failure: base(), lifecycle: "new", testCode: unchanged });
        assert.equal(r.category, "unknown");
        assert.equal(r.possibleEnvironment, true);
        assert.ok(r.reasons.some((x) => x.includes("the 1 helper file it imports did not change")));
    });

    it("stays a regression when a changed file is grounded to it", () => {
        const r = classifyFailure({ failure: base(), lifecycle: "new", attribution: sourceAttr, testCode: unchanged });
        assert.equal(r.category, "regression");
        assert.equal(r.possibleEnvironment, undefined);
    });

    it("a changed helper is not environment; with a dead locator it is a broken test", () => {
        const helperChanged = { ...unchanged, changed: ["tests/support/auth.ts"] };
        const assertion = classifyFailure({ failure: base(), lifecycle: "new", testCode: helperChanged });
        assert.equal(assertion.possibleEnvironment, undefined);
        const locator = classifyFailure({ failure: base({ failure_type: "selector_not_found" }), lifecycle: "new", testCode: helperChanged });
        assert.equal(locator.category, "test_issue");
        assert.match(locator.reasons[0], /tests\/support\/auth\.ts/);
    });

    it("unknown test code keeps the old rules", () => {
        assert.equal(classifyFailure({ failure: base(), lifecycle: "new" }).category, "regression");
    });

    describe("an AI-only link is a guess, never enough to block", () => {
        const aiAttr: Attribution = { path: "src/admin/Panel.tsx", kind: "ai", confidence: 75, evidence: "AI read the diff: the panel change broke it." };

        it("caps a regression below blocking confidence; error output still lifts it", () => {
            const ai = classifyFailure({ failure: base(), lifecycle: "new", attribution: aiAttr });
            assert.equal(ai.category, "regression");
            assert.equal(ai.confidence, 65);
            const hard = classifyFailure({ failure: base(), lifecycle: "new", attribution: { ...sourceAttr, confidence: 75 } });
            assert.ok(hard.confidence >= 70, `error output: ${hard.confidence}`);
        });

        it("does not turn a timeout or an unknown error into a regression", () => {
            for (const failure_type of ["timeout", "unknown"] as const) {
                const r = classifyFailure({ failure: base({ failure_type }), lifecycle: "new", attribution: aiAttr });
                assert.equal(r.category, "unknown", failure_type);
                assert.ok(r.reasons.some((x) => x.startsWith("AI guess, not evidence: src/admin/Panel.tsx")), failure_type);
            }
        });

        it("does not override unchanged test code: still possibly environment", () => {
            const r = classifyFailure({
                failure: base(),
                lifecycle: "new",
                attribution: aiAttr,
                testCode: { files: ["tests/login.spec.ts", "tests/support/users.ts"], changed: [] },
                aiKind: "code",
            });
            assert.equal(r.category, "unknown");
            assert.equal(r.possibleEnvironment, true);
            assert.ok(r.reasons.includes("Nothing in the error output links it to changed code."));
            assert.ok(r.reasons.some((x) => x.startsWith("AI guess, not evidence: src/admin/Panel.tsx (the panel change broke it.)")));
        });
    });
});

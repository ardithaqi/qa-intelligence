import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AiProvider } from "../ai/types";
import type { DiffResult } from "../lib/types";
import {
    changes,
    failingTest,
    flakyTest,
    helperSource,
    blamedTextOnlyChange,
    patches,
    recordedAiAnswer,
    recordedGptAnswer,
    testTree,
} from "../test/fixtures/pr8233";
import { explainRootCauses, failureRef } from "./aiRootCause";
import { analyzeRelease } from "./analyzeRelease";
import { formatReleaseComment } from "./format";
import { calledButUndefined, extractDefinition } from "./gitContext";
import { collectTestCode, testSourcesForAi } from "./testSources";

// lindiai-app #8233: a test-data failure the guardian blamed on CopyBlock.tsx
// (shared words "block", "setting") and on a guard the AI never saw. See the fixture.

const diff: DiffResult = { newFailures: [failingTest, flakyTest], unchangedFailures: [], fixedFailures: [] };
const read = (file: string) => testTree[file];
const testCode = collectTestCode(diff.newFailures, changes, read);
const options = { changes: { files: changes }, testCode, runSummary: { total: 133, passed: 131, failed: 1, flaky: 1, skipped: 0 }, baseBranch: "dev" };
const failing = (report: ReturnType<typeof analyzeRelease>) => report.failures.find((f) => f.failure.line === 117)!;

function provider(content: string): AiProvider & { prompts: string[] } {
    const prompts: string[] = [];
    return {
        name: "fake",
        model: "claude-haiku-5-5",
        prompts,
        analyze: async (prompt: string) => {
            prompts.push(prompt);
            return { content, estimatedCostUsd: 0.0013 };
        },
    };
}

describe("lindiai-app #8233: naming-only attribution", () => {
    it("reads the spec and its helpers, none of which the PR changed", () => {
        assert.deepEqual(testCode[failingTest.file].files, [
            "tests/shamel/regression/admin/basic-user-access.spec.ts",
            "tests/shamel/support/admin.ts",
            "tests/shamel/support/auth.ts",
            "tests/shamel/support/basic-user-fixture.ts",
        ]);
        assert.deepEqual(testCode[failingTest.file].changed, []);
    });

    it("is not BLOCK, names no likely cause, and points at test data and environment", () => {
        const report = analyzeRelease(diff, options);
        const f = failing(report);

        assert.notEqual(report.decision, "BLOCK");
        assert.equal(report.decision, "REVIEW REQUIRED");
        assert.doesNotMatch(report.decisionReason, /Likely cause/);
        assert.match(report.decisionReason, /check test data, accounts, secrets and the environment/);
        assert.notEqual(report.primaryGroup?.rootCauseKind, "changed_file");
        assert.ok(!report.groups.some((g) => g.rootCause.includes("CopyBlock")));
        assert.ok(!["HIGH", "CRITICAL"].includes(report.risk.level), report.risk.reasons.join(" "));

        // The name match is still recorded, as a weak hint.
        assert.equal(f.attribution?.kind, "naming");
        assert.equal(f.attribution?.path, "features/settings/components/integrations/CopyBlock.tsx");
        assert.ok(f.attribution!.confidence <= 45, `naming capped, got ${f.attribution!.confidence}`);
        assert.equal(f.classification.category, "unknown");
        assert.equal(f.classification.possibleEnvironment, true);
        assert.ok(f.classification.reasons.some((r) => /did not change in this PR/.test(r)));

        const md = formatReleaseComment(report, diff, { commit: "fc6218d" });
        assert.doesNotMatch(md, /likely cause/i);
        assert.doesNotMatch(md, /\*\*BLOCK\*\*/);
        assert.match(md, /Name match only, not evidence: .*CopyBlock\.tsx/);
        assert.equal((md.match(/Name match only/g) ?? []).length, 1, "no hint on the flaky group");
    });

    it("without readable test code, still never shows the name match as the likely cause", () => {
        const report = analyzeRelease(diff, { ...options, testCode: undefined });
        assert.notEqual(report.primaryGroup?.rootCauseKind, "changed_file");
        assert.doesNotMatch(report.decisionReason, /Likely cause/);
        assert.doesNotMatch(formatReleaseComment(report, diff, { commit: "fc6218d" }), /likely cause/i);
        assert.ok(!failing(report).classification.reasons.some((r) => r.startsWith("Likely related change")));
    });
});

describe("lindiai-app #8233: AI root cause grounding", () => {
    it("drops the recorded claim about a function whose code the AI never saw, and its overview", async () => {
        const before = analyzeRelease(diff, options);
        const ai = provider(recordedAiAnswer);
        const { causes, overview } = await explainRootCauses(before, changes, patches, ai);
        const cause = causes[failureRef(failingTest)];

        assert.deepEqual(cause.ungrounded, ["seatRoleChangeRefusalResponse"]);
        assert.equal(cause.path, null);
        assert.equal(cause.confidence, 0);
        assert.equal(cause.fix, undefined);
        assert.doesNotMatch(cause.summary, /roleId !== undefined/);
        assert.equal(overview, undefined, "the overview repeated the dropped claim");

        const after = analyzeRelease(diff, { ...options, aiCauses: causes, ai: { model: ai.model, provider: ai.name } });
        assert.notEqual(after.decision, "BLOCK");
        const md = formatReleaseComment(after, diff, { commit: "fc6218d" });
        assert.match(md, /\*\*AI \(dropped\):\*\* Claim dropped: it described seatRoleChangeRefusalResponse/);
        assert.doesNotMatch(md, /unconditionally/);
        assert.doesNotMatch(md, /\*\*Fix:\*\*/);
    });

    it("shows the AI the failing test, its helpers and the helper the guard moved into", async () => {
        const before = analyzeRelease(diff, options);
        const names = calledButUndefined(patches);
        assert.ok(names.includes("seatRoleChangeRefusalResponse"));
        const line = helperSource.split("\n").findIndex((l) => l.includes("function seatRoleChangeRefusalResponse")) + 1;
        const definition = extractDefinition(helperSource, line);
        assert.match(definition, /if \(roleId === undefined\) return null;/);
        assert.match(definition, /^\/\*\*/, "keeps the doc comment");
        assert.doesNotMatch(definition, /afterSeatRoleChange/, "stops at the function's closing brace");

        const context = {
            testSources: testSourcesForAi([failingTest], read),
            definitions: { "seatRoleChangeRefusalResponse (features/members/server/member-role-change.ts)": definition },
        };
        const ai = provider(JSON.stringify({ overview: "o", problems: [] }));
        await explainRootCauses(before, changes, patches, ai, context);
        const [prompt] = ai.prompts;
        assert.match(prompt, /if \(roleId === undefined\) return null;/);
        assert.match(prompt, /BASIC_USER_FULL_NAME = 'Basic fixture user \(old\)'/);
        assert.match(prompt, /SHAMEL_BASIC_EMAIL/);
        assert.match(prompt, /"environment" when the code shown looks right/);
        assert.match(prompt, /before you say a check or\s+guard was removed, look for it in the definitions/);
    });

    it("an answer of test data or environment ties no file and never blocks", async () => {
        const before = analyzeRelease(diff, options);
        const answer = JSON.stringify({
            overview: "The test edits the account named by BASIC_USER_FULL_NAME, which no longer matches the account behind SHAMEL_BASIC_EMAIL.",
            problems: [{
                id: "G1",
                cause: "environment",
                file: "app/api/members/[id]/route.ts",
                summary: "The test opens the row named by BASIC_USER_FULL_NAME but signs in with SHAMEL_BASIC_EMAIL; the two point at different accounts.",
                fix: "Point BASIC_USER_FULL_NAME at the account the secret now names.",
                confidence: 70,
            }],
        });
        const context = { testSources: testSourcesForAi([failingTest], read), definitions: {} };
        const { causes, overview } = await explainRootCauses(before, changes, patches, provider(answer), context);
        const cause = causes[failureRef(failingTest)];
        assert.equal(cause.kind, "environment");
        assert.equal(cause.path, null, "environment never blames a changed file");
        assert.equal(cause.ungrounded, undefined);
        assert.ok(overview);

        const after = analyzeRelease(diff, { ...options, testCode: undefined, aiCauses: causes });
        const f = failing(after);
        assert.equal(f.classification.possibleEnvironment, true, "the AI's reading counts even when specs can't be read");
        assert.notEqual(after.decision, "BLOCK");
        assert.match(formatReleaseComment(after, diff, { commit: "fc6218d" }), /\*\*AI \(test data or environment\):\*\*/);
    });

    it("a confident AI guess with no evidence in the error output never blocks (gpt-4o-mini, real answer)", async () => {
        const withPanel = [...changes, blamedTextOnlyChange];
        const opts = { ...options, changes: { files: withPanel } };
        const before = analyzeRelease(diff, opts);
        const context = { testSources: testSourcesForAi([failingTest], read), definitions: {} };
        const { causes, overview } = await explainRootCauses(before, withPanel, patches, provider(recordedGptAnswer), context);
        const cause = causes[failureRef(failingTest)];
        assert.equal(cause.kind, "code");
        assert.equal(cause.confidence, 85);
        assert.equal(cause.ungrounded, undefined, "names no code, so the grounding check can't catch it");

        const after = analyzeRelease(diff, { ...opts, aiCauses: causes, ...(overview ? { aiOverview: overview } : {}) });
        const f = failing(after);
        assert.equal(f.classification.category, "unknown");
        assert.equal(f.classification.possibleEnvironment, true);
        assert.ok(f.classification.reasons.some((r) => r.startsWith("AI guess, not evidence: features/early-access/client/EarlyAccessAdminPanel.tsx")));
        assert.notEqual(after.decision, "BLOCK");
        assert.notEqual(after.primaryGroup?.rootCauseKind, "changed_file", "the guess is not the group's cause");
        assert.doesNotMatch(formatReleaseComment(after, diff, { commit: "fc6218d" }), /Likely cause: features\/early-access/);
    });

    it("keeps a claim about a function once its definition was shown", async () => {
        const before = analyzeRelease(diff, options);
        const line = helperSource.split("\n").findIndex((l) => l.includes("function seatRoleChangeRefusalResponse")) + 1;
        const context = { definitions: { "seatRoleChangeRefusalResponse (features/members/server/member-role-change.ts)": extractDefinition(helperSource, line) } };
        const answer = JSON.stringify({ problems: [{ id: "G1", cause: "unknown", file: null, summary: "seatRoleChangeRefusalResponse still returns null when roleId is undefined, so the route is not it.", confidence: 20 }] });
        const { causes } = await explainRootCauses(before, changes, patches, provider(answer), context);
        assert.equal(causes[failureRef(failingTest)].ungrounded, undefined);
    });
});

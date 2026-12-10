/**
 * lindiai-app release PR #8233 (CI run 48415859340, commit fc6218d): the
 * guardian said BLOCK, named features/settings/components/integrations/CopyBlock.tsx
 * the "likely cause" at 60% because it shares "block" and "setting" with the
 * failing test, and the AI claimed the members PATCH route dropped its
 * `roleId !== undefined` guard. Both were wrong: the guard had moved into
 * seatRoleChangeRefusalResponse (a file the AI was never shown), and the real
 * cause was test data: a CI secret changed before the fixture name in the test
 * did, so the test edited a different account.
 *
 * Paths, symbols, commits, the error and the AI's answer are as recorded. The
 * code is reduced to the lines that matter (the app repo is private), and the
 * account names are placeholders.
 */
import type { ChangedFile } from "../../guardian/types";
import type { Failure } from "../../lib/types";

export const failingTest: Failure = {
    file: "tests/shamel/regression/admin/basic-user-access.spec.ts",
    line: 117,
    failure_type: "assertion_mismatch",
    severity: "medium",
    confidence: 92,
    is_flaky_suspected: false,
    title: "owner can deactivate and reactivate this user, and it actually ends their session and blocks/allows login",
    errorMessage:
        "Error: expect(locator).toBeHidden() failed\n\nLocator:  getByRole('heading', { name: /^edit user$/i })\nExpected: hidden\nReceived: visible\nTimeout:  15000ms\n\nCall log:\n  - Expect \"toBeHidden\" with timeout 15000ms\n  - waiting for getByRole('heading', { name: /^edit user$/i })\n    34 × locator resolved to <h2>Edit user</h2>\n       - unexpected value \"visible\"\n",
    project: "shamel",
    retry: 1,
    url: "https://pre-dev-shamel.lindi.design/settings/people",
    source: "ai",
    aiNote: "The heading `<h2>Edit user</h2>` remained visible and was resolved 34 times until the 15000ms timeout.",
};

export const flakyTest: Failure = {
    file: "tests/shamel/regression/admin/basic-user-access.spec.ts",
    line: 34,
    failure_type: "unknown",
    severity: "low",
    confidence: 30,
    is_flaky_suspected: true,
    title: "basic user sees only their personal settings, no Organization/Users nav",
    project: "shamel",
    retry: 1,
    url: "https://pre-dev-shamel.lindi.design/design-canvas",
    source: "ai",
};

/** A slice of the 478 files the release changed; none under playwright/. */
export const changes: ChangedFile[] = [
    {
        path: "features/settings/components/integrations/CopyBlock.tsx",
        commit: "b53789c1571d997985b1acbeeacd6b3954a990c4",
        commitSubject: "refactor(integrations): move the two copy blocks into their own files",
    },
    {
        path: "app/api/design-canvas/[id]/page-query/route.ts",
        commit: "8d68d9b78814a7fdcd6be01ce494565adddc1cb2",
        commitSubject: "feat(design-canvas): server page query, read one page at a time",
    },
    { path: "app/api/members/[id]/route.ts", commit: "1f0e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6", commitSubject: "feat(members): admins change roles" },
    { path: "features/members/server/member-role-change.ts", commit: "1f0e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6", commitSubject: "feat(members): admins change roles" },
];

/** What the AI was shown in #8233: the route's diff, without the helper the guard moved into. */
export const patches: Record<string, string> = {
    "app/api/members/[id]/route.ts": `@@ -21,7 +18,10 @@
-import { adminMayAssignSeatRole } from '@/features/members/shared/peopleAuthority';
+import {
+  afterSeatRoleChange,
+  seatRoleChangeRefusalResponse,
+} from '@/features/members/server/member-role-change';
@@ -199,23 +203,13 @@ export const PATCH = withSameOriginGuard(
-    if (roleId !== undefined) {
-      const role = await findRole(roleId);
-      if (seatRoleRefusal(role, { organizationsEnabled })) {
-        return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
-      }
-    }
+    // Refused before the write (member-role-change.ts).
+    const roleRefused = await seatRoleChangeRefusalResponse(db, roleId, {
+      authority,
+      organizationsEnabled,
+    });
+    if (roleRefused) return roleRefused;`,
    "features/settings/components/integrations/CopyBlock.tsx": `@@ -0,0 +1,8 @@
+'use client';
+
+/** A code block with its own Copy button. */
+export function CopyBlock({ text, label }: { text: string; label: string }) {
+  return <pre aria-label={label}>{text}</pre>;
+}`,
};

/** The helper at the PR head: the guard is its first line. */
export const helperSource = `import 'server-only';
import { NextResponse } from 'next/server';
import { seatRoleChangeRefusal } from '../shared/seatRoleChange';

/**
 * The answer refusing \`roleId\`, or null when it may be given.
 */
export async function seatRoleChangeRefusalResponse(
  db: Pick<PrismaClient, 'role'>,
  roleId: unknown,
  rule: { authority: PeopleAuthority; organizationsEnabled: boolean }
): Promise<NextResponse | null> {
  if (roleId === undefined) return null;
  const role = typeof roleId === 'number' ? await db.role.findUnique({ where: { id: roleId } }) : null;
  const refusal = seatRoleChangeRefusal(role, rule);
  if (refusal === 'INVALID_ROLE' || !role) {
    return NextResponse.json({ error: 'Invalid role', code: 'INVALID_ROLE' }, { status: 400 });
  }
  return null;
}

export function afterSeatRoleChange(change: { companyId: string }): void {}
`;

/** The failing spec and its helpers on disk, relative to the Playwright folder (unchanged by the PR). */
export const testTree: Record<string, string> = {
    "tests/shamel/regression/admin/basic-user-access.spec.ts": `import { expect, test } from 'qa-intelligence/playwright';
import { gotoSettings, searchUsers, submitEditUser, userRow } from '../../support/admin';
import { loginAsBasicUser, loginAsOwner, requireBasicUserCreds } from '../../support/auth';
import { BASIC_USER_FULL_NAME, ensureBasicUserFixture, openTargetForEdit } from '../../support/basic-user-fixture';

test.describe('Shamel admin: basic user', () => {
  test.beforeAll(async ({ browser }) => {
    await ensureBasicUserFixture(browser);
  });

  test('owner can deactivate and reactivate this user, and it actually ends their session and blocks/allows login', async ({ page }) => {
    const { email } = requireBasicUserCreds();
    await loginAsOwner(page);
    await gotoSettings(page);
    await openTargetForEdit(page, BASIC_USER_FULL_NAME, email);
    await submitEditUser(page);
    await expect(page.getByRole('heading', { name: /^edit user$/i })).toBeHidden({ timeout: 15000 });
  });
});
`,
    "tests/shamel/support/admin.ts": `import { expect, type Page } from '@playwright/test';
export async function submitEditUser(page: Page) {
  await page.getByRole('button', { name: /^update$/i }).click();
}
export async function searchUsers(page: Page, q: string) {}
export async function gotoSettings(page: Page) {}
export const userRow = (page: Page, text: string) => page.getByRole('row').filter({ hasText: text });
`,
    "tests/shamel/support/auth.ts": `export function requireBasicUserCreds() {
  return { email: process.env.SHAMEL_BASIC_EMAIL!, password: process.env.SHAMEL_BASIC_PASSWORD! };
}
export async function loginAsOwner() {}
export async function loginAsBasicUser() {}
`,
    "tests/shamel/support/basic-user-fixture.ts": `import { searchUsers, submitEditUser, userRow } from './admin';
import { requireBasicUserCreds } from './auth';

/** Display name of the shared basic-user account. The CI secret moved to a new account first. */
export const BASIC_USER_FULL_NAME = 'Basic fixture user (old)';

export async function ensureBasicUserFixture() {}
export async function openTargetForEdit(page: unknown, name: string, email: string) {}
`,
};

/** The AI's answer in #8233, as recorded (confidence 35, so its file pick was already ignored). */
/** gpt-4o-mini's real answer on 2026-12-10, given the new prompt with the test code and the guard's
 * definition: it blamed a one-line help-text change in a file the test never touches. */
export const blamedTextOnlyChange: ChangedFile = {
    path: "features/early-access/client/EarlyAccessAdminPanel.tsx",
    commit: "1f445ee91f6a0b480dfe661e039529db3459e6db",
    commitSubject: "chore(auth): remove the Tester role and its access-code gate",
};
export const recordedGptAnswer = JSON.stringify({
    overview:
        "The end-to-end test failed because the expected user visibility state changed due to recent updates. The failure is likely tied to the line in EarlyAccessAdminPanel.tsx where permissions around user accounts were altered.",
    problems: [{
        id: "G1",
        cause: "code",
        file: "features/early-access/client/EarlyAccessAdminPanel.tsx",
        summary: "The change to the visibility of users in the user roles impacted the test that expected the heading for 'edit user' to be hidden.",
        fix: "Review the handling of user visibility permissions.",
        confidence: 85,
    }],
});

export const recordedAiAnswer = JSON.stringify({
    overview:
        "The deactivate/reactivate test fails because the Edit user dialog stays open after a status change. The likeliest cause is the members PATCH route, which now runs the role-refusal check even when no roleId is sent, so a status-only save may be refused. The helper's code is not in the diff, so this is unverified. The flaky basic-user-access test also failed and does not block.",
    problems: [
        {
            id: "G1",
            file: "app/api/members/[id]/route.ts",
            summary:
                "The PATCH handler now calls seatRoleChangeRefusalResponse unconditionally, dropping the old roleId !== undefined guard. A status-only request may be refused as an invalid role, so the edit dialog never closes.",
            fix: "Skip the role-change refusal check when roleId is undefined, as the previous code did.",
            confidence: 35,
        },
    ],
});

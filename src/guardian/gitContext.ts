import { execFileSync } from "child_process";
import type { ChangeContext, ChangedFile } from "./types";

function git(args: string[], cwd: string): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 20 * 1024 * 1024,
    });
}

/**
 * Files changed between `base` and `head` (merge-base diff, like a PR's
 * "Files changed" tab), each with the latest commit in range that touched it.
 * Two git calls total. Never throws: failures come back as `warning`.
 */
/**
 * Committed changes plus uncommitted work: files modified or staged since HEAD
 * and untracked files. Used for local analysis before pushing; the latter
 * carry no commit. Repo-root relative paths, like collectChanges.
 */
export function collectChangesWithWorktree(base: string | undefined, cwd = process.cwd()): ChangeContext {
    const committed = collectChanges(base, "HEAD", cwd);
    try {
        const pending = [
            ...git(["diff", "--name-only", "-z", "HEAD"], cwd).split("\0"),
            ...git(["ls-files", "--others", "--exclude-standard", "-z", "--full-name"], cwd).split("\0"),
        ].filter(Boolean);
        const known = new Set(committed.files.map((f) => f.path));
        const extra = [...new Set(pending)].filter((p) => !known.has(p)).map((path) => ({ path }));
        return { ...committed, files: [...committed.files, ...extra] };
    } catch {
        return committed;
    }
}

export function collectChanges(base: string | undefined, head = "HEAD", cwd = process.cwd()): ChangeContext {
    if (!base) {
        return { files: [], warning: "No base ref given (--base); likely-source attribution skipped." };
    }

    try {
        const paths = git(["diff", "--name-only", "-z", `${base}...${head}`], cwd)
            .split("\0")
            .filter(Boolean);

        // Newest first; first sighting of a path is its latest touching commit.
        const log = git(["log", "--no-merges", "--name-only", "--format=%x1e%H%x1f%s", `${base}..${head}`], cwd);
        const latest = new Map<string, { commit: string; subject: string }>();

        for (const record of log.split("\x1e")) {
            const [header, ...files] = record.split("\n");
            if (!header) continue;
            const [commit, subject = ""] = header.split("\x1f");
            for (const file of files.map((f) => f.trim()).filter(Boolean)) {
                if (!latest.has(file)) latest.set(file, { commit, subject });
            }
        }

        const files: ChangedFile[] = paths.map((path) => {
            const hit = latest.get(path);
            return hit ? { path, commit: hit.commit, commitSubject: hit.subject } : { path };
        });

        return { files };
    } catch (error) {
        const detail = (error as { stderr?: string }).stderr?.toString().trim().split("\n")[0];
        return {
            files: [],
            warning: `Could not read git changes for ${base}...${head}${detail ? ` (${detail})` : ""}. In CI, check out with fetch-depth: 0.`,
        };
    }
}

export const MAX_PATCH_CHARS = 3000;
export const MAX_TOTAL_PATCH_CHARS = 20000;

/**
 * Unified diff (3 lines of context) per file for `base...head`, each capped at
 * MAX_PATCH_CHARS and the whole set at MAX_TOTAL_PATCH_CHARS so an AI prompt
 * stays small. Files that fail to diff are skipped. Never throws.
 */
export function collectPatches(
    base: string | undefined,
    files: string[],
    head = "HEAD",
    cwd = process.cwd()
): Record<string, string> {
    const patches: Record<string, string> = {};
    if (!base) return patches;

    let total = 0;
    for (const file of files) {
        if (total >= MAX_TOTAL_PATCH_CHARS) break;
        try {
            // Paths from `git diff --name-only` are repo-root relative; ":(top)" keeps them so from a subfolder.
            let patch = git(["diff", "--no-color", "-U3", `${base}...${head}`, "--", `:(top)${file}`], cwd)
                .split("\n")
                .filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l))
                .join("\n")
                .trim();
            if (!patch) continue;
            const room = Math.min(MAX_PATCH_CHARS, MAX_TOTAL_PATCH_CHARS - total);
            if (patch.length > room) patch = `${patch.slice(0, room)}\n… (diff truncated)`;
            patches[file] = patch;
            total += patch.length;
        } catch { }
    }
    return patches;
}

/**
 * Branch name for the wording, from a base ref: "origin/dev" -> "dev", "pre-dev" -> "pre-dev".
 * Undefined for a commit SHA or HEAD-relative ref, which name no branch.
 */
export function branchName(ref: string | undefined): string | undefined {
    if (!ref) return undefined;
    const name = ref.replace(/^refs\/(heads|remotes)\//, "").replace(/^origin\//, "");
    if (/^[0-9a-f]{7,40}$/i.test(name) || /^HEAD([~^].*)?$/.test(name)) return undefined;
    return name;
}

export const MAX_DEFINITIONS = 10;
export const MAX_DEFINITION_CHARS = 2500;
export const MAX_TOTAL_DEFINITION_CHARS = 12000;
const MAX_DEFINITION_LINES = 80;

/** camelCase or snake_case names: project code, not `if (` or `require(`. */
const looksLikeCode = (id: string) => id.length >= 6 && /[a-z][A-Z]|[a-z]_[a-z]/.test(id);

/**
 * Functions the diff calls as plain functions (not obj.method()) but doesn't define:
 * code moved into a helper shows up in the diff only as its call. Added lines first.
 */
export function calledButUndefined(patches: Record<string, string>): string[] {
    const all = Object.values(patches).join("\n");
    const lines = all.split("\n");
    const ordered = [...lines.filter((l) => l.startsWith("+")), ...lines.filter((l) => !l.startsWith("+"))];
    const names: string[] = [];
    for (const line of ordered) {
        for (const m of line.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
            const id = m[1];
            if (!looksLikeCode(id) || names.includes(id)) continue;
            const defined = new RegExp(`\\bfunction\\s*\\*?\\s*${id.replace(/\$/g, "\\$")}\\b|\\b(?:const|let|var)\\s+${id.replace(/\$/g, "\\$")}\\s*[=:]`).test(all);
            if (!defined) names.push(id);
        }
    }
    return names.slice(0, MAX_DEFINITIONS);
}

/**
 * The definition starting at 1-based `line`: up to the line that closes its first
 * brace (or ends a one-line arrow with `;`), capped. Comment lines just above are kept.
 */
export function extractDefinition(source: string, line: number): string {
    const lines = source.split("\n");
    let start = line - 1;
    while (start > 0 && /^\s*(\*|\/\*\*|\/\/|\*\/)/.test(lines[start - 1]) && line - 1 - start < 15) start--;
    const out: string[] = [];
    // Signature first: braces inside (...) or <...> are types, not the body.
    let parens = 0;
    let angles = 0;
    let depth = 0;
    let opened = false;
    for (let i = start; i < lines.length && out.length < MAX_DEFINITION_LINES; i++) {
        const text = lines[i];
        out.push(text);
        if (i < line - 1) continue;
        for (let c = 0; c < text.length; c++) {
            const ch = text[c];
            if (opened) {
                if (ch === "{") depth++;
                else if (ch === "}") depth--;
                if (depth === 0) break;
            } else if (ch === "(") parens++;
            else if (ch === ")") parens--;
            else if (ch === "<") angles++;
            else if (ch === ">" && text[c - 1] !== "=") angles = Math.max(0, angles - 1);
            else if (ch === "{" && parens === 0 && angles === 0) { opened = true; depth = 1; }
        }
        if ((opened && depth <= 0) || (!opened && parens === 0 && /;\s*$/.test(text))) break;
    }
    const body = out.join("\n");
    return body.length > MAX_DEFINITION_CHARS ? `${body.slice(0, MAX_DEFINITION_CHARS)}\n… (truncated)` : body;
}

/**
 * Current code at `head` of each named function, keyed "name (path)". Finds the
 * definition with one `git grep` per name. Never throws; misses are left out.
 */
export function collectDefinitions(
    names: string[],
    head = "HEAD",
    cwd = process.cwd()
): Record<string, string> {
    const out: Record<string, string> = {};
    let total = 0;
    for (const name of names) {
        if (total >= MAX_TOTAL_DEFINITION_CHARS) break;
        const n = name.replace(/\$/g, "\\$");
        const pattern = `function\\*?[[:space:]]+${n}[[:space:]]*[(<]|(const|let|var)[[:space:]]+${n}[[:space:]]*[=:]`;
        try {
            const hits = git(
                ["grep", "-n", "-E", "--full-name", pattern, head, "--",
                    ":(top,glob)**/*.ts", ":(top,glob)**/*.tsx", ":(top,glob)**/*.js", ":(top,glob)**/*.mjs", ":(top,glob)**/*.cjs"],
                cwd
            )
                .split("\n")
                .filter(Boolean)
                .map((l) => l.slice(head.length + 1).match(/^(.+?):(\d+):/))
                .filter((m): m is RegExpMatchArray => m !== null)
                .filter((m) => !/(^|\/)node_modules\//.test(m[1]));
            const hit = hits.find((m) => !/\.(spec|test)\.[cm]?[jt]sx?$/.test(m[1])) ?? hits[0];
            if (!hit) continue;
            const body = extractDefinition(git(["show", `${head}:${hit[1]}`], cwd), Number(hit[2]));
            out[`${name} (${hit[1]})`] = body;
            total += body.length;
        } catch { }
    }
    return out;
}

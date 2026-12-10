import fs from "fs";
import path from "path";
import type { Failure } from "../lib/types";
import { isSameTestFile } from "./attribution";
import type { ChangedFile, TestCode } from "./types";

/**
 * The failing test's own code: its spec and the helpers it imports (relative
 * imports, followed a few levels deep). Lets the guardian tell "the test code
 * changed" from "something outside git changed" (accounts, secrets, data), and
 * lets the AI read what the test actually does.
 */

export const MAX_HELPER_DEPTH = 3;
export const MAX_TEST_FILES = 25;
const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"];
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

export type ReadFile = (file: string) => string | undefined;

export const readFromDisk = (cwd: string): ReadFile => (file) => {
    try {
        return fs.readFileSync(path.resolve(cwd, file), "utf8");
    } catch {
        return undefined;
    }
};

/** Relative import specifiers in a source file. */
export function relativeImports(source: string): string[] {
    const out: string[] = [];
    for (const m of source.matchAll(IMPORT)) out.push(m[1] ?? m[2] ?? m[3]);
    return out;
}

function resolve(fromFile: string, spec: string, read: ReadFile): { file: string; source: string } | undefined {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
    for (const ext of EXTENSIONS) {
        const source = read(target + ext);
        if (source !== undefined) return { file: target + ext, source };
    }
    return undefined;
}

/**
 * Spec plus the helpers it reaches through relative imports, breadth first.
 * Returns undefined when the spec itself can't be read (then nothing is known).
 */
export function testFiles(specFile: string, read: ReadFile): { file: string; source: string }[] | undefined {
    const spec = specFile.replace(/\\/g, "/");
    const source = read(spec);
    if (source === undefined) return undefined;

    const seen = new Map<string, string>([[spec, source]]);
    let frontier = [spec];
    for (let depth = 0; depth < MAX_HELPER_DEPTH && frontier.length > 0; depth++) {
        const next: string[] = [];
        for (const file of frontier) {
            for (const specifier of relativeImports(seen.get(file)!)) {
                if (seen.size >= MAX_TEST_FILES) break;
                const hit = resolve(file, specifier, read);
                if (!hit || seen.has(hit.file)) continue;
                seen.set(hit.file, hit.source);
                next.push(hit.file);
            }
        }
        frontier = next;
    }
    return [...seen].map(([file, src]) => ({ file, source: src }));
}

/** Test code of each failing spec, keyed by `failure.file`, with what this PR changed in it. */
export function collectTestCode(
    failures: Failure[],
    changes: ChangedFile[],
    read: ReadFile
): Record<string, TestCode> {
    const out: Record<string, TestCode> = {};
    for (const failure of failures) {
        if (out[failure.file]) continue;
        const files = testFiles(failure.file, read);
        if (!files) continue;
        const paths = files.map((f) => f.file);
        out[failure.file] = {
            files: paths,
            changed: paths.filter((p) => changes.some((c) => isSameTestFile(c.path, p))),
        };
    }
    return out;
}

export const MAX_TEST_SOURCE_CHARS = 4000;
export const MAX_TOTAL_TEST_SOURCE_CHARS = 14000;
/** Lines kept above and below the failing line of a spec. */
const SPEC_WINDOW = 70;

/**
 * Test source for the AI prompt: the spec around each failing line, then its
 * helpers, each capped and the whole set capped.
 */
export function testSourcesForAi(failures: Failure[], read: ReadFile): Record<string, string> {
    const out: Record<string, string> = {};
    let total = 0;
    const add = (file: string, text: string) => {
        if (out[file] || total >= MAX_TOTAL_TEST_SOURCE_CHARS) return;
        const room = Math.min(MAX_TEST_SOURCE_CHARS, MAX_TOTAL_TEST_SOURCE_CHARS - total);
        const clipped = text.length > room ? `${text.slice(0, room)}\n… (truncated)` : text;
        out[file] = clipped;
        total += clipped.length;
    };

    const specs = new Map<string, number[]>();
    for (const f of failures) specs.set(f.file, [...(specs.get(f.file) ?? []), f.line]);

    const helpers: { file: string; source: string }[] = [];
    for (const [spec, lines] of specs) {
        const files = testFiles(spec, read);
        if (!files) continue;
        const [specFile, ...rest] = files;
        const all = specFile.source.split("\n");
        // Imports at the top, then the failing tests' bodies.
        const keep = new Set<number>();
        for (let i = 0; i < Math.min(all.length, 40); i++) keep.add(i);
        for (const line of lines) {
            for (let i = Math.max(0, line - 1 - SPEC_WINDOW); i < Math.min(all.length, line - 1 + SPEC_WINDOW); i++) keep.add(i);
        }
        const text = [...keep].sort((a, b) => a - b)
            .map((i, n, arr) => (n > 0 && arr[n - 1] !== i - 1 ? "…\n" : "") + `${i + 1}: ${all[i]}`)
            .join("\n");
        add(specFile.file, text);
        helpers.push(...rest);
    }
    for (const h of helpers) add(h.file, h.source);
    return out;
}

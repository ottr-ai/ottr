/**
 * mock.module restore guard (OTTR-1422).
 *
 * Rule: every tracked *.test.ts file that calls bun's mock.module( must register
 * a restore: an afterAll or afterEach hook whose body re-registers the real
 * module with mock.module(. This is the fail-safe restore pattern of the
 * OTTR-1399 fix (see src/dev.test.ts and scripts/update-image.test.ts).
 *
 * Why: bun's mock.module replaces the process-wide registry entry for every file
 * that loads later in the same process, and a timed-out test never reaches its
 * own finally. One leaked registration in src/dev.test.ts replaced sweepSeen's
 * seedDemo inside the Stryker dry-run child, made the release delta gate exit 2
 * on every review, and cost a multi-hour diagnosis turn.
 *
 * Scanner contract:
 * - Scans the git-tracked *.test.ts files (git ls-files from the repo root).
 * - Comments do not count as calls. A string literal that quotes mock.module(
 *   also does not count; a real call is the only trigger.
 * - The hook body must hold a mock.module( call. A spy's mockRestore() restores
 *   the spy, not the registry, so it does not satisfy the rule.
 * - Exit 0 when clean. Exit 1 naming each violating file and line. Exit 2 when
 *   the tracked-file listing fails, so a broken scan never reads as clean.
 * - An unreadable file blocks the run (exit 1), because a file the scanner
 *   cannot read may hold the leak it exists to catch.
 *
 * The scanner is a small lexical walker, not a full parser: it skips comments
 * and string bodies, counts parens in code, and is exact for the biome-formatted
 * style this repo enforces.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The call token the guard keys on (biome call style: no space before the paren). */
const USE_TOKEN = "mock.module(";
const HOOK_NAMES: Record<string, true> = { afterAll: true, afterEach: true };
const IDENT_CHAR = /[A-Za-z0-9_$]/;

export type ScanViolation = { line: number; message: string };
type Use = { index: number; line: number };
type Span = { start: number; end: number };

/** Lexes src, records every mock.module( call and every afterAll/afterEach call span. */
function walk(src: string): { uses: Use[]; hookSpans: Span[] } {
	const uses: Use[] = [];
	const hookSpans: Span[] = [];
	const parenStack: number[] = [];
	let line = 1;

	// True when the paren at index opens a bare afterAll/afterEach call.
	const isHookParen = (openIdx: number): boolean => {
		let j = openIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		const end = j;
		while (j >= 0 && IDENT_CHAR.test(src.charAt(j))) j--;
		const word = src.slice(j + 1, end + 1);
		if (!HOOK_NAMES[word]) return false;
		const before = j >= 0 ? src.charAt(j) : "";
		return !IDENT_CHAR.test(before) && before !== ".";
	};

	// Scans code from i. When inTplExpr, a `}` at brace depth 0 ends the
	// expression and the index of that `}` is returned unconsumed.
	const scanCode = (i: number, inTplExpr: boolean): number => {
		let braceDepth = 0;
		while (i < src.length) {
			const c = src[i];
			if (c === "\n") {
				line++;
				i++;
				continue;
			}
			if (c === "/" && src[i + 1] === "/") {
				while (i < src.length && src[i] !== "\n") i++;
				continue;
			}
			if (c === "/" && src[i + 1] === "*") {
				i += 2;
				while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
					if (src[i] === "\n") line++;
					i++;
				}
				i += 2;
				continue;
			}
			if (c === "'" || c === '"') {
				i++;
				while (i < src.length && src[i] !== c) {
					if (src[i] === "\\") i++;
					if (src[i] === "\n") line++;
					i++;
				}
				i++;
				continue;
			}
			if (c === "`") {
				i = scanTemplate(i + 1);
				continue;
			}
			if (c === "{") {
				braceDepth++;
				i++;
				continue;
			}
			if (c === "}") {
				if (inTplExpr && braceDepth === 0) return i;
				braceDepth--;
				i++;
				continue;
			}
			if (c === "(") {
				parenStack.push(i);
				i++;
				continue;
			}
			if (c === ")") {
				const start = parenStack.pop();
				if (start !== undefined && isHookParen(start)) {
					hookSpans.push({ start, end: i });
				}
				i++;
				continue;
			}
			if (
				c === "m" &&
				src.startsWith(USE_TOKEN, i) &&
				(i === 0 ||
					(!IDENT_CHAR.test(src.charAt(i - 1)) && src.charAt(i - 1) !== "."))
			) {
				uses.push({ index: i, line });
				i += USE_TOKEN.length;
				continue;
			}
			i++;
		}
		return i;
	};

	// Scans template-literal text from i (past the opening backtick).
	const scanTemplate = (i: number): number => {
		while (i < src.length) {
			const c = src[i];
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "`") return i + 1;
			if (c === "$" && src[i + 1] === "{") {
				i = scanCode(i + 2, true);
				if (i < src.length && src[i] === "}") i++;
				continue;
			}
			if (c === "\n") line++;
			i++;
		}
		return i;
	};

	scanCode(0, false);
	return { uses, hookSpans };
}

/** The guard verdict for one file's text: null when the file passes the rule. */
export function scanSource(src: string): ScanViolation | null {
	const { uses, hookSpans } = walk(src);
	const first = uses[0];
	if (!first) return null;
	// The OTTR-1399 pattern keeps per-test registrations and restores every real
	// module from one file-level hook, so the hook need not contain every call —
	// it must contain the re-registration the rule demands.
	const restored = hookSpans.some((s) =>
		uses.some((u) => u.index > s.start && u.index < s.end),
	);
	if (restored) return null;
	return {
		line: first.line,
		message:
			"calls mock.module( but no afterAll/afterEach body re-registers the real module with mock.module(",
	};
}

/** The repo root git resolves from cwd; throws when cwd is not inside a work tree. */
export function repoRoot(): string {
	return execFileSync("git", ["rev-parse", "--show-toplevel"], {
		cwd: process.cwd(),
		encoding: "utf8",
	}).trim();
}

/** Tracked *.test.ts paths under root; throws when git fails, so main can exit 2. */
export function listTrackedTestFiles(root: string): string[] {
	const out = execFileSync("git", ["ls-files", "--", "*.test.ts"], {
		cwd: root,
		encoding: "utf8",
	});
	return out.split("\n").filter((l) => l.length > 0);
}

export function main(): number {
	let root: string;
	try {
		root = repoRoot();
	} catch {
		console.error(
			`mock.module restore guard: git found no repo root from ${process.cwd()}`,
		);
		return 2;
	}
	let files: string[];
	try {
		files = listTrackedTestFiles(root);
	} catch (err) {
		console.error(
			`mock.module restore guard: git ls-files failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
		return 2;
	}
	const violations: string[] = [];
	for (const rel of files) {
		let src: string;
		try {
			src = readFileSync(join(root, rel), "utf8");
		} catch (err) {
			violations.push(
				`${rel}: unreadable (${err instanceof Error ? err.message : String(err)})`,
			);
			continue;
		}
		const v = scanSource(src);
		if (v) violations.push(`${rel}:${v.line}: ${v.message}`);
	}
	if (violations.length > 0) {
		console.error(
			`mock.module restore guard: ${violations.length} violation(s)`,
		);
		for (const v of violations) console.error(`  ${v}`);
		console.error(
			"  Fix: re-register every mocked module in an afterAll/afterEach whose body calls mock.module( (see src/dev.test.ts).",
		);
		return 1;
	}
	console.log(
		`mock.module restore guard: ${files.length} test file(s) scanned, no violations`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());

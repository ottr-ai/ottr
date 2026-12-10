/**
 * mock.module restore guard (OTTR-1422).
 *
 * Rule: every tracked *.test.ts file that calls bun's mock.module( must
 * re-register the real module for the SAME specifier from an afterAll or
 * afterEach callback. The callback's factory must spread a snapshot
 * identifier declared before the file's first mock.module( call — the
 * fail-safe restore pattern of the OTTR-1399 fix (see src/dev.test.ts and
 * scripts/update-image.test.ts). Bun's mock.module replaces the process-wide
 * registry entry for every file that loads later in the same process, and a
 * timed-out test never reaches its own finally; one leaked registration
 * replaced sweepSeen's seedDemo inside the Stryker dry-run child and made the
 * release delta gate exit 2 on every review.
 *
 * Exemption: a registration that cannot be restored (importing the real
 * module has side effects, for example starting a server) carries the marker
 * `unrestorable:` in a whole-line comment directly above the call or on the
 * same line. The guard skips only marked registrations.
 *
 * Scanner contract:
 * - Scans the git-tracked *.test.ts files (git ls-files from the repo root).
 * - Comments, string bodies, template text, and regex literals never count as
 *   calls; only a real call triggers the rule.
 * - A factory that builds a fresh object literal is another stub, not a
 *   restore. A stub that spreads an earlier-declared identifier stays
 *   textually indistinguishable from a snapshot and is accepted (named
 *   limit).
 * - A mock.module( inside hook ARGUMENTS runs at registration, not teardown;
 *   only a call after the callback arrow inside the hook span counts. A hook
 *   inside describe.skip, describe.todo, xdescribe, or the test/it
 *   equivalents never runs, so it does not restore.
 * - Hook names are looked up own-property only; inherited keys such as
 *   toString never count.
 * - Exits 0 when clean, 1 naming each violating file and line, 2 when the
 *   tracked-file listing fails, so a broken scan never reads as clean. An
 *   unreadable file blocks the run (exit 1).
 * - The scanner is a small lexical walker, not a full parser; it is exact for
 *   the biome-formatted style this repo enforces.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The call token the guard keys on (biome call style: no space before the paren). */
const USE_TOKEN = "mock.module(";
const HOOK_NAMES: Record<string, true> = { afterAll: true, afterEach: true };
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const EXEMPT_MARKER = "unrestorable:";
/** Keywords after which a `/` starts a regex literal instead of division. */
const REGEX_KEYWORDS: Record<string, true> = {
	return: true,
	typeof: true,
	instanceof: true,
	new: true,
	delete: true,
	void: true,
	in: true,
	of: true,
	case: true,
	do: true,
	else: true,
	yield: true,
	await: true,
	throw: true,
};

export type ScanViolation = { line: number; message: string };
type Use = {
	index: number;
	line: number;
	spec: string;
	literal: boolean;
	open: number;
};
type Span = { start: number; end: number };
type Ident = { word: string; index: number };
type Walk = {
	uses: Use[];
	hookSpans: Span[];
	skipSpans: Span[];
	arrows: number[];
	useSpans: Map<number, Span>;
	idents: Ident[];
};

function walk(src: string): Walk {
	const uses: Use[] = [];
	const hookSpans: Span[] = [];
	const skipSpans: Span[] = [];
	const arrows: number[] = [];
	const useSpans = new Map<number, Span>();
	const idents: Ident[] = [];
	const openUses = new Map<number, Use>();
	const parenStack: number[] = [];
	let line = 1;
	let lastWord = "";

	// A `/` after an operator, an opening bracket, or a regex keyword starts a
	// regex literal; after an identifier, a number, or a closing bracket it is
	// division. The standard heuristic, exact for this repo's formatted style.
	const regexStarts = (slashIdx: number): boolean => {
		let j = slashIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		if (j < 0) return true;
		const prev = src.charAt(j);
		if (prev === ")" || prev === "]") return false;
		if (IDENT_CHAR.test(prev)) return Object.hasOwn(REGEX_KEYWORDS, lastWord);
		return true;
	};

	// Consumes a regex literal from the opening slash, char classes included.
	// Returns the index past the closing slash and flags; when the input makes
	// the literal impossible (raw newline), consumes only the slash, so the
	// rest scans as code and no position repeats.
	const scanRegex = (slashIdx: number): number => {
		let j = slashIdx + 1;
		let inClass = false;
		while (j < src.length) {
			const ch = src.charAt(j);
			if (ch === "\\") {
				j += 2;
				continue;
			}
			if (ch === "[") {
				inClass = true;
				j++;
				continue;
			}
			if (ch === "]") {
				inClass = false;
				j++;
				continue;
			}
			if (ch === "/") {
				if (inClass) {
					j++;
					continue;
				}
				j++;
				while (j < src.length && IDENT_CHAR.test(src.charAt(j))) j++;
				return j;
			}
			if (ch === "\n") return slashIdx + 1;
			j++;
		}
		return slashIdx + 1;
	};

	// Consumes a double- or single-quoted string from its opening quote.
	const scanString = (quoteIdx: number): number => {
		const q = src.charAt(quoteIdx);
		let j = quoteIdx + 1;
		while (j < src.length && src.charAt(j) !== q) {
			if (src.charAt(j) === "\\") j++;
			if (src.charAt(j) === "\n") line++;
			j++;
		}
		return j + 1;
	};

	// Consumes template-literal text from after the backtick; ${ } bodies go
	// back through scanCode, so nested templates and expressions stay balanced.
	const scanTemplate = (startIdx: number): number => {
		let j = startIdx;
		while (j < src.length) {
			const ch = src.charAt(j);
			if (ch === "\\") {
				j += 2;
				continue;
			}
			if (ch === "`") return j + 1;
			if (ch === "$" && src.charAt(j + 1) === "{") {
				j = scanCode(j + 2, true);
				if (src.charAt(j) === "}") j++;
				continue;
			}
			if (ch === "\n") line++;
			j++;
		}
		return j;
	};

	// The dotted callee name in front of an open paren.
	const calleeName = (openIdx: number): string => {
		let j = openIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		const end = j;
		while (j >= 0 && /[A-Za-z0-9_$.]/.test(src.charAt(j))) j--;
		return src.slice(j + 1, end + 1);
	};

	// Bare-word callee check with own-property lookup only, so an inherited
	// key such as toString never matches (OTTR-1422 send-back 1).
	const bareCalleeMatches = (
		openIdx: number,
		names: Record<string, true>,
	): boolean => {
		let j = openIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		const end = j;
		while (j >= 0 && IDENT_CHAR.test(src.charAt(j))) j--;
		const word = src.slice(j + 1, end + 1);
		if (!Object.hasOwn(names, word)) return false;
		const before = j >= 0 ? src.charAt(j) : "";
		return before !== "." && !IDENT_CHAR.test(before);
	};

	const isSkipCallee = (openIdx: number): boolean => {
		const name = calleeName(openIdx);
		if (/^x(describe|test|it)$/.test(name)) return true;
		return /^(describe|test|it|bench)\.(skip|todo)$/.test(name);
	};

	// Parses the first argument of a mock.module( call whose paren sits at
	// `open`: the quoted specifier, or the raw source slice for a dynamic one.
	const parseSpec = (open: number): { spec: string; literal: boolean } => {
		let j = open + 1;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		const q = src.charAt(j);
		if (q === "'" || q === '"') {
			let k = j + 1;
			while (k < src.length && src.charAt(k) !== q) {
				if (src.charAt(k) === "\\") k++;
				k++;
			}
			return { spec: src.slice(j + 1, k), literal: true };
		}
		const specStart = j;
		let depth = 0;
		while (j < src.length) {
			const ch = src.charAt(j);
			if (ch === "(" || ch === "{" || ch === "[") depth++;
			else if (ch === ")" || ch === "}" || ch === "]") {
				if (depth === 0) break;
				depth--;
			} else if (ch === "," && depth === 0) break;
			j++;
		}
		return { spec: src.slice(specStart, j).trim(), literal: false };
	};

	const scanCode = (i: number, inTplExpr: boolean): number => {
		let braceDepth = 0;
		while (i < src.length) {
			const c = src.charAt(i);
			if (c === "\n") {
				line++;
				i++;
				continue;
			}
			if (c === "/" && src.charAt(i + 1) === "/") {
				while (i < src.length && src.charAt(i) !== "\n") i++;
				continue;
			}
			if (c === "/" && src.charAt(i + 1) === "*") {
				i += 2;
				while (
					i < src.length &&
					!(src.charAt(i) === "*" && src.charAt(i + 1) === "/")
				) {
					if (src.charAt(i) === "\n") line++;
					i++;
				}
				i += 2;
				continue;
			}
			if (c === "'" || c === '"') {
				i = scanString(i);
				continue;
			}
			if (c === "`") {
				i = scanTemplate(i + 1);
				continue;
			}
			if (c === "=" && src.charAt(i + 1) === ">") {
				arrows.push(i);
				i += 2;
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
				if (start !== undefined) {
					const u = openUses.get(start);
					if (u) useSpans.set(u.index, { start, end: i });
					else if (bareCalleeMatches(start, HOOK_NAMES)) {
						hookSpans.push({ start, end: i });
					} else if (isSkipCallee(start)) {
						skipSpans.push({ start, end: i });
					}
				}
				i++;
				continue;
			}
			if (c === "/") {
				if (regexStarts(i)) i = scanRegex(i);
				else {
					i++;
				}
				continue;
			}
			if (
				c === "m" &&
				src.startsWith(USE_TOKEN, i) &&
				(i === 0 ||
					(!IDENT_CHAR.test(src.charAt(i - 1)) && src.charAt(i - 1) !== "."))
			) {
				const open = i + USE_TOKEN.length - 1;
				const parsed = parseSpec(open);
				const use: Use = {
					index: i,
					line,
					spec: parsed.spec,
					literal: parsed.literal,
					open,
				};
				uses.push(use);
				openUses.set(open, use);
				parenStack.push(open);
				i = open + 1;
				continue;
			}
			if (IDENT_CHAR.test(c)) {
				let k = i;
				while (k < src.length && IDENT_CHAR.test(src.charAt(k))) k++;
				const word = src.slice(i, k);
				idents.push({ word, index: i });
				lastWord = word;
				i = k;
				continue;
			}
			i++;
		}
		return i;
	};

	scanCode(0, false);
	return { uses, hookSpans, skipSpans, arrows, useSpans, idents };
}

/** True when the use sits in a live hook's callback body (teardown-time). */
function insideHook(w: Walk, h: Span, v: Use): boolean {
	if (!(h.start < v.index && v.index < h.end)) return false;
	// A call in the hook's ARGUMENTS runs at registration; only a call after
	// the callback arrow runs at teardown.
	if (!w.arrows.some((a) => h.start < a && a < v.index)) return false;
	// Hooks inside skipped or todo groups never run.
	for (const k of w.skipSpans) {
		if (k.start < h.start && h.end < k.end) return false;
	}
	return true;
}

/** True when the call's factory spreads an identifier declared before the
 * file's first mock.module( call — a pre-mock snapshot, not a fresh stub. */
function spreadsPreMock(
	src: string,
	span: Span,
	preMock: Record<string, true>,
): boolean {
	const text = src.slice(span.start, span.end);
	let at = text.indexOf("...");
	while (at !== -1) {
		let j = at + 3;
		while (j < text.length && /\s/.test(text.charAt(j))) j++;
		let k = j;
		while (k < text.length && IDENT_CHAR.test(text.charAt(k))) k++;
		const word = text.slice(j, k);
		if (word.length > 0 && Object.hasOwn(preMock, word)) return true;
		at = text.indexOf("...", at + 1);
	}
	return false;
}

/** True when the call carries the `unrestorable:` marker on its own line or
 * in the contiguous whole-line comment block directly above it. */
function exempted(src: string, useIndex: number): boolean {
	const lineStart = src.lastIndexOf("\n", useIndex) + 1;
	const nextNl = src.indexOf("\n", useIndex);
	const lineEnd = nextNl === -1 ? src.length : nextNl;
	if (src.slice(lineStart, lineEnd).includes(EXEMPT_MARKER)) return true;
	let prevEnd = lineStart - 1;
	while (prevEnd >= 0) {
		const prevStart = src.lastIndexOf("\n", prevEnd - 1) + 1;
		const text = src.slice(prevStart, prevEnd);
		if (!text.trimStart().startsWith("//")) return false;
		if (text.includes(EXEMPT_MARKER)) return true;
		prevEnd = prevStart - 1;
	}
	return false;
}

/** The guard verdict for one file's text: null when the file passes the rule. */
export function scanSource(src: string): ScanViolation | null {
	const w = walk(src);
	const firstUse = w.uses[0];
	if (!firstUse) return null;
	const preMock: Record<string, true> = {};
	for (const id of w.idents) {
		if (id.index < firstUse.index) preMock[id.word] = true;
	}
	const restored: Record<string, true> = {};
	for (const v of w.uses) {
		if (!v.literal) continue;
		for (const h of w.hookSpans) {
			if (!insideHook(w, h, v)) continue;
			const span = w.useSpans.get(v.index);
			if (!span || !spreadsPreMock(src, span, preMock)) continue;
			restored[v.spec] = true;
			break;
		}
	}
	for (const u of w.uses) {
		if (exempted(src, u.index)) continue;
		if (u.literal && Object.hasOwn(restored, u.spec)) continue;
		return {
			line: u.line,
			message:
				"registers mock.module( with no live afterAll/afterEach callback that re-registers the same specifier from the pre-mock snapshot (or an unrestorable: marker)",
		};
	}
	return null;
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
			"  Fix: re-register each mocked specifier from an afterAll/afterEach callback that spreads the pre-mock snapshot, or mark a non-restorable registration with a whole-line `unrestorable:` comment above it (see src/dev.test.ts).",
		);
		return 1;
	}
	console.log(
		`mock.module restore guard: ${files.length} test file(s) scanned, no violations`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());

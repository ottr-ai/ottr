#!/usr/bin/env bun
// Source-text test guard (OTTR-1497). A test that reads a Stryker-mutated src file as
// text reads the instrumented sandbox copy inside a Stryker run (mutant switches in
// every expression), so text pins fail the dry run, and a dry-run failure stops the
// whole config (OTTR-1423, OTTR-1489). Rule: a *.test.ts file that reads a path some
// stryker*.config.mjs mutates (readFileSync, readFile, or Bun.file(...).text()) must
// carry the instrumenter marker prefix `stryMutAct_` (a skip on the instrumented copy)
// or a `git show` read of that path (the committed text).
//
// Text scans only: the configs are never imported, because a config import inside a
// Stryker run takes the mutation lock (OTTR-366's self-deadlock). Exit 0 clean, 1 with
// each violating file named. A config whose mutate key is not a literal array throws.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { owns } from "./mutation-delta.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const MARKER = "stryMutAct_";
const STRING_RE = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
// A string literal (groups 1-2) or a comment; comments are skipped, strings kept.
const TOKEN_RE = new RegExp(
	`${STRING_RE.source}|\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/`,
	"g",
);
const TOKEN_AT_RE = new RegExp(TOKEN_RE.source, "y");
const READ_CALL_RE = /(?<![\w$])(readFileSync|readFile|Bun\.file)\s*\(/g;

/** The string literals of a source slice, comments skipped. */
function stringLiterals(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(TOKEN_RE))
		if (m[1] !== undefined) out.push(m[2] ?? "");
	return out;
}

/** The mutate patterns of one config file's text: the string literals of its
 * `mutate: [...]` array, or null when the config has no mutate key (the base config
 * builds its universe in scripts/stryker-base.mjs; the area configs partition it). */
export function mutatePatterns(
	configText: string,
	name: string,
): string[] | null {
	const key = /^\s*mutate\s*:\s*/m.exec(configText);
	if (!key) return null;
	const open = key.index + key[0].length;
	if (configText.charAt(open) !== "[")
		throw new Error(`${name}: mutate is not a literal array`);
	const end = closingBracket(configText, open);
	if (end === -1) throw new Error(`${name}: mutate array never closes`);
	return stringLiterals(configText.slice(open + 1, end - 1));
}

/** The length of the string literal or comment that starts at i, or 0. */
function tokenLength(src: string, i: number): number {
	if (!"\"'`/".includes(src.charAt(i))) return 0;
	TOKEN_AT_RE.lastIndex = i;
	return TOKEN_AT_RE.exec(src)?.[0].length ?? 0;
}

/** The index just past the bracket that closes the one opened at `open`; strings
 * and comments are skipped. -1 when it never closes. */
function closingBracket(src: string, open: number): number {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const skip = tokenLength(src, i);
		if (skip > 0) {
			i += skip - 1;
			continue;
		}
		const ch = src.charAt(i);
		if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch) && --depth === 0) return i + 1;
	}
	return -1;
}

/** The first top-level argument of the call whose paren opens at `open`. */
function firstArg(src: string, open: number, end: number): string {
	let depth = 0;
	for (let i = open + 1; i < end - 1; i++) {
		const ch = src.charAt(i);
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if (ch === "," && depth === 0) return src.slice(open + 1, i).trim();
	}
	return src.slice(open + 1, end - 1).trim();
}

/** The initializer of `const|let|var name = ...` in src, up to its statement end. */
function initializer(src: string, name: string): string | null {
	const decl = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*`).exec(src);
	if (!decl) return null;
	const start = decl.index + decl[0].length;
	let depth = 0;
	for (let i = start; i < src.length; i++) {
		const ch = src.charAt(i);
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if ((ch === ";" || ch === "\n") && depth === 0)
			return src.slice(start, i);
	}
	return src.slice(start);
}

const IDENT_RE = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
const STRING_OR_IDENT_RE = new RegExp(
	`${STRING_RE.source}|${IDENT_RE.source}`,
	"g",
);
const TEST_DIR_RE = /import\.meta\.(?:dir|dirname|url)\b|\b__dirname\b/;
// Path-building names that keep a literal path anchored at the repo root (the gate's cwd).
const ROOT_SAFE: Record<string, true> = {
	join: true,
	resolve: true,
	path: true,
	process: true,
	cwd: true,
	new: true,
	URL: true,
};

/** The expression with each identifier that has a declaration in src replaced by its
 * initializer (a few passes); string literals stay as they are. */
function expand(src: string, expr: string): string {
	let out = expr;
	for (let pass = 0; pass < 4; pass++) {
		let changed = false;
		out = out.replace(STRING_OR_IDENT_RE, (tok) => {
			if (/^["'`]/.test(tok)) return tok;
			const init = initializer(src, tok);
			if (init === null) return tok;
			changed = true;
			return `(${init.trim()})`;
		});
		if (!changed) break;
	}
	return out;
}

/** Repo-relative paths a read argument can name: its string literals joined from the
 * test file's directory when the expression is anchored at import.meta.dir (or the
 * like), or from the repo root when it holds only literals and path helpers. An
 * expression anchored anywhere else (a fixture dir) names no repo path. */
function candidatePaths(src: string, arg: string, testRel: string): string[] {
	const expr = expand(src, arg);
	const lits = stringLiterals(expr).filter(
		(l) => l !== "" && !l.includes("${"),
	);
	if (lits.length === 0) return [];
	const code = expr.replace(STRING_RE, "");
	let base: string;
	if (TEST_DIR_RE.test(code)) base = dirname(testRel);
	else if (
		[...code.matchAll(IDENT_RE)].every((m) => Object.hasOwn(ROOT_SAFE, m[0]))
	)
		base = ".";
	else return [];
	const rel = join(base, ...lits)
		.split(sep)
		.join("/");
	return rel.startsWith("..") ? [] : [rel];
}

/** The first argument of each text read in src: readFileSync(...), readFile(...),
 * and Bun.file(...) followed by .text(). */
function readArgs(src: string): string[] {
	const out: string[] = [];
	for (const m of src.matchAll(READ_CALL_RE)) {
		const open = m.index + m[0].length - 1;
		const end = closingBracket(src, open);
		if (end === -1) continue;
		if (m[1] === "Bun.file" && !/^\s*\.text\s*\(/.test(src.slice(end)))
			continue;
		out.push(firstArg(src, open, end));
	}
	return out;
}

/** The mutated paths that one test file reads as text with no sandbox guard. */
export function unguardedReads(
	src: string,
	testRel: string,
	mutateSets: string[][],
): string[] {
	if (src.includes(MARKER)) return [];
	const hasGitShow = /\bgit\b[\s\S]{0,40}?\bshow\b|["'`]show["'`]/.test(src);
	const found = new Set<string>();
	for (const arg of readArgs(src))
		for (const rel of candidatePaths(src, arg, testRel)) {
			if (!mutateSets.some((set) => owns(set, rel))) continue;
			if (hasGitShow && src.includes(`:${rel}`)) continue;
			found.add(rel);
		}
	return [...found].sort();
}

/** Every *.test.ts under root, repo-relative; node_modules and dot dirs skipped. */
export function testFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (e.name.startsWith(".") || e.name === "node_modules") continue;
			const full = join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.name.endsWith(".test.ts"))
				out.push(relative(root, full).split(sep).join("/"));
		}
	};
	walk(root);
	return out.sort();
}

export function main(root = REPO_ROOT): number {
	const mutateSets: string[][] = [];
	for (const name of readdirSync(root).sort()) {
		if (!/^stryker.*\.config\.mjs$/.test(name)) continue;
		const set = mutatePatterns(readFileSync(join(root, name), "utf8"), name);
		if (set) mutateSets.push(set);
	}
	if (mutateSets.length === 0) {
		console.error(
			"source-text guard: no stryker*.config.mjs mutate array found",
		);
		return 1;
	}
	const files = testFiles(root);
	const violations: string[] = [];
	for (const rel of files) {
		const src = readFileSync(join(root, rel), "utf8");
		for (const path of unguardedReads(src, rel, mutateSets))
			violations.push(`${rel}: reads mutated ${path} as text`);
	}
	if (violations.length > 0) {
		console.error(`source-text guard: ${violations.length} violation(s)`);
		for (const v of violations) console.error(`  ${v}`);
		console.error(
			`Fix: skip the text pin when the file holds "${MARKER}" (Stryker's instrumented copy), or read the committed text with git show, and cover the invariant with behavior tests (src/turn.test.ts, OTTR-1489).`,
		);
		return 1;
	}
	console.log(
		`source-text guard: ${files.length} test files, ${mutateSets.length} mutate sets, no violations`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());

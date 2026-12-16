/**
 * mock.module restore guard (OTTR-1422).
 *
 * Rule, fail-closed: every tracked *.test.ts file that calls bun's
 * mock.module(<specifier>, ...) passes only when that specifier has exactly
 * one re-registration, written as the byte-exact canonical statement
 *
 *   mock.module(<same specifier>, () => ({ ...snapshot }));
 *
 * inside a live afterAll or afterEach callback whose entire body is exactly
 * that statement (comments and whitespace aside):
 *
 *   afterAll(() => {
 *       mock.module(<same specifier>, () => ({ ...snapshot }));
 *   });
 *
 * - The hook call must EXECUTE AT LOAD and be a plain statement: the nearest
 *   significant character before it is `;`, `{`, `}` or the start of the
 *   file. A hook after `if (enabled)`, after a for head, as an `&&` or
 *   ternary operand, inside a bare block, an IIFE, or a never-called
 *   function never registers (OTTR-1422 send-back 4, blockers 23, 26, 27,
 *   28).
 * - The hook's first argument is a literal brace-bodied `() => { ... }` or
 *   `function ... { ... }`. An intermediary call (afterAll(makeHook(...)))
 *   can drop its callback, so it never counts (blocker 5).
 * - The callback body holds exactly that one mock.module( call as a
 *   top-level statement and nothing else: no nested mock.module( at any
 *   depth, no `return` or `throw`, no if-wrapped or early-returned restores
 *   (blockers 12, 15, 24, 25).
 * - The hook callee is the bare imported name; a local binding named
 *   afterAll/afterEach shadowing bun's hook invalidates the hooks (blocker
 *   17). A hook inside a test body or any skipped describe — outer ones
 *   included — never runs (blockers 4, 9, 10, 30).
 * - The factory is exactly `() => ({ ...snapshot })` — a fresh stub or a
 *   spread with extra properties still leaks the stub (blocker 13).
 * - `snapshot` is a module-scope binding whose initializer is exactly
 *   `{ ...NamespaceImport }` for a namespace import whose module specifier
 *   equals the mocked specifier, declared before the specifier's first use.
 *   A live namespace's bindings follow the mock; only a spread of the
 *   namespace import taken before the mock copies the real module (blockers
 *   14, 21, 22 — the OTTR-1399 trap).
 * - Scope: a file-scope hook covers every use of the specifier. A hook
 *   inside a describe is valid only when that describe runs and its body
 *   holds every use of the specifier — a registration a later group
 *   installs survives a hook that ran before it (blocker 11).
 * - A file in which no test statically runs (all test/it declarations are
 *   skip/todo/x-forms) never reaches its hooks, so any mock.module( call in
 *   it violates. skipIf conditions stay undecidable and count as runnable.
 *
 * Exemption: there is no in-file opt-out (a marker in a comment, string, or
 * template would silence the guard). The only exemption is the script-level
 * EXEMPT list below, the check-markers.ts pattern: exact "path:specifier"
 * entries for registrations whose real module has import side effects the
 * guard cannot verify away, reviewed in diffs.
 *
 * Scanner contract: comments, string bodies, template text, and regex
 * literals never count as calls; callee names are read across comments (so
 * `describe./* c *​/ skip(...)` still reads as skip, and an unclassified
 * describe fails the hooks inside it instead of passing them). A `/` after
 * the closing paren of an if/while/for head starts a regex literal;
 * elsewhere after `)` or `]` it is division (blockers 7, 8). Exits 0 when
 * clean, 1 naming each violating file and line, 2 when the tracked-file
 * listing fails, so a broken scan never reads as clean. An unreadable file
 * blocks the run (exit 1). The scanner is a small lexical walker, not a
 * full parser; it is exact for the biome-formatted style this repo
 * enforces.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The call token the guard keys on (biome call style: no space before the paren). */
const USE_TOKEN = "mock.module(";
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const GROUP_RE =
	/^x?(describe|test|it|bench)(\.(only|skip|todo|each|failing|skipIf|if|unless))?$/;
const DESCRIBE_RE = /^x?describe(\.[a-z]+)?$/;
const CONTROL_RE = /^(if|elseif|while|for)$/;
/** The canonical restore statement, whitespace stripped. */
const STATEMENT_RE =
	/^mock\.module\(("|')(.+?)\1,\(\)=>\(\{\.\.\.([A-Za-z0-9_$]+)\}\)\);?$/;
/** The canonical brace-bodied zero-parameter callback (whitespace stripped). */
const CALLBACK_RE = /^(\(\)=>\{|function[A-Za-z0-9_$]*\(\)\{)/;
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

/** Exact tracked-path exemptions (check-markers.ts pattern): "path:specifier"
 * pairs a test file may register without a restore, because importing the
 * real module has import side effects. Reviewed in diffs; never an in-file
 * marker. */
const EXEMPT: readonly string[] = [
	// importing src/server.ts starts the dev board server, so its mock has no
	// restorable real module; no later test file imports it.
	"src/dev.test.ts:./server.ts",
];

export function exemptSpecs(path: string): Record<string, true> {
	const out: Record<string, true> = {};
	for (const e of EXEMPT) {
		const idx = e.lastIndexOf(":");
		if (idx !== -1 && e.slice(0, idx) === path) out[e.slice(idx + 1)] = true;
	}
	return out;
}

export type ScanViolation = { line: number; message: string };
type Use = {
	index: number;
	line: number;
	spec: string;
	literal: boolean;
};
type Span = { start: number; end: number };
type HookSpan = Span & { word: string; brCtx: boolean[]; prevSig: string };
type GroupSpan = Span & { kind: "describe" | "test"; runnable: boolean };
type Walk = {
	uses: Use[];
	hooks: HookSpan[];
	groups: GroupSpan[];
	regexes: Span[];
	moduleDecls: { word: string; index: number; spreadOf: string | null }[];
	imports: Record<string, string>;
	declaredNames: Record<string, true>;
};

/** Test seam for the guard unit tests. */
export /** True-when-offset: the position just before the `//` comment that covers
 * the character at j on its line, or null when that position is not inside
 * a line comment. */
function lineCommentBefore(src: string, j: number): number | null {
	const ls = src.lastIndexOf("\n", Math.max(0, j)) + 1;
	const idx = src.slice(ls, j + 1).indexOf("//");
	return idx === -1 ? null : ls + idx - 1;
}

/** The position just before the `/*` opener of the block comment whose
 * closer sits at j, or null when j is not such a closer. */
function blockCommentBefore(src: string, j: number): number | null {
	if (src.charAt(j) !== "/" || src.charAt(j - 1) !== "*") return null;
	const open = src.lastIndexOf("/*", j - 1);
	return open === -1 ? null : open - 1;
}

function walk(src: string): Walk {
	const uses: Use[] = [];
	const hooks: HookSpan[] = [];
	const groups: GroupSpan[] = [];
	const regexes: Span[] = [];
	const moduleDecls: {
		word: string;
		index: number;
		spreadOf: string | null;
	}[] = [];
	const imports: Record<string, string> = {};
	const declaredNames: Record<string, true> = {};
	const parenStack: {
		start: number;
		isDescribeCall: boolean;
		isControlHead: boolean;
		prevSig: string;
		brCtx: boolean[];
	}[] = [];
	const braceStack: {
		start: number;
		isFn: boolean;
		isDescribeBody: boolean;
	}[] = [];
	const describeCallStack: { cbSeen: boolean }[] = [];
	let afterControlParen = false;
	let line = 1;
	let declPending = false;
	let fnNamePending = false;
	let fnBodyPending = false;
	let arrowBodyPending = false;
	let lastSigChar = "";

	// Walks backwards past whitespace and comments (block comments, whole-line
	// comments, and trailing inline comments), so a callee name survives
	// biome's `describe./* c */ skip(...)` and `describe. // c\n skip(...)`
	// formatting.
	const skipBack = (j: number): number => {
		while (j >= 0) {
			const block = blockCommentBefore(src, j);
			if (block !== null) {
				j = block;
				continue;
			}
			const inLineComment = lineCommentBefore(src, j);
			if (inLineComment !== null) {
				j = inLineComment;
				continue;
			}
			if (/\S/.test(src.charAt(j))) return j;
			j--;
		}
		return j;
	};

	// The dotted callee name in front of an open paren, comments between
	// segments skipped.
	const calleeName = (openIdx: number): string => {
		let j = skipBack(openIdx - 1);
		let name = "";
		while (j >= 0) {
			const ch = src.charAt(j);
			if (IDENT_CHAR.test(ch) || ch === ".") {
				name = ch + name;
				j--;
				continue;
			}
			const k = skipBack(j);
			if (k >= j) break;
			const ch2 = k >= 0 ? src.charAt(k) : "";
			if (!(IDENT_CHAR.test(ch2) || ch2 === ".")) break;
			j = k;
		}
		return name;
	};

	const bareHookWord = (openIdx: number): string | null => {
		const name = calleeName(openIdx);
		return name === "afterAll" || name === "afterEach" ? name : null;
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

	// A `/` after an operator, an opening bracket, or a regex keyword starts a
	// regex literal; after the closing paren of an if/while/for head it starts
	// one too (the statement form `if (c) /re/.test(x)`); after any other `)`,
	// `]`, or a plain identifier it is division. The standard heuristic,
	// exact for this repo's formatted style.
	const regexStarts = (slashIdx: number): boolean => {
		let j = slashIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		if (j < 0) return true;
		const prev = src.charAt(j);
		if (prev === "]") return false;
		if (prev === ")") return afterControlParen;
		if (IDENT_CHAR.test(prev)) {
			let ws = j;
			while (ws > 0 && IDENT_CHAR.test(src.charAt(ws - 1))) ws--;
			return Object.hasOwn(REGEX_KEYWORDS, src.slice(ws, j + 1));
		}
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

	// Parses `import * as NAME from "SPEC"` at the import keyword; null for
	// any other import form.
	const parseNamespaceImport = (
		kwIdx: number,
	): { name: string; spec: string } | null => {
		let j = kwIdx + 6;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		if (src.charAt(j) !== "*") return null;
		j++;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		if (!src.startsWith("as", j)) return null;
		j += 2;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		let k = j;
		while (k < src.length && IDENT_CHAR.test(src.charAt(k))) k++;
		const name = src.slice(j, k);
		if (!name) return null;
		j = k;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		if (!src.startsWith("from", j)) return null;
		j += 4;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		const q = src.charAt(j);
		if (q !== "'" && q !== '"') return null;
		j++;
		let m = j;
		while (m < src.length && src.charAt(m) !== q) {
			if (src.charAt(m) === "\\") m++;
			m++;
		}
		return { name, spec: src.slice(j, m) };
	};

	// Parses the initializer after a `const NAME` binding; returns the spread
	// source identifier only for the exact form `= { ...IDENT }`.
	const parseSpreadInit = (afterName: number): string | null => {
		let j = afterName;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		if (src.charAt(j) !== "=") return null;
		j++;
		while (j < src.length && /\s/.test(src.charAt(j))) j++;
		if (src.charAt(j) !== "{") return null;
		j++;
		const innerStart = j;
		let depth = 1;
		while (j < src.length && depth > 0) {
			const ch = src.charAt(j);
			if (ch === "{") depth++;
			else if (ch === "}") depth--;
			j++;
		}
		if (depth !== 0) return null;
		const inner = src.slice(innerStart, j - 1).replace(/\s+/g, "");
		return /^\.\.\.([A-Za-z0-9_$]+)$/.exec(inner)?.[1] ?? null;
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
				lastSigChar = c;
				afterControlParen = false;
				continue;
			}
			if (c === "`") {
				i = scanTemplate(i + 1);
				lastSigChar = "`";
				afterControlParen = false;
				continue;
			}
			if (c === "=" && src.charAt(i + 1) === ">") {
				arrowBodyPending = true;
				lastSigChar = ">";
				i += 2;
				continue;
			}
			if (c === "{") {
				braceDepth++;
				const isFn = arrowBodyPending || fnBodyPending;
				const descTop = describeCallStack.at(-1);
				const isDescribeBody = isFn && descTop !== undefined && !descTop.cbSeen;
				if (isDescribeBody && descTop) descTop.cbSeen = true;
				braceStack.push({ start: i, isFn, isDescribeBody });
				lastSigChar = "{";
				i++;
				continue;
			}
			if (c === "}") {
				if (inTplExpr && braceDepth === 0) return i;
				braceDepth--;
				braceStack.pop();
				lastSigChar = "}";
				afterControlParen = false;
				i++;
				continue;
			}
			if (c === "(") {
				const name = calleeName(i);
				const isDescribeCall = DESCRIBE_RE.test(name);
				if (isDescribeCall) {
					describeCallStack.push({ cbSeen: false });
				}
				parenStack.push({
					start: i,
					isDescribeCall,
					isControlHead: CONTROL_RE.test(name),
					prevSig: lastSigChar,
					brCtx: braceStack.map((b) => b.isFn && b.isDescribeBody),
				});
				arrowBodyPending = false;
				fnNamePending = false;
				declPending = false;
				afterControlParen = false;
				lastSigChar = "(";
				i++;
				continue;
			}
			if (c === ")") {
				const entry = parenStack.pop();
				if (entry) {
					if (entry.isDescribeCall) {
						describeCallStack.pop();
					}
					const word = bareHookWord(entry.start);
					if (word) {
						hooks.push({
							start: entry.start,
							end: i,
							word,
							brCtx: entry.brCtx,
							prevSig: entry.prevSig,
						});
					} else {
						const name = calleeName(entry.start);
						const m = GROUP_RE.exec(name);
						if (m) {
							const x = name.startsWith("x");
							const mod = m[2] ? m[2].slice(1) : "";
							groups.push({
								start: entry.start,
								end: i,
								kind: name.includes("describe") ? "describe" : "test",
								runnable: !x && mod !== "skip" && mod !== "todo",
							});
						}
					}
					afterControlParen = entry.isControlHead;
					lastSigChar = ")";
				}
				i++;
				continue;
			}
			if (c === "/") {
				const regex = regexStarts(i);
				afterControlParen = false;
				lastSigChar = "/";
				if (regex) {
					const end = scanRegex(i);
					regexes.push({ start: i, end });
					i = end;
				} else i++;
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
				uses.push({
					index: i,
					line,
					spec: parsed.spec,
					literal: parsed.literal,
				});
				parenStack.push({
					start: open,
					isDescribeCall: false,
					isControlHead: false,
					prevSig: "",
					brCtx: [],
				});
				lastSigChar = "(";
				i = open + 1;
				continue;
			}
			if (IDENT_CHAR.test(c)) {
				let k = i;
				while (k < src.length && IDENT_CHAR.test(src.charAt(k))) k++;
				const word = src.slice(i, k);
				if (src.charAt(i - 1) !== ".") {
					if (word === "const" || word === "let" || word === "var") {
						declPending = true;
					} else if (word === "function") {
						fnBodyPending = true;
						fnNamePending = true;
					} else if (word === "import") {
						if (parenStack.length === 0) {
							const ns = parseNamespaceImport(i);
							if (ns) imports[ns.name] = ns.spec;
						}
					} else if (declPending) {
						declaredNames[word] = true;
						const spreadOf =
							parenStack.length === 0 ? parseSpreadInit(k) : null;
						if (parenStack.length === 0) {
							moduleDecls.push({ word, index: i, spreadOf });
						}
						declPending = false;
					} else if (fnNamePending) {
						declaredNames[word] = true;
						fnNamePending = false;
					}
				} else {
					declPending = false;
					fnNamePending = false;
				}
				// lastSigChar keeps the previous token's last char; an identifier
				// itself is a new token and must not overwrite it.
				afterControlParen = false;
				i = k;
				continue;
			}
			if (/\s/.test(c)) {
				i++;
				continue;
			}
			if (c === ";") fnBodyPending = false;
			arrowBodyPending = false;
			declPending = false;
			fnNamePending = false;
			afterControlParen = false;
			lastSigChar = c;
			i++;
		}
		return i;
	};

	scanCode(0, false);
	return {
		uses,
		hooks,
		groups,
		regexes,
		moduleDecls,
		imports,
		declaredNames,
	};
}

/** The first argument of a call span, or null. Regex literals the walk
 * recognized are skipped, so a char class holding ) cannot corrupt the
 * depth (blockers 7, 8). */
function firstArg(src: string, span: Span, regexes: Span[]): string | null {
	let depth = 0;
	let j = span.start + 1;
	let r = 0;
	while (j < span.end) {
		const cur = regexes[r];
		if (cur !== undefined && cur.end <= j) {
			r++;
			continue;
		}
		if (cur !== undefined && cur.start <= j && j < cur.end) {
			j = cur.end;
			r++;
			continue;
		}
		const ch = src.charAt(j);
		if (ch === "'" || ch === '"') {
			const q = ch;
			j++;
			while (j < span.end && src.charAt(j) !== q) {
				if (src.charAt(j) === "\\") j++;
				j++;
			}
			j++;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (depth === 0) return null;
			depth--;
		} else if (ch === "," && depth === 0) {
			return src.slice(span.start + 1, j);
		}
		j++;
	}
	return src.slice(span.start + 1, span.end);
}

/** Removes comments and all whitespace, leaving bare statement text. */
function bareStatements(s: string): string {
	let out = "";
	let i = 0;
	while (i < s.length) {
		const ch = s.charAt(i);
		if (ch === "/" && s.charAt(i + 1) === "*") {
			const end = s.indexOf("*/", i + 2);
			if (end === -1) return out;
			i = end + 2;
			continue;
		}
		if (ch === "/" && s.charAt(i + 1) === "/") {
			const end = s.indexOf("\n", i + 2);
			if (end === -1) return out;
			i = end;
			continue;
		}
		out += /\s/.test(ch) ? "" : ch;
		i++;
	}
	return out;
}

/** The canonical restore statements of a live hook's callback body — one
 * entry per top-level mock.module( statement, each starting a statement,
 * each matching the canonical shape, each with a distinct specifier — or
 * null when the hook's first argument is not a literal brace-bodied callback
 * holding exactly such statements: a mock.module( nested at any depth, not
 * at statement start, duplicated, or a `return`/`throw` in the body all
 * reject (blockers 5, 12, 15, 24, 25). */
export function parseRestoreHook(
	src: string,
	h: HookSpan,
	regexes: Span[],
): { spec: string; snap: string }[] | null {
	const raw = firstArg(src, { start: h.start, end: h.end }, regexes);
	if (raw === null) return null;
	const bare = bareStatements(raw);
	const cb = CALLBACK_RE.exec(bare);
	if (!cb) return null;
	// CALLBACK_RE includes the body's opening brace; the body runs from just
	// past it to the argument's final brace.
	if (!bare.endsWith("}")) return null;
	const body = bare.slice(cb[0].length, -1);
	if (/\b(return|throw)\b/.test(body)) return null;
	const specs: { spec: string; snap: string }[] = [];
	let idx = body.indexOf(USE_TOKEN);
	while (idx !== -1) {
		// Statement start: the body's first token, or right after a `;`.
		// Anything else nests the registration inside another statement.
		if (idx > 0 && body.charAt(idx - 1) !== ";") return null;
		const semi = body.indexOf(";", idx);
		const end = semi === -1 ? body.length : semi + 1;
		const m = STATEMENT_RE.exec(body.slice(idx, end));
		if (!m) return null;
		const entry = { spec: m[2] ?? "", snap: m[3] ?? "" };
		if (specs.some((s) => s.spec === entry.spec)) return null;
		specs.push(entry);
		idx = body.indexOf(USE_TOKEN, end);
	}
	return specs.length > 0 ? specs : null;
}

/** The innermost hook whose span contains the index, or null. */
function smallestContaining(hooks: HookSpan[], index: number): HookSpan | null {
	let best: HookSpan | null = null;
	for (const h of hooks) {
		if (h.start < index && index < h.end) {
			if (!best || h.end - h.start < best.end - best.start) best = h;
		}
	}
	return best;
}

/** True when the hook can actually restore the specifier: file scope covers
 * every use; a describe-scoped hook runs when its group completes, so its
 * group must hold every use of the specifier — a registration a later group
 * installs would survive it (blocker 11). */
function hookCoversAllUses(w: Walk, h: HookSpan, list: Use[]): boolean {
	const enclosing = w.groups.filter(
		(g) => g.kind === "describe" && g.start < h.start && h.end < g.end,
	);
	if (enclosing.length === 0) return true;
	const inner = enclosing.reduce((a, b) => (b.start > a.start ? b : a));
	return list.every((u) => u.index > inner.start && u.index < inner.end);
}

/** True when the snapshot binding is a module-scope const whose initializer
 * is exactly `{ ...namespaceImport }` for an import whose specifier equals
 * the mocked one, declared before the specifier's first use (blockers 14,
 * 21, 22). */
function snapshotValid(
	w: Walk,
	snap: string,
	spec: string,
	firstUseOfSpec: number,
): boolean {
	const decl = w.moduleDecls.find(
		(d) => d.word === snap && d.index < firstUseOfSpec,
	);
	if (!decl || decl.spreadOf === null) return false;
	return w.imports[decl.spreadOf] === spec;
}

/** The guard verdict for one file's text: null when the file passes the rule. */
export function scanSource(
	src: string,
	exempt: Record<string, true> = {},
): ScanViolation | null {
	const w = walk(src);
	if (w.uses.length === 0) return null;
	const usableHooks = w.hooks.filter((h) => {
		if (Object.hasOwn(w.declaredNames, h.word)) return false;
		// Load-time registration only: every brace open at the hook call is a
		// describe-callback body (blockers 23, 26, 27, 28, 29).
		if (!h.brCtx.every((b) => b)) return false;
		// Plain statement: the nearest significant character before the hook
		// ends the previous statement (blockers 26, 27, 28).
		if (!(h.prevSig === "" || ";{}".includes(h.prevSig))) return false;
		const enc = w.groups.filter((g) => g.start < h.start && h.end < g.end);
		if (enc.some((g) => g.kind === "test")) return false;
		// Every enclosing describe must run — an outer skip skips the hooks
		// inside (blockers 4, 9, 30).
		if (!enc.filter((g) => g.kind === "describe").every((g) => g.runnable)) {
			return false;
		}
		return true;
	});
	const restores = usableHooks
		.map((h) => ({ h, parsed: parseRestoreHook(src, h, w.regexes) ?? [] }))
		.filter((p) => p.parsed.length > 0);
	// Hooks never run in a file where no test statically runs (blocker 10).
	const hasRunnableTest = w.groups.some(
		(g) =>
			g.kind === "test" &&
			g.runnable &&
			!w.groups.some(
				(d) =>
					d.kind === "describe" &&
					!d.runnable &&
					d.start < g.start &&
					g.end < d.end,
			),
	);
	const bySpec = new Map<string, Use[]>();
	for (const u of w.uses) {
		const list = bySpec.get(u.spec);
		if (list) list.push(u);
		else bySpec.set(u.spec, [u]);
	}
	for (const [spec, list] of bySpec) {
		const first = list[0];
		if (!first) continue;
		if (Object.hasOwn(exempt, spec)) continue;
		// Uses of this specifier inside any hook-shaped call, usable or not:
		// more than one means ambiguous teardown order (blocker 12).
		const inHooks = list.filter(
			(u) => smallestContaining(w.hooks, u.index) !== null,
		);
		const covering = restores.filter(
			(r) =>
				r.parsed.some(
					(p) => p.spec === spec && snapshotValid(w, p.snap, spec, first.index),
				) && hookCoversAllUses(w, r.h, list),
		);
		const ok = hasRunnableTest && inHooks.length === 1 && covering.length === 1;
		if (!ok) {
			return {
				line: first.line,
				message: `mock.module( for ${JSON.stringify(spec)} has no single live afterAll/afterEach callback whose entire body is the canonical re-registration mock.module(<same specifier>, () => ({ ...snapshot })) with the snapshot a module-scope { ...namespaceImport } const`,
			};
		}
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
		const v = scanSource(src, exemptSpecs(rel));
		if (v) violations.push(`${rel}:${v.line}: ${v.message}`);
	}
	if (violations.length > 0) {
		console.error(
			`mock.module restore guard: ${violations.length} violation(s)`,
		);
		for (const v of violations) console.error(`  ${v}`);
		console.error(
			"  Fix: re-register each mocked specifier exactly once, as the entire body of an at-load afterAll/afterEach whose factory is () => ({ ...namespaceImport }), the namespace import matching the mocked specifier and the snapshot const declared before it (see src/dev.test.ts).",
		);
		return 1;
	}
	console.log(
		`mock.module restore guard: ${files.length} test file(s) scanned, no violations`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());

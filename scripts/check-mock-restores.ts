/**
 * mock.module restore guard (OTTR-1422).
 *
 * Rule, fail-closed: every tracked *.test.ts file that calls bun's
 * mock.module(<specifier>, ...) passes only when that specifier has exactly
 * one re-registration inside a live afterAll or afterEach hook, and that
 * re-registration matches the canonical shape:
 *
 *   afterAll(() => {
 *       mock.module(<same specifier>, () => ({ ...snapshot }));
 *   });
 *
 * - The hook sits at file scope (no describe/test group around it), or inside
 *   a running describe whose body holds EVERY use of that specifier — a
 *   registration a later group installs would survive a hook that ran before
 *   it. src/dev.test.ts's describe-scoped hook is the second case: the
 *   OTTR-1399 probe file loads dev.test.ts and runs its own test after the
 *   group completes, and only a describe-scoped hook restores in between.
 * - The hook callee is the bare imported name; a local binding named
 *   afterAll/afterEach shadowing bun's hook invalidates the hooks.
 * - The re-registration sits in the callback's immediate body: after the
 *   callback's arrow or `function` keyword, and inside no function body
 *   nested below it (bun calls the callback, not a function it returns).
 * - The factory is exactly `() => ({ ...snapshot })` — a fresh stub or a
 *   spread with extra properties still leaks the stub.
 * - `snapshot` is a module-scope const/let/var declared before the
 *   specifier's first use in the file (a live namespace's bindings follow
 *   the mock; a plain object spread does not — the OTTR-1399 fix pattern in
 *   src/dev.test.ts and scripts/update-image.test.ts).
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
 * `describe./* c *​/ skip(...)` still reads as skip). Exits 0 when clean, 1
 * naming each violating file and line, 2 when the tracked-file listing
 * fails, so a broken scan never reads as clean. An unreadable file blocks
 * the run (exit 1). The scanner is a small lexical walker, not a full
 * parser; it is exact for the biome-formatted style this repo enforces.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The call token the guard keys on (biome call style: no space before the paren). */
const USE_TOKEN = "mock.module(";
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const GROUP_RE =
	/^x?(describe|test|it|bench)(\.(only|skip|todo|each|failing|skipIf|if|unless))?$/;
/** The canonical restore factory, whitespace stripped. */
const FACTORY_RE = /^\(\)=>\(\{\.\.\.([A-Za-z0-9_$]+)\}\)$/;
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
	open: number;
	fnBraces: number[];
};
type Span = { start: number; end: number };
type HookSpan = Span & { word: string };
type GroupSpan = Span & { kind: "describe" | "test"; runnable: boolean };
type Walk = {
	uses: Use[];
	hooks: HookSpan[];
	groups: GroupSpan[];
	arrows: number[];
	functionKws: number[];
	useSpans: Map<number, Span>;
	moduleDecls: { word: string; index: number }[];
	declaredNames: Record<string, true>;
};

/** Test seam for the guard's own unit tests: the raw walk over one file's text. */
export function walk(src: string): Walk {
	const uses: Use[] = [];
	const hooks: HookSpan[] = [];
	const groups: GroupSpan[] = [];
	const arrows: number[] = [];
	const functionKws: number[] = [];
	const useSpans = new Map<number, Span>();
	const moduleDecls: { word: string; index: number }[] = [];
	const declaredNames: Record<string, true> = {};
	const openUses = new Map<number, Use>();
	const parenStack: number[] = [];
	const braceStack: { start: number; isFn: boolean }[] = [];
	let fnDepth = 0;
	let line = 1;
	let declPending = false;
	let fnNamePending = false;
	let fnBodyPending = false;
	let arrowBodyPending = false;

	// Walks backwards past whitespace and comments (line and block), so a
	// callee name survives biome's `describe./* c */ skip(...)` formatting.
	const skipBack = (j: number): number => {
		while (j >= 0) {
			const ch = src.charAt(j);
			if (ch === "/" && src.charAt(j - 1) === "*") {
				const open = src.lastIndexOf("/*", j - 1);
				if (open === -1) return j;
				j = open - 1;
				continue;
			}
			if (ch === "\n") {
				const ls = src.lastIndexOf("\n", j - 1) + 1;
				if (src.slice(ls, j).trimStart().startsWith("//")) {
					j = ls - 1;
					continue;
				}
			}
			if (/\S/.test(ch)) return j;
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
	// regex literal; after an identifier, a number, or a closing bracket it is
	// division. The standard heuristic, exact for this repo's formatted style.
	const regexStarts = (slashIdx: number): boolean => {
		let j = slashIdx - 1;
		while (j >= 0 && /\s/.test(src.charAt(j))) j--;
		if (j < 0) return true;
		const prev = src.charAt(j);
		if (prev === ")" || prev === "]") return false;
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
				arrowBodyPending = true;
				i += 2;
				continue;
			}
			if (c === "{") {
				braceDepth++;
				const isFn = arrowBodyPending || fnBodyPending;
				braceStack.push({ start: i, isFn });
				if (isFn) fnDepth++;
				arrowBodyPending = false;
				fnBodyPending = false;
				declPending = false;
				fnNamePending = false;
				i++;
				continue;
			}
			if (c === "}") {
				if (inTplExpr && braceDepth === 0) return i;
				const top = braceStack.pop();
				if (top?.isFn) fnDepth--;
				braceDepth--;
				i++;
				continue;
			}
			if (c === "(") {
				parenStack.push(i);
				arrowBodyPending = false;
				fnNamePending = false;
				declPending = false;
				i++;
				continue;
			}
			if (c === ")") {
				const start = parenStack.pop();
				if (start !== undefined) {
					const u = openUses.get(start);
					if (u) useSpans.set(u.index, { start, end: i });
					else {
						const word = bareHookWord(start);
						if (word) {
							hooks.push({ start, end: i, word });
						} else {
							const name = calleeName(start);
							const m = GROUP_RE.exec(name);
							if (m) {
								const x = name.startsWith("x");
								const mod = m[2] ? m[2].slice(1) : "";
								groups.push({
									start,
									end: i,
									kind: name.includes("describe") ? "describe" : "test",
									runnable: !x && mod !== "skip" && mod !== "todo",
								});
							}
						}
					}
				}
				i++;
				continue;
			}
			if (c === "/") {
				if (regexStarts(i)) i = scanRegex(i);
				else i++;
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
				const fnBraces = braceStack.filter((b) => b.isFn).map((b) => b.start);
				const use: Use = {
					index: i,
					line,
					spec: parsed.spec,
					literal: parsed.literal,
					open,
					fnBraces,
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
				if (src.charAt(i - 1) !== ".") {
					if (word === "const" || word === "let" || word === "var") {
						declPending = true;
					} else if (word === "function") {
						functionKws.push(i);
						fnBodyPending = true;
						fnNamePending = true;
					} else if (declPending) {
						declaredNames[word] = true;
						if (parenStack.length === 0 && fnDepth === 0) {
							moduleDecls.push({ word, index: i });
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
			i++;
		}
		return i;
	};

	scanCode(0, false);
	return {
		uses,
		hooks,
		groups,
		arrows,
		functionKws,
		useSpans,
		moduleDecls,
		declaredNames,
	};
}

/** The innermost live hook whose span contains the index, or null. */
function smallestContaining(hooks: HookSpan[], index: number): HookSpan | null {
	let best: HookSpan | null = null;
	for (const h of hooks) {
		if (h.start < index && index < h.end) {
			if (!best || h.end - h.start < best.end - best.start) best = h;
		}
	}
	return best;
}

/** The second argument of a mock.module( call span (the factory), or null. */
function factoryArg(src: string, span: Span): string | null {
	let depth = 0;
	let j = span.start + 1;
	while (j < span.end) {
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
			return src.slice(j + 1, span.end);
		}
		j++;
	}
	return null;
}

/** True when v is the callback's immediate re-registration of the canonical
 * shape: after the callback's arrow or function keyword, inside no nested
 * function body, with the exact factory `() => ({ ...snapshot })`, and
 * snapshot declared at module scope before the specifier's first use. */
function isCanonicalRestore(
	src: string,
	w: Walk,
	h: HookSpan,
	v: Use,
	firstUseOfSpec: number,
): boolean {
	const starts = [...w.arrows, ...w.functionKws]
		.filter((p) => h.start < p && p < v.index)
		.sort((a, b) => a - b);
	const callback = starts[0];
	if (callback === undefined) return false;
	const fn = v.fnBraces.filter((b) => b > callback);
	if (fn.length > 0 && fn[fn.length - 1] !== fn[0]) return false;
	const span = w.useSpans.get(v.index);
	if (!span) return false;
	const arg = factoryArg(src, span);
	if (arg === null) return false;
	const snap = FACTORY_RE.exec(arg.replace(/\s+/g, ""))?.[1];
	if (!snap) return false;
	return w.moduleDecls.some((d) => d.word === snap && d.index < firstUseOfSpec);
}

/** True when the hook can actually restore the specifier: file scope covers
 * every use; a describe-scoped hook runs when its group completes, so its
 * group must hold every use of the specifier — a registration a later group
 * installs would survive it (OTTR-1422 send-back 2, blocker 11). */
function hookCoversAllUses(w: Walk, h: HookSpan, list: Use[]): boolean {
	const enclosing = w.groups.filter(
		(g) => g.kind === "describe" && g.start < h.start && h.end < g.end,
	);
	if (enclosing.length === 0) return true;
	const inner = enclosing.reduce((a, b) => (b.start > a.start ? b : a));
	return list.every((u) => u.index > inner.start && u.index < inner.end);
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
		const enc = w.groups.filter((g) => g.start < h.start && h.end < g.end);
		if (enc.some((g) => g.kind === "test")) return false;
		const desc = enc.filter((g) => g.kind === "describe");
		if (desc.length === 0) return true;
		const inner = desc.reduce((a, b) => (b.start > a.start ? b : a));
		return inner.runnable;
	});
	const live = usableHooks.filter(
		(h) =>
			!usableHooks.some((o) => o !== h && o.start < h.start && h.end < o.end),
	);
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
		const inHook = list
			.map((u) => ({ u, h: smallestContaining(live, u.index) }))
			.filter((p) => p.h !== null);
		const ok =
			hasRunnableTest &&
			inHook.length === 1 &&
			inHook[0]?.h !== null &&
			inHook[0] !== undefined &&
			isCanonicalRestore(src, w, inHook[0].h, inHook[0].u, first.index) &&
			hookCoversAllUses(w, inHook[0].h, list);
		if (!ok) {
			return {
				line: first.line,
				message: `mock.module( for ${JSON.stringify(spec)} has no single live afterAll/afterEach callback that re-registers the same specifier from the pre-mock snapshot (file-scope, or describe-scoped holding every use of the specifier)`,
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
			"  Fix: re-register each mocked specifier exactly once from a file-scope afterAll/afterEach callback whose factory is () => ({ ...snapshot }) with the snapshot a module-scope const declared before the specifier's first use (see src/dev.test.ts).",
		);
		return 1;
	}
	console.log(
		`mock.module restore guard: ${files.length} test file(s) scanned, no violations`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());

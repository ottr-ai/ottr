// Acceptance reach (docs/specs/server-run-gates.md): a card's turn must be able to run
// every check its acceptance names. The board refuses a prompt whose Acceptance section
// names a path under another project's checkout or task data dir, unless a server-run
// gate covers it. A leaf module (no node builtins): extension/tracker.ts imports it, and
// the extension loads standalone.

/** Each registered project with its roots: `roots[0]` is the checkout, every later root
 * is a task data dir. The order carries the meaning, so the JSON in OTTR_PROJECT_ROOTS
 * stays `[{project, roots}]`. */
export type ProjectRoots = { project: string; roots: string[] }[];

/** OTTR-850 grammar: the non-empty lines of the prompt's Acceptance section. A
 * `#`-`######` Acceptance heading or a bold `**Acceptance**` line opens the section; the
 * section ends at the next heading. A bold line's inline rest (`**Acceptance**: check`)
 * is the section's first line. */
export function acceptanceLines(prompt: string): string[] {
	const lines: string[] = [];
	let open = false;
	for (const line of prompt.split("\n")) {
		// A bold line's trimmed rest after the marker: non-empty carries the check
		// inline, empty only opens the section.
		const bold = /^\*\*acceptance\*\*:?\s*(.*)$/i.exec(line.trim());
		const boldRest = bold === null ? null : (bold[1] ?? "").trim();
		if (boldRest !== null || /^#{1,6}\s+acceptance\b/i.test(line)) {
			open = true;
			if (boldRest !== null && boldRest !== "") lines.push(boldRest);
		} else if (/^#{1,6}\s/.test(line)) {
			open = false;
		} else if (open && line.trim() !== "") {
			lines.push(line);
		}
	}
	return lines;
}

/** True when the prompt carries an Acceptance section with at least one non-empty line:
 * every filed card then names its outside check (OTTR-850). */
export function hasAcceptanceSection(prompt: string): boolean {
	return acceptanceLines(prompt).length > 0;
}

/** The roots of each registered project: the checkout, then the task data dir. */
export function projectRootsFor(
	projects: Iterable<{
		name: string;
		path: string;
		store: { tasksDir: string };
	}>,
): ProjectRoots {
	return [...projects].map((p) => ({
		project: p.name,
		roots: [p.path, p.store.tasksDir],
	}));
}

/** OTTR_PROJECT_ROOTS as the retro run env carries it; null when absent or malformed, so
 * the caller skips the check (the settle's backstop still applies it). */
export function parseProjectRoots(
	raw: string | undefined,
): ProjectRoots | null {
	if (raw === undefined || raw.trim() === "") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	const out: ProjectRoots = [];
	for (const item of parsed) {
		if (typeof item !== "object" || item === null) return null;
		const { project, roots } = item as { project?: unknown; roots?: unknown };
		if (typeof project !== "string" || !Array.isArray(roots)) return null;
		if (!roots.every((r): r is string => typeof r === "string")) return null;
		out.push({ project, roots });
	}
	return out;
}

// An absolute path token: starts with `/` at the line start or after a separator, and
// stops at whitespace, backticks, quotes, brackets, commas and semicolons. A trailing
// `.` or `:` is sentence punctuation, not part of the path.
const PATH_TOKEN = /(?<=^|[\s`'"([{<,;=:])\/[^\s`'"()[\]{}<>,;]+/g;

type RootHit = { project: string; root: string; dataDir: boolean };

/** The server-run gate (docs/specs/server-run-gates.md) that reads a foreign path. */
type CoveringGate = "sync" | "agent-data-sync" | "sync-projects";

// The absolute path with `.`, `..` and repeated or trailing slashes resolved, without
// touching the disk: `/workspace/agent-data/../ottr/AGENTS.md` names ottr's checkout,
// so the owner check must see `/workspace/ottr/AGENTS.md`.
function normalizeAbsolute(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

// The registered root that holds the path, the longest one when roots nest (a
// `<checkout>/.tasks` data dir inside its checkout); null when no root holds it.
function owningRoot(path: string, roots: ProjectRoots): RootHit | null {
	let best: RootHit | null = null;
	for (const { project, roots: list } of roots) {
		for (const [i, raw] of list.entries()) {
			if (raw.trim() === "") continue;
			const root = normalizeAbsolute(raw);
			if (root === "/") continue;
			if (path !== root && !path.startsWith(`${root}/`)) continue;
			if (best === null || root.length > best.root.length)
				best = { project, root, dataDir: i > 0 };
		}
	}
	return best;
}

// The gate on the list that reads this foreign path, or null when none does. Only an
// agent-data card has gates, and no gate reads a task data dir or runs a command in a
// checkout:
// - "sync" runs the alate checkout's sync.mjs;
// - "agent-data-sync" reads the ottr checkout's AGENTS.md;
// - "sync-projects" with a project reads one file below that project's checkout.
function coveringGate(
	path: string,
	hit: RootHit,
	target: string,
): CoveringGate | null {
	if (target !== "agent-data" || hit.dataDir) return null;
	if (hit.project === "alate")
		return path === hit.root || path === `${hit.root}/sync.mjs` ? "sync" : null;
	if (hit.project === "ottr" && path === `${hit.root}/AGENTS.md`)
		return "agent-data-sync";
	return path === hit.root ? null : "sync-projects";
}

// True when the line's words outside its path tokens name `word` whole: a project
// name inside the checked path itself never counts as naming the gate's project.
function namesWord(words: string, word: string): boolean {
	const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^A-Za-z0-9._-])${escaped}([^A-Za-z0-9._-]|$)`).test(
		words,
	);
}

// True when the line names the covering gate's call: sync_gate, the gate (for
// agent-data-sync and sync-projects) and, for sync-projects, the project. A bare
// sync_gate on a line that also runs a command elsewhere covers nothing.
function lineCovers(
	line: string,
	gate: CoveringGate,
	project: string,
): boolean {
	const words = line.replace(PATH_TOKEN, " ");
	if (!namesWord(words, "sync_gate")) return false;
	if (gate === "sync") return true;
	if (gate === "agent-data-sync")
		return (
			namesWord(words, "agent-data-sync") ||
			(namesWord(words, "sync-projects") && namesWord(words, project))
		);
	return namesWord(words, "sync-projects") && namesWord(words, project);
}

// The fix for one foreign path: the gate call that runs the check on the board, or the
// card to file in the owning project when no gate covers it.
function reachFix(hit: RootHit, gate: CoveringGate | null): string {
	const p = hit.project;
	const onLine = "on that Acceptance line: the board runs the check.";
	if (gate === null)
		return `No gate covers it: file that check as a card in project ${p} with create_task (project "${p}").`;
	if (gate === "sync") return `Name sync_gate (gate "sync") ${onLine}`;
	if (gate === "agent-data-sync")
		return `Name sync_gate with gate "agent-data-sync" ${onLine}`;
	return `Name sync_gate with gate "sync-projects" and project "${p}" ${onLine}`;
}

/** The refusal for the first acceptance path the target project's card cannot reach, or
 * null when every path is reachable. Paths compare after `.`/`..` resolution. A path is
 * foreign when another project's root holds it. A foreign path passes only when a gate
 * on the list reads it (coveringGate) and the same line names that gate's call
 * (lineCovers). The text is plain sentences; callers add their own prefix and retry
 * hint. */
export function acceptanceReachError(
	prompt: string,
	target: string,
	roots: ProjectRoots,
): string | null {
	for (const line of acceptanceLines(prompt)) {
		for (const token of line.match(PATH_TOKEN) ?? []) {
			const written = token.replace(/[.:]+$/, "");
			const path = normalizeAbsolute(written);
			const hit = owningRoot(path, roots);
			if (hit === null || hit.project === target) continue;
			const gate = coveringGate(path, hit, target);
			if (gate !== null && lineCovers(line, gate, hit.project)) continue;
			const where = hit.dataDir ? "task data dir" : "checkout";
			const shown = written === path ? path : `${written} (${path})`;
			return `The Acceptance section names ${shown}, which is in the ${where} of project ${hit.project}. The turn of a card in project ${target} cannot read that path. ${reachFix(hit, gate)}`;
		}
	}
	return null;
}

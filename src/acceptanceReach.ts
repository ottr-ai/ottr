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

// The registered root that holds the path, the longest one when roots nest (a
// `<checkout>/.tasks` data dir inside its checkout); null when no root holds it.
function owningRoot(path: string, roots: ProjectRoots): RootHit | null {
	let best: RootHit | null = null;
	for (const { project, roots: list } of roots) {
		for (const [i, raw] of list.entries()) {
			const root = raw.replace(/\/+$/, "");
			if (root === "") continue;
			if (path !== root && !path.startsWith(`${root}/`)) continue;
			if (best === null || root.length > best.root.length)
				best = { project, root, dataDir: i > 0 };
		}
	}
	return best;
}

// The fix for one foreign path: the gate that runs the check on the board, or the card
// to file in the owning project when no gate covers it.
function reachFix(path: string, hit: RootHit, target: string): string {
	const p = hit.project;
	const onLine = "on that Acceptance line: the board runs the check.";
	if (target !== "agent-data" || hit.dataDir)
		return `No gate covers it: file that check as a card in project ${p} with create_task (project "${p}").`;
	if (p === "alate") return `Name sync_gate (gate "sync") ${onLine}`;
	if (p === "ottr" && path === `${hit.root}/AGENTS.md`)
		return `Name sync_gate with gate "agent-data-sync" ${onLine}`;
	return `Name sync_gate with gate "sync-projects" and project "${p}" ${onLine}`;
}

/** The refusal for the first acceptance path the target project's card cannot reach, or
 * null when every path is reachable. A path is foreign when another project's root holds
 * it. Only a path in another project's checkout can be covered: an agent-data card
 * covers it by naming sync_gate on the same line (a gate reads checkouts). No gate reads
 * a task data dir, so such a path refuses even when the line names sync_gate. The text
 * is plain sentences; callers add their own prefix and retry hint. */
export function acceptanceReachError(
	prompt: string,
	target: string,
	roots: ProjectRoots,
): string | null {
	for (const line of acceptanceLines(prompt)) {
		const namesGate = target === "agent-data" && line.includes("sync_gate");
		for (const token of line.match(PATH_TOKEN) ?? []) {
			const path = token.replace(/[.:]+$/, "");
			const hit = owningRoot(path, roots);
			if (hit === null || hit.project === target) continue;
			if (namesGate && !hit.dataDir) continue;
			const where = hit.dataDir ? "task data dir" : "checkout";
			return `The Acceptance section names ${path}, which is in the ${where} of project ${hit.project}. The turn of a card in project ${target} cannot read that path. ${reachFix(path, hit, target)}`;
		}
	}
	return null;
}

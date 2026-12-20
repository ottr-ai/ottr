// OTTR-1475: a project's rules file that tells the merge turn to run git in the
// main checkout contradicts the merge prompt (the main checkout is root-owned by
// design, and the server fast-forwards and pushes main). Old steps of this kind
// parked AGEN-220, ALAT-298 and OTTC-111..118 on permission questions. The
// supervisor scans each project's context files and files one card per project.

/** The context files of a project's main checkout that the scan reads. */
export const RULES_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
/** A rules file above this size is refused, never read unbounded. */
export const RULES_FILE_MAX_BYTES = 1024 * 1024;

export interface MergeRuleHit {
	file: string;
	line: number; // 1-based
	command: string;
	text: string; // the line, trimmed and cut to 200 chars
}

const ANYWHERE: readonly [string, RegExp][] = [
	["git merge --ff-only", /\bgit\s+merge\s+--ff-only\b/g],
	["git worktree remove", /\bgit\s+worktree\s+remove\b/g],
	["git branch -d", /\bgit\s+branch\s+-[dD]\b/g],
];
const PUSH: [string, RegExp] = ["git push", /\bgit\s+push\b/g];
const MERGE_HEADING = /\b(merg|integrat|land)/i;
const HEADING = /^ {0,3}#{1,6}\s+(.*)$/;
const FENCE = /^ {0,3}(```|~~~)/;
// A sentence that forbids the command ("Never run git push") is not a step.
const NEGATION = /\b(never|not|don't|do not|no)\b/i;

function negated(line: string, at: number): boolean {
	const before = line.slice(0, at);
	const sentence = before.slice(before.lastIndexOf(". ") + 1);
	return NEGATION.test(sentence);
}

/** Lines of one rules file that tell an agent to run integration git commands.
 * `git push` counts only under a heading that names merge, integrate, or land. */
export function scanMergeRules(file: string, text: string): MergeRuleHit[] {
	const hits: MergeRuleHit[] = [];
	let mergeSection = false;
	let fenced = false;
	const lines = text.split(/\r?\n/);
	for (const [i, line] of lines.entries()) {
		if (FENCE.test(line)) fenced = !fenced;
		// A `# comment` inside a code block is no heading.
		const h = fenced ? null : HEADING.exec(line);
		if (h !== null) {
			mergeSection = MERGE_HEADING.test(h[1] ?? "");
			continue;
		}
		const rules = mergeSection ? [...ANYWHERE, PUSH] : ANYWHERE;
		for (const [command, re] of rules) {
			const step = [...line.matchAll(re)].some((m) => !negated(line, m.index));
			if (!step) continue;
			hits.push({
				file,
				line: i + 1,
				command,
				text: line.trim().slice(0, 200),
			});
		}
	}
	return hits;
}

/** First line of the filed card; the open-card dedupe matches on it. */
export const MERGE_RULES_HEAD =
	"Fix project rules that tell the merge turn to run git in the main checkout";

/** One line per hit; a closed card whose prompt holds this exact block blocks a refile. */
export function mergeRulesFindings(hits: readonly MergeRuleHit[]): string {
	return hits
		.map((h) => `- ${h.file}:${h.line} (${h.command}): ${h.text}`)
		.join("\n");
}

export function mergeRulesPrompt(
	project: string,
	hits: readonly MergeRuleHit[],
): string {
	return [
		MERGE_RULES_HEAD,
		"",
		`The supervisor found these lines in the ${project} main checkout's rules files. They tell an agent to run integration git commands, but the merge prompt forbids git in the main checkout: the main checkout is root-owned, and after an integrated report the server fast-forwards and pushes main. A merge turn that obeys these lines parks on a permission question.`,
		"",
		mergeRulesFindings(hits),
		"",
		"Change",
		"Remove or rewrite each step so that the merge turn rebases and verifies in its own worktree and reports integrated. When the file is a provisioned copy, change its source in the agent-data repo (projects/<project>/<path>) too, or file a card there.",
		"",
		"Acceptance",
		"- The supervisor scan of the main checkout reports none of the lines above.",
	].join("\n");
}

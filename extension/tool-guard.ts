// Loaded by startLocalRun for the board's runs without a shell and for the board check
// (docs/specs/read-guard.md). It holds two rules.
// 1. omp offers extension tools and `report_issue` besides `--tools`, so a run with a tool list
// may call only the tools of its list (OTTR-1807).
// 2. omp's read, grep and glob also take URLs, and some of them start a program that files of the worker-written worktree
// steer: git://diff runs the filter commands of the repository that `.git` names, and ssh:// dials
// the hosts of `ssh.json`. So a call may name only the schemes that read files or omp's own text.

const ALLOWED = new Set(
	"file local skill rule memory agent history attachment help omp".split(" "),
);

// grep follows a link inside a URL folder to any URL, and a worktree can hold a skill folder
// (`.codex/skills`) with a link to git://diff. read and glob do not follow such a link.
const GREP_ALLOWED = new Set(["file", "local"]);

/** The first scheme of a read, grep or glob call that is not allowed, or undefined. */
export function refusedScheme(toolName: string, input: object) {
	const allowed = toolName === "grep" ? GREP_ALLOWED : ALLOWED;
	for (const [key, value] of Object.entries(input)) {
		// grep's pattern is a regex to search for, never a place to open.
		if (toolName === "grep" && key === "pattern") continue;
		// omp takes lists, quotes and `scheme:/`, so look at every position. One letter is a drive.
		// After this check omp decodes a JSON list, and glob puts `/` between path and pattern:
		// so undo `\u003a`, and take a scheme at the end of an entry as one too.
		for (const text of [value].flat())
			for (const [, scheme] of String(text)
				.replace(/\\u([0-9a-f]{4})/gi, (_, hex) =>
					String.fromCharCode(Number.parseInt(hex, 16)),
				)
				.matchAll(/([a-z][a-z0-9+.-]+):\s*(?:[\\/;]|$)/gi))
				if (!allowed.has(scheme!.toLowerCase())) return scheme;
	}
	return undefined;
}

/** omp's memory tools run besides the list: a retro stores and reads its lessons with them.
 * A check run has its memory off (check.yml), so omp gives it none. */
const MEMORY_TOOLS = ["recall", "retain", "reflect"];

export default function (pi: {
	on(
		event: "tool_call",
		handler: (event: {
			toolName: string;
			input?: object;
		}) => { block: true; reason: string } | undefined,
	): void;
}): void {
	// The board check has a shell and no list.
	const at = process.argv.indexOf("--tools");
	const listed =
		at < 0
			? null
			: [...MEMORY_TOOLS, ...(process.argv[at + 1]?.split(",") ?? [])];
	pi.on("tool_call", ({ toolName, input }) => {
		if (listed !== null && !listed.includes(toolName))
			return { block: true, reason: `${toolName} is not a tool of this run` };
		if (!["read", "grep", "glob"].includes(toolName)) return undefined;
		const scheme = refusedScheme(toolName, input ?? {});
		return scheme === undefined
			? undefined
			: {
					block: true,
					reason: `In this run ${toolName} may not open ${scheme}:// URLs.`,
				};
	});
}

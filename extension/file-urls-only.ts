// Loaded by startLocalRun for the board's runs without a shell (OTTR-1798). omp's read, grep and
// glob also take URLs, and some of them start a program that files of the worker-written worktree
// steer: git://diff runs the filter commands of the repository that `.git` names, and ssh:// dials
// the hosts of `ssh.json`. So a call may name only the schemes that read files or omp's own text.

const ALLOWED = new Set(
	"file local skill rule memory agent history attachment help omp".split(" "),
);

/** The first scheme of a read, grep or glob call that is not allowed, or undefined. */
export function refusedScheme(toolName: string, input: object) {
	for (const [key, value] of Object.entries(input)) {
		// grep's pattern is a regex to search for, never a place to open.
		if (toolName === "grep" && key === "pattern") continue;
		// omp takes lists, quotes and `scheme:/`, so look at every position. One letter is a drive.
		for (const text of [value].flat())
			for (const [, scheme] of String(text).matchAll(
				/([a-z][a-z0-9+.-]+):[\\/]/gi,
			))
				if (!ALLOWED.has(scheme!.toLowerCase())) return scheme;
	}
	return undefined;
}

export default function (pi: {
	on(
		event: "tool_call",
		handler: (event: {
			toolName: string;
			input?: object;
		}) => { block: true; reason: string } | undefined,
	): void;
}): void {
	pi.on("tool_call", ({ toolName, input }) => {
		if (!["read", "grep", "glob"].includes(toolName)) return undefined;
		const scheme = refusedScheme(toolName, input ?? {});
		return scheme === undefined
			? undefined
			: { block: true, reason: `This run may not open ${scheme}:// URLs.` };
	});
}

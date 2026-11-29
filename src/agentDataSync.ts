// The agent-data-sync check (OTTR-492, OTTR-516, OTTR-527), shared by ottr's
// `bun run check` step (scripts/agent-data-sync.ts) and the board's
// `agent-data-sync` gate (src/syncGate.ts, docs/specs/server-run-gates.md).
// One function owns the problem lines, so the gate's record and the check's
// output never drift apart. The callers read the bytes: the script from the
// live checkouts, the gate from a commit.

/** The line the check prints when it passes. */
export const AGENT_DATA_SYNC_OK =
	"agent-data-sync: ok (checkout on main, AGENTS.md matches source)";

/** The header line above the problem list when the check fails. */
export const AGENT_DATA_SYNC_HEADER = "agent-data-sync problems:";

export interface AgentDataInputs {
	/** `git branch --show-current` of the agent-data checkout ("" when unknown). */
	branch: string;
	/** The ottr machine copy of AGENTS.md; null when it is missing. */
	machine: Uint8Array | null;
	/** The agent-data source `projects/ottr/AGENTS.md`; null when it is missing. */
	source: Uint8Array | null;
	/** Where the machine copy lives, for the problem text. */
	machinePath: string;
	/** Where the source lives, for the problem text. */
	sourcePath: string;
}

/** The check's problems, in report order; empty means the check passes. The
 *  copies are compared only when nothing else failed, as the check always did. */
export function agentDataProblems(o: AgentDataInputs): string[] {
	const problems: string[] = [];
	if (o.branch !== "main") {
		problems.push(
			`agent-data checkout is on branch "${o.branch}", not main — switch it back to main; never merge or rebase it from here (OTTR-516, OTTR-527)`,
		);
	}
	if (o.machine === null)
		problems.push(`missing AGENTS.md copy: ${o.machinePath}`);
	if (o.source === null)
		problems.push(`missing AGENTS.md copy: ${o.sourcePath}`);
	if (
		problems.length === 0 &&
		o.machine !== null &&
		o.source !== null &&
		Buffer.compare(o.machine, o.source) !== 0
	) {
		problems.push(
			`AGENTS.md differs from its agent-data source — capture the machine copy with alate's sync-projects.mjs or take the agent-data source (${o.sourcePath}) (OTTR-492)`,
		);
	}
	return problems;
}

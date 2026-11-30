// Weekly retro rule batches (docs/specs/retro-rule-batches.md): the batch key, the open
// batch lookup and the size check of the batch turn. Pure helpers; turn.ts does the writes.

import { join } from "node:path";
import { readBelow } from "./confine.ts";
import { isRetroProposalReason, RULES_FILE_LINE_LIMIT } from "./prompts.ts";
import type { Task } from "./types.ts";

const DAY_MS = 86_400_000;

/** The ISO-8601 week of `ms` in UTC, as "YYYY-Www"; the year is the ISO week-year. */
export function isoWeek(ms: number): string {
	const d = new Date(ms);
	const day = d.getUTCDay() || 7; // Monday 1 .. Sunday 7
	// The Thursday of this week decides the week-year.
	const thursday = Date.UTC(
		d.getUTCFullYear(),
		d.getUTCMonth(),
		d.getUTCDate() + 4 - day,
	);
	const year = new Date(thursday).getUTCFullYear();
	const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1;
	return `${year}-W${String(week).padStart(2, "0")}`;
}

/** True for a project rules file of the data repo: `projects/<name>/AGENTS.md`. */
export function isRulesFile(path: string): boolean {
	const m = /^projects\/([^/]+)\/AGENTS\.md$/.exec(path);
	return m !== null && m[1] !== "." && m[1] !== "..";
}

/** The line count of a text: a final newline adds no line. */
export function lineCount(text: string): number {
	if (text === "") return 0;
	const lines = text.split("\n").length;
	return text.endsWith("\n") ? lines - 1 : lines;
}

/** Larger than any rules file the check can pass; a bigger file fails the read. */
const RULES_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** The changed rules files above RULES_FILE_LINE_LIMIT in worktree `wt`. A deleted file
 * passes. `read` returns the file text, or null when the file is missing; the default
 * follows no symlink below `wt` and throws on one. */
export function oversizedRulesFiles(
	wt: string,
	paths: string[],
	read: (wt: string, path: string) => string | null = readRulesFile,
): { path: string; lines: number }[] {
	const over: { path: string; lines: number }[] = [];
	for (const path of paths) {
		if (!isRulesFile(path)) continue;
		const text = read(wt, path);
		if (text === null) continue;
		const lines = lineCount(text);
		if (lines > RULES_FILE_LINE_LIMIT) over.push({ path, lines });
	}
	return over;
}

function readRulesFile(wt: string, path: string): string | null {
	return (
		readBelow(wt, join(wt, path), RULES_FILE_MAX_BYTES)?.toString("utf8") ??
		null
	);
}

type BatchCandidate = Pick<
	Task,
	"id" | "retroBatch" | "cancelledAt" | "state" | "needsReason"
>;

/** The open batch card of the key (project, week): a held, untouched retro proposal whose
 * retroBatch matches. Null when there is none. */
export async function openBatch<T extends BatchCandidate>(
	tasks: T[],
	project: string,
	week: string,
	turnCount: (id: string) => Promise<number>,
): Promise<T | null> {
	for (const t of tasks) {
		if (
			t.retroBatch !== null &&
			t.retroBatch.project === project &&
			t.retroBatch.week === week &&
			t.cancelledAt === null &&
			t.state === "needs_you" &&
			isRetroProposalReason(t.needsReason) &&
			(await turnCount(t.id)) === 0
		)
			return t;
	}
	return null;
}

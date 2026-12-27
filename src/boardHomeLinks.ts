import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { AGENT_STATE, CONFIG_ROOTS, DATABASES } from "./mergeHome.ts";

/** The walk stops after this many entries and reports the cap. The live board
 * home's `.omp/plugins` held 30,539 entries on 2026-12-26 (plugin packages), so
 * the old 20,000 cap stopped that walk before its end (OTTR-1632). Measured on
 * a 30,600-entry tree, the walk takes about 0.15 s, so 100,000 bounds the tick
 * to well under a second. */
export const BOARD_LINK_MAX_ENTRIES = 100_000;

export interface DanglingLink {
	path: string;
	/** The link text as readlink returns it. */
	target: string;
}

function targetMissing(path: string): boolean {
	try {
		statSync(path);
		return false;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw err;
	}
}

/**
 * Every symlink under the board home paths a merge turn reads (prepareMergeHome's
 * CONFIG_ROOTS and the agent databases) whose target does not exist. The walk uses
 * lstat and never follows a link into a directory. Missing roots are fine. An entry
 * that vanishes during the walk is skipped; any other read error throws.
 */
export function danglingBoardLinks(
	boardHome: string,
	opts: { maxEntries?: number } = {},
): { links: DanglingLink[]; capped: boolean } {
	const max = opts.maxEntries ?? BOARD_LINK_MAX_ENTRIES;
	const agent = join(boardHome, ".omp", "agent");
	// The merge never copies the agent state dirs, and they hold most of the files.
	const skip = new Set(AGENT_STATE.map((name) => join(agent, name)));
	const stack = [
		...CONFIG_ROOTS.map((root) => join(boardHome, root)),
		...DATABASES.map((name) => join(agent, name)),
	].reverse();
	const seen = new Set<string>();
	const links: DanglingLink[] = [];
	let entries = 0;
	while (stack.length > 0) {
		const path = stack.pop() as string;
		if (seen.has(path) || skip.has(path)) continue;
		seen.add(path);
		if (entries >= max) return { links, capped: true };
		entries++;
		try {
			const st = lstatSync(path, { throwIfNoEntry: false });
			if (st === undefined) continue;
			if (st.isSymbolicLink()) {
				if (targetMissing(path))
					links.push({ path, target: readlinkSync(path) });
			} else if (st.isDirectory()) {
				const names = readdirSync(path).sort().reverse();
				for (const name of names) stack.push(join(path, name));
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
	return { links, capped: false };
}

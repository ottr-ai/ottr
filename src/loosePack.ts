// OTTR-1725: pack a project's loose git objects, at most once a day per project.
// The board pins gc.auto=0 and maintenance.auto=false everywhere (GIT_GC_PINS),
// because an automatic gc prunes worktree admin entries through planted links.
// Nothing packs loose objects any more, so they only grow below `.git/objects`,
// and every layout walk the board runs after a git write pays for the entries.
// This pass starts a `git maintenance run --task=loose-objects` child instead:
// that task only writes packs into `.git/objects/pack` — never gc, prune,
// pack-refs, reflogs or config — so no worktree entry can be deleted through a
// planted link. The child runs as the project's turn uid (never as root, so
// the pack files stay the uid's own), at low priority, and the pass never
// waits for it: a failure logs one line and the tick moves on.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { errmsg } from "./errmsg.ts";
import type { ProjectStore } from "./store.ts";
import { isolationEnabled, projectTurnUid } from "./turnUid.ts";
import { GIT_CONFIG_PINS, gitExe, spawnPiped } from "./worktree.ts";

/** Pack when the loose-object estimate is at least this many (the task's
 * "about 2,000"; the estimator's unit is 256). */
export const LOOSE_OBJECT_PACK_LIMIT = 2000;

/** At most one pack pass per project per day; the last-pack stamp survives a
 * restart in the project settings (`loosePackAt`). */
export const LOOSE_PACK_DAY_MS = 24 * 60 * 60 * 1000;

/** Ceiling for one pack child; agent-data's 33k-object backlog packed in 28 s. */
export const LOOSE_PACK_TIMEOUT_MS = 30 * 60 * 1000;

/** git's own fan-out sample for this estimate (gc.c too_many_loose_objects). */
const LOOSE_SAMPLE_FANOUT = "17";

/** The project slice of a supervisor entry the pass needs. */
export interface LoosePackEntry {
	name: string;
	path: string;
	store: ProjectStore;
}

/**
 * The loose objects of the repo, counted without a walk over all of them: the
 * entries of one fan-out folder, multiplied by 256 — git gc's own estimate.
 * A missing or unreadable repo reads as 0, so the pass skips it quietly.
 */
export function estimateLooseObjects(mainPath: string): number {
	let entries: string[];
	try {
		entries = readdirSync(
			join(mainPath, ".git", "objects", LOOSE_SAMPLE_FANOUT),
		);
	} catch {
		return 0;
	}
	return entries.length * 256;
}

/**
 * The exact loose-object count: the entries of the 256 fan-out folders. Pack
 * folders (`objects/pack`) and `info/` carry other names and are not read.
 * Only the once-a-day pass reads this, after a pack child ran, so the walk
 * runs at most twice a day per project, over near-empty folders.
 */
export function countLooseObjects(mainPath: string): number {
	const objects = join(mainPath, ".git", "objects");
	let total = 0;
	for (let i = 0; i < 256; i++) {
		const fanout = join(objects, i.toString(16).padStart(2, "0"));
		let entries: string[];
		try {
			entries = readdirSync(fanout);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		total += entries.length;
	}
	return total;
}

/**
 * The pack child for one project: the board's git pins (no hooks, no fsmonitor,
 * no gpg, safe.directory, and the GIT_GC_PINS pair off — GIT_CONFIG_PINS
 * carries them), the loose-objects task only, at low priority. The child env is
 * PATH, a writable TMPDIR and no global or system git config (a turn can write
 * the shared home's .gitconfig, R5-1); a local pack child needs no auth or
 * database names. Under root isolation the child drops to the project's turn
 * uid with setpriv, so every pack file stays the uid's; a native board runs it
 * as its own user. `isolated` is injectable for the tests' uid-independent
 * checks.
 */
export function loosePackCommand(
	name: string,
	isolated: boolean = isolationEnabled(),
): { argv: string[]; env: Record<string, string> } {
	const gitArgv = [
		gitExe(),
		...GIT_CONFIG_PINS,
		"maintenance",
		"run",
		"--task=loose-objects",
	];
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		TMPDIR: "/tmp",
		HOME: "/nonexistent",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	// nice is coreutils (POSIX); the pack still runs without it on a host that
	// lacks it (the prefix is best effort, never a gate).
	const lowPriority = process.platform === "win32" ? [] : ["nice", "-n", "19"];
	if (!isolated) return { argv: [...lowPriority, ...gitArgv], env };
	const ids = projectTurnUid(name);
	return {
		argv: [
			...lowPriority,
			"setpriv",
			"--reuid",
			String(ids.uid),
			"--regid",
			String(ids.gid),
			"--clear-groups",
			...gitArgv,
		],
		env,
	};
}

/** One pack child in flight per project; the pass never waits for it. */
const inflight = new Map<string, Promise<void>>();

/** Settles when every in-flight pack child finished (tests and shutdown). */
export async function settleLoosePacks(): Promise<void> {
	await Promise.allSettled([...inflight.values()]);
}

/** Free-form text as one bounded log line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** One child run; true on exit 0. A failure logs exactly one line. */
async function packRun(
	name: string,
	argv: string[],
	mainPath: string,
	env: Record<string, string>,
): Promise<boolean> {
	try {
		const r = await spawnPiped(argv, mainPath, LOOSE_PACK_TIMEOUT_MS, env);
		if (r.code === 0) return true;
		const why = oneLine(r.stderr);
		console.error(
			`project ${name}: loose-object pack failed: exit ${r.code}${why ? `: ${why}` : ""}`,
		);
		return false;
	} catch (err) {
		console.error(
			`project ${name}: loose-object pack failed: ${oneLine(errmsg(err))}`,
		);
		return false;
	}
}

/** Starts the child sequence for one project: the loose-objects task, then —
 * only when the exact recount still finds loose objects (a concurrent git
 * wrote some while the task ran; the operator's two passes converged a
 * 33k-object backlog to 146) — one more run. Never rejects. */
function startPack(name: string, mainPath: string): void {
	const { argv, env } = loosePackCommand(name);
	const run = (async () => {
		try {
			if (!(await packRun(name, argv, mainPath, env))) return;
			let remaining: number;
			try {
				remaining = countLooseObjects(mainPath);
			} catch (err) {
				console.error(
					`project ${name}: loose-object recount failed: ${oneLine(errmsg(err))}`,
				);
				return;
			}
			if (remaining > 0) await packRun(name, argv, mainPath, env);
		} catch (err) {
			console.error(
				`project ${name}: loose-object pack failed: ${oneLine(errmsg(err))}`,
			);
		}
	})();
	inflight.set(name, run);
	void run.finally(() => {
		if (inflight.get(name) === run) inflight.delete(name);
	});
}

/**
 * The supervisor's per-project pass (OTTR-1725): when the project's
 * `.git/objects` holds enough loose objects and no pack ran for this project
 * today, write the once-a-day stamp and start the pack child. The estimate is
 * one readdir, so a repo below the limit costs the tick nothing — no store
 * read, no child. Never throws into the tick; a broken store already logs
 * through the project's other passes.
 */
export async function looseObjectsPass(e: LoosePackEntry): Promise<void> {
	if (inflight.has(e.name)) return;
	if (estimateLooseObjects(e.path) < LOOSE_OBJECT_PACK_LIMIT) return;
	const now = Date.now();
	let last: number | null;
	try {
		last = (await e.store.getSettings()).loosePackAt;
	} catch {
		return;
	}
	if (last !== null && now - last < LOOSE_PACK_DAY_MS) return;
	try {
		await e.store.setSettings({ loosePackAt: now });
	} catch {
		return;
	}
	startPack(e.name, e.path);
}

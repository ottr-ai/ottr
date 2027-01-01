// OTTR-1725: pack a project's loose git objects, at most once a day per project.
// The board pins gc.auto=0 and maintenance.auto=false everywhere (GIT_GC_PINS),
// because an automatic gc prunes worktree admin entries through planted links.
// Nothing packs loose objects any more, so they only grow below `.git/objects`,
// and every layout walk the board runs after a git write pays for the entries.
// This pass starts a `git maintenance run --task=loose-objects` child instead:
// that task only writes packs into `.git/objects/pack` — never gc, prune,
// pack-refs, reflogs or config — so no worktree entry can be deleted through a
// planted link. The child runs as the project's turn uid (never as root, so
// the pack files stay the uid's own, and a link that a turn plants at the pack
// folder leads only to where this uid can write), at low priority — on Windows at normal
// priority, an accepted limit, the child is short — and the pass never waits
// for it: a failure logs one line and the tick moves on. The once-a-day gate
// is one process-local Map of the last look per project; after a server start
// each project is looked at one more time.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { errmsg } from "./errmsg.ts";
import { isolationEnabled, projectTurnUid } from "./turnUid.ts";
import { GIT_CONFIG_PINS, gitExe, spawnPiped } from "./worktree.ts";

/** Pack when the loose-object estimate is at least this many (the task's
 * "about 2,000"; the estimator's unit is 256). */
export const LOOSE_OBJECT_PACK_LIMIT = 2000;

/** At most one look per project per day; the look times live in one
 * process-local Map, so they reset at a server start. */
export const LOOSE_PACK_DAY_MS = 24 * 60 * 60 * 1000;

/** Ceiling for one pack child; agent-data's 33k-object backlog packed in 28 s. */
export const LOOSE_PACK_TIMEOUT_MS = 30 * 60 * 1000;

/** git's own fan-out sample for this estimate (gc.c too_many_loose_objects). */
const LOOSE_SAMPLE_FANOUT = "17";

/** The project slice of a supervisor entry the pass needs. */
export interface LoosePackEntry {
	name: string;
	path: string;
}

/**
 * The loose objects of the repo, counted without a walk over all of them: the
 * entries of one fan-out folder, multiplied by 256 — git gc's own estimate.
 * A repo without this folder reads as 0; any other read error throws.
 */
export function estimateLooseObjects(mainPath: string): number {
	let entries: string[];
	try {
		entries = readdirSync(
			join(mainPath, ".git", "objects", LOOSE_SAMPLE_FANOUT),
		);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw err;
	}
	return entries.length * 256;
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
		// A missing object fails the run, never a fetch from a partial clone's remote.
		GIT_NO_LAZY_FETCH: "1",
	};
	// nice is coreutils (POSIX). On Windows the child runs at normal priority:
	// an accepted limit, the child is short.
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

/** The epoch ms of each project's last look; the once-a-day gate reads it. */
const lastLook = new Map<string, number>();

/** Settles when every in-flight pack child finished (tests and shutdown). */
export async function settleLoosePacks(): Promise<void> {
	await Promise.allSettled([...inflight.values()]);
}

/** The one log line of a failure; a folder name can hold a line break too. */
function logFailure(name: string, why: string): void {
	const line = `project ${name}: loose-object pack failed: ${why}`;
	console.error(line.replace(/\s+/g, " ").trim().slice(0, 300));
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
		logFailure(name, `exit ${r.code}: ${r.stderr}`);
	} catch (err) {
		logFailure(name, errmsg(err));
	}
	return false;
}

/**
 * The child sequence for one project: the loose-objects task two times. The
 * first run packs the loose objects, the second one deletes the loose copies
 * the first left in place. Git packs at most 50,000 loose objects per run, so
 * a bigger backlog converges over the next days. Never rejects.
 */
export function runLoosePack(name: string, mainPath: string): Promise<void> {
	const { argv, env } = loosePackCommand(name);
	const run = (async () => {
		if (await packRun(name, argv, mainPath, env))
			await packRun(name, argv, mainPath, env);
	})();
	inflight.set(name, run);
	void run.finally(() => {
		if (inflight.get(name) === run) inflight.delete(name);
	});
	return run;
}

/**
 * The supervisor's per-project pass (OTTR-1725): when this project has not
 * been looked at for a day, read the one fan-out folder, and when it holds
 * enough loose objects, start the pack child. The Map check comes first, so
 * a same-day pass reads no filesystem at all. `run` is injectable for the
 * tests' child-start counts; production uses runLoosePack. Never throws into
 * the tick and never waits for the child.
 */
export function looseObjectsPass(
	e: LoosePackEntry,
	run: (name: string, mainPath: string) => Promise<void> | void = runLoosePack,
): void {
	if (inflight.has(e.name)) return;
	const now = Date.now();
	const last = lastLook.get(e.name);
	if (last !== undefined && now - last < LOOSE_PACK_DAY_MS) return;
	lastLook.set(e.name, now);
	try {
		if (estimateLooseObjects(e.path) < LOOSE_OBJECT_PACK_LIMIT) return;
	} catch (err) {
		logFailure(e.name, errmsg(err));
		return;
	}
	void run(e.name, e.path);
}

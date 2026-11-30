/**
 * Per-run limits on a worker (docs/specs/turn-resource-limits.md, OTTR-1366): a cgroup
 * v2 child for each run with a CPU cap and a process cap, the run tag every run's env
 * carries, the scratch cap, and the run-end kill of every process a run left.
 */
import {
	accessSync,
	appendFileSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { pidAlive } from "./dblock.ts";

/** How often the scratch watch sums a run's TMPDIR; the run's end samples once more. */
export const SCRATCH_POLL_MS = 5_000;

/** Every run's env carries this tag; the run cgroup has the same name. Identification
 * in logs and dumps only: no cleanup path reads it (docs/specs/turn-resource-limits.md). */
export const RUN_TAG_ENV = "OTTR_RUN_TAG";

/** The gate holds the run's first process until the daemon moved it into the run
 * cgroup and wrote one line to fd 3; only then does it exec omp. */
export const RUN_GATE_SCRIPT = `read -r _ <&3 || exit 125; exec 3<&-; exec "$0" "$@"`;

/** One run's limits; 0 turns that limit off. */
export interface RunLimits {
	/** CPUs, decimal: cpu.max quota over a 100 ms period. */
	cpuMax: number;
	/** Tasks (the kernel counts threads): pids.max. */
	pidsMax: number;
	/** Regular-file bytes of the run's TMPDIR. */
	scratchMaxBytes: number;
}

export interface RunLimitsState {
	enabled: boolean;
	reason: string | null;
	runsDir: string | null;
}

export function defaultRunLimits(cpus = availableParallelism()): RunLimits {
	return {
		cpuMax: Math.max(2, Math.floor(cpus / 2)),
		pidsMax: 4096,
		scratchMaxBytes: 8 * 1024 ** 3,
	};
}

const SIZE_UNITS: Record<string, number> = {
	"": 1,
	k: 1024,
	m: 1024 ** 2,
	g: 1024 ** 3,
	t: 1024 ** 4,
};

/** Bytes, or a number with a k/m/g/t suffix (binary units, as in `8g` or `512m`). */
export function parseByteSize(text: string): number | null {
	const m = /^(\d+(?:\.\d+)?)([kmgt]?)$/i.exec(text.trim());
	if (m === null) return null;
	const bytes = Math.floor(
		Number(m[1]) * (SIZE_UNITS[(m[2] ?? "").toLowerCase()] ?? 1),
	);
	return Number.isSafeInteger(bytes) ? bytes : null;
}

/** The run limits from the daemon env: an unset value takes the default, a value that
 * does not parse takes the default with one note for the boot log. */
export function parseRunLimits(
	env: Record<string, string | undefined>,
	cpus = availableParallelism(),
): { limits: RunLimits; notes: string[] } {
	const limits = defaultRunLimits(cpus);
	const notes: string[] = [];
	const pick = (
		name: string,
		parse: (text: string) => number | null,
		fallback: number,
		what: string,
	): number => {
		const raw = env[name];
		if (raw === undefined || raw.trim() === "") return fallback;
		const v = parse(raw);
		if (v !== null) return v;
		notes.push(
			`run limits: ${name}=${JSON.stringify(raw)} is not ${what}; using the default ${fallback}`,
		);
		return fallback;
	};
	return {
		limits: {
			cpuMax: pick(
				"OTTR_RUN_CPU_MAX",
				(t) => (/^\d+(\.\d+)?$/.test(t.trim()) ? Number(t) : null),
				limits.cpuMax,
				"a number of CPUs",
			),
			pidsMax: pick(
				"OTTR_RUN_PIDS_MAX",
				(t) => (/^\d+$/.test(t.trim()) ? Number(t) : null),
				limits.pidsMax,
				"a whole number of tasks",
			),
			scratchMaxBytes: pick(
				"OTTR_RUN_SCRATCH_MAX",
				parseByteSize,
				limits.scratchMaxBytes,
				"a byte size",
			),
		},
		notes,
	};
}

const errText = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

/** The pids a cgroup.procs file lists; empty when unreadable. */
export function readPids(path: string): number[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	return text
		.split(/\s+/)
		.filter((s) => /^\d+$/.test(s))
		.map(Number);
}

/** Kills every process of a cgroup now: `1` to cgroup.kill (kernel 5.14 and later),
 * else SIGKILL to each pid of cgroup.procs. Returns the pids it found. */
export function signalCgroup(dir: string): number[] {
	const pids = readPids(join(dir, "cgroup.procs"));
	try {
		// r+: never create the file, so a kernel without cgroup.kill takes the fallback.
		writeFileSync(join(dir, "cgroup.kill"), "1", { flag: "r+" });
	} catch {
		for (const pid of pids) {
			if (pid === process.pid || pid <= 1) continue;
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	}
	return pids;
}

/** Kills every process of a cgroup, waits up to about 1 s for it to empty, then
 * removes it (a cgroup that stays busy stays, the next boot or check takes it). */
export async function killCgroup(dir: string): Promise<number[]> {
	const pids = signalCgroup(dir);
	const deadline = Date.now() + 1000;
	while (
		readPids(join(dir, "cgroup.procs")).some(pidAlive) &&
		Date.now() < deadline
	)
		await Bun.sleep(25);
	try {
		rmdirSync(dir);
	} catch {
		// still busy, or a plain test dir with files in it
	}
	return pids;
}

/** Creates the run's cgroup under `ottr-runs/` and writes its caps. */
export function createRunCgroup(
	runsDir: string,
	name: string,
	limits: RunLimits,
): string {
	const dir = join(runsDir, name);
	mkdirSync(dir);
	try {
		if (limits.pidsMax > 0)
			writeFileSync(join(dir, "pids.max"), String(limits.pidsMax));
		if (limits.cpuMax > 0)
			// The kernel refuses a quota under 1 ms.
			writeFileSync(
				join(dir, "cpu.max"),
				`${Math.max(1000, Math.round(limits.cpuMax * 100_000))} 100000`,
			);
	} catch (err) {
		try {
			rmdirSync(dir);
		} catch {
			// a plain test dir keeps its files
		}
		throw err;
	}
	return dir;
}

/** Moves one process into a cgroup. */
export function joinCgroup(dir: string, pid: number): void {
	writeFileSync(join(dir, "cgroup.procs"), String(pid));
}

/** The `max` count of the cgroup's pids.events: how often a fork hit pids.max. */
export function pidsCapHits(dir: string): number {
	try {
		const m = /^max (\d+)$/m.exec(
			readFileSync(join(dir, "pids.events"), "utf8"),
		);
		return m ? Number(m[1]) : 0;
	} catch {
		return 0;
	}
}

/** The run cgroups a daemon of this container already booted: `ottr-runs/` with
 * the cpu and pids controllers on, writable by this process. Null otherwise. A
 * drill or a test uses it instead of bootRunCgroups, whose leftover kill would end
 * the live daemon's runs. */
export function bootedRunCgroups(
	root = "/sys/fs/cgroup",
): RunLimitsState | null {
	const runsDir = join(root, "ottr-runs");
	try {
		const on = readFileSync(join(runsDir, "cgroup.subtree_control"), "utf8");
		if (!/\bcpu\b/.test(on) || !/\bpids\b/.test(on)) return null;
		accessSync(runsDir, constants.W_OK);
	} catch {
		return null;
	}
	return { enabled: true, reason: null, runsDir };
}

/**
 * Turns run cgroups on when `root` is a writable cgroup v2 root of a private cgroup
 * namespace with the cpu and pids controllers. Moves the root's processes into
 * `ottr-daemon/` (a cgroup with controllers on may hold no processes), enables
 * `+cpu +pids` for `ottr-runs/`, and kills the cgroups an earlier daemon left there.
 * Every failed check answers off with the concrete reason.
 */
export async function bootRunCgroups(
	opts: { root?: string; selfCgroupPath?: string } = {},
): Promise<RunLimitsState> {
	const root = opts.root ?? "/sys/fs/cgroup";
	const selfPath = opts.selfCgroupPath ?? "/proc/self/cgroup";
	const off = (reason: string): RunLimitsState => ({
		enabled: false,
		reason,
		runsDir: null,
	});
	const controllersPath = join(root, "cgroup.controllers");
	if (!existsSync(controllersPath))
		return off(`${root} is not a cgroup v2 root (no cgroup.controllers)`);
	let self: string;
	try {
		self = readFileSync(selfPath, "utf8").trim();
	} catch (err) {
		return off(`cannot read ${selfPath}: ${errText(err)}`);
	}
	if (self !== "0::/")
		return off(
			`cgroup namespace is not private (${selfPath}: ${self.split("\n")[0]})`,
		);
	try {
		accessSync(join(root, "cgroup.subtree_control"), constants.W_OK);
	} catch (err) {
		return off(
			(err as NodeJS.ErrnoException).code === "EROFS"
				? `${root} is read-only`
				: `${root} is not writable (${errText(err)})`,
		);
	}
	const controllers = readFileSync(controllersPath, "utf8").trim().split(/\s+/);
	for (const c of ["cpu", "pids"])
		if (!controllers.includes(c)) return off(`controller ${c} not available`);
	try {
		const daemonDir = join(root, "ottr-daemon");
		mkdirSync(daemonDir, { recursive: true });
		enableControllers(root, daemonDir);
		const runsDir = join(root, "ottr-runs");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, "cgroup.subtree_control"), "+cpu +pids");
		for (const e of readdirSync(runsDir, { withFileTypes: true }))
			if (e.isDirectory()) await killCgroup(join(runsDir, e.name));
		return { enabled: true, reason: null, runsDir };
	} catch (err) {
		return off(`run cgroup setup failed: ${errText(err)}`);
	}
}

/** Moves the root's processes into the daemon cgroup, then enables the controllers.
 * A process the root gained between the move and the write makes the write fail
 * with EBUSY: move again, at most three rounds. */
function enableControllers(root: string, daemonDir: string): void {
	for (let round = 1; ; round++) {
		for (const pid of readPids(join(root, "cgroup.procs"))) {
			try {
				appendFileSync(join(daemonDir, "cgroup.procs"), `${pid}\n`);
			} catch (err) {
				// A process that exited since the read cannot move.
				if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
			}
		}
		try {
			writeFileSync(join(root, "cgroup.subtree_control"), "+cpu +pids");
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EBUSY" || round >= 3)
				throw err;
		}
	}
}

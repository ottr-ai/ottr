// Run cleanup drill (docs/specs/turn-resource-limits.md, OTTR-1395): on a root host,
// starts the worker daemon code path and runs the cleanup cases whose descendant
// runs as uid 65534. Prints PASS or FAIL for each case. Exit 1 on a FAIL, exit 2
// when the host cannot run the drill (not root, no setpriv, no python3).
//
// Cases:
//  1. Run cgroups off: a run whose uid-65534 descendant inherits stdout, holds a
//     file in the scratch and beats. The run ends, the stderr tail says that the
//     left-behind processes were not killed and that the scratch stays, and the
//     descendant keeps beating.
//  2. Run cgroups on: the same run. The run-end cgroup kill kills the uid-65534
//     descendant too, the cgroup empties, and the scratch goes.
//  3. Full /tmp repair with run cgroups off: a run whose uid-65534 descendant
//     binds a live Unix listener inside the scratch. After a /hostfaults repair
//     that sees /tmp 95% full, the listener still accepts a connection.
//
// Usage (repo root, compose stack up):
//   docker compose exec worker-a mkdir -p /app/scripts
//   docker compose cp scripts/drill-run-cleanup.ts worker-a:/app/scripts/
//   docker compose exec worker-a bun /app/scripts/drill-run-cleanup.ts

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunLimitsState } from "../src/runLimits.ts";
import { bootedRunCgroups, bootRunCgroups } from "../src/runLimits.ts";
import { serveWorker, WORKER_DONE } from "../src/workers.ts";

const UID = 65534;

interface Done {
	exitCode: number | null;
	stderrTail: string;
	workerNotes?: string[];
}

let failed = false;
const check = (name: string, ok: boolean, detail: string): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
	if (!ok) failed = true;
};

const preflight = (): string | null => {
	if (process.getuid?.() !== 0)
		return "the drill needs root (setpriv to 65534)";
	for (const tool of ["/usr/bin/setpriv", "/usr/bin/python3"]) {
		if (!existsSync(tool)) return `${tool} is missing`;
	}
	return null;
};

// A daemon that already booted run cgroups keeps them: a second boot would kill
// its live runs as leftovers.
const booted = bootedRunCgroups() ?? (await bootRunCgroups());
const cgroupsOn: RunLimitsState | null = booted.enabled ? booted : null;

const off: RunLimitsState = {
	enabled: false,
	reason: "drill: run cgroups off",
	runsDir: null,
};

interface WorkerServer {
	token: string;
	cwd: string;
	server: Bun.Server<never> & {
		runStarts(): number[];
		runScratches(): string[];
	};
}

const makeServer = (state: RunLimitsState): WorkerServer => {
	const token = randomBytes(16).toString("hex");
	const cwd = mkdtempSync(join(tmpdir(), "ottr-drill-cleanup-"));
	const server = serveWorker({
		port: 0,
		token,
		ompPath: "/bin/sh",
		runCgroups: state,
		runLimits: { cpuMax: 1, pidsMax: 4096, scratchMaxBytes: 0 },
		// Case 3: every /hostfaults call sees /tmp 95% full, so the repair runs.
		...(state.enabled
			? {}
			: {
					hostFaults: {
						statfs: () => ({
							freeBytes: 500 * 1024 ** 2,
							totalBytes: 10 * 1024 ** 3,
						}),
					},
				}),
	});
	return { token, cwd, server };
};

async function run(
	base: WorkerServer,
	id: string,
	script: string,
): Promise<{ lines: string[]; done: Done }> {
	const res = await fetch(`http://127.0.0.1:${base.server.port}/run`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-otwr-token": base.token },
		body: JSON.stringify({
			id,
			argv: ["-c", script],
			cwd: base.cwd,
			stdin: "",
			env: {},
		}),
		signal: AbortSignal.timeout(90_000),
	});
	if (res.status !== 200)
		throw new Error(`run ${id}: ${res.status} ${await res.text()}`);
	const lines = (await res.text()).split("\n").filter((l) => l !== "");
	const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, Done>;
	const done = last[WORKER_DONE];
	if (done === undefined) throw new Error(`run ${id}: no done sentinel`);
	return { lines, done };
}

const beatsStalled = async (beat: string): Promise<boolean> => {
	const size = statSync(beat).size;
	await Bun.sleep(700);
	return statSync(beat).size === size;
};

/** The run script: opens the scratch to the drill uid, holds a file open in it,
 * and leaves a uid-65534 descendant behind that inherits stdout and beats. */
const descendantScript = (pidFile: string, beat: string) =>
	`chmod 757 "$TMPDIR"; echo hold > "$TMPDIR/holdfile"; ` +
	`setpriv --reuid=${UID} --regid=${UID} --clear-groups /bin/sh -c ` +
	`'exec 9< "$1/holdfile"; cd "$1"; echo $$ > "$2"; i=0; while [ $i -lt 300 ]; do echo beat >> "$1/beat"; sleep 0.2; i=$((i+1)); done' ` +
	`sh "$TMPDIR" "${pidFile}" "${beat}"`;

try {
	const stop = preflight();
	if (stop !== null) {
		console.error(`cannot run the drill here: ${stop}`);
		process.exit(2);
	}

	// Cases 1 and 3 share the cgroups-off daemon; case 2 gets its own.
	const offBase = makeServer(off);
	try {
		{
			// Case 1: cgroups off, the descendant survives and the scratch stays.
			const pidFile = join(offBase.cwd, "case1.pid");
			const beat = join(offBase.cwd, "case1.beat");
			const r1 = await run(
				offBase,
				"drill-cleanup-off",
				descendantScript(pidFile, beat),
			);
			// The run's entry is gone at run end; the kept-scratch note is the
			// daemon's own record of the path.
			const scratch1 =
				/keeps the scratch dir (\S+) \(nothing proves/.exec(
					(r1.done.workerNotes ?? []).join("\n"),
				)?.[1] ?? "";
			check(
				"case 1: the run ends with exit 0",
				r1.done.exitCode === 0,
				`exit ${r1.done.exitCode}`,
			);
			check(
				"case 1: the workerNotes say the left-behind processes were not killed",
				(r1.done.workerNotes ?? []).some((l) =>
					l.includes(
						"run cgroups are off, so processes the run left behind were not killed",
					),
				),
				`workerNotes: ${JSON.stringify(r1.done.workerNotes)}`,
			);
			check(
				"case 1: the workerNotes say the scratch stays",
				(r1.done.workerNotes ?? []).some((l) =>
					l.includes(
						"run cgroups are off, so the worker keeps the scratch dir",
					),
				),
				`workerNotes: ${JSON.stringify(r1.done.workerNotes)}`,
			);
			check(
				"case 1: the scratch stays on disk",
				scratch1 !== "" && existsSync(scratch1),
				`scratch ${scratch1} is gone`,
			);
			check(
				"case 1: the uid-65534 descendant keeps beating",
				existsSync(beat) && !(await beatsStalled(beat)),
				"the descendant's beats stopped",
			);
			// The drill started the descendant; it stops it again.
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		{
			// Case 3: cgroups off, a uid-65534 Unix listener inside the scratch
			// survives a full-/tmp repair.
			const script =
				`chmod 757 "$TMPDIR"; setpriv --reuid=${UID} --regid=${UID} --clear-groups ` +
				`python3 -c 'import socket,os,time; s=socket.socket(socket.AF_UNIX); s.bind(os.path.join(os.environ["TMPDIR"],"repair.sock")); s.listen(5); time.sleep(300)' ` +
				`& wait`;
			const r3 = await run(offBase, "drill-cleanup-listener", script);
			check(
				"case 3: the run ends with exit 0",
				r3.done.exitCode === 0,
				`exit ${r3.done.exitCode}`,
			);
			const scratch3 =
				/keeps the scratch dir (\S+) \(nothing proves/.exec(
					(r3.done.workerNotes ?? []).join("\n"),
				)?.[1] ?? "";
			const sock = join(scratch3, "repair.sock");
			const repaired = await (async () => {
				const res = await fetch(
					`http://127.0.0.1:${offBase.server.port}/hostfaults`,
					{
						method: "POST",
						headers: { "x-otwr-token": offBase.token },
						signal: AbortSignal.timeout(30_000),
					},
				);
				return (await res.json()) as {
					tmp: { swept: unknown[]; usedRatioBefore: number } | null;
				};
			})();
			check(
				"case 3: the repair ran at 95% used and swept nothing",
				repaired.tmp !== null &&
					repaired.tmp.usedRatioBefore > 0.9 &&
					repaired.tmp.swept.length === 0,
				`report: ${JSON.stringify(repaired.tmp)}`,
			);
			check(
				"case 3: the scratch stays on disk",
				scratch3 !== "" && existsSync(scratch3),
				`scratch ${scratch3} is gone`,
			);
			const connects = await (async () => {
				const proc = Bun.spawnSync([
					"/usr/bin/python3",
					"-c",
					`import socket,sys\ns=socket.socket(socket.AF_UNIX)\ns.connect(sys.argv[1])\nprint("connected")`,
					sock,
				]);
				return proc.exitCode === 0;
			})();
			check(
				"case 3: the listener still accepts a connection after the repair",
				connects,
				"the socket did not connect",
			);
		}
	} finally {
		offBase.server.stop(true);
		rmSync(offBase.cwd, { recursive: true, force: true });
	}

	if (cgroupsOn === null) {
		check(
			"case 2: run cgroups on",
			false,
			"run cgroups are not writable here; run the drill in a worker container with writable cgroups",
		);
	} else {
		const onBase = makeServer(cgroupsOn);
		try {
			const pidFile = join(onBase.cwd, "case2.pid");
			const beat = join(onBase.cwd, "case2.beat");
			const r2 = await run(
				onBase,
				"drill-cleanup-on",
				descendantScript(pidFile, beat),
			);
			check(
				"case 2: the run ends with exit 0",
				r2.done.exitCode === 0,
				`exit ${r2.done.exitCode}`,
			);
			check(
				"case 2: the run-end cgroup kill killed the uid-65534 descendant",
				existsSync(beat) && (await beatsStalled(beat)),
				"the descendant's beats continue",
			);
			// No cleanup notes: the kill emptied the cgroup, so the scratch went
			// and nothing was left behind.
			check(
				"case 2: the workerNotes stay empty",
				(r2.done.workerNotes ?? []).length === 0,
				`workerNotes: ${JSON.stringify(r2.done.workerNotes)}`,
			);
		} finally {
			onBase.server.stop(true);
			rmSync(onBase.cwd, { recursive: true, force: true });
		}
	}
} catch (err) {
	check(
		"the drill ran",
		false,
		err instanceof Error ? err.message : String(err),
	);
}
process.exit(failed ? 1 : 0);

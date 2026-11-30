// Run limits drill (docs/specs/turn-resource-limits.md, docs/WORKERS.md "Run limits"):
// in a worker container with writable cgroups, starts the worker daemon code path
// (serveWorker with run cgroups) with a process cap of 32, then runs a fork bomb and a
// normal run side by side. Prints PASS or FAIL for each case. Exit 1 on a FAIL, exit 2
// when run cgroups are not writable here.
//
// Usage (repo root, compose stack up):
//   docker compose exec worker-a mkdir -p /app/scripts
//   docker compose cp scripts/drill-run-limits.ts worker-a:/app/scripts/drill-run-limits.ts
//   docker compose exec worker-a bun /app/scripts/drill-run-limits.ts

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootedRunCgroups, bootRunCgroups } from "../src/runLimits.ts";
import { serveWorker, WORKER_DONE } from "../src/workers.ts";

const PIDS_MAX = 32;

// A daemon that already booted run cgroups keeps them: a second boot would kill its
// live runs as leftovers.
const state = bootedRunCgroups() ?? (await bootRunCgroups());
if (!state.enabled) {
	console.error(`run cgroups are not writable here: ${state.reason}`);
	process.exit(2);
}

// The drill listens on 0.0.0.0 like the daemon: a random token keeps others out.
const token = randomBytes(16).toString("hex");
const cwd = mkdtempSync(join(tmpdir(), "ottr-drill-run-limits-"));
const server = serveWorker({
	port: 0,
	token,
	ompPath: "/bin/sh",
	runCgroups: state,
	runLimits: { pidsMax: PIDS_MAX, cpuMax: 1, scratchMaxBytes: 0 },
});

interface Done {
	exitCode: number | null;
	stderrTail: string;
}

async function run(
	id: string,
	script: string,
): Promise<{ lines: string[]; done: Done }> {
	const res = await fetch(`http://127.0.0.1:${server.port}/run`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-otwr-token": token },
		body: JSON.stringify({ id, argv: ["-c", script], cwd, stdin: "", env: {} }),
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

const CAP_LINE = `the run reached its process cap (pids.max=${PIDS_MAX})`;
let failed = false;
const check = (name: string, ok: boolean, detail: string): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
	if (!ok) failed = true;
};

try {
	// The bomb starts far more sleeps than the cap allows. A run without a working
	// cap would wait 30 s for its sleeps and report no cap hit.
	const [bomb, normal] = await Promise.all([
		run(
			"drill-bomb",
			`echo "tag=$OTTR_RUN_TAG"; i=0; while [ $i -lt 200 ]; do sleep 30 & i=$((i+1)); done; wait`,
		),
		run("drill-normal", "sleep 1; echo ok"),
	]);
	check(
		"the fork bomb hits its process cap",
		bomb.done.stderrTail.includes(CAP_LINE),
		`stderr tail: ${JSON.stringify(bomb.done.stderrTail.slice(-400))}`,
	);
	check(
		"the normal run beside it ends with exit 0",
		normal.done.exitCode === 0 && !normal.done.stderrTail.includes(CAP_LINE),
		`exit ${normal.done.exitCode}, stderr tail: ${JSON.stringify(normal.done.stderrTail.slice(-400))}`,
	);
	const tag = bomb.lines.find((l) => l.startsWith("tag="))?.slice(4) ?? "";
	// The run cgroup is the ownership proof: killCgroup removes it only once
	// cgroup.procs is empty, so a gone cgroup dir proves every process died.
	const cgroupGone =
		tag !== "" &&
		state.runsDir !== null &&
		!existsSync(join(state.runsDir, tag));
	check(
		"the run end killed every process of the fork bomb",
		cgroupGone,
		tag === ""
			? "the bomb printed no tag"
			: `the run cgroup ${join(state.runsDir ?? "", tag)} still exists`,
	);
} catch (err) {
	check(
		"the drill ran",
		false,
		err instanceof Error ? err.message : String(err),
	);
} finally {
	server.stop(true);
	rmSync(cwd, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

// Host-runnable acceptance for the root test gate (docs/specs/root-only-test-gate.md).
// A work container has no docker and runs as a turn uid, so the uid-0 suite run is
// proven here: on the host, as uid 0, in ottr-worker:local, against a throwaway
// clone (so the source checkout never gains root-owned node_modules).
//
// Usage (from a repo checkout on the host, with docker):
//   bun scripts/root-gate-acceptance.ts                          # suite run, green expected
//   bun scripts/root-gate-acceptance.ts --plant                  # planted root-only failure must turn it red, then green again
//   bun scripts/root-gate-acceptance.ts --repo /path/to/checkout --branch ott/...
//   bun scripts/root-gate-acceptance.ts --image ottr-worker:local --build
//
// Exit 0 = every requested run matched its expectation. The plant proof is a
// delta against the recorded baseline run: a red baseline is recorded, not
// fatal (the suite's known root-only failures are expected-failures pending
// the second-uid decision, OTTR-1107/OTTR-1461), but it must be
// machine-readable — bun's summary line and every (fail) name. The planted-red
// run must be red and name the planted test in its output — a red exit alone
// cannot tell a planted failure from a broken one. The run after removing the
// plant must not fail the plant again and must add no failure the baseline did
// not already have. Without --plant, the suite run must still be green. Each
// run's full output is kept at /tmp/ottr-root-gate-last-run.log for the
// per-test record.

import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Every docker run's full output appends here, per chunk as it arrives, so
 *  the operator can paste the per-file and per-test lines back to the board. */
const LOG_PATH = "/tmp/ottr-root-gate-last-run.log";
const SUMMARY_PATH = "/tmp/ottr-root-gate-last-run-summary.json";

/** Bun's spawnSync buffers whole streams and dies with ENOBUFS on a full
 *  suite's output; the docker run streams instead, and these two smaller
 *  children (the image build, the clone) get a raised ceiling as defense. */
const SPAWN_MAX_BUFFER = 64 * 1024 * 1024;

/** The machine-readable per-test record the ready report cites: bun's summary
 *  counts and every failed test name, extracted from the run's streamed
 *  output. Verification claims cite this record, not prose. */
export function summarizeRunOutput(output: string): {
	passed: number | null;
	failed: number | null;
	failedTests: string[];
} {
	// The counts come from bun's summary block, parsed as one unit and paired
	// by construction: a full run's output carries earlier `\d+ pass`-shaped
	// lines (the first host run read "409 pass" from one while the block said
	// 9998), and the last block in the stream is the run's own. Failure names
	// dedupe by identity without the timing suffix: bun streams each `(fail)`
	// line and repeats it in its recap block, so the raw lines double.
	const blocks = [
		...output.matchAll(
			/^ *(\d+) pass[ \t]*\n(?: *(\d+) skip[ \t]*\n)? *(\d+) fail[ \t]*\n(?: *\d+ expect\(\) calls[ \t]*\n)? *Ran \d+ tests across \d+ files?\./gm,
		),
	];
	const last = blocks.at(-1);
	const passedRaw = last?.[1];
	const failedRaw = last?.[3];
	const seen = new Set<string>();
	const failedTests: string[] = [];
	for (const match of output.matchAll(/^\(fail\) (.+)$/gm)) {
		const name = match[1] ?? "";
		const key = normalizeTestName(name);
		if (!seen.has(key)) {
			seen.add(key);
			failedTests.push(name);
		}
	}
	return {
		passed: passedRaw !== undefined ? Number(passedRaw) : null,
		failed: failedRaw !== undefined ? Number(failedRaw) : null,
		failedTests,
	};
}

/** The per-run record the script writes beside the log: what ran, how it
 *  ended, and the extracted counts and failed test names. */
export interface GateRunRecord {
	command: string;
	exitCode: number;
	passed: number | null;
	failed: number | null;
	failedTests: string[];
}

/** Strips bun's trailing timing suffix from a `(fail)` name so two runs'
 *  failures compare by identity, not by wall time. */
export function normalizeTestName(name: string): string {
	return name.replace(/\s*\[\d+(?:\.\d+)?m?s\]$/, "").trim();
}

/** A red baseline the planted cycle can delta against: bun's summary line
 *  parsed and every reported failure carries its `(fail)` name — otherwise the
 *  no-new-failures comparison would be blind to a new failure. */
export function baselineIsComparable(record: GateRunRecord): boolean {
	return record.failed !== null && record.failedTests.length === record.failed;
}

/** The failure message when the run after the plant's removal breaks the delta
 *  assertion against the recorded baseline: an unparsable summary, the plant
 *  still failing, or a failure neither adjacent run had. Null means the cycle
 *  holds even though the run may still be red on the baseline's own failures.
 *  The known root-only failure group varies run to run on the host, so the
 *  allowance is the union of the two adjacent samples of the same tree — the
 *  baseline run and, when given, the planted run without the plant itself. */
export function assessPlantGreenRun(
	baseline: GateRunRecord,
	green: GateRunRecord,
	plantName: string,
	red?: GateRunRecord | null,
): string | null {
	if (green.failed === null)
		return "the run after removing the plant produced no parsable bun summary; the no-new-failures comparison has no counts to compare";
	if (green.failedTests.length !== green.failed)
		return `the run after removing the plant reports ${green.failed} failures but only ${green.failedTests.length} names were extracted; the no-new-failures comparison would be blind to a new failure`;
	const stillFailing = green.failedTests.find((n) => n.includes(plantName));
	if (stillFailing !== undefined)
		return `the planted failure still appears in the run after removal: ${stillFailing}`;
	const known = new Set(
		[...baseline.failedTests, ...(red?.failedTests ?? [])]
			.filter((n) => !n.includes(plantName))
			.map(normalizeTestName),
	);
	const newNames = green.failedTests
		.map(normalizeTestName)
		.filter((n) => !known.has(n));
	if (newNames.length > 0)
		return `the run after removing the plant has failures neither adjacent run had: ${newNames.join("; ")}`;
	return null;
}

function fail(message: string): never {
	console.error(`FAIL ${message}`);
	process.exit(1);
}

/** Parses the documented invocations. The unknown-argument check runs AFTER
 *  the flags are consumed: the check-before-parse order rejected every
 *  documented invocation (the operator's host run died on it). Unknown args
 *  left after parsing are the only unknowns. */
export function parseGateArgs(argv: string[]):
	| {
			ok: true;
			plant: boolean;
			build: boolean;
			image: string;
			repo: string;
			branch: string | null;
	  }
	| { ok: false; error: string } {
	const args = [...argv];
	const flag = (name: string): boolean => {
		const i = args.indexOf(name);
		if (i === -1) return false;
		args.splice(i, 1);
		return true;
	};
	const value = (name: string): string | null => {
		const i = args.indexOf(name);
		if (i === -1 || i + 1 >= args.length) return null;
		const v = args[i + 1];
		args.splice(i, 2);
		return v ?? null;
	};
	const plant = flag("--plant");
	const build = flag("--build");
	const image = value("--image") ?? "ottr-worker:local";
	const repoArg = value("--repo") ?? process.cwd();
	const branch = value("--branch");
	if (args.length > 0)
		return { ok: false, error: `unknown arguments: ${args.join(" ")}` };
	return {
		ok: true,
		plant,
		build,
		image,
		repo: resolve(repoArg),
		branch,
	};
}

async function main(): Promise<void> {
	const parsed = parseGateArgs(process.argv.slice(2));
	if (!parsed.ok) fail(parsed.error);
	const { plant, build, image, repo, branch } = parsed;
	if (
		!existsSync(join(repo, "package.json")) ||
		!existsSync(join(repo, "bun.lock"))
	)
		fail(
			`${repo} does not look like the repo checkout (package.json/bun.lock missing)`,
		);

	// The gate's production environment has no database and no provider tokens, so
	// the container env stays empty: the run matches the board's server-side gate.
	// The child streams its output: Bun's spawnSync buffers the whole stream and
	// dies with ENOBUFS on a full suite's output, even under stdio:"inherit" —
	// the second host run died exactly there. Chunks append to the log file as
	// they arrive, so the per-test record is real and nothing buffers 64 MiB.
	async function dockerRun(
		clone: string,
		command: string,
	): Promise<{ code: number; output: string }> {
		appendFileSync(LOG_PATH, `\n# === docker run: ${command} ===\n`);
		const proc = Bun.spawn(
			[
				"docker",
				"run",
				"--rm",
				"--user",
				"0:0",
				"--entrypoint",
				"/bin/sh",
				"-v",
				`${clone}:/src`,
				"-w",
				"/src",
				image,
				"-c",
				command,
			],
			{
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		let output = "";
		const capture = async (
			stream: ReadableStream<Uint8Array>,
		): Promise<void> => {
			const decoder = new TextDecoder();
			for await (const chunk of stream) {
				const text = decoder.decode(chunk, { stream: true });
				output += text;
				appendFileSync(LOG_PATH, text);
			}
		};
		await Promise.all([capture(proc.stdout), capture(proc.stderr)]);
		const code = await proc.exited;
		console.log(`# full output: ${LOG_PATH}`);
		// The suite's own progress lines stay visible; the tail carries the verdicts.
		const lines = output.split("\n");
		console.log(lines.slice(-12).join("\n"));
		return { code, output };
	}

	if (build) {
		const r = spawnSync(
			"docker",
			["build", "-f", "Dockerfile.worker", "-t", image, repo],
			{
				stdio: "inherit",
				cwd: repo,
				timeout: 45 * 60 * 1000,
				maxBuffer: SPAWN_MAX_BUFFER,
			},
		);
		if (r.status !== 0) fail("docker build failed");
	}

	const INSTALL_AND_TEST =
		// A dedicated world-writable TMPDIR on the container fs: the root-only
		// fixtures drop to second uids, whose exec and temp access traverse this
		// dir — the image default /tmp has failed the drop on some hosts.
		"mkdir -p /tmp/rt && chmod 0777 /tmp/rt && export TMPDIR=/tmp/rt && " +
		// OTTR-1573: the clone is foreign-owned inside the uid-0 container, so git
		// needs the safe.directory pin; it names exactly the mounted clone (a
		// wildcard would also trust the suite's foreign-owned fixtures and defeat
		// worktree.test.ts's foreign-UID control), the same pin ci.yml's root-tests
		// job exports for the workspace checkout.
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/src && " +
		"bun install --frozen-lockfile && bun test --timeout 20000";

	// Fresh log per script invocation; the three runs (suite, plant red,
	// plant green) append to it as they stream. The summary record beside it
	// is the citable per-test evidence: counts and every failed test name.
	writeFileSync(LOG_PATH, "");
	const runs: GateRunRecord[] = [];
	const recordRun = (
		command: string,
		r: { code: number; output: string },
	): GateRunRecord => {
		const summary = summarizeRunOutput(r.output);
		const record: GateRunRecord = {
			command,
			exitCode: r.code,
			...summary,
		};
		runs.push(record);
		writeFileSync(SUMMARY_PATH, JSON.stringify({ runs }, null, 2));
		return record;
	};

	// The clone keeps the operator's clean-clone shape and keeps root-owned
	// install output out of the source checkout.
	const cloneRoot = mkdtempSync(join(tmpdir(), "ottr-root-gate-"));
	try {
		const cloneArgs = ["clone", repo, join(cloneRoot, "src")];
		if (branch !== null) cloneArgs.splice(1, 0, "--branch", branch);
		const cloned = spawnSync("git", cloneArgs, {
			stdio: "pipe",
			maxBuffer: SPAWN_MAX_BUFFER,
		});
		if (cloned.status !== 0)
			fail(`git clone failed: ${cloned.stderr?.toString() ?? ""}`);
		const clone = join(cloneRoot, "src");

		console.log(`# suite run as uid 0 in ${image}`);
		const suite = recordRun(
			INSTALL_AND_TEST,
			await dockerRun(clone, INSTALL_AND_TEST),
		);
		if (suite.exitCode !== 0 && !plant)
			fail(
				`the uid-0 suite run exited ${suite.exitCode} (${suite.passed} pass, ${suite.failed} fail; failed tests: ${suite.failedTests.join("; ") || "none extracted"})`,
			);
		if (suite.exitCode !== 0 && !baselineIsComparable(suite))
			fail(
				`the uid-0 baseline run is red but its failures are not machine-readable (exit ${suite.exitCode}, ${suite.passed} pass, ${suite.failed} fail, ${suite.failedTests.length} names extracted); the planted cycle cannot assert deltas against it`,
			);
		if (suite.exitCode === 0)
			console.log(
				`PASS the uid-0 suite run is green (${suite.passed} pass, ${suite.failed} fail)`,
			);
		else
			console.log(
				`NOTE the uid-0 suite run is red (${suite.passed} pass, ${suite.failed} fail) — recorded as the baseline; the planted cycle asserts deltas against it`,
			);

		if (plant) {
			// A planted root-only failure: the test skips for a turn uid and fails
			// only under uid 0, so the red result proves the gate runs the gated
			// tests — the exact gap this card closes.
			const plantPath = join(clone, "planted-root-only.test.ts");
			const plantName = "planted root-only failure";
			writeFileSync(
				plantPath,
				[
					'import { expect, test } from "bun:test";',
					'const isRoot = typeof process.getuid === "function" && process.getuid() === 0;',
					"const rootTest = isRoot ? test : test.skip;",
					'rootTest("planted root-only failure", () => {',
					"\texpect(1).toBe(2);",
					"});",
					"",
				].join("\n"),
			);
			let redRecord: GateRunRecord | null = null;
			try {
				console.log("# planted root-only failure must turn the run red");
				const redRaw = await dockerRun(clone, INSTALL_AND_TEST);
				redRecord = recordRun(INSTALL_AND_TEST, redRaw);
				// A red exit alone proves nothing: an install error or an unrelated
				// flake is also red. The proof is the plant's own name in the run's
				// failure output.
				if (redRaw.code === 0)
					fail("the planted root-only failure did not turn the run red");
				if (!redRaw.output.includes(plantName))
					fail(
						`the red run's output does not name the planted failure (${plantName}); it may be an unrelated failure`,
					);
				console.log("PASS the planted root-only failure turns the run red");
			} finally {
				// Remove only what this script created.
				rmSync(plantPath, { force: true });
			}
			console.log(
				"# the run after removing the plant must add no failure the baseline did not have",
			);
			const green = recordRun(
				INSTALL_AND_TEST,
				await dockerRun(clone, INSTALL_AND_TEST),
			);
			const greenProblem = assessPlantGreenRun(
				suite,
				green,
				plantName,
				redRecord,
			);
			if (greenProblem !== null) fail(greenProblem);
			console.log(
				`PASS the run after removing the plant adds no new failures versus the baseline (${green.passed} pass, ${green.failed} fail; plant absent)`,
			);
		}
	} finally {
		rmSync(cloneRoot, { recursive: true, force: true });
	}
	console.log("PASS root test gate acceptance");
}

if (import.meta.main) await main();

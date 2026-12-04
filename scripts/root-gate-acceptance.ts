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
// Exit 0 = every requested run matched its expectation. The plant proof is
// exact: the red run must name the planted test in its output — any other
// failure (an install error, an unrelated flake) fails the script, because a
// red exit alone cannot tell a planted failure from a broken one. Each run's
// full output is kept at /tmp/ottr-root-gate-last-run.log for the per-test
// record.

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
	const passMatch = /(\d+) pass/.exec(output);
	const failMatch = /(\d+) fail/.exec(output);
	const failedTests = [...output.matchAll(/^\(fail\) (.+)$/gm)].map(
		(m) => m[1] ?? "",
	);
	return {
		passed: passMatch ? Number(passMatch[1]) : null,
		failed: failMatch ? Number(failMatch[1]) : null,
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
		if (suite.exitCode !== 0)
			fail(
				`the uid-0 suite run exited ${suite.exitCode} (${suite.passed} pass, ${suite.failed} fail; failed tests: ${suite.failedTests.join("; ") || "none extracted"})`,
			);
		console.log(
			`PASS the uid-0 suite run is green (${suite.passed} pass, ${suite.failed} fail)`,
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
			try {
				console.log("# planted root-only failure must turn the run red");
				const red = await dockerRun(clone, INSTALL_AND_TEST);
				recordRun(INSTALL_AND_TEST, red);
				// A red exit alone proves nothing: an install error or an unrelated
				// flake is also red. The proof is the plant's own name in the run's
				// failure output.
				if (red.code === 0)
					fail("the planted root-only failure did not turn the run red");
				if (!red.output.includes(plantName))
					fail(
						`the red run's output does not name the planted failure (${plantName}); it may be an unrelated failure`,
					);
				console.log("PASS the planted root-only failure turns the run red");
			} finally {
				// Remove only what this script created.
				rmSync(plantPath, { force: true });
			}
			console.log("# the run is green again without the plant");
			const green = await dockerRun(clone, INSTALL_AND_TEST);
			recordRun(INSTALL_AND_TEST, green);
			if (green.code !== 0)
				fail(`the run after removing the plant exited ${green.code}`);
			console.log("PASS the run is green again without the plant");
		}
	} finally {
		rmSync(cloneRoot, { recursive: true, force: true });
	}
	console.log("PASS root test gate acceptance");
}

if (import.meta.main) await main();

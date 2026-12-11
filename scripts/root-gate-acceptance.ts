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
// Exit 0 = every requested run matched its expectation.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function fail(message: string): never {
	console.error(`FAIL ${message}`);
	process.exit(1);
}

const args = process.argv.slice(2);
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
if (args.length > 0) fail(`unknown arguments: ${args.join(" ")}`);

const plant = flag("--plant");
const build = flag("--build");
const image = value("--image") ?? "ottr-worker:local";
const repoArg = value("--repo") ?? process.cwd();
const branch = value("--branch");
const repo = resolve(repoArg);
if (
	!existsSync(join(repo, "package.json")) ||
	!existsSync(join(repo, "bun.lock"))
)
	fail(
		`${repo} does not look like the repo checkout (package.json/bun.lock missing)`,
	);

// The gate's production environment has no database and no provider tokens, so
// the container env stays empty: the run matches the board's server-side gate.
function dockerRun(clone: string, command: string): number {
	const r = spawnSync(
		"docker",
		[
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
		{ stdio: "inherit", timeout: 45 * 60 * 1000 },
	);
	if (r.error !== undefined) fail(`docker run failed: ${String(r.error)}`);
	return r.status ?? 1;
}

if (build) {
	const r = spawnSync(
		"docker",
		["build", "-f", "Dockerfile.worker", "-t", image, repo],
		{ stdio: "inherit", cwd: repo, timeout: 45 * 60 * 1000 },
	);
	if (r.status !== 0) fail("docker build failed");
}

const INSTALL_AND_TEST =
	"bun install --frozen-lockfile && bun test --timeout 20000";

// The clone keeps the operator's clean-clone shape and keeps root-owned
// install output out of the source checkout.
const cloneRoot = mkdtempSync(join(tmpdir(), "ottr-root-gate-"));
try {
	const cloneArgs = ["clone", repo, join(cloneRoot, "src")];
	if (branch !== null) cloneArgs.splice(1, 0, "--branch", branch);
	const cloned = spawnSync("git", cloneArgs, { stdio: "pipe" });
	if (cloned.status !== 0)
		fail(`git clone failed: ${cloned.stderr?.toString() ?? ""}`);
	const clone = join(cloneRoot, "src");

	console.log(`# suite run as uid 0 in ${image}`);
	const code = dockerRun(clone, INSTALL_AND_TEST);
	if (code !== 0) fail(`the uid-0 suite run exited ${code}`);
	console.log("PASS the uid-0 suite run is green");

	if (plant) {
		// A planted root-only failure: the test skips for a turn uid and fails
		// only under uid 0, so the red result proves the gate runs the gated
		// tests — the exact gap this card closes.
		const plantPath = join(clone, "planted-root-only.test.ts");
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
			const red = dockerRun(clone, INSTALL_AND_TEST);
			if (red === 0)
				fail("the planted root-only failure did not turn the run red");
			console.log("PASS the planted root-only failure turns the run red");
		} finally {
			// Remove only what this script created.
			rmSync(plantPath, { force: true });
		}
		console.log("# the run is green again without the plant");
		const green = dockerRun(clone, INSTALL_AND_TEST);
		if (green !== 0) fail(`the run after removing the plant exited ${green}`);
		console.log("PASS the run is green again without the plant");
	}
} finally {
	rmSync(cloneRoot, { recursive: true, force: true });
}
console.log("PASS root test gate acceptance");

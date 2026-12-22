/**
 * The canary turn script (docs/specs/post-roll-canary.md). A worker spawns it with bun in
 * place of omp, after every per-turn step of a real turn, under the turn's uid, HOME, cwd
 * and env. It touches each path class a real turn touches, in order, and stops at the
 * first failure: a passed step prints `canary-step <step> ok` on stdout, a failed one
 * prints one `canary-fail <step>: <error>` line on stderr and exits 1.
 *
 * Imports only `node:` modules and `bun:sqlite`, so the turn uid reads no repo
 * node_modules. The commit step loads omp's own commit helper from the installed omp
 * package, which the turn uid already reads to run omp.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The absolute path of this script: the worker spawns it with process.execPath. */
export const CANARY_SCRIPT: string = import.meta.path;

/** The steps in run order; the script stops at the first failure. */
export const CANARY_STEPS = [
	"store",
	"run",
	"sessions",
	"blobs",
	"cache",
	"commit",
	"git-status",
	"fork",
	"sync-gate",
] as const;
type CanaryStep = (typeof CANARY_STEPS)[number];

/** The `sleep 2` children the fork step starts at once: above the 256-process cap of OTTR-1225. */
export const CANARY_FORKS = 300;

/** The cap of one `canary-fail` line, prefix included. */
const MAX_FAIL_LINE = 500;

/** The sqlite busy wait of the store step: a real turn can hold the store's write lock
 * when the canary starts (2026-12-03 roll, asset-forge), and the default of 0 fails at once. */
const STORE_BUSY_TIMEOUT_MS = 5_000;

const FAIL_LINE = /^canary-fail ([\w-]+): (.*)$/;

/** The step and error of the last `canary-fail` line in a stderr tail; null without one. */
export function parseCanaryFailure(
	stderrTail: string,
): { step: string; error: string } | null {
	const lines = stderrTail.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = FAIL_LINE.exec(lines[i]?.trimEnd() ?? "");
		if (m) return { step: m[1] ?? "", error: m[2] ?? "" };
	}
	return null;
}

/** mkdir -p as omp does, then create, write and remove one probe file. */
function probe(dir: string): void {
	mkdirSync(dir, { recursive: true });
	const file = join(
		dir,
		`.ottr-canary-${process.pid}-${randomBytes(4).toString("hex")}`,
	);
	writeFileSync(file, "canary\n");
	rmSync(file);
}

/** A real write transaction that changes no data. The open first: sqlite's own open
 * error names neither the path nor the errno. */
function store(agentDir: string): void {
	const path = join(agentDir, "agent.db");
	closeSync(openSync(path, "r+"));
	try {
		const db = new Database(path, { readwrite: true, create: false });
		// bun:sqlite defaults to busy_timeout 0, so a read at once fails with SQLITE_BUSY
		// while a real turn holds the store's write lock (2026-12-03 roll, asset-forge).
		db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS}`);
		try {
			const row = db.query("PRAGMA user_version").get() as {
				user_version: number;
			};
			db.run(`PRAGMA user_version = ${Math.trunc(row.user_version)}`);
		} finally {
			db.close();
		}
	} catch (err) {
		const code = err instanceof Error && "code" in err ? `${err.code}: ` : "";
		throw new Error(`${code}${errorText(err)}, sqlite '${path}'`);
	}
}

/** Runs git in the cwd with the inherited env; returns its stderr, throws on a non-zero exit. */
function git(args: string[]): string {
	const r = spawnSync("git", args, { encoding: "utf8" });
	if (r.error) throw r.error;
	if (r.status !== 0)
		throw new Error(
			`git ${args[0]} exited ${r.status ?? r.signal}: ${r.stderr.trim()}`,
		);
	return r.stderr;
}

/** The parts of omp's selective commit helper (the eval `commit.draft()` and
 *  `draft.commit()` path) the commit step calls; no model takes part. */
interface OmpCommitHelper {
	createDraft(source: {
		cwd: string;
		journal: null;
		caller: string;
	}): Promise<{ take(target: { path: string }): string }>;
	commitSelection(
		draft: unknown,
		request: { subject: string },
		context: { journal: null; agent: { agent: string } },
	): Promise<{ sha: string }>;
}

/** omp's commit helper from the installed omp package: `omp` (or OMP_BIN) resolves to
 *  `<package>/dist/cli.js`, and the package ships its sources (scripts/eval-bridge-contract.ts
 *  finds the bundle the same way). */
async function ompCommitHelper(): Promise<OmpCommitHelper> {
	const bin = process.env.OMP_BIN?.trim() || Bun.which("omp");
	if (!bin)
		throw new Error("omp is not on PATH: its commit helper cannot load");
	const pkg = dirname(dirname(realpathSync(bin)));
	const selective = join(pkg, "src", "commit", "selective");
	const draft = await import(join(selective, "draft.ts"));
	const apply = await import(join(selective, "apply.ts"));
	return {
		createDraft: draft.createDraft,
		commitSelection: apply.commitSelection,
	};
}

// DEFAULT_COMMIT_NAME / DEFAULT_COMMIT_EMAIL of src/gitIdentity.ts; this script imports no repo module.
const DEFAULT_COMMIT_NAME = "Ottr";
const DEFAULT_COMMIT_EMAIL = "ottr@localhost";

/**
 * Pins the built-in OTTR-693 identity on process.env for each ident field the turn's git
 * leaves empty, like commitIdentityEnv in src/gitIdentity.ts: an ident env var wins, then
 * the git config, then the default. A worker mounts no board gitconfig and strips
 * GIT_CONFIG_GLOBAL, so a project without any gitconfig failed the commit step with
 * "committer identity is not configured" (2026-12-03 roll, vm-smoke). Returns true when it
 * filled at least one field.
 */
function pinCommitIdentity(): boolean {
	const fields: [env: string, key: string, fallback: string][] = [
		["GIT_AUTHOR_NAME", "user.name", DEFAULT_COMMIT_NAME],
		["GIT_AUTHOR_EMAIL", "user.email", DEFAULT_COMMIT_EMAIL],
		["GIT_COMMITTER_NAME", "user.name", DEFAULT_COMMIT_NAME],
		["GIT_COMMITTER_EMAIL", "user.email", DEFAULT_COMMIT_EMAIL],
	];
	let pinned = false;
	for (const [env, key, fallback] of fields) {
		const carried = process.env[env];
		if (carried !== undefined && carried.trim() !== "") continue;
		// The cwd is always the repo here, so any non-zero exit or empty stdout means unset.
		const r = spawnSync("git", ["config", key], { encoding: "utf8" });
		if (r.status === 0 && r.stdout.trim() !== "") continue;
		process.env[env] = fallback;
		pinned = true;
	}
	return pinned;
}

/** A commit through omp's commit helper path, the one a turn's commits take, with the
 *  turn's git env and the repo's hooks. */
async function commit(): Promise<void> {
	writeFileSync(
		".ottr-canary",
		`${process.pid} ${randomBytes(8).toString("hex")}\n`,
	);
	const helper = await ompCommitHelper();
	const draft = await helper.createDraft({
		cwd: process.cwd(),
		journal: null,
		caller: "canary",
	});
	// No change journal: nothing is attributed, so the step takes its own file.
	draft.take({ path: ".ottr-canary" });
	await helper.commitSelection(
		draft,
		{ subject: "canary" },
		{ journal: null, agent: { agent: "canary" } },
	);
}

/** git exits 0 when it cannot read the turn HOME's git config dir: only a warning shows it. */
function gitStatus(): void {
	const stderr = git(["status", "--porcelain"]);
	const bad = stderr
		.split("\n")
		.find((line) => /^(warning|fatal|error):/.test(line));
	if (bad !== undefined) throw new Error(bad);
}

/** The fork count: OTTR_CANARY_FORKS when it is a positive decimal integer, else
 * CANARY_FORKS. The override exists so tests that run every step fit the fork step under
 * a finite job process cap (the root test gate's 256 pids cap); a real canary turn leaves
 * it unset, and an invalid value falls back to the stricter default. */
export function canaryForks(env: Record<string, string | undefined>): number {
	const raw = env.OTTR_CANARY_FORKS;
	if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return CANARY_FORKS;
	const n = Number(raw);
	return Number.isSafeInteger(n) ? n : CANARY_FORKS;
}

/** canaryForks children at once; a spawn error stops the started ones. */
async function fork(): Promise<void> {
	const children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];
	const forks = canaryForks(process.env);
	try {
		for (let i = 0; i < forks; i++)
			children.push(
				Bun.spawn(["sleep", "2"], { stdio: ["ignore", "ignore", "ignore"] }),
			);
	} catch (err) {
		// No await here: under the process cap the event loop can need a thread it cannot
		// get, so main exits at once after the failure line.
		for (const child of children) child.kill("SIGKILL");
		throw new Error(`${errorText(err)} (${children.length} started)`);
	}
	const codes = await Promise.all(children.map((child) => child.exited));
	const bad = codes.findIndex((code) => code !== 0);
	if (bad >= 0) throw new Error(`sleep ${bad} exited ${codes[bad]}`);
}

/** The sync gate answers a canary grant without a sync, like the sync_gate tool calls it. */
async function syncGate(): Promise<void> {
	const base = (process.env.OTTR_BOARD_URL ?? "").trim();
	const token = (process.env.OTTR_BOARD_TOKEN ?? "").trim();
	// The literal is SYNC_GATE_PROJECT in src/syncGate.ts: this script imports no repo module.
	const res = await fetch(`${base}/api/projects/agent-data/sync-gate`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: base,
			...(token !== "" ? { "x-board-token": token } : {}),
			"x-run-token": (process.env.OTTR_RUN_TOKEN ?? "").trim(),
		},
		body: "{}",
	});
	const text = await res.text();
	let body: unknown = null;
	try {
		body = JSON.parse(text);
	} catch {
		// Not JSON: the check below fails the step with the body text.
	}
	const canary =
		typeof body === "object" &&
		body !== null &&
		"canary" in body &&
		body.canary === true;
	if (res.status !== 200 || !canary)
		throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<number> {
	// A JS-level pin on process.env cannot reach the commit helper's git children: the
	// native commit spawns git with the environ of the worker's spawn, and bun does not
	// copy process.env writes into it (getenv of a JS write returns null). So when the pin
	// fills a field, the script re-executes itself once with the pin in the child env, and
	// every child of that run inherits it from process start (2026-12-03 roll, vm-smoke).
	if (pinCommitIdentity()) {
		const again = spawnSync(
			process.execPath,
			[CANARY_SCRIPT, ...process.argv.slice(2)],
			{ env: { ...process.env }, stdio: "inherit" },
		);
		return again.status ?? 1;
	}
	const home = process.env.HOME || homedir();
	const omp = join(home, ".omp");
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(omp, "agent");
	const args = process.argv.slice(2);
	const at = args.indexOf("--session-dir");
	const sessionDir = at >= 0 ? args[at + 1] : undefined;
	const probes =
		(...dirs: (string | undefined)[]) =>
		(): void => {
			for (const dir of dirs) if (dir) probe(dir);
		};
	const steps: Record<CanaryStep, () => void | Promise<void>> = {
		store: () => store(agentDir),
		run: probes(join(omp, "run"), join(omp, "run", "daemons")),
		sessions: probes(
			join(omp, "sessions"),
			join(agentDir, "sessions"),
			sessionDir,
		),
		blobs: probes(join(agentDir, "blobs"), join(agentDir, "hindsight-outbox")),
		cache: probes(join(omp, "cache"), join(agentDir, "cache")),
		commit,
		"git-status": gitStatus,
		fork,
		"sync-gate": async () => {
			if (process.env.OTTR_PROJECT === "agent-data") await syncGate();
		},
	};
	for (const step of CANARY_STEPS) {
		try {
			await steps[step]();
		} catch (err) {
			const error = errorText(err).replace(/\s+/g, " ").trim();
			const line = `canary-fail ${step}: ${error}`;
			writeSync(2, `${line.slice(0, MAX_FAIL_LINE)}\n`);
			return 1;
		}
		writeSync(1, `canary-step ${step} ok\n`);
	}
	return 0;
}

// process.exit, not exitCode: after a fork failure the killed children still need reaping.
if (import.meta.main) void main().then((code) => process.exit(code));

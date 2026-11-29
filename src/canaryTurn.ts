/**
 * The canary turn script (docs/specs/post-roll-canary.md). A worker spawns it with bun in
 * place of omp, after every per-turn step of a real turn, under the turn's uid, HOME, cwd
 * and env. It touches each path class a real turn touches, in order, and stops at the
 * first failure: a passed step prints `canary-step <step> ok` on stdout, a failed one
 * prints one `canary-fail <step>: <error>` line on stderr and exits 1.
 *
 * Imports only `node:` modules and `bun:sqlite`: the turn uid reads no node_modules.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

function commit(): void {
	writeFileSync(
		".ottr-canary",
		`${process.pid} ${randomBytes(8).toString("hex")}\n`,
	);
	git(["add", ".ottr-canary"]);
	git(["commit", "-q", "-m", "canary"]);
}

/** git exits 0 when it cannot read the turn HOME's git config dir: only a warning shows it. */
function gitStatus(): void {
	const stderr = git(["status", "--porcelain"]);
	const bad = stderr
		.split("\n")
		.find((line) => /^(warning|fatal|error):/.test(line));
	if (bad !== undefined) throw new Error(bad);
}

/** CANARY_FORKS children at once; a spawn error stops the started ones. */
async function fork(): Promise<void> {
	const children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];
	try {
		for (let i = 0; i < CANARY_FORKS; i++)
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

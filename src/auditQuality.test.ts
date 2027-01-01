import { test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * OTTR-1591 send-back regressions for the audit launch contract (check-runtime-regression,
 * windows-bin-shim). The audit in the required check must launch each tool by package name
 * under bun's own runtime (`bunx --bun <tool>`): that is independent of the node on PATH
 * (send-back 1: knip's engines `^20.19.0 || >=22.12.0`, Node 18 has no `node:util`
 * `styleText`) and of the Unix-only extensionless `node_modules/.bin` scripts that native
 * Windows replaces with `.exe` launchers (send-back 2). The harness executes the real
 * script through /bin/sh — how shebang-honoring runners do — with a canary PATH node and
 * a recording bunx stub; every launch the audit must make goes through that stub.
 * Known limit: the /bin/sh runner is POSIX-only (small finding, follow-up card).
 */
function auditScriptOf(root: string): string {
	const raw: unknown = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	);
	if (typeof raw !== "object" || raw === null)
		throw new Error("package.json is not an object");
	const scripts = "scripts" in raw ? raw.scripts : undefined;
	if (typeof scripts !== "object" || scripts === null)
		throw new Error("package.json has no scripts object");
	const script =
		"audit:quality" in scripts ? scripts["audit:quality"] : undefined;
	if (typeof script !== "string")
		throw new Error("package.json has no audit:quality script");
	return script;
}

type AuditRun = { code: number; stderr: string; launches: string[] };

async function runAudit(root: string, script: string): Promise<AuditRun> {
	const env = mkdtempSync(join(tmpdir(), "ottr-audit-path-"));
	try {
		const bin = join(env, "bin");
		mkdirSync(bin, { recursive: true });
		const canary = join(bin, "node");
		writeFileSync(
			canary,
			'#!/bin/sh\necho "CANARY-NODE-RAN: the audit used the PATH node" >&2\nexit 3\n',
		);
		chmodSync(canary, 0o755);
		symlinkSync(process.execPath, join(bin, "bun"));
		const stub = join(bin, "bunx");
		writeFileSync(
			stub,
			'#!/bin/sh\necho "$@" >> "$OTTR_BUNX_LOG"\nexec "$OTTR_REAL_BUN" x "$@"\n',
		);
		chmodSync(stub, 0o755);
		const log = join(env, "launches.log");
		const path = [
			bin,
			join(root, "node_modules", ".bin"),
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
		].join(":");
		const proc = Bun.spawn(["/bin/sh", "-c", script], {
			cwd: root,
			env: {
				...process.env,
				PATH: path,
				HOME: env,
				XDG_CACHE_HOME: join(env, ".cache"),
				XDG_CONFIG_HOME: join(env, ".config"),
				XDG_DATA_HOME: join(env, ".local", "share"),
				OTTR_BUNX_LOG: log,
				OTTR_REAL_BUN: process.execPath,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stderr, code] = await Promise.all([
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const launches = existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter((l) => l !== "")
			: [];
		return { code, stderr, launches };
	} finally {
		rmSync(env, { recursive: true, force: true });
	}
}

function assertCleanAudit(run: AuditRun): void {
	if (run.code !== 0 || run.stderr.includes("CANARY-NODE-RAN")) {
		throw new Error(
			`audit:quality depended on the PATH node (exit ${run.code}):\n${run.stderr.slice(-1500)}`,
		);
	}
}

let shared: Promise<AuditRun> | null = null;
function auditOnce(): Promise<AuditRun> {
	const root = dirname(import.meta.dir);
	shared ??= runAudit(root, auditScriptOf(root));
	return shared;
}

test("audit:quality launches jscpd by package name under bun", async () => {
	const run = await auditOnce();
	assertCleanAudit(run);
	if (!run.launches.some((argv) => argv.startsWith("--bun jscpd"))) {
		throw new Error(
			`the audit did not launch jscpd by package name via bunx; launches seen:\n${run.launches.join("\n") || "(none)"}`,
		);
	}
}, 30_000);

test("audit:quality launches knip by package name under bun", async () => {
	const run = await auditOnce();
	assertCleanAudit(run);
	if (!run.launches.some((argv) => argv === "--bun knip")) {
		throw new Error(
			`the audit did not launch knip by package name via bunx; launches seen:\n${run.launches.join("\n") || "(none)"}`,
		);
	}
}, 30_000);

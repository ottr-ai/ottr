import { test } from "bun:test";
import {
	chmodSync,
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
 * OTTR-1591 send-back (check-runtime-regression): the audit in the required check
 * must not depend on the node that happens to be on PATH. knip's engines are
 * `^20.19.0 || >=22.12.0`; a runner that honors the `#!/usr/bin/env node` shebang
 * (npm, pnpm, a plain shell) hands knip a Node 18 and it dies at startup on the
 * missing `node:util` `styleText`. The script therefore pins both audit tools to
 * Bun's own runtime. This test executes the real script through /bin/sh — the way
 * shebang-honoring runners do — with a PATH whose only `node` is a canary standing
 * in for a broken or too-old node. Pre-pin, the canary runs and the audit fails;
 * pinned, the audit passes without touching the canary.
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

test("audit:quality runs without depending on the PATH node", async () => {
	const root = dirname(import.meta.dir);
	const script = auditScriptOf(root);

	const env = mkdtempSync(join(tmpdir(), "ottr-audit-path-"));
	try {
		// The canary node: every PATH-node version problem in one stub — it never
		// runs the tool, it reports and fails like a Node 18 without styleText.
		const bin = join(env, "bin");
		mkdirSync(bin, { recursive: true });
		const canary = join(bin, "node");
		writeFileSync(
			canary,
			'#!/bin/sh\necho "CANARY-NODE-RAN: the audit used the PATH node" >&2\nexit 3\n',
		);
		chmodSync(canary, 0o755);
		const bun = process.execPath;
		symlinkSync(bun, join(bin, "bun"));
		symlinkSync(bun, join(bin, "bunx"));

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
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stderr, code] = await Promise.all([
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0 || stderr.includes("CANARY-NODE-RAN")) {
			throw new Error(
				`audit:quality depended on the PATH node (exit ${code}):\n${stderr.slice(-1500)}`,
			);
		}
	} finally {
		rmSync(env, { recursive: true, force: true });
	}
}, 20_000);

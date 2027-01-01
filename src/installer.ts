/**
 * One installer child: pip, dpkg/apt-get, tar/unzip. runInstaller is the only spawn the
 * installer paths use; the cap value comes from installTimeoutMs() (childEnv), which the
 * callers pass so this module stays decoupled from the env module.
 */

import { platform } from "./platform/index.ts";

/** How runInstaller starts and caps one command. */
export interface InstallerRun {
	/** The command; argv[0] is a name on PATH or a path, and no shell runs it. */
	argv: string[];
	/** The error prefix: "pip", "apt" or "tools". */
	label: string;
	/** The command's words in an error text; without it the first two of `argv`. */
	name?: string;
	/** The full child environment; without it the child inherits this process's env. */
	env?: Record<string, string | undefined>;
	/** The child's working directory; without it the child inherits this process's cwd. */
	cwd?: string;
	/** When false, a non-zero exit returns stdout instead of throwing; a timeout still throws. */
	check?: boolean;
	/** The cap in ms over the process end and both output reads together; without it the run has no limit. */
	timeoutMs?: number;
}

/**
 * Starts one installer command in its own process group (detached, the way vmValidate's
 * realSpawn starts a job) and waits for the process end and both output reads under one
 * limit: Promise.race of Promise.all([stdout, stderr, exited]) against the timer, so a
 * pipe a helper keeps open past its parent's end cannot outwait the cap either. At the
 * limit the process tree dies first, because apt-get starts dpkg in a session of its own,
 * and then the group, for a helper whose parent already ended. So no helper outwaits the
 * cap, and a killed apt-get cannot leave its dpkg child holding the package database lock
 * (OTTR-1623; the next install already runs dpkg --configure -a).
 * Returns stdout; throws with the stderr tail on a non-zero exit when `check` is set.
 */
export async function runInstaller({
	argv,
	label,
	name = argv.slice(0, 2).join(" "),
	env,
	cwd,
	check = true,
	timeoutMs,
}: InstallerRun): Promise<string> {
	const p = Bun.spawn(argv, {
		env,
		cwd,
		detached: true,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	// The reads start now (a full pipe would block the child). The guard marks them
	// handled for the timeout path, where the group kill closes the pipes but nobody
	// awaits the result any more; the normal path awaits the same three promises below.
	const stdout = new Response(p.stdout).text();
	const stderr = new Response(p.stderr).text();
	Promise.all([stdout, stderr]).catch(() => {});
	const all = Promise.all([stdout, stderr, p.exited]);
	if (timeoutMs === undefined) {
		const [stdout, stderr, code] = await all;
		if (check && code !== 0) throw failed(label, name, code, stderr);
		return stdout;
	}
	const { promise: cap, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		platform.killTree(p.pid);
		killProcessGroup(p.pid);
		reject(new Error(`${label}: ${name} timed out after ${timeoutMs} ms`));
	}, timeoutMs);
	try {
		const [stdout, stderr, code] = await Promise.race([all, cap]);
		if (check && code !== 0) throw failed(label, name, code, stderr);
		return stdout;
	} finally {
		// The cap's job is done once the race decides; the timer never fires later.
		clearTimeout(timer);
	}
}

/** The non-timeout failure: label, the command's words, exit code, stderr tail. */
function failed(
	label: string,
	name: string,
	code: number,
	stderr: string,
): Error {
	return new Error(
		`${label}: ${name} failed (exit ${code}): ${stderr.trim().split("\n").slice(-3).join(" | ")}`,
	);
}

/**
 * Kills every process in the process group `pid` leads (the group a detached spawn
 * creates). Never throws: a group whose members are all gone is fine, and `pid <= 0`
 * is a no-op. Moved here from vmValidate.ts, which imports it back: the installer path
 * must not load the microVM guest module, and one definition serves both.
 */
export const killProcessGroup = (pid: number): void => {
	if (pid <= 0) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// The group is already gone.
	}
};

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessGroup, runInstaller } from "./installer.ts";

const homes: string[] = [];
afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** A /bin/sh script under a fresh temp dir; its path is the whole command. */
const script = (body: string): string => {
	const dir = mkdtempSync(join(tmpdir(), "ottr-installer-"));
	homes.push(dir);
	const file = join(dir, "cmd.sh");
	writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
};

/** True when no process of the group `pid` leads is alive any more. A bounded probe:
 *  process death and reaping are OS events outside this event loop, so there is no
 *  promise to await; the loop polls until the kill probe reports the group empty. */
const groupGone = async (pid: number): Promise<boolean> => {
	for (let i = 0; i < 50; i++) {
		try {
			process.kill(-pid, 0);
		} catch {
			return true;
		}
		await Bun.sleep(20);
	}
	return false;
};

describe("runInstaller", () => {
	// Real clock by design: the cap under test ends a real process group, and process
	// death does not run on fake timers; a 300 ms cap keeps each case well under a second.
	test("a command that ends while its child keeps the pipe open times out, and the group dies", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-installer-pid-"));
		homes.push(dir);
		const pidFile = join(dir, "pid");
		const cmd = script(`echo $$ > '${pidFile}'\nsleep 30 &\nexit 0\n`);
		await expect(
			runInstaller({ argv: [cmd], label: "installer", timeoutMs: 300 }),
		).rejects.toThrow("timed out after 300 ms");
		expect(await groupGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
	});

	test("a child that ignores SIGTERM still dies with the group at the cap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-installer-pid-"));
		homes.push(dir);
		const pidFile = join(dir, "pid");
		const cmd = script(`echo $$ > '${pidFile}'\ntrap '' TERM\nsleep 30\n`);
		await expect(
			runInstaller({ argv: [cmd], label: "installer", timeoutMs: 300 }),
		).rejects.toThrow("timed out after 300 ms");
		expect(await groupGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
	});

	// apt-get starts dpkg like this, and a kill of the group does not reach it.
	test.skipIf(process.platform !== "linux")(
		"a grandchild in a session of its own dies at the cap",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-installer-pid-"));
			homes.push(dir);
			const pidFile = join(dir, "pid");
			const cmd = script(
				`setsid sh -c 'echo $$ > "${pidFile}"; exec sleep 30' &\nwait\n`,
			);
			await expect(
				runInstaller({ argv: [cmd], label: "installer", timeoutMs: 1000 }),
			).rejects.toThrow("timed out after 1000 ms");
			expect(await groupGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		},
	);

	test("returns stdout, and the failure text keeps its shape", async () => {
		const ok = script("echo installer-ok\n");
		await expect(
			runInstaller({ argv: [ok], label: "installer", timeoutMs: 5000 }),
		).resolves.toBe("installer-ok\n");
		const fail = script("echo bad >&2\nexit 3\n");
		await expect(
			runInstaller({ argv: [fail], label: "installer", timeoutMs: 5000 }),
		).rejects.toThrow(`installer: ${fail} failed (exit 3): bad`);
		const unchecked = script("echo partial\nexit 3\n");
		await expect(
			runInstaller({
				argv: [unchecked],
				label: "installer",
				check: false,
				timeoutMs: 5000,
			}),
		).resolves.toBe("partial\n");
	});

	test("passes the env and the cwd to the child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-installer-env-"));
		homes.push(dir);
		const cmd = script('echo "$HOME|$PWD"\n');
		await expect(
			runInstaller({
				argv: [cmd],
				label: "installer",
				env: { HOME: dir },
				cwd: dir,
				timeoutMs: 5000,
			}),
		).resolves.toBe(`${dir}|${dir}\n`);
	});
});

describe("killProcessGroup", () => {
	test("ends a detached group, and never throws on a dead group or a no-op pid", async () => {
		const cmd = script("sleep 30\n");
		const p = Bun.spawn([cmd], {
			detached: true,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		killProcessGroup(p.pid);
		expect(await groupGone(p.pid)).toBe(true);
		// The group is already gone, and a no-op pid: neither may throw.
		killProcessGroup(p.pid);
		killProcessGroup(0);
	});
});

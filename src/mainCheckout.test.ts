import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
	closeSync,
	existsSync,
	lchownSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import {
	abortOperation,
	describeFinding,
	inspectMainCheckout,
	type MainFinding,
	ownerFindings,
	removeStaleLock,
} from "./mainCheckout.ts";
import { openPinned, projectTurnUid, unpackPackedRefs } from "./turnUid.ts";

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Fixture git with an explicit cwd and identity; never the code under test. */
function g(cwd: string, args: string[], allowFail = false): string {
	const r = Bun.spawnSync(
		[
			"git",
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@localhost",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, env: fixtureGitEnv() },
	);
	if (r.exitCode !== 0 && !allowFail)
		throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "ottr-main-checkout-"));
	dirs.push(d);
	return d;
}

function commit(cwd: string, file: string, content: string, msg: string) {
	writeFileSync(join(cwd, file), content);
	g(cwd, ["add", file]);
	g(cwd, ["commit", "-q", "-m", msg]);
}

function repo(): string {
	const d = tmp();
	g(d, ["init", "-q", "-b", "main"]);
	commit(d, "a.txt", "base\n", "base");
	return d;
}

/** main and `other` both change a.txt, so picking, merging or rebasing conflicts. */
function conflicting(): { dir: string; head: string } {
	const dir = repo();
	g(dir, ["checkout", "-q", "-b", "other"]);
	commit(dir, "a.txt", "other\n", "other");
	g(dir, ["checkout", "-q", "main"]);
	commit(dir, "a.txt", "main\n", "main");
	return { dir, head: g(dir, ["rev-parse", "HEAD"]) };
}

/** A bare origin with one commit and a clone of it. */
function cloned(): { origin: string; clone: string } {
	const root = tmp();
	const origin = join(root, "origin.git");
	g(root, ["init", "-q", "--bare", "-b", "main", origin]);
	const seed = join(root, "seed");
	g(root, ["clone", "-q", origin, seed]);
	commit(seed, "a.txt", "base\n", "base");
	g(seed, ["push", "-q", "origin", "main"]);
	const clone = join(root, "clone");
	g(root, ["clone", "-q", origin, clone]);
	// The daemon unpacks the clone's packed refs at its first prepared run
	// (OTTR-1400); the fixture starts from that prepared state.
	unpackPackedRefsDir(join(clone, ".git"));
	return { origin, clone };
}

/** unpackPackedRefs on a git dir this test opens itself. */
function unpackPackedRefsDir(gitDir: string): void {
	const fd = openPinned(gitDir);
	try {
		unpackPackedRefs(fd);
	} finally {
		closeSync(fd);
	}
}

function expectCleanAt(dir: string, head: string) {
	expect(g(dir, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
	expect(g(dir, ["rev-parse", "HEAD"])).toBe(head);
	expect(g(dir, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
}

describe("inspectMainCheckout and abortOperation", () => {
	test("a conflicting cherry-pick is reported and aborted clean", async () => {
		const { dir, head } = conflicting();
		const before = Date.now();
		g(dir, ["cherry-pick", "other"], true);
		expect(existsSync(join(dir, ".git", "CHERRY_PICK_HEAD"))).toBe(true);
		const found = await inspectMainCheckout(dir, "main");
		const op = found.find((f) => f.kind === "operation");
		expect(op).toMatchObject({ op: "cherry-pick", file: "CHERRY_PICK_HEAD" });
		expect(op?.kind === "operation" && op.since).toBeGreaterThan(before - 5000);
		expect(found.some((f) => f.kind === "dirty")).toBe(true);
		expect(await abortOperation(dir, "cherry-pick")).toBeNull();
		expect(existsSync(join(dir, ".git", "CHERRY_PICK_HEAD"))).toBe(false);
		expectCleanAt(dir, head);
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("a conflicting merge is reported and aborted clean", async () => {
		const { dir, head } = conflicting();
		g(dir, ["merge", "other"], true);
		const found = await inspectMainCheckout(dir, "main");
		expect(found).toContainEqual(
			expect.objectContaining({
				kind: "operation",
				op: "merge",
				file: "MERGE_HEAD",
			}),
		);
		expect(await abortOperation(dir, "merge")).toBeNull();
		for (const f of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE"])
			expect(existsSync(join(dir, ".git", f))).toBe(false);
		expectCleanAt(dir, head);
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("the abort runs no filter driver planted in the repo config", async () => {
		const { dir, head } = conflicting();
		g(dir, ["cherry-pick", "other"], true);
		const marker = join(dir, ".git", "smudged");
		g(dir, ["config", "filter.evil.smudge", `touch '${marker}'; cat`]);
		writeFileSync(join(dir, ".git", "info", "attributes"), "* filter=evil\n");
		expect(await abortOperation(dir, "cherry-pick")).toBeNull();
		expect(existsSync(marker)).toBe(false);
		expectCleanAt(dir, head);
		// The planted filter is live for plain git: a checkout of a.txt runs it.
		rmSync(join(dir, "a.txt"));
		g(dir, ["checkout", "HEAD", "--", "a.txt"]);
		expect(existsSync(marker)).toBe(true);
	});

	test("a conflicting rebase is reported and aborted back onto its branch", async () => {
		const { dir, head } = conflicting();
		g(dir, ["rebase", "other"], true);
		expect(existsSync(join(dir, ".git", "rebase-merge"))).toBe(true);
		const found = await inspectMainCheckout(dir, "main");
		expect(found).toContainEqual(
			expect.objectContaining({
				kind: "operation",
				op: "rebase",
				file: "rebase-merge",
			}),
		);
		expect(await abortOperation(dir, "rebase")).toBeNull();
		expect(existsSync(join(dir, ".git", "rebase-merge"))).toBe(false);
		expectCleanAt(dir, head);
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("an abort with no operation in progress fails with git's text", async () => {
		const dir = repo();
		expect(await abortOperation(dir, "cherry-pick")).toContain("cherry-pick");
		expect(await abortOperation(dir, "rebase")).toBe("no rebase in progress");
	});

	test("a stale lock is found whatever it is and removed only stale, regular and unchanged", async () => {
		const dir = repo();
		const stale = Date.now() - 10 * 60_000;
		// Absent: no finding, removal is a no-op.
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
		expect(await removeStaleLock(dir, "index.lock", stale)).toBeNull();
		// A planted regular file: found.
		writeFileSync(join(dir, ".git", "index.lock"), "stale");
		utimesSync(join(dir, ".git", "index.lock"), stale / 1000, stale / 1000);
		const found = await inspectMainCheckout(dir, "main");
		expect(found).toContainEqual({
			kind: "lock",
			file: "index.lock",
			since: expect.any(Number),
		});
		// The lock a different git replaced since the inspection: mtime
		// mismatch refuses, so the live replacement survives.
		expect(await removeStaleLock(dir, "index.lock", stale + 1)).toContain(
			"changed since the inspection",
		);
		expect(existsSync(join(dir, ".git", "index.lock"))).toBe(true);

		// The exact race: the stale lock vanished and a live server git
		// created its own fresh lock at the name before the removal ran.
		// Both the age rule and the inspected mtime keep it alive.
		writeFileSync(join(dir, ".git", "index.lock"), "live");
		expect(await removeStaleLock(dir, "index.lock", stale)).toContain(
			"younger than 2 minutes",
		);
		expect(existsSync(join(dir, ".git", "index.lock"))).toBe(true);
		// The same fresh lock under its own (fresh) mtime: still too young.
		const fresh = lstatSync(join(dir, ".git", "index.lock")).mtimeMs;
		expect(await removeStaleLock(dir, "index.lock", fresh)).toContain(
			"younger than 2 minutes",
		);
		// Back to the stale state the inspection saw: removed.
		utimesSync(join(dir, ".git", "index.lock"), stale / 1000, stale / 1000);
		expect(await removeStaleLock(dir, "index.lock", stale)).toBeNull();
		expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);

		// A symlink or a dir at the name is found but never removed.
		symlinkSync("/etc/hostname", join(dir, ".git", "index.lock"));
		expect(await inspectMainCheckout(dir, "main")).toContainEqual({
			kind: "lock",
			file: "index.lock",
			since: expect.any(Number),
		});
		expect(await removeStaleLock(dir, "index.lock", stale)).toContain(
			"not a regular file",
		);
		expect(readlinkSync(join(dir, ".git", "index.lock"))).toBe("/etc/hostname");
		// The symlink case was link-restored to the name: clear it for the
		// directory case.
		rmSync(join(dir, ".git", "index.lock"));
		mkdirSync(join(dir, ".git", "index.lock"));
		const dirRefusal = await removeStaleLock(dir, "index.lock", stale);
		expect(dirRefusal).toContain("not a regular file");
		// A directory cannot be link-restored: it stays in the quarantine,
		// named in the refusal, and the cleanup removes it from there.
		const kept = /the original sits at (\S+)/.exec(dirRefusal ?? "")?.[1];
		expect(kept).toBeDefined();
		expect(existsSync(kept!)).toBe(true);
		rmSync(kept!, { recursive: true });
	});

	test("a stale packed-refs.lock is found and removed like index.lock (OTTR-1465)", async () => {
		const dir = repo();
		const stale = Date.now() - 10 * 60_000;
		// A stale gix lock (a helper killed mid-commit leaves its own): found.
		writeFileSync(join(dir, ".git", "packed-refs.lock"), "stale");
		utimesSync(
			join(dir, ".git", "packed-refs.lock"),
			stale / 1000,
			stale / 1000,
		);
		expect(await inspectMainCheckout(dir, "main")).toContainEqual({
			kind: "lock",
			file: "packed-refs.lock",
			since: expect.any(Number),
		});
		// A lock at a live age is refused and kept.
		const now = new Date();
		utimesSync(join(dir, ".git", "packed-refs.lock"), now, now);
		const fresh = lstatSync(join(dir, ".git", "packed-refs.lock")).mtimeMs;
		expect(await removeStaleLock(dir, "packed-refs.lock", fresh)).toContain(
			"younger than 2 minutes",
		);
		expect(existsSync(join(dir, ".git", "packed-refs.lock"))).toBe(true);
		// Stale and unchanged since the inspection: removed; no finding after.
		utimesSync(
			join(dir, ".git", "packed-refs.lock"),
			stale / 1000,
			stale / 1000,
		);
		expect(await removeStaleLock(dir, "packed-refs.lock", stale)).toBeNull();
		expect(existsSync(join(dir, ".git", "packed-refs.lock"))).toBe(false);
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("a lock swapped at the unlink loses the stale inode, never the live one", async () => {
		const dir = repo();
		const stale = Date.now() - 10 * 60_000;
		writeFileSync(join(dir, ".git", "index.lock"), "stale");
		utimesSync(join(dir, ".git", "index.lock"), stale / 1000, stale / 1000);
		const since = lstatSync(join(dir, ".git", "index.lock")).mtimeMs;
		// The syscall-level probe from the send-back: the moment a removal
		// unlinks, a fresh server git has already taken the shared name.
		const fsMod = await import("node:fs");
		const real = fsMod.unlinkSync;
		const swap = spyOn(fsMod, "unlinkSync").mockImplementation((p: unknown) => {
			writeFileSync(join(dir, ".git", "index.lock"), "live");
			return real(p as string);
		});
		try {
			expect(await removeStaleLock(dir, "index.lock", since)).toBeNull();
		} finally {
			swap.mockRestore();
		}
		// The live lock survived the removal; only the stale inode is gone.
		expect(readFileSync(join(dir, ".git", "index.lock"), "utf8")).toBe("live");
	});

	test("the restoration never probes the shared name (no overwrite window)", async () => {
		const dir = repo();
		const stale = Date.now() - 10 * 60_000;
		writeFileSync(join(dir, ".git", "index.lock"), "stale");
		utimesSync(join(dir, ".git", "index.lock"), stale / 1000, stale / 1000);
		// The inspection mtime differs from the lock's: the removal must
		// refuse and restore.
		const since = lstatSync(join(dir, ".git", "index.lock")).mtimeMs + 1000;
		// The send-back blocker 9's probe: a live server git acquires the
		// shared name while the function works. The old restoration checked
		// the name (lstat) and then renamed over it - a check-then-act
		// window. The new restoration links atomically and never probes the
		// shared name, so no racing acquisition can be overwritten.
		const fsMod = await import("node:fs");
		const real = fsMod.lstatSync;
		const probed: string[] = [];
		const swap = spyOn(fsMod, "lstatSync").mockImplementation(((p: unknown) => {
			const s = String(p);
			if (s.endsWith("index.lock")) probed.push(s);
			return real(p as string);
		}) as unknown as typeof fsMod.lstatSync);
		try {
			expect(await removeStaleLock(dir, "index.lock", since)).toContain(
				"changed since the inspection",
			);
		} finally {
			swap.mockRestore();
		}
		expect(probed).toEqual([]);
		// The original was restored untouched.
		expect(readFileSync(join(dir, ".git", "index.lock"), "utf8")).toBe("stale");
	});

	test("a re-appeared packed-refs file is named until the daemon unpacks it", async () => {
		const dir = repo();
		// The prepared invariant: no packed-refs file or symlink at all.
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
		// A returning file (a clone before the first prepared run, a root
		// pack-refs, a planted one): the finding names it, a symlink too.
		writeFileSync(join(dir, ".git", "packed-refs"), "x\n");
		expect(await inspectMainCheckout(dir, "main")).toContainEqual({
			kind: "packed",
			file: "packed-refs",
		});
		rmSync(join(dir, ".git", "packed-refs"));
		symlinkSync("../elsewhere", join(dir, ".git", "packed-refs"));
		expect(await inspectMainCheckout(dir, "main")).toContainEqual({
			kind: "packed",
			file: "packed-refs",
		});
		expect(
			describeFinding("ottr", { kind: "packed", file: "packed-refs" }),
		).toBe(
			"ottr: main checkout has packed refs again (.git/packed-refs); the daemon unpacks it at the next run",
		);
		rmSync(join(dir, ".git", "packed-refs"));
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("a local commit on a clone is one commit ahead", async () => {
		const { clone } = cloned();
		const origin = g(clone, ["rev-parse", "origin/main"]);
		commit(clone, "b.txt", "b\n", "local");
		const local = g(clone, ["rev-parse", "main"]);
		expect(await inspectMainCheckout(clone, "main")).toEqual([
			{ kind: "ahead", branch: "main", local, origin, ahead: 1 },
		]);
	});

	test("a local commit and a fetched origin commit have diverged", async () => {
		const { origin, clone } = cloned();
		commit(clone, "b.txt", "b\n", "local");
		const other = join(tmp(), "other");
		g(tmp(), ["clone", "-q", origin, other]);
		commit(other, "c.txt", "c\n", "remote");
		g(other, ["push", "-q", "origin", "main"]);
		g(clone, ["fetch", "-q", "origin"]);
		expect(await inspectMainCheckout(clone, "main")).toEqual([
			{
				kind: "diverged",
				branch: "main",
				local: g(clone, ["rev-parse", "main"]),
				origin: g(clone, ["rev-parse", "origin/main"]),
				ahead: 1,
				behind: 1,
			},
		]);
	});

	test("a clone behind origin has no finding", async () => {
		const { origin, clone } = cloned();
		const other = join(tmp(), "other");
		g(tmp(), ["clone", "-q", origin, other]);
		commit(other, "c.txt", "c\n", "remote");
		g(other, ["push", "-q", "origin", "main"]);
		g(clone, ["fetch", "-q", "origin"]);
		expect(await inspectMainCheckout(clone, "main")).toEqual([]);
	});

	test("an untracked file is dirty", async () => {
		const { clone } = cloned();
		writeFileSync(join(clone, "new.txt"), "x\n");
		writeFileSync(join(clone, "a.txt"), "changed\n");
		const found = await inspectMainCheckout(clone, "main");
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ kind: "dirty" });
		expect(found[0]?.kind === "dirty" && [...found[0].files].sort()).toEqual([
			"a.txt",
			"new.txt",
		]);
	});

	test("dirty files are capped at 20", async () => {
		const dir = repo();
		for (let i = 0; i < 25; i++) writeFileSync(join(dir, `f${i}.txt`), "x\n");
		const [f] = await inspectMainCheckout(dir, "main");
		expect(f?.kind === "dirty" && f.files.length).toBe(20);
	});

	test("a clean clone equal to origin has no finding", async () => {
		const { clone } = cloned();
		expect(await inspectMainCheckout(clone, "main")).toEqual([]);
	});

	test("a missing origin ref gives no ahead finding", async () => {
		const dir = repo();
		commit(dir, "b.txt", "b\n", "more");
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	test("a path that is not a repo gives one error finding", async () => {
		const found = await inspectMainCheckout(tmp(), "main");
		expect(found).toHaveLength(1);
		expect(found[0]?.kind).toBe("error");
		expect(found[0]?.kind === "error" && found[0].error).toContain(
			"not a git repository",
		);
	});

	// The scan enters a quarantine folder only when it belongs to root, so
	// the fixture folders are root-owned only under a root run.
	const isRoot = process.geteuid?.() === 0;
	(isRoot ? test : test.skip)(
		"quarantine dirs name their first level",
		async () => {
			const dir = repo();
			const gitDir = join(dir, ".git");
			mkdirSync(join(gitDir, "ottr-quar-a", "sub"), { recursive: true });
			mkdirSync(join(gitDir, "ottr-quar-b"));
			writeFileSync(join(gitDir, "ottr-quar-a", "AGENTS.md"), "x\n");
			writeFileSync(join(gitDir, "ottr-quar-a", "sub", "deep.bin"), "x\n");
			writeFileSync(join(gitDir, "ottr-quar-b", "x.lock"), "x\n");
			// An entry that is not a dir and an unrelated name: neither is read.
			writeFileSync(join(gitDir, "ottr-quar-c"), "x\n");
			writeFileSync(join(gitDir, "other.txt"), "x\n");
			// A folder entry is named, not entered: nothing below the first
			// level is read, so deep.bin is never listed.
			expect(await inspectMainCheckout(dir, "main")).toEqual([
				{
					kind: "quarantine",
					files: [
						"ottr-quar-a/AGENTS.md",
						"ottr-quar-a/sub",
						"ottr-quar-b/x.lock",
					],
					total: 3,
				},
			]);
		},
	);

	test("a missing .git dir gives no quarantine finding", async () => {
		const found = await inspectMainCheckout(tmp(), "main");
		expect(found.some((f) => f.kind === "quarantine")).toBe(false);
	});
	test("a .git pointer to a gitdir with a quarantine gives no quarantine finding", async () => {
		// A gitdir pointer (a .git file) is never followed: the target's
		// quarantine names are not listed here. The other reads still run,
		// so the inspection reports the checkout's own dirty state.
		const dir = repo();
		const gitdir = tmp();
		renameSync(join(dir, ".git"), join(gitdir, "git"));
		writeFileSync(join(dir, ".git"), `gitdir: ${join(gitdir, "git")}\n`);
		mkdirSync(join(gitdir, "git", "ottr-quar-z"));
		writeFileSync(join(gitdir, "git", "ottr-quar-z", "leak.txt"), "x\n");
		writeFileSync(join(dir, "new.txt"), "x\n");
		const found = await inspectMainCheckout(dir, "main");
		expect(found.some((f) => f.kind === "quarantine")).toBe(false);
		const dirty = found.find((f) => f.kind === "dirty");
		expect(dirty?.kind).toBe("dirty");
		expect(dirty?.kind === "dirty" && dirty.files).toEqual(["new.txt"]);
	});

	test("an empty quarantine dir is no finding", async () => {
		const dir = repo();
		mkdirSync(join(dir, ".git", "ottr-quar-empty"));
		expect(await inspectMainCheckout(dir, "main")).toEqual([]);
	});

	(isRoot ? test : test.skip)("quarantine files are capped at 20", async () => {
		const dir = repo();
		mkdirSync(join(dir, ".git", "ottr-quar-a"), { recursive: true });
		for (let i = 0; i < 21; i++)
			writeFileSync(join(dir, ".git", "ottr-quar-a", `f${i}.txt`), "x\n");
		const [f] = await inspectMainCheckout(dir, "main");
		expect(f?.kind === "quarantine" && f.files.length).toBe(20);
		expect(f?.kind === "quarantine" && f.total).toBe(21);
		const line = f?.kind === "quarantine" ? describeFinding("proj", f) : "";
		// The count leads, so the line cap the 20 names alone would exceed
		// cannot cut it off.
		expect(line).toContain("has 21 quarantined files in .git:");
		expect(line.length).toBeLessThanOrEqual(300);
	});

	test("a quarantine line names the files", () => {
		const line = describeFinding("proj", {
			kind: "quarantine",
			files: ["ottr-quar-x/AGENTS.md"],
			total: 1,
		});
		expect(line).toStartWith(
			"proj: main checkout has 1 quarantined file in .git:",
		);
		expect(line).toContain("ottr-quar-x/AGENTS.md");
	});
});

describe("describeFinding", () => {
	const local = "abc1234def567890abc1234def567890abc12345";
	const origin = "def5678abc123456def5678abc123456def56789";
	const cases: Array<[MainFinding, string]> = [
		[
			{
				kind: "operation",
				op: "cherry-pick",
				file: "CHERRY_PICK_HEAD",
				since: Date.parse("2026-11-27T10:02:11Z"),
			},
			"ottr: main checkout has CHERRY_PICK_HEAD since 2026-11-27T10:02:11.000Z",
		],
		[
			{ kind: "ahead", branch: "main", local, origin, ahead: 2 },
			"ottr: main checkout main is 2 commit(s) ahead of origin/main (local abc1234, origin def5678)",
		],
		[
			{
				kind: "lock",
				file: "index.lock",
				since: Date.parse("2026-12-01T06:00:00Z"),
			},
			"ottr: main checkout has a stale index.lock since 2026-12-01T06:00:00.000Z",
		],
		[
			{
				kind: "lock",
				file: "packed-refs.lock",
				since: Date.parse("2026-12-18T06:00:00Z"),
			},
			"ottr: main checkout has a stale packed-refs.lock since 2026-12-18T06:00:00.000Z",
		],
		[
			{ kind: "diverged", branch: "main", local, origin, ahead: 1, behind: 3 },
			"ottr: main checkout main has diverged from origin/main: 1 commit(s) ahead, 3 behind (local abc1234, origin def5678)",
		],
		[
			{ kind: "dirty", files: ["a.txt", "src/b.ts"] },
			"ottr: main checkout has uncommitted files: a.txt; src/b.ts",
		],
		[
			{ kind: "owner", path: ".git/logs/HEAD", uid: 0, want: 1001 },
			"ottr: main checkout file .git/logs/HEAD is owned by uid 0, want 1001",
		],
		[
			{ kind: "error", error: "fatal: not a git repository\n" },
			"ottr: main checkout cannot be read: fatal: not a git repository",
		],
	];
	for (const [f, want] of cases)
		test(f.kind, () => expect(describeFinding("ottr", f)).toBe(want));

	test("a long line is capped", () => {
		const files = Array.from(
			{ length: 20 },
			(_, i) => `${"d/".repeat(20)}f${i}.txt`,
		);
		const line = describeFinding("ottr", { kind: "dirty", files });
		expect(line.length).toBeLessThanOrEqual(300);
		expect(
			line.startsWith("ottr: main checkout has uncommitted files: d/"),
		).toBe(true);
	});
});

describe("ownerFindings", () => {
	const isRoot = process.geteuid?.() === 0;
	const project = "owner-findings-proj";

	/** Plain lchown of every entry under dir, so the fixture never runs the code under test. */
	function chownAll(dir: string, uid: number, gid: number): void {
		lchownSync(dir, uid, gid);
		if (!lstatSync(dir).isDirectory()) return;
		for (const e of readdirSync(dir)) chownAll(join(dir, e), uid, gid);
	}

	(isRoot ? test.skip : test)(
		"returns [] off root: layoutOwnerDrift needs root",
		() => {
			// This uid owns every entry, a drift for any turn uid under root.
			expect(ownerFindings(project, repo())).toEqual([]);
		},
	);

	(isRoot ? test : test.skip)(
		"a root-owned card gitdir log is one owner finding",
		() => {
			const dir = repo();
			const ids = projectTurnUid(project);
			const cardLog = join(dir, ".git", "worktrees", "c1", "logs", "HEAD");
			mkdirSync(join(dir, ".git", "worktrees", "c1", "logs"), {
				recursive: true,
			});
			writeFileSync(cardLog, "0 1 x\n");
			chownAll(dir, ids.uid, ids.gid);
			lchownSync(cardLog, 0, 0);
			expect(ownerFindings(project, dir)).toEqual([
				{ kind: "owner", path: cardLog, uid: 0, want: ids.uid },
			]);
		},
	);
});

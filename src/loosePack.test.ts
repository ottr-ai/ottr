// OTTR-1725: the supervisor's once-a-day loose-object pack. Real-git tests:
// the child is the exact command the board spawns (loosePackCommand), and the
// ownership, drift and no-second-child checks read the repo it produced. The
// pass's run function is injectable, so the no-child tests count child starts.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import {
	estimateLooseObjects,
	LOOSE_OBJECT_PACK_LIMIT,
	type LoosePackEntry,
	looseObjectsPass,
	loosePackCommand,
	runLoosePack,
	settleLoosePacks,
} from "./loosePack.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import {
	chownTree,
	isolationEnabled,
	layoutOwnerDrift,
	projectTurnUid,
	protectMainCheckout,
	type TurnIdentity,
} from "./turnUid.ts";
import { GIT_CONFIG_PINS, setGitExeForTests } from "./worktree.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const rootTest = isRoot ? test : test.skip;
const linuxTest = process.platform === "linux" ? test : test.skip;

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Fixture git as this process's uid: explicit cwd and identity, never the
 * code under test. Like the git of every turn, it starts no gc: git reads the
 * forced objects/17 as an overfull repo, so each commit would start one in the
 * background, and its deletes race the fsck of a test. Reports instead of throwing. */
function gitRun(cwd: string, ...argv: string[]) {
	const r = Bun.spawnSync(
		[
			"git",
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@localhost",
			"-c",
			"gc.auto=0",
			"-c",
			"maintenance.auto=false",
			...argv,
		],
		{ cwd, stdout: "pipe", stderr: "pipe", env: fixtureGitEnv() },
	);
	return {
		exitCode: r.exitCode,
		stdout: r.stdout.toString(),
		stderr: r.stderr.toString(),
	};
}

/** gitRun that throws on a failure and returns the trimmed stdout. */
function fixtureGit(cwd: string, ...argv: string[]): string {
	const r = gitRun(cwd, ...argv);
	if (r.exitCode !== 0)
		throw new Error(`git ${argv.join(" ")} failed: ${r.stderr}`);
	return r.stdout.trim();
}

/** One valid loose blob below `.git/objects`; `prefix` keeps the sha1 only
 * when it starts with it (the estimate's sample fan-out must be non-empty
 * for the trigger to be deterministic). */
function looseObject(main: string, seed: string, prefix?: string): string {
	for (let i = 0; ; i++) {
		const body = Buffer.from(i === 0 ? seed : `${seed} ${i}`);
		const full = Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]);
		const sha = createHash("sha1").update(full).digest("hex");
		if (prefix === undefined || sha.startsWith(prefix)) {
			// git's loose layout: the fan-out dir holds the first two hex
			// digits, the file name the remaining 38.
			const dir = join(main, ".git", "objects", sha.slice(0, 2));
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, sha.slice(2)), deflateSync(full));
			return sha;
		}
	}
}

/** The loose-object files of the repo, counted by the test alone. */
function looseFiles(main: string): number {
	const objects = join(main, ".git", "objects");
	let total = 0;
	for (let i = 0; i < 256; i++) {
		let entries: string[];
		try {
			entries = readdirSync(join(objects, i.toString(16).padStart(2, "0")));
		} catch {
			continue; // absent fan-out dir
		}
		total += entries.length;
	}
	return total;
}

/** All object ids of the repo, loose and packed, sorted. */
function objectIds(main: string): string[] {
	return fixtureGit(
		main,
		"cat-file",
		"--batch-all-objects",
		"--batch-check=%(objectname)",
	)
		.split("\n")
		.filter(Boolean)
		.sort();
}

function packFiles(main: string): number {
	const dir = join(main, ".git", "objects", "pack");
	if (!existsSync(dir)) return 0;
	return readdirSync(dir).length;
}

/** Every entry below `.git/objects/pack` carries `uid`. */
function expectPackOwner(main: string, uid: number): void {
	const dir = join(main, ".git", "objects", "pack");
	expect(existsSync(dir)).toBe(true);
	for (const name of readdirSync(dir))
		expect(statSync(join(dir, name)).uid).toBe(uid);
}

interface PackFixture {
	main: string;
	/** The project's turn uid; the child runs as it under root isolation. */
	ids: TurnIdentity;
	/** The object ids before any pack ran, sorted. */
	before: string[];
	entry(): LoosePackEntry;
}

/** A real repo with `random` loose objects plus `forced` whose sha1 starts
 * with "17" (the estimate's sample fan-out), so the ≥8-entries trigger holds
 * deterministically; one initial commit so worktrees attach. The fixture dir
 * is world-traversable, so a dropped uid reaches it on the root runner. */
function packFixture(
	name: string,
	random: number,
	forced: number,
): PackFixture {
	const dir = uidFixtureDir(`ottr-loosepack-${name}-`);
	dirs.push(dir);
	const main = join(dir, "repo");
	mkdirSync(main);
	fixtureGit(main, "init", "-b", "main");
	writeFileSync(join(main, "f.txt"), "x\n");
	fixtureGit(main, "add", "f.txt");
	fixtureGit(main, "commit", "-m", "init", "--quiet");
	for (let i = 0; i < random; i++)
		looseObject(main, `loose ${name} ${i} ${Math.random()}`);
	for (let i = 0; i < forced; i++)
		looseObject(main, `forced ${name} ${i} ${Math.random()}`, "17");
	const ids = projectTurnUid(`loose-${name}`);
	// Under root isolation the layout gives `.git/objects` to the uid (the
	// turn writes objects); without that the dropped child could not write
	// its packs, and a guest-root gate run would fail every child pass.
	if (isolationEnabled()) chownTree(join(main, ".git", "objects"), ids);
	return {
		main,
		ids,
		before: objectIds(main),
		entry: () => ({ name: `loose-${name}`, path: main }),
	};
}

describe("loose-object pack", () => {
	linuxTest("a repo below the limit starts no child", () => {
		const f = packFixture("small", 100, 0);
		// 100 objects spread over 256 fan-outs cannot reach the estimate's
		// unit of 256 per sample entry beyond the limit.
		expect(estimateLooseObjects(f.main)).toBeLessThan(LOOSE_OBJECT_PACK_LIMIT);
		let starts = 0;
		looseObjectsPass(f.entry(), () => {
			starts++;
		});
		expect(starts).toBe(0);
		expect(packFiles(f.main)).toBe(0);
		expect(looseFiles(f.main)).toBe(103);
	});

	linuxTest("a missing repo reads as no loose objects", () => {
		const empty = uidFixtureDir("ottr-loosepack-empty-");
		dirs.push(empty);
		expect(estimateLooseObjects(empty)).toBe(0);
	});

	linuxTest(
		"a repo over the limit packs to zero loose objects, same object ids, fsck clean",
		async () => {
			const f = packFixture("core", 2100, 600);
			expect(estimateLooseObjects(f.main)).toBeGreaterThanOrEqual(
				LOOSE_OBJECT_PACK_LIMIT,
			);
			looseObjectsPass(f.entry());
			await settleLoosePacks();
			expect(looseFiles(f.main)).toBe(0);
			expect(packFiles(f.main)).toBeGreaterThan(0);
			expect(objectIds(f.main)).toEqual(f.before);
			const fsck = gitRun(f.main, "fsck");
			expect(fsck.exitCode, fsck.stderr).toBe(0);
			// Off root the board's own user runs the child; the same
			// assertion core serves the root-gated ownership test below.
			expectPackOwner(
				f.main,
				isolationEnabled() ? f.ids.uid : (process.getuid?.() ?? 0),
			);
		},
	);

	linuxTest("a second pass on the same day starts no child", async () => {
		const f = packFixture("daily", 2100, 600);
		let starts = 0;
		const counting = (name: string, mainPath: string) => {
			starts++;
			return runLoosePack(name, mainPath);
		};
		looseObjectsPass(f.entry(), counting);
		await settleLoosePacks();
		expect(starts).toBe(1);
		expect(looseFiles(f.main)).toBe(0);
		const packs = packFiles(f.main);
		// Over the limit again, minutes later: the day gate holds.
		for (let i = 0; i < 2100; i++)
			looseObject(f.main, `again ${i} ${Math.random()}`);
		for (let i = 0; i < 600; i++)
			looseObject(f.main, `again17 ${i} ${Math.random()}`, "17");
		expect(estimateLooseObjects(f.main)).toBeGreaterThanOrEqual(
			LOOSE_OBJECT_PACK_LIMIT,
		);
		looseObjectsPass(f.entry(), counting);
		await settleLoosePacks();
		expect(starts).toBe(1);
		expect(packFiles(f.main)).toBe(packs);
		expect(looseFiles(f.main)).toBeGreaterThan(0);
	});

	linuxTest(
		"a git command that runs at the same time in a worktree does not fail",
		async () => {
			const f = packFixture("conc", 2100, 600);
			const wt = join(f.main, ".worktrees", "c1");
			fixtureGit(f.main, "worktree", "add", "-b", "ott/c1", wt);
			// The child starts in the pass call; the worktree commands run
			// while its promise is still open.
			const children: Promise<void>[] = [];
			looseObjectsPass(f.entry(), (name, mainPath) => {
				children.push(runLoosePack(name, mainPath));
			});
			const failures: string[] = [];
			for (let i = 0; i < 12; i++) {
				writeFileSync(join(wt, `c${i}.txt`), `${i}\n`);
				const add = gitRun(wt, "add", `c${i}.txt`);
				const commit = gitRun(wt, "commit", "-m", `c${i}`, "--quiet");
				if (add.exitCode !== 0) failures.push(`add ${i}: ${add.stderr}`);
				if (commit.exitCode !== 0)
					failures.push(`commit ${i}: ${commit.stderr}`);
			}
			await Promise.all(children);
			expect(failures).toEqual([]);
			expect(children).toHaveLength(1);
			expect(packFiles(f.main)).toBeGreaterThan(0);
			const fsck = gitRun(f.main, "fsck");
			expect(fsck.exitCode, fsck.stderr).toBe(0);
		},
	);

	linuxTest(
		"a failed child logs exactly one physical line with its reason",
		async () => {
			const f = packFixture("fail", 2100, 600);
			const stub = join(dirname(f.main), "stub-git");
			writeFileSync(
				stub,
				"#!/bin/sh\necho 'simulated pack failure' >&2\necho 'second stderr line' >&2\nexit 3\n",
			);
			chmodSync(stub, 0o755);
			const orig = console.error;
			const lines: string[] = [];
			console.error = (...a: unknown[]) => lines.push(a.join(" "));
			try {
				setGitExeForTests(stub);
				looseObjectsPass(f.entry());
				await settleLoosePacks();
			} finally {
				setGitExeForTests(null);
				console.error = orig;
			}
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("simulated pack failure");
			// One physical line: the logged reason holds no line break.
			expect(lines[0]).not.toContain("\n");
			// The failed child packed nothing and started no second child.
			expect(packFiles(f.main)).toBe(0);
			expect(looseFiles(f.main)).toBe(2703);
		},
	);

	linuxTest(
		"an unreadable object folder logs one line and starts no child",
		() => {
			const dir = uidFixtureDir("ottr-loosepack-broken-");
			dirs.push(dir);
			mkdirSync(join(dir, ".git", "objects"), { recursive: true });
			writeFileSync(join(dir, ".git", "objects", "17"), "no folder");
			const log = spyOn(console, "error").mockImplementation(() => {});
			try {
				looseObjectsPass({ name: "two\nlines", path: dir }, () => {
					throw new Error("a child started");
				});
				expect(log.mock.calls).toEqual([
					[
						expect.stringMatching(
							/^project two lines: loose-object pack failed: .*ENOTDIR.*$/,
						),
					],
				]);
			} finally {
				log.mockRestore();
			}
		},
	);

	test("the command carries the setpriv drop only under isolation", () => {
		const pinsAndTask = [
			...GIT_CONFIG_PINS,
			"maintenance",
			"run",
			"--task=loose-objects",
		];
		const ids = projectTurnUid("proj-a");
		const root = loosePackCommand("proj-a", true);
		expect(root.argv.slice(-pinsAndTask.length)).toEqual(pinsAndTask);
		// The setpriv part of the command, not its place.
		expect(root.argv).toContain("setpriv");
		expect(root.argv).toContain("--clear-groups");
		expect(root.argv[root.argv.indexOf("--reuid") + 1]).toBe(String(ids.uid));
		expect(root.argv[root.argv.indexOf("--regid") + 1]).toBe(String(ids.gid));
		if (process.platform !== "win32") {
			expect(root.argv).toContain("nice");
			expect(root.argv).toContain("19");
		}
		const plain = loosePackCommand("proj-a", false);
		expect(plain.argv.slice(-pinsAndTask.length)).toEqual(pinsAndTask);
		expect(plain.argv).not.toContain("setpriv");
		if (process.platform !== "win32") expect(plain.argv).toContain("nice");
		expect(root.env).toEqual({
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			TMPDIR: "/tmp",
			HOME: "/nonexistent",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_NO_LAZY_FETCH: "1",
		});
	});

	rootTest(
		"as root the pack files belong to the turn uid and the drift stays empty",
		async () => {
			const f = packFixture("rootown", 2100, 600);
			const ids = f.ids;
			protectMainCheckout(f.main, ids);
			looseObjectsPass(f.entry());
			await settleLoosePacks();
			expect(looseFiles(f.main)).toBe(0);
			expectPackOwner(f.main, ids.uid);
			expect(layoutOwnerDrift(f.main, ids)).toEqual([]);
			expect(objectIds(f.main)).toEqual(f.before);
			const fsck = gitRun(f.main, "fsck");
			expect(fsck.exitCode, fsck.stderr).toBe(0);
		},
	);
});

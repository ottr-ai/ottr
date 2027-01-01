// OTTR-1725: the supervisor's once-a-day loose-object pack. Real-git tests:
// the child is the exact command the board spawns (loosePackCommand), and the
// ownership, drift and no-second-child checks read the repo it produced.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import {
	countLooseObjects,
	estimateLooseObjects,
	LOOSE_OBJECT_PACK_LIMIT,
	type LoosePackEntry,
	looseObjectsPass,
	loosePackCommand,
	settleLoosePacks,
} from "./loosePack.ts";
import { ProjectStore } from "./store.ts";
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

/** Fixture git as this process's uid: explicit cwd and identity, never the
 * code under test. Reports instead of throwing. */
function gitRun(cwd: string, ...argv: string[]) {
	const r = Bun.spawnSync(
		[
			"git",
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@localhost",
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
	dir: string;
	main: string;
	store: ProjectStore;
	/** The project's turn uid; the child runs as it under root isolation. */
	ids: TurnIdentity;
	/** The object ids before any pack ran, sorted. */
	before: string[];
	entry(): LoosePackEntry;
}

/** The uid the pass's child runs as on this host: the project's turn uid
 * under root isolation, else the calling process's own. One assertion core
 * for the ownership checks across hosts. */
function expectPackRunOwner(f: PackFixture): void {
	expectPackOwner(
		f.main,
		isolationEnabled() ? f.ids.uid : (process.getuid?.() ?? 0),
	);
}

/** A real repo with `random` loose objects plus `forced` whose sha1 starts
 * with "17" (the estimate's sample fan-out), so the ≥8-entries trigger holds
 * deterministically; one initial commit so worktrees attach. The store lives
 * beside the repo, so the pack pass's settings read/write never touch it. */
async function packFixture(
	name: string,
	random: number,
	forced: number,
): Promise<PackFixture> {
	const dir = join(
		tmpdir(),
		`ottr-loosepack-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(dir);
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
	const store = await ProjectStore.open(join(dir, "store"));
	return {
		dir,
		main,
		store,
		ids,
		before: objectIds(main),
		entry: () => ({ name: `loose-${name}`, path: main, store }),
	};
}

describe("loose-object pack", () => {
	test("a repo below the limit starts no child and writes no stamp", async () => {
		const f = await packFixture("small", 100, 0);
		try {
			// 100 objects spread over 256 fan-outs cannot reach the estimate's
			// unit of 256 per sample entry beyond the limit.
			expect(estimateLooseObjects(f.main)).toBeLessThan(
				LOOSE_OBJECT_PACK_LIMIT,
			);
			const packsBefore = packFiles(f.main);
			await looseObjectsPass(f.entry());
			await settleLoosePacks();
			expect(packFiles(f.main)).toBe(packsBefore);
			// 100 written + the 3 loose objects of the initial commit.
			expect(countLooseObjects(f.main)).toBe(103);
			expect((await f.store.getSettings()).loosePackAt).toBeNull();
		} finally {
			await f.store.close();
		}
	});

	test("a missing repo reads as no loose objects", () => {
		const empty = join(
			tmpdir(),
			`ottr-loosepack-empty-${Math.random().toString(36).slice(2)}`,
		);
		mkdirSync(empty);
		dirs.push(empty);
		expect(estimateLooseObjects(empty)).toBe(0);
		expect(countLooseObjects(empty)).toBe(0);
	});

	linuxTest(
		"a repo over the limit packs to zero loose objects, same object ids, fsck clean",
		async () => {
			const f = await packFixture("core", 2100, 600);
			try {
				expect(estimateLooseObjects(f.main)).toBeGreaterThanOrEqual(
					LOOSE_OBJECT_PACK_LIMIT,
				);
				await looseObjectsPass(f.entry());
				await settleLoosePacks();
				expect(countLooseObjects(f.main)).toBe(0);
				expect(packFiles(f.main)).toBeGreaterThan(0);
				expect(objectIds(f.main)).toEqual(f.before);
				const fsck = gitRun(f.main, "fsck");
				expect(fsck.exitCode, fsck.stderr).toBe(0);
				// Off root the board's own user runs the child; the same
				// assertion core serves the root-gated ownership test below.
				expectPackRunOwner(f);
				expect((await f.store.getSettings()).loosePackAt).not.toBeNull();
			} finally {
				await f.store.close();
			}
		},
	);

	linuxTest("a second pass on the same day starts no child", async () => {
		const f = await packFixture("daily", 2100, 600);
		try {
			await looseObjectsPass(f.entry());
			await settleLoosePacks();
			const at = (await f.store.getSettings()).loosePackAt;
			expect(at).not.toBeNull();
			expect(countLooseObjects(f.main)).toBe(0);
			const packs = packFiles(f.main);
			// Over the limit again, minutes later: the day gate holds.
			for (let i = 0; i < 2100; i++)
				looseObject(f.main, `again ${i} ${Math.random()}`);
			for (let i = 0; i < 600; i++)
				looseObject(f.main, `again17 ${i} ${Math.random()}`, "17");
			expect(estimateLooseObjects(f.main)).toBeGreaterThanOrEqual(
				LOOSE_OBJECT_PACK_LIMIT,
			);
			await looseObjectsPass(f.entry());
			await settleLoosePacks();
			expect(packFiles(f.main)).toBe(packs);
			expect(countLooseObjects(f.main)).toBeGreaterThan(0);
			expect((await f.store.getSettings()).loosePackAt).toBe(at);
		} finally {
			await f.store.close();
		}
	});

	linuxTest(
		"a git command that runs at the same time in a worktree does not fail",
		async () => {
			const f = await packFixture("conc", 2100, 600);
			try {
				const wt = join(f.main, ".worktrees", "c1");
				fixtureGit(f.main, "worktree", "add", "-b", "ott/c1", wt);
				const pass = looseObjectsPass(f.entry());
				const failures: string[] = [];
				for (let i = 0; i < 12; i++) {
					writeFileSync(join(wt, `c${i}.txt`), `${i}\n`);
					const add = gitRun(wt, "add", `c${i}.txt`);
					const commit = gitRun(wt, "commit", "-m", `c${i}`, "--quiet");
					if (add.exitCode !== 0) failures.push(`add ${i}: ${add.stderr}`);
					if (commit.exitCode !== 0)
						failures.push(`commit ${i}: ${commit.stderr}`);
				}
				await pass;
				await settleLoosePacks();
				expect(failures).toEqual([]);
				const fsck = gitRun(f.main, "fsck");
				expect(fsck.exitCode, fsck.stderr).toBe(0);
			} finally {
				await f.store.close();
			}
		},
	);

	linuxTest(
		"a failed child logs exactly one line with its reason",
		async () => {
			const f = await packFixture("fail", 2100, 600);
			try {
				const stub = join(f.dir, "stub-git");
				writeFileSync(
					stub,
					"#!/bin/sh\necho 'simulated pack failure' >&2\nexit 3\n",
				);
				chmodSync(stub, 0o755);
				const orig = console.error;
				const lines: string[] = [];
				console.error = (...a: unknown[]) => lines.push(a.join(" "));
				try {
					setGitExeForTests(stub);
					await looseObjectsPass(f.entry());
					await settleLoosePacks();
				} finally {
					setGitExeForTests(null);
					console.error = orig;
				}
				expect(lines).toHaveLength(1);
				expect(lines[0]).toContain("loose-object pack failed");
				expect(lines[0]).toContain("simulated pack failure");
				// The failed child packed nothing and wrote no second child.
				expect(packFiles(f.main)).toBe(0);
				expect(countLooseObjects(f.main)).toBe(2703);
			} finally {
				await f.store.close();
			}
		},
	);

	test("the command drops to the turn uid only under isolation", () => {
		const tail = [
			Bun.which("git") ?? "git",
			...GIT_CONFIG_PINS,
			"maintenance",
			"run",
			"--task=loose-objects",
		];
		const ids = projectTurnUid("proj-a");
		const root = loosePackCommand("proj-a", true);
		expect(root.argv[0]).toBe("nice");
		expect(root.argv).toContain("setpriv");
		expect(root.argv[root.argv.indexOf("--reuid") + 1]).toBe(String(ids.uid));
		expect(root.argv[root.argv.indexOf("--regid") + 1]).toBe(String(ids.gid));
		expect(root.argv.slice(root.argv.indexOf("--clear-groups") + 1)).toEqual(
			tail,
		);
		expect(root.env).toEqual({
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			TMPDIR: "/tmp",
			HOME: "/nonexistent",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		});
		const plain = loosePackCommand("proj-a", false);
		expect(plain.argv[0]).toBe("nice");
		expect(plain.argv.join(" ")).not.toContain("setpriv");
		expect(plain.argv.slice(3)).toEqual(tail);
	});

	rootTest(
		"as root the pack files belong to the turn uid and the drift stays empty",
		async () => {
			const f = await packFixture("rootown", 2100, 600);
			try {
				const ids = f.ids;
				protectMainCheckout(f.main, ids);
				await looseObjectsPass(f.entry());
				await settleLoosePacks();
				expect(countLooseObjects(f.main)).toBe(0);
				expectPackOwner(f.main, ids.uid);
				expect(layoutOwnerDrift(f.main, ids)).toEqual([]);
				expect(objectIds(f.main)).toEqual(f.before);
				const fsck = gitRun(f.main, "fsck");
				expect(fsck.exitCode, fsck.stderr).toBe(0);
			} finally {
				await f.store.close();
			}
		},
	);
});

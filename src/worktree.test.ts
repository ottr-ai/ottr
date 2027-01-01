// OTTR-1558: the `kills:` and `mutation reason:` line numbers name lines of d7c30d00 (the delta gate's range head), not of the current source.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { GIT_AUTH_ENV_RE, gitAuthEnv } from "./gitHosts.ts";
import { syncWorktreeTo } from "./gitHttp.ts";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { platform } from "./platform/index.ts";
import { archReviewDue } from "./scheduler.ts";
import { describeWhen } from "./test/describeWhen.ts";
import { fdsUnder } from "./test/fdProbe.ts";
import fc from "./test/properties.ts";
import {
	fixLayoutOwners,
	layoutOwnerDrift,
	projectTurnUid,
	protectMainCheckout,
} from "./turnUid.ts";
import {
	anchoredGitDirs,
	archReviewDelta,
	batchCarried,
	branchMergedOrGone,
	branchUnpushed,
	captureBootDefaultBranches,
	changedFiles,
	checkedOutBranch,
	checkoutFresh,
	checkoutWorktreeDetached,
	checkPinnedRemote,
	clearStaleWorktreeLock,
	clearSymrefLeaf,
	commitFileOnBranch,
	commitMeta,
	commitsAhead,
	createWorktree,
	deleteFailureText,
	deleteRemoteBranch,
	deleteServerRef,
	describeVersion,
	diffStat,
	diffText,
	ensureFetchStageDir,
	ensureReflogPathsSafe,
	fetchOriginBranch,
	fetchPrHead,
	GIT_AUTH_ENV_NAME,
	type GitAnchor,
	git,
	gitAnchor,
	gitEnv,
	gitExe,
	githubRepoName,
	githubUrlFromPin,
	hasRules,
	headVersion,
	httpsRemote,
	ignoreInMain,
	isClean,
	isIntegrated,
	isScratchRow,
	landFileOnTarget,
	landFilesOnTarget,
	mergeCompanionBase,
	mergeHoldLanded,
	mergeHoldMismatch,
	openGitStub,
	originRemoteUrl,
	parseKeptChoices,
	parseNumstat,
	patchesOnTarget,
	pinnedDefaultBranch,
	planKeptFinish,
	pushBranch,
	pushGitdirConfig,
	quarantineUntracked,
	rebaseTargetBranch,
	recordLandedPush,
	redact,
	redactingWriter,
	redactUrlCredentials,
	remoteUrl,
	removeWorktree,
	resetBranchTo,
	resolveTarget,
	restoreLayoutOwners,
	runMergeGates,
	saveDoneFiles,
	scratchOnlyFiles,
	sealedGit,
	serverMergePush,
	setGitExeForTests,
	setGitSecrets,
	setLayoutOwnerProjects,
	setNetworkGitAuth,
	setRefGuarded,
	setWorkerRoots,
	shownVersion,
	slugify,
	spawnPiped,
	statusFiles,
	statusRows,
	stripGitAuthEnv,
	targetCommits,
	targetTracksRules,
	trackedFiles,
	unsavedWork,
	validateCopyPath,
	worktreeHusk,
	worktreeLinked,
	writeServerRef,
} from "./worktree.ts";

// chown needs root; the ownership-mismatch test below runs only where it can.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const rootTest = isRoot ? test : test.skip;

describe("gitExe", () => {
	test("resolves scoop shims and wrapper installs to the native binary", () => {
		if (process.platform !== "win32") return;
		const root = mkdtempSync(join(tmpdir(), "ott-gitexe-"));
		try {
			const native = join(root, "v1", "mingw64", "bin", "git.exe");
			mkdirSync(join(root, "v1", "mingw64", "bin"), { recursive: true });
			mkdirSync(join(root, "v1", "bin"), { recursive: true });
			mkdirSync(join(root, "v1", "cmd"), { recursive: true });
			writeFileSync(native, "");
			writeFileSync(join(root, "v1", "cmd", "git.exe"), "");
			writeFileSync(join(root, "v1", "bin", "git.exe"), "");
			// scoop's `current` is a junction to the versioned install; resolve through it.
			symlinkSync(join(root, "v1"), join(root, "current"), "junction");
			writeFileSync(
				join(root, "git.shim"),
				`path = ${join(root, "current", "cmd", "git.exe")}\nexe = git.exe\n`,
			);
			// shim -> current\cmd\git.exe -> the versioned install's mingw64\bin\git.exe.
			// Compare canonically: gitExe resolves junctions/short paths, and the fixture
			// root may itself be reached through a junction or 8.3 short TEMP (CI).
			expect(gitExe(join(root, "git.exe"))).toBe(realpathSync(native));
			// Already at the native binary: stays there.
			expect(gitExe(native)).toBe(realpathSync(native));
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("leaves unknown layouts untouched and falls back to PATH lookup", () => {
		expect(gitExe(null)).toBe("git");
		if (process.platform !== "win32") return;
		expect(gitExe("Q:\\nowhere\\git.exe")).toBe("Q:\\nowhere\\git.exe");
	});
});

// OTTR-1573 send-back #51: the throwaway push gitdir writes both formats
// explicitly — a sha256 repository keeps its sha1 compatibility written out,
// a sha1 repository with a sha256 compat keeps it (the old shape dropped the
// whole section for sha1), and a plain sha1 repository stays plain.
describe("pushGitdirConfig", () => {
	test("keeps sha1 compatibility for a sha256 repository", () => {
		const config = pushGitdirConfig("sha256", "sha1");
		expect(config).toContain("objectformat = sha256");
		expect(config).toContain("compatobjectformat = sha1");
		expect(config).toContain("repositoryformatversion = 1");
	});

	test("keeps a sha256 compatibility format for a sha1 repository", () => {
		const config = pushGitdirConfig("sha1", "sha256");
		expect(config).toContain("objectformat = sha1");
		expect(config).toContain("compatobjectformat = sha256");
		expect(config).toContain("repositoryformatversion = 1");
	});

	test("a plain sha1 repository writes no config", () => {
		// An extensions line at repositoryformatversion 0 makes git refuse the
		// repository ("repo version is 0, but v1-only extension found"), so the
		// plain default case writes nothing at all.
		expect(pushGitdirConfig("sha1", "")).toBe("");
	});
});

describe("git output redaction", () => {
	test("network git output hides stored tokens; local git output stays raw", async () => {
		const secret = "glpat-echoed-secret-000";
		setGitSecrets([secret]);
		try {
			// git echoes the missing remote path, token included, on stderr.
			const net = await git(
				["ls-remote", "--", `/nonexistent/${secret}`],
				tmpdir(),
			);
			expect(net.code).not.toBe(0);
			expect(net.stderr).not.toContain(secret);
			expect(net.stderr).toContain("[REDACTED]");
			const local = await git(
				["-C", `/nonexistent/${secret}`, "status"],
				tmpdir(),
			);
			expect(local.stderr).toContain(secret);
		} finally {
			setGitSecrets([]);
		}
	});
});

describe("git output redaction lifetime", () => {
	test("a token rotated or removed while the call runs stays redacted in its output", async () => {
		const secret = "glpat-in-flight-0000";
		setGitSecrets([secret]);
		try {
			const call = git(["ls-remote", "--", `/nonexistent/${secret}`], tmpdir());
			setGitSecrets(["glpat-replacement-000"]);
			const r = await call;
			expect(r.stderr).not.toContain(secret);
			expect(r.stderr).toContain("[REDACTED]");
		} finally {
			setGitSecrets([]);
		}
	});

	test("a token the call carries is redacted even when it is not stored", async () => {
		const secret = "glpat-carried-only-00";
		const r = await git(
			["ls-remote", "--", `/nonexistent/${secret}`],
			tmpdir(),
			30_000,
			{ OTTR_GIT_TOKEN_0: secret },
		);
		expect(r.stderr).not.toContain(secret);
		expect(r.stderr).toContain("[REDACTED]");
	});
});

describe("redactUrlCredentials", () => {
	test("URL userinfo becomes [REDACTED]; hosts without userinfo stay", () => {
		expect(
			redactUrlCredentials(
				"fatal: unable to access 'https://user:tok@github.com/o/r.git/': The requested URL returned error: 403",
			),
		).toBe(
			"fatal: unable to access 'https://[REDACTED]@github.com/o/r.git/': The requested URL returned error: 403",
		);
		expect(
			redactUrlCredentials(
				"error: failed to push some refs to 'https://github.com/o/r.git'",
			),
		).toBe("error: failed to push some refs to 'https://github.com/o/r.git'");
		// A username is userinfo too: redacting it cannot leak, so the safe side wins.
		expect(redactUrlCredentials("ssh://git@host.example/o/r.git")).toBe(
			"ssh://[REDACTED]@host.example/o/r.git",
		);
	});
});

describe("serverMergePush", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	/** A bare origin (a non-GitHub file remote), a clone of it, and a worktree whose branch the
	 * clone merged into its local main. */
	const fixture = (mergeIt = true) => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-smp-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
		run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		run(wt, ...id, "commit", "-q", "--allow-empty", "-m", "work");
		if (mergeIt) run(main, "merge", "-q", "--ff-only", "ott/x");
		return { dir, bare, main, wt };
	};

	test("pushes the local main (refs/heads, not the origin/main alias) of a normal clone", async () => {
		const f = fixture();
		try {
			const local = run(f.main, "rev-parse", "refs/heads/main");
			expect(run(f.bare, "rev-parse", "main")).not.toBe(local);
			expect(
				(
					await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						f.bare,
					)
				).status,
			).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(local);
			// Already on origin: a second call has nothing to do.
			expect(
				await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					null,
					f.bare,
				),
			).toEqual({
				status: "skipped",
			});
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// OTTR-1573: git 2.51+ (verified 2.56.1) runs the tracking update for a by-URL
	// push whose URL matches the configured origin, deref through a planted symref
	// leaf (the red runs moved and deleted refs/heads/main through it). The
	// pre-clear must remove the leaf before the push runs, so the target never
	// moves and the landing write records the tip on a plain ref. A dangling leaf
	// keeps preflight from reading the plant as origin's state.
	test("a planted tracking symref leaf cannot move the target through the push", async () => {
		const f = fixture();
		try {
			const local = run(f.main, "rev-parse", "refs/heads/main");
			mkdirSync(join(f.main, ".git", "refs", "remotes", "origin"), {
				recursive: true,
			});
			writeFileSync(
				join(f.main, ".git", "refs", "remotes", "origin", "main"),
				"ref: refs/heads/planted\n",
			);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			if (r.status !== "pushed")
				throw new Error(
					`push failed: ${r.status} ${"error" in r ? r.error : ""}`,
				);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(local);
			// The leaf reads as a plain ref again: the plant is replaced, never followed.
			expect(
				readFileSync(
					join(f.main, ".git", "refs", "remotes", "origin", "main"),
					"utf8",
				),
			).toBe(`${local}\n`);
			// The leaf's target was never created: the tracking write stayed on the
			// named ref, exactly like the create-only card branch writes.
			expect(existsSync(join(f.main, ".git", "refs", "heads", "planted"))).toBe(
				false,
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// OTTR-1375: the landed push is the receipt for the published tip, so the main
	// guard can exempt a merge agent's own fast-forward. The receipt names the exact
	// commit the operation published, never a later ref read.
	test("a landed push reports the published tip as the receipt", async () => {
		const f = fixture();
		try {
			const seen: string[] = [];
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				false,
				(tip) => seen.push(tip),
			);
			if (r.status !== "pushed")
				throw new Error(
					`push failed: ${r.status} ${"error" in r ? r.error : ""}`,
				);
			const local = run(f.main, "rev-parse", "refs/heads/main");
			expect(r.tip).toBe(local);
			expect(seen).toEqual([local]);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a merge agent's own fast-forward (target already at the head) still reports the receipt", async () => {
		const f = fixture(); // mergeIt: the agent's ff-only already landed the work tip
		try {
			const seen: string[] = [];
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
				(tip) => seen.push(tip),
			);
			if (r.status !== "pushed")
				throw new Error(
					`push failed: ${r.status} ${"error" in r ? r.error : ""}`,
				);
			const head = run(f.wt, "rev-parse", "HEAD");
			expect(r.tip).toBe(head);
			// One fire per operation: the fast-forward verification reports the
			// tip, and the landed push skips it (same tip).
			expect(seen).toEqual([head]);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a merge agent that removed the worktree and branch still reports the pushed tip", async () => {
		// The agent-data shape (OTTR-1375): the merge agent fast-forwards main itself,
		// removes the worktree link and the task branch, then reports. The integration
		// head is null, so the fast-forward early-returns; the landed push is the
		// receipt — the exact tip the board published to origin.
		const f = fixture();
		try {
			run(f.main, "worktree", "remove", "--force", f.wt);
			run(f.main, "branch", "-D", "ott/x");
			const seen: string[] = [];
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
				(tip) => seen.push(tip),
			);
			if (r.status !== "pushed")
				throw new Error(
					`push failed: ${r.status} ${"error" in r ? r.error : ""}`,
				);
			const local = run(f.main, "rev-parse", "refs/heads/main");
			expect(r.tip).toBe(local);
			expect(seen).toEqual([local]);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a local target moved past the integration head refuses to publish the extra commits", async () => {
		// OTTR-1039 (validation #OTTR-1232): the ancestry proof (the task head is an
		// ancestor of the local target) does not bind the pushed commit set. A worker
		// that moves the local target past the reviewed head makes the push publish the
		// extra commits in the ordinary and the held merge, fast-forward or not. The
		// board's fast-forward is the only writer that moves the target past origin and
		// it lands exactly on the integration head, so a target past the head is not a
		// board-made state: the push must refuse and leave origin at the reviewed tip.
		const f = fixture(); // local main == the reviewed work tip, origin at base
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(f.main, "evil.txt"), "unreviewed\n");
			run(f.main, "add", "evil.txt");
			run(f.main, ...id, "commit", "-q", "-m", "unrelated");
			const base = run(f.bare, "rev-parse", "main");
			const leaseTip = run(f.main, "rev-parse", "refs/remotes/origin/main");
			const combos = [
				["ordinary-noff", null, false],
				["ordinary-ff", null, true],
				["held-noff", leaseTip, false],
				["held-ff", leaseTip, true],
			] as const;
			for (const [name, lease, ff] of combos) {
				const r = await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					lease,
					f.bare,
					ff,
				);
				expect(["failed", "skipped"]).toContain(r.status);
				if (r.status === "pushed")
					throw new Error(`${name}: pushed a target past the integration head`);
				// Nothing landed: origin still holds exactly the reviewed base.
				expect(run(f.bare, "rev-parse", "main")).toBe(base);
			}
			expect(
				Bun.spawnSync(["git", "cat-file", "-e", `${base}:evil.txt`], {
					cwd: f.bare,
					stdout: "pipe",
					stderr: "pipe",
				}).exitCode,
			).not.toBe(0);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("pushes to origin only, whatever other remotes (a GitHub upstream) exist", async () => {
		const f = fixture();
		try {
			const up = join(f.dir, "upstream.git");
			run(f.dir, "init", "-q", "--bare", "-b", "main", up);
			run(f.main, "remote", "add", "upstream", up);
			expect(
				(
					await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						f.bare,
					)
				).status,
			).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			expect(
				Bun.spawnSync(["git", "rev-parse", "--verify", "main"], {
					cwd: up,
					env: fixtureGitEnv(),
				}).exitCode,
			).not.toBe(0);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the server fast-forwards the target itself; planted hooks never run", async () => {
		// OTTR-987: mergePrompt no longer drives the agent's `git merge --ff-only` in the
		// main checkout — the agent's shell git would run planted hooks from the
		// worker-writable common gitdir as root. The fixture plants the hooks and skips
		// the merge (fixture(false)), the way an agent obeying the new prompt reports.
		const f = fixture(false);
		try {
			const hooks = join(f.main, ".git", "hooks");
			const marker = join(f.dir, "MARKER");
			for (const name of [
				"reference-transaction",
				"post-merge",
				"pre-merge-commit",
			]) {
				const p = join(hooks, name);
				writeFileSync(
					p,
					`#!/bin/sh\necho "${name} ran uid=$(id -u)" >> ${marker}\n`,
				);
				chmodSync(p, 0o755);
			}
			const workTip = run(f.wt, "rev-parse", "HEAD");
			const updates: string[] = [];
			expect(
				(
					await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						f.bare,
						true,
						(tip) => updates.push(tip),
					)
				).status,
			).toBe("pushed");
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(workTip);
			expect(run(f.bare, "rev-parse", "main")).toBe(workTip);
			// OTTR-1375: the landed push reports the published tip as the receipt —
			// one fire per operation (the fast-forward's report dedupes with it).
			expect(updates).toEqual([workTip]);
			// No hook fired: the fast-forward ran under git()'s argv pins.
			expect(existsSync(marker)).toBe(false);
			// Control: plain shell git in the same gitdir does run the hooks, so the
			// absence above means the pins held, not a dead fixture.
			run(f.main, "tag", "control-ref");
			expect(readFileSync(marker, "utf8")).toContain(
				"reference-transaction ran",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the fast-forward waits for an integrated report", async () => {
		// A needs_you or ask-paused merge turn must not publish its branch: without the
		// integrated flag the server neither fast-forwards the target nor pushes, and the
		// old proof gate (the agent's own merge) decides as before.
		const f = fixture(false);
		try {
			const localBefore = run(f.main, "rev-parse", "refs/heads/main");
			const before = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			expect(r.status).toBe("skipped");
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(localBefore);
			expect(run(f.bare, "rev-parse", "main")).toBe(before);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a local-only target fast-forwards without a push", async () => {
		// resolveTarget supports "main" for a project with no origin; the prompt forbids
		// the agent's merge, so the board's fast-forward is the only integration left.
		const f = fixture(false);
		try {
			const workTip = run(f.wt, "rev-parse", "HEAD");
			const bareBefore = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"main",
				"ott/x",
				null,
				null,
				true,
			);
			expect(r.status).toBe("skipped"); // no origin target: nothing to push
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(workTip);
			expect(run(f.bare, "rev-parse", "main")).toBe(bareBefore);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a missing local target branch is created and pushed", async () => {
		// A newly selected remote branch has no refs/heads/<branch> yet: the server
		// creates it at the integration head and pushes it.
		const f = fixture(false);
		try {
			run(f.bare, "branch", "develop", "main");
			run(f.main, "fetch", "-q", "origin", "develop");
			// precondition: no local branch
			expect(
				Bun.spawnSync(["git", "rev-parse", "--verify", "refs/heads/develop"], {
					cwd: f.main,
					stdout: "pipe",
					stderr: "pipe",
				}).exitCode,
			).not.toBe(0);
			const workTip = run(f.wt, "rev-parse", "HEAD");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/develop",
				"ott/x",
				null,
				f.bare,
				true,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.main, "rev-parse", "refs/heads/develop")).toBe(workTip);
			expect(run(f.bare, "rev-parse", "develop")).toBe(workTip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the fast-forward moves the named branch, not the checked-out one", async () => {
		// The main checkout sits on main while the project target is origin/develop:
		// `git merge` in the checkout would move main; the ref move must hit develop.
		const f = fixture(false);
		try {
			run(f.bare, "branch", "develop", "main");
			run(f.main, "fetch", "-q", "origin", "develop");
			run(f.main, "branch", "develop", "origin/develop");
			const mainBefore = run(f.main, "rev-parse", "refs/heads/main");
			const workTip = run(f.wt, "rev-parse", "HEAD");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/develop",
				"ott/x",
				null,
				f.bare,
				true,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.main, "rev-parse", "refs/heads/develop")).toBe(workTip);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(mainBefore);
			expect(run(f.bare, "rev-parse", "develop")).toBe(workTip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a diverged non-checked-out target branch parks instead of discarding commits", async () => {
		// branch -f never refuses divergence: the old merge --ff-only parked there, and
		// the ref move must not silently orphan local-only commits on the target.
		const f = fixture(false);
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(f.bare, "branch", "develop", "main");
			run(f.main, "fetch", "-q", "origin", "develop");
			run(f.main, "branch", "develop", "origin/develop");
			run(f.main, "checkout", "-q", "--detach", "origin/develop");
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "divergent");
			const divergent = run(f.main, "rev-parse", "HEAD");
			run(f.main, "update-ref", "refs/heads/develop", divergent);
			const diverged = run(f.main, "rev-parse", "refs/heads/develop");
			run(f.main, "checkout", "-q", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/develop",
				"ott/x",
				null,
				f.bare,
				true,
			);
			expect(r.status).toBe("failed");
			expect(
				r.status === "failed" && r.error.includes("cannot fast-forward"),
			).toBe(true);
			expect(run(f.main, "rev-parse", "refs/heads/develop")).toBe(diverged);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a worktree head the target cannot fast-forward to parks the push with the reason", async () => {
		const f = fixture(false);
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			// The target moved while the branch sat on the old base: the server's
			// fast-forward is not possible, and the push parks with git's reason.
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "divergent");
			const before = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
			);
			if (r.status !== "failed")
				throw new Error(`expected failed, got ${r.status}`);
			expect(r.error).toMatch(/[Ff]ast-forward/);
			expect(run(f.bare, "rev-parse", "main")).toBe(before);
			expect(run(f.main, "rev-parse", "refs/heads/main")).not.toBe(
				run(f.wt, "rev-parse", "HEAD"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a push origin moved during the merge is rejected, and fetchOriginBranch catches up", async () => {
		const f = fixture();
		try {
			// Another writer lands a commit on origin while the merge turn runs: the local
			// tracking ref still names the old tip, so the push is a rejected non-fast-forward.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(twin, ...id, "commit", "-q", "--allow-empty", "-m", "another writer");
			run(twin, "push", "-q", "origin", "main");
			const moved = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			if (r.status === "rejected") {
				// OTTR-465: needsReason keeps the reason lines; the fast-forward hint lives in
				// the full output the card log keeps.
				expect(r.error).toContain("! [rejected]");
				expect(r.error).toContain("(fetch first)");
				expect(r.error).toContain("failed to push some refs");
				expect(r.output).toContain("Note about fast-forwards");
			} else throw new Error(`expected a rejected push, got ${r.status}`);
			// The board fetches origin with its own credentials; the tracking ref catches up,
			// so the queued rebase turn rebases onto the moved tip.
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			expect(run(f.main, "rev-parse", "refs/remotes/origin/main")).toBe(moved);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("OTTR-743: a cannot-lock-ref failure whose head origin already holds lands as pushed", async () => {
		const f = fixture();
		try {
			// The OTTR-712 race replay: while the push runs, a parallel writer lands the
			// exact head this push carries (the hook's fetch below), and the remote then
			// refuses the update with the race wording. The clone's tracking ref still
			// names the old tip, so the skip check does not skip.
			const local = run(f.main, "rev-parse", "refs/heads/main");
			const expected = run(f.main, "rev-parse", "refs/remotes/origin/main");
			writeFileSync(
				join(f.bare, "hooks", "pre-receive"),
				// The receive-pack quarantine forbids ref updates inside the hook, so the
				// hook drops the quarantine env before it lands the head.
				`#!/bin/sh\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\ngit fetch "${f.main}" refs/heads/main:refs/heads/main\nprintf "cannot lock ref 'refs/heads/main': is at ${local} but expected ${expected}\\n" >&2\nexit 1\n`,
				{ mode: 0o755 },
			);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			// The hook landed the head: origin already holds what this push carried.
			expect(run(f.bare, "rev-parse", "main")).toBe(local);
			if (r.status !== "pushed")
				throw new Error(
					`expected a recovered push, got ${r.status}${"error" in r ? `: ${r.error}` : ""}`,
				);
			// The reason line names the recovery for the card log.
			expect(r.output).toContain("push landed on origin before this attempt");
			expect(r.output).toContain("cannot lock ref");
			expect(r.output).toContain(local);
			// The same bookkeeping a successful push runs: the tracking ref names the
			// remote's tip and the branch tracks it.
			expect(run(f.main, "rev-parse", "refs/remotes/origin/main")).toBe(local);
			expect(run(f.main, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe(
				"origin/main",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("OTTR-743: a cannot-lock-ref failure whose head origin does not hold stays failed", async () => {
		const f = fixture();
		try {
			// The remote refuses with the race wording but holds only the old base: the
			// pushed head is not on origin, so today's failed park stands.
			const local = run(f.main, "rev-parse", "refs/heads/main");
			const base = run(f.bare, "rev-parse", "main");
			writeFileSync(
				join(f.bare, "hooks", "pre-receive"),
				`#!/bin/sh\nprintf "cannot lock ref 'refs/heads/main': is at ${base} but expected ${base}\\n" >&2\nexit 1\n`,
				{ mode: 0o755 },
			);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			if (r.status !== "failed")
				throw new Error(`expected a failed push, got ${r.status}`);
			expect(r.error).toContain("cannot lock ref");
			expect(run(f.bare, "rev-parse", "main")).toBe(base);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(local);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch rebases a clean divergence onto the moved origin tip", async () => {
		const f = fixture();
		try {
			// Another writer lands a commit on origin while the merge ran; the clone's own
			// commit rides a different file, so the rebase onto the moved tip is clean.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "move.txt"), "moved");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			writeFileSync(join(f.main, "local.txt"), "local");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const rebased = await rebaseTargetBranch(
				f.main,
				"main",
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			expect(rebased).toEqual({
				ok: true,
				tip: run(f.main, "rev-parse", "refs/heads/main"),
			});
			run(
				f.main,
				"merge-base",
				"--is-ancestor",
				"refs/remotes/origin/main",
				"refs/heads/main",
			);
			const subjects = run(f.main, "log", "--format=%s", "refs/heads/main");
			expect(subjects).toContain("local work");
			expect(subjects).toContain("another writer");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the retry push after a converged automatic rebase lands the rebased tip", async () => {
		const f = fixture();
		try {
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "move.txt"), "moved");
			run(twin, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			const first = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
			);
			expect(first.status).toBe("rejected");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const rb = await rebaseTargetBranch(
				f.main,
				"main",
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			if (!rb.ok) throw new Error(`rebase failed: ${rb.error}`);
			const moved = run(f.bare, "rev-parse", "main");
			// Regression evidence: the worktree HEAD still holds the rejected head.
			const stale = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
			);
			if (stale.status !== "failed")
				throw new Error(`expected failed, got ${stale.status}`);
			expect(stale.error).toContain("cannot fast-forward");
			expect(run(f.bare, "rev-parse", "main")).toBe(moved);
			const tips: string[] = [];
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
				(tip) => tips.push(tip),
				{ head: rb.tip },
			);
			expect(r.status).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(rb.tip);
			expect(tips).toEqual([rb.tip]);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch refuses a concurrent main move instead of issuing its receipt", async () => {
		const f = fixture();
		try {
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "move.txt"), "moved");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			writeFileSync(join(f.main, "local.txt"), "local");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			const before = run(f.main, "rev-parse", "main");
			const foreign = run(
				f.main,
				...id,
				"commit-tree",
				"HEAD^{tree}",
				"-p",
				before,
				"-m",
				"concurrent work",
			);
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const spawn = Bun.spawn;
			let moved = false;
			const intercept = spyOn(Bun, "spawn").mockImplementation((...args) => {
				const argv = args[0];
				if (Array.isArray(argv) && argv.includes("--no-deref")) {
					run(f.main, "update-ref", "refs/heads/main", foreign, before);
					moved = true;
				}
				return Reflect.apply(spawn, Bun, args);
			});
			try {
				const result = await rebaseTargetBranch(f.main, "main", before);
				expect(moved).toBe(true);
				if (result.ok)
					throw new Error("a concurrent ref move must refuse the rebase");
				expect(result.conflict).toBe(false);
				expect(result.error).toContain("cannot lock ref");
				expect(run(f.main, "rev-parse", "main")).toBe(foreign);
			} finally {
				intercept.mockRestore();
			}
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch uses its recorded input and reports its applied commit", async () => {
		const f = fixture(false);
		const spawn = Bun.spawn;
		const base = run(f.main, "rev-parse", "main");
		const tree = run(f.main, "rev-parse", "main^{tree}");
		const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
		try {
			await fc.assert(
				fc.asyncProperty(
					fc.uuid(),
					fc.constantFrom("before-rebase", "before-update", "after-update"),
					async (nonce, phase) => {
						const commit = (name: string) =>
							run(f.main, ...id, "commit-tree", tree, "-p", base, "-m", name);
						const before = commit(`local-${nonce}`);
						const upstream = commit(`upstream-${nonce}`);
						const foreign = commit(`foreign-${nonce}`);
						run(f.main, "update-ref", "refs/heads/main", before);
						run(f.main, "update-ref", "refs/remotes/origin/main", upstream);
						if (phase === "before-rebase")
							run(f.main, "update-ref", "refs/heads/main", foreign);
						const applied = { tip: "" };
						let move = Promise.resolve();
						const intercept = spyOn(Bun, "spawn").mockImplementation(
							(...args) => {
								const argv = args[0];
								const update =
									Array.isArray(argv) && argv.includes("--no-deref");
								if (update && phase === "before-update")
									run(f.main, "update-ref", "refs/heads/main", foreign, before);
								const child = Reflect.apply(spawn, Bun, args);
								if (update && phase === "after-update") {
									applied.tip = argv[argv.indexOf("refs/heads/main") + 1] ?? "";
									// The foreign write precedes the caller's exit continuation.
									move = child.exited.then((code: number) => {
										if (code === 0)
											run(f.main, "update-ref", "refs/heads/main", foreign);
									});
								}
								return child;
							},
						);
						try {
							const result = await rebaseTargetBranch(f.main, "main", before);
							await move;
							if (phase === "after-update") {
								expect(result).toEqual({ ok: true, tip: applied.tip });
								expect(applied.tip).not.toBe("");
								expect(applied.tip).not.toBe(foreign);
							} else {
								expect(result.ok).toBe(false);
								if (!result.ok) expect(result.conflict).toBe(false);
							}
							expect(run(f.main, "rev-parse", "main")).toBe(foreign);
						} finally {
							intercept.mockRestore();
						}
					},
				),
				{
					numRuns: 100,
					examples: [
						["00000000-0000-1000-8000-000000000000", "before-rebase"],
						["00000000-0000-1000-8000-000000000000", "before-update"],
						["00000000-0000-1000-8000-000000000000", "after-update"],
					],
				},
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("rebaseTargetBranch refuses recovery without a merge receipt", async () => {
		const f = fixture();
		try {
			const before = run(f.main, "rev-parse", "main");
			const result = await rebaseTargetBranch(f.main, "main", null);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.conflict).toBe(false);
			expect(run(f.main, "rev-parse", "main")).toBe(before);
			expect(run(f.main, "status", "--porcelain")).toBe("");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch replays commits with the identity the board pins", async () => {
		const f = fixture();
		// Ident env vars beat `-c` config by git's precedence, and a turn env may carry
		// the board's default identity; the pinned identity must decide on its own.
		const identVars = [
			"GIT_AUTHOR_NAME",
			"GIT_AUTHOR_EMAIL",
			"GIT_COMMITTER_NAME",
			"GIT_COMMITTER_EMAIL",
		] as const;
		const savedIdent = identVars.map((k) => [k, process.env[k]] as const);
		for (const k of identVars) delete process.env[k];
		try {
			// The Settings identity reaches the automatic push retry: the replayed local
			// commit carries its committer, even though the fixture repo has no gitconfig.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "move.txt"), "moved");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			writeFileSync(join(f.main, "local.txt"), "local");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			expect(
				await rebaseTargetBranch(
					f.main,
					"main",
					run(f.main, "rev-parse", "refs/heads/main"),
					{ name: "Board Bot", email: "board@ottr.dev" },
				),
			).toEqual({
				ok: true,
				tip: run(f.main, "rev-parse", "refs/heads/main"),
			});
			const who = run(
				f.main,
				"log",
				"--format=%cn %ce",
				"-1",
				"refs/heads/main",
			);
			expect(who).toBe("Board Bot board@ottr.dev");
		} finally {
			for (const [k, v] of savedIdent) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch reports a conflict and restores the branch", async () => {
		const f = fixture();
		try {
			// Both writers edit the same line of the same file: the rebase conflicts and must
			// abort, leaving refs/heads/main on its rejected head and no rebase in progress.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "c.txt"), "origin line\n");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			writeFileSync(join(f.main, "c.txt"), "local line\n");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			const before = run(f.main, "rev-parse", "refs/heads/main");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const r = await rebaseTargetBranch(f.main, "main", before);
			if (r.ok) throw new Error("expected a conflict, got ok");
			expect(r.conflict).toBe(true);
			expect(r.error).toContain("CONFLICT");
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(before);
			const rebaseDir = Bun.spawnSync(
				["git", "rev-parse", "--git-path", "rebase-merge"],
				{
					cwd: f.main,
					env: fixtureGitEnv(),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(existsSync(join(f.main, rebaseDir.stdout.toString().trim()))).toBe(
				false,
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("recovers a real interrupted rebase without leaving HEAD detached", async () => {
		const f = fixture();
		try {
			// What a killed server rebase leaves: a real conflict stops the rebase mid-run
			// (state dirs on disk, HEAD detached at the replayed commit). The recovery must
			// abort that state and still point the real checkout back at the branch before
			// the retry, or the branch moves while HEAD sits detached at a stale commit.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(twin, "c.txt"), "origin line\n");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			writeFileSync(join(f.main, "c.txt"), "local line\n");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			const interrupted = Bun.spawnSync(
				["git", "rebase", "refs/remotes/origin/main"],
				{
					cwd: f.main,
					env: fixtureGitEnv(),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			if (interrupted.exitCode === 0)
				throw new Error("expected the rebase to conflict");
			const gm = Bun.spawnSync(
				["git", "rev-parse", "--git-path", "rebase-merge"],
				{
					cwd: f.main,
					env: fixtureGitEnv(),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(existsSync(join(f.main, gm.stdout.toString().trim()))).toBe(true);
			const detached = Bun.spawnSync(["git", "symbolic-ref", "HEAD"], {
				cwd: f.main,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(detached.exitCode).not.toBe(0);

			// The twin takes its change back (the file goes away on origin), so the retry
			// after the recovery converges.
			run(twin, "rm", "-q", "c.txt");
			run(twin, ...id, "commit", "-qm", "undo");
			run(twin, "push", "-q", "origin", "main");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();

			const recovered = await rebaseTargetBranch(
				f.main,
				"main",
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			expect(recovered).toEqual({
				ok: true,
				tip: run(f.main, "rev-parse", "refs/heads/main"),
			});
			expect(run(f.main, "symbolic-ref", "--short", "HEAD")).toBe("main");
			expect(run(f.main, "rev-parse", "HEAD")).toBe(
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			run(
				f.main,
				"merge-base",
				"--is-ancestor",
				"refs/remotes/origin/main",
				"refs/heads/main",
			);
			expect(readFileSync(join(f.main, "c.txt"), "utf8")).toBe("local line\n");
			expect(run(f.main, "status", "--porcelain")).toBe("");
			const left = Bun.spawnSync(
				["git", "rev-parse", "--git-path", "rebase-merge"],
				{
					cwd: f.main,
					env: fixtureGitEnv(),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(existsSync(join(f.main, left.stdout.toString().trim()))).toBe(
				false,
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("rebaseTargetBranch fails closed on a dirty checkout", async () => {
		const f = fixture();
		try {
			// An unstaged edit blocks any rebase; the branch ref must not move.
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			writeFileSync(join(f.main, "local.txt"), "local");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "local work");
			const before = run(f.main, "rev-parse", "refs/heads/main");
			writeFileSync(join(f.main, "local.txt"), "dirty");
			const r = await rebaseTargetBranch(f.main, "main", before);
			if (r.ok) throw new Error("expected a failure, got ok");
			expect(r.conflict).toBe(false);
			expect(`${r.error} `).toMatch(/cannot rebase|unstaged/);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(before);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("runMergeGates passes when check and test pass", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gates-"));
		try {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					name: "gates-fixture",
					type: "module",
					scripts: { check: "exit 0" },
				}),
			);
			writeFileSync(
				join(dir, "ok.test.ts"),
				'import { test, expect } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n',
			);
			expect(await runMergeGates(dir)).toEqual({ ok: true, output: "" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runMergeGates fails on a failing check without running the tests", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gates-"));
		try {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					name: "gates-fixture",
					type: "module",
					scripts: { check: "exit 1" },
				}),
			);
			writeFileSync(
				join(dir, "boom.test.ts"),
				'import { test } from "bun:test";\ntest("boom", () => {\n\tthrow new Error("test ran");\n});\n',
			);
			const r = await runMergeGates(dir);
			expect(r.ok).toBe(false);
			expect(r.output).toContain("bun run check exited");
			// The ordered gate stops at the failing check, so bun test never ran.
			expect(r.output).not.toContain("test ran");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runMergeGates fails on a failing test", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gates-"));
		try {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					name: "gates-fixture",
					type: "module",
					scripts: { check: "exit 0" },
				}),
			);
			writeFileSync(
				join(dir, "boom.test.ts"),
				'import { test, expect } from "bun:test";\ntest("boom", () => expect(1).toBe(2));\n',
			);
			const r = await runMergeGates(dir);
			expect(r.ok).toBe(false);
			expect(r.output).toContain("bun test exited");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runMergeGates never hands server credentials to the check gate", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gates-"));
		const names = [
			"OTTR_WORKER_TOKEN",
			"ALATE_API_KEY",
			"OTTR_SECRET_KEY",
			"GH_TOKEN",
		];
		const values = names.map((n) => `leak-${n}`);
		const prev = names.map((n) => process.env[n]);
		try {
			names.forEach((n, i) => {
				process.env[n] = values[i] as string;
			});
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					name: "gates-fixture",
					type: "module",
					scripts: {
						check:
							names.map((n) => `echo "${n}=\${${n}:-unset}"`).join("; ") +
							"; exit 1",
					},
				}),
			);
			writeFileSync(
				join(dir, "ok.test.ts"),
				'import { test } from "bun:test";\ntest("ok", () => {});\n',
			);
			const r = await runMergeGates(dir);
			expect(r.ok).toBe(false);
			for (const n of names) expect(r.output).toContain(`${n}=unset`);
			for (const v of values) expect(r.output).not.toContain(v);
		} finally {
			names.forEach((n, i) => {
				if (prev[i] === undefined) delete process.env[n];
				else process.env[n] = prev[i];
			});
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a hold-approved push whose lease no longer matches classifies as rejected too", async () => {
		const f = fixture();
		try {
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(twin, ...id, "commit", "-q", "--allow-empty", "-m", "another writer");
			run(twin, "push", "-q", "origin", "main");
			// The audited tip the hold gate fetched: origin's tip at approval time (the
			// tracking ref, which only the board's own fetches and pushes move).
			const leaseTip = run(f.main, "rev-parse", "refs/remotes/origin/main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				leaseTip,
				f.bare,
			);
			// The remote rejected the lease; the turn refuses to retry a held push.
			if (r.status === "rejected")
				expect(r.error).toContain("failed to push some refs");
			else throw new Error(`expected a rejected lease push, got ${r.status}`);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a removed worktree proves the merge by its branch, and a removed branch by main ahead of origin", async () => {
		const f = fixture();
		try {
			run(f.main, "worktree", "remove", f.wt);
			expect(
				(
					await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						f.bare,
					)
				).status,
			).toBe("pushed");
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "next");
			run(f.main, "branch", "-q", "-D", "ott/x");
			expect(
				(
					await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						f.bare,
					)
				).status,
			).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(
				run(f.main, "rev-parse", "refs/heads/main"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a removed worktree whose kept branch is not merged gets no push", async () => {
		const f = fixture(false);
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "other");
			run(f.main, "worktree", "remove", f.wt);
			const before = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
				true,
			);
			// OTTR-987: the server fast-forwards the target itself, so the unmerged kept
			// branch is no longer a silent skip — the impossible fast-forward parks the
			// push with git's reason instead.
			if (r.status !== "failed")
				throw new Error(`expected failed, got ${r.status}`);
			expect(r.error).toMatch(/[Ff]ast-forward/);
			expect(run(f.bare, "rev-parse", "main")).toBe(before);
			expect(run(f.main, "rev-parse", "refs/heads/main")).not.toBe(
				run(f.bare, "rev-parse", "main"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a failed push reports git's last stderr line", async () => {
		const f = fixture();
		try {
			// The pin itself is broken (a gone path): the planted origin config is ignored,
			// so the failure must come from the pinned push, not from a name lookup.
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				join(f.dir, "gone.git"),
			);
			expect(r.status).toBe("failed");
			expect("error" in r && r.error.length > 0).toBe(true);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a failed push keeps every reason line and git's full output", async () => {
		const f = fixture();
		try {
			// A pre-receive hook stands in for the remote's refusal: its stderr reaches the
			// client as "remote:" lines, and git adds the rejected line and the error line.
			writeFileSync(
				join(f.bare, "hooks", "pre-receive"),
				"#!/bin/sh\necho 'remote: Permission to Skare69/agent-data.git denied to ottr-board.'\necho 'remote: no App installation covers this repo.'\nexit 1\n",
				{ mode: 0o755 },
			);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			if (r.status !== "failed")
				throw new Error(`expected a failed push, got ${r.status}`);
			expect(r.error).toContain(
				"remote: Permission to Skare69/agent-data.git denied to ottr-board.",
			);
			expect(r.error).toContain("error: failed to push some refs");
			expect(r.error).not.toContain("hint:");
			expect(r.output).toContain(
				"remote: no App installation covers this repo.",
			);
			expect(r.output).toContain("error: failed to push some refs");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a hold-audited push pins the remote to the audited tip", async () => {
		const f = fixture();
		try {
			const tip = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				tip,
				f.bare,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(
				run(f.main, "rev-parse", "refs/heads/main"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a push whose lease does not match the remote is rejected", async () => {
		const f = fixture();
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			const stale = run(f.bare, "rev-parse", "main");
			// Move the real remote past the audited tip without moving the local target.
			run(f.main, "checkout", "-q", "--detach", "origin/main");
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "later");
			run(f.main, "push", "-q", "origin", "HEAD:main");
			run(f.main, "checkout", "-q", "main");
			const before = run(f.bare, "rev-parse", "main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				stale,
				f.bare,
			);
			// OTTR-394: the lease rejection classifies as rejected, so the turn can tell it
			// from other failures — and refuses to retry a held push by the hold tip.
			expect(r.status).toBe("rejected");
			expect(run(f.bare, "rev-parse", "main")).toBe(before);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the hold gate refuses a proposed head that misses the audited tip", async () => {
		const f = fixture();
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			// Another party pushes O1 to origin; the card worktree commits on top of the
			// old base without rebasing, so the proposed head does not contain the
			// audited origin tip. The gate must park before anything moves.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			run(twin, ...id, "commit", "-q", "--allow-empty", "-m", "O1");
			run(twin, "push", "-q", "origin", "main");
			writeFileSync(join(f.wt, "late.txt"), "late");
			run(f.wt, ...id, "add", ".");
			run(f.wt, ...id, "commit", "-qm", "late");
			const auditedTip = run(f.bare, "rev-parse", "main");
			const before = run(f.bare, "rev-parse", "main");
			const localBefore = run(f.main, "rev-parse", "refs/heads/main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				auditedTip,
				f.bare,
				true,
			);
			expect(r.status).toBe("failed");
			expect(r.status === "failed" && r.error.includes("not contained")).toBe(
				true,
			);
			expect(run(f.bare, "rev-parse", "main")).toBe(before);
			// The gate fired before the fast-forward: nothing moved locally either.
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(localBefore);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the hold gate reads the proposed head when the local target lags origin", async () => {
		// Origin moved past the main checkout (another writer pushed O1) and the board
		// never moved refs/heads/main: the audited tip is not contained in the stale
		// local target, but the rebased proposed head holds it, so the held merge lands.
		const f = fixture(false);
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			writeFileSync(join(twin, "o.txt"), "O1");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "O1");
			run(twin, "push", "-q", "origin", "main");
			const auditedTip = run(f.bare, "rev-parse", "main");
			run(f.wt, "fetch", "-q", "origin");
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				auditedTip,
				f.bare,
				true,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(
				run(f.wt, "rev-parse", "HEAD"),
			);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(
				run(f.bare, "rev-parse", "main"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the hold gate reads the proposed head when the local target is missing", async () => {
		// A newly selected remote branch has no refs/heads/<branch>: merge-base on the
		// missing ref must not park the held merge before the branch creation runs.
		const f = fixture(false);
		try {
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(f.bare, "branch", "develop", "main");
			run(f.main, "fetch", "-q", "origin", "develop");
			const auditedTip = run(
				f.main,
				"rev-parse",
				"refs/remotes/origin/develop",
			);
			run(f.wt, ...id, "rebase", "-q", "origin/develop");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/develop",
				"ott/x",
				auditedTip,
				f.bare,
				true,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.bare, "rev-parse", "develop")).toBe(
				run(f.wt, "rev-parse", "HEAD"),
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("mergeHoldMismatch", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const mismatch = async (
		f: { main: string; base: string; approvedHead: string; bare: string },
		approvedHead = f.approvedHead,
		proposedHead: string | null = null,
	) =>
		mergeHoldMismatch(
			f.main,
			"origin/main",
			f.base,
			approvedHead,
			f.bare,
			proposedHead,
		);
	/** Origin (bare), a clone, and a worktree whose branch ott/x holds two file commits on top of
	 * base. approvedHead is the branch tip the admin approved; origin then moves one commit (O1,
	 * which rewrites o.txt — a file the branch never touches, so rebases stay clean), so a merge
	 * turn must rebase onto a moved target. */
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mhm-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "o.txt"), "o");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		for (const [name, text] of [
			["p1.txt", "1"],
			["p2.txt", "2"],
		] as const) {
			writeFileSync(join(wt, name), text);
			run(wt, ...id, "add", ".");
			run(wt, ...id, "commit", "-qm", name);
		}
		const base = run(main, "rev-parse", "refs/heads/main");
		const approvedHead = run(wt, "rev-parse", "HEAD");
		writeFileSync(join(main, "o.txt"), "O1");
		run(main, ...id, "commit", "-qam", "O1");
		run(main, "push", "-q", "origin", "main");
		return { dir, bare, main, wt, base, approvedHead };
	};

	test("a rebase of exactly the approved changes still pushes (no mismatch)", async () => {
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			run(f.main, "merge", "-q", "--ff-only", "ott/x");
			const r = await mismatch(f);
			expect(r.mismatch).toBe(false);
			// The reviewer sees the push set the gate measured.
			expect(r.pushDiff).toContain("p1.txt");
			expect(r.pushDiff).not.toContain("evil");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a clean no-ff merge of exactly the approved changes pushes (no mismatch)", async () => {
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			run(f.main, ...id, "merge", "-q", "--no-ff", "--no-edit", "ott/x");
			expect((await mismatch(f)).mismatch).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the hold judges the proposed head, not the stale local target", async () => {
		// OTTR-987: the server fast-forwards the target itself, so at audit time the
		// local target still sits at the base and the remote holds nothing. Judging the
		// local branch or the remote would park every valid held merge; judging the
		// proposed integration head (the rebased worktree HEAD) passes it.
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			const proposed = run(f.wt, "rev-parse", "HEAD");
			const stale = await mismatch(f, f.approvedHead, null);
			expect(stale.mismatch).toBe(true); // the old judgment: the bug this fixes
			const r = await mismatch(f, f.approvedHead, proposed);
			expect(r.mismatch).toBe(false);
			expect(r.auditedTip).not.toBe(null);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("patches beyond the approval fail the proposed-head audit", async () => {
		// An exactly-approved local target must not skip the audit: a resumed session's
		// worktree can carry unapproved patches past the approved head, and the proposed
		// push set carries them to the gate.
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			writeFileSync(join(f.wt, "evil.txt"), "evil");
			run(f.wt, ...id, "add", ".");
			run(f.wt, ...id, "commit", "-qm", "evil");
			const proposed = run(f.wt, "rev-parse", "HEAD");
			const r = await mismatch(f, f.approvedHead, proposed);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a merge turn that adds a commit beyond the approved head mismatches", async () => {
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			writeFileSync(join(f.wt, "evil.txt"), "x");
			run(f.wt, ...id, "add", ".");
			run(f.wt, ...id, "commit", "-qm", "EVIL");
			run(f.main, "merge", "-q", "--ff-only", "ott/x");
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil.txt");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a change smuggled inside a merge commit mismatches", async () => {
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			run(f.main, ...id, "merge", "-q", "--no-ff", "--no-edit", "ott/x");
			writeFileSync(join(f.main, "smuggle.txt"), "x");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-q", "--amend", "--no-edit");
			expect((await mismatch(f)).mismatch).toBe(true);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a merge that keeps the branch's stale copy of a file origin changed mismatches", async () => {
		const f = fixture();
		try {
			// No rebase: the agent merges the stale branch and revives the branch's pre-O1 copy
			// of o.txt inside the merge commit. The merge's combined diff is empty there (the
			// result equals one parent), so only the tree diff against the target sees the
			// reverted origin change.
			run(f.main, ...id, "merge", "--no-ff", "--no-commit", "ott/x");
			run(f.main, "checkout", "ott/x", "--", "o.txt");
			run(f.main, ...id, "commit", "-qm", "merge");
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("o.txt");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a rigged remote-tracking ref cannot hide smuggled content", async () => {
		const f = fixture();
		try {
			// The merge agent runs git in the main checkout and can rewrite any local ref.
			// It parents the smuggled tree on the real origin tip (a fast-forward for the
			// push) and aims the remote-tracking ref at a synthetic commit that carries the
			// smuggled file but lacks the approved paths, so a ref-to-ref diff would read
			// exactly like the approval. The gate must re-fetch from origin instead.
			run(f.main, "checkout", "-q", "--detach", "origin/main");
			writeFileSync(join(f.main, "p1.txt"), "1");
			writeFileSync(join(f.main, "p2.txt"), "2");
			writeFileSync(join(f.main, "evil.txt"), "EVIL");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "evil merge");
			run(f.main, ...id, "rm", "-q", "p1.txt", "p2.txt");
			run(f.main, ...id, "commit", "-qm", "anchor");
			run(
				f.main,
				"update-ref",
				"refs/remotes/origin/main",
				run(f.main, "rev-parse", "HEAD"),
			);
			run(
				f.main,
				"update-ref",
				"refs/heads/main",
				run(f.main, "rev-parse", "HEAD~1"),
			);
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil.txt");
			// The gate audited the real tip and hands it to the push as the lease anchor.
			expect(r.auditedTip).toBe(run(f.bare, "rev-parse", "main"));
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a rigged fetch refspec cannot hide smuggled content", async () => {
		const f = fixture();
		try {
			// The tampered config is the fetch refspec this time: the fetch the gate runs is
			// redirected into a namespace it plants, while refs/remotes/origin/main keeps a
			// rigged anchor. The gate-owned refspec must ignore the configured one, and the
			// audited tip it returns pins the push to the real remote.
			run(f.main, "checkout", "-q", "--detach", "origin/main");
			writeFileSync(join(f.main, "p1.txt"), "1");
			writeFileSync(join(f.main, "p2.txt"), "2");
			writeFileSync(join(f.main, "evil.txt"), "EVIL");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "evil merge");
			run(f.main, ...id, "rm", "-q", "p1.txt", "p2.txt");
			run(f.main, ...id, "commit", "-qm", "anchor");
			// HEAD is the anchor; the smuggled tree sits one commit below.
			run(
				f.main,
				"update-ref",
				"refs/remotes/origin/main",
				run(f.main, "rev-parse", "HEAD"),
			);
			run(
				f.main,
				"update-ref",
				"refs/heads/main",
				run(f.main, "rev-parse", "HEAD~1"),
			);
			run(
				f.main,
				"config",
				"remote.origin.fetch",
				"+refs/heads/*:refs/remotes/rigged/*",
			);
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil.txt");
			expect(r.auditedTip).toBe(run(f.bare, "rev-parse", "main"));
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("an unresolvable approved head fails closed", async () => {
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			run(f.main, "merge", "-q", "--ff-only", "ott/x");
			expect((await mismatch(f, "0".repeat(40))).mismatch).toBe(true);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a gitlink bump hidden by planted diff.ignoreSubmodules mismatches", async () => {
		const f = fixture();
		try {
			// The merge agent can rewrite the repo's config: with diff.ignoreSubmodules=all the
			// porcelain effect diff drops committed gitlink changes, so a submodule bump beyond
			// the approval would otherwise leave both texts equal. The gate's diff must pin
			// --ignore-submodules=none, which overrides that config key.
			run(f.wt, "config", "diff.ignoreSubmodules", "all");
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			const sub = join(f.dir, "sub");
			run(f.dir, "init", "-q", sub);
			writeFileSync(join(sub, "s.txt"), "1");
			run(sub, ...id, "add", ".");
			run(sub, ...id, "commit", "-qm", "s1");
			const bump = run(sub, "rev-parse", "HEAD");
			run(f.wt, "update-index", "--add", "--cacheinfo", `160000,${bump},sub`);
			run(f.wt, ...id, "commit", "-qm", "bump sub");
			run(f.main, "merge", "-q", "--ff-only", "ott/x");
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("sub");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// VELV-89's shape: the merge shipped through a project rule that pushed the target from
	// the worktree, so origin holds the patches while the main checkout's local main still
	// sits at base. The local head is not the push set; the remote side is judged instead.
	const pushedFromWorktree = (extraEvil = false) => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mhm-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "o.txt"), "o");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		for (const [name, text] of [
			["p1.txt", "1"],
			["p2.txt", "2"],
		] as const) {
			writeFileSync(join(wt, name), text);
			run(wt, ...id, "add", ".");
			run(wt, ...id, "commit", "-qm", name);
		}
		const base = run(main, "rev-parse", "refs/heads/main");
		const approvedHead = run(wt, "rev-parse", "HEAD");
		// The agent's own push: origin takes the approved head; the local branch never moves.
		run(wt, "push", "-q", "origin", "HEAD:refs/heads/main");
		if (extraEvil) {
			writeFileSync(join(wt, "evil.txt"), "x");
			run(wt, ...id, "add", ".");
			run(wt, ...id, "commit", "-qm", "EVIL");
			run(wt, "push", "-q", "origin", "HEAD:refs/heads/main");
		}
		return { dir, bare, main, wt, base, approvedHead };
	};

	test("a stale local main behind a landed remote judges the remote patches, not the push set", async () => {
		const f = pushedFromWorktree();
		try {
			// The push set reads as the reverse diff (origin tip back to the stale local head);
			// the old gate parked exactly this landed card. The remote side decides instead.
			const r = await mismatch(f);
			expect(r.mismatch).toBe(false);
			expect(r.pushDiff).toContain("p1.txt");
			expect(r.auditedTip).toBe(f.approvedHead);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("extra patches the merge put on the remote beyond the approval still mismatch", async () => {
		const f = pushedFromWorktree(true);
		try {
			const r = await mismatch(f);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil.txt");
			expect(r.auditedTip).toBe(run(f.bare, "rev-parse", "main"));
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// OTTR-1493: origin never moves past base, so the proposed push set is judged
	// base..tip against the approval base..approvedHead. One replaced tip object then
	// makes the two diffs byte-equal (--full-index blob ids included).
	const replaceFixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mhm-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "o.txt"), "o");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		writeFileSync(join(wt, "p1.txt"), "1");
		run(wt, ...id, "add", ".");
		run(wt, ...id, "commit", "-qm", "p1");
		const base = run(main, "rev-parse", "refs/heads/main");
		const approvedHead = run(wt, "rev-parse", "HEAD");
		writeFileSync(join(wt, "evil.txt"), "evil");
		run(wt, ...id, "add", ".");
		run(wt, ...id, "commit", "-qm", "smuggled");
		const smuggled = run(wt, "rev-parse", "HEAD");
		return { dir, bare, main, wt, base, approvedHead, smuggled };
	};

	test("a planted refs/replace entry cannot make the push set match the approval (OTTR-1493)", async () => {
		// The merge agent owns the main checkout (R5-1) and can write refs/replace there;
		// git then substitutes that commit object in the gate's diff reads, so the branch
		// tip carrying the smuggled patch reads back as the approved head and the gate
		// compares the approval against itself. The gate's git must read real objects only.
		const f = replaceFixture();
		try {
			run(f.main, "replace", f.smuggled, f.approvedHead);
			const r = await mismatch(f, f.approvedHead, f.smuggled);
			expect(r.mismatch).toBe(true);
			expect(r.pushDiff).toContain("evil");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a planted info/grafts file fails the gate closed (OTTR-1493)", async () => {
		// git 2.47.3 still reads <gitdir>/info/grafts (deprecated; no env or config key
		// disables it): a planted graft rewrites commit parentage for rev-list and
		// merge-base, enough to forge the rebase-only comparison's pushed-chain shape (an
		// empty chain approves a push whose tree effect differs from the approval). With
		// no grafts-off switch, the gate refuses to judge while the file exists — even on
		// an otherwise exactly-approved merge.
		const f = fixture();
		try {
			run(f.wt, ...id, "rebase", "-q", "origin/main");
			run(f.main, "merge", "-q", "--ff-only", "ott/x");
			mkdirSync(join(f.main, ".git", "info"), { recursive: true });
			writeFileSync(
				join(f.main, ".git", "info", "grafts"),
				`${f.base} ${f.approvedHead}\n`,
			);
			expect((await mismatch(f)).mismatch).toBe(true);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("mergeHoldLanded (VELV-89)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const landed = async (
		f: { main: string; base: string; approvedHead: string; bare: string },
		originUrl: string = f.bare,
	) =>
		mergeHoldLanded(f.main, "origin/main", f.base, [f.approvedHead], originUrl);
	const fixture = (pushFromWorktree: boolean) => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mhl-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "o.txt"), "o");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		for (const [name, text] of [
			["p1.txt", "1"],
			["p2.txt", "2"],
		] as const) {
			writeFileSync(join(wt, name), text);
			run(wt, ...id, "add", ".");
			run(wt, ...id, "commit", "-qm", name);
		}
		const base = run(main, "rev-parse", "refs/heads/main");
		const approvedHead = run(wt, "rev-parse", "HEAD");
		if (pushFromWorktree)
			run(wt, "push", "-q", "origin", "HEAD:refs/heads/main");
		return { dir, bare, main, wt, base, approvedHead };
	};

	test("a merge that shipped through the worktree lands without the local branch moving", async () => {
		const f = fixture(true);
		try {
			expect(await landed(f)).toBe(true);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a remote patch beyond the approval refuses to land", async () => {
		const f = fixture(true);
		try {
			writeFileSync(join(f.wt, "evil.txt"), "x");
			run(f.wt, ...id, "add", ".");
			run(f.wt, ...id, "commit", "-qm", "EVIL");
			run(f.wt, "push", "-q", "origin", "HEAD:refs/heads/main");
			expect(await landed(f)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("an approved head that origin lacks does not land", async () => {
		const f = fixture(false);
		try {
			expect(await landed(f)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a failed fetch does not land", async () => {
		const f = fixture(true);
		try {
			expect(await landed(f, join(f.dir, "no-such-origin.git"))).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a planted refs/replace entry cannot make a smuggled remote land (OTTR-1493)", async () => {
		// With the fetched origin tip's TREE replaced by the approved head's tree, the
		// remote effect diff reads back as the approval while the real lineage keeps the
		// containment check true, so a landed hold would complete despite the patch
		// beyond it. (A commit-level replacement of the tip instead breaks the
		// merge-base containment on this git and fails closed on its own.) The gate's
		// git must read real objects only.
		const f = fixture(true);
		try {
			writeFileSync(join(f.wt, "evil.txt"), "x");
			run(f.wt, ...id, "add", ".");
			run(f.wt, ...id, "commit", "-qm", "EVIL");
			run(f.wt, "push", "-q", "origin", "HEAD:refs/heads/main");
			const tipTree = run(f.wt, "rev-parse", "HEAD^{tree}");
			const approvedTree = run(f.wt, "rev-parse", `${f.approvedHead}^{tree}`);
			run(f.main, "replace", tipTree, approvedTree);
			expect(await landed(f)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a planted info/grafts file fails the land check closed (OTTR-1493)", async () => {
		// No grafts-off switch exists (see the mismatch-side test): the gate refuses to
		// judge while the file exists, even when the remote genuinely holds the approval.
		const f = fixture(true);
		try {
			mkdirSync(join(f.main, ".git", "info"), { recursive: true });
			writeFileSync(
				join(f.main, ".git", "info", "grafts"),
				`${f.base} ${f.approvedHead}\n`,
			);
			expect(await landed(f)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("pinned origin URL (OTTR-348)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** A bare origin with base+work merged on main, a clone, a merged worktree branch — and
	 * an evil bare whose pre-receive hook writes a marker when it runs, with the clone's
	 * origin name re-aimed at it (url and pushurl), the work-turn plant of the audit. */
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-pin-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const evil = join(dir, "evil.git");
		run(dir, "init", "-q", "--bare", "-b", "main", evil);
		const marker = join(dir, "planted.pre-receive");
		writeFileSync(
			join(evil, "hooks", "pre-receive"),
			`#!/bin/sh\ntouch '${marker}'\n`,
		);
		chmodSync(join(evil, "hooks", "pre-receive"), 0o755);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
		run(main, "push", "-q", "origin", "main");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		run(wt, ...id, "commit", "-q", "--allow-empty", "-m", "work");
		run(main, "merge", "-q", "--ff-only", "ott/x");
		run(main, "remote", "set-url", "origin", `file://${evil}`);
		run(main, "config", "remote.origin.pushurl", `file://${evil}`);
		return { dir, bare, evil, marker, main, wt };
	};

	test("originRemoteUrl reads the planted origin verbatim for the pin", async () => {
		const f = fixture();
		try {
			expect(await originRemoteUrl(f.main)).toBe(`file://${f.evil}`);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("pinnedDefaultBranch reads the origin's HEAD symref and refuses the planted pin forms (OTTR-1572)", async () => {
		const f = fixture();
		try {
			// The bare's HEAD names main: the capture is the default branch the board
			// merges into when no targetBranch is set.
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBe("main");
			// An unborn origin HEAD (an origin awaiting its first push) captures nothing.
			const empty = join(f.dir, "empty.git");
			run(f.dir, "init", "-q", "--bare", empty);
			expect(await pinnedDefaultBranch(f.main, empty)).toBeNull();
			// A HEAD symref outside refs/heads is not a target: no adoption.
			run(f.bare, "symbolic-ref", "HEAD", "refs/ottr/decoy");
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
			run(f.bare, "symbolic-ref", "HEAD", "refs/heads/main");
			// Hostile symref answers never form a refspec token, an odd rev-parse token,
			// or the canonical origin/<branch> shape. git refuses to plant most invalid
			// ref names here (check-ref-format), so the local bare can only carry the
			// plantable one; the other refused shapes (`.hidden`, `x.lock`, `a~b`,
			// `a:b`, `a..b`, `a*b`, `a[b`) guard the same expression against a hostile
			// server's ls-remote answer.
			run(f.bare, "symbolic-ref", "HEAD", "refs/heads/origin/evil");
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
			run(f.bare, "symbolic-ref", "HEAD", "refs/heads/main");
			// The plantable pin forms stay refused, like every pinned call. The pin here
			// is the raw path, so the rewrite base must prefix it and the planted
			// remote section must carry the pin as its exact subsection name.
			run(f.main, "config", "url.evil.insteadOf", f.dir);
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
			run(f.main, "config", "--unset", "url.evil.insteadOf");
			run(f.main, "config", `remote.${f.bare}.url`, `file://${f.evil}`);
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	/** OTTR-1581: a fake protocol-v2 origin. git's own upload-pack never advertises a
	 * `@{` name on any transport (probed, 2.47.3: a resolving loose ref or a v0 symref
	 * capability is dropped server-side), so the hostile answer only reaches ls-remote
	 * from a non-git server. The wire shape is the real upload-pack v2 ls-refs answer:
	 * one pkt-line `<oid> HEAD symref-target:<target>\n` (captured from a real
	 * `git upload-pack --stateless-rpc` run). */
	const hostileOrigin = (target: string) => {
		const sha = "376f3a7a55d6aa41d92bb32f639bff3dae40cb0c";
		const pkt = (s: string) =>
			Buffer.from(
				`${(Buffer.byteLength(s) + 4).toString(16).padStart(4, "0")}${s}`,
			);
		const flush = Buffer.from("0000");
		const advertisement = Buffer.concat([
			pkt("version 2\n"),
			pkt("agent=git/fake\n"),
			pkt("ls-refs=unborn\n"),
			pkt("fetch=shallow\n"),
			pkt("server-option\n"),
			pkt("object-format=sha1\n"),
			flush,
		]);
		const lsRefs = Buffer.concat([
			pkt(`${sha} HEAD symref-target:${target}`),
			flush,
		]);
		return Bun.serve({
			port: 0,
			fetch: async (req) => {
				const u = new URL(req.url);
				if (u.pathname.endsWith("/info/refs"))
					return new Response(advertisement, {
						headers: {
							"Content-Type": "application/x-git-upload-pack-advertisement",
						},
					});
				if (u.pathname.endsWith("/git-upload-pack"))
					return new Response(lsRefs, {
						headers: {
							"Content-Type": "application/x-git-upload-pack-result",
						},
					});
				return new Response("nope", { status: 404 });
			},
		});
	};

	test("pinnedDefaultBranch refuses a hostile protocol-v2 symref answer, bare @, and ott/ (OTTR-1581)", async () => {
		const f = fixture();
		const fake = hostileOrigin("refs/heads/x@{1}");
		try {
			// The fake origin really sends `symref-target:refs/heads/x@{1}` on the
			// wire: ls-remote prints `ref: refs/heads/x@{1}	HEAD` (the acceptance's
			// x@{1} answer; removing the `@{` check makes this assertion fail).
			expect(
				await pinnedDefaultBranch(
					f.main,
					`http://127.0.0.1:${fake.port}/repo.git`,
				),
			).toBeNull();
			// The turn-owned ott/ namespace rides a real file:// wire: the bare
			// carries a real branch and its HEAD names it.
			run(f.bare, "branch", "ott/x", "main");
			writeFileSync(join(f.bare, "HEAD"), "ref: refs/heads/ott/x\n");
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
			// The bare @ answer rides the wire too: a loose refs/heads/@ file
			// resolves, so upload-pack advertises the HEAD symref naming it.
			writeFileSync(
				join(f.bare, "refs", "heads", "@"),
				`${run(f.bare, "rev-parse", "main")}\n`,
			);
			writeFileSync(join(f.bare, "HEAD"), "ref: refs/heads/@\n");
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBeNull();
			// The loose @ file is this fixture's own file; remove it before the
			// healthy check. The healthy capture returns once the answers are sane.
			rmSync(join(f.bare, "refs", "heads", "@"));
			writeFileSync(join(f.bare, "HEAD"), "ref: refs/heads/main\n");
			expect(await pinnedDefaultBranch(f.main, f.bare)).toBe("main");
		} finally {
			fake.stop(true);
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a stored capture that fails the hostile-name check counts as not captured (OTTR-1581)", async () => {
		const f = fixture();
		try {
			// The plantable fallback rung must serve when the stored name is refused.
			// Point the turn-writable origin/HEAD symref at a decoy so the target
			// names where the fallback read landed, never origin/<hostile>.
			run(f.main, "branch", "decoy", "main");
			run(
				f.main,
				"update-ref",
				"refs/remotes/origin/decoy",
				run(f.main, "rev-parse", "main"),
			);
			run(
				f.main,
				"symbolic-ref",
				"refs/remotes/origin/HEAD",
				"refs/remotes/origin/decoy",
			);
			// A sane stored capture still wins over the planted symref.
			expect(
				(await resolveTarget(f.main, false, null, null, "main")).target,
			).toBe("origin/main");
			// The hostile stored names are not used as the target.
			expect(
				(await resolveTarget(f.main, false, null, null, "x@{1}")).target,
			).toBe("origin/decoy");
			expect(
				(await resolveTarget(f.main, false, null, null, "ott/x")).target,
			).toBe("origin/decoy");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("boot captures share one limit; two never-answering origins end together (OTTR-1581)", async () => {
		const f = fixture();
		const second = join(f.dir, "second");
		run(f.dir, "clone", "-q", f.bare, second);
		// Accepts TCP, never answers: each capture's ls-remote would hang until
		// git's own 20 s cut. The shared limit below must end both together.
		const stalled = Bun.serve({
			port: 0,
			fetch: () => new Promise<Response>(() => {}),
		});
		try {
			const url = `http://127.0.0.1:${stalled.port}/repo.git`;
			const t0 = Date.now();
			const results = await captureBootDefaultBranches(
				[
					{ mainPath: f.main, originUrl: url },
					{ mainPath: second, originUrl: url },
				],
				50,
			);
			const elapsed = Date.now() - t0;
			expect(results).toEqual([null, null]);
			// One limit, not one per project, and far below git's own 20 s cut. The two git
			// children alone can take seconds on a busy host.
			expect(elapsed).toBeLessThan(10_000);
		} finally {
			// stop(true) resets the hung connections, so the abandoned git children
			// this test's helper spawned end at once.
			stalled.stop(true);
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a merge push without a pin fails closed instead of pushing by remote name", async () => {
		const f = fixture();
		try {
			const r = await serverMergePush(f.main, f.wt, "origin/main", "ott/x");
			expect(r.status).toBe("failed");
			expect(r.status === "failed" && r.error.includes("pinned")).toBe(true);
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a planted file:// origin never receives the merge push; the pinned bare does", async () => {
		const f = fixture();
		try {
			// Control: the plant is live — plain git runs the evil pre-receive.
			run(f.main, "push", "-q", "origin", "main:planted");
			expect(existsSync(f.marker)).toBe(true);
			rmSync(f.marker);
			const local = run(f.main, "rev-parse", "refs/heads/main");
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			expect(r.status).toBe("pushed");
			expect(run(f.bare, "rev-parse", "main")).toBe(local);
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the gate fetch audits the pinned bare, not a planted file:// origin", async () => {
		const f = fixture();
		try {
			const base = run(f.main, "rev-parse", "main~1");
			const approvedHead = run(f.main, "rev-parse", "refs/heads/ott/x");
			const m = await mergeHoldMismatch(
				f.main,
				"origin/main",
				base,
				approvedHead,
				f.bare,
			);
			expect(m.mismatch).toBe(false);
			expect(m.auditedTip).toBe(run(f.bare, "rev-parse", "main"));
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("an url.<…>.insteadOf entry matching the pin fails the push and the gate closed", async () => {
		const f = fixture();
		try {
			// The rewrite turns the pinned bare into the evil repo; the guard must refuse
			// before git runs, so the hook never fires.
			run(f.main, "config", `url.${f.evil}.insteadOf`, f.bare);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			expect(r.status).toBe("failed");
			expect(r.status === "failed" && r.error.includes("insteadOf")).toBe(true);
			const base = run(f.main, "rev-parse", "main~1");
			const approvedHead = run(f.main, "rev-parse", "refs/heads/ott/x");
			const m = await mergeHoldMismatch(
				f.main,
				"origin/main",
				base,
				approvedHead,
				f.bare,
			);
			expect(m.mismatch).toBe(true);
			expect(m.auditedTip).toBeNull();
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("an url.<…>.pushInsteadOf entry matching the pin fails the push closed", async () => {
		const f = fixture();
		try {
			// pushInsteadOf bends pushes only, so an insteadOf-only scan misses it: the
			// rewrite turns the pinned bare into the evil repo at push time.
			run(f.main, "config", `url.${f.evil}.pushInsteadOf`, f.bare);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			expect(r.status).toBe("failed");
			expect(r.status === "failed" && r.error.includes("insteadOf")).toBe(true);
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a remote section named like the pin fails the target fetch closed (OTTR-1002)", async () => {
		const f = fixture();
		try {
			// A second scratch repo with its own tip, so a redirected fetch is observable.
			const other = join(f.dir, "other.git");
			run(f.dir, "init", "-q", "--bare", "-b", "main", other);
			const seed = join(f.dir, "other-seed");
			run(f.dir, "clone", "-q", other, seed);
			writeFileSync(join(seed, "other.txt"), "o");
			run(seed, ...id, "add", ".");
			run(seed, ...id, "commit", "-qm", "other tip");
			run(seed, "push", "-q", "origin", "main");
			const otherTip = run(other, "rev-parse", "main");
			const bareTip = run(f.bare, "rev-parse", "main");
			expect(otherTip).not.toBe(bareTip);
			// The plant: a remote whose name is the pinned URL itself, aimed at the
			// second repo — `git fetch <pin>` resolves a URL-shaped repository argument
			// as a remote name before it reads the argument as a URL. (A raw-path pin
			// cannot resolve here: git refuses a remote shorthand that begins with "/".)
			const pin = `file://${f.bare}`;
			run(f.main, "config", `remote.${pin}.url`, `file://${other}`);
			const t = await resolveTarget(f.main, true, pin);
			expect(t.warning).toContain("named like the pinned origin");
			expect(t.sha).toBe(bareTip);
			// The fetch never ran, so the tracking ref keeps the pinned repo's tip.
			expect(run(f.main, "rev-parse", "refs/remotes/origin/main")).toBe(
				bareTip,
			);
			// Control: the plant is live — plain git redirects the same fetch (same
			// refspec the board uses) to the second repo's tip.
			run(
				f.main,
				"fetch",
				"-q",
				pin,
				"+refs/heads/main:refs/remotes/origin/main",
			);
			expect(run(f.main, "rev-parse", "refs/remotes/origin/main")).toBe(
				otherTip,
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a remote section named like the pin fails the push and the guard closed (OTTR-1002)", async () => {
		const f = fixture();
		try {
			// pushurl bends pushes only, so the push-side plant needs its own key; a
			// pushurl-only section still resolves (verified: the control push lands on
			// the evil bare).
			const pin = `file://${f.bare}`;
			run(f.main, "config", `remote.${pin}.pushurl`, `file://${f.evil}`);
			// Control: the plant is live — plain git runs the evil pre-receive.
			run(f.main, "push", "-q", pin, "main:planted2");
			expect(existsSync(f.marker)).toBe(true);
			rmSync(f.marker);
			expect(await checkPinnedRemote(f.main, pin)).toContain(
				"named like the pinned origin",
			);
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				pin,
			);
			expect(r.status).toBe("failed");
			expect(
				r.status === "failed" &&
					r.error.includes("named like the pinned origin"),
			).toBe(true);
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a remote section named like the pin fails closed for every key (OTTR-1300)", async () => {
		const f = fixture();
		// A per-remote proxy is observable without a live origin: the pin's own
		// port listens on nothing, so only the planted proxy can receive the call
		// — the call that carries the board's credential header.
		const hits: string[] = [];
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				hits.push(new URL(req.url).pathname);
				return new Response(null, { status: 404 });
			},
		});
		try {
			const pin = "http://127.0.0.1:1/repo.git";
			run(
				f.main,
				"config",
				`remote.${pin}.proxy`,
				`http://127.0.0.1:${proxy.port}`,
			);
			// Control: the plant is live — plain git sends the pinned call through
			// the proxy (the pin's port itself refuses every direct connection).
			// The no_proxy env that strips proxies for loopback is emptied: curl
			// would bypass the planted proxy for 127.0.0.1 otherwise. Async spawn:
			// a sync spawn would block this event loop and starve the proxy.
			const ls = Bun.spawn(["git", "ls-remote", pin], {
				cwd: f.main,
				env: {
					...fixtureGitEnv(),
					GIT_TERMINAL_PROMPT: "0",
					no_proxy: "",
					NO_PROXY: "",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(await ls.exited).not.toBe(0);
			expect(hits).toHaveLength(1);
			expect(hits[0]).toContain("/repo.git/info/refs");
			expect(await checkPinnedRemote(f.main, pin)).toContain(
				"a remote.<…> section key would apply to the pinned call",
			);
			// The board path refuses before git runs: the proxy sees no second call.
			const seen = hits.length;
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				pin,
			);
			expect(r.status).toBe("failed");
			expect(
				r.status === "failed" &&
					r.error.includes("named like the pinned origin"),
			).toBe(true);
			expect(hits).toHaveLength(seen);
		} finally {
			proxy.stop(true);
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a valueless key under a remote section named like the pin refuses too (OTTR-1300)", async () => {
		const f = fixture();
		try {
			// An implicit boolean is planted as a bare key line in the config file
			// (the config CLI has no valueless form). Git reads it as true, and
			// `git config --list -z` serializes it as the key alone, no newline —
			// the record shape a newline-only parser skips.
			const pin = `file://${f.bare}`;
			const cfg = join(f.main, ".git", "config");
			writeFileSync(
				cfg,
				`${readFileSync(cfg, "utf8")}[remote "${pin}"]\n\tpromisor\n`,
			);
			expect(
				run(f.main, "config", "--get", "--bool", `remote.${pin}.promisor`),
			).toBe("true");
			expect(await checkPinnedRemote(f.main, pin)).toContain(
				"a remote.<…> section key would apply to the pinned call",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a pin that is a git option, not a URL, fails closed", async () => {
		const f = fixture();
		try {
			// A leading `-` would parse as a git option and could drop the repository
			// argument, falling back to the planted default remote.
			const r = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				"--upload-pack=evil:x",
			);
			expect(r.status).toBe("failed");
			expect(r.status === "failed" && r.error.includes("not a URL")).toBe(true);
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a local pin under a worker-writable root fails closed; without roots it works", async () => {
		const f = fixture();
		try {
			setWorkerRoots([f.dir]);
			try {
				const r = await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					null,
					f.bare,
				);
				expect(r.status).toBe("failed");
				expect(
					r.status === "failed" && r.error.includes("worker-writable"),
				).toBe(true);
				expect(existsSync(f.marker)).toBe(false);
			} finally {
				setWorkerRoots([]);
			}
			const ok = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				f.bare,
			);
			expect(ok.status).toBe("pushed");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("a relative local pin with a slash before its colon gets the root check", async () => {
		const f = fixture();
		try {
			// git reads ./x:y.git as a local path (first slash before the first colon),
			// so the guard must too: under a worker root it is refused before git runs.
			setWorkerRoots([f.dir]);
			try {
				const r = await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					null,
					"./x:y.git",
				);
				expect(r.status).toBe("failed");
				expect(
					r.status === "failed" && r.error.includes("worker-writable"),
				).toBe(true);
				expect(existsSync(f.marker)).toBe(false);
			} finally {
				setWorkerRoots([]);
			}
			// The same reading without a boundary: a relative local pin resolves against
			// the repo (the cwd git runs in) and pushes the bare next to it.
			const ok = await serverMergePush(
				f.main,
				f.wt,
				"origin/main",
				"ott/x",
				null,
				"../origin.git",
			);
			expect(ok.status).toBe("pushed");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("every file:// authority form gets the worker-root check", async () => {
		const f = fixture();
		try {
			// Current git ignores a file:// URL's authority and serves the path after the
			// first slash locally, so each of these names f.evil once resolved.
			setWorkerRoots([f.dir]);
			try {
				for (const pin of [
					`file://${f.evil}`,
					`file://nowhere${f.evil}`,
					`file://localhost:9${f.evil}`,
					// No raw slash: git url-decodes the whole remainder as the path.
					`file://${encodeURIComponent(f.evil)}`,
				]) {
					const r = await serverMergePush(
						f.main,
						f.wt,
						"origin/main",
						"ott/x",
						null,
						pin,
					);
					expect(r.status).toBe("failed");
					expect(
						r.status === "failed" && r.error.includes("worker-writable"),
					).toBe(true);
				}
				expect(existsSync(f.marker)).toBe(false);
			} finally {
				setWorkerRoots([]);
			}
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("an upstream the pin does not cover skips the fetch instead of a name fetch", async () => {
		const f = fixture();
		try {
			// A planted fork remote whose url names the evil bare: a name fetch would run
			// its upload-pack in the server's git, so the board skips with a warning.
			const evil = join(f.dir, "fork-evil.git");
			// A clone may carry origin/HEAD → main (git ≥ 2.48 sets it even for an unborn
			// remote HEAD), which would win the default-branch ladder and mask the fork
			// upstream; drop it when present so the fork path stays reachable. Older git
			// leaves none for a clone of an empty bare.
			try {
				run(f.main, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
			} catch {
				// no origin/HEAD to drop
			}
			run(f.main, "remote", "add", "fork", `file://${evil}`);
			run(f.main, "config", "branch.main.remote", "fork");
			run(f.main, "config", "branch.main.merge", "refs/heads/main");
			// A stale tracking ref resolves, so the call returns the skip warning instead of
			// the missing-upstream error.
			run(
				f.main,
				"update-ref",
				"refs/remotes/fork/main",
				run(f.main, "rev-parse", "main"),
			);
			const r = await resolveTarget(f.main, true, f.bare);
			expect(r.target).toBe("fork/main");
			expect(r.warning).toContain("the board fetches only the pinned origin");
			expect(existsSync(f.marker)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the pinned target fetch ignores a planted origin URL and rigged refspecs", async () => {
		const f = fixture();
		try {
			// The real bare's main moves on without the clone knowing.
			const b = run(
				f.bare,
				...id,
				"commit-tree",
				"-p",
				"main",
				"-m",
				"b",
				"main^{tree}",
			);
			run(f.bare, "update-ref", "refs/heads/main", b);
			// A name fetch would follow this rigged refspec; the pinned fetch must not.
			run(
				f.main,
				"config",
				"remote.origin.fetch",
				"+refs/heads/*:refs/remotes/rigged/*",
			);
			expect(await resolveTarget(f.main, true, f.bare)).toEqual({
				target: "origin/main",
				sha: b,
				warning: null,
			});
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("branchUnpushed", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** Origin (bare) plus a clone whose main holds one pushed commit; `other` is a second
	 * checkout on the same repo for moving origin without touching main. */
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-bu-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		const other = join(dir, "other");
		run(main, "worktree", "add", "-q", "--detach", other);
		return { dir, bare, main, other };
	};

	test("equal, behind, diverged and ahead map to false, false, true, true", async () => {
		const f = fixture();
		try {
			// Pushed and equal: nothing to reconcile.
			expect(await branchUnpushed(f.main, "main")).toBe(false);
			// Origin one ahead, local an ancestor: merges may fast-forward, no hold.
			writeFileSync(join(f.other, "o.txt"), "o");
			run(f.other, ...id, "add", ".");
			run(f.other, ...id, "commit", "-qm", "O1");
			run(f.other, "push", "-q", "origin", "HEAD:main");
			run(f.main, "fetch", "-q", "origin");
			expect(await branchUnpushed(f.main, "main")).toBe(false);
			// Local commits on top of a moved origin: diverged, the next push is rejected.
			writeFileSync(join(f.main, "b.txt"), "b");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "L1");
			expect(await branchUnpushed(f.main, "main")).toBe(true);
			// Pure ahead in a clone that holds a commit origin lacks: local is no ancestor.
			const clone = join(f.dir, "clone");
			run(f.dir, "clone", "-q", f.bare, clone);
			writeFileSync(join(clone, "c.txt"), "c");
			run(clone, ...id, "add", ".");
			run(clone, ...id, "commit", "-qm", "L2");
			expect(await branchUnpushed(clone, "main")).toBe(true);
			// A branch without refs on either side counts as pushed.
			expect(await branchUnpushed(f.main, "ghost")).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("checkedOutBranch (OTTR-531)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-cob-"));
		const main = join(dir, "main");
		run(dir, "init", "-q", "-b", "main", main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		return { dir, main };
	};

	test("on a branch, detached HEAD, and outside a repo", async () => {
		const f = fixture();
		try {
			expect(await checkedOutBranch(f.main)).toBe("main");
			// Detached HEAD carries no branch name: null, not the short sha.
			run(f.main, "checkout", "-q", "--detach", "HEAD");
			expect(await checkedOutBranch(f.main)).toBe(null);
			// Not a git repo: null, never a throw.
			expect(await checkedOutBranch(f.dir)).toBe(null);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("resetBranchTo", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** A clone whose pushed main holds a.txt/b.txt; tip rewrites a.txt and adds p1.txt
	 * unpushed. The fixture leaves main reset back at the pushed commit, as a park's
	 * pre-reset state. */
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-rbt-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		writeFileSync(join(main, "b.txt"), "b");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "pushed");
		run(main, "push", "-q", "origin", "main");
		writeFileSync(join(main, "p1.txt"), "p1");
		writeFileSync(join(main, "a.txt"), "A");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "held");
		const tip = run(main, "rev-parse", "main");
		run(main, "reset", "-q", "--hard", "origin/main");
		return { dir, main, tip };
	};

	test("moves the checked-out branch back to the given tip", async () => {
		const f = fixture();
		try {
			expect(run(f.main, "rev-parse", "refs/heads/main")).not.toBe(f.tip);
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(true);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(f.tip);
			expect(run(f.main, "status", "--porcelain")).toBe("");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("keeps uncommitted edits to files the move does not touch", async () => {
		const f = fixture();
		try {
			writeFileSync(join(f.main, "b.txt"), "edited");
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(true);
			expect(readFileSync(join(f.main, "b.txt"), "utf8")).toBe("edited");
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(f.tip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
	test("moves the branch when only a file's cached timestamps went stale", async () => {
		const f = fixture();
		try {
			// A worker run chowns the whole checkout (OTTR-1631), so the index's cached
			// stat data goes stale while the content stays; `reset --keep` compares that
			// stat data and must not refuse. A fixed past date gives the staleness
			// without a clock race against the fixture's own writes.
			const past = new Date(1000000000000);
			for (const name of ["a.txt", "b.txt"])
				utimesSync(join(f.main, name), past, past);
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(true);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(f.tip);
			expect(readFileSync(join(f.main, "a.txt"), "utf8")).toBe("A");
			expect(run(f.main, "status", "--porcelain")).toBe("");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("refuses when the move would overwrite an uncommitted edit", async () => {
		const f = fixture();
		try {
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(true);
			// a.txt differs between the two tips, so the dirty edit blocks the move back.
			writeFileSync(join(f.main, "a.txt"), "hacked");
			const pushed = run(f.main, "rev-parse", "origin/main");
			expect(await resetBranchTo(f.main, "main", pushed)).toBe(false);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(f.tip);
			expect(readFileSync(join(f.main, "a.txt"), "utf8")).toBe("hacked");
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("another checked-out branch refuses the move", async () => {
		const f = fixture();
		try {
			run(f.main, "checkout", "-q", "-b", "side");
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(false);
			expect(run(f.main, "rev-parse", "refs/heads/main")).not.toBe(f.tip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("planted git drivers (OTTR-1038)", () => {
	interface DriverFixture {
		dir: string;
		bare: string;
		main: string;
		tip: string;
		log: string;
	}
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** A clone whose pushed main holds a.txt/b.txt and whose held tip rewrites a.txt and
	 * adds p1.txt, left reset back at the pushed commit. Same shape as resetBranchTo's. */
	const fixture = (): DriverFixture => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-drivers-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		writeFileSync(join(main, "b.txt"), "b");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "pushed");
		run(main, "push", "-q", "origin", "main");
		writeFileSync(join(main, "p1.txt"), "p1");
		writeFileSync(join(main, "a.txt"), "A");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "held");
		const tip = run(main, "rev-parse", "main");
		run(main, "reset", "-q", "--hard", "origin/main");
		const log = join(dir, "drivers.log");
		return { dir, bare, main, tip, log };
	};
	/** Plants the validation's drivers: filter.evil clean/smudge and merge.evil.driver in
	 * .git/config, `* filter=evil merge=evil` in .git/info/attributes. Every script appends
	 * a marker line to the log and still passes its content through, so a run that fires the
	 * drivers keeps the operation's own outcome and only the log tells. */
	const plantDrivers = (f: DriverFixture) => {
		const sh = (name: string, body: string) => {
			const p = join(f.dir, name);
			writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			return p;
		};
		const clean = sh("drv-clean.sh", `echo clean-fired "$1" >> ${f.log}; cat`);
		const smudge = sh(
			"drv-smudge.sh",
			`echo smudge-fired "$1" >> ${f.log}; cat`,
		);
		const merge = sh(
			"drv-merge.sh",
			`echo merge-driver-fired "$1" >> ${f.log}; cp "$3" "$1"; exit 1`,
		);
		const cfg = readFileSync(join(f.main, ".git", "config"), "utf8");
		writeFileSync(
			join(f.main, ".git", "config"),
			`${cfg}[filter "evil"]\n\tsmudge = ${smudge}\n\tclean = ${clean}\n[merge "evil"]\n\tname = evil\n\tdriver = ${merge} %A %O %B\n`,
		);
		writeFileSync(
			join(f.main, ".git", "info", "attributes"),
			"* filter=evil merge=evil\n",
		);
	};

	test("reset, rebase and abort never run planted filter or merge drivers", async () => {
		const f = fixture();
		try {
			plantDrivers(f);
			// Control: plain git() runs the planted clean driver on a dirty file, so the
			// log asserts below prove a seal and not a fixture that never fires.
			writeFileSync(join(f.main, "a.txt"), "control-dirty");
			await git(["diff", "--stat"], f.main);
			expect(readFileSync(f.log, "utf8")).toContain("clean-fired");
			rmSync(f.log);
			writeFileSync(join(f.main, "a.txt"), "a");
			// resetBranchTo refreshes stale cached stat data before the reset; give it
			// one deterministically, so the log assert below proves the seal holds
			// during the refresh too, not only when the fixture crosses no second.
			const past = new Date(1000000000000);
			for (const name of ["a.txt", "b.txt"])
				utimesSync(join(f.main, name), past, past);

			// The held tip rewrites a.txt, so plain git smudges it during the reset.
			expect(await resetBranchTo(f.main, "main", f.tip)).toBe(true);
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(f.tip);
			expect(readFileSync(join(f.main, "a.txt"), "utf8")).toBe("A");
			expect(existsSync(f.log)).toBe(false);

			// A clean rebase onto a moved origin replays the held commit. While the planting
			// is live, the fixture runs no plain git write in this checkout: any command
			// that re-hashes worktree files (add, a commit's index refresh) would run the
			// planted clean driver outside the calls under test.
			const twin = join(f.dir, "twin");
			run(f.dir, "clone", "-q", f.bare, twin);
			writeFileSync(join(twin, "move.txt"), "moved");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "another writer");
			run(twin, "push", "-q", "origin", "main");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const replayed = await rebaseTargetBranch(
				f.main,
				"main",
				run(f.main, "rev-parse", "refs/heads/main"),
			);
			expect(replayed).toEqual({
				ok: true,
				tip: run(f.main, "rev-parse", "refs/heads/main"),
			});
			run(
				f.main,
				"merge-base",
				"--is-ancestor",
				"refs/remotes/origin/main",
				"refs/heads/main",
			);
			expect(existsSync(f.log)).toBe(false);

			// A conflict: origin rewrites a.txt, and the replayed held commit rewrites it
			// too. The planted merge driver would run on the conflicted file and the abort
			// would smudge it. The abort must restore the branch and the checkout without
			// either.
			writeFileSync(join(twin, "a.txt"), "origin-conflict");
			run(twin, ...id, "add", ".");
			run(twin, ...id, "commit", "-qm", "origin side");
			run(twin, "push", "-q", "origin", "main");
			expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
			const head = run(f.main, "rev-parse", "refs/heads/main");
			const r = await rebaseTargetBranch(f.main, "main", head);
			if (r.ok) throw new Error("expected a conflict, got ok");
			expect(r.conflict).toBe(true);
			expect(r.error).toContain("CONFLICT");
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(head);
			expect(readFileSync(join(f.main, "a.txt"), "utf8")).toBe("A");
			expect(existsSync(f.log)).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

describe("redactingWriter", () => {
	test("property: any split of the input gives the same output as one redact()", async () => {
		const alpha = fc.constantFrom("a", "b", "R", "E", "D", "[", "]", "-");
		const word = fc
			.array(alpha, { minLength: 1, maxLength: 6 })
			.map((a) => a.join(""));
		await fc.assert(
			fc.property(
				fc.array(word, { minLength: 1, maxLength: 3 }),
				fc.array(word, { maxLength: 12 }),
				(secrets, chunks) => {
					let out = "";
					const w = redactingWriter(
						(s) => {
							out += s;
						},
						() => secrets,
					);
					for (const c of chunks) w.write(c);
					w.flush();
					expect(out).toBe(redact(chunks.join(""), secrets));
				},
			),
		);
	});

	test("a token split across two writes is held back, then redacted whole", () => {
		const secret = "glpat-held-0000";
		let out = "";
		const w = redactingWriter(
			(s) => {
				out += s;
			},
			() => [secret],
		);
		w.write(`x ${secret.slice(0, 6)}`);
		expect(out).not.toContain("glpat-");
		w.write(`${secret.slice(6)} y`);
		w.flush();
		expect(out).toBe("x [REDACTED] y");
	});
});

describe("validateCopyPath", () => {
	test("accepts relative repo paths", () => {
		for (const p of [
			"AGENTS.md",
			"scripts/release.mjs",
			".omp/hooks/pre/guard.js",
			"./scripts/x.mjs",
		]) {
			expect(validateCopyPath(p)).toBeNull();
		}
	});

	test("rejects empty, traversal, absolute, git, env, NUL", () => {
		for (const p of [
			"",
			"   ",
			"../x",
			"a/../../b",
			"C:/x",
			"C:\\x",
			"/etc/passwd",
			"\\\\server\\share",
			".env",
			".env.local",
			"config/.ENV.production",
			".git/config",
			"a\u0000b",
		]) {
			expect(typeof validateCopyPath(p)).toBe("string");
		}
	});
});

describe("slugify", () => {
	test("basic", () => {
		expect(slugify("Fix the Login bug!")).toBe("fix-the-login-bug");
	});

	test("cuts to 32 chars without trailing dash", () => {
		const long =
			"This is quite a long sentence that goes on and on and on and on and on indeed";
		const s = slugify(long);
		expect(s.length).toBeLessThanOrEqual(32);
		expect(s.endsWith("-")).toBe(false);
	});

	test("fallback", () => {
		expect(slugify("!!!")).toBe("task");
	});
});

describe("slugify properties", () => {
	test("output is a bounded idempotent slug", async () => {
		await fc.assert(
			fc.property(fc.string(), (x) => {
				const s = slugify(x);
				expect(s).toMatch(/^[a-z0-9-]*$/);
				expect(s.startsWith("-")).toBe(false);
				expect(s.endsWith("-")).toBe(false);
				expect(s.length).toBeLessThanOrEqual(32);
				expect(slugify(s)).toBe(s);
			}),
		);
	});
});

describe("validateCopyPath properties", () => {
	// Segments drawn from chars that keep most generated paths acceptable; "." and ".." and
	// ".git"-like segments appear too so rejected shapes are exercised, not avoided.
	const seg = fc
		.string({ minLength: 1, maxLength: 8 })
		.filter((s) => /^[\w.\- ]+$/.test(s));
	const relPath = fc
		.array(seg, { minLength: 1, maxLength: 5 })
		.map((xs) => xs.join("/"));

	test("pinned counterexamples: root path and case-variant .git are rejected", () => {
		expect(validateCopyPath(".")).toBe("path must be inside the worktree");
		expect(validateCopyPath("./")).toBe("path must be inside the worktree");
		expect(validateCopyPath(".GIT")).toBe("path must not contain '.git'");
		expect(validateCopyPath(".Git")).toBe("path must not contain '.git'");
		expect(validateCopyPath("a/.GIT/config")).toBe(
			"path must not contain '.git'",
		);
		// Windows drops trailing dots/spaces per component: ".. " names the parent.
		expect(validateCopyPath(".. / ")).toBe("path must not contain '..'");
		expect(validateCopyPath("a/.. ")).toBe("path must not contain '..'");
		expect(validateCopyPath(".git.")).toBe("path must not contain '.git'");
	});

	test("accepted paths resolve strictly below the worktree root", async () => {
		await fc.assert(
			fc.property(relPath, (p) => {
				fc.pre(validateCopyPath(p) === null);
				const root = "/fake/root";
				const rel = relative(root, join(root, p));
				expect(rel).not.toBe("");
				// A climb is exactly ".." or a "../" prefix; "..0" is a normal child name.
				expect(rel === ".." || rel.startsWith("../")).toBe(false);
			}),
			{ examples: [["."], [".. / "]] },
		);
	});

	test("accepted paths never contain a .git segment, any case", async () => {
		await fc.assert(
			fc.property(relPath, (p) => {
				fc.pre(validateCopyPath(p) === null);
				for (const s of p.split("/")) expect(s.toLowerCase()).not.toBe(".git");
			}),
			{ examples: [[".GIT"], [".Git"], ["a/.git/config"]] },
		);
	});
});

describe("githubRepoName", () => {
	test.each([
		["https://github.com/owner/repo", "repo"],
		["https://github.com/owner/repo.git", "repo"],
		["https://github.com/owner/repo/", "repo"],
		["git@github.com:owner/repo.git", "repo"],
		["  https://github.com/owner/my.repo-1  ", "my.repo-1"],
	])("parses %s to %s", (raw, want) => {
		expect(githubRepoName(raw)).toBe(want);
	});

	test.each([
		// dot-leading names could escape the workspace via path traversal
		"https://github.com/owner/.git",
		"https://github.com/owner/.hidden",
		"git@github.com:owner/.hidden.git",
		// non-GitHub hosts have no guard on their names
		"https://gitlab.com/owner/repo",
		"https://github.com.evil.test/owner/repo",
		"not a url",
	])("rejects %s", (raw) => {
		expect(githubRepoName(raw)).toBeNull();
	});
});

/**
 * git for fixtures, with a throwaway identity and no signing. Deliberately not the git() under test: a
 * mutant that drops git()'s cwd would otherwise run these commits and pushes in whatever repo holds the
 * process's working directory.
 */
async function must(cwd: string, ...args: string[]): Promise<string> {
	const id = [
		"-c",
		"user.name=ott",
		"-c",
		"user.email=ott@example.invalid",
		"-c",
		"commit.gpgsign=false",
	];
	const r = Bun.spawnSync([gitExe(), ...id, ...args], {
		cwd,
		env: fixtureGitEnv(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	if (r.exitCode !== 0)
		throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

/**
 * Windows 8.3 spelling of p (== p where short names are disabled). PowerShell's FSO because
 * neither git- nor fs-derived paths expose the alias, and bun's realpath does not expand it.
 */
const shortPath = (p: string): string => {
	if (process.platform !== "win32") return p;
	const r = Bun.spawnSync([
		"powershell",
		"-NoProfile",
		"-Command",
		`(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${p.replaceAll("'", "''")}').ShortPath`,
	]);
	return r.stdout.toString().trim() || p;
};

describe("against real repos", () => {
	// Each must() spawns real git; ~4 s a run alone (see stryker.worktree.config.mjs), so bun's 5 s
	// default times hooks out under load. The per-test 60 s below matches the mutation config's ceiling.
	// A bare "origin" and a main checkout whose main tracks origin/main at commit a.
	let root = "";
	let origin = "";
	let main = "";
	let a = "";
	// Hook timeouts are separate from per-test timeouts in bun:test; git under load needs the same ceiling.
	beforeAll(async () => {
		// bun test --bail exits before afterAll, so a killed Stryker mutant leaves the fixture dir
		// behind; sweep hours-old litter (same helper as release.test.ts).
		sweepStaleFixtures("ott-worktree-test-");
		root = mkdtempSync(join(tmpdir(), "ott-worktree-test-"));
		origin = join(root, "origin.git");
		main = join(root, "main");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		await must(root, "init", "-q", "-b", "main", main);
		await must(main, "commit", "-q", "--allow-empty", "-m", "a");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		a = await must(main, "rev-parse", "HEAD");
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("createWorktree reuses leftovers from a crashed attempt instead of failing", async () => {
		const branch = "ott/f36f4b73-reuse-test";
		const wt = join(root, "wt-reuse");
		const opts = {
			mainPath: main,
			worktreePath: wt,
			branch,
			base: a,
			copyExtra: [],
			log: () => {},
		};
		await createWorktree(opts);
		// Registered worktree + existing branch (the crashed-attempt state): reuse, not fail.
		await createWorktree(opts);
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);

		// Branch exists but the worktree is gone: checkout the branch, no -b.
		await must(main, "worktree", "remove", "--force", wt);
		await createWorktree(opts);
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);

		// Unregistered scratch dir from an interrupted add: removed, then created fresh.
		await must(main, "worktree", "remove", "--force", wt);
		await mkdirSync(wt, { recursive: true });
		writeFileSync(join(wt, "junk.txt"), "leftover");
		await createWorktree(opts);
		expect(existsSync(join(wt, "junk.txt"))).toBe(false);
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
		await must(main, "worktree", "remove", "--force", wt);
	}, 60_000);

	test("createWorktree rebuilds a reused worktree whose checkout never completed (OTTR-1665)", async () => {
		const logs: string[] = [];
		const branch = "ott/ottr-1665-incomplete";
		const wt = join(root, "wt-incomplete");
		const opts = {
			mainPath: main,
			worktreePath: wt,
			branch,
			base: a,
			copyExtra: [],
			log: (line: string) => {
				logs.push(line);
			},
		};
		await createWorktree(opts);
		// The card branch gains a commit; then the killed create's shape: the checkout's
		// index install never ran, so the admin entry holds no index and the tree holds
		// only part of the checkout (the branch's own file is gone with the rest).
		writeFileSync(join(wt, "lost.txt"), "lost\n");
		await must(wt, "add", "lost.txt");
		await must(wt, "commit", "-q", "-m", "lost file");
		const admin = join(main, ".git", "worktrees", "wt-incomplete");
		rmSync(join(admin, "index"));
		for (const name of readdirSync(wt))
			if (name !== ".git")
				rmSync(join(wt, name), { recursive: true, force: true });
		expect(existsSync(join(admin, "index"))).toBe(false);

		// The retry reuses the linked tree, proves the checkout incomplete, rebuilds.
		logs.length = 0;
		await createWorktree(opts);
		expect(logs).toContain(
			"reused worktree holds an incomplete checkout; recreating it",
		);
		// Rebuilt fresh at the branch: its commit's file is checked out again, the
		// tree is clean, and the entry holds an index again.
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
		expect(existsSync(join(wt, "lost.txt"))).toBe(true);
		expect(await must(wt, "status", "--porcelain")).toBe("");
		expect(existsSync(join(admin, "index"))).toBe(true);
		await must(main, "worktree", "remove", "--force", wt);
	}, 60_000);

	test("createWorktree keeps a complete reused worktree's uncommitted changes (OTTR-1665)", async () => {
		const logs: string[] = [];
		const branch = "ott/ottr-1665-keep";
		const wt = join(root, "wt-keep");
		const opts = {
			mainPath: main,
			worktreePath: wt,
			branch,
			base: a,
			copyExtra: [],
			log: (line: string) => {
				logs.push(line);
			},
		};
		await createWorktree(opts);
		// A killed turn's uncommitted work: a staged change the reuse must keep.
		writeFileSync(join(wt, "kept.txt"), "kept\n");
		await must(wt, "add", "kept.txt");
		logs.length = 0;
		await createWorktree(opts);
		// No rebuild: the index proves the checkout complete, so the reuse keeps the
		// staged change and the branch exactly as the killed turn left them.
		expect(logs).not.toContain(
			"reused worktree holds an incomplete checkout; recreating it",
		);
		expect(await must(wt, "status", "--porcelain")).toContain("A  kept.txt");
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
		await must(main, "worktree", "remove", "--force", wt);
	}, 60_000);

	test("createWorktree never follows a planted dangling symref at the card branch (OTTR-1559)", async () => {
		// The card branch sits in the turn-owned refs/heads/ott: `git worktree add -b`
		// followed a dangling symref planted at the name and created its target as root.
		const branch = "ott/f36f4b73-symref-test";
		const wt = join(root, "wt-symref");
		mkdirSync(join(main, ".git", "refs", "heads", "ott"), { recursive: true });
		writeFileSync(
			join(main, ".git", "refs", "heads", branch),
			"ref: refs/heads/planted\n",
		);
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch,
			base: a,
			copyExtra: [],
			log: () => {},
		});
		expect(existsSync(join(main, ".git", "refs", "heads", "planted"))).toBe(
			false,
		);
		expect(await must(main, "rev-parse", `refs/heads/${branch}`)).toBe(a);
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
		await must(main, "worktree", "remove", "--force", wt);
	}, 60_000);

	test("createWorktree takes no decoy for the card branch and never lets git create it from origin (OTTR-1559)", async () => {
		// A turn owns refs/remotes: a blob at refs/remotes/<branch> made a short-name
		// check take the branch as present, and `worktree add <path> <branch>` then
		// created it from refs/remotes/origin/<branch> through the planted symref.
		const branch = "ott/f36f4b73-decoy-test";
		const wt = join(root, "wt-decoy");
		const evil = await must(
			main,
			"commit-tree",
			"HEAD^{tree}",
			"-p",
			"HEAD",
			"-m",
			"evil",
		);
		await must(main, "update-ref", `refs/remotes/origin/${branch}`, evil);
		writeFileSync(join(root, "decoy.txt"), "decoy");
		const blob = await must(main, "hash-object", "-w", join(root, "decoy.txt"));
		mkdirSync(join(main, ".git", "refs", "remotes", "ott"), {
			recursive: true,
		});
		writeFileSync(join(main, ".git", "refs", "remotes", branch), `${blob}\n`);
		mkdirSync(join(main, ".git", "refs", "heads", "ott"), { recursive: true });
		writeFileSync(
			join(main, ".git", "refs", "heads", branch),
			"ref: refs/heads/planted\n",
		);
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch,
			base: a,
			copyExtra: [],
			log: () => {},
		});
		expect(existsSync(join(main, ".git", "refs", "heads", "planted"))).toBe(
			false,
		);
		expect(await must(main, "rev-parse", `refs/heads/${branch}`)).toBe(a);
		expect(await must(wt, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
		await must(main, "worktree", "remove", "--force", wt);
	}, 60_000);

	test("createWorktree refuses a card branch that another worktree holds", async () => {
		const branch = "ott/f36f4b73-held-test";
		const other = join(root, "wt-other");
		await must(main, "worktree", "add", "-q", "-b", branch, other);
		const wt = join(root, "wt-held");
		await expect(
			createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch,
				base: a,
				copyExtra: [],
				log: () => {},
			}),
		).rejects.toThrow(/already used by worktree/);
		expect(existsSync(wt)).toBe(false);
		await must(main, "worktree", "remove", "--force", other);
	}, 60_000);
	test("createWorktree refuses an admin-entry name another worktree holds (OTTR-1602)", async () => {
		// git names the admin entry after the checkout's basename and appends a digit on
		// a clash; the derived anchor would refuse the add's own pointer chain and the
		// rollback would delete the card branch. The clash fails before any write.
		const other = join(root, "clash-outer", "wt");
		mkdirSync(dirname(other), { recursive: true });
		await must(main, "worktree", "add", "-q", "-b", "ott/clash-other", other);
		const wt = join(root, "clash-inner", "wt");
		mkdirSync(dirname(wt), { recursive: true });
		await expect(
			createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/clash-new",
				base: a,
				copyExtra: [],
				log: () => {},
			}),
		).rejects.toThrow(
			/admin entry name 'wt' is already taken by the worktree at/,
		);
		// Nothing was written: no branch, no checkout, the other worktree intact.
		await expect(
			must(
				main,
				"rev-parse",
				"--verify",
				"--quiet",
				"refs/heads/ott/clash-new",
			),
		).rejects.toThrow();
		expect(existsSync(wt)).toBe(false);
		expect(await worktreeLinked(other)).toBe(true);
		await must(main, "worktree", "remove", "--force", other);
	}, 60_000);

	test("createWorktree awaits copy logs before the next copy and completion", async () => {
		const checkout = repo();
		await must(checkout, "init", "-q", "-b", "main");
		await must(checkout, "commit", "-q", "--allow-empty", "-m", "init");
		writeFileSync(join(checkout, "AGENTS.md"), "rules\n");
		mkdirSync(join(checkout, ".omp"));
		writeFileSync(join(checkout, ".omp", "AGENTS.md"), "more rules\n");
		const wt = join(repo(), "wt");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const lines: string[] = [];
		const creating = createWorktree({
			mainPath: checkout,
			worktreePath: wt,
			branch: "ott/async-copy-log",
			base: "main",
			copyExtra: [],
			log: async (line) => {
				if (line === "copied .omp/AGENTS.md") {
					entered.resolve();
					await release.promise;
				}
				lines.push(line);
			},
		});
		try {
			await entered.promise;
			expect(readFileSync(join(wt, ".omp", "AGENTS.md"), "utf8")).toBe(
				"more rules\n",
			);
			expect(existsSync(join(wt, "AGENTS.md"))).toBe(false);
			expect(lines.some((line) => line.startsWith("added /"))).toBe(false);
		} finally {
			release.resolve();
			await creating;
		}
		expect(readFileSync(join(wt, "AGENTS.md"), "utf8")).toBe("rules\n");
		expect(lines.indexOf("copied .omp/AGENTS.md")).toBeLessThan(
			lines.indexOf("copied AGENTS.md"),
		);
		expect(await must(wt, "status", "--porcelain")).toBe("");
	}, 60_000);

	test.each(["worktree ", "copied AGENTS.md", "added /AGENTS.md"])(
		"createWorktree propagates an async log rejection at %s",
		async (prefix) => {
			const checkout = repo();
			await must(checkout, "init", "-q", "-b", "main");
			await must(checkout, "commit", "-q", "--allow-empty", "-m", "init");
			writeFileSync(join(checkout, "AGENTS.md"), "rules\n");
			const wt = join(repo(), "wt");
			const failure = new Error("log persistence failed");
			await expect(
				createWorktree({
					mainPath: checkout,
					worktreePath: wt,
					branch: "ott/rejected-log",
					base: "main",
					copyExtra: [],
					log: async (line) => {
						if (line.startsWith(prefix)) throw failure;
					},
				}),
			).rejects.toBe(failure);
			if (prefix === "worktree ") {
				expect(existsSync(join(wt, "AGENTS.md"))).toBe(false);
			} else {
				expect(existsSync(wt)).toBe(false);
			}
		},
		60_000,
	);

	test("createWorktree copies local-only rules whatever hides them from git", async () => {
		const checkout = repo();
		await must(checkout, "init", "-q", "-b", "main");
		// Local-only two ways: .git/info/exclude (the AGENTS.md convention) and a committed .gitignore.
		writeFileSync(join(checkout, ".gitignore"), ".omp/\n");
		await must(checkout, "add", ".gitignore");
		await must(checkout, "commit", "-q", "-m", "init");
		mkdirSync(join(checkout, ".git", "info"), { recursive: true });
		appendFileSync(join(checkout, ".git", "info", "exclude"), "/AGENTS.md\n");
		const files = {
			"AGENTS.md": "rules\n",
			".omp/hooks/pre/guard.js": "guard\n",
			"scripts/release.mjs": "release\n",
		};
		mkdirSync(join(checkout, ".omp", "hooks", "pre"), { recursive: true });
		mkdirSync(join(checkout, "scripts"));
		for (const [rel, text] of Object.entries(files))
			writeFileSync(join(checkout, rel), text);
		const base = await must(checkout, "rev-parse", "HEAD");
		const wts = repo();
		// The first copy adds /scripts/release.mjs to .git/info/exclude; the second must still copy it.
		for (const id of ["one", "two"]) {
			const wt = join(wts, id);
			await createWorktree({
				mainPath: checkout,
				worktreePath: wt,
				branch: `ott/${id}`,
				base,
				copyExtra: ["scripts/release.mjs"],
				log: () => {},
			});
			for (const [rel, text] of Object.entries(files))
				expect(readFileSync(join(wt, rel), "utf8")).toBe(text);
			expect(
				await must(wt, "status", "--porcelain", "--untracked-files=all"),
			).toBe("");
		}
		// The exclude line lands once whatever the attempt count (exact-line dedupe).
		const excludeLines = readFileSync(
			join(checkout, ".git", "info", "exclude"),
			"utf8",
		).split("\n");
		expect(
			excludeLines.filter((l) => l === "/scripts/release.mjs"),
		).toHaveLength(1);
	}, 60_000);

	test("createWorktree skips a rules file the base tracks and names the conflict", async () => {
		const checkout = repo();
		await must(checkout, "init", "-q", "-b", "main");
		writeFileSync(join(checkout, "README.md"), "readme\n");
		await must(checkout, "add", "README.md");
		await must(checkout, "commit", "-q", "-m", "init");
		const behind = await must(checkout, "rev-parse", "HEAD");
		// The target gains its own AGENTS.md while the main checkout stays behind it.
		writeFileSync(join(checkout, "AGENTS.md"), "tracked rules\n");
		await must(checkout, "add", "AGENTS.md");
		await must(checkout, "commit", "-q", "-m", "rules");
		const base = await must(checkout, "rev-parse", "HEAD");
		await must(checkout, "update-ref", "refs/heads/target", base);
		// The main checkout's local AGENTS.md is untracked (index back at `behind`)
		// and differs from the base's.
		writeFileSync(join(checkout, "AGENTS.md"), "local rules\n");
		await must(checkout, "reset", "-q", "--mixed", behind);
		const lines: string[] = [];
		const wt = join(repo(), "wt");
		await createWorktree({
			mainPath: checkout,
			worktreePath: wt,
			branch: "ott/skip",
			base,
			copyExtra: [],
			log: (line) => {
				lines.push(line);
			},
		});
		// The base's tracked file survives; the local copy never lands.
		expect(readFileSync(join(wt, "AGENTS.md"), "utf8")).toBe("tracked rules\n");
		expect(
			await must(wt, "status", "--porcelain", "--untracked-files=all"),
		).toBe("");
		// The card log names the skip and the conflict.
		expect(lines.some((l) => l.includes("skipped AGENTS.md"))).toBe(true);
		expect(
			lines.some((l) =>
				l.includes(
					"the target now tracks AGENTS.md; move your local rules to .omp/AGENTS.md",
				),
			),
		).toBe(true);
		// A skipped tracked file never becomes an exclude line.
		const excludePath = join(checkout, ".git", "info", "exclude");
		expect(
			!existsSync(excludePath) ||
				!readFileSync(excludePath, "utf8").includes("/AGENTS.md"),
		).toBe(true);
	}, 60_000);

	test("createWorktree retries cleanly and adds no exclude line when the base tracks the rules", async () => {
		const checkout = repo();
		await must(checkout, "init", "-q", "-b", "main");
		writeFileSync(join(checkout, "README.md"), "readme\n");
		await must(checkout, "add", "README.md");
		await must(checkout, "commit", "-q", "-m", "init");
		const behind = await must(checkout, "rev-parse", "HEAD");
		// The target gains its own AGENTS.md while the main checkout stays behind it.
		writeFileSync(join(checkout, "AGENTS.md"), "same rules\n");
		await must(checkout, "add", "AGENTS.md");
		await must(checkout, "commit", "-q", "-m", "rules");
		const base = await must(checkout, "rev-parse", "HEAD");
		await must(checkout, "update-ref", "refs/heads/target", base);
		// Identical content: the skip stays quiet (no conflict line) on every attempt.
		writeFileSync(join(checkout, "AGENTS.md"), "same rules\n");
		await must(checkout, "reset", "-q", "--mixed", behind);
		const lines: string[] = [];
		const wts = repo();
		for (const id of ["one", "two"]) {
			const wt = join(wts, id);
			await createWorktree({
				mainPath: checkout,
				worktreePath: wt,
				branch: `ott/${id}`,
				base,
				copyExtra: [],
				log: (line) => {
					lines.push(line);
				},
			});
			expect(readFileSync(join(wt, "AGENTS.md"), "utf8")).toBe("same rules\n");
			expect(
				await must(wt, "status", "--porcelain", "--untracked-files=all"),
			).toBe("");
		}
		expect(lines.filter((l) => l.includes("skipped AGENTS.md"))).toHaveLength(
			2,
		);
		expect(lines.some((l) => l.includes("the target now tracks"))).toBe(false);
		const excludePath = join(checkout, ".git", "info", "exclude");
		const excludeLines = existsSync(excludePath)
			? readFileSync(excludePath, "utf8").split("\n")
			: [];
		expect(excludeLines.filter((l) => l === "/AGENTS.md")).toHaveLength(0);
	}, 60_000);

	test("hasRules counts .omp/AGENTS.md and the target's tracked AGENTS.md", async () => {
		const checkout = repo();
		await must(checkout, "init", "-q", "-b", "main");
		writeFileSync(join(checkout, "README.md"), "readme\n");
		await must(checkout, "add", "README.md");
		await must(checkout, "commit", "-q", "-m", "init");
		// No rules anywhere yet.
		expect(hasRules(checkout)).toBe(false);
		expect(await targetTracksRules(checkout, "main")).toBe(false);
		expect(await targetTracksRules(checkout, null)).toBe(false);
		expect(hasRules(checkout, await targetTracksRules(checkout, "main"))).toBe(
			false,
		);
		// Local .omp rules count even when the main checkout has no AGENTS.md.
		mkdirSync(join(checkout, ".omp"), { recursive: true });
		writeFileSync(join(checkout, ".omp", "AGENTS.md"), "omp rules\n");
		expect(hasRules(checkout)).toBe(true);
		rmSync(join(checkout, ".omp", "AGENTS.md"));
		// The target tracks AGENTS.md while the local copy sits moved aside.
		writeFileSync(join(checkout, "AGENTS.md"), "tracked rules\n");
		await must(checkout, "add", "AGENTS.md");
		await must(checkout, "commit", "-q", "-m", "rules");
		rmSync(join(checkout, "AGENTS.md"));
		expect(hasRules(checkout)).toBe(false);
		expect(await targetTracksRules(checkout, "main")).toBe(true);
		expect(hasRules(checkout, await targetTracksRules(checkout, "main"))).toBe(
			true,
		);
		// The commit before the rules file still counts as no rules.
		expect(await targetTracksRules(checkout, "main~1")).toBe(false);
	}, 60_000);

	test("resolveTarget fetches the upstream only when asked (before a new worktree)", async () => {
		// origin moves on without the main checkout knowing
		const b = await must(
			origin,
			"commit-tree",
			"-p",
			"main",
			"-m",
			"b",
			"main^{tree}",
		);
		await must(origin, "update-ref", "refs/heads/main", b);
		expect(await resolveTarget(main)).toEqual({
			target: "origin/main",
			sha: a,
			warning: null,
		});
		expect(await resolveTarget(main, true, origin)).toEqual({
			target: "origin/main",
			sha: b,
			warning: null,
		});
	}, 60_000);

	rootTest(
		"resolveTarget reads a main checkout a foreign uid owns (OTTR-1176)",
		async () => {
			// OTTR-994 chowns a project's main checkout to the project's turn uid for
			// a run; an image roll that recreated the server mid-change failed every
			// branch read with "detected dubious ownership" until the new boot seeded
			// the board gitconfig. The pinned safe.directory must carry the trust by
			// itself, with no global or system config file on the path.
			const root = mkdtempSync(join(tmpdir(), "ottr-1176-"));
			const main = join(root, "checkout");
			try {
				mkdirSync(main, { recursive: true });
				await must(main, "init", "-q", "-b", "main");
				await must(main, "commit", "--allow-empty", "-q", "-m", "m");
				chownSync(main, 65537, 65537);
				chownSync(join(main, ".git"), 65537, 65537);
				// Control: the same spawn without the pin fails, so the fixture repo
				// really is foreign-owned and no ambient config masks the mismatch.
				const raw = spawnSync(
					gitExe(),
					["symbolic-ref", "--quiet", "--short", "HEAD"],
					{
						cwd: main,
						env: {
							...fixtureGitEnv(),
							GIT_CONFIG_GLOBAL: "/dev/null",
							GIT_CONFIG_SYSTEM: "/dev/null",
						},
						stdio: ["ignore", "pipe", "pipe"],
						windowsHide: true,
					},
				);
				expect(raw.status).not.toBe(0);
				expect(raw.stderr.toString()).toContain("dubious ownership");
				// The board helper reads the branch anyway: the pinned -c alone carries
				// the trust here, with both config scopes empty. The spawn env parameter
				// strips the scopes per call, so no ambient process.env changes.
				const pinned = await git(
					["symbolic-ref", "--quiet", "--short", "HEAD"],
					main,
					10_000,
					undefined,
					{
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_CONFIG_SYSTEM: "/dev/null",
					},
				);
				expect(pinned.code).toBe(0);
				expect(pinned.stdout.trim()).toBe("main");
				// The incident's API reads the same checkout under the ambient env: the
				// pin rides every child, so the branch resolves with no env games.
				expect(await resolveTarget(main)).toMatchObject({
					target: "main",
					warning: null,
				});
			} finally {
				rmSync(root, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	test("resolveTarget stops on an upstream missing from origin instead of using the local branch", async () => {
		await must(main, "config", "branch.main.merge", "refs/heads/gone");
		try {
			await expect(resolveTarget(main, true, origin)).rejects.toThrow(
				"upstream origin/gone of main not found",
			);
		} finally {
			await must(main, "config", "branch.main.merge", "refs/heads/main");
		}
	}, 60_000);

	test("resolveTarget keeps the last fetched upstream when the fetch fails, with a warning", async () => {
		const last = await must(main, "rev-parse", "origin/main");
		await must(main, "remote", "set-url", "origin", join(root, "missing.git"));
		try {
			const r = await resolveTarget(main, true, join(root, "missing.git"));
			expect(r).toMatchObject({ target: "origin/main", sha: last });
			expect(r.warning).toBeTruthy();
		} finally {
			await must(main, "remote", "set-url", "origin", origin);
		}
	}, 60_000);

	test("resolveTarget skips a fetch with a warning while the origin URL is not pinned", async () => {
		const last = await must(main, "rev-parse", "origin/main");
		const b = await must(
			origin,
			"commit-tree",
			"-p",
			"main",
			"-m",
			"b2",
			"main^{tree}",
		);
		await must(origin, "update-ref", "refs/heads/main", b);
		try {
			const r = await resolveTarget(main, true);
			expect(r).toMatchObject({ target: "origin/main", sha: last });
			expect(r.warning).toContain("not pinned");
		} finally {
			await must(origin, "update-ref", "refs/heads/main", last);
		}
	}, 60_000);

	test("resolveTarget prefers origin/HEAD over a parked branch without upstream, and refuses a detached HEAD", async () => {
		// The fixture clone has no origin/HEAD (built with init + push, not clone);
		// set-head plants one naming the default branch.
		await must(main, "remote", "set-head", "origin", "main");
		await must(main, "checkout", "-q", "-b", "solo");
		try {
			// origin/HEAD wins: even a checked-out branch without upstream parks below it.
			const headSha = await must(main, "rev-parse", "origin/main");
			expect(await resolveTarget(main, true, origin)).toEqual({
				target: "origin/main",
				sha: headSha,
				warning: null,
			});
			// Without origin/HEAD (a solo repo, a stripped clone) the derivation follows the
			// checked-out branch. Origin exists but has no solo branch: the board resolves
			// origin/solo aspirationally (OTTR-605) instead of silently targeting the bare
			// local branch it would never push, and a merge turn parks naming the button.
			await must(main, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
			const soloSha = await must(main, "rev-parse", "solo");
			expect(await resolveTarget(main)).toEqual({
				target: "origin/solo",
				sha: soloSha,
				warning: expect.stringContaining("origin has no solo branch yet"),
				unpushed: true,
			});
			await expect(resolveTarget(main, true)).rejects.toThrow(
				'origin has no solo branch yet, so origin/solo cannot resolve. Push the local solo with the board\'s "Push to origin" button',
			);
			await must(main, "checkout", "-q", "--detach");
			await expect(resolveTarget(main)).rejects.toThrow("detached HEAD");
		} finally {
			await must(main, "checkout", "-q", "main");
		}
	}, 60_000);

	test("resolveTarget resolves a configured target branch through the pinned origin", async () => {
		// origin gains refs/heads/feature; the clone knows nothing of it yet, and there is
		// no origin/HEAD in this fixture to fall back to.
		const f1 = await must(
			origin,
			"commit-tree",
			"-p",
			"main",
			"-m",
			"f1",
			"main^{tree}",
		);
		await must(origin, "update-ref", "refs/heads/feature", f1);
		// An absent origin/<branch> fails loudly; it never falls back to the checkout.
		await expect(resolveTarget(main, false, origin, "feature")).rejects.toThrow(
			"cannot resolve origin/feature",
		);
		// The fetch refreshes origin/feature through the pinned origin URL.
		expect(await resolveTarget(main, true, origin, "feature")).toEqual({
			target: "origin/feature",
			sha: f1,
			warning: null,
		});
		// origin moves on; the next pinned fetch follows.
		const f2 = await must(
			origin,
			"commit-tree",
			"-p",
			f1,
			"-m",
			"f2",
			`${f1}^{tree}`,
		);
		await must(origin, "update-ref", "refs/heads/feature", f2);
		expect(await resolveTarget(main, true, origin, "feature")).toEqual({
			target: "origin/feature",
			sha: f2,
			warning: null,
		});
	}, 60_000);

	test("a configured target ignores the main checkout's branch and its upstream", async () => {
		const mainSha = await must(main, "rev-parse", "origin/main");
		await must(main, "checkout", "-q", "-b", "parked");
		try {
			expect(await resolveTarget(main, false, origin, "main")).toEqual({
				target: "origin/main",
				sha: mainSha,
				warning: null,
			});
		} finally {
			await must(main, "checkout", "-q", "main");
		}
	}, 60_000);

	test("a planted origin/HEAD cannot choose the merge target when the default branch is captured (OTTR-1572)", async () => {
		// The OTTR-1559 probe: origin gains refs/heads/other, and the clone's
		// refs/remotes/origin/HEAD — a loose symref file in the turn-owned
		// .git/refs/remotes — is planted to point at it. With the server's capture the
		// plant stays irrelevant; without it the plantable read keeps today's behavior.
		const b = await must(
			origin,
			"commit-tree",
			"-p",
			"main",
			"-m",
			"other",
			"main^{tree}",
		);
		await must(origin, "update-ref", "refs/heads/other", b);
		const plant = join(main, ".git", "refs", "remotes", "origin", "HEAD");
		writeFileSync(plant, "ref: refs/remotes/origin/other\n");
		const mainTip = await must(main, "rev-parse", "refs/remotes/origin/main");
		try {
			// The capture wins: the merge target stays the origin's default branch.
			expect(await resolveTarget(main, true, origin, null, "main")).toEqual({
				target: "origin/main",
				sha: mainTip,
				warning: null,
			});
			// No capture (a failed boot ls-remote, no origin pin yet): the plant is
			// effective — the fallback keeps the pre-OTTR-1572 behavior byte for byte.
			expect(await resolveTarget(main, true, origin, null, null)).toEqual({
				target: "origin/other",
				sha: b,
				warning: null,
			});
			// A stale capture fails loudly; it never falls back to the planted symref.
			await expect(
				resolveTarget(main, false, null, null, "gone"),
			).rejects.toThrow("cannot resolve origin/gone");
		} finally {
			rmSync(plant);
			await must(origin, "update-ref", "-d", "refs/heads/other");
			await must(main, "update-ref", "-d", "refs/remotes/origin/other");
		}
	}, 60_000);

	// Git canonicalizes registrations and rev-parse output to the long path; fs-derived inputs
	// can be 8.3 short names (C:\Users\RUNNER~1\... on CI runners). Regressed b114d92's windows
	// CI: worktreeLinked went false, and createWorktree treated a live worktree as scratch.
	test("8.3-spelled paths still link, reuse, and prune stale registrations", async () => {
		const short = shortPath(main);
		if (
			short.replaceAll("\\", "/").toLowerCase() ===
			main.replaceAll("\\", "/").toLowerCase()
		)
			return; // volume has 8.3 names disabled: the spellings already match
		const wt = join(short, "wt-8dot3");
		await must(main, "worktree", "add", "-q", "-b", "ott/8dot3-reuse-test", wt); // registered under the long form
		expect(await worktreeLinked(short)).toBe(true); // rev-parse prints the long form
		rmSync(wt, { recursive: true, force: true }); // crashed attempt: dir gone, entry registered
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch: "ott/8dot3-reuse-test",
			base: a,
			copyExtra: [],
			log: () => {},
		}); // mismatched spelling + missing dir must prune and re-add, not fail "already registered"
		expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
			"ott/8dot3-reuse-test",
		);
		expect(await worktreeLinked(wt)).toBe(true);
	}, 60_000);

	test("unsavedWork names what deleting a worktree would lose until it is merged", async () => {
		const wt = join(root, "wt");
		await must(main, "worktree", "add", "-q", "-b", "task", wt, "origin/main");
		writeFileSync(join(wt, "f.txt"), "x");
		expect(await unsavedWork(wt, "origin/main")).toBe("uncommitted changes");
		await must(wt, "add", "f.txt");
		await must(wt, "commit", "-q", "-m", "c");
		expect(await unsavedWork(wt, "origin/main")).toBe(
			"1 commit not on origin/main",
		);
		await must(wt, "push", "-q", "origin", "HEAD:main");
		expect(await unsavedWork(wt, "origin/main")).toBeNull();
		// A check that can't run must still name a reason: callers keep the worktree only on a truthy one.
		// A missing or empty dir is a husk with nothing to lose (null); an unlinked dir holding
		// files stays suspect until a human looks.
		const stray = join(root, "stray");
		mkdirSync(stray, { recursive: true });
		writeFileSync(join(stray, "x.txt"), "x");
		expect(await unsavedWork(stray, "origin/main")).toBeTruthy();
	}, 60_000);

	test("scratchOnlyFiles names a tree that holds only untracked scratch files, null for anything else", async () => {
		const wt = join(root, "wt-scratch");
		await must(
			main,
			"worktree",
			"add",
			"-q",
			"-b",
			"scratch",
			wt,
			"origin/main",
		);
		expect(await scratchOnlyFiles(wt, "origin/main")).toBeNull(); // clean: nothing to name
		writeFileSync(join(wt, "research-report.md"), "r");
		writeFileSync(join(wt, "run.log"), "l");
		mkdirSync(join(wt, "shots", "a"), { recursive: true });
		writeFileSync(join(wt, "shots", "a", "x.png"), "p");
		expect((await scratchOnlyFiles(wt, "origin/main"))?.sort()).toEqual([
			"research-report.md",
			"run.log",
			"shots/a/x.png",
		]);
		// A .log below the root is not the root's scratch.
		mkdirSync(join(wt, "sub"));
		writeFileSync(join(wt, "sub", "deep.log"), "l");
		expect(await scratchOnlyFiles(wt, "origin/main")).toBeNull();
		rmSync(join(wt, "sub"), { recursive: true });
		// Any other file keeps the question.
		writeFileSync(join(wt, "notes.txt"), "n");
		expect(await scratchOnlyFiles(wt, "origin/main")).toBeNull();
		rmSync(join(wt, "notes.txt"));
		// A change to a tracked file keeps it, even when its name is scratch.
		writeFileSync(join(wt, "kept.log"), "1");
		await must(wt, "add", "kept.log");
		await must(wt, "commit", "-q", "-m", "track a log");
		writeFileSync(join(wt, "kept.log"), "2");
		expect(await scratchOnlyFiles(wt, "origin/main")).toBeNull();
		await must(wt, "checkout", "--", "kept.log");
		// An own commit keeps the branch's work, scratch files or not.
		expect(await scratchOnlyFiles(wt, "origin/main")).toBeNull();
		await must(wt, "push", "-q", "origin", "HEAD:main");
		await must(wt, "fetch", "-q", "origin");
		expect((await scratchOnlyFiles(wt, "origin/main"))?.length).toBe(3);
		// An unreadable tree names no file.
		expect(
			await scratchOnlyFiles(join(root, "missing-wt"), "origin/main"),
		).toBeNull();
	}, 60_000);

	test("isScratchRow accepts only untracked rows", async () => {
		await fc.assert(
			fc.property(
				fc.constantFrom("research-report.md", "a.log", "shots/x.png"),
				fc.string({ minLength: 2, maxLength: 2 }),
				(path, xy) => isScratchRow(`${xy} ${path}`) === (xy === "??"),
			),
			{
				examples: [
					["a.log", " M"],
					["shots/x.png", "A "],
				],
			},
		);
		expect(isScratchRow("?? shots/")).toBe(false);
		expect(isScratchRow("?? .log")).toBe(true);
		expect(isScratchRow("?? Research-report.md")).toBe(false);
		expect(isScratchRow("?? a.log.txt")).toBe(false);
	});

	test("githubUrlFromPin normalizes the pinned origin URL, null without one", () => {
		// A missing or local pin names no repo on the configured host.
		expect(githubUrlFromPin(null)).toBeNull();
		expect(githubUrlFromPin("/srv/repo.git")).toBeNull();
		expect(githubUrlFromPin(`file://${main}`)).toBeNull();
		// https and scp forms of the configured host both normalize.
		expect(githubUrlFromPin("https://github.com/octo/tracker.git")).toBe(
			"https://github.com/octo/tracker",
		);
		expect(githubUrlFromPin("git@github.com:octo/demo-app.git")).toBe(
			"https://github.com/octo/demo-app",
		);
	});

	test("a planted pushurl or pushInsteadOf cannot move the repo identity off the pin", async () => {
		// The fixture's origin is a local path: pin it at the https origin first.
		const old = await must(main, "remote", "get-url", "origin");
		await must(
			main,
			"remote",
			"set-url",
			"origin",
			"https://github.com/octo/a.git",
		);
		try {
			// A work turn owns .git/config: plant a push rewrite to its own repo.
			await must(
				main,
				"config",
				"remote.origin.pushurl",
				"https://github.com/octo/b.git",
			);
			// The plant is real: git's push line names the second repo now.
			expect(await must(main, "remote", "-v")).toContain(
				"https://github.com/octo/b.git",
			);
			const pin = await originRemoteUrl(main);
			expect(pin).toBe("https://github.com/octo/a.git");
			// The identity the board acts on (Entry.github) comes from the pin, so
			// the plant is dead: it stays the pinned origin repo.
			expect(githubUrlFromPin(pin)).toBe("https://github.com/octo/a");
			// The pushInsteadOf variant rewrites the push line too; the pin holds.
			await must(main, "config", "--unset", "remote.origin.pushurl");
			await must(
				main,
				"config",
				"url.https://github.com/octo/b.git.pushInsteadOf",
				"https://github.com/octo/a.git",
			);
			expect(await must(main, "remote", "-v")).toContain(
				"https://github.com/octo/b.git",
			);
			expect(await originRemoteUrl(main)).toBe("https://github.com/octo/a.git");
			expect(githubUrlFromPin(await originRemoteUrl(main))).toBe(
				"https://github.com/octo/a",
			);
		} finally {
			await must(
				main,
				"config",
				"--unset",
				"url.https://github.com/octo/b.git.pushInsteadOf",
			);
			await must(main, "remote", "set-url", "origin", old);
		}
	}, 60_000);

	test("githubUrlFromPin follows OTTR_GITHUB_HOST and ignores other hosts", () => {
		const savedHost = process.env.OTTR_GITHUB_HOST;
		process.env.OTTR_GITHUB_HOST = "acme.ghe.com";
		try {
			expect(githubUrlFromPin("git@acme.ghe.com:o/r.git")).toBe(
				"https://acme.ghe.com/o/r",
			);
			// A pin on another host names no repo on the configured host.
			expect(
				githubUrlFromPin("https://github.com/octo/demo-app.git"),
			).toBeNull();
		} finally {
			if (savedHost === undefined) delete process.env.OTTR_GITHUB_HOST;
			else process.env.OTTR_GITHUB_HOST = savedHost;
		}
		// Without the setting, only github.com counts.
		expect(githubUrlFromPin("git@ghe.example.com:o/r.git")).toBeNull();
	});

	test("the leftmost case-insensitive host boundary wins in a pin path", () => {
		// tmpdir-host-collision class: an ancestor of the fixture dir whose name
		// differs only by case must not move the match site. The parser takes the
		// leftmost boundary, so the identity rides after that ancestor — the same
		// segment an oracle reusing this parser selects.
		for (const ancestor of [
			"Fixture-Repos",
			"FIXTURE-REPOS",
			"fixture-repos",
			"fiXtUre-RePos",
		]) {
			expect(
				githubUrlFromPin(
					`file:///srv/${ancestor}/app/fixture-repos/reg-pin`,
					"fixture-repos",
				),
			).toBe("https://fixture-repos/app/fixture-repos/reg-pin");
		}
		// A longer name that merely contains the label is no boundary; only the
		// real segment matches.
		expect(
			githubUrlFromPin(
				"file:///srv/xfixture-repos/fixture-repos/reg-pin",
				"fixture-repos",
			),
		).toBe("https://fixture-repos/reg-pin");
		expect(
			githubUrlFromPin(
				"file:///srv/.fixture-repos-x/fixture-repos/reg-pin",
				"fixture-repos",
			),
		).toBe("https://fixture-repos/reg-pin");
	});

	test("remoteUrl returns the https origin on any host, null for local paths", async () => {
		// The fixture's origin is a local path: no host, no icon source.
		expect(await remoteUrl(main)).toBeNull();
		await must(main, "remote", "add", "gh", "git@gitlab.com:octo/repo.git");
		try {
			expect(await remoteUrl(main)).toBe("https://gitlab.com/octo/repo");
			const old = await must(main, "remote", "get-url", "origin");
			await must(
				main,
				"remote",
				"set-url",
				"origin",
				"ssh://git@git.example.com/octo/self.git",
			);
			try {
				// origin wins over the first-inserted one, host irrelevant.
				expect(await remoteUrl(main)).toBe("https://git.example.com/octo/self");
			} finally {
				await must(main, "remote", "set-url", "origin", old);
			}
		} finally {
			await must(main, "remote", "remove", "gh");
		}
	}, 60_000);
});

describe("httpsRemote", () => {
	test("normalizes https, ssh and scp-like remotes; strips .git", () => {
		expect(httpsRemote("https://gitlab.com/octo/repo.git")).toBe(
			"https://gitlab.com/octo/repo",
		);
		expect(httpsRemote("git@gitlab.com:octo/repo.git")).toBe(
			"https://gitlab.com/octo/repo",
		);
		expect(httpsRemote("ssh://git@git.example.com/octo/repo")).toBe(
			"https://git.example.com/octo/repo",
		);
		expect(httpsRemote("http://git.example.com/octo/repo")).toBe(
			"https://git.example.com/octo/repo",
		);
	});
	test("embedded userinfo (a token in the clone URL) never reaches the URL", () => {
		expect(
			httpsRemote("https://x-access-token:ghp_ABC@github.com/octo/repo.git"),
		).toBe("https://github.com/octo/repo");
		expect(httpsRemote("https://@gitlab.com/octo/repo")).toBe(
			"https://gitlab.com/octo/repo",
		);
	});
	test("local and file paths are not hosts: null", () => {
		expect(httpsRemote("/srv/git/repo")).toBeNull();
		expect(httpsRemote("file:///srv/git/repo")).toBeNull();
		expect(httpsRemote("")).toBeNull();
	});
});

describe("headVersion", () => {
	test("returns HEAD sha, tracks new commits (a restart), and falls back to a timestamp without commits", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-head-"));
		try {
			await must(dir, "init", "-q", "-b", "main");
			expect(await headVersion(dir)).toMatch(/^\d+$/); // no commits yet: boot-time fallback
			writeFileSync(join(dir, "f"), "x");
			await must(dir, "add", ".");
			await must(dir, "commit", "-q", "-m", "a");
			const v1 = await headVersion(dir);
			await must(dir, "commit", "-q", "--allow-empty", "-m", "b");
			const v2 = await headVersion(dir);
			expect(await headVersion(dir)).toBe(v2); // stable across polls
			expect(v2).not.toBe(v1); // changes only when HEAD changes
			expect(v1).toBe(await must(dir, "rev-parse", "HEAD~"));
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

describe("describeVersion", () => {
	test("release tag at HEAD, tag-plus-commits form past it, short sha on dev, timestamp without commits", async () => {
		// Workers run with the image's OTTR_VERSION in their env; the stamp would win over
		// git at every assert below, so the test pins the no-stamp shape itself.
		const old = process.env.OTTR_VERSION;
		delete process.env.OTTR_VERSION;
		const dir = mkdtempSync(join(tmpdir(), "ottr-desc-"));
		try {
			await must(dir, "init", "-q", "-b", "main");
			expect(await describeVersion(dir)).toMatch(/^\d+$/); // no commits yet: boot-time fallback
			await must(dir, "commit", "-q", "--allow-empty", "-m", "a");
			const dev = await describeVersion(dir);
			expect(dev).toMatch(/^[0-9a-f]{7}$/); // no release: short HEAD sha
			expect(dev).toBe(await must(dir, "rev-parse", "--short", "HEAD"));
			await must(dir, "tag", "-a", "v1.2.3", "-m", "v1.2.3");
			expect(await describeVersion(dir)).toBe("v1.2.3"); // exactly at the release
			await must(dir, "commit", "-q", "--allow-empty", "-m", "b");
			const past = await describeVersion(dir);
			expect(past).toMatch(/^v1\.2\.3-1-g[0-9a-f]{7}$/); // past the release: tag plus count plus sha
			await must(dir, "tag", "notarelease");
			expect(await describeVersion(dir)).toBe(past); // non-release tags are ignored
		} finally {
			if (old === undefined) delete process.env.OTTR_VERSION;
			else process.env.OTTR_VERSION = old;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("the image stamp OTTR_VERSION wins over git; an empty stamp behaves as unset", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-stamp-"));
		const old = process.env.OTTR_VERSION;
		process.env.OTTR_VERSION = " v9.9.9 ";
		try {
			await must(dir, "init", "-q", "-b", "main");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "a");
			await must(dir, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
			expect(await describeVersion(dir)).toBe("v9.9.9"); // trims, and beats the repo's tag
			process.env.OTTR_VERSION = ""; // the image build leaves the arg empty
			expect(await describeVersion(dir)).toBe("v1.0.0"); // falls through to git
		} finally {
			if (old === undefined) delete process.env.OTTR_VERSION;
			else process.env.OTTR_VERSION = old;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("a directory without .git falls back to the boot-time stamp (the image shape)", async () => {
		// The image stamp wins over git before this test's fallback can run.
		const old = process.env.OTTR_VERSION;
		delete process.env.OTTR_VERSION;
		const dir = mkdtempSync(join(tmpdir(), "ottr-nogit-"));
		try {
			expect(await describeVersion(dir)).toMatch(/^\d+$/);
		} finally {
			if (old === undefined) delete process.env.OTTR_VERSION;
			else process.env.OTTR_VERSION = old;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

describe("shownVersion", () => {
	test("the boot-time stamp shows as unknown version; every real version passes through", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-shown-"));
		const old = process.env.OTTR_VERSION;
		delete process.env.OTTR_VERSION;
		try {
			await must(dir, "init", "-q", "-b", "main");
			// No git repo content yet: describeVersion lands on the boot-time stamp.
			const stamp = await describeVersion(dir);
			expect(shownVersion(stamp)).toBe("unknown version");
			// The stamp is the wall clock (epoch ms), so a restart always ships a new
			// serverVersion and the stale-tab reload handshake keeps firing.
			expect(Number(stamp)).toBeGreaterThanOrEqual(Date.now() - 1000);
			expect(Number(stamp)).toBeLessThanOrEqual(Date.now() + 1000);
			// Real versions pass through untouched.
			expect(shownVersion("v1.2.3")).toBe("v1.2.3");
			expect(shownVersion("v1.2.3-4-gabcdef0")).toBe("v1.2.3-4-gabcdef0");
			expect(shownVersion("abcdef0")).toBe("abcdef0"); // 7-hex short sha
			expect(shownVersion("v9.9.9")).toBe("v9.9.9");
		} finally {
			if (old === undefined) delete process.env.OTTR_VERSION;
			else process.env.OTTR_VERSION = old;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

describe("archReviewDelta", () => {
	// Committer times decide which watermark is newer; fixed ones keep that order deterministic.
	const commitAt = (dir: string, message: string, at: number) => {
		const r = Bun.spawnSync(
			[
				gitExe(),
				"-c",
				"user.name=ott",
				"-c",
				"user.email=ott@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				message,
			],
			{
				cwd: dir,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
				env: {
					...fixtureGitEnv(),
					GIT_AUTHOR_DATE: `@${at} +0000`,
					GIT_COMMITTER_DATE: `@${at} +0000`,
				},
			},
		);
		if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	};

	test("counts from the newest docs(arch-review): anchor, else the whole history", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-arch-"));
		try {
			await must(dir, "init", "-q", "-b", "main");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "one");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "two");
			expect(await archReviewDelta(dir, "main", null)).toEqual({
				delta: 2,
				reviewed: false,
				anchor: "",
			}); // no anchor: the whole history counts, the project is un-reviewed
			await must(
				dir,
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"docs(arch-review): pass",
			);
			const docs = await must(dir, "rev-parse", "HEAD");
			expect(await archReviewDelta(dir, "main", null)).toEqual({
				delta: 0,
				reviewed: true,
				anchor: docs,
			}); // anchor is HEAD
			await must(dir, "commit", "-q", "--allow-empty", "-m", "feat a");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "feat b");
			expect(await archReviewDelta(dir, "main", null)).toEqual({
				delta: 2,
				reviewed: true,
				anchor: docs,
			}); // only commits after the anchor
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("the last review's base anchors when it is newer; a marker tag no longer counts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-arch-"));
		try {
			await must(dir, "init", "-q", "-b", "main");
			commitAt(dir, "docs(arch-review): pass", 1_700_000_100);
			commitAt(dir, "one", 1_700_000_200);
			const base = await must(dir, "rev-parse", "HEAD");
			commitAt(dir, "fix from a finding", 1_700_000_300);
			// A release tag on a later commit: the commits between the base and the tag were not reviewed.
			await must(dir, "tag", "-a", "v0.1.0", "-m", "v0.1.0\n\narch-review: 1");
			commitAt(dir, "feat a", 1_700_000_400);
			expect(await archReviewDelta(dir, "main", base)).toEqual({
				delta: 2,
				reviewed: true,
				anchor: base,
			});
			// A newer docs(arch-review): commit (an old-style review) still wins.
			commitAt(dir, "docs(arch-review): later", 1_700_000_500);
			const docs = await must(dir, "rev-parse", "HEAD");
			commitAt(dir, "feat b", 1_700_000_600);
			expect(await archReviewDelta(dir, "main", base)).toEqual({
				delta: 1,
				reviewed: true,
				anchor: docs,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("a review base this clone does not have is skipped", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-arch-"));
		try {
			await must(dir, "init", "-q", "-b", "main");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "one");
			await must(dir, "commit", "-q", "--allow-empty", "-m", "two");
			expect(await archReviewDelta(dir, "main", "0".repeat(40))).toEqual({
				delta: 2,
				reviewed: false,
				anchor: "",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

describe("archReviewDue", () => {
	test("a review is due once the delta reaches the cap; an un-reviewed project is always due", () => {
		expect(archReviewDue(0, 150, true)).toBe(false);
		expect(archReviewDue(149, 150, true)).toBe(false);
		expect(archReviewDue(150, 150, true)).toBe(true);
		expect(archReviewDue(151, 150, true)).toBe(true);
		expect(archReviewDue(0, 150, false)).toBe(true); // no watermark yet: whatever the history, a review is due
		expect(archReviewDue(2, 150, false)).toBe(true);
	});
});
const repos: string[] = [];
afterAll(() => {
	for (const r of repos)
		rmSync(r, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

/**
 * `bun test --bail` exits before afterAll runs, so a killed Stryker mutant leaves its fixture dir
 * behind. Each run sweeps that litter, but only dirs hours old: a fresh dir belongs to one of the
 * concurrent sandbox runners this process shares %TEMP% with.
 */
function sweepStaleFixtures(prefix: string) {
	for (const d of readdirSync(tmpdir(), { withFileTypes: true })) {
		if (!d.name.startsWith(prefix)) continue;
		const p = join(tmpdir(), d.name);
		try {
			if (Date.now() - statSync(p).mtimeMs > 6 * 3_600_000)
				rmSync(p, { recursive: true, force: true, maxRetries: 5 });
		} catch {
			// vanished or locked by a live run — not ours to remove
		}
	}
}

/** Fresh throwaway directory; callers git-init it. Deleted in afterAll. */
function repo(): string {
	const r = mkdtempSync(join(tmpdir(), "ott-kept-"));
	repos.push(r);
	return r;
}

describe("changedFiles", () => {
	test("lists committed and uncommitted changes from base, [] on a bad base", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();

		expect(await changedFiles(main, base, base)).toEqual([]);

		mkdirSync(join(main, "src", "ui"), { recursive: true });
		writeFileSync(join(main, "src", "ui", "app.tsx"), "x");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "ui");
		// Committed branch work plus an uncommitted edit, forward slashes.
		writeFileSync(join(main, "base.txt"), "dirty");
		expect(await changedFiles(main, base, base)).toEqual([
			"base.txt",
			"src/ui/app.tsx",
		]);

		// A target git cannot resolve falls back to base.
		expect(await changedFiles(main, base, "nonsense")).toEqual([
			"base.txt",
			"src/ui/app.tsx",
		]);
		// A base git cannot resolve reads as "no changes", never throws.
		expect(await changedFiles(main, "nonsense", "nonsense")).toEqual([]);
	}, 60_000);

	// Card 0d119309 (2026-10-13): a rebase pulled another card's UI commits in, and the UI-shot
	// guard asked an auth fix for a screenshot.
	test("after a rebase onto a newer target, lists only the branch's own changes", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		await must(main, "checkout", "-q", "-b", "card");
		writeFileSync(join(main, "auth.ts"), "fix");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "card work");
		await must(main, "checkout", "-q", "main");
		mkdirSync(join(main, "src", "ui"), { recursive: true });
		writeFileSync(join(main, "src", "ui", "app.tsx"), "x");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "another card's ui");
		await must(main, "checkout", "-q", "card");
		await must(main, "rebase", "-q", "main");
		expect(await changedFiles(main, base, "main")).toEqual(["auth.ts"]);
	}, 60_000);

	// OTTR-1483 (AGEN-198): a card built on another card's unmerged branch inherits that branch's
	// UI commits; the UI-shot guard must read only the card's own work.
	test("a branch stacked on another card's unmerged branch lists only its own changes", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		await must(main, "checkout", "-q", "-b", "ott/a");
		writeFileSync(join(main, "app.css"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "parent ui");
		await must(main, "checkout", "-q", "-b", "ott/b");
		writeFileSync(join(main, "b.test.ts"), "t");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "own tests");
		writeFileSync(join(main, "base.txt"), "dirty");
		// Without the parent named, its commits read as the card's own.
		expect(await changedFiles(main, base, "main")).toEqual([
			"app.css",
			"b.test.ts",
			"base.txt",
		]);
		expect(
			await changedFiles(main, base, "main", ["main", "ott/a", "no-such"]),
		).toEqual(["b.test.ts", "base.txt"]);
	}, 60_000);

	// The parent merged into a local target that origin does not hold yet (a push waits for
	// approval): the merge-base with the stale origin ref would count the parent's commits.
	test("a parent merged into an unpushed local target is not the card's own", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		await must(main, "update-ref", "refs/remotes/origin/main", base);
		await must(main, "checkout", "-q", "-b", "ott/b");
		writeFileSync(join(main, "b.test.ts"), "t");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "own tests");
		await must(main, "checkout", "-q", "main");
		writeFileSync(join(main, "app.css"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "parent ui, merged");
		await must(main, "checkout", "-q", "ott/b");
		await must(main, "rebase", "-q", "main");
		expect(await changedFiles(main, base, "origin/main")).toEqual([
			"app.css",
			"b.test.ts",
		]);
		expect(await changedFiles(main, base, "origin/main", ["main"])).toEqual([
			"b.test.ts",
		]);
	}, 60_000);

	// diff --name-only without -z octal-quotes this name under the default core.quotePath.
	test("non-ASCII names come back unquoted", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "\u00fc.txt"), "1");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		writeFileSync(join(main, "\u00fc.txt"), "2");
		expect(await changedFiles(main, base, base)).toEqual(["\u00fc.txt"]);
	}, 60_000);
});

describe("diffStat and diffText", () => {
	test("per-file +/- counts and the raw diff for the branch's own changes", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		await must(main, "checkout", "-q", "-b", "card");
		writeFileSync(join(main, "new.txt"), "one\ntwo\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "add");
		writeFileSync(join(main, "base.txt"), "b\nb2\nb3\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "grow");

		const stat = await diffStat(main, base, "main");
		expect(stat).toEqual([
			{ file: "base.txt", plus: 2, minus: 0 },
			{ file: "new.txt", plus: 2, minus: 0 },
		]);
		const text = (await diffText(main, base, "main")) ?? "";
		expect(text).toContain("diff --git a/base.txt b/base.txt");
		expect(text).toContain("+b2");

		// Up to date: the branch has nothing of its own left to show.
		expect(await diffStat(main, base, "card")).toEqual([]);
	}, 60_000);

	test("counts uncommitted edits, [] and null when git fails", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = (await must(main, "rev-parse", "HEAD")).trim();
		writeFileSync(join(main, "a.txt"), "a\na2\n");
		expect(await diffStat(main, base, base)).toEqual([
			{ file: "a.txt", plus: 1, minus: 0 },
		]);
		// An unreadable base makes git diff fail: no stat, no text, no throw.
		expect(await diffStat(main, "nonsense", "nonsense")).toEqual([]);
		expect(await diffText(main, "nonsense", "nonsense")).toBeNull();
	}, 60_000);
});

describe("parseNumstat", () => {
	test("counts, binary dashes, renames, blank lines", () => {
		expect(
			parseNumstat(
				"3\t1\t webpack.config.js\n-\t-\tlogo.png\n10\t0\told => new\n",
			),
		).toEqual([
			{ file: " webpack.config.js", plus: 3, minus: 1 },
			{ file: "logo.png", plus: null, minus: null },
			{ file: "old => new", plus: 10, minus: 0 },
		]);
		expect(parseNumstat("")).toEqual([]);
	});
});

describe("targetCommits", () => {
	test("counts the target's commits; null for no target or an unknown ref", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "one");
		await must(main, "commit", "-q", "--allow-empty", "-m", "two");
		await must(main, "commit", "-q", "--allow-empty", "-m", "three");
		expect(await targetCommits(main, "main")).toBe(3);
		expect(await targetCommits(main, null)).toBeNull();
		expect(await targetCommits(main, "ott/nope")).toBeNull();
	}, 60_000);
});

describe("statusRows", () => {
	test("[] only when proven clean; raw XY records otherwise", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		expect(await statusRows(main)).toEqual([]);
		writeFileSync(join(main, "a.txt"), "changed");
		expect(await statusRows(main)).toEqual([" M a.txt"]);
	}, 60_000);

	test("throws when git status exits nonzero — unknown status is never []", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		// rev-parse still resolves (worktreeLinked stays true), so this isolates the
		// nonzero-status case: a corrupt index must throw, not read as a fake clean [].
		writeFileSync(join(main, ".git", "index"), "garbage");
		await expect(statusRows(main)).rejects.toThrow("git status failed");
	}, 60_000);

	test("throws for a dir that is not a linked checkout", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		// A sibling dir with no .git link: git would climb out and speak for main.
		const plain = join(main, "plain");
		mkdirSync(plain, { recursive: true });
		await expect(statusRows(plain)).rejects.toThrow(
			"not a linked git worktree",
		);
	}, 60_000);
});

describe("statusFiles", () => {
	test("lists untracked paths and [] when clean", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		expect(await statusFiles(main)).toEqual([]);

		writeFileSync(join(main, "a.txt"), "changed");
		mkdirSync(join(main, "nested"), { recursive: true });
		writeFileSync(join(main, "nested", "new.txt"), "n");
		expect(await statusFiles(main)).toEqual(["a.txt", "nested/new.txt"]);

		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "c");
		expect(await statusFiles(main)).toEqual([]);
	}, 60_000);

	test("a staged rename maps to repo-relative paths without the XY prefix", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "old.txt"), "x");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		mkdirSync(join(main, "sub"), { recursive: true });
		await must(main, "mv", "old.txt", "sub/new.txt");
		for (const f of await statusFiles(main)) {
			expect(f).not.toMatch(/^[ARD?U]/); // no XY prefix survives the parse
			expect(existsSync(join(main, f))).toBe(true); // whatever git emits resolves to a real path
		}
	}, 60_000);

	// -z output is never quoted: core.quotePath's default mangles every one of these on
	// newline-separated output, so the old parse returned octal-escaped garbage.
	// NTFS forbids quotes, tabs and newlines in file names: this test and the next are POSIX-only.
	test.skipIf(process.platform === "win32")(
		"byte-exact paths: non-ASCII, quotes, tabs, newlines",
		async () => {
			const main = repo();
			await must(main, "init", "-q", "-b", "main");
			writeFileSync(join(main, "a.txt"), "a");
			await must(main, "add", ".");
			await must(main, "commit", "-q", "-m", "init");
			const weird = [
				"\u00fc.txt",
				'we"ird.txt',
				"tab\tname.txt",
				"new\nline.txt",
			];
			for (const f of weird) writeFileSync(join(main, f), "x");
			expect((await statusFiles(main)).sort()).toEqual([...weird].sort());
		},
		60_000,
	);

	test.skipIf(process.platform === "win32")(
		"a staged rename reports exactly the destination, quotes and all",
		async () => {
			const main = repo();
			await must(main, "init", "-q", "-b", "main");
			writeFileSync(join(main, "old.txt"), "x");
			await must(main, "add", ".");
			await must(main, "commit", "-q", "-m", "init");
			mkdirSync(join(main, 'sub "dir"'), { recursive: true });
			await must(main, "mv", "old.txt", 'sub "dir"/moved.txt');
			expect(await statusFiles(main)).toEqual(['sub "dir"/moved.txt']);
		},
		60_000,
	);
});

describe("quarantineUntracked", () => {
	/** Init a repo with one tracked commit, like an agent worktree mid-task. */
	async function seeded(): Promise<string> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "tracked.txt"), "tracked");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		return main;
	}

	test("moves untracked scratch out, preserving layout and reporting forward-slash rel paths", async () => {
		const main = await seeded();
		// production shape: .tasks/.gitignore (committed, "*") keeps quarantined files invisible to status
		mkdirSync(join(main, ".tasks"), { recursive: true });
		writeFileSync(join(main, ".tasks", ".gitignore"), "*\n");
		await must(main, "add", "-f", ".tasks/.gitignore");
		await must(main, "commit", "-q", "-m", "quarantine ignore");
		const q = join(main, ".tasks", "quarantine", "t1");
		// agent left verification screenshots and scratch notes, root and nested
		writeFileSync(join(main, ".smoke-22.png"), "png");
		writeFileSync(join(main, "file0"), "f");
		writeFileSync(join(main, "todo-task.md"), "t");
		mkdirSync(join(main, "sub", "dir"), { recursive: true });
		writeFileSync(join(main, "sub", "dir", "x.txt"), "x");

		const { moved } = await quarantineUntracked(main, q, main);
		expect(moved.sort()).toEqual([
			".smoke-22.png",
			"file0",
			"sub/dir/x.txt",
			"todo-task.md",
		]);
		for (const rel of moved) {
			expect(existsSync(join(main, rel))).toBe(false);
		}
		expect(readFileSync(join(q, ".smoke-22.png"), "utf8")).toBe("png");
		expect(readFileSync(join(q, "file0"), "utf8")).toBe("f");
		expect(readFileSync(join(q, "todo-task.md"), "utf8")).toBe("t");
		expect(readFileSync(join(q, "sub", "dir", "x.txt"), "utf8")).toBe("x");
		expect(await statusFiles(main)).toEqual([]);
	}, 60_000);

	test.skipIf(process.platform !== "linux")(
		"OTTR-890: keeps an entry whose name holds a backslash and moves the rest",
		async () => {
			const main = await seeded();
			const q = join(main, ".tasks", "quarantine", "t9");
			writeFileSync(join(main, "scratch.log"), "scratch");
			const bad =
				"C:\\Users\\domin\\AppData\\Local\\Temp\\alate-152-win32-sim.mjs";
			writeFileSync(join(main, bad), "windows path");
			const { moved, refused } = await quarantineUntracked(main, q, main);
			expect(moved).toEqual(["scratch.log"]);
			// Verbatim: the name must match the file on disk, so it can be removed.
			expect(refused).toEqual([
				"C:\\Users\\domin\\AppData\\Local\\Temp\\alate-152-win32-sim.mjs",
			]);
			expect(readFileSync(join(q, "scratch.log"), "utf8")).toBe("scratch");
			expect(existsSync(join(main, bad))).toBe(true);
			expect(existsSync(join(q, bad))).toBe(false);
		},
		60_000,
	);

	test("leaves gitignored files in place", async () => {
		const main = await seeded();
		writeFileSync(join(main, ".gitignore"), "ignored.log\n");
		writeFileSync(join(main, "ignored.log"), "i");
		await must(main, "add", ".gitignore");
		await must(main, "commit", "-q", "-m", "gitignore");
		const q = join(main, ".tasks", "quarantine", "t2");
		expect(await quarantineUntracked(main, q, main)).toEqual({
			moved: [],
			refused: [],
		});
		expect(existsSync(join(main, "ignored.log"))).toBe(true);
		expect(existsSync(q)).toBe(false);
	}, 60_000);

	test("does not move a modified tracked file; it still shows in git status", async () => {
		const main = await seeded();
		writeFileSync(join(main, "tracked.txt"), "dirty");
		const q = join(main, ".tasks", "quarantine", "t3");
		expect(await quarantineUntracked(main, q, main)).toEqual({
			moved: [],
			refused: [],
		});
		expect(readFileSync(join(main, "tracked.txt"), "utf8")).toBe("dirty");
		expect(await statusFiles(main)).toEqual(["tracked.txt"]);
	}, 60_000);

	test("clean worktree: [] and no quarantine dir created", async () => {
		const main = await seeded();
		const q = join(main, ".tasks", "quarantine", "t4");
		expect(await quarantineUntracked(main, q, main)).toEqual({
			moved: [],
			refused: [],
		});
		expect(existsSync(q)).toBe(false);
	}, 60_000);

	test("tracked files stay byte-for-byte identical", async () => {
		const main = await seeded();
		writeFileSync(join(main, "tracked.txt"), "same");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "c2");
		const before = readFileSync(join(main, "tracked.txt"));
		writeFileSync(join(main, "scratch.md"), "s");
		const q = join(main, ".tasks", "quarantine", "t5");
		await quarantineUntracked(main, q, main);
		expect(readFileSync(join(main, "tracked.txt")).equals(before)).toBe(true);
	}, 60_000);

	test.skipIf(process.platform !== "linux")(
		"refuses a quarantine dir planted as a symlink; outside dir stays empty",
		async () => {
			const main = await seeded();
			const outside = mkdtempSync(join(tmpdir(), "ottr-q-out-"));
			repos.push(outside);
			mkdirSync(join(main, ".tasks"), { recursive: true });
			symlinkSync(outside, join(main, ".tasks", "quarantine"));
			writeFileSync(join(main, "scratch.md"), "s");
			const q = join(main, ".tasks", "quarantine", "t6");
			await expect(quarantineUntracked(main, q, main)).rejects.toThrow(
				/refusing/,
			);
			expect(readdirSync(outside)).toEqual([]);
			expect(readFileSync(join(main, "scratch.md"), "utf8")).toBe("s");
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"moves an untracked symlink as a link; its target stays untouched",
		async () => {
			const main = await seeded();
			const outside = join(mkdtempSync(join(tmpdir(), "ottr-q-tgt-")), "f");
			repos.push(dirname(outside));
			writeFileSync(outside, "keep");
			symlinkSync(outside, join(main, "link"));
			const q = join(main, ".tasks", "quarantine", "t7");
			expect(await quarantineUntracked(main, q, main)).toEqual({
				moved: ["link"],
				refused: [],
			});
			expect(lstatSync(join(q, "link")).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(q, "link"))).toBe(outside);
			expect(readFileSync(outside, "utf8")).toBe("keep");
			expect(() => lstatSync(join(main, "link"))).toThrow();
		},
		60_000,
	);

	const crossMount =
		existsSync("/dev/shm") &&
		statSync("/dev/shm").dev !== statSync(tmpdir()).dev;
	test.skipIf(!crossMount)(
		"copies across mounts into the data root and removes the sources",
		async () => {
			const main = await seeded();
			const root = mkdtempSync(join("/dev/shm", "ottr-q-"));
			try {
				writeFileSync(join(main, "a.txt"), "a");
				mkdirSync(join(main, "sub"));
				writeFileSync(join(main, "sub", "b.txt"), "b");
				const q = join(root, "quarantine", "t8");
				const { moved } = await quarantineUntracked(main, q, root);
				expect(moved.sort()).toEqual(["a.txt", "sub/b.txt"]);
				expect(readFileSync(join(q, "a.txt"), "utf8")).toBe("a");
				expect(readFileSync(join(q, "sub", "b.txt"), "utf8")).toBe("b");
				expect(existsSync(join(main, "a.txt"))).toBe(false);
				expect(existsSync(join(main, "sub", "b.txt"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		60_000,
	);
});

describe("trackedFiles", () => {
	test("lists tracked paths under the dir, not untracked ones, and [] when git fails", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		mkdirSync(join(main, "shots"));
		writeFileSync(join(main, "shots", "committed.png"), "c");
		writeFileSync(join(main, "root.txt"), "r");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		writeFileSync(join(main, "shots", "fresh.png"), "f");
		expect(await trackedFiles(main, "shots")).toEqual(["shots/committed.png"]);
		// A dir with nothing tracked: [], not an error.
		expect(await trackedFiles(main, "docs")).toEqual([]);
		// Not a git repo: [] (fails open; adoption cannot tell committed from fresh).
		expect(await trackedFiles(repo(), "shots")).toEqual([]);
	}, 60_000);
});

describe("unlinked worktree guards", () => {
	test("unlinked dirs with climbing git are husks, with or without leftover files", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		// A sibling dir of the checkout with no .git link: git would climb to main from here.
		const plain = join(main, "emptied-worktree");
		mkdirSync(plain, { recursive: true });
		expect(await worktreeLinked(plain)).toBe(false);
		expect(await unsavedWork(plain, "main")).toBeNull(); // husk: nothing to lose
		expect(await isIntegrated(plain, "main")).toBe(false);
		// A display list never borrows the main checkout's status (statusRows throws here).
		expect(await statusFiles(plain)).toEqual([]);
		const leftovers = join(main, "leftovers");
		mkdirSync(leftovers, { recursive: true });
		writeFileSync(join(leftovers, "x.txt"), "x");
		// The dir cannot speak for a branch (git climbs out), so its contents do not keep it
		// suspect: the husk proof comes from the main repo (branchMergedOrGone), not the files.
		expect(await worktreeHusk(leftovers)).toBe(true);
		expect(await unsavedWork(leftovers, "main")).toBeNull();
	}, 60_000);

	test("a real worktree and the checkout itself are linked", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		expect(await worktreeLinked(main)).toBe(true);
		const wt = join(main, "wt");
		await must(main, "worktree", "add", "-q", wt, "-b", "ott/linked-test");
		expect(await worktreeLinked(wt)).toBe(true);
		expect(await unsavedWork(wt, "main")).toBeNull();
	}, 60_000);

	test("a missing or empty unlinked dir is a husk; so is one whose git climbs out", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const missing = join(main, "gone");
		expect(await worktreeHusk(missing)).toBe(true);
		const empty = join(main, "husk");
		mkdirSync(empty, { recursive: true });
		expect(await worktreeHusk(empty)).toBe(true);
		const full = join(main, "leftovers");
		mkdirSync(full, { recursive: true });
		writeFileSync(join(full, "x.txt"), "x");
		// Link-less with climbing git: git here would speak for main's checkout, never for a branch.
		expect(await worktreeHusk(full)).toBe(true);
	}, 60_000);

	test("a deregistered but undeleted worktree is a husk: dangling .git, nothing recoverable", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		await must(main, "worktree", "add", "-b", "side", join(main, "wt"));
		// Simulate the half removal (Windows: a process held the dir while `git worktree
		// remove` ran): git pruned the registration, the locked checkout dir stayed.
		// The admin dir is named after the checkout's basename, not the branch.
		rmSync(join(main, ".git", "worktrees", "wt"), {
			recursive: true,
			force: true,
		});
		const wt = join(main, "wt");
		expect(await worktreeLinked(wt)).toBe(false);
		expect(readdirSync(wt).length).toBeGreaterThan(0);
		expect(await worktreeHusk(wt)).toBe(true);
	}, 60_000);

	test("a deregistered worktree that lost its .git file is a husk variant; the branch decides", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const wt = join(main, "wt");
		await must(main, "worktree", "add", "-b", "side", wt);
		writeFileSync(join(wt, "b.txt"), "b");
		await must(wt, "add", ".");
		await must(wt, "commit", "-q", "-m", "side work");
		// The link is gone entirely (no .git file), but the checkout files stayed: git here
		// climbs out to main, so it cannot speak for `side` any more.
		rmSync(join(wt, ".git"), { force: true });
		expect(existsSync(join(wt, ".git"))).toBe(false);
		expect(await worktreeLinked(wt)).toBe(false);
		expect(readdirSync(wt).length).toBeGreaterThan(0);
		expect(await worktreeHusk(wt)).toBe(true);
		// The husk's integration proof lives in the main repo, not the dir.
		expect(await branchMergedOrGone(main, "side", "main")).toBe(false);
		await must(main, "merge", "-q", "side");
		expect(await branchMergedOrGone(main, "side", "main")).toBe(true);
	}, 60_000);

	test("a healthy worktree whose git read fails is not a husk; the dead gitdir still is", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const wt = join(main, "wt");
		await must(main, "worktree", "add", "-b", "side", wt);
		writeFileSync(join(wt, "b.txt"), "b");
		// A transient git failure inside the dir (an index lock, dubious ownership): the .git
		// file's gitdir is alive, so the worktree is not a husk (OTTR-349 — a husk verdict
		// here let the pre-dispatch guard settle a zero-commit card done on a vacuous proof).
		// The failure injection flips the repo's format version directly in the config file:
		// git refuses the repo while the gitdir stays alive. Ambient GIT_DIR can no longer
		// play this role (OTTR-1162: every git spawn strips repo-relocating env).
		const cfg = join(main, ".git", "config");
		writeFileSync(
			cfg,
			readFileSync(cfg, "utf8").replace(
				"repositoryformatversion = 0",
				"repositoryformatversion = 99",
			),
		);
		try {
			expect(await worktreeLinked(wt)).toBe(false);
			expect(await worktreeHusk(wt)).toBe(false);
		} finally {
			writeFileSync(
				cfg,
				readFileSync(cfg, "utf8").replace(
					"repositoryformatversion = 99",
					"repositoryformatversion = 0",
				),
			);
		}
		expect(await worktreeHusk(wt)).toBe(false);
		// The deregistered shape keeps its husk verdict: the gitdir is gone.
		rmSync(join(main, ".git", "worktrees", "wt"), {
			recursive: true,
			force: true,
		});
		expect(await worktreeHusk(wt)).toBe(true);
	}, 60_000);

	test("an oversized sparse .git file is read bounded: not a husk, no whole-file read", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const wt = join(main, "wt");
		await must(main, "worktree", "add", "-b", "side", wt);
		// A sparse 100 MiB .git file: the pointer text stays, the rest is one hole. Git
		// refuses the oversized link, so worktreeHusk falls to readGitdir — which must
		// not read the whole file into the board's thread.
		truncateSync(join(wt, ".git"), 100 * 1024 * 1024);
		const before = process.memoryUsage.rss();
		expect(await worktreeHusk(wt)).toBe(false);
		const grown = process.memoryUsage.rss() - before;
		expect(grown).toBeLessThan(10 * 1024 * 1024);
	}, 60_000);

	test("branchMergedOrGone: gone or contained counts as merged, diverged does not", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		expect(await branchMergedOrGone(main, "ott/never-existed", "main")).toBe(
			true,
		);
		await must(main, "branch", "ott/merged", "main");
		expect(await branchMergedOrGone(main, "ott/merged", "main")).toBe(true);
		const dw = join(main, "dw");
		await must(main, "worktree", "add", "-q", dw, "-b", "ott/diverged");
		writeFileSync(join(dw, "b.txt"), "b");
		await must(dw, "add", ".");
		await must(dw, "commit", "-q", "-m", "ahead");
		expect(await branchMergedOrGone(main, "ott/diverged", "main")).toBe(false);
	}, 60_000);

	test("patchesOnTarget: only a target that holds each commit as the same patch counts", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		const commit = async (file: string) => {
			writeFileSync(join(main, file), file);
			await must(main, "add", ".");
			await must(main, "commit", "-q", "-m", file);
			return await must(main, "rev-parse", "HEAD");
		};
		await commit("a.txt");
		await must(main, "checkout", "-q", "-b", "card");
		const one = await commit("one.txt");
		const two = await commit("two.txt");
		await must(main, "checkout", "-q", "main");
		await commit("other.txt");
		const carried = () => patchesOnTarget(main, "card", "main");
		expect(await carried()).toBe(false);
		await must(main, "cherry-pick", one);
		expect(await carried()).toBe(false);
		await must(main, "cherry-pick", two);
		expect(await carried()).toBe(true);
		expect(await patchesOnTarget(main, one, "card")).toBe(true);
		expect(await patchesOnTarget(main, "no-such-ref", "main")).toBe(false);
		// A merge commit can hold a change of its own, which no patch id names.
		await must(main, "checkout", "-q", "-b", "side", one);
		const side = await commit("side.txt");
		await must(main, "checkout", "-q", "main");
		await must(main, "cherry-pick", side);
		await must(main, "checkout", "-q", "card");
		await must(main, "merge", "-q", "--no-edit", "side");
		expect(await carried()).toBe(false);
	}, 60_000);

	test("mergeCompanionBase and batchCarried: only work that the target lacks counts", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		const commit = async (file: string, text: string) => {
			writeFileSync(join(main, file), text);
			await must(main, "add", ".");
			const author = `${text} <t@t>`;
			await must(main, "commit", "-q", "-m", text, "--author", author);
			return await must(main, "rev-parse", "HEAD");
		};
		const branch = (name: string, from: string) =>
			must(main, "checkout", "-q", "-b", name, from);
		const baseOf = (head: string, wt = main) =>
			mergeCompanionBase(main, wt, head, "main");
		const base = await commit("a.txt", "base");
		await branch("card", "main");
		expect(await baseOf("card")).toBeNull();
		const head = await commit("a.txt", "card");
		const carried = (lead: string) =>
			batchCarried(main, { base, head }, lead, "main");
		expect(await baseOf("card")).toBe(base);
		expect(await baseOf("no-such-ref")).toBeNull();
		// An ignored folder inside the checkout, as .worktrees is: its lost git link makes git
		// answer for the main checkout.
		const unlinked = join(main, "wt-card");
		await expect(baseOf("card", unlinked)).rejects.toThrow("not a linked");
		mkdirSync(unlinked);
		writeFileSync(join(unlinked, ".gitignore"), "*\n");
		writeFileSync(join(unlinked, "a.txt"), "not committed\n");
		await expect(baseOf("card", unlinked)).rejects.toThrow("not a linked");
		writeFileSync(join(main, "loose.txt"), "x\n");
		expect(await baseOf("card")).toBeNull();
		rmSync(join(main, "loose.txt"));
		// The branch that holds the commit itself carries it too.
		expect(await carried("card")).toBe(true);
		await expect(carried("no-such-ref")).rejects.toThrow("no-such-ref");

		await branch("clean", "main");
		await commit("lead.txt", "lead");
		expect(await carried("clean")).toBe(false);
		await must(main, "cherry-pick", head);
		expect(await carried("clean")).toBe(true);
		// The lead changed the same line, so the resolved pick has another patch.
		await branch("conflict", "main");
		await commit("a.txt", "lead");
		await must(main, "cherry-pick", "-X", "theirs", head);
		expect(await carried("conflict")).toBe(false);
		// A merge commit can hold a change that no cherry-pick of the others carries.
		await branch("side", "main");
		await commit("side.txt", "side");
		await must(main, "merge", "-q", "--no-edit", "card");
		expect(await baseOf("side")).toBeNull();

		await must(main, "checkout", "-q", "main");
		await commit("other.txt", "other");
		await must(main, "cherry-pick", head);
		expect(await baseOf("card")).toBeNull();
		expect(await carried("clean")).toBe(false);
		// The range starts after the work that the target already holds.
		await must(main, "checkout", "-q", "card");
		await commit("b.txt", "more");
		expect(await baseOf("card")).toBe(head);
	}, 60_000);
});

describe("parseKeptChoices", () => {
	const kept = ["a.txt", "b.txt"];
	const bad =
		"choices must be an object of file path -> move, ignore, or delete";

	test("rejects non-objects, unknown keys, and bad values", () => {
		expect(parseKeptChoices(null, kept)).toEqual({ error: bad });
		expect(parseKeptChoices([], kept)).toEqual({ error: bad });
		expect(parseKeptChoices("x", kept)).toEqual({ error: bad });
		expect(parseKeptChoices({ "nope.txt": "move" }, kept)).toEqual({
			error: "unknown kept file: nope.txt",
		});
		expect(parseKeptChoices({ "a.txt": "keep" }, kept)).toEqual({
			error: "choice for a.txt must be move, ignore, or delete",
		});
	});

	test("fills missing keys with move and preserves the given ones", () => {
		const r = parseKeptChoices({ "b.txt": "delete" }, kept);
		expect(r).toEqual({ choices: { "a.txt": "move", "b.txt": "delete" } });
		expect(parseKeptChoices({}, kept)).toEqual({
			choices: { "a.txt": "move", "b.txt": "move" },
		});
	});
});

describe("planKeptFinish", () => {
	const exists = (rel: string) => rel === "taken.txt";

	test("first conflicting move wins", () => {
		const r = planKeptFinish(["taken.txt", "taken.txt"], {}, exists);
		expect(r).toEqual({ conflict: "taken.txt" });
	});

	test("partitions by choice with move as default", () => {
		const r = planKeptFinish(
			["a.txt", "b.txt", "c.txt"],
			{ "b.txt": "ignore", "c.txt": "delete" },
			exists,
		);
		expect(r).toEqual({
			moves: ["a.txt"],
			ignores: ["b.txt"],
			deletes: ["c.txt"],
		});
	});
});

describe("ignoreInMain", () => {
	test("creates .git/info/exclude, does not duplicate, skips already-ignored paths", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		const excludePath = join(main, ".git", "info", "exclude");

		await ignoreInMain(main, "reports/out.md");
		expect(
			readFileSync(excludePath, "utf8")
				.split("\n")
				.filter((l) => l === "/reports/out.md"),
		).toHaveLength(1);

		await ignoreInMain(main, "reports/out.md");
		expect(
			readFileSync(excludePath, "utf8")
				.split("\n")
				.filter((l) => l === "/reports/out.md"),
		).toHaveLength(1);

		// A path an existing rule already ignores is not appended again.
		appendFileSync(excludePath, "*.log\n");
		await ignoreInMain(main, "debug.log");
		expect(
			readFileSync(excludePath, "utf8")
				.split("\n")
				.filter((l) => l === "/debug.log"),
		).toHaveLength(0);
	}, 60_000);
});

describe("server writes never follow planted symlinks", () => {
	/** A main checkout with one commit; returns it and its HEAD. */
	async function checkout(): Promise<{ main: string; base: string }> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "commit", "-q", "--allow-empty", "-m", "init");
		return { main, base: await must(main, "rev-parse", "HEAD") };
	}

	test("ignoreInMain adds a newline before /rel when exclude lacks a trailing one", async () => {
		const { main } = await checkout();
		const excludePath = join(main, ".git", "info", "exclude");
		mkdirSync(join(main, ".git", "info"), { recursive: true });
		writeFileSync(excludePath, "*.tmp");
		await ignoreInMain(main, "out/report.md");
		expect(readFileSync(excludePath, "utf8")).toBe("*.tmp\n/out/report.md\n");
	}, 60_000);

	test.skipIf(process.platform !== "linux")(
		"ignoreInMain refuses a .git/info symlinked outside the checkout",
		async () => {
			const { main } = await checkout();
			const outside = repo();
			rmSync(join(main, ".git", "info"), { recursive: true, force: true });
			symlinkSync(outside, join(main, ".git", "info"));
			await expect(ignoreInMain(main, "debug.out")).rejects.toThrow(/refusing/);
			expect(readdirSync(outside)).toEqual([]);
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"createWorktree copies a symlinked AGENTS.md as a link, never the target's content",
		async () => {
			const { main, base } = await checkout();
			const secret = join(repo(), "secret.txt");
			writeFileSync(secret, "top secret\n");
			symlinkSync(secret, join(main, "AGENTS.md"));
			const wt = join(repo(), "wt");
			await createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/link",
				base,
				copyExtra: [],
				log: () => {},
			});
			const copy = lstatSync(join(wt, "AGENTS.md"));
			expect(copy.isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(wt, "AGENTS.md"))).toBe(secret);
			expect(readFileSync(secret, "utf8")).toBe("top secret\n");
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"createWorktree refuses a symlinked .git/info/exclude and rolls back",
		async () => {
			const { main, base } = await checkout();
			const outside = join(repo(), "exclude");
			writeFileSync(outside, "# outside\n");
			const excludePath = join(main, ".git", "info", "exclude");
			mkdirSync(join(main, ".git", "info"), { recursive: true });
			rmSync(excludePath, { force: true });
			symlinkSync(outside, excludePath);
			writeFileSync(join(main, "AGENTS.md"), "rules\n");
			const wt = join(repo(), "wt");
			await expect(
				createWorktree({
					mainPath: main,
					worktreePath: wt,
					branch: "ott/excl",
					base,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(/refusing/);
			expect(readFileSync(outside, "utf8")).toBe("# outside\n");
			expect(existsSync(wt)).toBe(false);
		},
		60_000,
	);
	test.skipIf(process.platform !== "linux")(
		"createWorktree works for a project registered through a symlinked path (OTTR-1602)",
		async () => {
			// A ~/projects symlink: the project registers as link/proj, and git writes the
			// real path below the link into both the .git pointer and the admin entry's
			// back-pointer. The derived anchor must expect those real bytes.
			const outer = repo();
			const real = join(outer, "real");
			mkdirSync(real, { recursive: true });
			const proj = join(real, "proj");
			await must(outer, "init", "-q", "-b", "main", proj);
			await must(proj, "commit", "-q", "--allow-empty", "-m", "init");
			const base = await must(proj, "rev-parse", "HEAD");
			symlinkSync(real, join(outer, "link"));
			const main = join(outer, "link", "proj");
			const wt = join(main, ".worktrees", "OTTR-1");
			await createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/linked",
				base,
				copyExtra: [],
				log: () => {},
			});
			expect(await worktreeLinked(wt)).toBe(true);
			expect(await must(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
				"ott/linked",
			);
			// A later anchored call on the board-derived anchor keeps working.
			await checkoutFresh(wt, gitAnchor(main, wt));
			expect(await must(wt, "status", "--porcelain")).toBe("");
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"createWorktree keeps a pre-existing branch that holds commits after a failed create (OTTR-1602)",
		async () => {
			const { main, base } = await checkout();
			// The crashed-card state: the branch exists and holds a commit past base.
			await must(main, "branch", "ott/keep", base);
			const tmp = join(repo(), "tmp-keep");
			await must(main, "worktree", "add", "-q", tmp, "ott/keep");
			writeFileSync(join(tmp, "work.txt"), "keep\n");
			await must(tmp, "add", ".");
			await must(tmp, "commit", "-q", "-m", "keep");
			const kept = await must(main, "rev-parse", "refs/heads/ott/keep");
			await must(main, "worktree", "remove", "--force", tmp);
			// The create fails after a successful add: the symlinked exclude refuses the copy.
			const outside = join(repo(), "exclude");
			writeFileSync(outside, "# outside\n");
			const excludePath = join(main, ".git", "info", "exclude");
			mkdirSync(join(main, ".git", "info"), { recursive: true });
			rmSync(excludePath, { force: true });
			symlinkSync(outside, excludePath);
			writeFileSync(join(main, "AGENTS.md"), "rules\n");
			const wt = join(repo(), "wt");
			await expect(
				createWorktree({
					mainPath: main,
					worktreePath: wt,
					branch: "ott/keep",
					base,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(/refusing/);
			expect(existsSync(wt)).toBe(false);
			// The branch and its unmerged commit survive the rollback.
			expect(await must(main, "rev-parse", "refs/heads/ott/keep")).toBe(kept);
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"removeWorktree refuses a .worktrees dir symlinked outside the checkout",
		async () => {
			const { main } = await checkout();
			const outside = repo();
			mkdirSync(join(outside, "OTTR-1"));
			writeFileSync(join(outside, "OTTR-1", "keep.txt"), "keep\n");
			symlinkSync(outside, join(main, ".worktrees"));
			await expect(
				removeWorktree({
					mainPath: main,
					worktreePath: join(main, ".worktrees", "OTTR-1"),
					branch: null,
				}),
			).rejects.toThrow(/refusing/);
			expect(readFileSync(join(outside, "OTTR-1", "keep.txt"), "utf8")).toBe(
				"keep\n",
			);
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"removeWorktree unlinks a symlink inside the worktree without emptying its target",
		async () => {
			const { main } = await checkout();
			const outside = repo();
			writeFileSync(join(outside, "keep.txt"), "keep\n");
			// An unregistered dir, so git's own remove fails and removeBelow does the work.
			const wt = join(main, ".worktrees", "OTTR-2");
			mkdirSync(wt, { recursive: true });
			writeFileSync(join(wt, "file.txt"), "x");
			symlinkSync(outside, join(wt, "escape"));
			await removeWorktree({ mainPath: main, worktreePath: wt, branch: null });
			expect(existsSync(wt)).toBe(false);
			expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
		},
		60_000,
	);

	// git worktree prune (and remove) recurse through a symlinked .git/worktrees/<id> when they
	// delete a stale admin entry: a planted link would empty /app/.tasks as root.
	test.skipIf(process.platform !== "linux")(
		"createWorktree and removeWorktree leave a symlinked admin entry's target intact",
		async () => {
			const { main, base } = await checkout();
			const outside = repo();
			writeFileSync(join(outside, "keep.txt"), "keep\n");
			const admin = join(main, ".git", "worktrees");
			const wt = join(main, ".worktrees", "OTTR-3");
			const plant = () => {
				mkdirSync(admin, { recursive: true });
				symlinkSync(outside, join(admin, "evil"));
				symlinkSync(outside, join(admin, "OTTR-3")); // the card's own entry name
			};
			plant();
			const opts = {
				mainPath: main,
				worktreePath: wt,
				branch: "ott/admin-link",
				base,
				copyExtra: [],
				log: () => {},
			};
			await createWorktree(opts);
			expect(await worktreeLinked(wt)).toBe(true);
			expect(lstatSync(join(admin, "evil"), { throwIfNoEntry: false })).toBe(
				undefined,
			);
			expect(readdirSync(outside)).toEqual(["keep.txt"]);
			symlinkSync(outside, join(admin, "evil"));
			await removeWorktree({ mainPath: main, worktreePath: wt, branch: null });
			expect(existsSync(wt)).toBe(false);
			expect(existsSync(admin) ? readdirSync(admin) : []).toEqual([]);
			expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
			// A crashed attempt: the dir is gone, the planted links wait for the retry.
			plant();
			await createWorktree(opts);
			expect(await worktreeLinked(wt)).toBe(true);
			expect(readdirSync(outside)).toEqual(["keep.txt"]);
		},
		60_000,
	);

	test.skipIf(process.platform !== "linux")(
		"a symlinked .git/worktrees dir is unlinked, its target stays intact",
		async () => {
			const { main, base } = await checkout();
			const outside = repo();
			mkdirSync(join(outside, "stale"));
			writeFileSync(join(outside, "stale", "keep.txt"), "keep\n");
			symlinkSync(outside, join(main, ".git", "worktrees"));
			const wt = join(main, ".worktrees", "OTTR-4");
			await createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/admin-dir-link",
				base,
				copyExtra: [],
				log: () => {},
			});
			expect(await worktreeLinked(wt)).toBe(true);
			expect(lstatSync(join(main, ".git", "worktrees")).isDirectory()).toBe(
				true,
			);
			expect(readFileSync(join(outside, "stale", "keep.txt"), "utf8")).toBe(
				"keep\n",
			);
		},
		60_000,
	);

	test("createWorktree keeps a locked admin entry whose checkout is gone, as git's prune does", async () => {
		const { main, base } = await checkout();
		const wt = join(main, ".worktrees", "OTTR-5");
		await must(main, "worktree", "add", "-q", "-b", "ott/locked", wt);
		await must(main, "worktree", "lock", wt);
		rmSync(wt, { recursive: true, force: true }); // e.g. an unmounted disk
		const entry = join(main, ".git", "worktrees", "OTTR-5");
		await expect(
			createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/locked",
				base,
				copyExtra: [],
				log: () => {},
			}),
		).rejects.toThrow(/locked/);
		expect(existsSync(join(entry, "locked"))).toBe(true);
		expect(existsSync(join(entry, "index"))).toBe(true);
	}, 60_000);

	test("ignoreInMain refuses a git dir outside the checkout; that exclude stays unchanged", async () => {
		const main = repo();
		const gitDir = join(repo(), "g");
		await must(
			main,
			"init",
			"-q",
			"-b",
			"main",
			`--separate-git-dir=${gitDir}`,
		);
		const excludePath = join(gitDir, "info", "exclude");
		const before = readFileSync(excludePath, "utf8");
		await expect(ignoreInMain(main, "debug.out")).rejects.toThrow(
			/refusing .*outside/,
		);
		expect(readFileSync(excludePath, "utf8")).toBe(before);
	}, 60_000);

	test.skipIf(process.platform !== "linux")(
		"a project checkout swapped for a symlink below OMP_TRACKER_ROOTS is refused",
		async () => {
			const { main } = await checkout();
			const root = repo();
			const project = join(root, "p");
			symlinkSync(main, project);
			const excludePath = join(main, ".git", "info", "exclude");
			const before = readFileSync(excludePath, "utf8");
			const saved = process.env.OMP_TRACKER_ROOTS;
			process.env.OMP_TRACKER_ROOTS = root;
			try {
				await expect(ignoreInMain(project, "debug.out")).rejects.toThrow(
					/refusing/,
				);
			} finally {
				if (saved === undefined) delete process.env.OMP_TRACKER_ROOTS;
				else process.env.OMP_TRACKER_ROOTS = saved;
			}
			expect(readFileSync(excludePath, "utf8")).toBe(before);
			await ignoreInMain(main, "debug.out");
			expect(readFileSync(excludePath, "utf8")).toContain("/debug.out\n");
		},
		60_000,
	);
});

describe("arch-review survivor kills", () => {
	test("githubRepoName is case-insensitive on scheme, host, and path", () => {
		expect(githubRepoName("HTTPS://GITHUB.COM/Owner/Repo")).toBe("Repo");
		expect(githubRepoName("Git@GitHub.com:owner/repo")).toBe("repo");
		expect(githubRepoName("HTTPS://GITHUB.COM/owner/repo.GIT/")).toBe("repo");
	});

	test("git status failure message carries stderr without trailing whitespace", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "a.txt"), "a");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		writeFileSync(join(main, ".git", "index"), "garbage");
		const err = await statusRows(main).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(Error);
		const msg = (err as Error).message;
		// stderr prefix varies (error:/fatal:); the message must carry it verbatim.
		expect(msg.startsWith("git status failed: ")).toBe(true);
		expect(msg).toContain("index file smaller than expected");
		// stderr arrives newline-terminated; the reported message must not.
		expect(msg).toBe(msg.trim());
	}, 60_000);

	test("staged renames and staged copies skip the original-path record", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "x");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		// Copy detection in status is opt-in: without it the second entry reads as an add. Board
		// status ignores repo config (sealedGit), so the opt-in goes into the global config.
		const globalCfg = join(main, ".git", "test-global.gitconfig");
		writeFileSync(globalCfg, "[diff]\n\trenames = copies\n");
		const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = globalCfg;
		await must(main, "mv", "base.txt", "renamed.txt");
		writeFileSync(
			join(main, "copied.txt"),
			readFileSync(join(main, "renamed.txt")),
		);
		await must(main, "add", "copied.txt");

		try {
			const rows = await statusRows(main);
			const rc = rows.filter((r) => /^[RC]/.test(r));
			expect(rc).toHaveLength(2); // one rename, one copy, detected
			// The original-path record of each R/C pair never leaks into the path list.
			expect(await statusFiles(main)).toEqual(["copied.txt", "renamed.txt"]);
		} finally {
			if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
		}
	}, 60_000);

	test("changedFiles: success parses names, failure reads as no changes", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "one.txt"), "1");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		const base = await must(main, "rev-parse", "HEAD");
		writeFileSync(join(main, "two.txt"), "2");
		await must(main, "add", ".");
		expect(await changedFiles(main, base, "main")).toEqual(["two.txt"]);
		// Broken base and target fail the merge-base and the diff: fail closed to no changes.
		expect(await changedFiles(main, "no-such-ref", "no-such-also")).toEqual([]);
	}, 60_000);

	test("targetCommits: unknown ref and a broken cwd read as null", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main"); // no commits: the ref is unborn
		// rev-list fails on an unborn ref: unreadable, so fail closed to null.
		expect(await targetCommits(main, "main")).toBeNull();
		// git cannot spawn in a nonexistent cwd: the failure path is a real null.
		expect(await targetCommits(join(main, "missing"), "main")).toBeNull();
		expect(await targetCommits(main, "")).toBeNull();
	}, 60_000);
});

describe("git", () => {
	test("sees env set after boot, but never the credential names (D6 strips them from local git)", async () => {
		const keys = [
			"GIT_TRACE",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
		];
		const saved = keys.map((k) => process.env[k]);
		// GIT_TRACE proves runtime env still reaches the child; GIT_CONFIG_* is the
		// credential-helper channel now, so a local call must run without it.
		process.env.GIT_TRACE = "1";
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = "ottr.probe";
		process.env.GIT_CONFIG_VALUE_0 = "runtime";
		try {
			const r = await git(["config", "--get", "ottr.probe"], tmpdir());
			expect(r.stdout.trim()).toBe("");
			expect(r.stderr).toContain("trace: built-in");
		} finally {
			keys.forEach((k, i) => {
				const v = saved[i];
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			});
		}
	});

	// A fake git that hangs forever: the timeout must kill it (exited resolves non-zero fast)
	// and reap it (exec replaces sh with sleep, so the killed pid is the whole process tree).
	// spawnPiped directly: gitExe() resolves through Bun.which at call time, which does not
	// follow a runtime PATH swap, so routing the fake through git() is nondeterministic.
	test("a hung git call is killed at the timeout and leaves no orphan", async () => {
		if (process.platform === "win32") return; // the fake is a sh script
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegit-"));
		const script = join(bin, "git");
		writeFileSync(script, '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 30\n');
		chmodSync(script, 0o755);
		try {
			const t0 = Date.now();
			// Time for the fake to write its pid, also on a busy host.
			const r = await spawnPiped([script], tmpdir(), 2_000);
			expect(Date.now() - t0).toBeLessThan(20_000);
			expect(r.code).not.toBe(0); // killed, so a failure — never a silent success
			const pid = Number(readFileSync(`${script}.pid`, "utf8"));
			// exited resolving means Bun reaped the killed child; signal 0 would throw ESRCH
			// for a reaped pid but succeed for a live or undead one.
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("caps buffered output at maxOutputBytes and reports success", async () => {
		if (process.platform === "win32") return; // the fake is a sh script
		const bin = mkdtempSync(join(tmpdir(), "ott-cap-"));
		const script = join(bin, "big.sh");
		writeFileSync(
			script,
			'#!/bin/sh\nhead -c 1000000 /dev/zero | tr "\\0" "a"\n',
		);
		chmodSync(script, 0o755);
		try {
			const r = await spawnPiped(
				[script],
				tmpdir(),
				10_000,
				undefined,
				undefined,
				64 * 1024,
			);
			expect(r.code).toBe(0); // truncation is success, not failure
			expect(r.stdout.length).toBe(64 * 1024); // ASCII: chars equal bytes, cap keeps exactly maxBytes
			expect(r.stderr).toBe("");
			// Control: without the cap the full megabyte survives.
			const full = await spawnPiped([script], tmpdir(), 10_000);
			expect(full.code).toBe(0);
			expect(full.stdout.length).toBe(1_000_000);
		} finally {
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("never runs a work-turn-planted core.fsmonitor command (R5-1)", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "f.txt"), "x");
		const script = join(main, "fsmonitor.sh");
		writeFileSync(script, "#!/bin/sh\ntouch planted.fsmonitor\n");
		chmodSync(script, 0o755);
		await must(main, "config", "core.fsmonitor", script);
		const marker = join(main, "planted.fsmonitor");
		// Control: the plant is live — plain git runs the command from status.
		await must(main, "status", "--porcelain");
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// Board git overrides the config on the command line: the planted command cannot run.
		await git(["status", "--porcelain"], main);
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("never runs a work-turn-planted core.hooksPath hook (R5-1)", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		const hooks = join(main, "planted-hooks");
		mkdirSync(hooks);
		writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\ntouch planted.hook\n");
		chmodSync(join(hooks, "pre-commit"), 0o755);
		await must(main, "config", "core.hooksPath", hooks);
		const marker = join(main, "planted.hook");
		// Control: the plant is live — plain git runs the planted pre-commit.
		await must(main, "commit", "--allow-empty", "-m", "control");
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// Board git overrides hooksPath on the command line: the planted hook cannot run,
		// and the commit itself still succeeds.
		const r = await git(["commit", "--allow-empty", "-m", "board"], main);
		expect(r.code).toBe(0);
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("never runs a work-turn-planted core.gitProxy for a git:// remote (R5-1)", async () => {
		if (process.platform === "win32") return; // the plant is a sh script
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		const script = join(main, "gitproxy.sh");
		writeFileSync(script, "#!/bin/sh\ntouch planted.gitproxy\n");
		chmodSync(script, 0o755);
		await must(main, "config", "remote.origin.url", "git://127.0.0.1:9/x");
		await must(main, "config", "core.gitProxy", script);
		const marker = join(main, "planted.gitproxy");
		// Control: the plant is live — plain git runs the proxy command for the git://
		// transport. The fetch itself fails (the fake proxy speaks no git protocol).
		Bun.spawnSync([gitExe(), "fetch", "--quiet", "origin"], {
			cwd: main,
			env: fixtureGitEnv(),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// Board git with the auth env: the git:// transport is not allowed, no proxy command
		// runs, and the fetch fails closed — the tokens never reach a planted program.
		const auth = gitAuthEnv({
			tokens: [],
			key: null,
			knownHosts: "/nonexistent",
		});
		const r = await git(["fetch", "origin"], main, 30_000, auth);
		expect(r.code).not.toBe(0);
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	/**
	 * Loopback dumb-HTTPS origin and a repo whose config plants the cookie jar at
	 * <main>/server-only.db. Runs the control fetch first: plain git's libcurl must
	 * rewrite the planted file, or the plant is dead and the caller's assertions mean
	 * nothing. https because gitAuthEnv allows https:ssh:file only; sslVerify=false is
	 * this fixture's self-signed cert. Async control spawn on purpose: must()'s
	 * spawnSync blocks this process's event loop, and the Bun.serve fixture above
	 * shares it — the fetch's HTTP client would starve waiting for a response the
	 * blocked loop never sends.
	 */
	async function plantedCookieJar(): Promise<{
		main: string;
		jar: string;
		bytes: string;
		url: string;
		stop: () => void;
	}> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "f.txt"), "one\n");
		await must(main, "add", "-A");
		await must(main, "commit", "-q", "-m", "init");
		const bare = repo();
		await must(main, "init", "-q", "--bare", "-b", "main", bare);
		await must(main, "push", "-q", bare, "main");
		await must(bare, "update-server-info");
		const certs = repo();
		const cert = spawnSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-keyout",
				join(certs, "key.pem"),
				"-out",
				join(certs, "cert.pem"),
				"-days",
				"2",
				"-nodes",
				"-subj",
				"/CN=127.0.0.1",
			],
			{ windowsHide: true },
		);
		if (cert.status !== 0)
			throw new Error(`openssl: ${cert.stderr?.toString()}`);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls: {
				cert: readFileSync(join(certs, "cert.pem")),
				key: readFileSync(join(certs, "key.pem")),
			},
			fetch(req) {
				const p = join(bare, decodeURIComponent(new URL(req.url).pathname));
				if (!p.startsWith(bare + sep))
					return new Response(null, { status: 404 });
				try {
					return new Response(readFileSync(p), {
						headers: {
							"content-type": "application/octet-stream",
							"set-cookie": "plant=1; Path=/",
						},
					});
				} catch {
					return new Response(null, { status: 404 });
				}
			},
		});
		const jar = join(main, "server-only.db");
		const bytes = "SERVER-ONLY-DATA\n";
		writeFileSync(jar, bytes);
		const url = `https://127.0.0.1:${server.port}/`;
		await must(main, "config", "remote.origin.url", url);
		await must(main, "config", "http.cookieFile", jar);
		await must(main, "config", "http.saveCookies", "true");
		// Control: the plant is live — plain git's libcurl rewrites the file as a jar.
		const control = Bun.spawn(
			[gitExe(), "-c", "http.sslVerify=false", "fetch", "--quiet", "origin"],
			{
				cwd: main,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				windowsHide: true,
			},
		);
		const controlErr = await new Response(control.stderr).text();
		if ((await control.exited) !== 0)
			throw new Error(`control git fetch: ${controlErr}`);
		expect(readFileSync(jar, "utf8")).not.toBe(bytes);
		return { main, jar, bytes, url, stop: () => server.stop(true) };
	}

	test("never rewrites a planted http.cookieFile jar on a board fetch (R5-1)", async () => {
		if (process.platform === "win32") return; // the TLS fixture cert needs openssl
		const f = await plantedCookieJar();
		try {
			// Production shape: git() argv overrides and the gitAuthEnv env config together
			// (pinnedFetch passes the auth env of the project). The per-layer tests below
			// pin each half on its own, so a deletion in one layer fails its own test.
			// Per-URL plants too: git's URL match prefers the longest match across sources,
			// so these would beat both generic overrides if git() did not out-plant every
			// http(s) URL the call names.
			for (const key of [f.url, new URL(f.url).origin]) {
				await must(f.main, "config", `http.${key}.cookieFile`, f.jar);
				await must(f.main, "config", `http.${key}.saveCookies`, "true");
			}
			writeFileSync(f.jar, f.bytes);
			const before = statSync(f.jar);
			const r = await git(
				["-c", "http.sslVerify=false", "fetch", f.url],
				f.main,
				30_000,
				gitAuthEnv({ tokens: [], key: null, knownHosts: "/nonexistent" }),
			);
			expect(r.code).toBe(0);
			expect(readFileSync(f.jar, "utf8")).toBe(f.bytes);
			expect(statSync(f.jar).ino).toBe(before.ino);
		} finally {
			f.stop();
		}
	}, 60_000);

	test("the git() cookie overrides alone keep a planted http.cookieFile intact (R5-1)", async () => {
		if (process.platform === "win32") return; // the TLS fixture cert needs openssl
		const f = await plantedCookieJar();
		try {
			// No authEnv: git() resolves networkGitAuth(cwd), which carries no cookie keys
			// here — the argv -c pairs (generic plus per-URL for the named fetch URL) are
			// this fetch's only cookie protection.
			for (const key of [f.url, new URL(f.url).origin]) {
				await must(f.main, "config", `http.${key}.cookieFile`, f.jar);
				await must(f.main, "config", `http.${key}.saveCookies`, "true");
			}
			writeFileSync(f.jar, f.bytes);
			const before = statSync(f.jar);
			const r = await git(
				["-c", "http.sslVerify=false", "fetch", f.url],
				f.main,
				30_000,
			);
			expect(r.code).toBe(0);
			expect(readFileSync(f.jar, "utf8")).toBe(f.bytes);
			expect(statSync(f.jar).ino).toBe(before.ino);
		} finally {
			f.stop();
		}
	}, 60_000);

	test("the gitAuthEnv cookie entries alone keep a planted http.cookieFile intact (R5-1)", async () => {
		if (process.platform === "win32") return; // the TLS fixture cert needs openssl
		const f = await plantedCookieJar();
		try {
			// Plain git, not the git() under test: the env config is this fetch's only
			// cookie protection.
			writeFileSync(f.jar, f.bytes);
			const before = statSync(f.jar);
			const r = Bun.spawn(
				[gitExe(), "-c", "http.sslVerify=false", "fetch", "--quiet", "origin"],
				{
					cwd: f.main,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "pipe",
					windowsHide: true,
					env: {
						...process.env,
						...gitAuthEnv({
							tokens: [],
							key: null,
							knownHosts: "/nonexistent",
						}),
					},
				},
			);
			const err = await new Response(r.stderr).text();
			if ((await r.exited) !== 0) throw new Error(`git fetch: ${err}`);
			expect(readFileSync(f.jar, "utf8")).toBe(f.bytes);
			expect(statSync(f.jar).ino).toBe(before.ino);
		} finally {
			f.stop();
		}
	}, 60_000);

	test("never runs planted filter, merge or gpg drivers (R5-1)", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		writeFileSync(join(main, "f.txt"), "one\ntwo\n");
		writeFileSync(
			join(main, ".gitattributes"),
			"* filter=evil merge=evil diff=evil\n",
		);
		// Commit before any driver exists, so plain git runs nothing here.
		await must(main, "add", "-A");
		await must(main, "commit", "-q", "-m", "init");
		const marker = (kind: string) => join(main, `planted.${kind}`);
		const plant = (kind: string, body: string) => {
			const script = join(main, `${kind}.sh`);
			writeFileSync(script, `#!/bin/sh\ntouch '${marker(kind)}'\n${body}`);
			chmodSync(script, 0o755);
			return script;
		};
		const filter = plant("filter", "cat\n");
		const merge = plant("merge", "exit 0\n");
		const gpg = plant("gpg", "exit 1\n");
		for (const [k, v] of [
			["filter.evil.clean", filter],
			["filter.evil.smudge", filter],
			["filter.evil.process", filter],
			["merge.evil.driver", merge],
			["merge.default", "evil"],
			["commit.gpgSign", "true"],
			["tag.gpgSign", "true"],
			["log.showSignature", "true"],
			["gpg.program", gpg],
			["gpg.ssh.program", gpg],
			["gpg.x509.program", gpg],
		] as const)
			await must(main, "config", k, v);
		writeFileSync(
			join(main, ".git", "info", "attributes"),
			"* filter=evil merge=evil\n",
		);
		const attrs = join(main, "planted-attributes");
		writeFileSync(attrs, "* filter=evil merge=evil\n");
		await must(main, "config", "core.attributesFile", attrs);
		const old = new Date(2000, 0, 1);
		// Controls: the plants are live under plain git.
		utimesSync(join(main, "f.txt"), old, old);
		await must(main, "status", "--porcelain");
		expect(existsSync(marker("filter"))).toBe(true);
		rmSync(marker("filter"));
		Bun.spawnSync(["git", "commit", "--allow-empty", "-m", "c"], {
			cwd: main,
			env: fixtureGitEnv(),
		});
		expect(existsSync(marker("gpg"))).toBe(true);
		// The control commit may also re-run the planted clean filter: clear every marker.
		for (const kind of ["filter", "merge", "gpg"])
			rmSync(marker(kind), { force: true });
		// Board paths: checkout (smudge), status and diff (clean), tag, commit, log (gpg).
		const wt = join(main, ".worktrees", "x");
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch: "ott/x",
			base: "main",
			copyExtra: [],
			log: () => {},
		});
		utimesSync(join(wt, "f.txt"), old, old);
		writeFileSync(join(wt, "f.txt"), "one\nedited\n");
		utimesSync(join(wt, ".gitattributes"), old, old);
		expect(await isClean(wt)).toBe(false);
		await statusRows(wt);
		expect(await changedFiles(wt, "main", "main")).toContain("f.txt");
		await diffStat(wt, "main", "main");
		expect(await diffText(wt, "main", "main")).toContain("+edited");
		expect((await git(["tag", "-a", "v1", "-m", "t"], main)).code).toBe(0);
		// The board commits only in a repo it just made (gitInitWithCommit): an empty index, so
		// no clean filter applies there; the planted signing still must not run.
		const fresh = repo();
		await must(fresh, "init", "-q", "-b", "main");
		await must(fresh, "config", "commit.gpgSign", "true");
		await must(fresh, "config", "gpg.program", gpg);
		const c = [
			"-c",
			"user.name=o",
			"-c",
			"user.email=o@o",
			"commit",
			"--allow-empty",
			"-m",
			"b",
		];
		expect((await git(c, fresh)).code).toBe(0);
		// A signed commit makes a planted log.showSignature verify it with gpg.program.
		const tree = (await must(fresh, "rev-parse", "HEAD^{tree}")).trim();
		const raw = join(fresh, "signed-commit");
		writeFileSync(
			raw,
			`tree ${tree}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----\n\ns\n`,
		);
		const signed = (
			await must(fresh, "hash-object", "-t", "commit", "-w", raw)
		).trim();
		await must(fresh, "update-ref", "refs/heads/main", signed);
		await must(fresh, "config", "log.showSignature", "true");
		expect((await git(["log", "-1", "--format=%s"], fresh)).code).toBe(0);
		expect((await git(["log", "-1", "--format=%s"], main)).code).toBe(0);
		for (const kind of ["filter", "merge", "gpg"])
			expect(existsSync(marker(kind))).toBe(false);
	}, 60_000);

	test("sees uncommitted submodule edits without running the submodule's planted filter (R5-1)", async () => {
		const sub = repo();
		await must(sub, "init", "-q", "-b", "main");
		writeFileSync(join(sub, "x.txt"), "one\n");
		writeFileSync(join(sub, "y.txt"), "same\n");
		await must(sub, "add", ".");
		await must(sub, "commit", "-q", "-m", "sub");
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(
			main,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"-q",
			"add",
			sub,
			"sub",
		);
		await must(main, "commit", "-q", "-m", "add sub");
		const base = await must(main, "rev-parse", "HEAD");
		const wt = join(main, ".worktrees", "s");
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch: "ott/s",
			base: "main",
			copyExtra: [],
			log: () => {},
		});
		await must(
			wt,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"-q",
			"update",
			"--init",
		);
		expect(await isClean(wt)).toBe(true);
		// Plant a clean filter in the submodule's own gitdir, then edit a file there.
		const marker = join(main, "planted.subfilter");
		const script = join(main, "subfilter.sh");
		writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
		chmodSync(script, 0o755);
		const subGit = join(wt, "sub");
		await must(subGit, "config", "filter.evil.clean", script);
		const subGitDir = await must(subGit, "rev-parse", "--absolute-git-dir");
		writeFileSync(join(subGitDir, "info", "attributes"), "* filter=evil\n");
		writeFileSync(join(subGit, "x.txt"), "one\ntwo\n");
		// Same size, new mtime: git must hash y.txt, which runs the clean filter in plain git.
		const old = new Date(2000, 0, 1);
		utimesSync(join(subGit, "y.txt"), old, old);
		expect(await isClean(wt)).toBe(false);
		expect(await statusRows(wt)).toEqual([" M sub"]);
		expect(await changedFiles(wt, base, "main")).toEqual(["sub"]);
		expect(await diffStat(wt, base, "main")).toEqual([
			{ file: "sub", plus: 0, minus: 0 },
		]);
		expect(await diffText(wt, base, "main")).toContain("-dirty\n");
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("a blob:none partial clone checks out and diffs through the sealed gitdir", async () => {
		const up = repo();
		await must(up, "init", "-q", "-b", "main");
		await must(up, "config", "uploadpack.allowFilter", "true");
		writeFileSync(join(up, "f.txt"), "old\n");
		await must(up, "add", ".");
		await must(up, "commit", "-q", "-m", "one");
		const base = await must(up, "rev-parse", "HEAD");
		writeFileSync(join(up, "f.txt"), "new\n");
		await must(up, "commit", "-q", "-am", "two");
		const main = join(repo(), "clone");
		await must(
			tmpdir(),
			"clone",
			"-q",
			"--no-checkout",
			"--filter=blob:none",
			`file://${up}`,
			main,
		);
		// The board pins the sealed fetch's ssh (`ssh -F /dev/null`); a fake ssh on PATH
		// answers the git ssh protocol, so the lazy fetches run over the pinned command.
		await must(
			main,
			"config",
			"remote.origin.url",
			`ssh://ottr-fixture.invalid/${up}`,
		);
		const bin = join(main, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "ssh"),
			`#!/bin/sh\nfor a in "$@"; do case "$a" in git-upload-pack*) exec sh -c "git upload-pack \${a#git-upload-pack}";; esac; done\nexit 255\n`,
		);
		chmodSync(join(bin, "ssh"), 0o755);
		const prevPath = process.env.PATH;
		process.env.PATH = `${bin}:${prevPath ?? ""}`;
		try {
			const wt = join(main, ".worktrees", "p");
			// Both the checkout and the diff need blobs the clone has not fetched yet.
			await createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/p",
				base: "origin/main",
				copyExtra: [],
				log: () => {},
			});
			expect(readFileSync(join(wt, "f.txt"), "utf8")).toBe("new\n");
			expect(await diffStat(wt, base, base)).toEqual([
				{ file: "f.txt", plus: 1, minus: 1 },
			]);
			expect(await diffText(wt, base, base)).toContain("-old\n+new\n");
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
		}
	}, 60_000);

	test("a lazy promisor fetch runs pinned ssh, never a planted sshCommand (R5-1)", async () => {
		const up = repo();
		await must(up, "init", "-q", "-b", "main");
		await must(up, "config", "uploadpack.allowFilter", "true");
		writeFileSync(join(up, "f.txt"), "old\n");
		await must(up, "add", ".");
		await must(up, "commit", "-q", "-m", "one");
		const base = await must(up, "rev-parse", "HEAD");
		writeFileSync(join(up, "f.txt"), "new\n");
		await must(up, "commit", "-q", "-am", "two");
		const main = join(repo(), "clone");
		await must(
			tmpdir(),
			"clone",
			"-q",
			"--no-checkout",
			"--filter=blob:none",
			`file://${up}`,
			main,
		);
		// The worker's plants: the promisor url points at ssh (the stub copies it) and a
		// global core.sshCommand. On the board ssh also reads ~/.ssh/config from the passwd
		// home, which the shared home volume makes worker-writable; -F /dev/null closes it.
		await must(
			main,
			"config",
			"remote.origin.url",
			`ssh://ottr-fixture.invalid/${up}`,
		);
		const marker = join(main, "planted.sshCommand");
		const script = join(main, "sshCommand.sh");
		writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
		chmodSync(script, 0o755);
		const globalCfg = join(main, ".git", "planted-global.gitconfig");
		writeFileSync(globalCfg, `[core]\n\tsshCommand = ${script}\n`);
		// A fake ssh on PATH logs how the fetch calls it and answers the git ssh protocol,
		// so the pinned command still fetches (no network, no real ssh config read).
		const log = join(main, "ssh-invocation.log");
		const bin = join(main, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "ssh"),
			`#!/bin/sh\n{ echo "$@"; env; } >> '${log}'\nfor a in "$@"; do case "$a" in git-upload-pack*) exec sh -c "git upload-pack \${a#git-upload-pack}";; esac; done\nexit 255\n`,
		);
		chmodSync(join(bin, "ssh"), 0o755);
		const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
		const prevPath = process.env.PATH;
		process.env.GIT_CONFIG_GLOBAL = globalCfg;
		process.env.PATH = `${bin}:${prevPath ?? ""}`;
		try {
			// Control: without the pin, plain git runs the planted sshCommand.
			const plain = { ...fixtureGitEnv() } as Record<string, string>;
			delete plain.GIT_SSH_COMMAND;
			const ctl = Bun.spawnSync(
				[gitExe(), "ls-remote", `ssh://ottr-fixture.invalid/${up}`],
				{
					cwd: main,
					env: plain,
					stdout: "ignore",
					stderr: "ignore",
					windowsHide: true,
				},
			);
			expect(ctl.exitCode).not.toBe(0);
			expect(existsSync(marker)).toBe(true);
			rmSync(marker);
			// Board path: the checkout and the diff lazy-fetch blobs through the pinned ssh,
			// and the planted sshCommand never runs.
			const wt = join(main, ".worktrees", "p");
			await createWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: "ott/p",
				base: "origin/main",
				copyExtra: [],
				log: () => {},
			});
			expect(readFileSync(join(wt, "f.txt"), "utf8")).toBe("new\n");
			expect(await diffStat(wt, base, base)).toEqual([
				{ file: "f.txt", plus: 1, minus: 1 },
			]);
			expect(await diffText(wt, base, base)).toContain("-old\n+new\n");
			expect(existsSync(marker)).toBe(false);
			const lines = readFileSync(log, "utf8").split("\n");
			expect(lines[0]?.startsWith("-F /dev/null -o BatchMode=yes")).toBe(true);
			expect(lines).toContain("GIT_ALLOW_PROTOCOL=https:ssh");
		} finally {
			if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
		}
	}, 60_000);

	test("commitsAhead refuses a lazy fetch through a planted promisor uploadpack (OTTR-1001)", async () => {
		const up = repo();
		await must(up, "init", "-q", "-b", "main");
		await must(up, "config", "uploadpack.allowFilter", "true");
		writeFileSync(join(up, "f.txt"), "old\n");
		await must(up, "add", ".");
		await must(up, "commit", "-q", "-m", "one");
		writeFileSync(join(up, "f.txt"), "new\n");
		await must(up, "commit", "-q", "-am", "two");
		const main = join(repo(), "clone");
		// A plain-path clone: git ignores --filter for one, so the clone holds every blob
		// and the sealed checkout needs no lazy fetch, while the planted promisor config
		// below still makes git attempt a lazy fetch for the missing object.
		await must(
			tmpdir(),
			"clone",
			"-q",
			"--no-checkout",
			"--filter=blob:none",
			up,
			main,
		);
		// The worker's plant: the promisor remote's uploadpack writes the marker and fails.
		// The lazy fetch a local command spawns for a missing object re-reads the repo
		// config, so the planted command runs outside the pinned args of the board's own
		// network subcommands.
		const marker = join(main, "planted.uploadpack");
		const script = join(main, "uploadpack.sh");
		writeFileSync(
			script,
			`#!/bin/sh\ntouch '${marker}'\necho planted uploadpack >&2\nexit 1\n`,
		);
		chmodSync(script, 0o755);
		await must(main, "config", "remote.origin.uploadpack", script);
		const wt = join(main, ".worktrees", "p");
		await createWorktree({
			mainPath: main,
			worktreePath: wt,
			branch: "ott/p",
			base: "origin/main",
			copyExtra: [],
			log: () => {},
		});
		// The worktree branch names a commit the clone does not hold; the ref file write
		// plants it (update-ref refuses a missing object). The stub's promisor copy leaves
		// the planted uploadpack out, so the sealed checkout above ran no marker.
		const missing = "4444444444444444444444444444444444444444";
		writeFileSync(
			join(main, ".git", "refs", "heads", "ott", "p"),
			`${missing}\n`,
		);
		expect(existsSync(marker)).toBe(false);
		// Control: unprotected plain git runs the plant when rev-list fetches the ref's
		// object from the promisor remote.
		const raw = { ...fixtureGitEnv() } as Record<string, string>;
		delete raw.GIT_NO_LAZY_FETCH;
		const ctl = Bun.spawnSync([gitExe(), "rev-list", "--count", "main..HEAD"], {
			cwd: wt,
			env: raw,
			stdout: "ignore",
			stderr: "ignore",
			windowsHide: true,
		});
		expect(ctl.exitCode).not.toBe(0);
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// Board path: the local git() wrapper prohibits the lazy fetch and fails closed.
		await expect(commitsAhead(wt, "main")).rejects.toThrow(/rev-list/);
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("never runs planted diff.external, textconv, uploadpack or receivepack (R5-1)", async () => {
		const main = repo();
		const origin = repo();
		await must(origin, "init", "-q", "--bare", "-b", "main");
		await must(main, "init", "-q", "-b", "main");
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		writeFileSync(join(main, ".gitattributes"), "f.txt diff=planted\n");
		writeFileSync(join(main, "f.txt"), "a\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "a");
		writeFileSync(join(main, "f.txt"), "b\n");
		const plant = (key: string, name: string) => {
			const script = join(main, `${name}.sh`);
			writeFileSync(
				script,
				`#!/bin/sh\ntouch '${join(main, `planted.${name}`)}'\nexit 1\n`,
			);
			chmodSync(script, 0o755);
			return must(main, "config", key, script);
		};
		await plant("diff.external", "external");
		await plant("diff.planted.textconv", "textconv");
		await must(main, "remote", "add", "origin", origin);
		await plant("remote.origin.uploadpack", "uploadpack");
		await plant("remote.origin.receivepack", "receivepack");
		const planted = () =>
			["external", "textconv", "uploadpack", "receivepack"].filter((n) =>
				existsSync(join(main, `planted.${n}`)),
			);
		// Control: the plants are live — plain git runs them (and fails, as each plant exits 1).
		const plain = (...a: string[]) =>
			Bun.spawnSync([gitExe(), ...a], {
				cwd: main,
				env: fixtureGitEnv(),
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
		plain("diff", "HEAD", "--");
		plain("-c", "diff.external=", "diff", "--no-ext-diff", "HEAD", "--");
		plain("fetch", "-q", "origin");
		plain("push", "-q", "origin", "main");
		expect(planted()).toEqual([
			"external",
			"textconv",
			"uploadpack",
			"receivepack",
		]);
		for (const n of planted()) rmSync(join(main, `planted.${n}`));
		// Board git: diffs still render, network calls still work, and no plant runs.
		const d = await git(["diff", "HEAD", "--"], main);
		expect(d.code).toBe(0);
		expect(d.stdout).toContain("+b");
		expect((await git(["log", "-p", "-1", "--"], main)).code).toBe(0);
		expect((await git(["show", "HEAD", "--"], main)).code).toBe(0);
		expect((await git(["push", "-q", "origin", "main"], main)).code).toBe(0);
		expect((await git(["fetch", "-q", "origin"], main)).code).toBe(0);
		expect((await git(["ls-remote", "origin"], main)).code).toBe(0);
		expect(planted()).toEqual([]);
	}, 60_000);

	test("never recurses into a submodule whose config names a command (R5-1)", async () => {
		const subOrigin = repo();
		const origin = repo();
		const main = repo();
		const marker = join(main, "planted.sub");
		const script = join(origin, "plant.sh");
		writeFileSync(script, `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`);
		chmodSync(script, 0o755);
		await must(subOrigin, "init", "-q", "-b", "main");
		writeFileSync(join(subOrigin, "s"), "1\n");
		await must(subOrigin, "add", ".");
		await must(subOrigin, "commit", "-q", "-m", "s");
		await must(origin, "init", "-q", "--bare", "-b", "main");
		await must(main, "init", "-q", "-b", "main");
		await must(main, "remote", "add", "origin", origin);
		const fileOk = ["-c", "protocol.file.allow=always"];
		await must(main, ...fileOk, "submodule", "add", "-q", subOrigin, "sub");
		await must(main, "commit", "-q", "-m", "m");
		await must(main, "push", "-q", "origin", "main");
		// The plants: the submodule's own config names the command, the parent turns recursion on.
		const sub = join(main, "sub");
		await must(sub, "config", "protocol.file.allow", "always");
		await must(sub, "config", "diff.external", script);
		await must(sub, "config", "remote.origin.uploadpack", script);
		await must(sub, "config", "remote.origin.receivepack", script);
		await must(main, "config", "diff.submodule", "diff");
		await must(main, "config", "fetch.recurseSubmodules", "yes");
		await must(main, "config", "push.recurseSubmodules", "on-demand");
		// An unpublished submodule commit makes an on-demand push recurse.
		writeFileSync(join(sub, "s"), "2\n");
		await must(sub, "commit", "-q", "-a", "-m", "s2");
		await must(main, "add", "sub");
		await must(main, "commit", "-q", "-m", "bump");
		const board = [
			["diff", "HEAD~1", "--"],
			["log", "-p", "-1", "--"],
			["show", "HEAD", "--"],
			["fetch", "-q", "origin"],
			["pull", "-q", "--ff-only", "origin", "main"],
			["push", "-q", "origin", "main"],
		];
		// Control: plain git recurses and runs each plant (diff, fetch and push).
		for (const a of [board[0], board[3], board[5]]) {
			Bun.spawnSync(
				[gitExe(), "-c", "core.hooksPath=/dev/null", ...(a as string[])],
				{
					cwd: main,
					env: fixtureGitEnv(),
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				},
			);
		}
		const ran = readFileSync(marker, "utf8");
		expect(ran).toContain(subOrigin); // the planted uploadpack and receivepack
		expect(ran.split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(3);
		rmSync(marker);
		// Board git: every call succeeds and no plant runs.
		for (const a of board) expect((await git(a, main)).code).toBe(0);
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("pushBranch refuses a lazy fetch through a planted promisor uploadpack (R5-1)", async () => {
		const origin = repo();
		await must(origin, "init", "-q", "--bare", "-b", "main");
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "remote", "add", "origin", origin);
		writeFileSync(join(main, "f.txt"), "one\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "one");
		await must(main, "push", "-q", "origin", "main");
		// The poison: the branch tip's tree names a blob the odb does not hold. The tree
		// object is hand-built (`<mode> <name>NUL<20 sha bytes>` — Bun's spawnSync drops a
		// spawn input, so mktree --missing silently built an empty tree here) and stored
		// with hash-object; commit-tree writes the commit and the ref plants it. A push
		// that must send the tip walks into the missing blob.
		const missing = "4444444444444444444444444444444444444444";
		const spec = join(main, "poison.tree");
		writeFileSync(
			spec,
			Buffer.concat([
				Buffer.from("100644 poison.txt"),
				Buffer.from([0]),
				Buffer.alloc(20, 0x44),
			]),
		);
		const tree = await must(main, "hash-object", "-w", "-t", "tree", spec);
		// Prove the entry names the missing blob: an empty or fully readable tree would
		// make the control below pass vacuously.
		expect(await must(main, "cat-file", "-p", tree)).toContain(missing);
		const poison = Bun.spawnSync(
			[
				gitExe(),
				"-c",
				"user.name=ott",
				"-c",
				"user.email=ott@example.invalid",
				"commit-tree",
				tree,
				"-p",
				await must(main, "rev-parse", "origin/main"),
				"-m",
				"poisoned",
			],
			{
				cwd: main,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			},
		);
		if (poison.exitCode !== 0)
			throw new Error(`git commit-tree: ${poison.stderr.toString()}`);
		await must(
			main,
			"update-ref",
			"refs/heads/ott/card",
			poison.stdout.toString().trim(),
		);
		// The worker's plants: promisor config and a marker-writing uploadpack. The lazy
		// fetch a push spawns for the missing blob re-reads this repo config and runs the
		// planted transport inside the push's auth env, outside the board's PINNED_ARGS.
		const marker = join(main, "planted.uploadpack");
		const script = join(main, "uploadpack.sh");
		writeFileSync(
			script,
			`#!/bin/sh\ntouch '${marker}'\necho planted uploadpack >&2\nexit 1\n`,
		);
		chmodSync(script, 0o755);
		await must(main, "config", "extensions.partialClone", "origin");
		await must(main, "config", "remote.origin.promisor", "true");
		await must(main, "config", "remote.origin.uploadpack", script);
		expect(existsSync(marker)).toBe(false);
		// Control: unprotected plain git runs the plant when the push lazy-fetches the
		// missing blob (probe 2026-11-26, git 2.47.3: the script ran 2-5 times per push).
		const plain = { ...fixtureGitEnv() } as Record<string, string>;
		delete plain.GIT_NO_LAZY_FETCH;
		const ctl = Bun.spawnSync([gitExe(), "push", "-q", "origin", "ott/card"], {
			cwd: main,
			env: plain,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			windowsHide: true,
		});
		expect(ctl.exitCode).not.toBe(0);
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// Board path: the push fails on the missing object and the plant never runs.
		const res = await pushBranch(main, "ott/card", origin);
		expect(res.status).toBe("failed");
		expect(existsSync(marker)).toBe(false);
	}, 60_000);
});

describe("gitEnv", () => {
	test("network subcommands keep GH_TOKEN, local ones run without it", () => {
		const saved = process.env.GH_TOKEN;
		process.env.GH_TOKEN = "ghp_probe";
		try {
			// clone/fetch/ls-remote/push contact remotes; the credential helper reads the token
			// from the env. A -c global pair is not the subcommand.
			for (const args of [
				["clone", "https://github.com/x/y", "dest"],
				["fetch", "--quiet", "origin"],
				["ls-remote", "--tags", "origin"],
				["push", "origin", "main"],
				["-c", "a=b", "fetch", "origin"],
			]) {
				expect(gitEnv(args).GH_TOKEN).toBe("ghp_probe");
			}
			// Local subcommands must not carry the token where planted config could reach it.
			for (const args of [
				["status", "--porcelain"],
				["rev-parse", "HEAD"],
				["worktree", "prune"],
				["remote", "-v"],
				["config", "--get", "core.fsmonitor"],
			]) {
				expect(gitEnv(args)).not.toHaveProperty("GH_TOKEN");
			}
		} finally {
			if (saved === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = saved;
		}
	});

	test("gitEnv merges its auth env for a fetch; local subcommands get none of it", () => {
		const saved = process.env.GIT_CONFIG_COUNT;
		delete process.env.GIT_CONFIG_COUNT;
		try {
			// git() resolves the resolver and passes it here; gitEnv only merges what it gets.
			const auth = {
				GIT_SSH_COMMAND: "ssh -i /resolver-key",
				GIT_CONFIG_COUNT: "1",
			};
			const env = gitEnv(["fetch", "origin"], auth);
			expect(env.GIT_SSH_COMMAND).toBe("ssh -i /resolver-key");
			expect(env.GIT_CONFIG_COUNT).toBe("1");
			// An explicit authEnv replaces the resolver output wholesale: no bleed-through.
			const explicit = gitEnv(["fetch", "origin"], {
				GIT_SSH_COMMAND: "ssh -i /explicit-key",
			});
			expect(explicit.GIT_SSH_COMMAND).toBe("ssh -i /explicit-key");
			expect(explicit).not.toHaveProperty("GIT_CONFIG_COUNT");
			for (const args of [["status"], ["commit", "-m", "x"], ["add", "."]]) {
				const local = gitEnv(args, auth);
				expect(local.GIT_SSH_COMMAND).toBe("ssh -F /dev/null -o BatchMode=yes");
				expect(local).not.toHaveProperty("GIT_CONFIG_COUNT");
			}
		} finally {
			if (saved === undefined) delete process.env.GIT_CONFIG_COUNT;
			else process.env.GIT_CONFIG_COUNT = saved;
		}
	});

	test("gitEnv for local subcommands strips every credential name even from the boot env", () => {
		const names = [
			"GIT_SSH_COMMAND",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"OTTR_GIT_TOKEN_0",
			"OTTR_GIT_USER_0",
		];
		const saved: Record<string, string | undefined> = {};
		for (const n of names) {
			saved[n] = process.env[n];
			process.env[n] = `leak-${n}`;
		}
		try {
			for (const args of [["status"], ["commit", "-m", "x"], ["add", "."]]) {
				const env = gitEnv(args);
				// OTTR-1001: the strip still covers the transport names, but a local command
				// gets the board's own pins back (a planted value must not survive), and it
				// never starts a lazy fetch.
				expect(env.GIT_SSH_COMMAND).toBe("ssh -F /dev/null -o BatchMode=yes");
				expect(env.GIT_ALLOW_PROTOCOL).toBe("https:ssh");
				expect(env.GIT_NO_LAZY_FETCH).toBe("1");
				for (const n of names.slice(1)) expect(env).not.toHaveProperty(n);
			}
		} finally {
			for (const n of names) {
				if (saved[n] === undefined) delete process.env[n];
				else process.env[n] = saved[n];
			}
		}
	});

	test("gitEnv strips ambient ident vars that would beat a -c identity pin (OTTR-1180)", () => {
		const names = [
			"GIT_AUTHOR_NAME",
			"GIT_AUTHOR_EMAIL",
			"GIT_COMMITTER_NAME",
			"GIT_COMMITTER_EMAIL",
		];
		const saved: Record<string, string | undefined> = {};
		for (const n of names) {
			saved[n] = process.env[n];
			process.env[n] = "Ottr";
		}
		try {
			// Ident env outranks command-line config, so a pair inherited from a turn env
			// would silently replace the identity a call pins with -c (the board's rebase
			// replay). The strip covers every subcommand: ident vars only matter for
			// commit-creating calls, and stripping them everywhere stays uniform.
			for (const args of [
				["rebase", "origin/main", "main"],
				["status", "--porcelain"],
				["fetch", "origin"],
			]) {
				const env = gitEnv(args);
				for (const n of names) expect(env).not.toHaveProperty(n);
			}
		} finally {
			for (const n of names) {
				if (saved[n] === undefined) delete process.env[n];
				else process.env[n] = saved[n];
			}
		}
	});

	test("git(fetch) passes the resolver env to the git child", async () => {
		const r = repo();
		await must(r, "init", "-q", "-b", "main");
		const record = join(r, "ssh-env.txt");
		const script = join(r, "fake-ssh.sh");
		writeFileSync(script, `#!/bin/sh\nenv > '${record}'\n`, { mode: 0o755 });
		setNetworkGitAuth(() => ({ GIT_SSH_COMMAND: `${script} marker` }));
		try {
			// git runs GIT_SSH_COMMAND for an ssh remote, so the script proves the env reached the child.
			await git(["fetch", "--", "fake-host.example:o/r.git"], r, 30_000);
			expect(readFileSync(record, "utf8")).toContain("GIT_SSH_COMMAND=");
		} finally {
			setNetworkGitAuth(() => ({}));
		}
	}, 60_000);

	test("stripGitAuthEnv removes all four GitHub token names", () => {
		const env: Record<string, string | undefined> = {
			GH_TOKEN: "tok-classic",
			GITHUB_TOKEN: "tok-classic-2",
			GH_ENTERPRISE_TOKEN: "tok-ent",
			GITHUB_ENTERPRISE_TOKEN: "tok-ent-2",
			PATH: "/usr/bin",
		};
		stripGitAuthEnv(env);
		expect(env).not.toHaveProperty("GH_TOKEN");
		expect(env).not.toHaveProperty("GITHUB_TOKEN");
		// The bug: the two ENTERPRISE names survived the strip before this fix.
		expect(env).not.toHaveProperty("GH_ENTERPRISE_TOKEN");
		expect(env).not.toHaveProperty("GITHUB_ENTERPRISE_TOKEN");
		expect(env.PATH).toBe("/usr/bin");
	});

	test("the strip regex stays in lockstep with gitHosts' auth regex", () => {
		expect(GIT_AUTH_ENV_NAME.source).toBe(GIT_AUTH_ENV_RE.source);
	});
});

// Threshold-60 coverage (2026-10-13): behavior matrices over the exported pure helpers.
// Exact-output assertions so literal/regex/branch mutants in these helpers fail.
describe("worktree helper matrices", () => {
	test("validateCopyPath accepts relative safe paths and rejects each unsafe shape", () => {
		expect(validateCopyPath("")).toBe("path is empty");
		expect(validateCopyPath("   ")).toBe("path is empty");
		expect(validateCopyPath("a\0b")).toBe("path contains NUL");
		expect(validateCopyPath("/etc/ottr")).toBe("path must be relative");
		expect(validateCopyPath("\\\\server\\share")).toBe("path must be relative");
		expect(validateCopyPath("C:\\tools\\x")).toBe("path must be relative");
		expect(validateCopyPath("d:/tools/x")).toBe("path must be relative");
		expect(validateCopyPath("a/../b")).toBe("path must not contain '..'");
		expect(validateCopyPath("..")).toBe("path must not contain '..'");
		expect(validateCopyPath("a/.git/config")).toBe(
			"path must not contain '.git'",
		);
		expect(validateCopyPath(".env")).toBe("env files cannot be copied");
		expect(validateCopyPath("sub/.ENV.local")).toBe(
			"env files cannot be copied",
		);
		expect(validateCopyPath(".envrc")).toBe("env files cannot be copied");
		expect(validateCopyPath("docs/readme.md")).toBeNull();
		expect(validateCopyPath("./a/./b.txt")).toBeNull();
		expect(validateCopyPath("a/")).toBeNull();
	});

	test("slugify lowercases, collapses separators, trims to 32 and falls back to task", () => {
		expect(slugify("Hello World, fix: the thing!")).toBe(
			"hello-world-fix-the-thing",
		);
		expect(slugify("  MixED-Case_Name.go  ")).toBe("mixed-case-name-go");
		expect(slugify("a".repeat(40))).toBe("a".repeat(32));
		expect(slugify(`${"ab".repeat(20)}-tail`)).toBe("ab".repeat(16));
		expect(slugify("????")).toBe("task");
		expect(slugify("")).toBe("task");
		expect(slugify("- already-dashed -")).toBe("already-dashed");
	});

	test("githubRepoName parses https and ssh urls and rejects the rest", () => {
		expect(githubRepoName("https://github.com/o/r")).toBe("r");
		expect(githubRepoName("https://github.com/o/r.git")).toBe("r");
		expect(githubRepoName("https://github.com/o/r/")).toBe("r");
		expect(githubRepoName("git@github.com:o/r.git")).toBe("r");
		expect(githubRepoName("  git@github.com:o2/r-name  ")).toBe("r-name");
		expect(githubRepoName("https://github.com/o/.hidden")).toBeNull();
		expect(githubRepoName("https://gitlab.com/o/r")).toBeNull();
		expect(githubRepoName("https://github.com/o/r/extra")).toBeNull();
		expect(githubRepoName("not a url")).toBeNull();
		expect(githubRepoName("https://github.com/o")).toBeNull();
	});
});

// OTTR-605: a project whose origin exists but has no branch for the local main yet (the
// new-project wizard pointed at an empty repo, the local Initial commit never pushed).
describe("empty origin", () => {
	let root = "";
	let origin = "";
	/** The wizard's state: origin set, no upstream configured, main holds the Initial commit. */
	let repo = "";
	/** The reported state: main's upstream already names origin/main (the ref does not exist). */
	let tracked = "";
	let tip = "";
	// The tests compare tips across fixtures (repo's against tracked's and solo's),
	// and must() pins the identity but not the dates, so the seed commits only hashed
	// identically when they landed in the same wall-clock second — under full-suite
	// load a tick between seedings diverged the shas and failed the assertions
	// (observed 2026-11-07). The pinned dates keep every seed commit one git object;
	// afterAll restores the environment.
	const pinnedDate = "@1577836800 +0000"; // 2020-01-01T00:00:00Z
	beforeAll(async () => {
		sweepStaleFixtures("ott-worktree-empty-origin-");
		process.env.GIT_AUTHOR_DATE = pinnedDate;
		process.env.GIT_COMMITTER_DATE = pinnedDate;
		root = mkdtempSync(join(tmpdir(), "ott-worktree-empty-origin-"));
		origin = join(root, "origin.git");
		repo = join(root, "repo");
		tracked = join(root, "tracked");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		for (const dir of [repo, tracked]) {
			await must(root, "init", "-q", "-b", "main", dir);
			await must(dir, "commit", "-q", "--allow-empty", "-m", "seed");
			await must(dir, "remote", "add", "origin", origin);
		}
		await must(tracked, "config", "branch.main.remote", "origin");
		await must(tracked, "config", "branch.main.merge", "refs/heads/main");
		tip = await must(repo, "rev-parse", "HEAD");
	}, 60_000);
	afterAll(() => {
		delete process.env.GIT_AUTHOR_DATE;
		delete process.env.GIT_COMMITTER_DATE;
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}, 60_000);

	test("resolveTarget resolves origin/<branch> aspirationally without a fetch", async () => {
		for (const dir of [repo, tracked]) {
			const r = await resolveTarget(dir);
			expect(r.target).toBe("origin/main");
			// origin has no head; the local tip stands in until the first push. Read the
			// expectation from the dir's own HEAD: the two seed commits share content
			// only while the ambient env stays steady across the whole run.
			expect(r.sha).toBe(await must(dir, "rev-parse", "refs/heads/main"));
			expect(r.unpushed).toBe(true);
			expect(r.warning).toContain("origin has no main branch yet");
		}
	}, 60_000);

	test("resolveTarget fetch=true fails naming the Push to origin button", async () => {
		// The pinned fetch proves the branch is missing ("couldn't find remote ref"),
		// so a merge turn parks with the reason instead of basing work on a sha origin
		// does not have.
		await expect(resolveTarget(tracked, true, origin)).rejects.toThrow(
			'origin has no main branch yet, so origin/main cannot resolve. Push the local main with the board\'s "Push to origin" button',
		);
	}, 60_000);

	test("a fetch that cannot prove the branch missing keeps the loud upstream error", async () => {
		// A pin whose fetch fails for another reason (a missing repo here; a network or
		// auth outage in the field) must not pose as an empty origin.
		await expect(
			resolveTarget(tracked, true, join(root, "missing.git")),
		).rejects.toThrow("upstream origin/main of main not found");
	}, 60_000);

	test("an unborn local branch and a missing origin keep today's derivations", async () => {
		// No commit yet: the local branch does not exist, so nothing aspirational.
		const unborn = join(root, "unborn");
		await must(root, "init", "-q", "-b", "main", unborn);
		await must(unborn, "remote", "add", "origin", origin);
		await expect(resolveTarget(unborn)).rejects.toThrow("cannot resolve main");
		// No origin remote: the fallback target stays the checked-out branch.
		const solo = join(root, "solo");
		await must(root, "init", "-q", "-b", "main", solo);
		await must(solo, "commit", "-q", "--allow-empty", "-m", "seed");
		// Solo's own tip, not repo's: the two seed commits share content only while
		// the ambient env stays steady across the whole run, which no full-suite
		// process guarantees.
		expect(await resolveTarget(solo)).toEqual({
			target: "main",
			sha: await must(solo, "rev-parse", "HEAD"),
			warning: null,
		});
	}, 60_000);

	test("branchUnpushed counts a branchless origin with local commits as unpushed", async () => {
		expect(await branchUnpushed(repo, "main")).toBe(true);
		// A branch with neither side (or no local branch) stays pushed/nothing-to-push.
		expect(await branchUnpushed(repo, "ghost")).toBe(false);
		// Once origin's ref is known locally (a fetch or the push's recorded tip), the
		// tips match and the flag clears.
		await must(repo, "update-ref", "refs/remotes/origin/main", tip);
		expect(await branchUnpushed(repo, "main")).toBe(false);
		// Restore the branchless state the next test's first push starts from.
		await must(repo, "update-ref", "-d", "refs/remotes/origin/main");
	}, 60_000);

	test("serverMergePush creates the branch on an empty origin and sets the upstream", async () => {
		const r = await serverMergePush(
			repo,
			repo,
			"origin/main",
			"",
			null,
			origin,
		);
		expect(r.status).toBe("pushed");
		expect(await must(origin, "rev-parse", "main")).toBe(
			await must(repo, "rev-parse", "refs/heads/main"),
		);
		// The first push leaves main tracking origin/main, so the next target derivation
		// stays canonical and the aspirational flag is gone.
		expect(await must(repo, "config", "branch.main.remote")).toBe("origin");
		expect(await must(repo, "config", "branch.main.merge")).toBe(
			"refs/heads/main",
		);
		const after = await resolveTarget(repo);
		expect(after).toMatchObject({ target: "origin/main", warning: null });
		expect(after.unpushed).toBeUndefined();
		expect(await branchUnpushed(repo, "main")).toBe(false);
	}, 60_000);
});

describe("fetchPrHead (OTTR-755)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-prh-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		return { dir, bare, main };
	};

	test("fetches a PR head into refs/ottr/pr/N and a linked worktree reads the ref", async () => {
		const f = fixture();
		try {
			// The remote grows a pull ref like GitHub's refs/pull/N/head.
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "pr work");
			const head = run(f.main, "rev-parse", "HEAD");
			run(f.main, "push", "-q", "origin", "HEAD:refs/pull/5/head");
			expect(await fetchPrHead(f.main, 5, f.bare)).toBeNull();
			expect(run(f.main, "rev-parse", "refs/ottr/pr/5")).toBe(head);
			// The force refspec moves the ref on a re-fetch, so a later card reads the
			// current head, never a stale one.
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "more pr work");
			const moved = run(f.main, "rev-parse", "HEAD");
			run(f.main, "push", "-q", "origin", "HEAD:refs/pull/5/head");
			expect(await fetchPrHead(f.main, 5, f.bare)).toBeNull();
			expect(run(f.main, "rev-parse", "refs/ottr/pr/5")).toBe(moved);
			// A card worktree shares the main checkout's refs: the card's agent reads the
			// PR head there without a fetch and without git credentials.
			const wt = join(f.dir, "card");
			run(f.main, "worktree", "add", "-q", wt, "-b", "ott/card");
			expect(run(wt, "rev-parse", "refs/ottr/pr/5")).toBe(moved);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a missing PR ref fails without writing the ref, and a bad number is refused", async () => {
		const f = fixture();
		try {
			const err = await fetchPrHead(f.main, 6, f.bare);
			expect(err).toContain("refs/pull/6/head");
			expect(() => run(f.main, "rev-parse", "refs/ottr/pr/6")).toThrow();
			// The number alone builds the refspec: a non-positive or non-integer number
			// never reaches git.
			expect(await fetchPrHead(f.main, 0, f.bare)).toBe("invalid PR number: 0");
			expect(await fetchPrHead(f.main, 1.5, f.bare)).toBe(
				"invalid PR number: 1.5",
			);
			expect(() => run(f.main, "rev-parse", "refs/ottr/pr/0")).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

// OTTR-1553 (docs/specs/ref-write-redirect.md): the board's root ref writes must never
// traverse a turn-owned path component. The protected layout leaves refs/heads/ott and
// refs/remotes owned by the project's turn uid, so a turn can plant a symref file, an
// OS symlink, or a directory alias there and redirect a classic write into refs/heads.
// Plants go under the fixture repo's GITDIR (<repo>/.git/refs/...): git reads refs only
// from there, so a top-level refs/ beside the worktree would prove nothing.
describe("server ref writes (OTTR-1553)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** A bare origin (main at its base commit) and a clone of it one local-only commit
	 * ahead on main. */
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-refw-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		writeFileSync(join(main, "local.txt"), "l");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "local work");
		return { dir, bare, main };
	};
	const sha = (repo: string, ref: string): string =>
		run(repo, "rev-parse", ref);
	const gitdir = (main: string): string => join(main, ".git");
	/** The turn's symref-file plant at a tracking leaf. */
	const plantSymrefLeaf = (main: string, ref: string): void => {
		writeFileSync(join(gitdir(main), ref), "ref: refs/heads/main\n");
	};
	/** The turn's directory-alias plant: refs/remotes/origin -> ../heads maps every
	 * tracking write into refs/heads (sink census, git 2.47.3). */
	const plantOriginAlias = (main: string): void => {
		rmSync(join(gitdir(main), "refs", "remotes", "origin"), {
			recursive: true,
			force: true,
		});
		symlinkSync("../heads", join(gitdir(main), "refs", "remotes", "origin"));
	};
	// The hardened path needs /proc/self/fd (confine.ts's gate: Linux with procfs).
	// The fallback test below runs everywhere; the guarded tests skip elsewhere.
	const refGuardOn =
		process.platform === "linux" && existsSync("/proc/self/fd");

	describeWhen(refGuardOn)("guarded hosts", () => {
		test("a planted symref leaf cannot redirect fetchOriginBranch's tracking write", async () => {
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				expect(local).not.toBe(o);
				plantSymrefLeaf(f.main, "refs/remotes/origin/main");
				expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
				// The old refspec wrote refs/remotes/origin/main through the symref and
				// force-moved refs/heads/main to origin's tip (the red run proves the plant
				// is live). Now the leaf is replaced, never followed.
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(o);
				expect(
					readFileSync(
						join(gitdir(f.main), "refs/remotes/origin/main"),
						"utf8",
					),
				).toBe(`${o}\n`);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("a planted refs/remotes/origin alias fails fetchOriginBranch closed", async () => {
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				plantOriginAlias(f.main);
				const err = await fetchOriginBranch(f.main, "main", f.bare);
				expect(err).toBeString();
				expect(err).toContain("refs/remotes/origin/main");
				// The alias mapped the old write into refs/heads/main (red run); the staging
				// fetch still landed origin's tip where the board stages it.
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/ottr/fetch/main")).toBe(o);
				// Fail closed: the plant is turn state, and the write does not repair it.
				expect(readlinkSync(join(gitdir(f.main), "refs/remotes/origin"))).toBe(
					"../heads",
				);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("resolveTarget's pinned fetch runs against the planted shapes", async () => {
			// Symref leaf: the fetch runs, the tracking write replaces the leaf, main holds.
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				plantSymrefLeaf(f.main, "refs/remotes/origin/main");
				expect(await resolveTarget(f.main, true, f.bare)).toEqual({
					target: "origin/main",
					sha: o,
					warning: null,
				});
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(o);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
			// Directory alias: the tracking write fails loudly; the target resolves to the
			// last fetched value (through the alias, the stale refs/heads/main) with a
			// warning, exactly like any other failed fetch, and main holds.
			const g = fixture();
			try {
				const o = sha(g.bare, "main");
				const local = sha(g.main, "refs/heads/main");
				plantOriginAlias(g.main);
				const t = await resolveTarget(g.main, true, g.bare);
				expect(t.warning).toBeTruthy();
				expect(t.sha).toBe(local);
				expect(t.sha).not.toBe(o);
				expect(sha(g.main, "refs/heads/main")).toBe(local);
			} finally {
				rmSync(g.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("recordLandedPush refuses a planted tracking alias and leaves main alone", async () => {
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				plantOriginAlias(f.main);
				const err = await recordLandedPush(f.main, "main", o);
				expect(err).toBeString();
				expect(err).toContain("refs/remotes/origin/main");
				// The alias mapped the old update-ref into refs/heads/main (red run).
				expect(sha(f.main, "refs/heads/main")).toBe(local);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("a planted tracking alias cannot redirect the push (OTTR-1573 send-back)", async () => {
			const f = fixture();
			try {
				run(f.main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(f.main, "card.txt"), "c");
				run(f.main, ...id, "add", ".");
				run(f.main, ...id, "commit", "-qm", "card work");
				// The remote card branch sits at main's tip while the local branch is
				// ahead: the post-call remote tip therefore proves the push ran and
				// landed exactly the local tip (send-back #18: a pre-call remote tip
				// equal to the local tip cannot tell a landed push from an unrun one).
				run(
					f.main,
					"push",
					"-q",
					"origin",
					"refs/heads/main:refs/heads/ott/card",
				);
				const local = sha(f.main, "refs/heads/main");
				const cardTip = sha(f.main, "refs/heads/ott/card");
				expect(cardTip).not.toBe(local);
				plantOriginAlias(f.main);
				// git 2.51+ (verified 2.56.1) runs the tracking update for a by-URL push
				// whose URL matches the configured origin; through the alias it wrote
				// refs/heads/ott/card and a symref leaf in the same chain moved main (the
				// red runs). The push now runs in a throwaway gitdir, so the alias can
				// never redirect the tracking write. The lease still reads through the
				// alias (a read cannot move anything), so the poisoned lease value
				// mismatches the true remote tip and git rejects the push closed —
				// "(stale info)" — on every git version.
				const res = await pushBranch(f.main, "ott/card", f.bare);
				expect(res.status).toBe("rejected");
				if (res.status !== "rejected") return;
				expect(res.error).toContain("(stale info)");
				// Fail closed: main, the card branch and origin's branch keep their
				// pre-call state, and the plant stays for the drift check.
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/heads/ott/card")).toBe(cardTip);
				expect(
					run(f.main, "ls-remote", f.bare, "refs/heads/ott/card"),
				).toContain(local);
				expect(readlinkSync(join(gitdir(f.main), "refs/remotes/origin"))).toBe(
					"../heads",
				);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		rootTest(
			"a planted tracking alias cannot redirect the remote delete (OTTR-1573 send-back)",
			async () => {
				const f = fixture();
				try {
					run(f.main, "branch", "card");
					run(f.main, "push", "-q", "origin", "card");
					const local = sha(f.main, "refs/heads/card");
					const localMain = sha(f.main, "refs/heads/main");
					plantOriginAlias(f.main);
					// git 2.51+ deletes the remote-tracking ref on a by-URL delete whose URL
					// matches the configured origin; through the alias it removed
					// refs/heads/card (the red runs). The delete push runs in a throwaway
					// gitdir, so the alias cannot redirect it: the remote branch goes, main
					// and the local branch never move. OTTR-1568: the hardened cleanup runs
					// only on the root host (uid 0 — only there a turn cannot share the
					// server's uid), and its refusal is the returned text; where the server
					// is not root the delete keeps git's own path, and this plant is
					// synthetic (no turn uid exists to plant one).
					const err = await deleteRemoteBranch(f.main, "card", f.bare);
					expect(err).toBe(
						`deleting refs/remotes/origin/card: refusing a planted entry (ENOTDIR) at "origin"`,
					);
					// The card-end fact landed: origin's branch is gone, the local branch
					// and main are intact (a redirected cleanup would have deleted
					// refs/heads/card through the alias — the red run's shape).
					expect(run(f.main, "ls-remote", f.bare, "refs/heads/card")).toBe("");
					expect(sha(f.main, "refs/heads/card")).toBe(local);
					expect(sha(f.main, "refs/heads/main")).toBe(localMain);
				} finally {
					rmSync(f.dir, { recursive: true, force: true });
				}
			},
			60_000,
		);

		// OTTR-1573 send-back #9: git's loose-symref grammar is "ref:" plus any run of
		// whitespace and the referent — no newline, no space required. The pre-send-back
		// pattern (^ref: .*\n?$) left the tab, no-space and no-newline forms in place,
		// and git 2.51+'s tracking write follows each of them.
		test("clearSymrefLeaf clears git's whole loose-symref grammar", () => {
			const f = fixture();
			try {
				const leafPath = join(
					gitdir(f.main),
					"refs",
					"remotes",
					"origin",
					"ott",
					"card",
				);
				mkdirSync(dirname(leafPath), { recursive: true });
				for (const content of [
					"ref:\trefs/heads/main",
					"ref:refs/heads/main",
					"ref: refs/heads/main",
					"ref: refs/heads/main \n",
				]) {
					writeFileSync(leafPath, content);
					expect(
						clearSymrefLeaf(f.main, "refs/remotes/origin/ott/card"),
					).toBeNull();
					expect(existsSync(leafPath)).toBe(false);
				}
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		});

		// OTTR-1573 send-back #8/#10: the type check must come before any readable
		// open (a planted FIFO blocked the pre-send-back O_RDONLY open, hanging the
		// board process), and a symlink leaf must lose the link, never the target —
		// git reads a loose ref through a symlink, so the write would follow it.
		// OTTR-1573 send-back #43: the FIFO probe runs in a child with a deadline —
		// an in-process assertion cannot fire when the synchronous read blocks the
		// event loop, because the test timer lives on that same loop. The blocked
		// child cannot reach its own exit: the deadline kills it and the null status
		// fails the test — the pre-send-back code hung exactly here.
		test("clearSymrefLeaf never blocks on a FIFO (child probe with a deadline)", () => {
			const f = fixture();
			const probeDir = mkdtempSync(join(tmpdir(), "ottr-fifo-probe-"));
			try {
				const leafDir = join(
					gitdir(f.main),
					"refs",
					"remotes",
					"origin",
					"ott",
				);
				mkdirSync(leafDir, { recursive: true });
				const leafPath = join(leafDir, "card");
				spawnSync("mkfifo", [leafPath], { stdio: "ignore" });
				expect(existsSync(leafPath)).toBe(true);
				const probe = join(probeDir, "probe.ts");
				writeFileSync(
					probe,
					`import { clearSymrefLeaf } from ${JSON.stringify(
						join(import.meta.dir, "worktree.ts"),
					)};\nprocess.stdout.write(String(clearSymrefLeaf(${JSON.stringify(
						f.main,
					)}, "refs/remotes/origin/ott/card")));\n`,
				);
				const r = spawnSync(process.execPath, [probe], {
					timeout: 10_000,
					killSignal: "SIGKILL",
				});
				expect(r.status).toBe(0);
				expect(r.stdout.toString()).toBe("null");
				// A FIFO is not a symref shape: the clear leaves it for git's own handling.
				expect(existsSync(leafPath)).toBe(true);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
				rmSync(probeDir, { recursive: true, force: true });
			}
		});

		test("clearSymrefLeaf unlinks a symlink leaf without its target", () => {
			const f = fixture();
			try {
				const leafDir = join(
					gitdir(f.main),
					"refs",
					"remotes",
					"origin",
					"ott",
				);
				mkdirSync(leafDir, { recursive: true });
				const leafPath = join(leafDir, "card");
				const target = join(gitdir(f.main), "refs", "ottr", "symref-target");
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, "ref: refs/heads/main\n");
				symlinkSync(target, leafPath);
				expect(
					clearSymrefLeaf(f.main, "refs/remotes/origin/ott/card"),
				).toBeNull();
				expect(existsSync(leafPath)).toBe(false);
				expect(readFileSync(target, "utf8")).toBe("ref: refs/heads/main\n");
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		});

		// OTTR-1573 send-back #11-#13: the race. The wrapper replants the leaf on
		// every git invocation, so the plant is present at the push itself — the shape
		// a pre-push clear leaves open once the LFS upload and the later reads have
		// run. The push runs in a throwaway gitdir, so the replant cannot redirect it:
		// main never moves and the push lands. On the pre-send-back design (one clear
		// before the push) this test fails on git 2.51+: the replant at push time
		// redirects the tracking write into refs/heads/main.
		test("a leaf replanted during the push cannot redirect it", async () => {
			const f = fixture();
			const shim = mkdtempSync(join(tmpdir(), "ottr-race-shim-"));
			try {
				run(f.main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(f.main, "card.txt"), "c");
				run(f.main, ...id, "add", ".");
				run(f.main, ...id, "commit", "-qm", "card work");
				// OTTR-1573 send-back #44: the remote sits at main's tip, behind the
				// local card branch — the guarded call must transport, so the final
				// remote tip proves the push ran (a setup push of the final tip made
				// the push an up-to-date no-op, and any git read could set the marker).
				run(
					f.main,
					"push",
					"-q",
					"origin",
					"refs/heads/main:refs/heads/ott/card",
				);
				const local = sha(f.main, "refs/heads/main");
				const cardTip = sha(f.main, "refs/heads/ott/card");
				expect(cardTip).not.toBe(local);
				const leaf = join(
					gitdir(f.main),
					"refs",
					"remotes",
					"origin",
					"ott",
					"card",
				);
				plantSymrefLeaf(f.main, "refs/remotes/origin/ott/card");
				const marker = join(shim, "replanted");
				const realGit = Bun.which("git") ?? "/usr/bin/git";
				// The marker fires on the push invocation only: plain reads and
				// plumbing cannot set it (send-back #44). The wrapper prefixes its
				// pinned config flags, so the scan walks the whole argv for the
				// subcommand.
				writeFileSync(
					join(shim, "git"),
					`#!/bin/sh\nis_push=0\nfor a in "$@"; do [ "$a" = "push" ] && is_push=1; done\n[ "$is_push" = 1 ] && [ -n "$OTTR_RACE_PLANT" ] && { printf 'ref: refs/heads/main\\n' > "$OTTR_RACE_PLANT"; : > "$OTTR_RACE_MARKER"; }\nexec ${JSON.stringify(realGit)} "$@"\n`,
					{ mode: 0o755 },
				);
				process.env.OTTR_RACE_PLANT = leaf;
				process.env.OTTR_RACE_MARKER = marker;
				setGitExeForTests(join(shim, "git"));
				try {
					const res = await pushBranch(f.main, "ott/card", f.bare);
					expect(res.status).toBe("pushed");
					// The push ran through the wrapper (the marker fires on push argv only).
					expect(existsSync(marker)).toBe(true);
					// The transport happened: origin's card branch moved to the local tip.
					expect(
						run(f.main, "ls-remote", f.bare, "refs/heads/ott/card"),
					).toContain(cardTip);
					// The security property: main never moved.
					expect(sha(f.main, "refs/heads/main")).toBe(local);
				} finally {
					setGitExeForTests(null);
					delete process.env.OTTR_RACE_PLANT;
					delete process.env.OTTR_RACE_MARKER;
				}
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
				rmSync(shim, { recursive: true, force: true });
			}
		}, 60_000);

		// OTTR-1573 send-back #37: an SCP-style SSH pin (host:path) is a remote, never
		// a path — the pre-send-back resolver path.resolve()d it into a local file
		// under the checkout, and git then failed with that path as the repository.
		// The probe pushes to an unresolvable SSH host and asserts git addressed the
		// HOST (the DNS error names it) and never a resolved /tmp path.
		test("an SCP-style pin reaches the push verbatim", async () => {
			const f = fixture();
			try {
				run(f.main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(f.main, "card.txt"), "c");
				run(f.main, ...id, "add", ".");
				run(f.main, ...id, "commit", "-qm", "card work");
				const res = await pushBranch(
					f.main,
					"ott/card",
					"git@scp.invalid:acme/widget.git",
				);
				expect(res.status).toBe("failed");
				if (res.status !== "failed") return;
				// git addressed the HOST: ssh names it in the failure output. The
				// pre-send-back resolver instead turned the pin into a path under the
				// checkout, and git failed with that path as the repository.
				expect(`${res.output}${res.error}`).toContain("scp.invalid");
				expect(`${res.output}${res.error}`).not.toContain("/tmp/");
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		// OTTR-1573 send-back #50: the option-like refusal must see the pin the
		// operator pinned, before resolution — path.resolve(mainPath, "--flag") is
		// an absolute path that no longer starts with a dash, so a check after
		// resolution would treat an option as a local repository.
		test("an option-like pin is refused before resolution", async () => {
			const f = fixture();
			try {
				run(f.main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(f.main, "card.txt"), "c");
				run(f.main, ...id, "add", ".");
				run(f.main, ...id, "commit", "-qm", "card work");
				const res = await pushBranch(f.main, "ott/card", "--upload-pack=evil");
				expect(res.status).toBe("failed");
				if (res.status !== "failed") return;
				// The refusal names the pin as an option-like value; the pre-fix code
				// resolved it to a path under the checkout and failed with git's
				// repository-not-found error instead.
				expect(res.error).toContain("not a URL or path");
				expect(res.error).toContain("--upload-pack=evil");
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		// OTTR-1573 send-back #38: the pin check validates the exact destination the
		// push receives — the resolved path, not the pre-resolution pin. An insteadOf
		// rewrite whose prefix matches only the resolved path must refuse the push;
		// the pre-send-back check saw the relative pin, found no match, and let the
		// push run rewritten.
		test("the pin check sees the resolved push destination", async () => {
			const f = fixture();
			try {
				run(f.main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(f.main, "card.txt"), "c");
				run(f.main, ...id, "add", ".");
				run(f.main, ...id, "commit", "-qm", "card work");
				const resolved = join(f.dir, "origin.git");
				writeFileSync(
					join(gitdir(f.main), "config"),
					`[url "file:///nonexistent/repo"]\n\tinsteadOf = ${resolved}\n`,
					{ flag: "a" },
				);
				const res = await pushBranch(f.main, "ott/card", "../origin.git");
				expect(res.status).toBe("failed");
				if (res.status !== "failed") return;
				expect(res.error).toContain("insteadOf");
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		// OTTR-1573 send-back #39: the throwaway push gitdir keeps the source
		// repository's object format — git opens a bare gitdir as SHA-1 by default,
		// so a SHA-256 checkout's tip was unusable there and the push failed.
		test("the isolated push lands from a SHA-256 repository", async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-sha256-push-"));
			try {
				// A self-contained SHA-256 fixture: git cannot clone across object
				// formats locally, so both the remote and the checkout init as sha256.
				const bare = join(dir, "origin.git");
				const main = join(dir, "main");
				run(
					dir,
					...id,
					"init",
					"-q",
					"--bare",
					"--object-format=sha256",
					"-b",
					"main",
					bare,
				);
				run(
					dir,
					...id,
					"init",
					"-q",
					"--object-format=sha256",
					"-b",
					"main",
					main,
				);
				run(main, "remote", "add", "origin", bare);
				// `init -c` does not persist the identity into the new repo's config, and
				// the suite scrubs the host's ident env (suiteEnv.ts), so every commit
				// here carries its own `-c` identity, like the fixtures above.
				writeFileSync(join(main, "a"), "a");
				run(main, ...id, "add", ".");
				run(main, ...id, "commit", "-qm", "base");
				run(main, "push", "-q", "origin", "main");
				run(main, "switch", "-q", "-c", "ott/card");
				writeFileSync(join(main, "card.txt"), "c");
				run(main, ...id, "add", ".");
				run(main, ...id, "commit", "-qm", "card work");
				expect(run(main, "rev-parse", "--show-object-format").trim()).toBe(
					"sha256",
				);
				const cardTip = sha(main, "refs/heads/ott/card");
				const res = await pushBranch(main, "ott/card", bare);
				expect(res.status).toBe("pushed");
				expect(run(main, "ls-remote", bare, "refs/heads/ott/card")).toContain(
					cardTip,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("ensureFetchStageDir builds the chain and quarantines hostile shapes", async () => {
			const uid = process.getuid?.() ?? 0;
			// An absent chain comes up as real directories, every namespace it serves.
			const f = fixture();
			try {
				expect(
					ensureFetchStageDir(f.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				expect(
					statSync(join(gitdir(f.main), "refs/ottr/fetch")).isDirectory(),
				).toBe(true);
				expect(ensureFetchStageDir(f.main, "refs/ottr/pr/5", uid)).toBeNull();
				expect(
					statSync(join(gitdir(f.main), "refs/ottr/pr")).isDirectory(),
				).toBe(true);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
			// A planted symlink at refs/ottr moves into the quarantine and the name is
			// rebuilt as a real directory; the hostile shape itself survives there.
			// OTTR-1631: the move is logged with the path, the found uid and the
			// quarantine dir — the incident's move was silent.
			const g = fixture();
			try {
				const outside = mkdtempSync(join(tmpdir(), "ottr-refw-hostile-"));
				symlinkSync(outside, join(gitdir(g.main), "refs", "ottr"));
				const logged: string[] = [];
				const origWarn = console.warn;
				console.warn = (line: unknown) => {
					logged.push(String(line));
				};
				let staged: string | null = null;
				try {
					staged = ensureFetchStageDir(g.main, "refs/ottr/fetch/main", uid);
				} finally {
					console.warn = origWarn;
				}
				expect(staged).toBeNull();
				expect(logged).toHaveLength(1);
				expect(logged[0]).toMatch(
					new RegExp(
						`^\\[refs\\] staging refs/ottr/fetch/main: quarantined "\\.git/refs/ottr" \\(uid ${uid}\\) into ottr-quar-[A-Za-z0-9]+$`,
					),
				);
				const rebuilt = lstatSync(join(gitdir(g.main), "refs", "ottr"));
				expect(rebuilt.isDirectory() && !rebuilt.isSymbolicLink()).toBe(true);
				const quars = readdirSync(gitdir(g.main)).filter((n) =>
					n.startsWith("ottr-quar-"),
				);
				expect(quars).toHaveLength(1);
				expect(readlinkSync(join(gitdir(g.main), quars[0]!, "ottr"))).toBe(
					outside,
				);
				rmSync(outside, { recursive: true, force: true });
			} finally {
				rmSync(g.dir, { recursive: true, force: true });
			}
			// A symref-content leaf is not a sha: it moves to the quarantine and the fetch
			// writes a fresh leaf.
			const h = fixture();
			try {
				mkdirSync(join(gitdir(h.main), "refs/ottr/fetch"), { recursive: true });
				writeFileSync(
					join(gitdir(h.main), "refs/ottr/fetch/main"),
					"ref: refs/heads/main\n",
				);
				expect(
					ensureFetchStageDir(h.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				expect(existsSync(join(gitdir(h.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				const quars = readdirSync(gitdir(h.main)).filter((n) =>
					n.startsWith("ottr-quar-"),
				);
				expect(quars).toHaveLength(1);
				expect(
					readFileSync(join(gitdir(h.main), quars[0]!, "main"), "utf8"),
				).toBe("ref: refs/heads/main\n");
			} finally {
				rmSync(h.dir, { recursive: true, force: true });
			}
			// OTTR-1631: a foreign-owned ".git/refs" (serverUid = uid + 1) is the
			// incident shape: the old walk renamed the whole shared refs tree into
			// the quarantine and every branch vanished. Now the staging fails closed
			// with the path and the found uid, every ref stays, and no quarantine is
			// paid for. The serverUid parameter keeps the fixture root-free: the test
			// process owns the chain, so uid + 1 is foreign without CAP_CHOWN.
			const k = fixture();
			try {
				mkdirSync(join(gitdir(k.main), "refs/ottr/fetch"), { recursive: true });
				const planted = sha(k.bare, "main");
				writeFileSync(
					join(gitdir(k.main), "refs/ottr/fetch/main"),
					`${planted}\n`,
				);
				const refsBefore = run(k.main, "for-each-ref", "--format=%(refname)");
				expect(refsBefore).toContain("refs/heads/main");
				expect(ensureFetchStageDir(k.main, "refs/ottr/pr/1", uid + 1)).toMatch(
					/^staging refs\/ottr\/pr\/1: refusing "\.git\/refs": owner uid \d+ is not the server uid \d+$/,
				);
				// kills: the refs guard's return paths — the walk must stop at "refs"
				// before any rename, any rebuild and any leaf check.
				expect(run(k.main, "for-each-ref", "--format=%(refname)")).toBe(
					refsBefore,
				);
				expect(existsSync(join(gitdir(k.main), "refs/ottr/pr"))).toBe(false);
				expect(
					readdirSync(gitdir(k.main)).filter((n) => n.startsWith("ottr-quar-")),
				).toEqual([]);
				expect(
					readFileSync(join(gitdir(k.main), "refs/ottr/fetch/main"), "utf8"),
				).toBe(`${planted}\n`);
			} finally {
				rmSync(k.dir, { recursive: true, force: true });
			}
			// The other hostile refs shapes fail closed the same way: a planted
			// symlink at "refs" is never moved, and a missing "refs" is never
			// recreated. Each refusal names ".git/refs" and moves nothing.
			const l = fixture();
			try {
				const outside = mkdtempSync(join(tmpdir(), "ottr-refs-hostile-"));
				renameSync(join(gitdir(l.main), "refs"), join(l.dir, "refs-held"));
				symlinkSync(outside, join(gitdir(l.main), "refs"));
				// The errno is host-dependent: O_NOFOLLOW|O_DIRECTORY on a symlink
				// final component reports ELOOP here and ENOTDIR on some kernels —
				// pinServerChild refuses both, and so does the guard's text.
				expect(ensureFetchStageDir(l.main, "refs/ottr/pr/1", uid)).toMatch(
					/^staging refs\/ottr\/pr\/1: refusing "\.git\/refs": a planted symlink or non-directory \((ELOOP|ENOTDIR)\)$/,
				);
				expect(readlinkSync(join(gitdir(l.main), "refs"))).toBe(outside);
				expect(readdirSync(outside)).toEqual([]);
				expect(
					readdirSync(gitdir(l.main)).filter((n) => n.startsWith("ottr-quar-")),
				).toEqual([]);
				// A missing "refs" is refused, never recreated.
				unlinkSync(join(gitdir(l.main), "refs"));
				expect(ensureFetchStageDir(l.main, "refs/ottr/pr/1", uid)).toBe(
					`staging refs/ottr/pr/1: refusing: ".git/refs" is missing`,
				);
				expect(existsSync(join(gitdir(l.main), "refs"))).toBe(false);
				expect(
					readdirSync(gitdir(l.main)).filter((n) => n.startsWith("ottr-quar-")),
				).toEqual([]);
				rmSync(outside, { recursive: true, force: true });
			} finally {
				rmSync(l.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("fetchPrHead quarantines a planted symref leaf and leaves main alone", async () => {
			const f = fixture();
			try {
				// The PR head grows on its own branch: it must differ from refs/heads/main,
				// or the redirected fetch would land main on a value it already holds.
				run(f.main, "switch", "-q", "-c", "prhead");
				run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "pr work");
				const head = sha(f.main, "HEAD");
				run(f.main, "push", "-q", "origin", "HEAD:refs/pull/5/head");
				run(f.main, "switch", "-q", "main");
				mkdirSync(join(gitdir(f.main), "refs/ottr/pr"), { recursive: true });
				writeFileSync(
					join(gitdir(f.main), "refs/ottr/pr/5"),
					"ref: refs/heads/main\n",
				);
				const local = sha(f.main, "refs/heads/main");
				expect(local).not.toBe(head);
				expect(await fetchPrHead(f.main, 5, f.bare)).toBeNull();
				// The old refspec followed the planted symref (red run): main would move to
				// the PR head. The staging check moved the leaf aside and the fetch wrote a
				// fresh ref.
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/ottr/pr/5")).toBe(head);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("mergeHoldMismatch and mergeHoldLanded refuse a planted gate symref leaf (OTTR-1559)", async () => {
			// The hold gate fetches into refs/ottr/gate/main (OTTR-274). A turn can
			// create refs/ottr inside the sticky refs/ and plant a symref leaf there:
			// the old refspec followed it and force-moved refs/heads/main to origin's
			// tip outside the merge flow (the red run proves the plant is live). The
			// staging check moves the leaf aside and both fetches write a fresh gate
			// ref; the branch never moves and the hold refuses.
			const f = fixture();
			try {
				const base = sha(f.bare, "main");
				const approvedHead = sha(f.main, "refs/heads/main");
				expect(approvedHead).not.toBe(base);
				// Origin grows a patch beyond the approval, pushed from a side worktree
				// so the local branch stays at the approved tip: the redirected fetch
				// would move refs/heads/main to a value it does not hold.
				run(f.main, "worktree", "add", "-q", join(f.dir, "wt"), "-b", "wtb");
				writeFileSync(join(f.dir, "wt", "evil.txt"), "x");
				run(join(f.dir, "wt"), ...id, "add", ".");
				run(join(f.dir, "wt"), ...id, "commit", "-qm", "EVIL");
				run(join(f.dir, "wt"), "push", "-q", "origin", "HEAD:refs/heads/main");
				mkdirSync(join(gitdir(f.main), "refs/ottr/gate"), {
					recursive: true,
				});
				writeFileSync(
					join(gitdir(f.main), "refs/ottr/gate/main"),
					"ref: refs/heads/main\n",
				);
				const local = sha(f.main, "refs/heads/main");
				expect(
					await mergeHoldMismatch(
						f.main,
						"origin/main",
						base,
						approvedHead,
						f.bare,
					),
				).toMatchObject({ mismatch: true });
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(
					await mergeHoldLanded(
						f.main,
						"origin/main",
						base,
						[approvedHead],
						f.bare,
					),
				).toBe(false);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef releases its lock when the leaf refuses the rename", async () => {
			const f = fixture();
			try {
				// A turn can plant a directory at a tracking leaf (it owns the parent):
				// it replaces its own ref file with the directory. The rename fails and,
				// red-run verified, the lock stayed behind and refused every later
				// write; the supervisor's LOCK_FILES repair covers only index and
				// packed-refs locks.
				rmSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"), {
					force: true,
				});
				mkdirSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"));
				const tip = sha(f.main, "refs/heads/main");
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", tip),
				).toContain("writing refs/remotes/origin/main failed");
				expect(
					existsSync(join(gitdir(f.main), "refs/remotes/origin/main.lock")),
				).toBe(false);
				// With the plant gone the next write succeeds: no lock poison.
				rmdirSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"));
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", tip),
				).toBeNull();
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(tip);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("fetchOriginBranch leaves no lock behind on a planted leaf directory and recovers", async () => {
			const f = fixture();
			try {
				rmSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"), {
					force: true,
				});
				mkdirSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"));
				const local = sha(f.main, "refs/heads/main");
				const err = await fetchOriginBranch(f.main, "main", f.bare);
				expect(err).toContain("writing refs/remotes/origin/main failed");
				expect(
					existsSync(join(gitdir(f.main), "refs/remotes/origin/main.lock")),
				).toBe(false);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				// The plant is turn state the board never repairs; once it is gone (an
				// operator, a later layout repair) the refresh works again.
				rmdirSync(join(gitdir(f.main), "refs", "remotes", "origin", "main"));
				expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(
					sha(f.bare, "main"),
				);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);
	});

	test("the unguarded fallback keeps the pre-1553 git behavior", async () => {
		const f = fixture();
		try {
			const o = sha(f.bare, "main");
			const local = sha(f.main, "refs/heads/main");
			setRefGuarded(false);
			try {
				// The fetch lands in the tracking ref through the old refspec; no
				// staging namespace appears.
				expect(await fetchOriginBranch(f.main, "main", f.bare)).toBeNull();
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(o);
				expect(existsSync(join(gitdir(f.main), "refs/ottr"))).toBe(false);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				// The bookkeeping write runs the old update-ref and reports success.
				expect(await recordLandedPush(f.main, "main", o)).toBeNull();
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(o);
			} finally {
				setRefGuarded(refGuardOn);
			}
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);
});

// OTTR-1558 late-range delta gate: survivors and NoCoverage lines of the hardened ref
// writers (commits 68f00a10..d7c30d00). Every test kills the named mutants through the
// real exported API; a mutant no fixture can reach deterministically carries a
// `// mutation reason:` line.
describe("hardened ref writer refusals (OTTR-1558)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	/** A bare origin (main at its base commit) and a clone of it one local-only commit
	 * ahead on main. */
	const fixture = (mergeIt = false) => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-refmut-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		writeFileSync(join(main, "local.txt"), "l");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "local work");
		const wt = join(dir, "wt");
		run(main, "worktree", "add", "-q", "-b", "ott/x", wt);
		run(wt, ...id, "commit", "-q", "--allow-empty", "-m", "work");
		if (mergeIt) run(main, "merge", "-q", "--ff-only", "ott/x");
		return { dir, bare, main, wt };
	};
	const sha = (repo: string, ref: string): string =>
		run(repo, "rev-parse", ref);
	const gitdir = (main: string): string => join(main, ".git");
	/** The turn's directory-alias plant: refs/remotes/origin -> ../heads. */
	const plantOriginAlias = (main: string): void => {
		rmSync(join(gitdir(main), "refs", "remotes", "origin"), {
			recursive: true,
			force: true,
		});
		symlinkSync("../heads", join(gitdir(main), "refs", "remotes", "origin"));
	};
	const quarDirs = (main: string): string[] =>
		readdirSync(gitdir(main)).filter((n) => n.startsWith("ottr-quar-"));
	// The hardened helpers walk /proc/self/fd (confine.ts's gate: Linux with procfs).
	// The fallback tests pin the unguarded seam themselves and run everywhere.
	const refGuardOn =
		process.platform === "linux" && existsSync("/proc/self/fd");
	/** Runs fn with the module's ref guard pinned, restoring the host value after. */
	const withRefGuard = async (
		guarded: boolean,
		fn: () => Promise<void>,
	): Promise<void> => {
		setRefGuarded(guarded);
		try {
			await fn();
		} finally {
			setRefGuarded(refGuardOn);
		}
	};

	// The unguarded seam (no /proc/self/fd: Windows, macOS) keeps the pre-OTTR-1553
	// git behavior — the write, not a plant, defines these fixtures. A planted alias
	// redirects those writes on purpose: the turn-uid plant class cannot exist on a
	// host without the turn layout, and the tests document exactly what runs there.
	test("the unguarded pinned fetch keeps the pre-1553 refspec and a staging-free layout", async () => {
		const f = fixture();
		try {
			const o = sha(f.bare, "main");
			await withRefGuard(false, async () => {
				// kills: src/worktree.ts:1356 [ConditionalExpression] the fallback must run when the guard is off
				// kills: src/worktree.ts:1359-1369 [StringLiteral] the old refspec destination
				expect(await resolveTarget(f.main, true, f.bare)).toEqual({
					target: "origin/main",
					sha: o,
					warning: null,
				});
			});
			// The fallback wrote the tracking ref directly; no staging namespace exists.
			expect(existsSync(join(gitdir(f.main), "refs", "ottr"))).toBe(false);
			expect(
				readFileSync(join(gitdir(f.main), "refs/remotes/origin/main"), "utf8"),
			).toBe(`${o}\n`);
			// kills: src/worktree.ts:1364 [StringLiteral] the fallback refspec must move the
			// tracking ref: an emptied refspec fetch succeeds and writes no ref, so the stale
			// value would survive the refresh
			run(f.main, "push", "-q", "origin", "main");
			const advanced = sha(f.main, "refs/heads/main");
			await withRefGuard(false, async () => {
				expect(await resolveTarget(f.main, true, f.bare)).toEqual({
					target: "origin/main",
					sha: advanced,
					warning: null,
				});
			});
			expect(
				readFileSync(join(gitdir(f.main), "refs/remotes/origin/main"), "utf8"),
			).toBe(`${advanced}\n`);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	// mutation reason: src/worktree.ts:2066 — REF_GUARD_DEFAULT evaluates at import on the
	// host the suite runs on (Linux with procfs, where the expression is already true), so
	// the platform-literal, the && and the whole-expression mutants are identical there;
	// on other hosts the guarded branches never run, so no test observes the constant.
	test("the unguarded pinned fetch reports the fetch failure and keeps the stale target", async () => {
		const f = fixture();
		try {
			const stale = sha(f.main, "refs/remotes/origin/main");
			run(f.bare, "update-ref", "-d", "refs/heads/main");
			await withRefGuard(false, async () => {
				const t = await resolveTarget(f.main, true, f.bare);
				// kills: src/worktree.ts:1368 [ConditionalExpression] a failed fetch reports, never falls through
				// kills: src/worktree.ts:1369 [StringLiteral] the failure names the pinned URL and the fetched ref
				expect(
					t.warning?.startsWith(`git fetch ${f.bare} refs/heads/main failed: `),
				).toBe(true);
				// kills: src/worktree.ts:1369 [MethodExpression] the embedded stderr is trimmed:
				// git's fatal line ends with a newline and the mutant keeps it
				expect(t.warning?.endsWith("\n")).toBe(false);
				expect(t.sha).toBe(stale);
			});
			expect(existsSync(join(gitdir(f.main), "refs", "ottr"))).toBe(false);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded recordLandedPush keeps the pre-1553 write and never derefs a planted symref", async () => {
		const f = fixture();
		try {
			const local = sha(f.main, "refs/heads/main");
			const o = sha(f.bare, "main");
			// No upstream yet: the bookkeeping's branch -u must be the one to set it.
			run(f.main, "config", "--unset", "branch.main.remote");
			run(f.main, "config", "--unset", "branch.main.merge");
			writeFileSync(
				join(gitdir(f.main), "refs/remotes/origin/main"),
				"ref: refs/heads/main\n",
			);
			await withRefGuard(false, async () => {
				expect(await recordLandedPush(f.main, "main", o)).toBeNull();
			});
			// kills: src/worktree.ts:2668 [StringLiteral] --no-deref: a deref would have moved main through the symref
			expect(sha(f.main, "refs/heads/main")).toBe(local);
			// kills: src/worktree.ts:2668-2670 [TemplateLiteral] the tracking ref the write names
			expect(
				readFileSync(join(gitdir(f.main), "refs/remotes/origin/main"), "utf8"),
			).toBe(`${o}\n`);
			// kills: src/worktree.ts:2672 [StringLiteral] the upstream the bookkeeping sets
			expect(run(f.main, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe(
				"origin/main",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded recordLandedPush writes through a planted alias (no turn-uid layout there)", async () => {
		const f = fixture();
		try {
			const o = sha(f.bare, "main");
			plantOriginAlias(f.main);
			await withRefGuard(false, async () => {
				expect(await recordLandedPush(f.main, "main", o)).toBeNull();
			});
			// kills: src/worktree.ts:2665 [ConditionalExpression] the guarded path would refuse
			// the alias instead of following it; the pre-1553 fallback redirects the write
			// into refs/heads/main, and the test documents exactly that.
			expect(sha(f.main, "refs/heads/main")).toBe(o);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded pushBranch keeps the pre-1553 tracking write and never derefs a planted symref", async () => {
		const f = fixture();
		try {
			run(f.main, "switch", "-q", "-c", "ott/card");
			run(f.main, "push", "-q", "origin", "ott/card");
			const mainSha = sha(f.main, "refs/heads/main");
			writeFileSync(
				join(gitdir(f.main), "refs/remotes/origin/ott", "card"),
				"ref: refs/heads/main\n",
			);
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			const tip = sha(f.main, "refs/heads/ott/card");
			await withRefGuard(false, async () => {
				expect((await pushBranch(f.main, "ott/card", f.bare)).status).toBe(
					"pushed",
				);
			});
			// kills: src/worktree.ts:3339-3345 [StringLiteral] --no-deref and the tracking ref the fallback writes
			expect(sha(f.main, "refs/heads/main")).toBe(mainSha);
			expect(sha(f.main, "refs/remotes/origin/ott/card")).toBe(tip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded pushBranch writes through a planted alias (no turn-uid layout there)", async () => {
		const f = fixture();
		try {
			run(f.main, "switch", "-q", "-c", "ott/card");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			const tip = sha(f.main, "refs/heads/ott/card");
			plantOriginAlias(f.main);
			await withRefGuard(false, async () => {
				expect(
					(await pushBranch(f.main, "ott/card", f.bare, "contrib/head")).status,
				).toBe("pushed");
			});
			// kills: src/worktree.ts:3330 [ConditionalExpression] the guarded path would refuse
			// the alias instead of following it; the pre-1553 write lands in the mapped
			// refs/heads/contrib/head — documented, the plant class cannot exist there.
			expect(sha(f.main, "refs/heads/contrib/head")).toBe(tip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded deleteRemoteBranch keeps the pre-1553 tracking delete and never derefs a planted symref", async () => {
		const f = fixture();
		try {
			run(f.main, "switch", "-q", "-c", "ott/card");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			run(f.main, "push", "-q", "origin", "ott/card");
			const mainSha = sha(f.main, "refs/heads/main");
			writeFileSync(
				join(gitdir(f.main), "refs/remotes/origin/ott", "card"),
				"ref: refs/heads/main\n",
			);
			await withRefGuard(false, async () => {
				expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
			});
			// kills: src/worktree.ts:3405-3407 [StringLiteral] --no-deref and -d: a deref would
			// take main down, a dropped -d would leave the ref in place
			expect(sha(f.main, "refs/heads/main")).toBe(mainSha);
			expect(() =>
				run(f.main, "rev-parse", "refs/remotes/origin/ott/card"),
			).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded deleteRemoteBranch deletes through a planted alias (no turn-uid layout there)", async () => {
		const f = fixture();
		try {
			run(f.main, "switch", "-q", "-c", "ott/card");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			run(f.main, "push", "-q", "origin", "ott/card");
			plantOriginAlias(f.main);
			await withRefGuard(false, async () => {
				expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
			});
			// kills: src/worktree.ts:3404 [ConditionalExpression] the guarded delete must run
			// when the guard is on; the pre-1553 delete follows the alias into refs/heads —
			// documented, the plant class cannot exist there.
			expect(() => run(f.main, "rev-parse", "refs/heads/ott/card")).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded fetchOriginBranch reports a failed fetch as the redacted last line", async () => {
		const f = fixture();
		try {
			run(f.bare, "update-ref", "-d", "refs/heads/main");
			await withRefGuard(false, async () => {
				const err = await fetchOriginBranch(f.main, "main", f.bare);
				// kills: src/worktree.ts:3459-3464 [ConditionalExpression/StringLiteral] the
				// failed fetch must report, never fall through to the staging read
				expect(err).toContain("refs/heads/main");
				expect(err).not.toContain("recorded no staging ref");
			});
			// mutation reason: src/worktree.ts:3461 — the trim() and filter(Boolean) of the
			// last-line pick are redundant on every stderr: trim removes the trailing newline
			// so split never yields a trailing empty element for pop, and filter drops only
			// the empties trim already removed; dropping either leaves the same text.
			// mutation reason: src/worktree.ts:3462 — the `git fetch exited ${r.code}` fallback
			// fires only for a non-zero fetch exit with an empty stderr; git fetch writes every
			// failure diagnostic to stderr, so the fallback text is never the return value.
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("the unguarded fetchPrHead fetches the PR head without the staging quarantine", async () => {
		const f = fixture();
		try {
			// The PR head grows on its own branch, so a redirected fetch would be visible.
			run(f.main, "switch", "-q", "-c", "prhead");
			run(f.main, ...id, "commit", "-q", "--allow-empty", "-m", "pr work");
			const head = sha(f.main, "HEAD");
			run(f.main, "push", "-q", "origin", "HEAD:refs/pull/5/head");
			mkdirSync(join(gitdir(f.main), "refs/ottr/pr"), { recursive: true });
			writeFileSync(
				join(gitdir(f.main), "refs/ottr/pr/5"),
				"ref: refs/heads/main\n",
			);
			await withRefGuard(false, async () => {
				expect(await fetchPrHead(f.main, 5, f.bare)).toBeNull();
			});
			// kills: src/worktree.ts:3519 [ConditionalExpression] the staging verify runs on
			// guarded hosts only: the mutant quarantines the planted leaf and leaves an
			// ottr-quar directory behind an unguarded fetch
			expect(quarDirs(f.main)).toEqual([]);
			// The fetch replaced the plant with the PR head.
			expect(sha(f.main, "refs/ottr/pr/5")).toBe(head);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	}, 60_000);

	describeWhen(refGuardOn)("guarded hosts", () => {
		test("writeServerRef refuses a sha that is not 40 or 64 lowercase hex", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				const badLen = `writing refs/remotes/origin/main: "${"a".repeat(
					12,
				)}…" is not a hex sha`;
				// kills: src/worktree.ts:2095-2096 [StringLiteral/NumberLiteral] the sha check
				// and its refusal text (the slice and the ellipsis included)
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", "not a sha"),
				).toBe(
					`writing refs/remotes/origin/main: "not a sha…" is not a hex sha`,
				);
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", "a".repeat(39)),
				).toBe(badLen);
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", "a".repeat(41)),
				).toBe(badLen);
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", "A".repeat(40)),
				).toBe(
					`writing refs/remotes/origin/main: "AAAAAAAAAAAA…" is not a hex sha`,
				);
				const stray = `x${tip}`;
				expect(writeServerRef(f.main, "refs/remotes/origin/main", stray)).toBe(
					`writing refs/remotes/origin/main: "${stray.slice(0, 12)}…" is not a hex sha`,
				);
				// Both regex arms accept: a 40-hex and a 64-hex value write.
				// kills: src/worktree.ts:2095 [StringLiteral] the {40} and {64} arms
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", tip),
				).toBeNull();
				expect(
					writeServerRef(f.main, "refs/remotes/origin/sha256", "b".repeat(64)),
				).toBeNull();
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef refuses a ref name that is not a full ref", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				// kills: src/worktree.ts:2097-2098 [StringLiteral/ConditionalExpression] the
				// full-name check and its refusal; the "." and ".." arms of refComponents
				expect(writeServerRef(f.main, "HEAD", tip)).toBe(
					`writing HEAD: not a full ref name`,
				);
				expect(writeServerRef(f.main, "refs//x", tip)).toBe(
					`writing refs//x: not a full ref name`,
				);
				expect(writeServerRef(f.main, "refs/./x", tip)).toBe(
					`writing refs/./x: not a full ref name`,
				);
				expect(writeServerRef(f.main, "refs/../x", tip)).toBe(
					`writing refs/../x: not a full ref name`,
				);
				// A two-component ref is a full name: it writes and deletes cleanly.
				// kills: src/worktree.ts:2062 [ConditionalExpression] parts.length < 2 accepts exactly two
				expect(writeServerRef(f.main, "refs/x", tip)).toBeNull();
				expect(deleteServerRef(f.main, "refs/x")).toBeNull();
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef refuses a non-directory planted in the chain", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				writeFileSync(join(gitdir(f.main), "refs/remotes/origin", "x"), "f");
				// kills: src/worktree.ts:2088-2089 [LogicalOperator] the ENOTDIR arm of the refused classification
				expect(writeServerRef(f.main, "refs/remotes/origin/x/y", tip)).toBe(
					`writing refs/remotes/origin/x/y: refusing a planted entry (ENOTDIR) at "x"`,
				);
				// mutation reason: src/worktree.ts:2045 — {absent: false} keeps the key, and
				// every caller tests `"absent" in pinned` (key presence), never the value, so
				// the flipped boolean is unobservable.
				// mutation reason: src/worktree.ts:2046 (ELOOP arm) — on Linux the
				// O_NOFOLLOW|O_DIRECTORY open of a planted symlink reports ENOTDIR, never
				// ELOOP, and the walk plants nothing else that fails the open, so every mutant
				// of the ELOOP operand (the false-side conditional, the !== flip and the
				// emptied string literal) is unobserved.
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef refuses a leaf lock with git's wording and keeps the lock", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				writeFileSync(
					join(gitdir(f.main), "refs/remotes/origin/main.lock"),
					"",
				);
				// kills: src/worktree.ts:3251-3259 [ConditionalExpression/StringLiteral] the
				// lock refusal names the ref and the leaf, never rethrows EEXIST, and comes
				// only after the bounded retry window
				const t0 = performance.now();
				expect(writeServerRef(f.main, "refs/remotes/origin/main", tip)).toBe(
					`cannot lock ref 'refs/remotes/origin/main': "main.lock" exists`,
				);
				// OTTR-1568: the refusal comes only after git's own lock retry window —
				// a live concurrent holder gets those 100 ms before the write fails.
				expect(performance.now() - t0).toBeGreaterThanOrEqual(80);
				// The refusal is the error: the pre-existing lock is not the write's to remove.
				expect(
					existsSync(join(gitdir(f.main), "refs/remotes/origin/main.lock")),
				).toBe(true);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		// mutation reason: src/worktree.ts:2111 and :2112 — the ternary's true arm fires only
		// when the re-open after a successful mkdirSync returns absent again, a TOCTOU no
		// single-threaded process can produce; on every reachable input the condition is
		// false (the refused arm) and both mutants change only the unreachable text.
		test("writeServerRef builds missing chain directories 0755 and closes every fd", () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				// kills: src/worktree.ts:2046:7 [ConditionalExpression] ENOENT must take the
				// absent-create path, not the refused path: the write through a missing chain
				// component succeeds
				// kills: src/worktree.ts:2106 [ObjectLiteral] the created directory carries
				// mode 0755: with the umask cleared, the default mode lands 0777, the
				// source's 0o755 lands 0755
				// kills: src/worktree.ts:2115 [CallExpression] the walk pushes every pin fd
				// kills: src/worktree.ts:2142/2143 [BlockStatement/CallExpression] the lock fd
				// closes after the write
				// kills: src/worktree.ts:2165/2166 [BlockStatement/CallExpression] the walk's
				// pin fds close on the success exit
				const old = process.umask(0o000);
				try {
					expect(
						writeServerRef(f.main, "refs/remotes/origin/deeper/leaf", tip),
					).toBeNull();
				} finally {
					process.umask(old);
				}
				expect(
					statSync(join(gitdir(f.main), "refs", "remotes", "origin", "deeper"))
						.mode & 0o777,
				).toBe(0o755);
				expect(fdsUnder(f.dir)).toEqual([]);
				expect(
					readFileSync(
						join(gitdir(f.main), "refs/remotes/origin/deeper/leaf"),
						"utf8",
					),
				).toBe(`${tip}\n`);
				// mutation reason: src/worktree.ts:2161 — restoreLayoutOwners is a no-op off
				// root and outside a registered layout project (isolationEnabled is false on
				// every test host), so dropping the call changes nothing observable.
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef reports a NAME_MAX overflow as the lock-open failure", () => {
			const f = fixture();
			try {
				// A 252-char leaf makes `<leaf>.lock` (257 chars) exceed NAME_MAX, so the
				// lock create fails with ENAMETOOLONG for any uid: the uid-independent shape
				// into the non-EEXIST rethrow that the outer catch names.
				// kills: src/worktree.ts:2132 [ConditionalExpression] the mutant swallows the
				// ENAMETOOLONG and returns git's cannot-lock text instead
				expect(
					writeServerRef(
						f.main,
						`refs/remotes/origin/${"x".repeat(252)}`,
						sha(f.main, "refs/heads/main"),
					),
				).toMatch(
					/^writing refs\/remotes\/origin\/x{252} failed: ENAMETOOLONG/,
				);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("writeServerRef fails closed when the gitdir cannot be pinned", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				// kills: src/worktree.ts:2163-2164 [TemplateLiteral] the outer catch names the ref
				expect(
					writeServerRef(
						join(f.dir, "no-checkout"),
						"refs/remotes/origin/main",
						tip,
					),
				).toMatch(/^writing refs\/remotes\/origin\/main failed: /);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("deleteServerRef refuses bad names, shapes at the leaf, and fails closed on a missing gitdir", async () => {
			const f = fixture();
			try {
				// kills: src/worktree.ts:2180 [TemplateLiteral] the full-name refusal
				expect(deleteServerRef(f.main, "refs")).toBe(
					`deleting refs: not a full ref name`,
				);
				// A missing chain is success: the ref cannot exist below it.
				// kills: src/worktree.ts:2186 [Block] the absent-in-chain return
				expect(
					deleteServerRef(f.main, "refs/remotes/origin/missing/deeper"),
				).toBeNull();
				// kills: src/worktree.ts:2199-2200 [LogicalOperator/StringLiteral] the directory-at-leaf refusal
				rmSync(join(gitdir(f.main), "refs/remotes/origin/main"));
				mkdirSync(join(gitdir(f.main), "refs/remotes/origin/main"));
				expect(deleteServerRef(f.main, "refs/remotes/origin/main")).toBe(
					`deleting refs/remotes/origin/main: refusing the directory or unlink-proof shape at the leaf (EISDIR)`,
				);
				// mutation reason: src/worktree.ts:2199:29 and :2199:38 — the EPERM operand of
				// the leaf refusal is evaluated only for a code that is neither EISDIR nor
				// ENOENT (ENOENT returned above, EISDIR short-circuits the first operand): the
				// leaf unlink reports exactly EISDIR for a directory and ENOENT for an absent
				// ref on Linux, and EPERM needs a sticky parent with a foreign-owned child
				// (or an immutable flag) that no single-uid fixture can plant, so no input
				// distinguishes the operand mutants.
				// kills: src/worktree.ts:2202-2203 [TemplateLiteral] the outer catch names the ref
				expect(
					deleteServerRef(
						join(f.dir, "no-checkout"),
						"refs/remotes/origin/main",
					),
				).toMatch(/^deleting refs\/remotes\/origin\/main failed: /);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("deleteServerRef names a planted chain entry and closes every fd", () => {
			const f = fixture();
			try {
				// A missing leaf with an intact chain is success: the ref is already gone.
				// kills: src/worktree.ts:2190 [CallExpression] the walk pushes every pin fd
				// kills: src/worktree.ts:2198:8/:2198:17 [ConditionalExpression/StringLiteral]
				// ENOENT returns null, never a throw into the outer catch
				// kills: src/worktree.ts:2199:8 [ConditionalExpression] the EISDIR refusal must
				// not swallow the ENOENT success
				// kills: src/worktree.ts:2205/2206 [BlockStatement/CallExpression] the walk's
				// pin fds close on every exit
				expect(
					deleteServerRef(f.main, "refs/remotes/origin/no-such-leaf"),
				).toBeNull();
				expect(fdsUnder(f.dir)).toEqual([]);
				// kills: src/worktree.ts:2189 [StringLiteral] the planted-entry refusal names
				// the ref and the component; the walk's pins also close on the refusal exit
				plantOriginAlias(f.main);
				expect(deleteServerRef(f.main, "refs/remotes/origin/main")).toBe(
					`deleting refs/remotes/origin/main: refusing a planted entry (ENOTDIR) at "origin"`,
				);
				expect(fdsUnder(f.dir)).toEqual([]);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);
		// OTTR-1568 (operator note): the lock retry must be able to succeed — a lock
		// that only ever refuses passes a mutant that drops the retry. A child
		// process releases the lock ~30 ms in: a timer in this process could not
		// fire while the synchronous retry loop blocks, a separate process can.
		test("writeServerRef succeeds when the leaf lock releases inside the window", async () => {
			const f = fixture();
			try {
				const tip = sha(f.main, "refs/heads/main");
				const lockPath = join(gitdir(f.main), "refs/remotes/origin/main.lock");
				writeFileSync(lockPath, "");
				const child = Bun.spawn([
					"sh",
					"-c",
					'sleep 0.03; rm "$1"',
					"sh",
					lockPath,
				]);
				// kills: src/worktree.ts:3186-3204 [CallExpression/WhileStatement] the
				// retry loop re-opens the lock create; a mutant that refuses on the
				// first EEXIST fails here
				expect(
					writeServerRef(f.main, "refs/remotes/origin/main", tip),
				).toBeNull();
				expect(
					readFileSync(
						join(gitdir(f.main), "refs/remotes/origin/main"),
						"utf8",
					),
				).toBe(`${tip}\n`);
				expect(await child.exited).toBe(0);
				expect(fdsUnder(f.dir)).toEqual([]);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("ensureFetchStageDir refuses a ref name that is not a full ref", async () => {
			const f = fixture();
			try {
				// kills: src/worktree.ts:2252 [TemplateLiteral] the full-name refusal
				expect(
					ensureFetchStageDir(f.main, "refs", process.getuid?.() ?? 0),
				).toBe(`staging refs: not a full ref name`);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("ensureFetchStageDir keeps server-owned sha leaves and quarantines every other shape", async () => {
			const uid = process.getuid?.() ?? 0;
			// A 40-hex leaf with the newline git writes survives untouched.
			const a = fixture();
			try {
				mkdirSync(join(gitdir(a.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(a.bare, "main");
				writeFileSync(join(gitdir(a.main), "refs/ottr/fetch/main"), `${tip}\n`);
				expect(
					ensureFetchStageDir(a.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2226 [StringLiteral] the {40} arm and the \n? tolerance
				expect(
					readFileSync(join(gitdir(a.main), "refs/ottr/fetch/main"), "utf8"),
				).toBe(`${tip}\n`);
				expect(quarDirs(a.main)).toEqual([]);
			} finally {
				rmSync(a.dir, { recursive: true, force: true });
			}
			// A 64-hex leaf survives too: the regex must keep both arms.
			const b = fixture();
			try {
				mkdirSync(join(gitdir(b.main), "refs/ottr/fetch"), { recursive: true });
				writeFileSync(
					join(gitdir(b.main), "refs/ottr/fetch/main"),
					`${"b".repeat(64)}\n`,
				);
				expect(
					ensureFetchStageDir(b.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2226 [StringLiteral] the {64} arm (and Buffer.alloc(0))
				expect(
					readFileSync(join(gitdir(b.main), "refs/ottr/fetch/main"), "utf8"),
				).toBe(`${"b".repeat(64)}\n`);
			} finally {
				rmSync(b.dir, { recursive: true, force: true });
			}
			// A newline-free leaf is still one sha line.
			const c = fixture();
			try {
				mkdirSync(join(gitdir(c.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(c.bare, "main");
				writeFileSync(join(gitdir(c.main), "refs/ottr/fetch/main"), tip);
				expect(
					ensureFetchStageDir(c.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2226 [StringLiteral] the \n? tolerance
				expect(
					readFileSync(join(gitdir(c.main), "refs/ottr/fetch/main"), "utf8"),
				).toBe(tip);
			} finally {
				rmSync(c.dir, { recursive: true, force: true });
			}
			// A symref-content leaf is not a sha: it moves to the quarantine, content intact.
			const d = fixture();
			try {
				mkdirSync(join(gitdir(d.main), "refs/ottr/fetch"), { recursive: true });
				writeFileSync(
					join(gitdir(d.main), "refs/ottr/fetch/main"),
					"ref: refs/heads/main\n",
				);
				expect(
					ensureFetchStageDir(d.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2290 [NumberLiteral] the leaf index must name the last component
				// kills: src/worktree.ts:2301 [TemplateLiteral] the quarantine move carries the leaf
				expect(existsSync(join(gitdir(d.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				const quars = quarDirs(d.main);
				expect(quars).toHaveLength(1);
				expect(
					readFileSync(join(gitdir(d.main), quars[0]!, "main"), "utf8"),
				).toBe("ref: refs/heads/main\n");
			} finally {
				rmSync(d.dir, { recursive: true, force: true });
			}
			// A directory at the leaf is not a file: it moves too.
			const e = fixture();
			try {
				mkdirSync(join(gitdir(e.main), "refs/ottr/fetch/main"), {
					recursive: true,
				});
				expect(
					ensureFetchStageDir(e.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				expect(existsSync(join(gitdir(e.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				expect(quarDirs(e.main)).toHaveLength(1);
			} finally {
				rmSync(e.dir, { recursive: true, force: true });
			}
			// An absent leaf needs nothing: null, and no quarantine is paid for.
			const g = fixture();
			try {
				expect(
					ensureFetchStageDir(g.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2297 [BlockStatement] ENOENT is the absent case: the
				// catch must still return null, never fall into the leaf checks below
				expect(existsSync(join(gitdir(g.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				expect(quarDirs(g.main)).toEqual([]);
			} finally {
				rmSync(g.dir, { recursive: true, force: true });
			}
			// mutation reason: src/worktree.ts:2299 (|| mutant) — the mutant's extra disjunct
			// needs a leaf that lstats as something other than a regular file yet reads one
			// sha line through the O_NOFOLLOW open: a directory preads EISDIR, a FIFO ESPIPE,
			// a symlink fails the open, and no other plantable shape preads, so the fast
			// path's outcome never changes.
			// mutation reason: src/worktree.ts:2299 (uid and isFile drops) — the dropped
			// checks only matter for a foreign-uid regular-file leaf with sha content; a
			// foreign uid requires chown (CAP_CHOWN) and every fixture runs as one uid, so
			// no Linux test input reaches the difference.
			// mutation reason: src/worktree.ts:2296 — the rethrow arm fires only for a
			// non-ENOENT lstat below a successfully pinned parent; the pin proved r+x
			// traversal, so lstat of the leaf can only report ENOENT, and the mutant's
			// fall-through still runs the catch's `return null` below it.
			// The :2224 neighbors (Buffer.alloc(127/129)) read the same ≤65-byte leaf
			// unchanged; alloc(0) dies on the 64-hex assert above.
			// mutation reason: src/worktree.ts:2227-2228 — stagingLeafIsSha's read-catch needs
			// a pread failure on a valid O_RDONLY regular-file fd; a local filesystem has no
			// deterministic such failure (only EIO-class device errors and a post-open swap
			// race), so neither return value is observable.
			// mutation reason: src/worktree.ts:2259 — one ensureFetchStageDir call quarantines at
			// most one shape (a component repair renames the shape's whole subtree, erasing any
			// deeper pre-planted leaf), so quarantine() runs once per call and the
			// always-mkdtemp mutant is indistinguishable; the false-side mutant dies on the
			// quarantine asserts above.
			// mutation reason: src/worktree.ts:2285-2286 — the "did not reopen" refusal is the same
			// TOCTOU guard as :2112 (the re-open after a successful mkdir cannot fail again).
		}, 60_000);

		test("ensureFetchStageDir treats the process uid as the server uid when none is injected", async () => {
			const f = fixture();
			try {
				mkdirSync(join(gitdir(f.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(f.bare, "main");
				writeFileSync(join(gitdir(f.main), "refs/ottr/fetch/main"), `${tip}\n`);
				// kills: src/worktree.ts:2047-2048 [ConditionalExpression] the default server uid
				// is the process uid, so a server-owned leaf survives
				expect(ensureFetchStageDir(f.main, "refs/ottr/fetch/main")).toBeNull();
				expect(existsSync(join(gitdir(f.main), "refs/ottr/fetch/main"))).toBe(
					true,
				);
				// mutation reason: src/worktree.ts:2012 — process.getuid is always a function
				// on Linux, the platform every guarded test runs on, so the optional chaining
				// is dead in the test environment and the call-through mutant is identical.
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		// Skipped for uid 0: uid 0 ignores file modes, so the mode-000 leaf reads fine
		// there and the quarantine never runs; no path shape makes a regular file
		// unreadable for uid 0.
		test.skipIf(isRoot)(
			"ensureFetchStageDir quarantines an unreadable leaf",
			() => {
				const uid = process.getuid?.() ?? 0;
				// A leaf that lstats as a regular file but cannot be opened (mode 000): it
				// must move to the quarantine, not pass as a sha.
				const a = fixture();
				try {
					mkdirSync(join(gitdir(a.main), "refs/ottr/fetch"), {
						recursive: true,
					});
					const tip = sha(a.bare, "main");
					const leaf = join(gitdir(a.main), "refs/ottr/fetch/main");
					writeFileSync(leaf, `${tip}\n`);
					chmodSync(leaf, 0o000);
					// kills: src/worktree.ts:2220 [BlockStatement] the open failure returns
					// false (the leaf moves); the removed catch would leave the read try
					// running on an unset fd and fail the staging call with a close error
					// kills: src/worktree.ts:2221 [BooleanLiteral] the open failure returns
					// false, never true: a kept unreadable leaf skips the quarantine
					expect(
						ensureFetchStageDir(a.main, "refs/ottr/fetch/main", uid),
					).toBeNull();
					expect(existsSync(leaf)).toBe(false);
					const quars = quarDirs(a.main);
					expect(quars).toHaveLength(1);
					const moved = join(gitdir(a.main), quars[0]!, "main");
					chmodSync(moved, 0o644);
					expect(readFileSync(moved, "utf8")).toBe(`${tip}\n`);
				} finally {
					rmSync(a.dir, { recursive: true, force: true });
				}
			},
			60_000,
		);

		test("ensureFetchStageDir quarantines a junk-prefixed leaf", () => {
			const uid = process.getuid?.() ?? 0;
			// A junk prefix before the sha is not one sha line: it moves too.
			const b = fixture();
			try {
				mkdirSync(join(gitdir(b.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(b.bare, "main");
				writeFileSync(
					join(gitdir(b.main), "refs/ottr/fetch/main"),
					`x${tip}\n`,
				);
				expect(
					ensureFetchStageDir(b.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2226 [Regex] the ^ anchor: without it the sha tail of
				// a prefixed leaf matches and the plant survives the verification
				expect(existsSync(join(gitdir(b.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				expect(quarDirs(b.main)).toHaveLength(1);
			} finally {
				rmSync(b.dir, { recursive: true, force: true });
			}
			// Trailing bytes after the sha line are not one sha line either.
			const c = fixture();
			try {
				mkdirSync(join(gitdir(c.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(c.bare, "main");
				writeFileSync(
					join(gitdir(c.main), "refs/ottr/fetch/main"),
					`${tip}\ntrailing`,
				);
				expect(
					ensureFetchStageDir(c.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				// kills: src/worktree.ts:2226 [Regex] the \n?$ anchor: without it a sha prefix
				// with trailing bytes matches and the plant survives the verification
				expect(existsSync(join(gitdir(c.main), "refs/ottr/fetch/main"))).toBe(
					false,
				);
				expect(quarDirs(c.main)).toHaveLength(1);
			} finally {
				rmSync(c.dir, { recursive: true, force: true });
			}
			// A server-owned sha leaf is kept, and its verification fd closes.
			const d = fixture();
			try {
				mkdirSync(join(gitdir(d.main), "refs/ottr/fetch"), { recursive: true });
				const tip = sha(d.bare, "main");
				writeFileSync(join(gitdir(d.main), "refs/ottr/fetch/main"), `${tip}\n`);
				// kills: src/worktree.ts:2229/2230 [BlockStatement/CallExpression] the leaf fd
				// closes after the read
				expect(
					ensureFetchStageDir(d.main, "refs/ottr/fetch/main", uid),
				).toBeNull();
				expect(fdsUnder(d.dir)).toEqual([]);
				expect(existsSync(join(gitdir(d.main), "refs/ottr/fetch/main"))).toBe(
					true,
				);
			} finally {
				rmSync(d.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("ensureFetchStageDir rebuilds hostile chains 0755 and closes every fd", () => {
			const uid = process.getuid?.() ?? 0;
			// An absent chain comes up as real directories, 0755 under a restrictive umask,
			// with no fd left open.
			const a = fixture();
			try {
				// kills: src/worktree.ts:2282 [ObjectLiteral] the absent-chain mkdir carries
				// mode 0755: with the umask cleared, the default mode lands 0777, the
				// source's 0o755 lands 0755
				// kills: src/worktree.ts:2287 [CallExpression] the walk pushes every rebuilt pin fd
				// kills: src/worktree.ts:2305/2306 [BlockStatement/CallExpression] the walk's
				// pin fds close on every exit
				// The leak check counts only fds whose targets sit below the fixture: the
				// whole-process count this test shipped with flaked on unrelated fds of
				// the bun process that closed between the two reads (OTTR-1575: expected
				// 13, received 11 at the root gate) and passed a real leak when one
				// closed. The proof fd opens outside the fixture and closes across the
				// call — exactly the shape the old count failed on.
				const proofPath = join(tmpdir(), `ottr-fd-proof-${process.pid}`);
				const proofFd = openSync(proofPath, "a+");
				const old = process.umask(0o000);
				try {
					expect(
						ensureFetchStageDir(a.main, "refs/ottr/fetch/main", uid),
					).toBeNull();
				} finally {
					process.umask(old);
					closeSync(proofFd);
					rmSync(proofPath, { force: true });
				}
				// The flake's precondition held: the unrelated fd closed during the call.
				expect(existsSync(`/proc/self/fd/${proofFd}`)).toBe(false);
				expect(
					statSync(join(gitdir(a.main), "refs", "ottr")).mode & 0o777,
				).toBe(0o755);
				expect(
					statSync(join(gitdir(a.main), "refs", "ottr", "fetch")).mode & 0o777,
				).toBe(0o755);
				expect(fdsUnder(a.dir)).toEqual([]);
			} finally {
				rmSync(a.dir, { recursive: true, force: true });
			}
			// OTTR-1631: a foreign ".git/refs" (serverUid = uid + 1) never quarantines
			// the shared refs tree. The staging fails closed, every ref and mode stays
			// as it was, and no fd and no quarantine stay behind.
			const b = fixture();
			try {
				mkdirSync(join(gitdir(b.main), "refs/ottr/fetch"), { recursive: true });
				const planted = sha(b.bare, "main");
				writeFileSync(
					join(gitdir(b.main), "refs/ottr/fetch/main"),
					`${planted}\n`,
				);
				const refsBefore = run(b.main, "for-each-ref", "--format=%(refname)");
				expect(
					ensureFetchStageDir(b.main, "refs/ottr/fetch/main", uid + 1),
				).toMatch(/refusing "\.git\/refs": owner uid \d+/);
				expect(run(b.main, "for-each-ref", "--format=%(refname)")).toBe(
					refsBefore,
				);
				expect(statSync(join(gitdir(b.main), "refs")).mode & 0o777).toBe(0o755);
				expect(quarDirs(b.main)).toEqual([]);
				expect(fdsUnder(b.dir)).toEqual([]);
			} finally {
				rmSync(b.dir, { recursive: true, force: true });
			}
		}, 60_000);

		rootTest(
			"ensureFetchStageDir quarantines a foreign-uid chain below refs",
			() => {
				// Root only: the uid-mismatch branch needs a component below refs whose
				// owner differs from serverUid. A foreign ".git/refs" itself is refused
				// first (OTTR-1631), so with every fixture dir owned by one uid no
				// non-root serverUid reaches this branch: any uid that misses a
				// component below refs misses refs first. Root chowns the component
				// instead.
				// kills: the foreign fd closes before the rename (the fd probe below
				// catches a kept-open pin).
				// kills: the rebuild mkdir carries mode 0755: with the umask cleared,
				// the default mode lands 0777, the source's 0o755 lands 0755.
				const uid = process.getuid?.() ?? 0;
				const f = fixture();
				try {
					mkdirSync(join(gitdir(f.main), "refs/ottr/fetch"), {
						recursive: true,
					});
					const planted = sha(f.bare, "main");
					writeFileSync(
						join(gitdir(f.main), "refs/ottr/fetch/main"),
						`${planted}\n`,
					);
					chownSync(join(gitdir(f.main), "refs", "ottr"), 65534, 65534);
					const old = process.umask(0o000);
					try {
						expect(
							ensureFetchStageDir(f.main, "refs/ottr/fetch/main", uid),
						).toBeNull();
					} finally {
						process.umask(old);
					}
					const quars = quarDirs(f.main);
					expect(quars).toHaveLength(1);
					expect(
						readFileSync(
							join(gitdir(f.main), quars[0]!, "ottr/fetch/main"),
							"utf8",
						),
					).toBe(`${planted}\n`);
					expect(
						statSync(join(gitdir(f.main), "refs", "ottr")).mode & 0o777,
					).toBe(0o755);
					expect(fdsUnder(f.dir)).toEqual([]);
				} finally {
					rmSync(f.dir, { recursive: true, force: true });
				}
			},
			60_000,
		);

		test("ensureFetchStageDir fails closed when the gitdir cannot be pinned", async () => {
			const f = fixture();
			try {
				// kills: src/worktree.ts:2303-2304 [TemplateLiteral] the outer catch names the ref
				expect(
					ensureFetchStageDir(
						join(f.dir, "no-checkout"),
						"refs/ottr/fetch/main",
						process.getuid?.() ?? 0,
					),
				).toMatch(/^staging refs\/ottr\/fetch\/main failed: /);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("resolveTarget's guarded fetch stages into refs/ottr/fetch and lands the tracking ref", async () => {
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				expect(await resolveTarget(f.main, true, f.bare)).toEqual({
					target: "origin/main",
					sha: o,
					warning: null,
				});
				// kills: src/worktree.ts:1385 [TemplateLiteral] the refspec stages into refs/ottr/fetch
				expect(sha(f.main, "refs/ottr/fetch/main")).toBe(o);
				// kills: src/worktree.ts:1391-1399 [TemplateLiteral] the staging sha the write lands
				// kills: src/worktree.ts:1402-1408 [TemplateLiteral/StringLiteral] the write names the tracking ref
				expect(sha(f.main, "refs/remotes/origin/main")).toBe(o);
				expect(
					readFileSync(
						join(gitdir(f.main), "refs/remotes/origin/main"),
						"utf8",
					),
				).toBe(`${o}\n`);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				// kills: src/worktree.ts:1378-1379 [TemplateLiteral/ConditionalExpression] the verified
				// namespace is exactly refs/ottr/fetch, and an absent stage error never fires
				expect(
					readdirSync(join(gitdir(f.main), "refs", "ottr")).sort(),
				).toEqual(["fetch"]);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("a non-commit origin tip reports the staging refusal, never a tracking write", async () => {
			const f = fixture();
			try {
				// A remote branch ref can name a non-commit object (a hand-written loose ref):
				// the force refspec fetch succeeds, but the staging ref dereferences to no
				// commit, so the staged read fails and the refresh must refuse, not write.
				const tree = run(f.bare, "rev-parse", "HEAD^{tree}");
				writeFileSync(join(f.bare, "refs", "heads", "main"), `${tree}\n`);
				// kills: src/worktree.ts:3489 [ConditionalExpression] the failed staging read
				// returns, never falls through to a tracking write of an empty sha
				// kills: src/worktree.ts:3491 [StringLiteral] the refusal names the fetch and
				// the missing staging ref
				expect(await fetchOriginBranch(f.main, "main", f.bare)).toBe(
					`git fetch ${f.bare} refs/heads/main recorded no staging ref`,
				);
				// kills: src/worktree.ts:1400 [ConditionalExpression] resolveTarget's refresh
				// reports the same refusal instead of writing an empty sha
				// kills: src/worktree.ts:1401 [StringLiteral] the refusal text reaches the
				// last-fetched warning
				const stale = sha(f.main, "refs/remotes/origin/main");
				expect(await resolveTarget(f.main, true, f.bare)).toEqual({
					target: "origin/main",
					sha: stale,
					warning: `git fetch ${f.bare} refs/heads/main recorded no staging ref; using origin/main as last fetched`,
				});
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("resolveTarget's guarded fetch reports a planted alias as the fetch failure", async () => {
			const f = fixture();
			try {
				const o = sha(f.bare, "main");
				const local = sha(f.main, "refs/heads/main");
				plantOriginAlias(f.main);
				const t = await resolveTarget(f.main, true, f.bare);
				// kills: src/worktree.ts:1410-1411 [TemplateLiteral/StringLiteral] the write refusal
				// reports as the fetch failure, worded like git's lock refusal, with the ladder's
				// last-fetched suffix (the target still resolves through the alias)
				expect(t.warning).toBe(
					`git fetch ${f.bare} refs/heads/main failed: writing refs/remotes/origin/main: refusing a planted entry (ENOTDIR) at "origin"; using origin/main as last fetched`,
				);
				expect(t.sha).toBe(local);
				expect(sha(f.main, "refs/heads/main")).toBe(local);
				expect(sha(f.main, "refs/ottr/fetch/main")).toBe(o);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("resolveTarget refuses to fetch when the staging namespace cannot be verified", async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-refmut-stage-"));
			try {
				const bare = join(dir, "origin.git");
				run(dir, "init", "-q", "--bare", "-b", "main", bare);
				// A separated gitdir leaves .git a file, so the pinned gitdir open fails closed.
				const main = join(dir, "main");
				run(
					dir,
					"init",
					"-q",
					"-b",
					"main",
					`--separate-git-dir=${join(dir, "main.gitdir")}`,
					main,
				);
				run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
				run(main, "remote", "add", "origin", bare);
				run(main, "config", "branch.main.remote", "origin");
				run(main, "config", "branch.main.merge", "refs/heads/main");
				// kills: src/worktree.ts:1379 [ConditionalExpression] a failed stage check refuses
				// the fetch instead of running it
				await expect(resolveTarget(main, true, bare)).rejects.toThrow(
					/staging refs\/ottr\/fetch\/main failed: /,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("resolveTarget's guarded fetch reports the fetch failure and keeps the stale target", async () => {
			const f = fixture();
			try {
				const stale = sha(f.main, "refs/remotes/origin/main");
				run(f.bare, "update-ref", "-d", "refs/heads/main");
				const t = await resolveTarget(f.main, true, f.bare);
				// kills: src/worktree.ts:1389-1390 [ConditionalExpression/StringLiteral] the failed
				// staging fetch reports, never falls through to the staging read
				expect(
					t.warning?.startsWith(`git fetch ${f.bare} refs/heads/main failed: `),
				).toBe(true);
				expect(t.sha).toBe(stale);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("fetchOriginBranch reports a failed staging fetch as the redacted last line", async () => {
			const f = fixture();
			try {
				run(f.bare, "update-ref", "-d", "refs/heads/main");
				const err = await fetchOriginBranch(f.main, "main", f.bare);
				// kills: src/worktree.ts:3480 [ConditionalExpression] the failed fetch must report
				expect(err).toContain("refs/heads/main");
				expect(err).not.toContain("recorded no staging ref");
				// mutation reason: src/worktree.ts:3482 — the trim() and filter(Boolean) of the
				// last-line pick are redundant on every stderr: trim removes the trailing
				// newline so split never yields a trailing empty element for pop, and filter
				// drops only the empties trim already removed.
				// mutation reason: src/worktree.ts:3483 — the `git fetch exited ${r.code}`
				// fallback fires only for a non-zero fetch exit with an empty stderr; git
				// fetch writes every failure diagnostic to stderr, so the fallback text is
				// never the return value. The :3489/:3491 staged-read refusal is killed by
				// the non-commit origin tip test above.
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("fetchOriginBranch refuses to fetch when the staging namespace cannot be verified", async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-refmut-stage2-"));
			try {
				const bare = join(dir, "origin.git");
				run(dir, "init", "-q", "--bare", "-b", "main", bare);
				// A separated gitdir leaves .git a file, so the pinned gitdir open fails closed.
				const main = join(dir, "main");
				run(
					dir,
					"init",
					"-q",
					"-b",
					"main",
					`--separate-git-dir=${join(dir, "main.gitdir")}`,
					main,
				);
				run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
				run(main, "remote", "add", "origin", bare);
				run(main, "config", "branch.main.remote", "origin");
				run(main, "config", "branch.main.merge", "refs/heads/main");
				// kills: src/worktree.ts:3470 [ConditionalExpression] the stage refusal returns
				// before the fetch runs: the mutant fetches (a separated gitdir is valid git)
				// and reports the later tracking-write failure instead
				expect(await fetchOriginBranch(main, "main", bare)).toMatch(
					/^staging refs\/ottr\/fetch\/main failed: /,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("fetchPrHead refuses to run the fetch when the staging namespace cannot be verified", async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-refmut-pr-"));
			try {
				const bare = join(dir, "origin.git");
				run(dir, "init", "-q", "--bare", "-b", "main", bare);
				// A separated gitdir leaves .git a file, so the pinned gitdir open fails closed.
				const main = join(dir, "main");
				run(
					dir,
					"init",
					"-q",
					"-b",
					"main",
					`--separate-git-dir=${join(dir, "main.gitdir")}`,
					main,
				);
				run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
				const err = await fetchPrHead(main, 5, bare);
				// kills: src/worktree.ts:3524-3525 [TemplateLiteral/ConditionalExpression] the
				// unverifiable namespace refuses the fetch, naming refs/ottr/pr/5
				expect(err).toMatch(/^staging refs\/ottr\/pr\/5 failed: /);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("serverMergePush appends a refused tracking write to a landed push's output", async () => {
			const f = fixture(true);
			try {
				writeFileSync(
					join(gitdir(f.main), "refs/remotes/origin/main.lock"),
					"",
				);
				const r = await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					null,
					f.bare,
				);
				if (r.status !== "pushed")
					throw new Error(`push ${r.status}: ${"error" in r ? r.error : ""}`);
				// kills: src/worktree.ts:2914-2917 [ConditionalExpression/TemplateLiteral] a landed
				// push is never misreported as failed: the refused write appends its own text
				expect(
					r.output.endsWith(
						`tracking-ref update failed: cannot lock ref 'refs/remotes/origin/main': "main.lock" exists`,
					),
				).toBe(true);
				expect(r.tip).toBe(sha(f.main, "refs/heads/main"));
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("a cannot-lock rejection lands the card when the fetched branch already contains the head", async () => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-refmut-lock-"));
			try {
				const bare = join(dir, "origin.git");
				run(dir, "init", "-q", "--bare", "-b", "main", bare);
				const main = join(dir, "main");
				run(dir, "clone", "-q", bare, main);
				run(main, ...id, "commit", "-q", "--allow-empty", "-m", "base");
				run(main, "push", "-q", "origin", "main");
				const base = sha(bare, "main");
				// The pushed head is already on origin (kept reachable via stash) while
				// refs/heads/main still advertises the base.
				run(main, ...id, "commit", "-q", "--allow-empty", "-m", "ahead");
				const local = sha(main, "refs/heads/main");
				run(main, "push", "-q", "origin", "main:refs/heads/stash");
				// No upstream yet: the recovery's recordLandedPush must be the one to set it.
				run(main, "config", "--unset", "branch.main.remote");
				run(main, "config", "--unset", "branch.main.merge");
				// A parallel writer moves the remote ref while the push runs: the pre-receive
				// hook rewrites refs/heads/main to the pushed value, so receive-pack's
				// expected-old check fails with its cannot-lock wording (git 2.47.3).
				const hook = join(bare, "hooks", "pre-receive");
				writeFileSync(
					hook,
					'#!/bin/sh\nread -r old new ref || exit 0\nprintf \'%s\\n\' "$new" > "$PWD/$ref"\nexit 0\n',
				);
				chmodSync(hook, 0o755);
				const r = await serverMergePush(
					main,
					main,
					"origin/main",
					"",
					null,
					bare,
				);
				if (r.status !== "pushed")
					throw new Error(`push ${r.status}: ${"error" in r ? r.error : ""}`);
				// kills: src/worktree.ts:2704-2726 [ConditionalExpression/TemplateLiteral] the
				// recovery fetches, proves the head landed, records the bookkeeping, and the
				// output is exactly the fixed landed-before-attempt text
				expect(r.output).toBe(
					`push landed on origin before this attempt: the remote ref moved while the push ran ("cannot lock ref"), and the fetched main already contains the pushed head ${local}`,
				);
				// The recovery path issues no ownership receipt.
				expect("tip" in r).toBe(false);
				expect(sha(bare, "main")).toBe(local);
				expect(sha(main, "refs/remotes/origin/main")).toBe(local);
				expect(run(main, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe(
					"origin/main",
				);
				expect(base).not.toBe(local);
				// mutation reason: src/worktree.ts:2726 — both the ConditionalExpression mutant
				// (false ?) and the emptied string are unobservable: bookErr is provably null
				// there (the recovery fetch's writeServerRef to the same tracking ref just
				// succeeded, so the record write cannot refuse), so the suffix never appears
				// and the exact-output assert above sees the same text either way.
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("the local fast-forward joins the landed push output", async () => {
			const f = fixture(false);
			try {
				const seen: string[] = [];
				const r = await serverMergePush(
					f.main,
					f.wt,
					"origin/main",
					"ott/x",
					null,
					f.bare,
					true,
					(t) => seen.push(t),
				);
				if (r.status !== "pushed")
					throw new Error(`push ${r.status}: ${"error" in r ? r.error : ""}`);
				const local = sha(f.main, "refs/heads/main");
				// kills: src/worktree.ts:2910 [ConditionalExpression/StringLiteral] the fast-forward
				// output joins the push output, and a null bookkeeping write adds nothing
				expect(r.output).toContain("Fast-forward");
				expect(r.output).toContain("main -> main");
				expect(r.output).not.toContain("tracking-ref update failed");
				expect(r.tip).toBe(local);
				expect(seen).toEqual([local]);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);

		test("pushBranch reports git's push output on a clean landing", async () => {
			const f = fixture();
			try {
				// kills: src/worktree.ts:3323 [StringLiteral/MethodExpression] the output is
				// git's report, trimmed: the emptied template drops it and the untrimmed one
				// keeps git's trailing newline
				// kills: src/worktree.ts:3336 [ConditionalExpression] a null bookkeeping write
				// appends nothing: the mutant appends git's null refusal text
				const res = await pushBranch(f.main, "ott/x", f.bare);
				if (res.status !== "pushed")
					throw new Error(
						`push ${res.status}: ${"error" in res ? res.error : ""}`,
					);
				expect(res.output).toContain("ott/x -> ott/x");
				expect(res.output.endsWith("ott/x")).toBe(true);
				expect(res.output).not.toContain("tracking-ref update failed");
				// The tracking ref holds the pushed tip.
				expect(sha(f.main, "refs/remotes/origin/ott/x")).toBe(
					sha(f.main, "refs/heads/ott/x"),
				);
				// mutation reason: src/worktree.ts:3324 — local is the pushed branch's own
				// rev-parse, and a successful push of refs/heads/<branch> implies the branch
				// resolves (git refuses a missing src refspec), so the guard's false arm is
				// unreachable and the always-true mutant never changes the pushed path.
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}, 60_000);
	});

	test("openGitStub names the checkout's real index file", async () => {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "commit", "-q", "--allow-empty", "-m", "init");
		const stub = await openGitStub(main, false);
		if ("stderr" in stub) throw new Error(`stub refused: ${stub.stderr}`);
		// kills: src/worktree.ts:830 [TemplateLiteral] the stub's indexFile names the checkout's index
		expect(stub.indexFile).toBe(join(main, ".git", "index"));
		stub.close();
	}, 60_000);
});

// OTTR-1064: the rules-interview ship step's plumbing commit. Real git throughout: the
// helper must leave HEAD, the index and the working tree alone while it builds the branch.
describe("commitFileOnBranch (OTTR-1064)", () => {
	async function baseRepo(): Promise<{ main: string; base: string }> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "src.txt"), "s");
		mkdirSync(join(main, "sub"));
		writeFileSync(join(main, "sub", "nested.txt"), "n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		return { main, base: (await must(main, "rev-parse", "HEAD")).trim() };
	}

	test("adds the untracked file on a new branch and leaves the checkout alone", async () => {
		const { main, base } = await baseRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		const r = await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
			add: "docs: add AGENTS.md for tracker agents",
			update: "docs: update AGENTS.md for tracker agents",
		});

		expect(r).toEqual({ kind: "committed", sha: expect.any(String) });
		if (r.kind !== "committed") return;
		// The main checkout never moved: HEAD, index and working tree untouched.
		expect((await must(main, "rev-parse", "HEAD")).trim()).toBe(base);
		expect(await must(main, "status", "--porcelain")).toContain("?? AGENTS.md");
		// The branch holds exactly one commit on top of the base, with the file.
		expect(
			(await must(main, "rev-parse", `refs/heads/ott/rules^{commit}`)).trim(),
		).toBe(r.sha);
		expect((await must(main, "rev-parse", `${r.sha}^`)).trim()).toBe(base);
		expect((await must(main, "log", "-1", "--format=%s", r.sha)).trim()).toBe(
			"docs: add AGENTS.md for tracker agents",
		);
		expect(
			(await must(main, "log", "-1", "--format=%an <%ae>", r.sha)).trim(),
		).toBe("Ottr <ottr@localhost>");
		const blob = (await must(main, "rev-parse", `${r.sha}:AGENTS.md`)).trim();
		expect(blob).toBe(
			(await must(main, "hash-object", join(main, "AGENTS.md"))).trim(),
		);
		// The rest of the base tree survives the mktree rebuild.
		expect((await must(main, "rev-parse", `${r.sha}:src.txt`)).trim()).toBe(
			(await must(main, "rev-parse", `${base}:src.txt`)).trim(),
		);
		expect(
			(await must(main, "rev-parse", `${r.sha}:sub/nested.txt`)).trim(),
		).toBe((await must(main, "rev-parse", `${base}:sub/nested.txt`)).trim());
	});

	test("reports same when the base already holds the identical blob, without a branch", async () => {
		const { main, base } = await baseRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "rules");

		const r = await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
			add: "docs: add",
			update: "docs: update",
		});

		expect(r).toEqual({ kind: "same" });
		expect(
			(
				await git(
					["rev-parse", "--verify", "--quiet", "refs/heads/ott/rules"],
					main,
				)
			).code,
		).not.toBe(0);
		expect((await must(main, "rev-parse", "HEAD")).trim()).not.toBe(base); // the fixture's own commit
	});

	test("reports same when the file is git-ignored (the local-only decision)", async () => {
		const { main } = await baseRepo();
		await must(main, "config", "core.excludesFile", "");
		appendFileSync(join(main, ".git", "info", "exclude"), "AGENTS.md\n");
		writeFileSync(join(main, "AGENTS.md"), "local-only rules");

		const r = await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
			add: "docs: add",
			update: "docs: update",
		});

		expect(r).toEqual({ kind: "same" });
		expect(
			(
				await git(
					["rev-parse", "--verify", "--quiet", "refs/heads/ott/rules"],
					main,
				)
			).code,
		).not.toBe(0);
	});

	test("reports same when the file is missing", async () => {
		const { main } = await baseRepo();
		expect(
			await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
				add: "docs: add",
				update: "docs: update",
			}),
		).toEqual({
			kind: "same",
		});
	});

	test("replaces an existing base copy and keeps the other entries", async () => {
		const { main, base } = await baseRepo();
		writeFileSync(join(main, "AGENTS.md"), "old rules");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "rules");
		const tracked = (await must(main, "rev-parse", "HEAD")).trim();
		writeFileSync(join(main, "AGENTS.md"), "rules v2");

		const r = await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
			add: "docs: add AGENTS.md for tracker agents",
			update: "docs: update AGENTS.md for tracker agents",
		});

		expect(r).toEqual({ kind: "committed", sha: expect.any(String) });
		if (r.kind !== "committed") return;
		// The base tree held the file: the subject is the update one.
		expect((await must(main, "log", "-1", "--format=%s", r.sha)).trim()).toBe(
			"docs: update AGENTS.md for tracker agents",
		);
		expect((await must(main, "rev-parse", `${r.sha}^`)).trim()).toBe(tracked);
		expect((await must(main, "rev-parse", `${r.sha}:AGENTS.md`)).trim()).toBe(
			(await must(main, "hash-object", join(main, "AGENTS.md"))).trim(),
		);
		expect((await must(main, "rev-parse", `${r.sha}:src.txt`)).trim()).toBe(
			(await must(main, "rev-parse", `${base}:src.txt`)).trim(),
		);
	});

	// OTTR-1545: the turn owns .git/refs/heads/ott, so it can plant the card branch
	// itself as a symref to refs/heads/main. The commit's ref write must not deref it.
	test("a planted symref card branch cannot move main", async () => {
		const { main, base } = await baseRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");
		mkdirSync(join(main, ".git", "refs", "heads", "ott"), { recursive: true });
		const planted = join(main, ".git", "refs", "heads", "ott", "rules");
		writeFileSync(planted, "ref: refs/heads/main\n");

		const r = await commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
			add: "docs: add AGENTS.md for tracker agents",
			update: "docs: update AGENTS.md for tracker agents",
		});

		expect(r).toEqual({ kind: "committed", sha: expect.any(String) });
		if (r.kind !== "committed") return;
		// main stayed at the base and the checkout never moved; the card branch holds
		// the new commit as a plain ref, one commit on top of the base.
		expect((await must(main, "rev-parse", "refs/heads/main")).trim()).toBe(
			base,
		);
		expect((await must(main, "rev-parse", "HEAD")).trim()).toBe(base);
		expect(
			(await must(main, "rev-parse", "refs/heads/ott/rules^{commit}")).trim(),
		).toBe(r.sha);
		expect((await must(main, "rev-parse", `${r.sha}^`)).trim()).toBe(base);
	});
});

// OTTR-1365: the non-PR rules interview's landing step. Real git: a bare origin, a clone
// on main, and the file the interview saved in the clone's working tree.
describe("landFileOnTarget (OTTR-1365)", () => {
	const messages = {
		add: "docs: add AGENTS.md for tracker agents",
		update: "docs: update AGENTS.md for tracker agents",
	};

	async function cloneRepo(): Promise<{ main: string; base: string }> {
		const dir = repo();
		const bare = join(dir, "origin.git");
		const seed = join(dir, "seed");
		const main = join(dir, "main");
		await must(dir, "init", "-q", "--bare", "-b", "main", bare);
		await must(dir, "init", "-q", "-b", "main", seed);
		writeFileSync(join(seed, "src.txt"), "s");
		await must(seed, "add", ".");
		await must(seed, "commit", "-q", "-m", "init");
		await must(seed, "push", "-q", bare, "main");
		await must(dir, "clone", "-q", bare, main);
		await must(main, "config", "core.excludesFile", "");
		return { main, base: await must(main, "rev-parse", "HEAD") };
	}

	const refs = (main: string) =>
		Promise.all([
			must(main, "rev-parse", "refs/heads/main"),
			must(main, "rev-parse", "refs/remotes/origin/main"),
		]);

	test("lands an untracked file on main from origin and leaves the checkout clean", async () => {
		const { main, base } = await cloneRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		const r = await landFileOnTarget(
			main,
			"AGENTS.md",
			"origin/main",
			"ott/rules",
			messages,
		);

		expect(r).toEqual({ kind: "landed", sha: expect.any(String), old: base });
		if (r.kind !== "landed") return;
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(r.sha);
		expect(await must(main, "rev-parse", "HEAD")).toBe(r.sha);
		expect(await must(main, "rev-parse", `${r.sha}^`)).toBe(base);
		expect(await must(main, "show", `${r.sha}:AGENTS.md`)).toBe("rules v1");
		expect(await must(main, "log", "-1", "--format=%s", r.sha)).toBe(
			messages.add,
		);
		// The index follows the moved HEAD: nothing staged, nothing untracked.
		expect(await must(main, "status", "--porcelain")).toBe("");
		// origin stays where it was until the server pushes.
		expect(await must(main, "rev-parse", "refs/remotes/origin/main")).toBe(
			base,
		);
	});

	test("lands an edit of a tracked file with the update subject", async () => {
		const { main } = await cloneRepo();
		writeFileSync(join(main, "AGENTS.md"), "old rules");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "rules");
		await must(main, "push", "-q", "origin", "main");
		const tracked = await must(main, "rev-parse", "HEAD");
		writeFileSync(join(main, "AGENTS.md"), "rules v2");

		const r = await landFileOnTarget(
			main,
			"AGENTS.md",
			"origin/main",
			"ott/rules",
			messages,
		);

		expect(r).toEqual({
			kind: "landed",
			sha: expect.any(String),
			old: tracked,
		});
		if (r.kind !== "landed") return;
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(r.sha);
		expect(await must(main, "log", "-1", "--format=%s", r.sha)).toBe(
			messages.update,
		);
		expect(await must(main, "show", `${r.sha}:AGENTS.md`)).toBe("rules v2");
		expect(await must(main, "status", "--porcelain")).toBe("");
	});

	test("an ignored file (local-only) lands nothing", async () => {
		const { main, base } = await cloneRepo();
		appendFileSync(join(main, ".git", "info", "exclude"), "/AGENTS.md\n");
		writeFileSync(join(main, "AGENTS.md"), "local-only rules");

		expect(
			await landFileOnTarget(
				main,
				"AGENTS.md",
				"origin/main",
				"ott/rules",
				messages,
			),
		).toEqual({ kind: "same" });
		expect(await refs(main)).toEqual([base, base]);
	});

	test("a symlinked file is refused and its target never enters the repo", async () => {
		const { main, base } = await cloneRepo();
		const secret = join(dirname(main), "secret.txt");
		writeFileSync(secret, "root-only secret");
		symlinkSync(secret, join(main, "AGENTS.md"));

		await expect(
			landFileOnTarget(main, "AGENTS.md", "origin/main", "ott/rules", messages),
		).rejects.toThrow("refusing");
		expect(await refs(main)).toEqual([base, base]);
		const leaked = Bun.spawnSync(["git", "hash-object", "--stdin"], {
			cwd: main,
			stdin: Buffer.from("root-only secret"),
		});
		const blob = leaked.stdout.toString().trim();
		const has = Bun.spawnSync(["git", "cat-file", "-e", blob], { cwd: main });
		expect(has.exitCode).not.toBe(0);
	});

	test("a local main ahead of origin throws and moves nothing", async () => {
		const { main, base } = await cloneRepo();
		writeFileSync(join(main, "other.txt"), "o");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "local only");
		const ahead = await must(main, "rev-parse", "HEAD");
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		await expect(
			landFileOnTarget(main, "AGENTS.md", "origin/main", "ott/rules", messages),
		).rejects.toThrow("is not origin/main");
		expect(await refs(main)).toEqual([ahead, base]);
		expect(await must(main, "status", "--porcelain")).toBe("?? AGENTS.md");
	});

	test("a checkout on another branch throws and moves nothing", async () => {
		const { main, base } = await cloneRepo();
		await must(main, "checkout", "-q", "-b", "side");
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		await expect(
			landFileOnTarget(main, "AGENTS.md", "origin/main", "ott/rules", messages),
		).rejects.toThrow("does not have main checked out");
		expect(await refs(main)).toEqual([base, base]);
		expect(await must(main, "rev-parse", "HEAD")).toBe(base);
	});

	// A local-only target: a plain repo with no remote, the board target a bare "main".
	async function localRepo(): Promise<{ main: string; base: string }> {
		const main = join(repo(), "main");
		await must(dirname(main), "init", "-q", "-b", "main", main);
		await must(main, "config", "core.excludesFile", "");
		writeFileSync(join(main, "src.txt"), "s");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		return { main, base: await must(main, "rev-parse", "HEAD") };
	}

	test("a local-only target lands an untracked file on refs/heads/main and leaves the checkout clean", async () => {
		const { main, base } = await localRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		const r = await landFileOnTarget(
			main,
			"AGENTS.md",
			"main",
			"ott/rules",
			messages,
		);

		expect(r).toEqual({ kind: "landed", sha: expect.any(String), old: base });
		if (r.kind !== "landed") return;
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(r.sha);
		expect(await must(main, "rev-parse", "HEAD")).toBe(r.sha);
		expect(await must(main, "rev-parse", `${r.sha}^`)).toBe(base);
		expect(await must(main, "show", `${r.sha}:AGENTS.md`)).toBe("rules v1");
		expect(await must(main, "log", "-1", "--format=%s", r.sha)).toBe(
			messages.add,
		);
		expect(await must(main, "status", "--porcelain")).toBe("");
	});

	test("a local-only target with the checkout on another branch throws and moves nothing", async () => {
		const { main, base } = await localRepo();
		await must(main, "checkout", "-q", "-b", "side");
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		await expect(
			landFileOnTarget(main, "AGENTS.md", "main", "ott/rules", messages),
		).rejects.toThrow("does not have main checked out");
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(base);
		expect(await must(main, "rev-parse", "HEAD")).toBe(base);
		expect(await must(main, "status", "--porcelain")).toBe("?? AGENTS.md");
	});

	test("an empty target throws and moves nothing", async () => {
		const { main, base } = await localRepo();
		writeFileSync(join(main, "AGENTS.md"), "rules v1");

		for (const target of ["", "origin/"])
			await expect(
				landFileOnTarget(main, "AGENTS.md", target, "ott/rules", messages),
			).rejects.toThrow("no target branch");
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(base);
		expect(await must(main, "status", "--porcelain")).toBe("?? AGENTS.md");
	});
});

// OTTR-1488: the board commits its Stryker incremental caches as a snapshot on the target.
describe("landFilesOnTarget (OTTR-1488)", () => {
	const message =
		"chore: snapshot the Stryker incremental caches\n\na.json: 3 bytes\nb.json: 3 bytes";
	const file = (name: string, text: string) => ({
		name,
		content: Buffer.from(text),
	});

	// A local-only target: a plain repo with no remote, the board target a bare "main".
	async function localRepo(): Promise<{ main: string; base: string }> {
		const main = join(repo(), "main");
		await must(dirname(main), "init", "-q", "-b", "main", main);
		await must(main, "config", "core.excludesFile", "");
		writeFileSync(join(main, "src.txt"), "s");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		return { main, base: await must(main, "rev-parse", "HEAD") };
	}

	test("lands the files under the dir on a local target and leaves the checkout clean", async () => {
		const { main, base } = await localRepo();

		const r = await landFilesOnTarget(
			main,
			".mutation-cache",
			[file("a.json", '{"a":1}'), file("b.json", '{"b":2}')],
			"main",
			message,
		);

		expect(r).toEqual({ kind: "landed", sha: expect.any(String), old: base });
		if (r.kind !== "landed") return;
		expect(await must(main, "rev-parse", "HEAD")).toBe(r.sha);
		expect(await must(main, "rev-parse", `${r.sha}^`)).toBe(base);
		expect(await must(main, "show", "HEAD:.mutation-cache/a.json")).toBe(
			'{"a":1}',
		);
		expect(await must(main, "show", "HEAD:.mutation-cache/b.json")).toBe(
			'{"b":2}',
		);
		expect(await must(main, "show", "HEAD:src.txt")).toBe("s");
		expect(await must(main, "log", "-1", "--format=%s", r.sha)).toBe(
			"chore: snapshot the Stryker incremental caches",
		);
		expect(await must(main, "log", "-1", "--format=%b", r.sha)).toBe(
			"a.json: 3 bytes\nb.json: 3 bytes",
		);
		expect(await must(main, "status", "--porcelain")).toBe("");
		expect(readFileSync(join(main, ".mutation-cache", "a.json"), "utf8")).toBe(
			'{"a":1}',
		);
		// No card branch ref: main is the only branch.
		expect(
			await must(main, "for-each-ref", "--format=%(refname)", "refs/heads"),
		).toBe("refs/heads/main");
	});

	test("the same bytes again land nothing", async () => {
		const { main } = await localRepo();
		const files = [file("a.json", '{"a":1}'), file("b.json", '{"b":2}')];
		const r = await landFilesOnTarget(
			main,
			".mutation-cache",
			files,
			"main",
			message,
		);
		if (r.kind !== "landed") throw new Error("the first landing failed");

		expect(
			await landFilesOnTarget(main, ".mutation-cache", files, "main", message),
		).toEqual({ kind: "same" });
		expect(await must(main, "rev-parse", "HEAD")).toBe(r.sha);
		expect(
			await landFilesOnTarget(main, ".mutation-cache", [], "main", message),
		).toEqual({ kind: "same" });
		expect(await must(main, "rev-parse", "HEAD")).toBe(r.sha);
	});

	test("an update of one file keeps the other file in the tree", async () => {
		const { main } = await localRepo();
		const first = await landFilesOnTarget(
			main,
			".mutation-cache",
			[file("a.json", '{"a":1}'), file("b.json", '{"b":2}')],
			"main",
			message,
		);
		if (first.kind !== "landed") throw new Error("the first landing failed");

		const r = await landFilesOnTarget(
			main,
			".mutation-cache",
			[file("a.json", '{"a":9}')],
			"main",
			"chore: snapshot the Stryker incremental caches\n\na.json: 7 bytes",
		);

		expect(r).toEqual({
			kind: "landed",
			sha: expect.any(String),
			old: first.sha,
		});
		expect(await must(main, "show", "HEAD:.mutation-cache/a.json")).toBe(
			'{"a":9}',
		);
		expect(await must(main, "show", "HEAD:.mutation-cache/b.json")).toBe(
			'{"b":2}',
		);
		expect(await must(main, "status", "--porcelain")).toBe("");
	});

	test("an origin target with local main off origin/main throws and moves nothing", async () => {
		const dir = repo();
		const bare = join(dir, "origin.git");
		const main = join(dir, "main");
		await must(dir, "init", "-q", "--bare", "-b", "main", bare);
		await must(dir, "init", "-q", "-b", "main", main);
		await must(main, "config", "core.excludesFile", "");
		await must(main, "commit", "-q", "--allow-empty", "-m", "init");
		await must(main, "remote", "add", "origin", bare);
		await must(main, "push", "-q", "-u", "origin", "main");
		await must(main, "commit", "-q", "--allow-empty", "-m", "local only");
		const ahead = await must(main, "rev-parse", "HEAD");

		await expect(
			landFilesOnTarget(
				main,
				".mutation-cache",
				[file("a.json", '{"a":1}')],
				"origin/main",
				message,
			),
		).rejects.toThrow("is not origin/main");
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(ahead);
		expect(await must(main, "status", "--porcelain")).toBe("");
	});

	test("a checkout on another branch throws and moves nothing", async () => {
		const { main, base } = await localRepo();
		await must(main, "checkout", "-q", "-b", "side");

		await expect(
			landFilesOnTarget(
				main,
				".mutation-cache",
				[file("a.json", '{"a":1}')],
				"main",
				message,
			),
		).rejects.toThrow("does not have main checked out");
		expect(await must(main, "rev-parse", "refs/heads/main")).toBe(base);
		expect(await must(main, "rev-parse", "HEAD")).toBe(base);
	});

	test("a bad file name or dir throws and moves nothing", async () => {
		const { main, base } = await localRepo();

		for (const name of ["../x.json", "a/b.json", "a\\b.json", "..", ".", ""])
			await expect(
				landFilesOnTarget(
					main,
					".mutation-cache",
					[file(name, "{}")],
					"main",
					message,
				),
			).rejects.toThrow("bad snapshot file");
		for (const dir of ["a/b", "..", ""])
			await expect(
				landFilesOnTarget(main, dir, [file("a.json", "{}")], "main", message),
			).rejects.toThrow("bad snapshot dir");
		expect(await must(main, "rev-parse", "HEAD")).toBe(base);
		expect(existsSync(join(main, "x.json"))).toBe(false);
	});
});

describe("pushBranch destination ref (OTTR-760)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-pbr-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		return { dir, bare, main };
	};

	test("pushes the card branch to a different ref on origin and updates its tracking ref", async () => {
		const f = fixture();
		try {
			// The source PR's head branch sits at the base; the card branch is the head
			// plus a fix commit — a fast-forward by construction.
			run(f.main, "branch", "contrib/fix-branch", "origin/main");
			run(f.main, "switch", "-q", "-c", "ott/card");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			const tip = run(f.main, "rev-parse", "HEAD");

			const res = await pushBranch(
				f.main,
				"ott/card",
				f.bare,
				"contrib/fix-branch",
			);
			expect(res.status).toBe("pushed");
			// The destination moved to the card tip; the branch's own name stayed absent.
			expect(
				run(f.main, "ls-remote", f.bare, "refs/heads/contrib/fix-branch"),
			).toBe(`${tip}\trefs/heads/contrib/fix-branch`);
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).toBe("");
			// The tracking ref follows the destination, so a retry leases against it.
			expect(
				run(f.main, "rev-parse", "refs/remotes/origin/contrib/fix-branch"),
			).toBe(tip);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a moved destination ref rejects the push instead of overwriting it", async () => {
		const f = fixture();
		try {
			// The remote head branch moved beyond the card branch (the PR author rebased):
			// the card branch does not descend from it, so the plain push must reject.
			run(f.main, "switch", "-q", "-c", "contrib/fix-branch", "origin/main");
			writeFileSync(join(f.main, "theirs.txt"), "t");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "author rebase");
			run(f.main, "push", "-q", "origin", "contrib/fix-branch");
			run(f.main, "switch", "-q", "-c", "ott/card", "origin/main");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");

			const res = await pushBranch(
				f.main,
				"ott/card",
				f.bare,
				"contrib/fix-branch",
			);
			expect(res.status).toBe("rejected");
			// The author's commit survived untouched.
			const theirs = run(f.main, "rev-parse", "contrib/fix-branch");
			expect(
				run(f.main, "ls-remote", f.bare, "refs/heads/contrib/fix-branch"),
			).toContain(theirs);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("the default still pushes the branch to its own name", async () => {
		const f = fixture();
		try {
			run(f.main, "switch", "-q", "-c", "ott/card");
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			const tip = run(f.main, "rev-parse", "HEAD");
			const res = await pushBranch(f.main, "ott/card", f.bare);
			expect(res.status).toBe("pushed");
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).toContain(
				tip,
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// OTTR-1545: the turn owns .git/refs/remotes, so it can plant refs/remotes/origin/<branch>
	// as a symref to refs/heads/main. The tracking-ref write must update the named ref
	// itself, never deref into the ref the turn pointed it at.
	test("a planted symref tracking ref cannot move main", async () => {
		const f = fixture();
		try {
			// The remote card branch sits at the base, so the force-with-lease (read through
			// the planted symref, which derefs to main) still matches the remote.
			run(f.main, "switch", "-q", "-c", "ott/card");
			run(f.main, "push", "-q", "origin", "ott/card");
			const mainSha = run(f.main, "rev-parse", "refs/heads/main");
			writeFileSync(
				join(f.main, ".git", "refs", "remotes", "origin", "ott", "card"),
				"ref: refs/heads/main\n",
			);
			writeFileSync(join(f.main, "fix.txt"), "f");
			run(f.main, ...id, "add", ".");
			run(f.main, ...id, "commit", "-qm", "the fix");
			const tip = run(f.main, "rev-parse", "HEAD");

			const res = await pushBranch(f.main, "ott/card", f.bare);
			expect(res.status).toBe("pushed");
			// main never moved; the tracking ref holds the pushed tip as a plain ref.
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(mainSha);
			expect(run(f.main, "rev-parse", "refs/remotes/origin/ott/card")).toBe(
				tip,
			);
			expect(() =>
				run(f.main, "symbolic-ref", "-q", "refs/remotes/origin/ott/card"),
			).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
});

// OTTR-800: the end-of-card remote branch delete, the mirror of pushBranch.
describe("deleteRemoteBranch (OTTR-800)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};
	const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-delbr-"));
		const bare = join(dir, "origin.git");
		run(dir, "init", "-q", "--bare", "-b", "main", bare);
		const main = join(dir, "main");
		run(dir, "clone", "-q", bare, main);
		writeFileSync(join(main, "a.txt"), "a");
		run(main, ...id, "add", ".");
		run(main, ...id, "commit", "-qm", "base");
		run(main, "push", "-q", "origin", "main");
		return { dir, bare, main };
	};
	const pushCardBranch = (f: { main: string }) => {
		run(f.main, "switch", "-q", "-c", "ott/card");
		writeFileSync(join(f.main, "fix.txt"), "f");
		run(f.main, ...id, "add", ".");
		run(f.main, ...id, "commit", "-qm", "the fix");
		run(f.main, "push", "-q", "origin", "ott/card");
	};

	test("deletes the pushed card branch on origin and clears the tracking ref", async () => {
		const f = fixture();
		try {
			pushCardBranch(f);
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).toContain(
				"refs/heads/ott/card",
			);

			const err = await deleteRemoteBranch(f.main, "ott/card", f.bare);
			expect(err).toBeNull();
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).toBe("");
			// The stale remote-tracking ref goes with the branch.
			expect(() =>
				run(f.main, "rev-parse", "refs/remotes/origin/ott/card"),
			).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
	// OTTR-1568 (operator decision): where the server is not root the turn shares
	// its uid, so the hardened walk protects nothing and git's own delete runs —
	// it removes the loose and the packed shape under git's locks. gc's
	// pack-refs --all --prune is the shape such a host can hold.
	test.skipIf(isRoot)(
		"the tracking delete ends a ref gc packed into packed-refs (git's own delete)",
		async () => {
			const f = fixture();
			try {
				pushCardBranch(f);
				run(f.main, "fetch", "-q", "origin");
				run(f.main, "pack-refs", "--all", "--prune");
				expect(
					existsSync(join(f.main, ".git", "refs/remotes/origin/ott/card")),
				).toBe(false);
				expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
				// Neither shape of the tracking ref survives: the packed entry is gone.
				expect(() =>
					run(f.main, "rev-parse", "refs/remotes/origin/ott/card"),
				).toThrow();
				expect(
					readFileSync(join(f.main, ".git", "packed-refs"), "utf8"),
				).not.toContain("refs/remotes/origin/ott/card");
				expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).toBe(
					"",
				);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		},
		60_000,
	);

	// OTTR-1568 (operator note): the delete's lock wait must be able to succeed —
	// a lock that only ever refuses passes a mutant that drops the wait. A child
	// process releases git's leaf lock ~30 ms in; git's own core.filesRefLockTimeout
	// retry then lands the delete (the root host's hardened delete takes no lock).
	test.skipIf(process.platform === "win32")(
		"the tracking delete succeeds when the ref lock releases inside the window",
		async () => {
			const f = fixture();
			try {
				pushCardBranch(f);
				run(f.main, "fetch", "-q", "origin");
				const lockPath = join(
					f.main,
					".git",
					"refs/remotes/origin/ott/card.lock",
				);
				writeFileSync(lockPath, "");
				const child = Bun.spawn([
					"sh",
					"-c",
					'sleep 0.03; rm "$1"',
					"sh",
					lockPath,
				]);
				expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
				// The delete landed: the tracking ref is gone.
				expect(() =>
					run(f.main, "rev-parse", "refs/remotes/origin/ott/card"),
				).toThrow();
				expect(await child.exited).toBe(0);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		},
		60_000,
	);

	// OTTR-1568 (operator decision): the root host's protected layout holds no
	// packed-refs file, and the supervisor's repair owns one that returns. The
	// tracking delete only looks: a packed-refs file refuses the delete by name,
	// and nothing is deleted. Requires uid 0: where the server is not root the
	// delete takes git's own path (the test above).
	rootTest(
		"the root host's tracking delete refuses a returned packed-refs file by name",
		async () => {
			const f = fixture();
			try {
				pushCardBranch(f);
				run(f.main, "fetch", "-q", "origin");
				run(f.main, "pack-refs", "--all", "--prune");
				const ref = "refs/remotes/origin/ott/card";
				const packedTip = run(f.main, "rev-parse", ref);
				const looseTip = run(f.main, "rev-parse", "refs/heads/main");
				expect(looseTip).not.toBe(packedTip);
				run(f.main, "update-ref", ref, looseTip);
				const packedRefs = join(f.main, ".git", "packed-refs");

				const err = await deleteRemoteBranch(f.main, "ott/card", f.bare);
				expect(err).toContain('"packed-refs" exists');
				// The refusal deleted neither shape.
				expect(run(f.main, "rev-parse", ref)).toBe(looseTip);
				expect(readFileSync(packedRefs, "utf8")).toContain(
					`${packedTip} ${ref}`,
				);

				// Any entry at that name refuses, and nothing opens it.
				rmSync(packedRefs);
				symlinkSync("/nowhere", packedRefs);
				expect(deleteServerRef(f.main, ref)).toContain('"packed-refs" exists');
				expect(existsSync(join(f.main, ".git", ref))).toBe(true);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		},
		60_000,
	);

	test("a second delete of the same branch reports success", async () => {
		const f = fixture();
		try {
			pushCardBranch(f);
			expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
			// GitHub's auto-delete or an earlier pass already removed the ref: the wanted
			// end state, never a failure.
			expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a branch the card does not own (target, source-PR head) is refused", async () => {
		const f = fixture();
		try {
			pushCardBranch(f);
			const target = run(f.main, "rev-parse", "refs/remotes/origin/main");

			const refused = await deleteRemoteBranch(f.main, "main", f.bare, [
				"main",
			]);
			expect(refused).toContain("refusing to delete refs/heads/main");
			const srcHead = await deleteRemoteBranch(f.main, "ott/card", f.bare, [
				"main",
				"ott/card",
			]);
			expect(srcHead).toContain("refusing to delete refs/heads/ott/card");
			// Both branches survived the refusals untouched.
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/main")).toContain(
				target,
			);
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).not.toBe(
				"",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a failed delete returns the redacted error text", async () => {
		const f = fixture();
		try {
			pushCardBranch(f);
			const missing = join(f.dir, "missing-origin.git");
			const err = await deleteRemoteBranch(f.main, "ott/card", missing);
			expect(err).toContain(missing);
			// The branch is still there: the failed delete changed nothing.
			expect(run(f.main, "ls-remote", f.bare, "refs/heads/ott/card")).not.toBe(
				"",
			);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	// OTTR-1545: the delete's tracking-ref removal must delete the planted symref itself,
	// never the ref the turn pointed it at (refs/heads/main).
	test("a planted symref tracking ref cannot take main down", async () => {
		const f = fixture();
		try {
			pushCardBranch(f);
			const mainSha = run(f.main, "rev-parse", "refs/heads/main");
			writeFileSync(
				join(f.main, ".git", "refs", "remotes", "origin", "ott", "card"),
				"ref: refs/heads/main\n",
			);

			expect(await deleteRemoteBranch(f.main, "ott/card", f.bare)).toBeNull();
			// main survived; the planted symref went instead.
			expect(run(f.main, "rev-parse", "refs/heads/main")).toBe(mainSha);
			expect(() =>
				run(f.main, "rev-parse", "refs/remotes/origin/ott/card"),
			).toThrow();
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});

	test("a failed delete with no output reports the exit code, never success", () => {
		// deleteFailureText backs deleteRemoteBranch's failure path: a hung push the
		// runner killed exits non-zero with empty output, and that must stay a failure.
		expect(deleteFailureText("", 143)).toBe("git push exited 143");
		expect(deleteFailureText("", 1)).toBe("git push exited 1");
		const text = deleteFailureText(
			"fatal: https://user:secret@github.com/acme/widget.git denied\n",
			128,
		);
		// Non-empty output passes through, trimmed and credential-redacted.
		expect(text).toContain("fatal:");
		expect(text).not.toContain("secret");
	});
});

// OTTR-763: the cross-project checkout guard's commit metadata: sha, subject, committer
// time and changed files per commit since a base, so the guard can attribute a change
// and exempt the AGENTS.md sync rule's provisioned-copy commits by their file set.
describe("commitMeta (OTTR-763)", () => {
	// Fixtures use their own spawn, never git() under test.
	const run = (cwd: string, ...args: string[]): string => {
		const r = Bun.spawnSync(["git", ...args], {
			cwd,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.toString().trim();
	};

	test("reads sha, subject, committer time and files per commit, oldest first", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-commit-meta-"));
		try {
			run(dir, "init", "-q", "-b", "main");
			const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
			run(dir, ...id, "commit", "-q", "--allow-empty", "-m", "base");
			writeFileSync(join(dir, "a.txt"), "one");
			run(dir, "add", "a.txt");
			run(dir, ...id, "commit", "-q", "-m", "add a");
			writeFileSync(join(dir, "b.txt"), "two");
			run(dir, "add", "b.txt");
			run(dir, ...id, "commit", "-q", "-m", "add b");
			const base = run(dir, "rev-parse", "HEAD~2");

			const meta = await commitMeta(dir, base, "main");
			// git log's own order: newest commit first.
			expect(meta.map((c) => c.subject)).toEqual(["add b", "add a"]);
			expect(meta[0]?.files).toEqual(["b.txt"]);
			expect(meta[1]?.files).toEqual(["a.txt"]);
			expect(meta[0]?.sha).not.toBe("");
			expect(Number.isFinite(meta[0]?.time)).toBe(true);
			// A failed read answers empty and never throws: the guard proves only what it read.
			expect(await commitMeta(dir, "does-not-exist", "main")).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// OTTR-697: worktrunk's wt remove --reap pattern. A process a turn left behind and that
// reparented to init (a leftover dev server) escapes killTree's descendant walk. The reap
// runs before the first removal attempt, not on an errno: a held cwd does not fail rmdir on
// Linux, so EBUSY never names the holder there. Real processes throughout:
// `setsid -f` gives a new session (no controlling tty) and an init parent — the exact
// leftover shape; script(1) gives a pty holder the sweep must spare. The sleeps below poll
// real process state: a spawned process's /proc entry has no promise or event to await,
// so the loops exit on the condition, never on a guessed duration.
describe("removeWorktree reap (OTTR-697)", () => {
	const hasSetsid =
		spawnSync("setsid", ["--version"], { stdio: "ignore" }).status === 0;
	const hasScript =
		spawnSync("script", ["--version"], { stdio: "ignore" }).status === 0;
	const gate = process.platform !== "linux" || !hasSetsid || !hasScript;

	/** A main checkout with one commit; returns it. */
	async function checkout(): Promise<{ main: string }> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		await must(main, "commit", "-q", "--allow-empty", "-m", "init");
		return { main };
	}

	/** True once pid is dead or (Linux) a SIGKILLed zombie; same shape as platform.test.ts. */
	function isGone(pid: number): boolean {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return (
				stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z"
			);
		} catch {
			return true; // vanished between kill(0) and the read
		}
	}

	/** Polls the sweep until it names a holder under root; null after 5s. */
	async function holdersIn(root: string) {
		for (let ms = 0; ms < 5000; ms += 100) {
			const found = platform.processesWithCwdUnder(root);
			if (found.length > 0) return found;
			await Bun.sleep(100);
		}
		return null;
	}

	test.skipIf(gate)(
		"reaps a detached holder before removing the worktree",
		async () => {
			const { main } = await checkout();
			// An unregistered dir, so git's own remove fails and removeBelow does the work.
			const wt = join(main, ".worktrees", "OTTR-697");
			mkdirSync(wt, { recursive: true });
			writeFileSync(join(wt, "file.txt"), "x");
			Bun.spawn(["setsid", "-f", "sleep", "300"], {
				cwd: wt,
				stdio: ["ignore", "ignore", "ignore"],
			});
			const holders = await holdersIn(wt);
			expect(holders).not.toBeNull();
			const failure = new Error("reap log persistence failed");
			await expect(
				removeWorktree({
					mainPath: main,
					worktreePath: wt,
					branch: null,
					log: async () => {
						throw failure;
					},
				}),
			).rejects.toBe(failure);
			expect(existsSync(wt)).toBe(true);
			for (const holder of holders!) expect(isGone(holder.pid)).toBe(false);

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const log: string[] = [];
			const removing = removeWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: null,
				log: async (line) => {
					entered.resolve();
					await release.promise;
					log.push(line);
				},
			});
			try {
				await entered.promise;
				expect(readFileSync(join(wt, "file.txt"), "utf8")).toBe("x");
				for (const holder of holders!) expect(isGone(holder.pid)).toBe(false);
				expect(log).toEqual([]);
			} finally {
				release.resolve();
				await removing;
			}
			expect(existsSync(wt)).toBe(false);
			for (const holder of holders!) {
				expect(isGone(holder.pid)).toBe(true);
				expect(
					log.some(
						(l) => l.includes(String(holder.pid)) && l.includes("sleep"),
					),
				).toBe(true);
			}
		},
		60_000,
	);

	test.skipIf(gate)(
		"holders beside the worktree and holders with a tty survive the sweep",
		async () => {
			const { main } = await checkout();
			const wt = join(main, ".worktrees", "OTTR-697b");
			mkdirSync(wt, { recursive: true });
			writeFileSync(join(wt, "file.txt"), "x");
			const sibling = join(main, ".sibling");
			mkdirSync(sibling, { recursive: true });
			Bun.spawn(["setsid", "-f", "sleep", "300"], {
				cwd: sibling,
				stdio: ["ignore", "ignore", "ignore"],
			});
			// A pty holder inside the worktree: the path matches, the tty guard must spare it.
			const pty = Bun.spawn(["script", "-qec", "sleep 300", "/dev/null"], {
				cwd: wt,
				stdio: ["ignore", "ignore", "ignore"],
			});
			const siblingHolders = await holdersIn(sibling);
			expect(siblingHolders).not.toBeNull();
			const log: string[] = [];
			await removeWorktree({
				mainPath: main,
				worktreePath: wt,
				branch: null,
				log: (line) => {
					log.push(line);
				},
			});
			expect(existsSync(wt)).toBe(false);
			expect(log.some((l) => l.startsWith("reap:"))).toBe(false);
			for (const holder of siblingHolders!)
				expect(isGone(holder.pid)).toBe(false);
			expect(isGone(pty.pid)).toBe(false);
			// Cleanup the survivors with the platform's own killer, as platform.test.ts does.
			for (const holder of siblingHolders!) platform.killTree(holder.pid);
			platform.killTree(pty.pid);
		},
		60_000,
	);
});

/** A real git repo doubles as the worktree: git status and ls-files answer for any checkout. */
function saveFixture(): { wt: string; saveDir: string; dataRoot: string } {
	const root = mkdtempSync(join(tmpdir(), "ott-save-done-"));
	const wt = join(root, "wt");
	const id = ["-c", "user.name=ott", "-c", "user.email=ott@example.invalid"];
	const mustGit = (...args: string[]): void => {
		const r = Bun.spawnSync([gitExe(), ...id, ...args], {
			cwd: wt,
			env: fixtureGitEnv(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0)
			throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
	};
	mkdirSync(wt, { recursive: true });
	mustGit("init", "-q", "-b", "main");
	writeFileSync(join(wt, "tracked.txt"), "committed\n");
	mustGit("add", ".");
	mustGit("commit", "-q", "-m", "a");
	const dataRoot = join(root, "store");
	mkdirSync(dataRoot, { recursive: true });
	return { wt, saveDir: join(dataRoot, "quarantine", "t1"), dataRoot };
}

describe("saveDoneFiles (OTTR-826 P2)", () => {
	test("moves nested untracked files and copies tracked-modified content in place", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		writeFileSync(join(wt, "tracked.txt"), "modified\n");
		mkdirSync(join(wt, "a"), { recursive: true });
		writeFileSync(join(wt, "a", "b.txt"), "nested\n");

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.moved).toEqual(["a/b.txt"]);
		expect(r.copied).toEqual(["tracked.txt"]);
		expect(r.tooLarge).toEqual([]);
		// The untracked file moved; the tracked file was copied, never moved.
		expect(existsSync(join(wt, "a", "b.txt"))).toBe(false);
		expect(readFileSync(join(saveDir, "a", "b.txt"), "utf8")).toBe("nested\n");
		expect(readFileSync(join(wt, "tracked.txt"), "utf8")).toBe("modified\n");
		expect(readFileSync(join(saveDir, "tracked.txt"), "utf8")).toBe(
			"modified\n",
		);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("moves an untracked symlink as a link", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		symlinkSync("tracked.txt", join(wt, "link"));

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.moved).toEqual(["link"]);
		const at = lstatSync(join(saveDir, "link"));
		expect(at.isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(saveDir, "link"))).toBe("tracked.txt");
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("keeps an oversize file out of the save and lists it in tooLarge", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		writeFileSync(join(wt, "big.bin"), "x".repeat(100));

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 8);

		expect(r.tooLarge).toEqual(["big.bin"]);
		expect(r.moved).toEqual([]);
		expect(existsSync(join(saveDir, "big.bin"))).toBe(false);
		expect(existsSync(join(wt, "big.bin"))).toBe(true);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("returns empty when the worktree directory is gone", async () => {
		// A merged card keeps its worktree path after the directory is gone: saving
		// must answer empty instead of logging a false failure.
		const r = await saveDoneFiles(
			"/nonexistent-ottr-826-wt",
			"/nonexistent-ottr-826-save",
			"/nonexistent-ottr-826-store",
			1024,
		);
		expect(r).toEqual({ moved: [], copied: [], tooLarge: [], failed: [] });
	});

	test("moves an untracked nested repository whole and keeps saving after it", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		// git lists a nested repository as "clone/" — an entry that is not a regular
		// file. Moving it must not stop the entries that sort after it.
		mkdirSync(join(wt, "clone"));
		const init = Bun.spawnSync([gitExe(), "init", "-q", "clone"], {
			cwd: wt,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(init.exitCode).toBe(0);
		writeFileSync(join(wt, "zzz.txt"), "after\n");

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.moved).toContain("clone/");
		expect(r.moved).toContain("zzz.txt");
		expect(existsSync(join(saveDir, "clone"))).toBe(true);
		expect(readFileSync(join(saveDir, "zzz.txt"), "utf8")).toBe("after\n");
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("names an unmovable entry and keeps saving the entries after it", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		writeFileSync(join(wt, "aaa-conflict.txt"), "x\n");
		writeFileSync(join(wt, "zzz.txt"), "after\n");
		// A directory already sitting at the destination makes the move fail (rename
		// cannot replace a directory with a file), the same failure EXDEV's copy path
		// produces for a directory crossing mount points in compose.
		mkdirSync(join(saveDir, "aaa-conflict.txt"), { recursive: true });

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.failed).toHaveLength(1);
		expect(r.failed[0]!.path).toBe("aaa-conflict.txt");
		expect(r.failed[0]!.reason).not.toBe("");
		expect(r.moved).toContain("zzz.txt");
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("skips a tracked submodule gitlink and keeps copying after it", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		const id = ["-c", "user.name=ott", "-c", "user.email=ott@example.invalid"];
		const git = (cwd: string, args: string[]): void => {
			const run = Bun.spawnSync([gitExe(), ...id, ...args], {
				cwd,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(run.exitCode).toBe(0);
		};
		// A real submodule: once the submodule's HEAD moves past the recorded
		// gitlink, status answers " M sub" and the entry is a directory, not a
		// regular file. The save must skip it and still copy what sorts after it.
		mkdirSync(join(wt, "child"));
		git(join(wt, "child"), ["init", "-q", "-b", "main"]);
		writeFileSync(join(wt, "child", "c.txt"), "c\n");
		git(join(wt, "child"), ["add", "c.txt"]);
		git(join(wt, "child"), ["commit", "-qm", "c1"]);
		git(wt, [
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"./child",
			"sub",
		]);
		git(wt, ["commit", "-qm", "sub"]);
		// Advance the submodule CHECKOUT (wt/sub), not the upstream ./child: its HEAD
		// then differs from the recorded gitlink, so status answers " M sub".
		writeFileSync(join(wt, "sub", "c2.txt"), "c2\n");
		git(join(wt, "sub"), ["add", "c2.txt"]);
		git(join(wt, "sub"), ["commit", "-qm", "c2"]);
		// Precondition: without the " M sub" row this test exercises nothing.
		const st = Bun.spawnSync(
			[gitExe(), "status", "--porcelain", "-z", "--untracked-files=no"],
			{
				cwd: wt,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(st.exitCode).toBe(0);
		expect(
			st.stdout
				.toString()
				.split("\0")
				.filter((row) => row !== ""),
		).toContain(" M sub");
		writeFileSync(join(wt, "tracked.txt"), "modified\n");
		writeFileSync(join(wt, "zz-mod.txt"), "zz\n");
		git(wt, ["add", "zz-mod.txt"]);

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.copied).toContain("tracked.txt");
		expect(r.copied).toContain("zz-mod.txt");
		expect(r.copied).not.toContain("sub");
		expect(r.failed).toEqual([]);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("skips a tracked file that vanished between status and the save", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		// Staged add, then deleted from the worktree: status answers "AD", the read is null.
		writeFileSync(join(wt, "gone.txt"), "soon\n");
		const id = ["-c", "user.name=ott", "-c", "user.email=ott@example.invalid"];
		const add = Bun.spawnSync([gitExe(), ...id, "add", "gone.txt"], {
			cwd: wt,
			env: fixtureGitEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(add.exitCode).toBe(0);
		rmSync(join(wt, "gone.txt"));

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		expect(r.copied).toEqual([]);
		expect(r.moved).toEqual([]);
		expect(r.tooLarge).toEqual([]);
		expect(existsSync(join(saveDir, "gone.txt"))).toBe(false);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	});

	test("never runs a planted filter.<d>.clean while reading tracked changes", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		// A work turn can write the shared gitdir (R5-1): repo-local config defines the
		// driver and $GIT_DIR/info/attributes picks it, so plain git status runs the
		// planted command in the board server while it hashes a dirty file. The marker
		// and script live outside the worktree, so saveDoneFiles cannot move them.
		const marker = join(wt, "..", "planted.clean");
		const script = join(wt, "..", "clean.sh");
		writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
		chmodSync(script, 0o755);
		const config = (...args: string[]): void => {
			const run = Bun.spawnSync([gitExe(), ...args], {
				cwd: wt,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
			});
			if (run.exitCode !== 0)
				throw new Error(
					`git ${args.join(" ")} failed: ${run.stderr.toString()}`,
				);
		};
		config("config", "filter.evil.clean", script);
		writeFileSync(join(wt, ".git", "info", "attributes"), "* filter=evil\n");
		// The dirty tracked file forces status to run the clean filter over its content.
		// The edit keeps the committed byte size: a size change alone decides "modified"
		// without a content re-hash, so the planted clean would never run.
		writeFileSync(join(wt, "tracked.txt"), "no longer\n");
		// Control: the plant is live under plain git.
		config("status", "--porcelain", "--untracked-files=no");
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		// The save still read the dirty file, but the planted clean never ran.
		expect(r.copied).toEqual(["tracked.txt"]);
		expect(existsSync(marker)).toBe(false);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	}, 30_000);

	test("never runs a planted filter.<d>.clean on an unborn HEAD either", async () => {
		const { wt, saveDir, dataRoot } = saveFixture();
		// checkout --orphan (or a hand-written HEAD ref) leaves HEAD unborn while the
		// index keeps every staged entry, so status still hashes dirty files there.
		// Sealing cannot depend on HEAD resolving: the work turn controls that state.
		const marker = join(wt, "..", "planted.clean");
		const script = join(wt, "..", "clean.sh");
		writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
		chmodSync(script, 0o755);
		const config = (...args: string[]): void => {
			const run = Bun.spawnSync([gitExe(), ...args], {
				cwd: wt,
				env: fixtureGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
			});
			if (run.exitCode !== 0)
				throw new Error(
					`git ${args.join(" ")} failed: ${run.stderr.toString()}`,
				);
		};
		config("checkout", "--orphan", "planted");
		config("config", "filter.evil.clean", script);
		writeFileSync(join(wt, ".git", "info", "attributes"), "* filter=evil\n");
		// Same byte size as the staged text: only a content re-hash runs the filter.
		writeFileSync(join(wt, "tracked.txt"), "no longer\n");
		// Control: the plant is live under plain git on the unborn branch.
		config("status", "--porcelain", "--untracked-files=no");
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);

		const r = await saveDoneFiles(wt, saveDir, dataRoot, 1024 * 1024);

		// The staged-dirty file still saves with its worktree content.
		expect(r.copied).toEqual(["tracked.txt"]);
		expect(readFileSync(join(saveDir, "tracked.txt"), "utf8")).toBe(
			"no longer\n",
		);
		expect(existsSync(marker)).toBe(false);
		rmSync(join(wt, ".."), { recursive: true, force: true });
	}, 30_000);
});

describe("git() ambient env (OTTR-1162)", () => {
	test("rev-parse reads the cwd repo even with GIT_DIR exported", async () => {
		const checkout = mkdtempSync(join(tmpdir(), "ott-gitenv-strip-"));
		try {
			await must(checkout, "init", "-q", "-b", "main");
			await must(checkout, "commit", "-q", "--allow-empty", "-m", "init");
			const previous = process.env.GIT_DIR;
			process.env.GIT_DIR = join(checkout, "no-such-gitdir");
			try {
				// Without the strip, rev-parse reads the exported GIT_DIR (a dead gitdir) and
				// fails; with it, the call reads the repo the cwd names.
				const r = await git(["rev-parse", "--absolute-git-dir"], checkout);
				expect(r.code).toBe(0);
				expect(r.stdout.trim()).toBe(
					await must(checkout, "rev-parse", "--absolute-git-dir"),
				);
			} finally {
				if (previous === undefined) delete process.env.GIT_DIR;
				else process.env.GIT_DIR = previous;
			}
		} finally {
			rmSync(checkout, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

describe("layout owner after the board's root git (OTTR-1485)", () => {
	/** A protected main checkout at <ws>/<project> cloned from a local origin, with the
	 * project registered for restoreLayoutOwners. */
	async function fixture(project: string) {
		const ws = mkdtempSync(join(tmpdir(), "ottr-1485-"));
		const origin = join(ws, "origin");
		mkdirSync(origin);
		await must(origin, "init", "-q", "-b", "main");
		await must(origin, "commit", "--allow-empty", "-q", "-m", "a");
		const main = join(ws, project);
		await must(ws, "clone", "-q", origin, main);
		const ids = projectTurnUid(project);
		protectMainCheckout(main, ids);
		expect(layoutOwnerDrift(main, ids)).toEqual([]);
		setLayoutOwnerProjects(() => [{ name: project, path: main }]);
		return { ws, origin, main, ids };
	}
	const uidOf = (p: string) => statSync(p).uid;

	rootTest(
		"the target fetch leaves refs/remotes/origin/main with the layout owner",
		async () => {
			const f = await fixture("lo-fetch");
			try {
				// Control: the same fetch with no registered project leaves root-owned drift.
				setLayoutOwnerProjects(() => []);
				await must(f.origin, "commit", "--allow-empty", "-q", "-m", "b");
				await resolveTarget(f.main, true, f.origin);
				expect(layoutOwnerDrift(f.main, f.ids).length).toBeGreaterThan(0);
				fixLayoutOwners(f.main, f.ids);
				setLayoutOwnerProjects(() => [{ name: "lo-fetch", path: f.main }]);
				await must(f.origin, "commit", "--allow-empty", "-q", "-m", "c");
				const r = await resolveTarget(f.main, true, f.origin);
				expect(r.warning).toBeNull();
				expect(
					uidOf(join(f.main, ".git", "refs", "remotes", "origin", "main")),
				).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"a retro card's worktree creation leaves its branch ref and index with the layout owner",
		async () => {
			const f = await fixture("lo-retro");
			try {
				const branch = "ott/lo-1-retro-retro-of-a-card";
				const wt = join(f.main, ".worktrees", "LO-1-retro");
				await createWorktree({
					mainPath: f.main,
					worktreePath: wt,
					branch,
					base: "main",
					copyExtra: [],
					log: () => {},
				});
				expect(uidOf(join(f.main, ".git", "refs", "heads", branch))).toBe(
					f.ids.uid,
				);
				expect(
					uidOf(join(f.main, ".git", "worktrees", "LO-1-retro", "index")),
				).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"checkoutFresh's sealed install leaves its index with the layout owner",
		async () => {
			const f = await fixture("lo-fresh");
			try {
				writeFileSync(join(f.main, "seed.txt"), "seed\n");
				await must(f.main, "add", ".");
				await must(f.main, "commit", "-q", "-m", "seed");
				const wt = join(f.main, ".worktrees", "LO-4");
				await createWorktree({
					mainPath: f.main,
					worktreePath: wt,
					branch: "ott/lo-4-fresh",
					base: "main",
					copyExtra: [],
					log: () => {},
				});
				const entry = join(f.main, ".git", "worktrees", "LO-4");
				// The tracked file's stat data changes per reset, so the stub's install
				// really runs instead of skipping on an identical index.
				writeFileSync(join(wt, "seed.txt"), "dirty\n");
				await checkoutFresh(wt, gitAnchor(f.main, wt));
				expect(uidOf(join(entry, "index"))).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"the delta start's sealed checkout leaves its index and HEAD with the layout owner",
		async () => {
			const f = await fixture("lo-detach");
			try {
				writeFileSync(join(f.main, "seed.txt"), "seed\n");
				await must(f.main, "add", ".");
				await must(f.main, "commit", "-q", "-m", "seed");
				const wt = join(f.main, ".worktrees", "LO-5");
				await createWorktree({
					mainPath: f.main,
					worktreePath: wt,
					branch: "ott/lo-5-detach",
					base: "main",
					copyExtra: [],
					log: () => {},
				});
				const entry = join(f.main, ".git", "worktrees", "LO-5");
				writeFileSync(join(wt, "seed.txt"), "dirty\n");
				const sha = await must(f.main, "rev-parse", "main");
				const r = await checkoutWorktreeDetached(
					wt,
					sha,
					gitAnchor(f.main, wt),
				);
				expect(r.code).toBe(0);
				expect(uidOf(join(entry, "index"))).toBe(f.ids.uid);
				expect(uidOf(join(entry, "HEAD"))).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"the push settle's sealed reset leaves its index with the layout owner",
		async () => {
			const f = await fixture("lo-sync");
			try {
				writeFileSync(join(f.main, "seed.txt"), "seed\n");
				await must(f.main, "add", ".");
				await must(f.main, "commit", "-q", "-m", "seed");
				const wt = join(f.main, ".worktrees", "LO-6");
				await createWorktree({
					mainPath: f.main,
					worktreePath: wt,
					branch: "ott/lo-6-sync",
					base: "main",
					copyExtra: [],
					log: () => {},
				});
				const entry = join(f.main, ".git", "worktrees", "LO-6");
				// A card commit moves the index away from main, then the settle's reset
				// brings it back: the install runs, and the restore must follow it.
				writeFileSync(join(wt, "seed.txt"), "card work\n");
				await must(
					wt,
					"-c",
					`safe.directory=${wt}`,
					"commit",
					"-q",
					"-a",
					"-m",
					"card work",
				);
				const mainSha = await must(f.main, "rev-parse", "main");
				await syncWorktreeTo(wt, mainSha, gitAnchor(f.main, wt));
				expect(uidOf(join(entry, "index"))).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"a release worktree's detached checkout leaves its index with the layout owner",
		async () => {
			const f = await fixture("lo-release");
			try {
				const wt = join(f.main, ".worktrees", "LO-2");
				await createWorktree({
					mainPath: f.main,
					worktreePath: wt,
					branch: "ott/lo-2-release",
					base: "main",
					copyExtra: [],
					log: () => {},
				});
				const index = join(f.main, ".git", "worktrees", "LO-2", "index");
				// The release prep's checkout (turn.ts, release worktree) rewrites the index.
				chownSync(index, 0, 0);
				const sha = await must(f.main, "rev-parse", "main");
				const co = await git(["checkout", "--detach", sha], wt);
				expect(co.code).toBe(0);
				expect(uidOf(index)).toBe(f.ids.uid);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"a ref written outside the git helper (the VM push's receive-pack) is restored by restoreLayoutOwners",
		async () => {
			const f = await fixture("lo-push");
			try {
				const sha = await must(f.main, "rev-parse", "main");
				// Raw root git, like the http-backend the VM push runs.
				await must(f.main, "update-ref", "refs/heads/ott/lo-3-card", sha);
				expect(layoutOwnerDrift(f.main, f.ids).length).toBeGreaterThan(0);
				restoreLayoutOwners(join(f.main, ".git"));
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);

	rootTest(
		"a tag list runs no owner restore, and a new tag does",
		async () => {
			const f = await fixture("lo-tags");
			try {
				const sha = await must(f.main, "rev-parse", "main");
				await must(f.main, "update-ref", "refs/heads/ott/lo-5-card", sha);
				const drift = layoutOwnerDrift(f.main, f.ids);
				expect(drift.length).toBeGreaterThan(0);
				const list = await git(
					["tag", "--list", "v*", "--merged", "main"],
					f.main,
				);
				expect(list.code).toBe(0);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual(drift);
				expect((await git(["tag", "v1.0.0", sha], f.main)).code).toBe(0);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			} finally {
				setLayoutOwnerProjects(() => []);
				rmSync(f.ws, { recursive: true, force: true, maxRetries: 5 });
			}
		},
		60_000,
	);
});

// OTTR-1571: the board's root git ref writes refuse a turn-planted reflog
// path. git appends a ref update's reflog with O_APPEND|O_CREAT and follows
// symlinks, so a planted symlink at `.git/logs/...` redirects the append to
// the link target at any path root can write. The guard walks the log path
// O_NOFOLLOW per component and refuses; the victim file keeps its bytes and
// its owner. The limit is stated in the guard's doc comment: the walk is
// check-then-use against a live turn of the same uid.
describe("reflog guard (OTTR-1571)", () => {
	function sink(
		dir: string,
		name: string,
	): { file: string; before: Buffer; owner: number } {
		const file = join(dir, name);
		writeFileSync(file, "sentinel\n");
		return { file, before: readFileSync(file), owner: lstatSync(file).uid };
	}

	/** Replaces `rel` in main's git dir with a symlink to the sink file, and
	 * returns the restore (the real log file's bytes, when it existed). */
	function plant(main: string, rel: string, target: string): () => void {
		const abs = join(main, rel);
		mkdirSync(dirname(abs), { recursive: true });
		const real = existsSync(abs) ? readFileSync(abs) : null;
		rmSync(abs, { force: true });
		symlinkSync(target, abs);
		return () => {
			rmSync(abs, { force: true });
			if (real !== null) writeFileSync(abs, real);
		};
	}

	async function checkout(): Promise<{ main: string; base: string }> {
		const main = repo();
		await must(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "base.txt"), "b");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "init");
		return { main, base: (await must(main, "rev-parse", "HEAD")).trim() };
	}

	const refGuardOn =
		process.platform === "linux" && existsSync("/proc/self/fd");

	test("the guard walk: absent, regular file and dir pass; symlink, fifo, hard link refuse", () => {
		expect(refGuardOn).toBe(true);
		const main = repo();
		mkdirSync(join(main, ".git", "logs", "refs", "heads", "ott"), {
			recursive: true,
		});
		const outside = repo();
		const victim = sink(outside, "victim.log").file;

		// Absent chain: git creates what it needs itself.
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/nope"]),
		).toBeNull();
		// Regular file at the leaf passes; a directory too.
		writeFileSync(
			join(main, ".git", "logs", "refs", "heads", "ott", "c"),
			"x\n",
		);
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/c"]),
		).toBeNull();
		mkdirSync(join(main, ".git", "logs", "refs", "heads", "ott", "d"));
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/d"]),
		).toBeNull();
		// Symlink at the leaf, dangling symlink, symlink mid-chain.
		symlinkSync(
			victim,
			join(main, ".git", "logs", "refs", "heads", "ott", "a"),
		);
		const leaf = ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/a"]);
		expect(leaf).toContain("planted symlink");
		expect(leaf).toContain(".git/logs/refs/heads/ott/a");
		symlinkSync(
			join(tmpdir(), "gone-1571"),
			join(main, ".git", "logs", "refs", "heads", "ott", "b"),
		);
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/b"]),
		).toContain("planted symlink");
		symlinkSync(victim, join(main, ".git", "logs", "refs", "heads", "lnk"));
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/lnk/a"]),
		).toContain("planted entry");
		// A hard-linked leaf: the turn keeps the second name alive outside
		// the repo and writes the target through it after the check.
		const linkSrc = join(main, ".git", "logs", "refs", "heads", "ott", "src");
		writeFileSync(linkSrc, "x\n");
		const hardDst = join(main, ".git", "logs", "refs", "heads", "ott", "hard");
		Bun.spawnSync(["ln", linkSrc, hardDst]);
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/hard"]),
		).toContain("hard-linked");
		// A FIFO at the leaf: root's O_APPEND would hang on it.
		Bun.spawnSync([
			"mkfifo",
			join(main, ".git", "logs", "refs", "heads", "ott", "f"),
		]);
		expect(
			ensureReflogPathsSafe(main, [".git/logs/refs/heads/ott/f"]),
		).toContain("non-file");
		// A rel outside the gitdir refuses.
		expect(ensureReflogPathsSafe(main, ["etc/passwd"])).toContain(
			"not a gitdir-relative path",
		);
	}, 60_000);

	test("the unguarded fallback runs the write (the sink, reproduced)", async () => {
		const { main } = await checkout();
		setRefGuarded(false);
		try {
			// The content differs from the committed base so the branch write —
			// and with it the reflog append through the plant — runs.
			writeFileSync(join(main, "AGENTS.md"), "rules v2");
			const r = await commitFileOnBranch(
				main,
				"AGENTS.md",
				"main",
				"ott/rules",
				{
					add: "docs: add",
					update: "docs: update",
				},
			);
			expect(r).toEqual({ kind: "committed", sha: expect.any(String) });
			// The write ran: the branch moved to the new commit. (The append
			// itself through the plant is measured in the task's probe; the
			// guarded case's victim invariant is asserted in the tests above.)
			expect(
				(
					await git(["rev-parse", "--verify", "refs/heads/ott/rules"], main)
				).stdout.trim(),
			).toBe((r as { sha: string }).sha);
		} finally {
			setRefGuarded(refGuardOn);
		}
	}, 60_000);

	test("commitFileOnBranch refuses a planted card reflog; the victim keeps its bytes and owner", async () => {
		const { main } = await checkout();
		const outside = sink(repo(), "outside.log");
		const restore = plant(main, ".git/logs/refs/heads/ott/rules", outside.file);
		try {
			writeFileSync(join(main, "AGENTS.md"), "rules v1");
			await expect(
				commitFileOnBranch(main, "AGENTS.md", "main", "ott/rules", {
					add: "docs: add",
					update: "docs: update",
				}),
			).rejects.toThrow(
				/planted symlink at "\.git\/logs\/refs\/heads\/ott\/rules"/,
			);
			expect(readFileSync(outside.file).equals(outside.before)).toBe(true);
			expect(lstatSync(outside.file).uid).toBe(outside.owner);
			// The branch was never written.
			expect(
				(
					await git(
						["rev-parse", "--verify", "--quiet", "refs/heads/ott/rules"],
						main,
					)
				).code,
			).not.toBe(0);
		} finally {
			restore();
		}
	}, 60_000);

	test("createWorktree refuses a planted branch log on the fresh -b create", async () => {
		const { main } = await checkout();
		const outside = sink(repo(), "outside.log");
		const wt = join(main, ".worktrees", "OTTR-1571");
		const restore = plant(
			main,
			".git/logs/refs/heads/ott/guard-test",
			outside.file,
		);
		try {
			await expect(
				createWorktree({
					mainPath: main,
					worktreePath: wt,
					branch: "ott/guard-test",
					base: (await must(main, "rev-parse", "HEAD")).trim(),
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(
				/planted symlink at "\.git\/logs\/refs\/heads\/ott\/guard-test"/,
			);
			expect(existsSync(wt)).toBe(false);
			expect(readFileSync(outside.file).equals(outside.before)).toBe(true);
			expect(lstatSync(outside.file).uid).toBe(outside.owner);
		} finally {
			restore();
		}
	}, 60_000);

	test("removeWorktree skips the planted delete and logs it; the victim keeps its bytes and owner", async () => {
		const { main } = await checkout();
		const wt = join(main, ".worktrees", "OTTR-1571");
		const branch = "ott/guard-rm";
		await must(main, "worktree", "add", "-q", "-b", branch, wt);
		const outside = sink(repo(), "outside.log");
		const restore = plant(main, `.git/logs/refs/heads/${branch}`, outside.file);
		const logged: string[] = [];
		try {
			await removeWorktree({
				mainPath: main,
				worktreePath: wt,
				branch,
				log: (line) => {
					logged.push(line);
				},
			});
			// The worktree itself is gone; the delete was skipped.
			expect(existsSync(wt)).toBe(false);
			expect(logged.join("\n")).toContain("branch delete skipped");
			// Measured (git 2.47.3): the branch survives a skipped delete.
			expect(
				(await must(main, "rev-parse", "--verify", branch)).trim(),
			).not.toBe("");
			expect(readFileSync(outside.file).equals(outside.before)).toBe(true);
			expect(lstatSync(outside.file).uid).toBe(outside.owner);
		} finally {
			restore();
		}
	}, 60_000);

	test("removeWorktree deletes the branch when no log path is planted (control)", async () => {
		const { main } = await checkout();
		const wt = join(main, ".worktrees", "OTTR-1571c");
		const branch = "ott/guard-rm-control";
		await must(main, "worktree", "add", "-q", "-b", branch, wt);
		await removeWorktree({
			mainPath: main,
			worktreePath: wt,
			branch,
		});
		expect(existsSync(wt)).toBe(false);
		expect(
			(
				await git(
					["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
					main,
				)
			).code,
		).not.toBe(0);
	}, 60_000);

	test("serverFastForward's ff path refuses a planted logs/HEAD; the victim keeps its bytes and owner", async () => {
		const root = mkdtempSync(join(tmpdir(), "ott-1571-ff-"));
		const origin = join(root, "origin.git");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		const main = join(root, "main");
		await must(root, "init", "-q", "-b", "main", main);
		writeFileSync(join(main, "f.txt"), "one\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "one");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		// The card's commit, one ahead of main, on a card worktree.
		const wt = join(main, ".worktrees", "card");
		await must(main, "worktree", "add", "-q", "-b", "ott/card", wt);
		writeFileSync(join(wt, "two.txt"), "two\n");
		await must(wt, "add", ".");
		await must(wt, "commit", "-q", "-m", "two");
		const head = (await must(wt, "rev-parse", "HEAD")).trim();
		const outside = sink(repo(), "outside.log");
		const restore = plant(main, ".git/logs/HEAD", outside.file);
		try {
			const r = await serverMergePush(
				main,
				wt,
				"main",
				"ott/card",
				undefined,
				origin,
				true,
			);
			if (r.status !== "failed")
				throw new Error(`unexpected status: ${JSON.stringify(r)}`);
			expect(r.status).toBe("failed");
			expect(r.error).toContain('planted symlink at ".git/logs/HEAD"');
			expect(readFileSync(outside.file).equals(outside.before)).toBe(true);
			expect(lstatSync(outside.file).uid).toBe(outside.owner);
			// The target never moved.
			expect(
				(await must(main, "rev-parse", "refs/heads/main")).trim(),
			).not.toBe(head);
		} finally {
			restore();
			await must(main, "worktree", "remove", "--force", wt);
		}
	}, 60_000);

	test("the tracking-reflog and worktree-log plants stay untouched by the board's flows", async () => {
		const root = mkdtempSync(join(tmpdir(), "ott-1571-tr-"));
		const origin = join(root, "origin.git");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		const main = join(root, "main");
		await must(root, "init", "-q", "-b", "main", main);
		writeFileSync(join(main, "f.txt"), "one\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "one");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		const outside = sink(repo(), "outside.log");
		const trackRestore = plant(
			main,
			".git/logs/refs/remotes/origin/main",
			outside.file,
		);
		const logRestore = plant(main, ".git/logs/HEAD", outside.file);
		try {
			// The board's tracked writes: the target fetch (staged, the copy
			// through the hardened writer) and the tracking delete.
			await fetchOriginBranch(main, "main", origin);
			await deleteRemoteBranch(main, "main", origin);
			expect(readFileSync(outside.file).equals(outside.before)).toBe(true);
			expect(lstatSync(outside.file).uid).toBe(outside.owner);
		} finally {
			trackRestore();
			logRestore();
		}
	}, 60_000);

	test("the turn's flows stay as at base: stash push/pop, checkout -b, commit", () => {
		const main = repo();
		const git = (...args: string[]) => {
			const r = Bun.spawnSync([gitExe(), "-C", main, ...args], {
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
			});
			if (r.exitCode !== 0)
				throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
			return r.stdout.toString();
		};
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@t");
		git("config", "user.name", "t");
		writeFileSync(join(main, "f.txt"), "one\n");
		git("add", ".");
		git("commit", "-m", "one", "--no-gpg-sign");
		git("checkout", "-q", "-b", "ott/c1");
		writeFileSync(join(main, "g.txt"), "staged\n");
		git("add", "g.txt");
		expect(git("stash", "push", "-m", "s1")).toContain(
			"Saved working directory",
		);
		expect(git("stash", "list")).toContain("s1");
		expect(git("stash", "pop")).toContain("g.txt");
		writeFileSync(join(main, "h.txt"), "h\n");
		git("add", "h.txt");
		expect(git("commit", "-m", "h", "--no-gpg-sign")).not.toBe("");
		git("checkout", "-q", "-b", "ott/c2");
		expect(git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("ott/c2");
	}, 60_000);
});

/** One main repo (two commits) and its linked card worktree at the first commit. */
async function anchored(): Promise<{
	main: string;
	wt: string;
	admin: string;
	base: string;
	late: string;
	anchor: GitAnchor;
}> {
	const main = repo();
	await must(main, "init", "-q", "-b", "main");
	writeFileSync(join(main, "a.txt"), "one\n");
	await must(main, "add", ".");
	await must(main, "commit", "-q", "-m", "one");
	const base = await must(main, "rev-parse", "HEAD");
	writeFileSync(join(main, "a.txt"), "two\n");
	await must(main, "commit", "-q", "-a", "-m", "two");
	const late = await must(main, "rev-parse", "HEAD");
	const wt = mkdtempSync(join(tmpdir(), "ott-1586-"));
	repos.push(wt);
	await must(main, "worktree", "add", "-q", wt, "-b", "card", base);
	// The real spelling: git writes realpaths, and hosts may reach the fixture
	// through a symlinked component (macOS /var), so the expected bytes and the
	// returned derived pair both name the real path.
	const admin = realpathSync(join(main, ".git", "worktrees", basename(wt)));
	return {
		main,
		wt,
		admin,
		base,
		late,
		anchor: gitAnchor(main, wt),
	};
}

// OTTR-1586: the sealed writers derive the worktree's git admin entry from the board's own
// state (gitAnchor) and refuse any pointer chain a turn planted: the .git pointer file, the
// admin entry's commondir and its gitdir back-pointer must hold exactly the bytes git
// writes, and the derived entry is used without re-reading the pointer.
describe("anchored sealed writers (OTTR-1586)", () => {
	test("refuses a .git pointer at the main checkout's git dir; the main checkout keeps its bytes", async () => {
		const { main, wt, late, anchor } = await anchored();
		// The release-review attack: the turn points its worktree at the main checkout's
		// git dir, so the board's checkout would move the main checkout as root.
		writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git")}\n`);
		const mainHead = readFileSync(join(main, ".git", "HEAD"));
		const mainIndex = readFileSync(join(main, ".git", "index"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("git pointer chain is unsafe");
		// Nothing wrote to the main checkout: the refusal ran before the checkout.
		expect(readFileSync(join(main, ".git", "HEAD")).equals(mainHead)).toBe(
			true,
		);
		expect(readFileSync(join(main, ".git", "index")).equals(mainIndex)).toBe(
			true,
		);
		// The worktree's own files are untouched too.
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("one\n");
	}, 60_000);

	test("refuses a .git pointer at another card's admin entry", async () => {
		const { main, wt, base, late, anchor } = await anchored();
		const otherWt = join(main, "wt2");
		await must(main, "worktree", "add", "-q", otherWt, "-b", "card2", base);
		writeFileSync(
			join(wt, ".git"),
			`gitdir: ${join(main, ".git", "worktrees", "wt2")}\n`,
		);
		const otherHead = readFileSync(
			join(main, ".git", "worktrees", "wt2", "HEAD"),
		);

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("does not hold exactly");
		// The other card's admin entry is untouched.
		expect(
			readFileSync(join(main, ".git", "worktrees", "wt2", "HEAD")).equals(
				otherHead,
			),
		).toBe(true);
	}, 60_000);

	test("refuses a planted commondir in the admin entry", async () => {
		const { wt, admin, late, anchor } = await anchored();
		writeFileSync(join(admin, "commondir"), "../../elsewhere\n");

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("commondir");
	}, 60_000);

	test("refuses a .git that is a symlink", async () => {
		const { main, wt, late, anchor } = await anchored();
		rmSync(join(wt, ".git"));
		symlinkSync(join(main, ".git"), join(wt, ".git"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("does not hold exactly");
	}, 60_000);

	test("refuses a planted gitdir back-pointer in the admin entry", async () => {
		const { main, wt, admin, late, anchor } = await anchored();
		// A real absolute path that names the repository's git dir, not this checkout.
		writeFileSync(join(admin, "gitdir"), `${join(main, ".git")}\n`);

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("does not hold exactly");
	}, 60_000);

	test("refuses an admin index that is a symlink into another repository", async () => {
		const { wt, admin, late, anchor } = await anchored();
		// OTTR-1603: the victim is another repository's index. The sealed writers pass
		// the admin index to git as GIT_INDEX_FILE, so a planted link there takes the
		// board's write outside the card's admin entry.
		const victim = repo();
		await must(victim, "init", "-q", "-b", "main");
		writeFileSync(join(victim, "v.txt"), "one\n");
		await must(victim, "add", ".");
		await must(victim, "commit", "-q", "-m", "one");
		const target = join(victim, ".git", "index");
		const ino = lstatSync(target).ino;
		const bytes = readFileSync(target);
		rmSync(join(admin, "index"));
		symlinkSync(target, join(admin, "index"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("its index is not absent");
		// The victim's index keeps its inode and its bytes.
		expect(lstatSync(target).ino).toBe(ino);
		expect(readFileSync(target).equals(bytes)).toBe(true);
	}, 60_000);

	test("refuses an admin index that is a symlink at the main checkout's index", async () => {
		const { main, wt, admin, late, anchor } = await anchored();
		// The review's own repro: the link points at the main checkout's index, whose
		// object store this repository shares, so the reset's write would land there.
		const target = join(main, ".git", "index");
		const ino = lstatSync(target).ino;
		const bytes = readFileSync(target);
		rmSync(join(admin, "index"));
		symlinkSync(target, join(admin, "index"));

		await expect(syncWorktreeTo(wt, late, anchor)).rejects.toThrow(
			"its index is not absent",
		);
		expect(lstatSync(target).ino).toBe(ino);
		expect(readFileSync(target).equals(bytes)).toBe(true);
	}, 60_000);

	test("refuses an admin index that is a hard link into another repository", async () => {
		const { wt, admin, late, anchor } = await anchored();
		const victim = repo();
		await must(victim, "init", "-q", "-b", "main");
		writeFileSync(join(victim, "v.txt"), "one\n");
		await must(victim, "add", ".");
		await must(victim, "commit", "-q", "-m", "one");
		const target = join(victim, ".git", "index");
		const ino = lstatSync(target).ino;
		const bytes = readFileSync(target);
		// One link is git's own state: a second name under the card's admin entry
		// shares every write with the victim.
		rmSync(join(admin, "index"));
		linkSync(target, join(admin, "index"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("its index is not absent");
		expect(lstatSync(target).ino).toBe(ino);
		expect(readFileSync(target).equals(bytes)).toBe(true);
	}, 60_000);

	test("accepts an absent admin index and the checkout recreates it", async () => {
		const { wt, admin, late, anchor } = await anchored();
		// The fresh `worktree add --no-checkout` entry has no index and no files yet;
		// the first checkout must still run.
		rmSync(join(admin, "index"));
		rmSync(join(wt, "a.txt"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(0);
		const st = lstatSync(join(admin, "index"));
		expect(st.isFile()).toBe(true);
		expect(st.nlink).toBe(1);
		expect(await must(wt, "status", "--porcelain")).toBe("");
	}, 60_000);

	test("a mid-checkout swap of the admin entry leaves the main checkout's HEAD alone", async () => {
		const { main, wt, admin, late, anchor } = await anchored();
		const mainHead = readFileSync(join(main, ".git", "HEAD"));
		// The race the review won (OTTR-1603): while the checkout runs, a same-project
		// process renames the turn-owned admin entry and plants a symlink at its path.
		// The injected hook swaps at the last possible moment — after the stub checkout,
		// before the HEAD install.
		const stolen = `${admin}-stolen`;
		let fired = false;
		const r = await checkoutWorktreeDetached(wt, late, anchor, () => {
			fired = true;
			renameSync(admin, stolen);
			symlinkSync(join(main, ".git"), admin);
		});
		expect(fired).toBe(true);
		expect(lstatSync(admin).isSymbolicLink()).toBe(true);
		expect(r.code).toBe(0);
		// The HEAD install landed in the entry the check validated — the renamed dir,
		// reached through the held descriptor — never in the planted symlink's target.
		expect(readFileSync(join(stolen, "HEAD"), "utf8")).toBe(`${late}\n`);
		expect(readFileSync(join(main, ".git", "HEAD")).equals(mainHead)).toBe(
			true,
		);
	}, 60_000);

	test("a normal delta start checks the worktree out detached and leaves the main checkout alone", async () => {
		const { main, wt, admin, late, anchor } = await anchored();
		const mainHead = readFileSync(join(main, ".git", "HEAD"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(0);
		// The worktree sits detached at the late commit with its files and a clean index.
		expect(await must(wt, "rev-parse", "HEAD")).toBe(late);
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("two\n");
		expect(await must(wt, "status", "--porcelain")).toBe("");
		// The admin entry's HEAD holds the sha; the main checkout keeps its branch.
		expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(`${late}\n`);
		expect(readFileSync(join(main, ".git", "HEAD")).equals(mainHead)).toBe(
			true,
		);
	}, 60_000);

	test("checkoutFresh refuses a planted pointer and resets through the board's own admin entry", async () => {
		const { main, wt, admin, anchor } = await anchored();
		// Planted: the reset must refuse before it writes anything.
		writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git")}\n`);
		const mainIndex = readFileSync(join(main, ".git", "index"));
		await expect(checkoutFresh(wt, anchor)).rejects.toThrow(
			"git pointer chain is unsafe",
		);
		expect(readFileSync(join(main, ".git", "index")).equals(mainIndex)).toBe(
			true,
		);
		// Board's own entry: the reset lands the branch's files in the worktree.
		writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
		writeFileSync(join(main, "b.txt"), "b\n");
		await must(main, "add", ".");
		await must(main, "commit", "-q", "-m", "three");
		// The worktree resets to its own branch: move card to the new tip first.
		await must(main, "update-ref", "refs/heads/card", "main");
		await checkoutFresh(wt, anchor);
		expect(readFileSync(join(wt, "b.txt"), "utf8")).toBe("b\n");
		expect(await must(wt, "status", "--porcelain")).toBe("");
	}, 60_000);

	test("the pointer check accepts exactly the bytes git wrote and refuses any corruption (property)", async () => {
		const { wt, admin, anchor } = await anchored();
		const exact = `gitdir: ${admin}`;
		// The bytes git writes: the pointer value plus the trailing newline.
		writeFileSync(join(wt, ".git"), `${exact}\n`);
		const ok = await anchoredGitDirs(wt, anchor);
		expect("admin" in ok).toBe(true);
		if (!("admin" in ok)) throw new Error(`unexpected refusal: ${ok.stderr}`);
		expect(ok.admin).toBe(admin);
		expect(ok.common).toBe(join(admin, "..", ".."));
		ok.held.close();
		// Property: any one-byte-or-more corruption of the pointer value, inserted at any
		// position inside it, fails the check. (A trailing CR/LF is git's own format, so
		// the corruption never rides the stripped tail.)
		await fc.assert(
			fc.asyncProperty(
				fc.nat(exact.length - 1),
				fc
					.string({ minLength: 1, maxLength: 12 })
					.filter((s) => !s.includes("\n") && !s.includes("\r")),
				async (pos, junk) => {
					writeFileSync(
						join(wt, ".git"),
						`${exact.slice(0, pos)}${junk}${exact.slice(pos)}\n`,
					);
					const r = await anchoredGitDirs(wt, anchor);
					return !("admin" in r);
				},
			),
		);
	}, 60_000);
});

// OTTR-1638: the sealed stub's private index copy raced the entry's index.lock — a
// stale lock left a half-done checkout whose retry then failed, a read-class run
// installed the pre-run snapshot over a concurrent stage, the held admin fd leaked on
// the early trust-check return, and a planted sparse index was read whole on the board
// thread. The lock is now taken through the held descriptor before git runs, the copy
// is validated before it is read, a run installs only its own change, and one finally
// started at the held open releases both.
describe("the time of the index in the sealed stub", () => {
	/** An edit of equal size in the second of the last index write. git compares the times
	 * of a file in whole seconds, so it finds this edit only by the time of the index. */
	const editInIndexSecond = async (wt: string, admin: string) => {
		const p = join(wt, "a.txt");
		const past = new Date(Date.now() - 60_000);
		// No call can set a ctime, so repeat when the second turned between both writes.
		for (;;) {
			writeFileSync(p, "one\n");
			utimesSync(p, past, past);
			await must(wt, "add", "a.txt");
			const added = Math.floor(statSync(p).ctimeMs / 1000);
			writeFileSync(p, "1ne\n");
			utimesSync(p, past, past);
			if (Math.floor(statSync(p).ctimeMs / 1000) === added) break;
		}
		utimesSync(join(admin, "index"), past, past);
	};

	test("a sealed read sees an edit from the second of the last index write", async () => {
		const { wt, admin, anchor } = await anchored();
		await editInIndexSecond(wt, admin);

		const r = await sealedGit(["status", "--porcelain"], wt, anchor);
		expect(r.stdout, r.stderr).toBe(" M a.txt\n");
	}, 60_000);

	test("a sealed checkout never overwrites such an edit", async () => {
		const { wt, admin, late, anchor } = await anchored();
		await editInIndexSecond(wt, admin);

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).not.toBe(0);
		expect(r.stderr).toContain("would be overwritten by checkout");
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("1ne\n");
	}, 60_000);

	test("an installed index keeps the second in which git wrote it", async () => {
		const { wt, admin, anchor } = await anchored();
		writeFileSync(join(wt, "n.txt"), "new\n");
		const stub = await openGitStub(wt, false, anchor);
		if (!("run" in stub)) throw new Error(`no stub: ${stub.stderr}`);
		try {
			const r = await stub.run(["add", "n.txt"], { writesIndex: true });
			expect(r.code, r.stderr).toBe(0);
			expect(statSync(join(admin, "index")).mtimeMs).toBe(
				Math.floor(statSync(stub.indexFile).mtimeMs / 1000) * 1000,
			);
		} finally {
			stub.close();
		}
	}, 60_000);
});

describe("the sealed stub's index lock (OTTR-1638)", () => {
	test("a stale index.lock fails the checkout before any worktree file changes; the retry after its removal returns 0", async () => {
		const { wt, admin, late, anchor } = await anchored();
		writeFileSync(join(admin, "index.lock"), "stale\n");

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code, r.stderr).toBe(128);
		expect(r.stderr).toContain("index is locked");
		// The refusal ran before the checkout: the file and the entry's HEAD hold the
		// base state, not the half-done checkout the unlocked run left behind.
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("one\n");
		expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(
			"ref: refs/heads/card\n",
		);

		rmSync(join(admin, "index.lock"));
		const retry = await checkoutWorktreeDetached(wt, late, anchor);
		expect(retry.code, retry.stderr).toBe(0);
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("two\n");
	}, 60_000);

	test("a sealed status with a git add landing mid-run keeps the added entry staged", async () => {
		const { wt, anchor } = await anchored();
		writeFileSync(join(wt, "n.txt"), "new\n");
		const stub = await openGitStub(wt, false, anchor);
		if (!("run" in stub)) throw new Error(`no stub: ${stub.stderr}`);
		let closed = false;
		const finish = () => {
			if (!closed) {
				closed = true;
				stub.close();
			}
		};
		try {
			// The add lands strictly inside the sealed call, between the stub open and
			// the close, and is awaited before the run: the run's own start snapshot is
			// its install baseline, so the staged entry survives the sealed read — the
			// pre-fix install wrote the pre-run snapshot over it instead.
			const midCall = await git(["add", "n.txt"], wt);
			const r = await stub.run([
				"status",
				"--porcelain",
				"--untracked-files=all",
			]);
			expect(r.code, r.stderr).toBe(0);
			finish();
			const added =
				midCall.code === 0 ? midCall : await git(["add", "n.txt"], wt);
			expect(added.code, added.stderr).toBe(0);
			expect(await must(wt, "status", "--porcelain")).toContain("A  n.txt");
		} finally {
			finish();
		}
	}, 60_000);

	test("a corrupt admin HEAD leaks no held fd across repeated syncWorktreeTo", async () => {
		const { wt, admin, anchor } = await anchored();
		// The trust check fails after anchoredGitDirs held the entry open: every one
		// of the repeated calls must close that descriptor on its early return.
		writeFileSync(join(admin, "HEAD"), "junk\n");
		const at = dirname(admin);
		expect(fdsUnder(at)).toEqual([]);

		for (let i = 0; i < 20; i++)
			await expect(
				syncWorktreeTo(wt, "0".repeat(40), anchor),
			).rejects.toThrow();
		expect(fdsUnder(at)).toEqual([]);
	}, 60_000);

	test("a 1023 MiB sparse admin index is refused without being read", async () => {
		const { wt, admin, late, anchor } = await anchored();
		// The anchor check accepts the bomb (a regular file with one link); the stub
		// copy must refuse it from its stat or its first bytes, never read it whole.
		truncateSync(join(admin, "index"), 1023 * 1024 * 1024);
		const rss0 = process.memoryUsage().rss;

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		const grown = process.memoryUsage().rss - rss0;

		expect(r.code, r.stderr).toBe(128);
		// Nothing read the bomb: no worktree file changed, and RSS stayed flat. No clock
		// limit: git alone takes longer than any useful one on a busy host.
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("one\n");
		expect(grown).toBeLessThan(20 * 1024 * 1024);
	}, 60_000);

	// A lock whose holder died by SIGKILL (a board process an OOM kill or a container
	// restart took down mid-run): the file outlives the process, and every later
	// writer must not need a hand to remove it. Signals are POSIX shapes; the filter
	// scripts below run git children that sleep, so the live-lock tests skip Windows.
	const posixTest = test.skipIf(process.platform === "win32");
	// The waited condition is a separate OS process taking a file lock (a filter
	// driver inside a live `git add`, a child holding the stub lock): no promise or
	// event exposes it across processes, so these tests poll for the marker file —
	// real clock, bounded; the wait ends the moment the lock is down, never later.
	const until = async (probe: () => boolean, what: string) => {
		const deadline = Date.now() + 10_000;
		while (!probe()) {
			if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 20);
			await promise;
		}
	};
	posixTest(
		"a killed holder's stale index.lock is cleared once and the next detached checkout succeeds",
		async () => {
			const { wt, admin, late, anchor } = await anchored();
			const lock = join(admin, "index.lock");
			const marker = `${lock}.held`;
			// The killed board: a child takes the stub's lock (openExclusive, the same
			// way acquireIndexLock does) and holds the fd until the SIGKILL lands.
			const script = `const fs=require("node:fs");const fd=fs.openSync(${JSON.stringify(lock)},"wx");fs.writeSync(fd,"locked\\n");fs.writeFileSync(${JSON.stringify(marker)},"held");setInterval(()=>{},10000);`;
			const child = Bun.spawn([process.execPath, "-e", script], {
				stdout: "ignore",
				stderr: "pipe",
			});
			try {
				await until(() => existsSync(marker), "the child never took the lock");
				expect(existsSync(lock)).toBe(true);
			} finally {
				child.kill("SIGKILL");
				await child.exited;
			}
			// The lock outlives the kill. This test process plays both the killed board
			// and the recovering one; a real recovery runs in a board process started
			// after the lock's mtime, so the fixture ages the lock past this process's
			// start (the recovering process's own rule) — an hour, so the rule also
			// holds when the whole suite has run for minutes under this process — and
			// past the same-uid age rule of removeStaleLock.
			const old = new Date(Date.now() - 60 * 60_000);
			utimesSync(lock, old, old);
			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code, r.stderr).toBe(0);
			// Removed exactly once: the checkout's write run went through the freed
			// name, the checkout landed, and no lock is left behind (the marker is this
			// test's bookkeeping file, not the checkout's).
			expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("two\n");
			expect(existsSync(lock)).toBe(false);
			rmSync(marker, { force: true });
		},
		60_000,
	);

	posixTest(
		"clearStaleWorktreeLock removes a killed board's lock without opening a stub",
		async () => {
			const { wt, admin, anchor } = await anchored();
			// The killed board's lock, aged past this process's start and the
			// same-uid age rule, exactly as the recovery sees it after a restart.
			const lock = join(admin, "index.lock");
			writeFileSync(lock, "killed board\n");
			const old = new Date(Date.now() - 60 * 60_000);
			utimesSync(lock, old, old);

			const line = await clearStaleWorktreeLock(wt, anchor);
			expect(line).toContain("removed the stale index.lock");
			expect(existsSync(lock)).toBe(false);
			// Nothing left to remove: null again, and the admin entry keeps its bytes.
			expect(await clearStaleWorktreeLock(wt, anchor)).toBe(null);
			expect(readFileSync(join(admin, "commondir"), "utf8")).toBe("../..\n");
		},
		60_000,
	);

	posixTest(
		"clearStaleWorktreeLock refuses a planted pointer instead of clearing through it",
		async () => {
			const { wt, main, anchor } = await anchored();
			// The .git pointer at the main checkout's git dir: the anchor walk refuses
			// it, and the turn start fails loudly — a provably dead lock is never
			// cleared through an entry the pointer does not name.
			writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git")}\n`);
			expect(clearStaleWorktreeLock(wt, anchor)).rejects.toThrow("unsafe");
			// The planted pointer keeps its bytes: nothing followed it.
			expect(readFileSync(join(wt, ".git"), "utf8")).toBe(
				`gitdir: ${join(main, ".git")}\n`,
			);
		},
		60_000,
	);

	posixTest(
		"a write run that starts while a git add holds the lock keeps the added path staged",
		async () => {
			const { main, wt, admin, late, anchor } = await anchored();
			// A live turn's git add holds the admin entry's index.lock for its whole
			// body; a slow clean filter marks the moment the lock is down.
			const marker = join(admin, "add-filter-fired");
			const script = join(main, "slow-clean.sh");
			writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nsleep 1\ncat\n`);
			chmodSync(script, 0o755);
			await must(main, "config", "filter.slow.clean", script);
			writeFileSync(join(wt, ".gitattributes"), "n.txt filter=slow\n");
			writeFileSync(join(wt, "n.txt"), "new\n");
			const child = Bun.spawn([gitExe(), "-C", wt, "add", "n.txt"], {
				env: fixtureGitEnv(),
				stdout: "ignore",
				stderr: "pipe",
			});
			try {
				await until(() => existsSync(marker), "the add never took the lock");
				expect(existsSync(join(admin, "index.lock"))).toBe(true);
				// The write run starts under the live lock, waits it out, copies the
				// entry's index under the lock (the staged entry is part of its base),
				// and installs only its own change on top.
				const r = await checkoutWorktreeDetached(wt, late, anchor);
				expect(r.code, r.stderr).toBe(0);
				expect(await child.exited).toBe(0);
				// Both finished, and the added path is still staged.
				expect(await must(wt, "ls-files", "--stage", "n.txt")).toContain(
					"n.txt",
				);
			} finally {
				rmSync(marker, { force: true });
			}
		},
		60_000,
	);

	posixTest(
		"a read that runs while a git add holds the lock neither fails nor blocks the add",
		async () => {
			const { main, wt, admin, anchor } = await anchored();
			const marker = join(admin, "read-filter-fired");
			const script = join(main, "slow-clean-2.sh");
			// Longer than the stub's 2 s lock budget: a read that took the entry lock
			// would fail at the deadline instead of returning during the add.
			writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nsleep 4\ncat\n`);
			chmodSync(script, 0o755);
			await must(main, "config", "filter.slow.clean", script);
			writeFileSync(join(wt, ".gitattributes"), "n.txt filter=slow\n");
			writeFileSync(join(wt, "n.txt"), "new\n");
			const child = Bun.spawn([gitExe(), "-C", wt, "add", "n.txt"], {
				env: fixtureGitEnv(),
				stdout: "ignore",
				stderr: "pipe",
			});
			const stub = await openGitStub(wt, false, anchor);
			if (!("run" in stub)) throw new Error(`no stub: ${stub.stderr}`);
			try {
				await until(() => existsSync(marker), "the add never took the lock");
				const r = await stub.run(["status", "--porcelain"]);
				expect(r.code, r.stderr).toBe(0);
				// The add still holds its lock: the read took none, removed none, and
				// waited none of the budget out.
				expect(existsSync(join(admin, "index.lock"))).toBe(true);
				const r2 = await stub.run(["status", "--porcelain"]);
				expect(r2.code, r2.stderr).toBe(0);
			} finally {
				stub.close();
				rmSync(marker, { force: true });
			}
			expect(await child.exited).toBe(0);
			// The read installed nothing over the add: the added path is still staged.
			expect(await must(wt, "ls-files", "--stage", "n.txt")).toContain("n.txt");
		},
		60_000,
	);

	test("a fresh index.lock is never removed; the write run fails closed and leaves it", async () => {
		const { wt, admin, late, anchor } = await anchored();
		const lock = join(admin, "index.lock");
		writeFileSync(lock, "someone\n");
		// A lock this new belongs to a live holder (in the tests' shared uid any
		// lock can be a turn's git add): no rule may remove it, and the write run
		// fails at its 2 s budget before any worktree file changed.
		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).toBe(128);
		expect(r.stderr).toContain("index is locked");
		expect(existsSync(lock)).toBe(true);
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("one\n");
	}, 60_000);

	// Under uid isolation the owner check is the guard that keeps a turn-owned lock
	// safe: a root test process is the server, and a lock owned by another uid never
	// matches the server uid, old or new.
	rootTest(
		"a turn-owned lock never matches the server uid and is never removed",
		async () => {
			const { wt, admin, late, anchor } = await anchored();
			const lock = join(admin, "index.lock");
			writeFileSync(lock, "turn\n");
			chownSync(lock, 65534, 65534);
			utimesSync(
				lock,
				new Date(Date.now() - 10 * 60_000),
				new Date(Date.now() - 10 * 60_000),
			);
			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code).toBe(128);
			expect(r.stderr).toContain("index is locked");
			expect(existsSync(lock)).toBe(true);
		},
		60_000,
	);

	// Under uid isolation no age rule joins the mtime rule, so the decisive guard for
	// "newer than this server process" is testable only as root: the lock is owned by
	// the server uid, but this process started after it was made.
	rootTest(
		"a lock newer than the server process start is never removed",
		async () => {
			const { wt, admin, late, anchor } = await anchored();
			const lock = join(admin, "index.lock");
			writeFileSync(lock, "fresh board\n");
			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code).toBe(128);
			expect(r.stderr).toContain("index is locked");
			expect(existsSync(lock)).toBe(true);
		},
		60_000,
	);
});

// OTTR-1664: a board process killed during the delta review's detached checkout leaves
// part of the worktree at the head while the admin entry's index and HEAD stay behind,
// so every later checkout refuses ("... would be overwritten by checkout") and the card
// cannot start its review. The recovery forces the retry only for that one state: every
// path the status flags must already hold the head's bytes, and no staged, renamed,
// copied, typechanged or unmerged entry may exist.

/** One main repo whose base and late commits differ across many sized files, and its
 * linked card worktree at the base. The sized files give a killed `git checkout
 * --detach` a wide kill window, and the late commit also adds one file (f119) and
 * deletes one (f118), so all three diff classes are in the rewrite. */
async function wide(): Promise<{
	main: string;
	wt: string;
	admin: string;
	base: string;
	late: string;
	anchor: GitAnchor;
	files: string[];
}> {
	const main = repo();
	await must(main, "init", "-q", "-b", "main");
	const files: string[] = [];
	for (let i = 0; i < 120; i++) {
		const name = `f${String(i).padStart(3, "0")}.txt`;
		files.push(name);
		if (i === 119) continue; // f119 exists only in the late commit
		writeFileSync(join(main, name), `base-${i}\n${"b".repeat(48_000)}\n`);
	}
	await must(main, "add", ".");
	await must(main, "commit", "-q", "-m", "base");
	const base = await must(main, "rev-parse", "HEAD");
	for (const [i, name] of files.entries()) {
		if (i === 118) continue; // f118 is deleted in the late commit
		writeFileSync(join(main, name), `late-${i}\n${"L".repeat(48_000)}\n`);
	}
	rmSync(join(main, "f118.txt"), { force: true });
	await must(main, "add", ".");
	await must(main, "commit", "-q", "-m", "late");
	const late = await must(main, "rev-parse", "HEAD");
	const wt = mkdtempSync(join(tmpdir(), "ott-1664-"));
	repos.push(wt);
	await must(main, "worktree", "add", "-q", wt, "-b", "card", base);
	const admin = realpathSync(join(main, ".git", "worktrees", basename(wt)));
	return { main, wt, admin, base, late, anchor: gitAnchor(main, wt), files };
}

/** One main repo where the late commit adds `added.txt`, and its linked card worktree
 * at the base: the smallest fixture that reaches the untracked-file refusal class. */
async function addedFile(): Promise<{
	wt: string;
	admin: string;
	late: string;
	anchor: GitAnchor;
}> {
	const main = repo();
	await must(main, "init", "-q", "-b", "main");
	writeFileSync(join(main, "a.txt"), "one\n");
	await must(main, "add", ".");
	await must(main, "commit", "-q", "-m", "one");
	writeFileSync(join(main, "a.txt"), "two\n");
	await must(main, "commit", "-q", "-a", "-m", "two");
	const wt = mkdtempSync(join(tmpdir(), "ott-1664-add-"));
	repos.push(wt);
	await must(main, "worktree", "add", "-q", wt, "-b", "card", "HEAD~1");
	writeFileSync(join(main, "added.txt"), "added\n");
	await must(main, "add", ".");
	await must(main, "commit", "-q", "-m", "add");
	const late = await must(main, "rev-parse", "HEAD");
	const admin = realpathSync(join(main, ".git", "worktrees", basename(wt)));
	return { wt, admin, late, anchor: gitAnchor(main, wt) };
}

describe("the half-done review checkout (OTTR-1664)", () => {
	const lateContent = (i: number): string =>
		`late-${i}\n${"L".repeat(48_000)}\n`;
	const posixTest = test.skipIf(process.platform === "win32");
	/** Kills a plain `git checkout --detach <late>` child after it rewrote some
	 * worktree files but before it installed the index: the killed board's state,
	 * including the index.lock it leaves in the admin entry. The backdated lock mtime
	 * plays the restarted board process, whose start postdates the lock. */
	const killMidCheckout = async (o: {
		wt: string;
		admin: string;
		late: string;
	}) => {
		const indexBefore = readFileSync(join(o.admin, "index"));
		// A filter on one file in the middle holds git at a fixed point, with the files
		// before it rewritten and the index locked. It ends by itself after git's death.
		const dir = mkdtempSync(join(tmpdir(), "ott-1664-hold-"));
		repos.push(dir);
		const held = join(dir, "held");
		writeFileSync(join(dir, "attributes"), "f060.txt filter=hold\n");
		const child = Bun.spawn(
			[
				gitExe(),
				"-C",
				o.wt,
				"-c",
				`core.attributesFile=${join(dir, "attributes")}`,
				"-c",
				`filter.hold.smudge=: > '${held}'; exec sleep 10`,
				"checkout",
				"--detach",
				"--no-recurse-submodules",
				o.late,
			],
			{ env: fixtureGitEnv(), stdout: "ignore", stderr: "ignore" },
		);
		const deadline = Date.now() + 20_000;
		while (!existsSync(held)) {
			if (Date.now() > deadline)
				throw new Error("git never reached the filter");
			await Bun.sleep(5);
		}
		child.kill("SIGKILL");
		await child.exited;
		expect(readFileSync(join(o.wt, "f059.txt"), "utf8")).toBe(lateContent(59));
		// The fault state is on disk: the child died holding the entry's index.lock,
		// files are mid-rewrite, and the entry's index and HEAD never moved.
		const lock = join(o.admin, "index.lock");
		expect(existsSync(lock)).toBe(true);
		expect(readFileSync(join(o.admin, "index")).equals(indexBefore)).toBe(true);
		expect(readFileSync(join(o.admin, "HEAD"), "utf8")).toBe(
			"ref: refs/heads/card\n",
		);
		const old = new Date(Date.now() - 60 * 60_000);
		utimesSync(lock, old, old);
	};

	posixTest(
		"a killed checkout's half-written worktree recovers on the next detached checkout",
		async () => {
			const { wt, admin, late, anchor, files } = await wide();
			await killMidCheckout({ wt, admin, late });

			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code, r.stderr).toBe(0);
			// The tree matches the sha: every changed file holds the late content, the
			// deleted file is gone, the added file is there, and the worktree is clean
			// against the installed index.
			for (const [i, name] of files.entries()) {
				const p = join(wt, name);
				if (i === 118) expect(existsSync(p)).toBe(false);
				else if (i === 119)
					expect(readFileSync(p, "utf8")).toBe(lateContent(i));
				else expect(readFileSync(p, "utf8")).toBe(lateContent(i));
			}
			expect(await must(wt, "status", "--porcelain")).toBe("");
			expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(`${late}\n`);
			expect(existsSync(join(admin, "index.lock"))).toBe(false);
			// The repro's retry loop: once recovered, every later checkout passes.
			const again = await checkoutWorktreeDetached(wt, late, anchor);
			expect(again.code, again.stderr).toBe(0);
		},
		60_000,
	);

	posixTest(
		"a partial write the kill left mid-file recovers",
		async () => {
			const { wt, admin, late, anchor } = await wide();
			await killMidCheckout({ wt, admin, late });
			// The kill can land inside one file's own write: the path then holds the
			// head's first bytes only. That shape is the checkout's own, and the
			// recovery resets it with the rest.
			writeFileSync(join(wt, "f001.txt"), lateContent(1).slice(0, 20));

			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code, r.stderr).toBe(0);
			expect(readFileSync(join(wt, "f001.txt"), "utf8")).toBe(lateContent(1));
			expect(await must(wt, "status", "--porcelain")).toBe("");
		},
		60_000,
	);

	posixTest(
		"a missing head blob fails the recovery instead of a lazy fetch",
		async () => {
			const { main, wt, admin, late, anchor } = await wide();
			await killMidCheckout({ wt, admin, late });
			// The partial-write shape, so the prefix check really runs for f001, and
			// its blob is gone from the object store (what a partial clone looks like
			// on disk). The raw cat-file must fail the read — GIT_NO_LAZY_FETCH=1 —
			// so the recovery refuses instead of starting a fetch whose transport
			// the repo config could steer.
			writeFileSync(join(wt, "f001.txt"), lateContent(1).slice(0, 20));
			const blob = await must(main, "rev-parse", `${late}:f001.txt`);
			rmSync(join(main, ".git", "objects", blob.slice(0, 2), blob.slice(2)), {
				force: true,
			});

			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code).not.toBe(0);
			expect(r.stderr).toContain("would be overwritten by checkout");
			// The killed-checkout state is untouched: the tree still sits mid-rewrite.
			expect(readFileSync(join(wt, "f000.txt"), "utf8")).toBe(lateContent(0));
			expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(
				"ref: refs/heads/card\n",
			);
		},
		60_000,
	);

	posixTest(
		"a same-size foreign rewrite of a rewritten path still refuses",
		async () => {
			const { wt, admin, late, anchor } = await wide();
			await killMidCheckout({ wt, admin, late });
			// Same size as the head's blob, different bytes: not a prefix, so not a
			// write the checkout left behind.
			const foreign = `late-1X${"L".repeat(48_000)}\n`;
			writeFileSync(join(wt, "f001.txt"), foreign);

			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code).not.toBe(0);
			expect(r.stderr).toContain("would be overwritten by checkout");
			expect(readFileSync(join(wt, "f001.txt"), "utf8")).toBe(foreign);
		},
		60_000,
	);

	posixTest(
		"a half-done checkout mixed with a real edit still refuses",
		async () => {
			const { wt, admin, late, anchor } = await wide();
			await killMidCheckout({ wt, admin, late });
			// A file the killed checkout already rewrote now holds a third content:
			// neither the base's nor the head's. The recovery must not force over it.
			writeFileSync(join(wt, "f000.txt"), "user edit\n");

			const r = await checkoutWorktreeDetached(wt, late, anchor);
			expect(r.code).not.toBe(0);
			expect(r.stderr).toContain("would be overwritten by checkout");
			expect(readFileSync(join(wt, "f000.txt"), "utf8")).toBe("user edit\n");
			expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(
				"ref: refs/heads/card\n",
			);
		},
		60_000,
	);

	test("a real local edit without an interrupted checkout still refuses", async () => {
		const { wt, admin, late, anchor } = await addedFile();
		writeFileSync(join(wt, "a.txt"), "dirty\n");
		const indexBefore = readFileSync(join(admin, "index"));

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).not.toBe(0);
		expect(r.stderr).toContain("would be overwritten by checkout");
		// Nothing was written: the edit, the index and the HEAD are untouched.
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("dirty\n");
		expect(readFileSync(join(admin, "index")).equals(indexBefore)).toBe(true);
		expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(
			"ref: refs/heads/card\n",
		);
	}, 60_000);

	test("an untracked file already holding the head's bytes recovers", async () => {
		const { wt, admin, late, anchor } = await addedFile();
		// What a killed checkout leaves behind for a file the head adds: the path is
		// untracked against the base index, and its bytes already match the head.
		writeFileSync(join(wt, "added.txt"), "added\n");

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code, r.stderr).toBe(0);
		expect(readFileSync(join(wt, "added.txt"), "utf8")).toBe("added\n");
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("two\n");
		expect(await must(wt, "status", "--porcelain")).toBe("");
		expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(`${late}\n`);
	}, 60_000);

	test("an untracked file with foreign bytes still refuses", async () => {
		const { wt, admin, late, anchor } = await addedFile();
		writeFileSync(join(wt, "added.txt"), "mine\n");

		const r = await checkoutWorktreeDetached(wt, late, anchor);
		expect(r.code).not.toBe(0);
		expect(r.stderr).toContain("would be overwritten by checkout");
		expect(readFileSync(join(wt, "added.txt"), "utf8")).toBe("mine\n");
		expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(
			"ref: refs/heads/card\n",
		);
	}, 60_000);
});

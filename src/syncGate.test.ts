// OTTR-1558: the `kills:` and `mutation reason:` line numbers name lines of d7c30d00 (the delta gate's range head), not of the current source.
import { afterAll, describe, expect, test } from "bun:test";
import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	chmodSync,
	chownSync,
	constants,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_DATA_SYNC_HEADER, AGENT_DATA_SYNC_OK } from "./agentDataSync.ts";
import { fixtureGitEnv, GIT_REPO_ENV } from "./gitRepoEnv.ts";
import {
	appendSyncGateRun,
	assertFlatGateHome,
	checkCleanWorktree,
	GATE_OUTPUT_CAP,
	runAgentDataSyncGate,
	runSyncGate,
	runSyncGateQueued,
	runSyncProjectsGate,
	STALE_SOURCE_SKIP_REASON,
	SYNC_GATE_LOG_CAP,
	syncGateFilesError,
	workspaceRootFor,
} from "./syncGate.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { projectTurnUid } from "./turnUid.ts";
import type { SyncGateRun } from "./types.ts";

const REAL_SYNC = "/workspace/alate/sync.mjs";

const realReadable = (() => {
	try {
		accessSync(REAL_SYNC, constants.R_OK);
		return true;
	} catch {
		return false;
	}
})();

/** Copies the real sync.mjs into a fixture alate dir, together with its support
 *  tree (the deployed script imports ./lib/data.mjs beside itself, so a
 *  sync.mjs-only copy would die on the missing import before any sync runs).
 *  ALATE_HOME (the fixture dir) and every install target stay isolated temp
 *  dirs the test owns. */
function useRealSync(fixtureAlateDir: string): void {
	mkdirSync(fixtureAlateDir, { recursive: true });
	writeFileSync(join(fixtureAlateDir, "sync.mjs"), readFileSync(REAL_SYNC));
	const lib = join(dirname(REAL_SYNC), "lib");
	if (existsSync(lib)) {
		cpSync(lib, join(fixtureAlateDir, "lib"), { recursive: true });
	}
}

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freshDir(prefix: string, crossUid = false): string {
	const d = crossUid
		? uidFixtureDir(`ottr-syncgate-${prefix}-`)
		: mkdtempSync(join(tmpdir(), `ottr-syncgate-${prefix}-`));
	dirs.push(d);
	return d;
}

const sh = (cmd: string, cwd: string): void => {
	execSync(cmd, { cwd, stdio: "ignore", env: fixtureGitEnv() });
};

const shaOf = (content: string): string =>
	createHash("sha256").update(content).digest("hex");

/** A committed card worktree whose HEAD carries the three install roots the
 *  agent-data contract maps: a projects/ context file, a root rule, a user file.
 *  The card branch changes all three. Returns the base sha. */
function seedWorktree(dir: string): string {
	mkdirSync(join(dir, "projects/ottr"), { recursive: true });
	mkdirSync(join(dir, "user/.omp/agent"), { recursive: true });
	writeFileSync(join(dir, "projects/ottr/AGENTS.md"), "base agents\n");
	writeFileSync(join(dir, "guard.md"), "base rule\n");
	writeFileSync(join(dir, "user/.omp/agent/config.yml"), "base user\n");
	writeFileSync(join(dir, ".gitignore"), "scratch-*\n");
	writeFileSync(join(dir, "README.md"), "readme\n");
	sh("git init -q -b main", dir);
	sh("git config user.email t@t && git config user.name t", dir);
	sh("git add -A && git commit -qm base", dir);
	const base = execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
	sh("git checkout -q -b ott/card", dir);
	writeFileSync(join(dir, "projects/ottr/AGENTS.md"), "card agents\n");
	writeFileSync(join(dir, "guard.md"), "card rule\n");
	writeFileSync(join(dir, "user/.omp/agent/config.yml"), "card user\n");
	sh("git add -A && git commit -qm card", dir);
	return base;
}

/** A committed card worktree whose branch changes only a user file: every
 *  projects/ file and the root rule at HEAD still carry their base bytes, so
 *  their installed twins can drift without the branch noticing. Returns the
 *  base sha. */
function seedStaleWorktree(dir: string): string {
	mkdirSync(join(dir, "projects/ottr"), { recursive: true });
	mkdirSync(join(dir, "user/.omp/agent"), { recursive: true });
	writeFileSync(join(dir, "projects/ottr/AGENTS.md"), "base agents\n");
	writeFileSync(join(dir, "projects/ottr/NOTES.md"), "base notes\n");
	writeFileSync(join(dir, "guard.md"), "base rule\n");
	writeFileSync(join(dir, "user/.omp/agent/config.yml"), "base user\n");
	writeFileSync(join(dir, ".gitignore"), "scratch-*\n");
	sh("git init -q -b main", dir);
	sh("git config user.email t@t && git config user.name t", dir);
	sh("git add -A && git commit -qm base", dir);
	const base = execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
	sh("git checkout -q -b ott/card", dir);
	writeFileSync(join(dir, "user/.omp/agent/config.yml"), "card user\n");
	sh("git add -A && git commit -qm card", dir);
	return base;
}

/** A committed card worktree whose branch changes four hostile-named
 *  projects/ files — non-ASCII, a double quote, an internal space, and a
 *  name that ends in a real trailing space — the name bytes the changed-set
 *  parser must carry intact: quoting corrupts the first two, and a trim()
 *  after the split corrupts the last two. Returns the base sha. */
function seedHostileNames(dir: string): string {
	mkdirSync(join(dir, "projects/ottr"), { recursive: true });
	writeFileSync(join(dir, "projects/ottr/文档.md"), "unicode base\n");
	writeFileSync(join(dir, 'projects/ottr/we"ird.md'), "quoted base\n");
	writeFileSync(join(dir, "projects/ottr/trailing .md"), "inner space base\n");
	writeFileSync(join(dir, "projects/ottr/trailing.md "), "end space base\n");
	sh("git init -q -b main", dir);
	sh("git config user.email t@t && git config user.name t", dir);
	sh("git add -A && git commit -qm base", dir);
	const base = execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
	sh("git checkout -q -b ott/card", dir);
	writeFileSync(join(dir, "projects/ottr/文档.md"), "unicode card\n");
	writeFileSync(join(dir, 'projects/ottr/we"ird.md'), "quoted card\n");
	writeFileSync(join(dir, "projects/ottr/trailing .md"), "inner space card\n");
	writeFileSync(join(dir, "projects/ottr/trailing.md "), "end space card\n");
	sh("git add -A && git commit -qm card", dir);
	return base;
}

/** A committed card worktree whose branch changes only projects/ottr/AGENTS.md;
 *  projects/ottr/notes.md stays at its base bytes, so a commit that lands
 *  mid-run can change it without the archived commit ever seeing that change. */
function seedTwoFiles(dir: string): string {
	mkdirSync(join(dir, "projects/ottr"), { recursive: true });
	writeFileSync(join(dir, "projects/ottr/AGENTS.md"), "base agents\n");
	writeFileSync(join(dir, "projects/ottr/notes.md"), "base notes\n");
	sh("git init -q -b main", dir);
	sh("git config user.email t@t && git config user.name t", dir);
	sh("git add -A && git commit -qm base", dir);
	const base = execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
	sh("git checkout -q -b ott/card", dir);
	writeFileSync(join(dir, "projects/ottr/AGENTS.md"), "card agents\n");
	sh("git add -A && git commit -qm card", dir);
	return base;
}

/** The mechanics probe: a transparent stand-in for runner-mechanics tests only.
 *  It enforces the argv contract (exit 2 without --data, so a launcher that
 *  drops the flag fails every mechanics test), echoes its argv and a fixed set
 *  of child env keys (the gate's pins, its allowlist, and the credential names
 *  the server env carries), and prints the sha256 of one data file it was
 *  handed — it installs nothing, so no test can mistake its behavior for the
 *  real sync's. Sync-behavior acceptance runs against the real script via
 *  useRealSync below. */
function seedProbe(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "sync.mjs"),
		[
			`import { createHash } from "node:crypto";`,
			`import { readFileSync } from "node:fs";`,
			`import { join, relative, resolve } from "node:path";`,
			`console.log("argv " + JSON.stringify(process.argv));`,
			`const keys = ["ALATE_HOME", "HOME", "PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALATE_API_KEY", "GH_TOKEN", "OTTR_WORKER_TOKEN"];`,
			`const seen = {};`,
			`for (const key of keys) if (process.env[key] !== undefined) seen[key] = process.env[key];`,
			`console.log("env " + JSON.stringify(seen));`,
			`const flag = process.argv.indexOf("--data");`,
			`const data = flag === -1 ? null : process.argv[flag + 1];`,
			`if (data === undefined || data === null) { console.error("probe: no --data path"); process.exit(2); }`,
			`const root = resolve(data);`,
			`const probe = join(root, "projects", "ottr", "AGENTS.md");`,
			`try {`,
			`  const bytes = readFileSync(probe);`,
			`  console.log("probe sha256 " + relative(root, probe) + " " + createHash("sha256").update(bytes).digest("hex"));`,
			`} catch {`,
			`  console.log("probe sha256 projects/ottr/AGENTS.md absent");`,
			`}`,
			`console.log("probe done");`,
			"",
		].join("\n"),
	);
}

/** A stub sync.mjs that installs into its HOME: it makes `$HOME/.agents` and
 *  writes a marker file there, so a gate run that reaches the child is visible
 *  in the target home's directory tree. */
function seedInstallProbe(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "sync.mjs"),
		[
			`import { mkdirSync, writeFileSync } from "node:fs";`,
			`import { join } from "node:path";`,
			`mkdirSync(join(process.env.HOME, ".agents"), { recursive: true });`,
			`writeFileSync(join(process.env.HOME, ".agents", "installed-by-gate"), "x");`,
			`console.log("installed");`,
			"",
		].join("\n"),
	);
}

/** A committed data dir carrying two root rules — one with the frontmatter the
 *  deployed sync.mjs requires, one without — for the real-script acceptance
 *  runs. Returns the base sha. */
function seedRuleData(dir: string): string {
	writeFileSync(
		join(dir, "rule-ok.md"),
		"---\nname: sync-gate-probe\ndescription: probe rule\n---\n\n# probe rule body\n",
	);
	writeFileSync(join(dir, "rule-bad.md"), "# no frontmatter here\n");
	sh("git init -q -b main", dir);
	sh("git config user.email t@t && git config user.name t", dir);
	sh("git add -A && git commit -qm base", dir);
	const base = execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
	sh("git checkout -q -b ott/card", dir);
	writeFileSync(
		join(dir, "rule-ok.md"),
		"---\nname: sync-gate-probe\ndescription: probe rule\n---\n\n# changed probe rule body\n",
	);
	// Both rules change on the branch, so both enter the diff-based hash set and
	// the acceptance can pin each one's outcome against the deployed script.
	writeFileSync(join(dir, "rule-bad.md"), "# still no frontmatter here\n");
	sh("git add -A && git commit -qm card", dir);
	return base;
}

function targetFor(opts: {
	root: string;
	worktree?: string;
	base?: string | null;
	project?: string;
	alateDir?: string;
	home?: string;
	extraFiles?: string[];
}): Parameters<typeof runSyncGate>[0] {
	return {
		project: opts.project ?? "agent-data",
		worktree: opts.worktree ?? join(opts.root, "wt"),
		alateDir: opts.alateDir ?? join(opts.root, "alate"),
		workspaceRoot: workspaceRootFor(join(opts.root, "agent-data")),
		home: opts.home ?? join(opts.root, "home"),
		base: opts.base === undefined ? null : opts.base,
		...(opts.extraFiles !== undefined ? { extraFiles: opts.extraFiles } : {}),
	};
}

describe("appendSyncGateRun", () => {
	test("keeps the newest records only", () => {
		const run = (at: number): SyncGateRun => ({
			at,
			code: 0,
			output: "",
			truncated: false,
			files: [],
			durationMs: 0,
		});
		let kept: SyncGateRun[] = [];
		for (let i = 0; i < SYNC_GATE_LOG_CAP + 5; i++)
			kept = appendSyncGateRun(kept, run(i));
		expect(kept.length).toBe(SYNC_GATE_LOG_CAP);
		expect(kept[0]?.at).toBe(5);
		expect(kept.at(-1)?.at).toBe(SYNC_GATE_LOG_CAP + 4);
	});
});

describe("checkCleanWorktree", () => {
	// Mutation reasons inside sealedGitBytes' spawn options, which every guard
	// run below exercises: src/syncGate.ts:352 [ArrayDeclaration] — bun's spawn
	// maps an empty stdio array to the default pipe triple and the sealed
	// status reads no stdin, so the trio's removal changes nothing observable;
	// :355 [OptionalChaining] — stdio pipes stdout and bun keeps the child's
	// streams even when the spawn itself fails, so child.stdout is never null;
	// :398 [BooleanLiteral] — with liveRefs=true the stub keeps a symbolic HEAD
	// over the symlinked real refs, which resolve the branch to the same commit
	// the written sha names, so the porcelain bytes stay identical. The :352
	// [StringLiteral] empty stdio entries and [ObjectLiteral] options loss die
	// in the runs below: the empty entries throw an Invalid stdio option
	// (bun 1.4.5), and the lost options drop the sealed cwd; :402
	// [StringLiteral] — an unknown toString encoding throws before any status
	// is compared.
	test("a committed tree passes", async () => {
		const root = freshDir("clean");
		seedWorktree(root);
		expect(
			await checkCleanWorktree(root, join(root, "alate"), join(root, "home")),
		).toEqual({ ok: true });
	});

	test("a dirty tree names the status lines", async () => {
		const root = freshDir("dirty");
		seedWorktree(root);
		writeFileSync(join(root, "projects/ottr/AGENTS.md"), "uncommitted\n");
		writeFileSync(join(root, "untracked.txt"), "x");
		const guard = await checkCleanWorktree(
			root,
			join(root, "alate"),
			join(root, "home"),
		);
		expect(guard.ok).toBe(false);
		if (!guard.ok) expect(guard.status).toContain("AGENTS.md");
	});

	test("the guard's status lines are the porcelain v1 lines", async () => {
		const root = freshDir("porcelain");
		seedWorktree(root);
		writeFileSync(join(root, "projects/ottr/AGENTS.md"), "uncommitted\n");
		// kills: src/syncGate.ts:395 [StringLiteral] — a lost --porcelain makes
		// the guard report git's long format, which never equals the machine
		// line below.
		const guard = await checkCleanWorktree(
			root,
			join(root, "alate"),
			join(root, "home"),
		);
		expect(guard.ok).toBe(false);
		if (!guard.ok) expect(guard.status).toBe(" M projects/ottr/AGENTS.md");
	});

	/** A clean-filter command that writes a marker outside every worktree: the
	 *  marker proves the command ran, and it never shows up in a tree's status. */
	const cleanFilterPlant = (
		root: string,
	): { script: string; marker: string } => {
		const script = join(root, "clean.sh");
		const marker = join(root, "planted.clean");
		writeFileSync(script, `#!/bin/sh\ncat\ntouch ${JSON.stringify(marker)}\n`);
		chmodSync(script, 0o755);
		return { script, marker };
	};

	/** Moves a tracked file's mtime a day ahead and keeps its bytes. Stat data
	 *  cannot show that the bytes are unchanged, so every status hashes the file,
	 *  and hashing runs the clean filter. Rewriting the file is no reliable
	 *  trigger: git skips the hash when the size differs, except for racy index
	 *  entries, which depend on the clock. */
	const touchTracked = (file: string): void => {
		const ahead = new Date(Date.now() + 24 * 60 * 60 * 1000);
		utimesSync(file, ahead, ahead);
	};

	/** The control: plain git runs the planted filter on the touched file, so a
	 *  marker that stays unwritten later is the guard's doing. Clears the marker. */
	const provePlantLive = (worktree: string, marker: string): void => {
		execSync("git status --porcelain", {
			cwd: worktree,
			stdio: "ignore",
			env: fixtureGitEnv(),
		});
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
	};

	test("the guard's status never runs a planted clean filter (R5-1)", async () => {
		const root = freshDir("cleanfilter");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		// The turn uid owns the worktree's .git/config and .git/info/attributes:
		// no `-c` pin can clear a filter driver (its name is the planted part),
		// and git reads info/attributes above every override.
		const { script, marker } = cleanFilterPlant(root);
		sh(`git config filter.x.clean ${JSON.stringify(script)}`, wt);
		writeFileSync(join(wt, ".git", "info", "attributes"), "* filter=x\n");
		touchTracked(join(wt, "README.md"));
		provePlantLive(wt, marker);
		// The guard's sealed spawn reads no repo config and no info/attributes,
		// so the planted driver resolves to nothing and the marker stays
		// unwritten. The touched file keeps its bytes, so the tree is clean.
		const guard = await checkCleanWorktree(
			wt,
			join(root, "alate"),
			join(root, "home"),
		);
		expect(existsSync(marker)).toBe(false);
		expect(guard).toEqual({ ok: true });
	});

	test("the guard's status never runs a filter planted in a submodule's gitdir (R5-1)", async () => {
		const root = freshDir("subfilter");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		// A checked-out submodule: git status on the superproject starts a nested
		// `git status` inside it, on the submodule's own gitdir below
		// .git/modules. The turn uid owns that gitdir too (R5-1), and the stub
		// the guard seals does not reach it: the nested process keeps the
		// command-line pins but reads the planted config and info/attributes.
		const subSrc = join(root, "subsrc");
		mkdirSync(subSrc, { recursive: true });
		sh("git init -q -b main", subSrc);
		sh("git config user.email t@t && git config user.name t", subSrc);
		writeFileSync(join(subSrc, "f.txt"), "a\n");
		sh("git add f.txt && git commit -qm sub", subSrc);
		sh(
			`git -c protocol.file.allow=always submodule add -q ${JSON.stringify(subSrc)} sub`,
			wt,
		);
		sh("git commit -qm addsub", wt);
		const { script, marker } = cleanFilterPlant(root);
		sh(`git config filter.x.clean ${JSON.stringify(script)}`, join(wt, "sub"));
		writeFileSync(
			join(wt, ".git", "modules", "sub", "info", "attributes"),
			"* filter=x\n",
		);
		touchTracked(join(wt, "sub", "f.txt"));
		provePlantLive(wt, marker);
		// The guard never starts the nested status. A submodule's work-tree
		// content is not part of the archived commit, so it does not refuse.
		const guard = await checkCleanWorktree(
			wt,
			join(root, "alate"),
			join(root, "home"),
		);
		expect(existsSync(marker)).toBe(false);
		expect(guard).toEqual({ ok: true });
	});

	test("a non-git dir refuses", async () => {
		const root = freshDir("nogit");
		mkdirSync(root, { recursive: true });
		const guard = await checkCleanWorktree(
			root,
			join(root, "alate"),
			join(root, "home"),
		);
		expect(guard).toEqual({ ok: false, error: "not a git worktree" });
	});

	test("an unborn HEAD still answers through the seal: an orphan repo passes", async () => {
		const root = freshDir("unborn");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		sh("git init -q -b main", wt);
		// stubInputs keeps the stub HEAD symbolic for an unborn branch on purpose
		// (src/worktree.ts): a checkout --orphan worktree must answer as plain git
		// does, so an empty orphan repo is clean, not a refusal.
		// mutation note: src/syncGate.ts:339 [ReturnStatement] — the fall-through
		// dereferences stub.pins (undefined on the failed stub) and throws before
		// any spawn, which the non-git-dir refusal below already kills; its
		// negation dies in "a committed tree passes".
		expect(
			await checkCleanWorktree(wt, join(root, "alate"), join(root, "home")),
		).toEqual({ ok: true });
	});

	test("a PATH without git breaks only the sealed spawn and refuses without bytes", async () => {
		const root = freshDir("spawnerr");
		seedWorktree(root);
		// The sealed spawn's PATH comes from gateEnv, which reads process.env.PATH
		// at call time, while openGitStub's own git resolves through Bun.which,
		// which still finds /usr/bin/git when PATH carries no git dir — so this
		// runtime PATH breaks exactly the sealed spawn (the "error" event,
		// src/syncGate.ts:358): the query must refuse, and no bytes may be
		// trusted.
		const saved = process.env.PATH;
		process.env.PATH = "/nonexistent-bin";
		try {
			// kills: src/syncGate.ts:358 [StringLiteral] — with the event name
			// gone, bun treats the failed spawn's "error" event as unhandled and
			// the run crashes instead of refusing.
			// mutation reason: src/syncGate.ts:358 [ArrowFunction] — bun's spawn
			// emits close(-2) after the failed spawn's "error" event, so the
			// close handler still resolves the same null an empty error handler
			// leaves (the earlier hang claim was wrong; the OTTR-1558 probe
			// confirmed the mutant survives this test).
			expect(
				await checkCleanWorktree(root, join(root, "alate"), join(root, "home")),
			).toEqual({ ok: false, error: "not a git worktree" });
		} finally {
			process.env.PATH = saved;
		}
	});

	test("the sealed stub gitdir does not outlive the guard", async () => {
		const root = freshDir("stubclose");
		seedWorktree(root);
		const head = execSync("git rev-parse HEAD", { cwd: root })
			.toString()
			.trim();
		// kills: src/syncGate.ts:363 [BlockStatement] and :364 [CallExpression]
		// — a skipped stub.close() leaves the guard's stub gitdir in the shared
		// temp dir. The scan below flags any new ottr-git-* dir whose HEAD file
		// is this worktree's resolved HEAD — a leak no parallel fixture can
		// fake, because every other fixture's bytes hash to a different sha.
		const before = new Set(
			readdirSync(tmpdir()).filter((n) => n.startsWith("ottr-git-")),
		);
		expect(
			await checkCleanWorktree(root, join(root, "alate"), join(root, "home")),
		).toEqual({ ok: true });
		const leaked = readdirSync(tmpdir())
			.filter((n) => n.startsWith("ottr-git-") && !before.has(n))
			.filter((n) => {
				try {
					return (
						readFileSync(join(tmpdir(), n, "HEAD"), "utf8") === `${head}\n`
					);
				} catch {
					return false;
				}
			});
		expect(leaked).toEqual([]);
	});
});

describe("syncGateFilesError", () => {
	test("accepts mapped paths and rejects traversal and unmapped names", () => {
		expect(syncGateFilesError(undefined)).toBe(null);
		expect(syncGateFilesError(["projects/ottr/AGENTS.md"])).toBe(null);
		expect(syncGateFilesError(["user/.omp/agent/config.yml"])).toBe(null);
		expect(syncGateFilesError(["guard.md"])).toBe(null);
		expect(syncGateFilesError("nope")).toContain("must be a list");
		expect(syncGateFilesError(["../evil"])).toContain("must not traverse");
		expect(syncGateFilesError(["projects/../../x"])).toContain(
			"must not traverse",
		);
		expect(syncGateFilesError(["/abs/path"])).toContain("must not traverse");
		expect(syncGateFilesError(["docs/readme.md"])).toContain(
			"maps to no installed location",
		);
		expect(
			syncGateFilesError(Array.from({ length: 17 }, () => "guard.md")),
		).toContain("at most 16");
	});
});

// Mutation reasons for runSyncGate's sealed head read (src/syncGate.ts): :733
// [BooleanLiteral] liveRefs — rev-parse HEAD resolves through the stub's HEAD
// file, never refs; :735 [StringLiteral] utf8 — an unknown toString encoding
// throws before the head is tested; :735 [OptionalChaining] on headOut?. and
// [0]?. — the clean guard refuses every case where headOut would be null, and
// rev-parse's first line always exists, so `?.` never differs from `.`.
describe("runSyncGate", () => {
	test("spawns the documented command inside the HEAD snapshot and records it", async () => {
		const root = freshDir("happy");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base, alateDir, home }),
		);
		// The command contract: `node <sync.mjs> --data .` exactly — the probe
		// echoes its argv, so a launcher that drops the flag fails here.
		const argvLine = record.output
			.split("\n")
			.find((l) => l.startsWith("argv "));
		expect(argvLine).toBeDefined();
		const argv = JSON.parse(argvLine!.slice("argv ".length)) as string[];
		expect(argv.slice(-2)).toEqual(["--data", "."]);
		expect(argv[1]).toBe(join(alateDir, "sync.mjs"));
		// The run pins the commit it installed.
		expect(record.head).toBe(
			execSync("git rev-parse HEAD", { cwd: wt }).toString().trim(),
		);
		expect(record.code).toBe(0);
		expect(record.truncated).toBe(false);
		expect(record.output).toContain("probe done");
		// The child saw the snapshot's HEAD bytes for its data root, not the
		// worktree's disk.
		const shaLine = record.output
			.split("\n")
			.find((l) => l.startsWith("probe sha256 "));
		expect(shaLine).toBeDefined();
		const observedSha = shaLine!.trim().split(" ").at(-1);
		expect(observedSha).toBe(shaOf("card agents\n"));
		expect(record.durationMs).toBeGreaterThanOrEqual(0);
	});

	test("an assume-unchanged edit and an ignored rule never reach the child", async () => {
		const root = freshDir("bypass");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The drilled bypass: disk bytes that git status --porcelain cannot see.
		writeFileSync(join(wt, "projects/ottr/AGENTS.md"), "PLANTED-BYTES\n");
		sh("git update-index --assume-unchanged projects/ottr/AGENTS.md", wt);
		writeFileSync(join(wt, "scratch-rule.md"), "IGNORED-BYTES\n");
		// Precondition: the guard alone is blind to both.
		const status = execSync("git status --porcelain", { cwd: wt }).toString();
		expect(status).toBe("");
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base, alateDir, home }),
		);
		expect(record.code).toBe(0);
		// The probe read the snapshot's HEAD bytes; the planted bytes never reached
		// the child's data root, and the ignored file is not in the archive at all.
		const shaLine = record.output
			.split("\n")
			.find((l) => l.startsWith("probe sha256 "));
		expect(shaLine?.endsWith(shaOf("card agents\n"))).toBe(true);
		expect(record.output).not.toContain("PLANTED-BYTES");
		expect(record.output).not.toContain("IGNORED-BYTES");
	});

	test("a worktree with no branch changes hashes only the requested extras", async () => {
		const root = freshDir("extras");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		// Back on main: the branch changed nothing, so the changed set is empty.
		sh("git checkout -q main", wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// Hashing-logic fixture: the test plants the installed twin itself, so the
		// assertion covers the gate's twin resolution and comparison, not any
		// installer's behavior.
		mkdirSync(join(home, ".omp/agent/rules"), { recursive: true });
		writeFileSync(join(home, ".omp/agent/rules/guard.md"), "base rule\n");
		const record = await runSyncGate(
			targetFor({
				root,
				worktree: wt,
				base: null,
				alateDir,
				home,
				extraFiles: ["guard.md"],
			}),
		);
		expect(record.code).toBe(0);
		expect(record.files.map((f) => f.path)).toEqual(["guard.md"]);
		// HEAD's rule bytes are what main carries.
		expect(record.files[0]?.sourceSha256).toBe(shaOf("base rule\n"));
		expect(record.files[0]?.match).toBe(true);
	});

	test("a stale installed twin records match false for the requested file", async () => {
		const root = freshDir("drift");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		sh("git checkout -q main", wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		mkdirSync(join(home, ".omp/agent/rules"), { recursive: true });
		writeFileSync(join(home, ".omp/agent/rules/guard.md"), "stale install\n");
		const record = await runSyncGate(
			targetFor({
				root,
				worktree: wt,
				base: null,
				alateDir,
				home,
				extraFiles: ["guard.md"],
			}),
		);
		expect(record.files[0]?.match).toBe(false);
		expect(record.files[0]?.sourceSha256).toBe(shaOf("base rule\n"));
		expect(record.files[0]?.installedSha256).toBe(shaOf("stale install\n"));
	});

	test("a missing sync.mjs records the refusal", async () => {
		const root = freshDir("nosync");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		mkdirSync(join(root, "alate"), { recursive: true });
		const record = await runSyncGate(targetFor({ root, worktree: wt }));
		expect(record.code).toBe(null);
		expect(record.error).toContain("no sync.mjs");
	});

	test("the gate's git never runs a planted core.fsmonitor command (R5-1)", async () => {
		const root = freshDir("fsmonitor");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The turn uid owns the worktree's .git/config: plant a live fsmonitor
		// command the way worktree.test.ts's control proves plain git executes it.
		// The script and its marker live outside the worktree, so the clean-tree
		// guard sees a committed tree and the denial under test is the pins'.
		const script = join(root, "fsmonitor.sh");
		writeFileSync(
			script,
			"#!/bin/sh\ntouch " +
				JSON.stringify(join(root, "planted.fsmonitor")) +
				"\n",
		);
		chmodSync(script, 0o755);
		sh("git config core.fsmonitor " + JSON.stringify(script), wt);
		const marker = join(root, "planted.fsmonitor");
		// Control: the plant is live — plain git status runs the command.
		execSync("git status --porcelain", {
			cwd: wt,
			stdio: "ignore",
			env: fixtureGitEnv(),
		});
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
		// The gate's pinned spawn overrides the config: the planted command cannot
		// run under the board's rights, and the gate still works.
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base: null, alateDir, home }),
		);
		expect(record.code).toBe(0);
		expect(existsSync(marker)).toBe(false);
	});

	test("a dirty worktree records the refusal with the status lines", async () => {
		const root = freshDir("guard");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		writeFileSync(join(wt, "dirty.txt"), "x");
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, alateDir, home }),
		);
		expect(record.code).toBe(null);
		expect(record.error).toContain("worktree not committed");
		expect(record.error).toContain("dirty.txt");
	});

	test("a foreign project records the refusal", async () => {
		const root = freshDir("foreign");
		const record = await runSyncGate(targetFor({ root, project: "ottr" }));
		expect(record.code).toBe(null);
		expect(record.error).toContain("agent-data");
	});

	test("a missing node binary records the spawn error", async () => {
		const root = freshDir("nonode");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The gate env pins PATH, so a PATH without node must fail the spawn into
		// an error record instead of a fake pass.
		const saved = process.env.PATH;
		process.env.PATH = "/nonexistent-bin";
		try {
			const record = await runSyncGate(
				targetFor({ root, worktree: wt, alateDir, home }),
			);
			expect(record.code).toBe(null);
			expect(record.error).toBeTruthy();
		} finally {
			process.env.PATH = saved;
		}
	});

	test("output past the cap truncates with the flag", async () => {
		const root = freshDir("cap");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		mkdirSync(alateDir, { recursive: true });
		writeFileSync(
			join(alateDir, "sync.mjs"),
			[
				"for (let i = 0; i < 4000; i++) console.log('x'.repeat(30));",
				"console.log('tail');",
				"",
			].join("\n"),
		);
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, alateDir, home: join(root, "home") }),
		);
		expect(record.code).toBe(0);
		expect(record.truncated).toBe(true);
		expect(record.output.length).toBe(GATE_OUTPUT_CAP);
		expect(record.output).not.toContain("tail");
	});
});

/** The gate home guard (OTTR-1466): a gate installs with the server's own
 *  rights, so a home that resolves inside an agent layers tree must refuse
 *  before the gate reaches any child, and the layer fixture must stay empty. */
describe("gate home guard (OTTR-1466)", () => {
	test("a layer-resolved home refuses before any child runs", async () => {
		const root = freshDir("gaterefuse");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedWorktree(wt);
		const alateDir = join(root, "alate");
		seedInstallProbe(alateDir);
		const layer = join(root, ".alate/layers/x-1");
		mkdirSync(layer, { recursive: true });
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base, alateDir, home: layer }),
		);
		expect(record.code).toBeNull();
		expect(record.error).toContain("flat home");
		expect(record.error).toContain("OTTR-1466");
		expect(record.output).toBe("");
		expect(record.files).toEqual([]);
		expect(existsSync(join(layer, ".agents"))).toBe(false);
	});

	test("a home that resolves through a symlinked .alate component refuses", () => {
		const root = freshDir("linkrefuse");
		const layer = join(root, "real/.alate/layers/x-1");
		mkdirSync(layer, { recursive: true });
		symlinkSync(layer, join(root, "alias"));
		let message = "";
		try {
			assertFlatGateHome(join(root, "alias"));
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toContain("flat home");
		expect(message).toContain(join(root, "alias"));
	});

	test("a flat home passes and a missing home stays tolerated", () => {
		const root = freshDir("flatrefuse");
		mkdirSync(join(root, "home"), { recursive: true });
		expect(() => assertFlatGateHome(join(root, "home"))).not.toThrow();
		expect(() => assertFlatGateHome(join(root, "absent"))).not.toThrow();
	});
});

/** The snapshot extract runs `git archive` over a turn-writable gitdir (R5-1):
 *  a planted `filter.<driver>.smudge` in the shared gitdir config plus a
 *  committed `.gitattributes` naming that driver would run the planted command
 *  as the board server uid while the gate extracts the snapshot. The install
 *  gate and the sync-projects gate (the post-merge check's extract path)
 *  extract the same way, so both get the same plant. */
describe("planted filter driver at the snapshot extract (R5-1)", () => {
	/** Commits a `.gitattributes` naming filter driver x and plants the
	 *  driver's smudge command in the worktree's own gitdir config; the script
	 *  and its marker live outside the worktree, so the clean-tree guard sees a
	 *  committed tree. Returns the marker path. */
	const plantFilter = (root: string, wt: string): string => {
		sh(
			"printf '* filter=x\\n' > .gitattributes && git add .gitattributes && git commit -qm attrs",
			wt,
		);
		const script = join(root, "smudge.sh");
		writeFileSync(
			script,
			"#!/bin/sh\ncat >/dev/null\ntouch " +
				JSON.stringify(join(root, "planted.smudge")) +
				"\n",
		);
		chmodSync(script, 0o755);
		sh("git config filter.x.smudge " + JSON.stringify(script), wt);
		return join(root, "planted.smudge");
	};

	/** The plant is live: plain `git archive` runs the smudge command for the
	 *  committed attributes (probe 2026-11-30, git 2.47.3). */
	const provePlant = (wt: string, marker: string): void => {
		execSync("git archive HEAD", {
			cwd: wt,
			stdio: "ignore",
			env: fixtureGitEnv(),
		});
		expect(existsSync(marker)).toBe(true);
		rmSync(marker);
	};

	test("the install gate's archive never runs the planted smudge command", async () => {
		const root = freshDir("filter");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		const marker = plantFilter(root, wt);
		provePlant(wt, marker);
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base: null, alateDir, home }),
		);
		expect(record.code).toBe(0);
		expect(existsSync(marker)).toBe(false);
		// The child saw the committed blob bytes, not a smudged rewrite.
		const shaLine = record.output
			.split("\n")
			.find((l) => l.startsWith("probe sha256 "));
		expect(shaLine).toBeDefined();
		expect(shaLine!.trim().split(" ").at(-1)).toBe(shaOf("card agents\n"));
	});

	test("the sync-projects gate's archive never runs the planted smudge command", async () => {
		const root = freshDir("filter-sp");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		const marker = plantFilter(root, wt);
		provePlant(wt, marker);
		// The installed twin matches the committed bytes (the install contract
		// maps projects/ottr/AGENTS.md to the ottr project checkout beside the
		// agent-data checkout), so the run can only pass when the snapshot
		// carries the committed blob bytes.
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr/AGENTS.md"), "card agents\n");
		const record = await runSyncProjectsGate({
			project: "agent-data",
			worktree: wt,
			alateDir,
			home,
			workspaceRoot: workspaceRootFor(join(root, "agent-data")),
			dataProject: "ottr",
			ref: "head",
		});
		expect(record.code).toBe(0);
		expect(existsSync(marker)).toBe(false);
		const file = record.files.find((f) => f.path === "projects/ottr/AGENTS.md");
		expect(file?.sourceSha256).toBe(shaOf("card agents\n"));
	});
});

describe("gate child env pinning", () => {
	test("the child's env takes ALATE_HOME and HOME from the gate target; server-env secrets never reach it", async () => {
		const root = freshDir("envpin");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The production server env carries credentials (OTTR-1305's leak class):
		// plant sentinels so an allowlist regression that leaks process.env into
		// the child cannot pass silently. Restored in every path.
		const planted: Record<string, string> = {
			ALATE_API_KEY: "PLANTED-ALATE-KEY",
			GH_TOKEN: "PLANTED-GH-TOKEN",
			OTTR_WORKER_TOKEN: "PLANTED-WORKER-TOKEN",
		};
		const saved: Record<string, string | undefined> = {};
		for (const [key, value] of Object.entries(planted)) {
			saved[key] = process.env[key];
			process.env[key] = value;
		}
		try {
			const record = await runSyncGate(
				targetFor({ root, worktree: wt, alateDir, home }),
			);
			expect(record.code).toBe(0);
			const envLine = record.output
				.split("\n")
				.find((l) => l.startsWith("env "));
			expect(envLine).toBeDefined();
			const child = JSON.parse(envLine!.slice("env ".length)) as Record<
				string,
				string
			>;
			// The pin: both install-target roots come from the gate target's own
			// dirs. A gateEnv that passes process.env.HOME through again fails the
			// HOME equality with the server's real home.
			expect(child.ALATE_HOME).toBe(alateDir);
			expect(child.HOME).toBe(home);
			expect(child.PATH).toBe(process.env.PATH);
			// Nothing beyond the documented allowlist rides: no planted secret key
			// and no planted value anywhere in the recorded output.
			expect(child.ALATE_API_KEY).toBeUndefined();
			expect(child.GH_TOKEN).toBeUndefined();
			expect(child.OTTR_WORKER_TOKEN).toBeUndefined();
			expect(record.output).not.toContain("PLANTED-");
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

// Mutation reasons for changedFiles' sealed diff (src/syncGate.ts), which the
// stale-skip and changed-classification runs below exercise: :603
// [BooleanLiteral] liveRefs — the diff names two pinned shas and resolves no
// ref names, so the refs symlink changes nothing; :610 [StringLiteral] utf8 —
// an unknown toString encoding throws before any diff is read; :609
// [MethodExpression] and :612 [ConditionalExpression] and [StringLiteral] —
// git's -z diff always ends in NUL, so the split keeps one empty tail entry,
// and that entry maps to no installed twin (installedTwin returns null for "")
// and appears in no snapshot walk, so it reaches no decision; the
// [EqualityOperator] and [StringLiteral] "\0" mutants die in the tests below.
describe("stale-source skip (OTTR-1305)", () => {
	test("an unchanged projects path whose twin differs is skipped: the child never sees the branch's bytes", async () => {
		const root = freshDir("stale");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedStaleWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The live twins: AGENTS.md gained fresher content after the fork, NOTES.md
		// matches the branch bytes, the root rule drifted (outside the guard's
		// scope), and the branch-changed user file drifted too.
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr", "AGENTS.md"), "fresh live agents\n");
		writeFileSync(join(root, "ottr", "NOTES.md"), "base notes\n");
		mkdirSync(join(home, ".omp/agent/rules"), { recursive: true });
		writeFileSync(join(home, ".omp/agent/rules/guard.md"), "fresh rule\n");
		writeFileSync(join(home, ".omp/agent/config.yml"), "stale user\n");
		const record = await runSyncGate(
			targetFor({
				root,
				worktree: wt,
				base,
				alateDir,
				home,
				extraFiles: ["guard.md", "projects/ottr/NOTES.md"],
			}),
		);
		expect(record.code).toBe(0);
		// Exactly the unchanged, drifted projects path is declined.
		expect(record.skipped).toEqual([
			{ path: "projects/ottr/AGENTS.md", reason: STALE_SOURCE_SKIP_REASON },
		]);
		const byPath = new Map(record.files.map((f) => [f.path, f]));
		// The skipped path keeps its pre-run hashes: the record still shows the
		// stale bytes the gate refused to install.
		expect(byPath.get("projects/ottr/AGENTS.md")?.sourceSha256).toBe(
			shaOf("base agents\n"),
		);
		expect(byPath.get("projects/ottr/AGENTS.md")?.installedSha256).toBe(
			shaOf("fresh live agents\n"),
		);
		expect(byPath.get("projects/ottr/AGENTS.md")?.match).toBe(false);
		// The identical twin is not skipped; the out-of-scope root rule keeps the
		// plain behavior (hashed, never skipped).
		expect(byPath.get("projects/ottr/NOTES.md")?.match).toBe(true);
		expect(byPath.get("guard.md")?.match).toBe(false);
		// Nothing was installed for the skipped path: the twin keeps its bytes.
		expect(readFileSync(join(root, "ottr", "AGENTS.md"), "utf8")).toBe(
			"fresh live agents\n",
		);
		// And the child never saw the stale bytes: the probe hashed the snapshot's
		// AGENTS.md after the gate restored the twin's bytes there.
		const shaLine = record.output
			.split("\n")
			.find((l) => l.startsWith("probe sha256 "));
		expect(shaLine?.endsWith(shaOf("fresh live agents\n"))).toBe(true);
	});

	test("a path the card changed installs normally even when its twin differs", async () => {
		const root = freshDir("proceed");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedWorktree(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr", "AGENTS.md"), "fresh live agents\n");
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base, alateDir, home }),
		);
		expect(record.code).toBe(0);
		// No skip: the branch changed the path, so its bytes are the evidence the
		// gate exists to install.
		expect(record.skipped).toBeUndefined();
		const byPath = new Map(record.files.map((f) => [f.path, f]));
		expect(byPath.get("projects/ottr/AGENTS.md")?.sourceSha256).toBe(
			shaOf("card agents\n"),
		);
		expect(byPath.get("projects/ottr/AGENTS.md")?.installedSha256).toBe(
			shaOf("fresh live agents\n"),
		);
		// The child received the branch's bytes, not the twin's.
		const shaLine = record.output
			.split("\n")
			.find((l) => l.startsWith("probe sha256 "));
		expect(shaLine?.endsWith(shaOf("card agents\n"))).toBe(true);
	});
});

describe("changed-file classification", () => {
	test("unicode, quoted, and trailing-space names keep their branch changes (no skip)", async () => {
		const root = freshDir("names");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedHostileNames(wt);
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		// The live twins all drifted, so any name the parser corrupts fails the
		// changed-set membership and wrongly turns the card's change into a skip.
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr", "文档.md"), "live unicode\n");
		writeFileSync(join(root, "ottr", 'we"ird.md'), "live quoted\n");
		writeFileSync(join(root, "ottr", "trailing .md"), "live inner space\n");
		writeFileSync(join(root, "ottr", "trailing.md "), "live end space\n");
		const record = await runSyncGate(
			targetFor({ root, worktree: wt, base, alateDir, home }),
		);
		expect(record.code).toBe(0);
		// The card changed every one of these paths, so the guard must skip none.
		expect(record.skipped).toBeUndefined();
		const byPath = new Map(record.files.map((f) => [f.path, f]));
		const expected: [string, string, string][] = [
			["projects/ottr/文档.md", "unicode card\n", "live unicode\n"],
			['projects/ottr/we"ird.md', "quoted card\n", "live quoted\n"],
			[
				"projects/ottr/trailing .md",
				"inner space card\n",
				"live inner space\n",
			],
			["projects/ottr/trailing.md ", "end space card\n", "live end space\n"],
		];
		for (const [path, source, twin] of expected) {
			expect(byPath.get(path)?.sourceSha256).toBe(shaOf(source));
			expect(byPath.get(path)?.installedSha256).toBe(shaOf(twin));
			expect(byPath.get(path)?.match).toBe(false);
		}
		expect(record.files.map((f) => f.path).sort()).toEqual(
			expected.map(([path]) => path).sort(),
		);
	});

	test("the changed set describes the archived commit, not a HEAD that moved mid-run", async () => {
		const root = freshDir("pinhead");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const base = seedTwoFiles(wt);
		// The commit the gate will capture and archive: branch HEAD before the run.
		const card = execSync("git rev-parse HEAD", { cwd: wt }).toString().trim();
		const alateDir = join(root, "alate");
		const home = join(root, "home");
		seedProbe(alateDir);
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr", "AGENTS.md"), "fresh live agents\n");
		writeFileSync(join(root, "ottr", "notes.md"), "fresh notes\n");
		// A git shim that forces the race deterministically: when the gate's diff
		// spawn arrives, the shim first commits c3 in the worktree (moving HEAD
		// past the archived commit) and only then delegates to the real git. A
		// changed set read from the mutable HEAD ref then classifies c3's
		// notes.md change into the snapshot's run; the pinned sha keeps it out.
		// The commit strips the gate child's repo-relocating env (GIT_DIR and
		// friends — the sealed spawn rides them, worktree.ts): the mid-run
		// committer models an external actor, which carries none of it.
		const realGit = execSync("which git", { cwd: root }).toString().trim();
		const shimDir = freshDir("shim");
		const shim = join(shimDir, "git");
		writeFileSync(
			shim,
			[
				"#!/bin/sh",
				`unset ${GIT_REPO_ENV.join(" ")}`,
				'case "$*" in',
				"*--name-only*)",
				`printf 'c3 notes\\n' > ${JSON.stringify(join(wt, "projects/ottr/notes.md"))}`,
				`${realGit} -C ${JSON.stringify(wt)} add -A`,
				`${realGit} -C ${JSON.stringify(wt)} commit -qm c3`,
				";;",
				"esac",
				`exec ${realGit} "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(shim, 0o755);
		const savedPath = process.env.PATH;
		process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
		try {
			const record = await runSyncGate(
				targetFor({ root, worktree: wt, base, alateDir, home }),
			);
			expect(record.code).toBe(0);
			// Control: the shim really moved the worktree's HEAD mid-run.
			const headAfter = execSync("git rev-parse HEAD", {
				cwd: wt,
			})
				.toString()
				.trim();
			expect(headAfter).not.toBe(base);
			// The run pinned and archived the pre-race commit, never the moved ref.
			expect(record.head).toBe(card);
			expect(record.head).not.toBe(headAfter);
			// notes.md is unchanged in the archived commit and its twin drifted, so
			// the guard must skip it — a mutable-HEAD diff would see c3's change and
			// wrongly let the child install the snapshot's stale bytes there.
			expect(record.skipped).toEqual([
				{ path: "projects/ottr/notes.md", reason: STALE_SOURCE_SKIP_REASON },
			]);
			// The card's own change classifies normally against the pinned commit.
			const byPath = new Map(record.files.map((f) => [f.path, f]));
			expect(byPath.get("projects/ottr/AGENTS.md")?.sourceSha256).toBe(
				shaOf("card agents\n"),
			);
			expect(byPath.get("projects/ottr/notes.md")?.sourceSha256).toBe(
				shaOf("base notes\n"),
			);
		} finally {
			process.env.PATH = savedPath;
		}
	});
});

// Acceptance against the deployed installer: the real /workspace/alate/sync.mjs
// runs (copied into an isolated ALATE_HOME fixture, with isolated install
// targets), so the tests prove the gate's integration with the actual script's
// contract — it processes only root rules and rejects files without frontmatter
// — and never a replacement's behavior. Where the alate checkout is not
// readable, they skip visibly with that reason instead of passing vacuously.

describe("real sync.mjs acceptance", () => {
	test.skipIf(!realReadable)(
		"the gate runs the deployed script: root rules install, frontmatter-less files do not (skips where /workspace/alate is unreadable)",
		async () => {
			if (!realReadable)
				console.warn(
					`skip: the real ${REAL_SYNC} is not readable from this uid (${typeof process.getuid === "function" ? process.getuid() : "?"}); the acceptance run needs the board's root-side check environment`,
				);
			const root = freshDir("real");
			const wt = join(root, "wt");
			mkdirSync(wt, { recursive: true });
			const base = seedRuleData(wt);
			const alateDir = join(root, "alate");
			const home = join(root, "home");
			// Isolated ALATE_HOME (the fixture dir carries the real script) and an
			// isolated install home; the workspace root is a temp dir too.
			useRealSync(alateDir);
			const record = await runSyncGate(
				targetFor({ root, worktree: wt, base, alateDir, home }),
			);
			// A real spawn happened and was recorded against the pinned commit.
			expect(record.code).not.toBe(null);
			expect(record.head).toBe(
				execSync("git rev-parse HEAD", { cwd: wt }).toString().trim(),
			);
			expect(record.output).not.toBe("");
			// Both rule paths are contract-mapped, so the record hashes their
			// snapshot sources.
			const byPath = new Map(record.files.map((f) => [f.path, f]));
			expect(byPath.get("rule-ok.md")?.sourceSha256).toBe(
				shaOf(
					"---\nname: sync-gate-probe\ndescription: probe rule\n---\n\n# changed probe rule body\n",
				),
			);
			expect(byPath.get("rule-bad.md")?.sourceSha256).toBe(
				shaOf("# still no frontmatter here\n"),
			);
			// The deployed script rejects frontmatter-less files: nothing installs to
			// the rule twin location for rule-bad.md.
			expect(existsSync(join(home, ".omp/agent/rules/rule-bad.md"))).toBe(
				false,
			);
			// The deployed script processes root rules with frontmatter: the valid
			// rule's twin exists, carries the committed bytes, and the record's
			// hash comparison says so — unconditionally, so a regression in the
			// launcher, the snapshot, or the hashing cannot pass vacuously.
			const ok = byPath.get("rule-ok.md");
			expect(ok?.installedSha256).not.toBeNull();
			expect(ok?.match).toBe(true);
			expect(
				readFileSync(join(home, ".omp/agent/rules/rule-ok.md"), "utf8"),
			).toBe(
				"---\nname: sync-gate-probe\ndescription: probe rule\n---\n\n# changed probe rule body\n",
			);
		},
	);
});

describe("runSyncGateQueued", () => {
	test("two runs for one project serialize in call order", async () => {
		const root = freshDir("queue");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		const alateDir = join(root, "alate");
		mkdirSync(alateDir, { recursive: true });
		const marker = join(root, "order.txt");
		writeFileSync(
			join(alateDir, "sync.mjs"),
			[
				`import { appendFileSync } from "node:fs";`,
				`const marker = ${JSON.stringify(marker)};`,
				`const tag = process.pid;`,
				// The script sleeps between its own markers, so a second run that
				// starts inside the window would interleave its lines if the queue
				// did not serialize. The pid tags each run: the gate env is an
				// allowlist, so no test-set variable can ride in.
				`appendFileSync(marker, "start " + tag + "\\n");`,
				`await new Promise((r) => setTimeout(r, 300));`,
				`appendFileSync(marker, "end " + tag + "\\n");`,
				`console.log(String(tag));`,
				"",
			].join("\n"),
		);
		// Deterministic overlap attempt without a guessed wait: poll the marker
		// file for the first run's start line (the subprocess exposes no event
		// channel), then fire the second call. A broken queue interleaves the
		// lines and fails the pairing asserts below; the queue keeps them apart.
		const until = async (text: string): Promise<void> => {
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				if (existsSync(marker) && readFileSync(marker, "utf8").includes(text))
					return;
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error(`marker never reached ${text}`);
		};
		const first = runSyncGateQueued(
			targetFor({ root, worktree: wt, alateDir, home: join(root, "home") }),
		);
		await until("start ");
		const second = runSyncGateQueued(
			targetFor({ root, worktree: wt, alateDir, home: join(root, "home") }),
		);
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1.code).toBe(0);
		expect(r2.code).toBe(0);
		const lines = readFileSync(marker, "utf8").trim().split("\n");
		// Two tagged runs, never interleaved: the second run's start marker can
		// only land after the first run's end marker when the queue serializes.
		expect(lines.length).toBe(4);
		const tagOf = (line: string, word: string): string =>
			line.startsWith(`${word} `) ? line.slice(word.length + 1) : "";
		const a = tagOf(lines[0]!, "start");
		expect(a).not.toBe("");
		expect(tagOf(lines[1]!, "end")).toBe(a);
		const b = tagOf(lines[2]!, "start");
		expect(b).not.toBe("");
		expect(b).not.toBe(a);
		expect(tagOf(lines[3]!, "end")).toBe(b);
	});
});

describe("agent-data uid cannot write the alate checkout", () => {
	const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
	const rootTest = isRoot ? test : test.skip;

	test("the two projects derive different turn uids", () => {
		expect(projectTurnUid("agent-data").uid).not.toBe(
			projectTurnUid("alate").uid,
		);
	});

	rootTest(
		"a traversable workspace keeps the mode-700 alate dir closed to the agent-data uid [requires uid 0]",
		async () => {
			const root = freshDir("uid", true);
			// The workspace root mirrors the live layout: traversable, so the
			// boundary under test is the alate dir's own permissions, never the
			// parent's.
			chmodSync(root, 0o755);
			const alateDir = join(root, "alate");
			mkdirSync(alateDir, { recursive: true });
			const alateIds = projectTurnUid("alate");
			const agentIds = projectTurnUid("agent-data");
			expect(agentIds.uid).not.toBe(alateIds.uid);
			chownSync(alateDir, alateIds.uid, alateIds.gid);
			chmodSync(alateDir, 0o700);
			const script = `require("node:fs").writeFileSync(${JSON.stringify(join(alateDir, "x"))}, "x");`;
			const runChild = (uid?: number, gid?: number): Promise<number> => {
				const { promise, resolve } = Promise.withResolvers<number>();
				const child = spawn(process.execPath, ["-e", script], {
					...(uid !== undefined ? { uid, gid } : {}),
					stdio: ["ignore", "ignore", "ignore"],
				});
				child.on("error", () => resolve(-1));
				child.on("close", (code) => resolve(code ?? -1));
				return promise;
			};
			// The agent-data uid traverses the workspace but cannot create the file:
			// the gate gives a turn no rights on another project's checkout.
			expect(await runChild(agentIds.uid, agentIds.gid)).not.toBe(0);
			expect(existsSync(join(alateDir, "x"))).toBe(false);
			// Positive control under the alate uid: the same write succeeds for the
			// dir's owner, so the denial is permission-shaped, not a broken fixture.
			expect(await runChild(alateIds.uid, alateIds.gid)).toBe(0);
			expect(existsSync(join(alateDir, "x"))).toBe(true);
		},
	);
});

/** The read gates resolve their ref through sealedGitBytes: ref main rides
 *  liveRefs=true because the sealed stub's refs dir is empty and ref names
 *  resolve only through the symlinked real refs (src/syncGate.ts:844). */
describe("read gates resolve refs through the sealed stub", () => {
	// mutation reason: src/syncGate.ts:844 [StringLiteral] — startsWith("") rides
	// liveRefs on every rev: HEAD still resolves to the same commit without the
	// symlinked refs (the stub's written sha) as with them (a symbolic HEAD over
	// the symlinked real refs), `<sha>^{commit}` names no ref, and
	// refs/heads/main already passes true, so nothing observable changes;
	// src/syncGate.ts:846 [MethodExpression] x2 — git's rev-parse stdout is one
	// `<sha>\n` line, the whole-buffer trim already cleans that line and the
	// per-line trim cleans it when the whole-buffer trim is gone, so either
	// trim's removal changes no head; :846 [StringLiteral] — the ?? fallback
	// fires only on a failed query, and head is then only tested against the
	// sha regex, whose refusal names rev, never head; :846 [StringLiteral] utf8
	// — an unknown toString encoding throws before the head is tested; :846
	// [OptionalChaining] on [0]?. — split("\n")[0] always exists when the chain
	// runs because the null `out` case short-circuits before it (the `out?.`
	// removal dies in the refusal test below).
	test("a missing refs/heads/main records the exact refusal", async () => {
		const root = freshDir("nomain");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		sh("git init -q -b ott/card", wt);
		sh(
			"git config user.email t@t && git config user.name t && git commit -qm base --allow-empty",
			wt,
		);
		// kills: src/syncGate.ts:846 [OptionalChaining] — without `?.` the null
		// query result throws instead of recording the refusal.
		const record = await runSyncProjectsGate({
			project: "agent-data",
			worktree: wt,
			alateDir: join(root, "alate"),
			home: join(root, "home"),
			workspaceRoot: workspaceRootFor(join(root, "agent-data")),
			dataProject: "ottr",
			ref: "main",
		});
		expect(record.code).toBe(null);
		expect(record.error).toBe(
			"cannot resolve refs/heads/main to a commit; nothing to read",
		);
		expect(record.head).toBeUndefined();
	});

	test("ref main resolves through the stub's live refs and hashes main's tree", async () => {
		const root = freshDir("mainref");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		mkdirSync(join(root, "ottr"), { recursive: true });
		writeFileSync(join(root, "ottr/AGENTS.md"), "base agents\n");
		const record = await runSyncProjectsGate({
			project: "agent-data",
			worktree: wt,
			alateDir: join(root, "alate"),
			home: join(root, "home"),
			workspaceRoot: workspaceRootFor(join(root, "agent-data")),
			dataProject: "ottr",
			ref: "main",
		});
		expect(record.code).toBe(0);
		expect(record.head).toBe(
			execSync("git rev-parse main", { cwd: wt }).toString().trim(),
		);
		expect(record.files).toEqual([
			{
				path: "projects/ottr/AGENTS.md",
				sourceSha256: shaOf("base agents\n"),
				installedSha256: shaOf("base agents\n"),
				match: true,
			},
		]);
	});
});

/** The agent-data-sync gate reads the source AGENTS.md from the ref's commit
 *  through sealedGitBytes (src/syncGate.ts:952), so the sealed spawn's
 *  failure modes surface as the gate's problem lines. */
describe("agent-data-sync gate", () => {
	// mutation reason: src/syncGate.ts:957 [BooleanLiteral] — `git show
	// <sha>:<path>` reads a blob by object id, never refs, so liveRefs changes
	// nothing observable.
	const seedAgentDataMain = (dir: string): void => {
		mkdirSync(dir, { recursive: true });
		sh("git init -q -b main", dir);
		sh(
			"git config user.email t@t && git config user.name t && git commit -qm base --allow-empty",
			dir,
		);
	};

	test("a matching machine copy passes with the ok line", async () => {
		const root = freshDir("adhappy");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		seedWorktree(wt);
		seedAgentDataMain(join(root, "agent-data"));
		const ottrDir = join(root, "ottr-machine");
		mkdirSync(ottrDir, { recursive: true });
		writeFileSync(join(ottrDir, "AGENTS.md"), "card agents\n");
		// kills: src/syncGate.ts:954 [StringLiteral] — a lost `show` subcommand
		// fails the sealed query and turns the pass into a problem record;
		// src/syncGate.ts:954 [ArrayDeclaration] — the emptied args list fails
		// the query the same way.
		const record = await runAgentDataSyncGate({
			project: "agent-data",
			worktree: wt,
			alateDir: join(root, "alate"),
			home: join(root, "home"),
			ref: "head",
			agentDataDir: join(root, "agent-data"),
			ottrDir,
		});
		expect(record.code).toBe(0);
		expect(record.head).toBe(
			execSync("git rev-parse HEAD", { cwd: wt }).toString().trim(),
		);
		expect(record.truncated).toBe(false);
		expect(record.output).toBe(`${AGENT_DATA_SYNC_OK}\n`);
		expect(record.files).toEqual([
			{
				path: "projects/ottr/AGENTS.md",
				sourceSha256: shaOf("card agents\n"),
				installedSha256: shaOf("card agents\n"),
				match: true,
			},
		]);
	});

	test("a missing blob fails the sealed query instead of a promisor fetch", async () => {
		const root = freshDir("lazyfetch");
		// The promisor remote (a local file:// checkout) holds the blob; the gate
		// target holds the commit and trees only — a blob:none fetch with no
		// checkout. The sealed `git show` must fail its query (GIT_NO_LAZY_FETCH=1,
		// src/syncGate.ts:346) instead of fetching the blob through the promisor
		// remote config the stub copies.
		const src = join(root, "src");
		mkdirSync(join(src, "projects/ottr"), { recursive: true });
		writeFileSync(join(src, "projects/ottr/AGENTS.md"), "source agents\n");
		sh("git init -q -b main", src);
		sh(
			"git config user.email t@t && git config user.name t && git config uploadpack.allowFilter true",
			src,
		);
		sh("git add -A && git commit -qm base", src);
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		sh("git init -q -b seed", wt);
		sh(`git remote add origin file://${src}`, wt);
		sh(
			"git config remote.origin.promisor true && git config extensions.partialclone origin",
			wt,
		);
		sh("git fetch --filter=blob:none origin refs/heads/main", wt);
		const head = execSync("git rev-parse FETCH_HEAD", { cwd: wt })
			.toString()
			.trim();
		sh(
			`git update-ref refs/heads/main ${head} && git symbolic-ref HEAD refs/heads/main`,
			wt,
		);
		// The committed file lands in the worktree and the index is rebuilt from
		// the tree (git reset --mixed needs trees only), so the clean-tree guard
		// sees stat-matched entries and hashes nothing — the blob stays absent.
		mkdirSync(join(wt, "projects/ottr"), { recursive: true });
		writeFileSync(join(wt, "projects/ottr/AGENTS.md"), "source agents\n");
		sh("git reset -q --mixed", wt);
		// Fixture sanity: the guard's plain status is clean and the blob is
		// truly absent from the target's object store.
		expect(
			execSync("git status --porcelain", {
				cwd: wt,
				env: fixtureGitEnv(),
			}).toString(),
		).toBe("");
		expect(() =>
			sh(
				`GIT_NO_LAZY_FETCH=1 git cat-file -e ${head}:projects/ottr/AGENTS.md`,
				wt,
			),
		).toThrow();
		seedAgentDataMain(join(root, "agent-data"));
		const ottrDir = join(root, "ottr-machine");
		mkdirSync(ottrDir, { recursive: true });
		writeFileSync(join(ottrDir, "AGENTS.md"), "source agents\n");
		// kills: src/syncGate.ts:346 [StringLiteral] — with the lazy fetch
		// enabled, `git show` fetches the blob from the file:// remote and the
		// gate passes where it must refuse;
		// src/syncGate.ts:360 [ConditionalExpression] and
		// src/syncGate.ts:360 [EqualityOperator] — returning the collected bytes
		// for a failed close makes an empty source pass as present, which the
		// exact problem line and the null sourceSha256 below both refuse.
		const record = await runAgentDataSyncGate({
			project: "agent-data",
			worktree: wt,
			alateDir: join(root, "alate"),
			home: join(root, "home"),
			ref: "head",
			agentDataDir: join(root, "agent-data"),
			ottrDir,
		});
		expect(record.code).toBe(1);
		expect(record.head).toBe(head);
		expect(record.output).toBe(
			`${AGENT_DATA_SYNC_HEADER}\n  missing AGENTS.md copy: ${head}:projects/ottr/AGENTS.md\n`,
		);
		expect(record.files).toEqual([
			{
				path: "projects/ottr/AGENTS.md",
				sourceSha256: null,
				installedSha256: shaOf("source agents\n"),
				match: false,
			},
		]);
	});
});

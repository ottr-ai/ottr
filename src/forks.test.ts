import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	branchHash,
	collectRange,
	createForkWatcher,
	createPatchBudget,
	defaultGit,
	ensureCache,
	FORK_GATES,
	type ForkProject,
	fetchFork,
	forkSummary,
	forkUrl,
	type GhFn,
	type GitFn,
	listBranchHeads,
	listForks,
	parseForkPage,
	rangeCommits,
} from "./forks.ts";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { ProjectStore } from "./store.ts";
import fc from "./test/properties.ts";
import type { ForkAnalysisResult } from "./types.ts";
import { git, gitExe, spawnPiped } from "./worktree.ts";

let root: string;
const stores: ProjectStore[] = [];

async function initStore(path: string): Promise<ProjectStore> {
	const store = await ProjectStore.init(path);
	stores.push(store);
	return store;
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "ottr-forks-"));
});

afterAll(async () => {
	for (const store of stores) await store.close();
	rmSync(root, { recursive: true, force: true });
	// The accumulated stores take over the 5 s default hook timeout to close.
}, 30000);

function run(allArgs: string[], cwd: string, env?: Record<string, string>) {
	// Fixtures pass the repo dir as the last arg and as cwd; git only needs one.
	const args =
		allArgs[allArgs.length - 1] === cwd ? allArgs.slice(0, -1) : allArgs;
	// spawnPiped (not git()) so fixtures can pin GIT_COMMITTER_DATE for rewrites.
	const fullEnv: Record<string, string | undefined> = { ...fixtureGitEnv() };
	if (env?.date) fullEnv.GIT_COMMITTER_DATE = env.date;
	return spawnPiped(
		[gitExe(), "-c", "user.email=t@t", "-c", "user.name=t", ...args],
		cwd,
		60_000,
		fullEnv,
	).then((r) => {
		if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	});
}

function mkRepo(name: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

async function initUpstream(name: string): Promise<string> {
	const dir = mkRepo(name);
	await run(["init", "-q", "-b", "main", dir], dir);
	await run(["commit", "--allow-empty", "-m", "base", dir], dir);
	return dir;
}

async function shaOf(dir: string, ref = "HEAD"): Promise<string> {
	return run(["rev-parse", ref], dir);
}

/** Real git with the GitHub fork URL remapped to a local fixture path. */
function localGit(forkPath: string): GitFn {
	return (args, cwd, timeoutMs, maxOutputBytes) =>
		git(
			args.map((a) => (a === "https://github.com/o/r.git" ? forkPath : a)),
			cwd,
			timeoutMs,
			undefined,
			undefined,
			undefined,
			maxOutputBytes,
		);
}

/** localGit plus file transport: the fixture fork is a local path, not github.com. */
function localFileGit(forkPath: string): GitFn {
	return async (args, cwd, timeoutMs, maxOutputBytes) => {
		const at = args.indexOf("fetch");
		if (at >= 0)
			args = [
				...args.slice(0, at),
				"-c",
				"protocol.file.allow=always",
				...args.slice(at),
			];
		return localGit(forkPath)(args, cwd, timeoutMs, maxOutputBytes);
	};
}

function forkPageEntry(id: number, size = 100) {
	return {
		id,
		owner: { login: "o" },
		name: "r",
		default_branch: "main",
		pushed_at: "2026-01-01T00:00:00Z",
		size,
	};
}

describe("parseForkPage", () => {
	test("keeps valid entries and drops invalid ones", () => {
		const forks = parseForkPage([
			forkPageEntry(1),
			{ id: 0, owner: { login: "o" }, name: "r" },
			{ id: 2, owner: { login: "o" }, name: ".hidden" },
			{ id: 3, owner: { login: "bad login" }, name: "r" },
			{ id: "x", owner: { login: "o" }, name: "r" },
			{ id: 4, owner: "o", name: "r" },
			{ id: 5, owner: { login: "o" }, name: "r", pushed_at: "not a date" },
			null,
			"nope",
		]);
		expect(forks.length).toBe(2);
		expect(forks[0]).toEqual({
			id: 1,
			owner: "o",
			name: "r",
			defaultBranch: "main",
			pushedAt: Date.parse("2026-01-01T00:00:00Z"),
			sizeKb: 100,
		});
		expect(forks[1]!.id).toBe(5);
		expect(forks[1]!.pushedAt).toBeNull();
		expect(forks[1]!.sizeKb).toBeNull();
	});
	test("non-array body yields empty", () => {
		expect(parseForkPage({ message: "no" })).toEqual([]);
	});
});

describe("forkUrl", () => {
	test("builds the URL from validated fields only", () => {
		expect(forkUrl(parseForkPage([forkPageEntry(9)])[0]!)).toBe(
			"https://github.com/o/r.git",
		);
	});

	test("follows OTTR_GITHUB_HOST", () => {
		const saved = process.env.OTTR_GITHUB_HOST;
		try {
			process.env.OTTR_GITHUB_HOST = "acme.ghe.com";
			expect(forkUrl(parseForkPage([forkPageEntry(9)])[0]!)).toBe(
				"https://acme.ghe.com/o/r.git",
			);
		} finally {
			if (saved === undefined) delete process.env.OTTR_GITHUB_HOST;
			else process.env.OTTR_GITHUB_HOST = saved;
		}
	});
});

describe("branchHash", () => {
	test("is the first 16 hex of sha256", () => {
		expect(branchHash("main")).toMatch(/^[0-9a-f]{16}$/);
		expect(branchHash("main")).toBe(branchHash("main"));
		expect(branchHash("main")).not.toBe(branchHash("dev"));
	});
});

describe("forkSummary", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const now = 1_800_000_000_000;
	const fork = (owner: string, name: string, pushedAt: number | null) => ({
		id: 1,
		owner,
		name,
		defaultBranch: null,
		pushedAt,
		sizeKb: null,
	});

	test("active counts only forks pushed within 90 days, with boundary values", () => {
		const inside = fork("a", "edge-in", now - 90 * DAY + 1);
		const outside = fork("b", "edge-out", now - 90 * DAY - 1);
		const exactly = fork("c", "edge-at", now - 90 * DAY);
		const s = forkSummary([inside, outside, exactly], now);
		// "within 90 days" includes the cutoff itself, excludes anything older.
		expect(s.active).toBe(2);
	});

	test("null pushedAt is never active and never in recent", () => {
		const s = forkSummary([fork("a", "ghost", null)], now);
		expect(s.forks).toBe(1);
		expect(s.active).toBe(0);
		expect(s.recent).toEqual([]);
	});

	test("recent is capped at five and sorted newest first", () => {
		const forks = [
			fork("o", "old", now - 50 * DAY),
			fork("o", "newest", now - DAY),
			fork("o", "no-date", null),
			fork("o", "second", now - 2 * DAY),
			fork("o", "fourth", now - 4 * DAY),
			fork("o", "fifth", now - 5 * DAY),
			fork("o", "third", now - 3 * DAY),
		];
		const s = forkSummary(forks, now);
		expect(s.recent.map((f) => f.name)).toEqual([
			"newest",
			"second",
			"third",
			"fourth",
			"fifth",
		]);
	});
});

describe("listForks", () => {
	test("paginates until a short page", async () => {
		const pages: number[] = [];
		const gh: GhFn = async (args) => {
			const url = args[1] ?? "";
			const page = Number(url.match(/&page=(\d+)$/)![1]);
			pages.push(page);
			const n = page === 1 ? 100 : 3;
			return {
				code: 0,
				stdout: JSON.stringify(
					Array.from({ length: n }, (_, i) => forkPageEntry(page * 1000 + i)),
				),
				stderr: "",
			};
		};
		const forks = await listForks("o/r", gh);
		expect(pages).toEqual([1, 2]);
		expect(forks.length).toBe(103);
	});

	test("surfaces auth failure as a thrown error, never an empty list", async () => {
		const gh: GhFn = async () => ({
			code: 1,
			stdout: "",
			stderr: "gh: HTTP 401: Bad credentials",
		});
		await expect(listForks("o/r", gh)).rejects.toThrow(/401/);
	});

	test("rejects a malformed repo id", async () => {
		await expect(
			listForks("not a repo", async () => ({
				code: 0,
				stdout: "[]",
				stderr: "",
			})),
		).rejects.toThrow(/invalid repo/);
	});
});

describe("listBranchHeads", () => {
	test("skips branch names git refuses via check-ref-format", async () => {
		const dir = await initUpstream("refheads");
		const g: GitFn = async (args, cwd, t) => {
			if (args[0] === "ls-remote")
				return {
					code: 0,
					stdout: `${"a".repeat(40)}\trefs/heads/valid\n${"b".repeat(
						40,
					)}\trefs/heads/--upload-pack=x\nnot-a-sha\tgarbage\n`,
					stderr: "",
				};
			return git(args, cwd, t);
		};
		const { heads, skipped } = await listBranchHeads(
			"https://github.com/o/r.git",
			dir,
			g,
		);
		expect(skipped).toBe(1);
		expect([...heads.keys()]).toEqual(["valid"]);
	});
});

/** An empty commit amends to itself; fixtures touch a file so rewrites change the sha. */
function touch(path: string, n: number) {
	Bun.write(path, `data ${n}\n`);
}

describe("rangeCommits", () => {
	test("a pure rewrite of an analyzed commit yields 0 shas", async () => {
		const up = await initUpstream("rc-rewrite");
		const fork = mkRepo("rc-rewrite-fork");
		await run(["clone", "-q", up, fork], root);
		touch(join(fork, "f.txt"), 1);
		await run(["add", "f.txt", fork], fork);
		await run(["commit", "-q", "-m", "feature", fork], fork);
		const analyzed = await shaOf(fork);
		// Rewrite: new sha (new message), same patch — cherry-pick equivalence must drop it.
		await run(["commit", "-q", "--amend", "-m", "feature v2", fork], fork);
		const newHead = await shaOf(fork);
		const upstreamHead = await shaOf(up);
		const r = await rangeCommits(
			fork,
			analyzed,
			newHead,
			upstreamHead,
			defaultGit,
		);
		expect(r.shas).toEqual([]);
	});

	test("rewrite plus one new feature yields exactly the new sha", async () => {
		const up = await initUpstream("rc-mixed");
		const fork = mkRepo("rc-mixed-fork");
		await run(["clone", "-q", up, fork], root);
		touch(join(fork, "f.txt"), 1);
		await run(["add", "f.txt", fork], fork);
		await run(["commit", "-q", "-m", "v1", fork], fork);
		const analyzed = await shaOf(fork);
		await run(["commit", "-q", "--amend", "-m", "v1 rewritten", fork], fork);
		touch(join(fork, "g.txt"), 1);
		await run(["add", "g.txt", fork], fork);
		await run(["commit", "-q", "-m", "new feature", fork], fork);
		const newHead = await shaOf(fork);
		const r = await rangeCommits(
			fork,
			analyzed,
			newHead,
			await shaOf(up),
			defaultGit,
		);
		expect(r.shas.length).toBe(1);
		expect(r.merges).toEqual([]);
	});

	test("merge-only new work yields merges 1, shas 0", async () => {
		const up = await initUpstream("rc-merge");
		const fork = mkRepo("rc-merge-fork");
		await run(["clone", "-q", up, fork], root);
		const analyzed = await shaOf(fork);
		// Upstream gains two commits; the fork merges them. The merge is the only work
		// the analysis base lacks: the cherry-pick intersection against upstream is empty.
		touch(join(up, "u.txt"), 1);
		await run(["add", "u.txt", up], up);
		await run(["commit", "-q", "-m", "upstream change 1", up], up);
		touch(join(up, "u.txt"), 2);
		await run(["add", "u.txt", up], up);
		await run(["commit", "-q", "-m", "upstream change 2", up], up);
		await run(["fetch", "-q", "origin"], fork);
		const before = await shaOf(fork);
		await run(["merge", "-q", "--no-ff", "origin/main", fork], fork);
		const newHead = await shaOf(fork);
		expect(newHead).not.toBe(before);
		const r = await rangeCommits(
			fork,
			analyzed,
			newHead,
			await shaOf(up),
			defaultGit,
		);
		expect(r.shas).toEqual([]);
		expect(r.merges.length).toBe(1);
	});
});

// The ingestion budget folds generated patch sequences: the caps hold, kept commits
// stay in candidate order as a prefix, and the deferred set is exactly the rest.
describe("createPatchBudget", () => {
	test("caps hold, order is preserved, and admitted patches fit", async () => {
		const maxPatchArb = fc.nat({ max: 4_000 });
		const prop = fc.property(
			fc.nat({ max: 30 }),
			fc.nat({ max: 20_000 }),
			maxPatchArb,
			fc.array(fc.nat({ max: 5_000 }), { maxLength: 40 }),
			(maxCommits, maxTotalChars, maxPatchChars, sizes) => {
				const patchCharsOf = (size: number) =>
					Math.min(size, Math.max(1, maxPatchChars));
				const budget = createPatchBudget(
					maxCommits,
					Math.max(1, maxTotalChars),
				);
				const keptIdx: number[] = [];
				const deferredIdx: number[] = [];
				for (const [i, size] of sizes.entries()) {
					if (budget.admit(patchCharsOf(size))) keptIdx.push(i);
					else deferredIdx.push(i);
				}
				// The caps hold: the commit count, and the charged char total over
				// non-empty patches. Zero-char patches (empty commits) are free
				// and admit even past the char cap.
				expect(keptIdx.length).toBeLessThanOrEqual(maxCommits);
				const charged = keptIdx.reduce(
					(n, i) => n + patchCharsOf(sizes[i]!),
					0,
				);
				expect(charged).toBeLessThanOrEqual(Math.max(1, maxTotalChars));
				for (const i of keptIdx)
					expect(patchCharsOf(sizes[i]!)).toBeLessThanOrEqual(
						Math.max(1, maxPatchChars),
					);
				// The ordering stays correct: kept and deferred partition the
				// candidates, each in candidate order (kept keeps a commit's own
				// walk position; a kept sha never strands a deferred ancestor,
				// because the walk is parents-first).
				expect(
					[...keptIdx].every((v, i) => i === 0 || v > keptIdx[i - 1]!),
				).toBe(true);
				expect(
					[...deferredIdx].every((v, i) => i === 0 || v > deferredIdx[i - 1]!),
				).toBe(true);
				expect([...keptIdx, ...deferredIdx].sort((a, b) => a - b)).toEqual(
					sizes.map((_, i) => i),
				);
			},
		);
		// Pinned gate parameters: the fixed seed and run count come from this call,
		// not from the shared global configuration.
		await fc.assert(prop, { seed: 42, numRuns: 200 });
	});
});

describe("collectRange", () => {
	test("fetches upstream, dedups commits, lists upstream context", async () => {
		const main = await initUpstream("cr-main");
		const fork = mkRepo("cr-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		touch(join(fork, "a.txt"), 1);
		await run(["add", "a.txt", fork], fork);
		await run(["commit", "-q", "-m", "fork feature", fork], fork);
		touch(join(fork, "b.txt"), 1);
		await run(["add", "b.txt", fork], fork);
		await run(["commit", "-q", "-m", "fork feature 2", fork], fork);
		await run(["commit", "--allow-empty", "-m", "shared change", main], main);
		touch(join(main, "README.md"), 1);
		await run(["add", "README.md", main], main);
		await run(["commit", "-q", "-m", "docs: readme", main], main);
		const head = await shaOf(fork);
		const cachePath = join(root, "cr-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		// The watcher fetches the fork before collectRange; mirror that here.
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${branchHash("feat")}`],
			localFileGit(fork),
		);
		const { range } = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: branchHash("feat"),
					branch: "feat",
					head,
					analyzedHead: null,
				},
			],
			git: defaultGit,
		});
		expect(range.commits.length).toBe(2);
		// Collection order: oldest first, so the range cap cuts a branch's newest tail.
		expect(range.commits[0]!.subject).toBe("fork feature");
		expect(range.commits[1]!.subject).toBe("fork feature 2");
		expect(range.heads[0]!.head).toBe(head);
		// Upstream side: what upstream has that the fork branch lacks.
		expect(range.upstreamCommits.some((l) => l.includes("docs: readme"))).toBe(
			true,
		);
		expect(range.upstreamCommits.some((l) => l.includes("fork feature"))).toBe(
			false,
		);
		expect(range.upstreamFiles).toContain("README.md");
	});

	test("caps one fork commit's buffered patch bytes", async () => {
		const main = await initUpstream("cr-cap-main");
		const fork = mkRepo("cr-cap-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		await Bun.write(join(fork, "big.txt"), "x".repeat(450_000));
		await run(["add", "big.txt", fork], fork);
		await run(["commit", "-q", "-m", "big fork feature", fork], fork);
		const head = await shaOf(fork);
		const cachePath = join(root, "cr-cap-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		// The watcher fetches the fork before collectRange; mirror that here.
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${branchHash("feat")}`],
			localFileGit(fork),
		);
		const { range } = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: branchHash("feat"),
					branch: "feat",
					head,
					analyzedHead: null,
				},
			],
			git: defaultGit,
		});
		expect(range.commits.length).toBe(1);
		expect(range.commits[0]!.patch.length).toBeGreaterThan(0);
		expect(range.commits[0]!.patch.length).toBeLessThanOrEqual(
			FORK_GATES.MAX_PATCH_BYTES,
		);
		// The 450 KB patch cannot fit under the 400 KB cap: truncation is proven and
		// marked, so the model can see the cut.
		expect(range.commits[0]!.patch.endsWith("[patch truncated]")).toBe(true);
	}, 60_000);

	test("caps a range at MAX_RANGE_COMMITS and defers the newest tail", async () => {
		const main = await initUpstream("cr-range-main");
		const fork = mkRepo("cr-range-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		const shas: string[] = [];
		for (let i = 0; i < FORK_GATES.MAX_RANGE_COMMITS + 6; i++) {
			await run(["commit", "-q", "--allow-empty", "-m", `c${i}`, fork], fork);
			shas.push(await shaOf(fork));
		}
		const head = await shaOf(fork);
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-range-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		// The watcher fetches the fork before collectRange; mirror that here.
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${bh}`],
			localFileGit(fork),
		);
		const first = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [{ branchHash: bh, branch: "feat", head, analyzedHead: null }],
			git: defaultGit,
		});
		expect(first.range.commits.length).toBe(FORK_GATES.MAX_RANGE_COMMITS);
		// The cap keeps the OLDEST commits: the run's window (analyzedHead...head) is a
		// suffix, so only a newest-tail cut can be deferred to a later run.
		expect(first.range.commits.map((c) => c.sha)).toEqual(
			shas.slice(0, FORK_GATES.MAX_RANGE_COMMITS),
		);
		expect(first.skipped.get(bh)).toEqual(
			shas.slice(FORK_GATES.MAX_RANGE_COMMITS),
		);
		expect(first.keptHead.get(bh)).toBe(shas[FORK_GATES.MAX_RANGE_COMMITS - 1]);
		// The watcher parks the cursor on the newest kept commit; the next run's window
		// must re-list exactly the skipped tail, so no commit is lost.
		const second = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh,
					branch: "feat",
					head,
					analyzedHead: first.keptHead.get(bh)!,
				},
			],
			git: defaultGit,
		});
		expect(second.range.commits.map((c) => c.sha)).toEqual(
			shas.slice(FORK_GATES.MAX_RANGE_COMMITS),
		);
		expect(second.skipped.get(bh) ?? []).toEqual([]);
	}, 120_000);

	test("a branch that starts past the cap keeps nothing and defers fully", async () => {
		const main = await initUpstream("cr-two-main");
		const fork = mkRepo("cr-two-fork");
		await run(["clone", "-q", main, fork], root);
		const base = await shaOf(fork);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		const featShas: string[] = [];
		for (let i = 0; i < FORK_GATES.MAX_RANGE_COMMITS + 2; i++) {
			// ~8 KB of patch per commit: the shared char budget is spent inside feat,
			// so feat2 (whose budget would otherwise be fresh) defers fully.
			writeFileSync(join(fork, "f.txt"), `f${i} ${"z".repeat(8_000)}\n`);
			await run(["add", "f.txt", fork], fork);
			await run(["commit", "-q", "-m", `f${i}`, fork], fork);
			featShas.push(await shaOf(fork));
		}
		// A second branch off the clone base: the cap is already full at its turn.
		await run(["checkout", "-q", "-b", "feat2", base], fork);
		await run(["commit", "-q", "--allow-empty", "-m", "g0", fork], fork);
		await run(["commit", "-q", "--allow-empty", "-m", "g1", fork], fork);
		const head2 = await shaOf(fork);
		const bh1 = branchHash("feat");
		const bh2 = branchHash("feat2");
		const cachePath = join(root, "cr-two-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[
				`+refs/heads/feat:refs/heads/${bh1}`,
				`+refs/heads/feat2:refs/heads/${bh2}`,
			],
			localFileGit(fork),
		);
		const { range, skipped, keptHead } = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh1,
					branch: "feat",
					head: featShas[featShas.length - 1]!,
					analyzedHead: null,
				},
				{ branchHash: bh2, branch: "feat2", head: head2, analyzedHead: null },
			],
			git: defaultGit,
		});
		// feat's ~16 KB patches exhaust the shared char budget: its newest commits
		// defer, feat2's empty commits ride free (zero chars), and featB-style later
		// branches would see the shrunken budget — the budget is shared, not fresh.
		const featCount = range.commits.filter((c) =>
			c.branches.includes("feat"),
		).length;
		const totalChars = range.commits.reduce((n, c) => n + c.patch.length, 0);
		expect(totalChars).toBeLessThanOrEqual(FORK_GATES.MAX_TOTAL_PATCH_CHARS);
		expect(featCount).toBeLessThan(FORK_GATES.MAX_RANGE_COMMITS);
		expect(skipped.get(bh1)).toEqual(featShas.slice(featCount));
		expect(keptHead.get(bh1)).toBe(featShas[featCount - 1]);
		// feat2's empty commits ride free (zero chars) and its cursor is its head.
		expect(keptHead.get(bh2)).toBe(head2);
	}, 120_000);

	// A real --no-ff merge in the middle of the range: the merge is OLDER than kept
	// work that descends from it, so a per-list cap cut would lose it for good.
	test("keeps a mid-range merge past the cap and defers only the newest tail", async () => {
		const main = await initUpstream("cr-mmerge-main");
		const fork = mkRepo("cr-mmerge-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		for (let i = 0; i < 160; i++)
			await run(["commit", "-q", "--allow-empty", "-m", `pre${i}`, fork], fork);
		await run(["checkout", "-q", "-b", "side", fork], fork);
		writeFileSync(join(fork, "side.txt"), "side work\n");
		await run(["add", "side.txt", fork], fork);
		await run(["commit", "-q", "-m", "side work", fork], fork);
		const sideSha = await shaOf(fork);
		await run(["checkout", "-q", "feat", fork], fork);
		await run(
			["merge", "-q", "--no-ff", "-m", "merge side", "side", fork],
			fork,
		);
		const mergeSha = await shaOf(fork);
		const post: string[] = [];
		for (let i = 0; i < 41; i++) {
			await run(
				["commit", "-q", "--allow-empty", "-m", `post${i}`, fork],
				fork,
			);
			post.push(await shaOf(fork));
		}
		const head = await shaOf(fork);
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-mmerge-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${bh}`],
			localFileGit(fork),
		);
		// 60 pre + 1 side + 1 merge + 41 post = 103 candidates; the cap keeps the oldest
		// 100 in commit order, so the merge sits inside them and the tail is post-only.
		const first = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [{ branchHash: bh, branch: "feat", head, analyzedHead: null }],
			git: defaultGit,
		});
		expect(first.range.merges.map((c) => c.sha)).toEqual([mergeSha]);
		expect(first.range.commits.some((c) => c.sha === sideSha)).toBe(true);
		expect(first.skipped.get(bh)).toEqual(post.slice(38));
		expect(first.keptHead.get(bh)).toBe(post[37]);
		// The parked cursor is the newest kept commit: the next window re-lists exactly
		// the skipped tail and never the merge or any kept commit.
		const second = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh,
					branch: "feat",
					head,
					analyzedHead: first.keptHead.get(bh)!,
				},
			],
			git: defaultGit,
		});
		expect(second.range.commits.map((c) => c.sha)).toEqual(post.slice(38));
		expect(second.range.merges).toEqual([]);
		expect(second.skipped.get(bh) ?? []).toEqual([]);
	}, 120_000);

	test("parks the cursor on the newest kept commit even when that is a merge", async () => {
		const main = await initUpstream("cr-mcursor-main");
		const fork = mkRepo("cr-mcursor-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		for (let i = 0; i < 198; i++)
			await run(["commit", "-q", "--allow-empty", "-m", `e${i}`, fork], fork);
		// Two side-branch merges stacked on top: 98 empties + S1 + M1 + S2 + M2 = 102
		// candidates; the cap keeps the oldest 100, so M1 is the newest kept point.
		await run(["checkout", "-q", "-b", "side1", fork], fork);
		writeFileSync(join(fork, "side1.txt"), "one\n");
		await run(["add", "side1.txt", fork], fork);
		await run(["commit", "-q", "-m", "side one", fork], fork);
		await run(["checkout", "-q", "feat", fork], fork);
		await run(
			["merge", "-q", "--no-ff", "-m", "merge one", "side1", fork],
			fork,
		);
		const merge1Sha = await shaOf(fork);
		await run(["checkout", "-q", "-b", "side2", fork], fork);
		writeFileSync(join(fork, "side2.txt"), "two\n");
		await run(["add", "side2.txt", fork], fork);
		await run(["commit", "-q", "-m", "side two", fork], fork);
		const side2Sha = await shaOf(fork);
		await run(["checkout", "-q", "feat", fork], fork);
		await run(
			["merge", "-q", "--no-ff", "-m", "merge two", "side2", fork],
			fork,
		);
		const merge2Sha = await shaOf(fork);
		const head = await shaOf(fork);
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-mcursor-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${bh}`],
			localFileGit(fork),
		);
		const first = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [{ branchHash: bh, branch: "feat", head, analyzedHead: null }],
			git: defaultGit,
		});
		// The merge is kept and IS the cursor: a last-write-in-a-loop cursor would park
		// on an older non-merge (re-analyzing kept work) or drop the merge entirely.
		expect(first.range.merges.map((c) => c.sha)).toEqual([merge1Sha]);
		expect(first.keptHead.get(bh)).toBe(merge1Sha);
		expect(first.skipped.get(bh)).toEqual([side2Sha, merge2Sha]);
		const second = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh,
					branch: "feat",
					head,
					analyzedHead: first.keptHead.get(bh)!,
				},
			],
			git: defaultGit,
		});
		expect(second.range.merges.map((c) => c.sha)).toEqual([merge2Sha]);
		expect(second.range.commits.map((c) => c.sha)).toEqual([side2Sha]);
		expect(second.skipped.get(bh) ?? []).toEqual([]);
	}, 120_000);

	// A merge joining two kept lines: the walk-prefix cursor parked on the side
	// commit, re-listed the whole A-line every run, and starved the merge forever.
	test("a merge joining two kept lines defers without starving across runs", async () => {
		const main = await initUpstream("cr-join-main");
		const fork = mkRepo("cr-join-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		const aShas: string[] = [];
		for (let i = 0; i < 199; i++) {
			await run(["commit", "-q", "--allow-empty", "-m", `a${i}`, fork], fork);
			aShas.push(await shaOf(fork));
		}
		await run(["checkout", "-q", "-b", "bside", fork], fork);
		writeFileSync(join(fork, "b.txt"), "b work\n");
		await run(["add", "b.txt", fork], fork);
		await run(["commit", "-q", "-m", "b work", fork], fork);
		const bSha = await shaOf(fork);
		await run(["checkout", "-q", "feat", fork], fork);
		await run(["merge", "-q", "--no-ff", "-m", "merge b", "bside", fork], fork);
		const mSha = await shaOf(fork);
		const head = mSha;
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-join-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${bh}`],
			localFileGit(fork),
		);
		// 99 A-line commits + B1 + M = 101 candidates: the cut lands on A99, whose
		// ancestry fits the cap exactly; B1 and M defer.
		const first = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [{ branchHash: bh, branch: "feat", head, analyzedHead: null }],
			git: defaultGit,
		});
		expect(first.range.commits.map((c) => c.sha)).toEqual([...aShas, bSha]);
		expect(first.range.merges).toEqual([]);
		expect(first.skipped.get(bh)).toEqual([mSha]);
		expect(first.keptHead.get(bh)).toBe(aShas[198]!);
		// The cursor is A99: the next window is exactly B1 + M — the merge cannot
		// starve, and none of the kept A-line commits re-list.
		const second = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh,
					branch: "feat",
					head,
					analyzedHead: first.keptHead.get(bh)!,
				},
			],
			git: defaultGit,
		});
		expect(second.range.commits.map((c) => c.sha)).toEqual([bSha]);
		expect(second.range.merges.map((c) => c.sha)).toEqual([mSha]);
		expect(second.skipped.get(bh) ?? []).toEqual([]);
	}, 120_000);

	// One merge carrying the whole new side line: the first mainline step's ancestry
	// alone exceeds the cap, so no mainline cut fits and the run falls back to a
	// bounded walk — the total evidence stays at the cap and the rest re-lists.
	test("a head that is one big merge defers through a bounded walk", async () => {
		const main = await initUpstream("cr-bigmerge-main");
		const fork = mkRepo("cr-bigmerge-fork");
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "side", fork], fork);
		const sideShas: string[] = [];
		for (let i = 0; i < 150; i++) {
			// ~11 KB of patch per commit: 150 of them exceed the shared char budget,
			// so the run defers inside the side line instead of reaching the merge.
			writeFileSync(join(fork, "s.txt"), `s${i} ${"x".repeat(11_000)}\n`);
			await run(["add", "s.txt", fork], fork);
			await run(["commit", "-q", "-m", `s${i}`, fork], fork);
			sideShas.push(await shaOf(fork));
		}
		await run(["checkout", "-q", "main", fork], fork);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		await run(
			["merge", "-q", "--no-ff", "-m", "merge side", "side", fork],
			fork,
		);
		const mSha = await shaOf(fork);
		const head = mSha;
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-bigmerge-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[`+refs/heads/feat:refs/heads/${bh}`],
			localFileGit(fork),
		);
		const first = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [{ branchHash: bh, branch: "feat", head, analyzedHead: null }],
			git: defaultGit,
		});
		// The budget bound: the collected patches never exceed the shared char total,
		// the commit count never exceeds the cap, and the merge itself defers.
		const keptCount = first.range.commits.length + first.range.merges.length;
		expect(keptCount).toBeLessThanOrEqual(FORK_GATES.MAX_RANGE_COMMITS);
		const keptChars = first.range.commits.reduce(
			(n, c) => n + c.patch.length,
			0,
		);
		expect(keptChars).toBeLessThanOrEqual(FORK_GATES.MAX_TOTAL_PATCH_CHARS);
		expect(first.range.merges).toEqual([]);
		expect(first.skipped.get(bh)).toContain(mSha);
		expect(first.keptHead.get(bh)).toBeDefined();
		expect(first.keptHead.get(bh)).not.toBe(mSha);
		// The follow-up runs from the parked cursors converge: every deferred sha
		// re-lists until collected, so the union covers all 151 exactly once.
		let baseCursor = first.keptHead.get(bh)!;
		const seen = new Set([
			...first.range.commits.map((c) => c.sha),
			...first.range.merges.map((c) => c.sha),
		]);
		for (let round = 0; round < 6 && seen.size < 151; round++) {
			const next = await collectRange({
				cachePath,
				mainPath: main,
				fork: forkPageEntry(1) as never,
				branches: [
					{ branchHash: bh, branch: "feat", head, analyzedHead: baseCursor },
				],
				git: defaultGit,
			});
			for (const c of [...next.range.commits, ...next.range.merges]) {
				expect(seen.has(c.sha)).toBe(false); // no re-listing of kept work
				seen.add(c.sha);
			}
			expect(
				next.range.commits.length + next.range.merges.length,
			).toBeLessThanOrEqual(FORK_GATES.MAX_RANGE_COMMITS);
			baseCursor = next.keptHead.get(bh)!;
		}
		expect(seen.size).toBe(151);
		expect(seen.has(mSha)).toBe(true);
		for (const sha of sideShas) expect(seen.has(sha)).toBe(true);
	}, 120_000);

	// Released extras outside the window ride first and charge the allowance; the
	// window keeps only what the remaining allowance covers and defers its tail.
	test("released extras charge the allowance before the window", async () => {
		const main = await initUpstream("cr-charge-main");
		const fork = mkRepo("cr-charge-fork");
		await run(["clone", "-q", main, fork], root);
		const base = await shaOf(fork);
		await run(["checkout", "-q", "-b", "extra", fork], fork);
		const extraShas: string[] = [];
		for (let i = 0; i < 20; i++) {
			// ~15 KB of patch per extra: 20 extras spend 300 KB of the shared budget
			// before the window's own commits are read.
			writeFileSync(join(fork, "x.txt"), `x${i} ${"y".repeat(15_000)}\n`);
			await run(["add", "x.txt", fork], fork);
			await run(["commit", "-q", "-m", `x${i}`, fork], fork);
			extraShas.push(await shaOf(fork));
		}
		await run(["checkout", "-q", "-b", "feat", base], fork);
		const featShas: string[] = [];
		for (let i = 0; i < 90; i++) {
			// ~20 KB of patch per window commit: the budget breaks inside the window.
			writeFileSync(join(fork, "e.txt"), `e${i} ${"z".repeat(20_000)}\n`);
			await run(["add", "e.txt", fork], fork);
			await run(["commit", "-q", "-m", `e${i}`, fork], fork);
			featShas.push(await shaOf(fork));
		}
		const head = featShas[featShas.length - 1]!;
		const bh = branchHash("feat");
		const cachePath = join(root, "cr-charge-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		// The extras' objects must be in the cache for their git show.
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[
				`+refs/heads/feat:refs/heads/${bh}`,
				"+refs/heads/extra:refs/heads/_extra",
			],
			localFileGit(fork),
		);
		const { range, skipped, keptHead } = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bh,
					branch: "feat",
					head,
					analyzedHead: null,
					released: extraShas,
				},
			],
			git: defaultGit,
		});
		// The budget bound: the extras ride first in order, and the window keeps only
		// what the remaining budget covers — its newest tail defers with kept rows.
		expect(range.commits.length).toBeLessThanOrEqual(
			FORK_GATES.MAX_RANGE_COMMITS,
		);
		const keptChars = range.commits.reduce((n, c) => n + c.patch.length, 0);
		expect(keptChars).toBeLessThanOrEqual(FORK_GATES.MAX_TOTAL_PATCH_CHARS);
		expect(range.commits.slice(0, 20).map((c) => c.sha)).toEqual(extraShas);
		expect(range.commits.length).toBeGreaterThan(20);
		expect(skipped.get(bh)).toEqual(featShas.slice(range.commits.length - 20));
		expect(keptHead.get(bh)).toBeDefined();
	}, 120_000);

	// Extras charge the shared budget before the window, and the charge lands even
	// when the branch's cut is its whole (tiny) window: a later branch must see the
	// remaining allowance, not a fresh one.
	test("extras and the window share one per-run budget across branches", async () => {
		const main = await initUpstream("cr-share-main");
		const fork = mkRepo("cr-share-fork");
		await run(["clone", "-q", main, fork], root);
		const base = await shaOf(fork);
		await run(["checkout", "-q", "-b", "extra", fork], fork);
		const extraShas: string[] = [];
		for (let i = 0; i < 150; i++) {
			await run(["commit", "-q", "--allow-empty", "-m", `x${i}`, fork], fork);
			extraShas.push(await shaOf(fork));
		}
		await run(["checkout", "-q", "-b", "featA", base], fork);
		await run(["commit", "-q", "--allow-empty", "-m", "a0", fork], fork);
		const a0 = await shaOf(fork);
		await run(["checkout", "-q", "-b", "featB", base], fork);
		const bShas: string[] = [];
		for (let i = 0; i < 100; i++) {
			await run(["commit", "-q", "--allow-empty", "-m", `b${i}`, fork], fork);
			bShas.push(await shaOf(fork));
		}
		const bhA = branchHash("featA"),
			bhB = branchHash("featB");
		const cachePath = join(root, "cr-share-cache.git");
		await run(["init", "-q", "--bare", cachePath], root);
		await fetchFork(
			cachePath,
			"https://github.com/o/r.git",
			[
				`+refs/heads/featA:refs/heads/${bhA}`,
				`+refs/heads/featB:refs/heads/${bhB}`,
				"+refs/heads/extra:refs/heads/_extra",
			],
			localFileGit(fork),
		);
		const { range, skipped, keptHead } = await collectRange({
			cachePath,
			mainPath: main,
			fork: forkPageEntry(1) as never,
			branches: [
				{
					branchHash: bhA,
					branch: "featA",
					head: a0,
					analyzedHead: null,
					released: extraShas,
				},
				{
					branchHash: bhB,
					branch: "featB",
					head: bShas[99]!,
					analyzedHead: null,
				},
			],
			git: defaultGit,
		});
		// The commit cap is shared: featA's 150 free extras plus its window commit
		// spend 151 of it, so featB keeps only the remaining 49 — the run total is
		// the cap, not 151 + 100.
		expect(range.commits.length).toBe(FORK_GATES.MAX_RANGE_COMMITS);
		expect(
			range.commits.filter((c) => c.branches.includes("featA")).length,
		).toBe(151);
		expect(
			range.commits.filter((c) => c.branches.includes("featB")).length,
		).toBe(49);
		// featA's cursor parks on its window commit (deepest mainline kept); featB's
		// parks on its own 49th commit: no extras-only livelock on either branch.
		expect(keptHead.get(bhA)).toBe(a0);
		expect(skipped.get(bhA) ?? []).toEqual([]);
		expect(keptHead.get(bhB)).toBe(bShas[48]);
		expect(skipped.get(bhB)).toEqual(bShas.slice(49));
	}, 120_000);
});

describe("watcher", () => {
	async function setup(
		name: string,
		analyzeImpl: (r: unknown) => Promise<unknown>,
		opts: {
			creditHoldActive?: () => boolean;
			/** Wraps the git seam, so a test can observe mid-scan git calls. */
			wrapGit?: (g: GitFn) => GitFn;
		} = {},
	) {
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const gh: GhFn = async () => ({
			code: 0,
			stdout: JSON.stringify([forkPageEntry(1)]),
			stderr: "",
		});
		let analyzeCalls = 0;
		const logs: string[] = [];
		const watcher = createForkWatcher({
			projects: () => [
				{ name, path: main, store, github: "o/main" } satisfies ForkProject,
			],
			log: (m) => logs.push(m),
			gh,
			git:
				opts.wrapGit?.(localFileGit(join(root, `${name}-fork`))) ??
				localFileGit(join(root, `${name}-fork`)),
			analyze: (range, prior) => {
				analyzeCalls++;
				return analyzeImpl({ range, prior }) as Promise<never>;
			},
			creditHoldActive: opts.creditHoldActive,
			now: () => Date.now(),
		});
		return { main, store, watcher, calls: () => analyzeCalls, logs };
	}

	async function makeFork(name: string, main: string) {
		const fork = mkRepo(name);
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		await run(["commit", "--allow-empty", "-m", "fork feature", fork], fork);
		return fork;
	}

	test("a capped range defers its newest tail to the next run instead of losing it", async () => {
		const name = "watch-capdefer";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const fork = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		const shas: string[] = [];
		for (let i = 0; i < FORK_GATES.MAX_RANGE_COMMITS + 6; i++) {
			await run(["commit", "-q", "--allow-empty", "-m", `c${i}`, fork], fork);
			shas.push(await shaOf(fork));
		}
		const head = await shaOf(fork);
		const logs: string[] = [];
		let calls = 0;
		let clock = Date.now();
		const watcher = createForkWatcher({
			projects: () => [
				{ name, path: main, store, github: "o/main" } satisfies ForkProject,
			],
			log: (m) => logs.push(m),
			gh: async () => ({
				code: 0,
				stdout: JSON.stringify([forkPageEntry(1)]),
				stderr: "",
			}),
			git: localFileGit(fork),
			analyze: async () => {
				calls++;
				return {
					features: [],
					proposals: [],
					coverage: "",
					commits: [],
					deferred: [],
				} as never;
			},
			now: () => clock,
		});
		await watcher.tick();
		expect(calls).toBe(1);
		// The cursor parks on the newest kept commit: the 6-commit tail stays pending.
		const row = (await store.listAllForkBranches())[0]!;
		expect(row.analyzedHead).toBe(shas[FORK_GATES.MAX_RANGE_COMMITS - 1]!);
		expect(row.analyzedHead).not.toBe(head);
		expect(logs.some((l) => l.includes("past the range cap"))).toBe(true);
		// Second run after the spacing gate: the deferred tail is analyzed, and then
		// the cursor reaches the head.
		clock += FORK_GATES.FORK_RUN_SPACING_MS + 1;
		await watcher.tick();
		expect(calls).toBe(2);
		const row2 = (await store.listAllForkBranches())[0]!;
		expect(row2.analyzedHead).toBe(head);
		const cards = (await store.listTasks()).filter(
			(t) => t.topic === "fork research",
		);
		expect(cards.length).toBe(2);
		expect(cards.some((t) => t.title.includes("(6 new commits)"))).toBe(true);
	}, 120_000);

	test("a released hold row the cap deferred stays until the analysis consumes it", async () => {
		const name = "watch-releasedefer";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, forkDir], root);
		await run(["checkout", "-q", "-b", "feat", forkDir], forkDir);
		// 60 window commits of ~30 KB each exhaust the shared char budget before
		// "released work" is read: it sits past the budget on the first run.
		for (let i = 0; i < 60; i++) {
			writeFileSync(
				join(forkDir, `w${i}.txt`),
				`w${i} ${"c".repeat(30_000)}\n`,
			);
			await run(["add", `w${i}.txt`, forkDir], forkDir);
			await run(["commit", "-q", "-m", `w${i}`, forkDir], forkDir);
		}
		writeFileSync(join(forkDir, "rel.txt"), "released work\n");
		await run(["add", "rel.txt", forkDir], forkDir);
		await run(["commit", "-q", "-m", "released work", forkDir], forkDir);
		const relSha = await shaOf(forkDir);
		await run(["branch", "relpr", relSha], forkDir);
		await run(["commit", "-q", "--allow-empty", "-m", "g0", forkDir], forkDir);
		const bh = branchHash("feat");
		// The released row's PR: openPr publishes refs/pull/7/head, which step 3
		// fetches before the re-judge.
		await openPr(main, forkDir, "relpr", 7);
		// Seed the released hold row directly: released rows pass the re-judge
		// untouched, and they make the branch pending without a new push.
		await store.setForkHolds(1, bh, [
			{ sha: relSha, pr: 7, prHead: relSha, released: true },
		]);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[],
		);
		await watcher.tick();
		expect(state.subjects[0]).not.toContain("released work");
		// The budget deferred "released work": its row must ride, not drop, or a
		// commit outside the branch window could never ride again.
		const held = await store.listForkHolds(1);
		expect(held.some((h) => h.sha === relSha && h.released === 1)).toBe(true);
		// Later runs ride the deferred commit forward until it fits the budget and
		// the analysis covers it: the row is consumed, never stranded.
		for (let round = 0; round < 8; round++) {
			const heldNow = await store.listForkHolds(1);
			if (!heldNow.some((h) => h.sha === relSha)) break;
			state.clock += FORK_GATES.FORK_RUN_SPACING_MS + 1;
			await watcher.tick();
		}
		expect(state.subjects.flat()).toContain("released work");
		const held2 = await store.listForkHolds(1);
		expect(held2.some((h) => h.sha === relSha)).toBe(false);
	}, 180_000);

	test("released extras half the budget: the window still runs and rows shrink each run", async () => {
		const name = "watch-extralock";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, forkDir], root);
		await run(["checkout", "-q", "-b", "feat", forkDir], forkDir);
		// The window: 10 real commits. The extras: 150 commits on a side branch that
		// never merges — released hold rows riding outside the branch's window.
		const windowShas: string[] = [];
		for (let i = 0; i < 10; i++) {
			writeFileSync(join(forkDir, `w${i}.txt`), `window ${i}\n`);
			await run(["add", `w${i}.txt`, forkDir], forkDir);
			await run(["commit", "-q", "-m", `window ${i}`, forkDir], forkDir);
			windowShas.push(await shaOf(forkDir));
		}
		await run(["checkout", "-q", "-b", "extra", forkDir], forkDir);
		const extraShas: string[] = [];
		for (let i = 0; i < 150; i++) {
			// ~15 KB of patch per extra: the extras alone exceed the shared char
			// budget, so the window defers on run 1 and the extras ride in slices.
			writeFileSync(join(forkDir, "x.txt"), `x${i} ${"y".repeat(15_000)}\n`);
			await run(["add", "x.txt", forkDir], forkDir);
			await run(["commit", "-q", "-m", `x${i}`, forkDir], forkDir);
			extraShas.push(await shaOf(forkDir));
		}
		await run(["checkout", "-q", "feat", forkDir], forkDir);
		// The held PR behind the extras: its pull ref must exist for the step-3 fetch.
		await openPr(main, forkDir, "extra", 7);
		await run(["branch", "-D", "extra", forkDir], forkDir);
		const bh = branchHash("feat");
		const extraTip = extraShas[extraShas.length - 1]!;
		await store.setForkHolds(
			1,
			bh,
			extraShas.map((sha) => ({
				sha,
				pr: 7,
				prHead: extraTip,
				released: true,
			})),
		);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[],
		);
		// The extras' patches (~30 KB each, 150 of them) exceed the shared char
		// budget several times over: the window defers on the first run (not starved
		// — it runs as soon as the riding extras fit) and the runs converge without
		// losing or repeating a single commit.
		await watcher.tick();
		const run1x = state.subjects[0]!.filter((sub) =>
			sub.startsWith("x"),
		).length;
		const run1w = state.subjects[0]!.filter((sub) =>
			sub.startsWith("window"),
		).length;
		expect(run1x).toBeGreaterThan(0);
		expect(run1x).toBeLessThanOrEqual(FORK_GATES.MAX_RANGE_COMMITS);
		expect(run1w).toBe(0);
		const held1 = await store.listForkHolds(1);
		expect(held1.length).toBe(150 - run1x);
		for (
			let round = 0;
			round < 8 && state.subjects.flat().length < 160;
			round++
		) {
			state.clock += FORK_GATES.FORK_RUN_SPACING_MS + 1;
			await watcher.tick();
			const roundAll = state.subjects.flat();
			expect(new Set(roundAll).size).toBe(roundAll.length); // nothing repeats
		}
		const all = state.subjects.flat();
		expect(all.filter((sub) => sub.startsWith("x")).length).toBe(150);
		expect(all.filter((sub) => sub.startsWith("window")).length).toBe(10);
		const held = await store.listForkHolds(1);
		expect(held.length).toBe(0);
	}, 180_000);

	test("eligible range creates card, held proposal, advances cursor; no duplicates on second tick", async () => {
		const { main, store, watcher, calls } = await setup(
			"watch-ok",
			async () =>
				({
					features: [],
					proposals: [
						{
							title: "t",
							goal: "g",
							comparison: "c",
							change: "ch",
							checks: "ck",
							risk: "r",
							effort: "S",
							commits: [],
						},
					],
					coverage: "",
					commits: [],
					deferred: [],
				}) as never,
		);
		await makeFork("watch-ok-fork", main);
		await watcher.tick();
		expect(calls()).toBe(1);
		const card = (await store.listTasks()).find(
			(t) => t.topic === "fork research" && t.followUpOf === null,
		);
		expect(card).toBeDefined();
		expect(card!.research).toBe(true);
		expect(card!.stage).toBe("done");
		expect(card!.title).toContain("Fork research: o/r");
		const proposal = (await store.listTasks()).find(
			(t) => t.followUpOf === card!.id,
		);
		expect(proposal).toBeDefined();
		expect(proposal!.state).toBe("needs_you");
		// The reason names the fork research card once by id; the drawer links that id.
		expect(proposal!.needsReason).toBe(
			`Fork proposal from ${card!.id}. Accept starts it. Edit task changes the prompt first. Cancel task declines it.`,
		);
		const row = (await store.listAllForkBranches())[0]!;
		expect(row.analyzedHead).toBe(row.head);
		expect(row.firstPendingAt).toBeNull();
		// Second tick: cursor advanced, nothing pending, no duplicate card.
		await watcher.tick();
		expect(calls()).toBe(1);
		expect(
			(await store.listTasks()).filter((t) => t.topic === "fork research")
				.length,
		).toBe(1);
	});

	test("the hosted credit hold pauses research before any fork run", async () => {
		const { main, store, watcher, calls, logs } = await setup(
			"watch-hold",
			async () => {
				throw new Error("analyze must not run under the credit hold");
			},
			{ creditHoldActive: () => true },
		);
		await makeFork("watch-hold-fork", main);
		await watcher.tick();
		// The analyze seam never ran and nothing was consumed: no fork rows,
		// no research card, nothing marked pending.
		expect(calls()).toBe(0);
		expect(
			logs.some((m) =>
				m.includes("research paused: the board is out of credit"),
			),
		).toBe(true);
		expect(await store.listAllForkBranches()).toEqual([]);
		expect(
			(await store.listTasks()).filter((t) => t.topic === "fork research"),
		).toEqual([]);
	});

	test("a stop landing during the scan consumes no fork run", async () => {
		let hold = false;
		const { main, store, watcher, calls, logs } = await setup(
			"watch-hold-flip",
			async () => {
				throw new Error("analyze must not run under the credit hold");
			},
			{
				creditHoldActive: () => hold,
				wrapGit: (g) => {
					let seen = false;
					return async (args, cwd, timeoutMs) => {
						const r = await g(args, cwd, timeoutMs);
						// The hold flips after the first git call (the branch listing), so
						// the stop lands between the tick's top guard and the claim.
						if (!seen) {
							seen = true;
							hold = true;
						}
						return r;
					};
				},
			},
		);
		await makeFork("watch-hold-flip-fork", main);
		await watcher.tick();
		// The claim guard broke before recordForkRun: the analyze seam never ran and
		// the pause line names the fork (the project-level pause would name the project).
		expect(calls()).toBe(0);
		expect(await store.forkRunsSince(0)).toBe(0);
		expect(
			logs.some((m) =>
				m.includes("o/r: research paused: the board is out of credit"),
			),
		).toBe(true);
		// The scan rows persist (the scan phase is not gated) but stay pending:
		// nothing analyzed, no run charged, no research card filed.
		for (const row of await store.listAllForkBranches()) {
			expect(row.lastRunAt).toBeNull();
			expect(row.analyzedHead).toBeNull();
		}
		expect(
			(await store.listTasks()).filter((t) => t.topic === "fork research"),
		).toEqual([]);
	});

	test("a stop landing inside the claim reverts the run instead of counting a failed attempt", async () => {
		let hold = false;
		const { main, store, watcher, calls, logs } = await setup(
			"claim-hold",
			async () => {
				throw new Error("analyze must not run under the credit hold");
			},
			{ creditHoldActive: () => hold },
		);
		// The hold flips after the claim's writes (recordForkRun ran), so the analyze
		// dispatch pauses with a claimed run on the books.
		const origRecord = store.recordForkRun.bind(store);
		store.recordForkRun = async (forkId: number, at: number) => {
			await origRecord(forkId, at);
			hold = true;
		};
		await makeFork("claim-hold-fork", main);
		await watcher.tick();
		// The pause is not a failure: no model call ran, so the claim is undone —
		// no consumed daily slot, no 24-hour spacing, no retry bump, no lastError.
		expect(calls()).toBe(0);
		expect(await store.forkRunsSince(0)).toBe(0);
		for (const row of await store.listAllForkBranches()) {
			expect(row.lastRunAt).toBeNull();
			expect(row.retries).toBe(0);
			expect(row.lastError).toBeNull();
		}
		expect(
			logs.some((m) =>
				m.includes("o/r: research paused: the board is out of credit"),
			),
		).toBe(true);
	});

	test("fork cache and ls-remote cwd live in the server-only dir, not OTTR_DATA_DIR", async () => {
		const saved = {
			OTTR_DATA_DIR: process.env.OTTR_DATA_DIR,
			OTTR_SERVER_DATA_DIR: process.env.OTTR_SERVER_DATA_DIR,
		};
		const shared = mkdtempSync(join(tmpdir(), "ottr-forks-shared-"));
		const server = mkdtempSync(join(tmpdir(), "ottr-forks-server-"));
		process.env.OTTR_DATA_DIR = shared;
		process.env.OTTR_SERVER_DATA_DIR = server;
		try {
			const name = "watch-serverdir";
			const main = await initUpstream(name);
			const store = await initStore(main);
			await store.setSettings({ forkResearch: true });
			await makeFork(`${name}-fork`, main);
			const calls: { args: string[]; cwd: string }[] = [];
			const inner = localFileGit(join(root, `${name}-fork`));
			const watcher = createForkWatcher({
				projects: () => [
					{ name, path: main, store, github: "o/main" } satisfies ForkProject,
				],
				log: () => {},
				gh: async () => ({
					code: 0,
					stdout: JSON.stringify([forkPageEntry(1)]),
					stderr: "",
				}),
				git: (args, cwd, timeoutMs) => {
					calls.push({ args: [...args], cwd });
					return inner(args, cwd, timeoutMs);
				},
				analyze: async () =>
					({
						features: [],
						proposals: [],
						coverage: "",
						commits: [],
						deferred: [],
					}) as never,
				now: () => Date.now(),
			});
			await watcher.tick();
			const below = (p: string, dir: string) => p.startsWith(`${dir}/`);
			expect(below(store.serverDir, server)).toBe(true);
			const lsRemote = calls.find((c) => c.args.includes("ls-remote"));
			expect(lsRemote).toBeDefined();
			expect(lsRemote!.cwd).toBe(store.serverDir);
			expect(below(lsRemote!.cwd, shared)).toBe(false);
			const init = calls.find(
				(c) => c.args.includes("init") && c.args.includes("--bare"),
			);
			expect(init).toBeDefined();
			const cachePath = init!.args[init!.args.length - 1]!;
			expect(below(cachePath, store.serverDir)).toBe(true);
			expect(below(cachePath, shared)).toBe(false);
			expect(existsSync(cachePath)).toBe(true);
		} finally {
			rmSync(shared, { recursive: true, force: true });
			rmSync(server, { recursive: true, force: true });
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("analyze failure bumps retries and files no card", async () => {
		const { main, store, watcher, calls } = await setup(
			"watch-fail",
			async () => {
				throw new Error("model offline");
			},
		);
		await makeFork("watch-fail-fork", main);
		await watcher.tick();
		expect(calls()).toBe(1);
		const row = (await store.listAllForkBranches())[0]!;
		expect(row.retries).toBe(1);
		expect(row.lastError).toContain("model offline");
		expect(row.analyzedHead).toBeNull();
		expect((await store.listTasks()).length).toBe(0);
	});

	/** Publishes `branch` of `forkDir` as the upstream pull ref of PR `n`, as GitHub does. */
	async function openPr(
		main: string,
		forkDir: string,
		branch: string,
		n: number,
		headRepoId = 1,
	) {
		await run(
			[
				"-c",
				"protocol.file.allow=always",
				"fetch",
				"-q",
				forkDir,
				`+refs/heads/${branch}:refs/pull/${n}/head`,
				main,
			],
			main,
		);
		return {
			number: n,
			state: "open",
			draft: false,
			title: "t",
			head: {
				sha: await shaOf(forkDir, branch),
				ref: branch,
				repo: { id: headRepoId },
			},
		};
	}

	/** Fork watcher whose GitHub URLs map to local fixture repos (`o/main` is the upstream). */
	function prWatcher(
		name: string,
		main: string,
		store: ProjectStore,
		forks: Array<{ id: number; owner: string; dir: string }>,
		pulls: unknown[],
		hooks: {
			beforeGit?: (args: string[]) => Promise<void>;
			beforeAnalyze?: () => Promise<void>;
			proposals?: ForkAnalysisResult["proposals"];
		} = {},
	) {
		const state = {
			pulls,
			/** merged_at and final head of each closed PR the fake GitHub knows. */
			closed: new Map<number, { merged_at: string | null; head: string }>(),
			clock: Date.now(),
			ghCalls: [] as string[],
			subjects: [] as string[][],
			merges: [] as number[],
			logs: [] as string[],
		};
		const urls = new Map<string, string>([
			["https://github.com/o/main.git", main],
			...forks.map(
				(f) =>
					[`https://github.com/${f.owner}/r.git`, f.dir] as [string, string],
			),
		]);
		const watcher = createForkWatcher({
			projects: () => [{ name, path: main, store, github: "o/main" }],
			log: (m) => state.logs.push(m),
			gh: async (args) => {
				const url = args.at(-1) ?? "";
				state.ghCalls.push(url);
				const one = url.match(/^repos\/o\/main\/pulls\/(\d+)$/);
				const c = one ? state.closed.get(Number(one[1])) : undefined;
				const body = c
					? { state: "closed", merged_at: c.merged_at, head: { sha: c.head } }
					: url.startsWith("repos/o/main/pulls")
						? state.pulls
						: forks.map((f) => ({
								...forkPageEntry(f.id),
								owner: { login: f.owner },
							}));
				return { code: 0, stdout: JSON.stringify(body), stderr: "" };
			},
			git: async (args, cwd, timeoutMs) => {
				await hooks.beforeGit?.(args);
				const at = args.indexOf("fetch");
				const mapped = args.map((a) => urls.get(a) ?? a);
				return git(
					at >= 0
						? [
								...mapped.slice(0, at),
								"-c",
								"protocol.file.allow=always",
								...mapped.slice(at),
							]
						: mapped,
					cwd,
					timeoutMs,
				);
			},
			analyze: async (range) => {
				state.subjects.push(range.commits.map((c) => c.subject));
				state.merges.push(range.merges.length);
				await hooks.beforeAnalyze?.();
				return {
					features: [],
					proposals: hooks.proposals ?? [],
					coverage: "",
					commits: range.commits.map((c) => c.sha),
					deferred: [],
				} as never;
			},
			now: () => state.clock,
		});
		return { watcher, state };
	}

	async function commitFile(dir: string, file: string, subject: string) {
		// A real file change: empty commits share one patch id, so --cherry-pick would match them.
		writeFileSync(join(dir, file), `${subject}\n`);
		await run(["add", file, dir], dir);
		await run(["commit", "-q", "-m", subject, dir], dir);
	}

	test("commits of an open PR branch stay out of the range, also on a child branch", async () => {
		const name = "watch-pr-child";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = await makeFork(`${name}-fork`, main);
		await run(["checkout", "-q", "-b", "independent", forkDir], forkDir);
		await commitFile(forkDir, "own.txt", "own work");
		const pr = await openPr(main, forkDir, "feat", 2);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[pr],
		);
		await watcher.tick();
		expect(state.ghCalls.filter((u) => u.includes("/pulls")).length).toBe(1);
		expect(state.subjects).toEqual([["own work"]]);
		const feat = (await store.listAllForkBranches()).find(
			(r) => r.branch === "feat",
		)!;
		// The per-commit model advances the cursor through held work: the PR commits
		// are held rows, so they stay out of the analysis while the PR is open.
		expect(feat.analyzedHead).toBe(feat.head);
		expect(feat.retries).toBe(0);
		expect(
			(await store.listForkHolds(1)).some((h) => h.sha === pr.head.sha),
		).toBe(true);
	});

	test("commits of an open PR from one fork stay out of another fork's range", async () => {
		const name = "watch-pr-cross";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkA = mkRepo(`${name}-a`);
		await run(["clone", "-q", main, forkA], root);
		await run(["checkout", "-q", "-b", "feat", forkA], forkA);
		await commitFile(forkA, "pr.txt", "PR change");
		const forkB = mkRepo(`${name}-b`);
		await run(["clone", "-q", "-b", "feat", forkA, forkB], root);
		await run(["checkout", "-q", "-b", "mix", forkB], forkB);
		await commitFile(forkB, "other.txt", "Unrelated change");
		await run(["branch", "-D", "feat", forkB], forkB);
		const pr = await openPr(main, forkA, "feat", 2);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[
				{ id: 1, owner: "a", dir: forkA },
				{ id: 2, owner: "b", dir: forkB },
			],
			[pr],
		);
		await watcher.tick();
		// Fork A only holds the PR and an unchanged main: nothing to analyze.
		expect(state.subjects).toEqual([["Unrelated change"]]);
	});

	test("a range emptied by an open PR files nothing and does not pause the fork", async () => {
		const name = "watch-pr";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = await makeFork(`${name}-fork`, main);
		const pr = await openPr(main, forkDir, "feat", 2);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[pr],
		);
		await watcher.tick();
		// The fork's unchanged main is pending too, but it carries no new commit.
		expect(state.subjects).toEqual([]);
		expect((await store.listTasks()).length).toBe(0);
		expect(await store.forkRunsSince(0)).toBe(0);
		for (const r of await store.listAllForkBranches()) {
			expect(r.lastRunAt).toBeNull();
			expect(r.retries).toBe(0);
		}
		// Once the PR closes, the next check analyzes the branch. The close must be
		// resolvable (pullState answers it): an open list that simply lost the PR
		// keeps the per-commit rows held until GitHub proves the PR's state.
		state.pulls = [];
		state.closed.set(2, { merged_at: null, head: pr.head.sha });
		await watcher.tick();
		expect(state.subjects).toEqual([["fork feature"]]);
	});

	test("a merge-only range still reaches the analysis", async () => {
		const name = "watch-merge-only";
		const main = await initUpstream(name);
		await commitFile(main, "up.txt", "upstream work");
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, forkDir], root);
		await run(["checkout", "-q", "-b", "feat", "HEAD~1", forkDir], forkDir);
		await run(
			["merge", "-q", "--no-ff", "-m", "merge upstream", "main", forkDir],
			forkDir,
		);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[],
		);
		await watcher.tick();
		expect(state.subjects).toEqual([[]]);
		expect(state.merges).toEqual([1]);
	});

	const DAY = 24 * 60 * 60 * 1000;

	test("work held by a PR of the project's own branch comes back when the PR closes unmerged", async () => {
		const name = "watch-hold-empty";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = await makeFork(`${name}-fork`, main);
		// Head repo 99 is the project itself: the fork branch only copies the PR's commit.
		const pr = await openPr(main, forkDir, "feat", 2, 99);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[pr],
		);
		await watcher.tick();
		expect(state.subjects).toEqual([]);
		const feat = async () =>
			(await store.listAllForkBranches()).find((r) => r.branch === "feat")!;
		expect((await feat()).analyzedHead).toBe((await feat()).head);
		state.pulls = [];
		state.closed.set(2, { merged_at: null, head: pr.head.sha });
		state.clock += 2 * DAY;
		await watcher.tick();
		expect(state.subjects).toEqual([["fork feature"]]);
	});

	test("work held next to analyzed work comes back when the PR closes unmerged", async () => {
		const name = "watch-hold-mixed";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, forkDir], root);
		await run(["checkout", "-q", "-b", "feat", forkDir], forkDir);
		await commitFile(forkDir, "pr.txt", "PR work");
		await run(["branch", "prbranch", forkDir], forkDir);
		await commitFile(forkDir, "other.txt", "Other work");
		const pr = await openPr(main, forkDir, "prbranch", 2, 99);
		await run(["branch", "-D", "prbranch", forkDir], forkDir);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[pr],
		);
		await watcher.tick();
		expect(state.subjects).toEqual([["Other work"]]);
		state.pulls = [];
		state.closed.set(2, { merged_at: null, head: pr.head.sha });
		state.clock += 2 * DAY;
		await watcher.tick();
		expect(state.subjects.length).toBe(2);
		expect(state.subjects[1]).toContain("PR work");
	});

	// Merged with the held head: the work arrived, so a squash merge or a merge the local
	// checkout has not pulled yet (upstream here never gets pr.txt) files nothing new.
	for (const other of [false, true])
		test(`a PR merged with the held head ends the hold without a new analysis${other ? ", next to analyzed work" : ""}`, async () => {
			const { watcher, state, store, pr } = await heldPrFork(
				`watch-hold-merged-${other}`,
				other,
			);
			await watcher.tick();
			const before = state.subjects.length;
			state.pulls = [];
			state.closed.set(2, {
				merged_at: "2026-11-09T00:00:00Z",
				head: pr.head.sha,
			});
			state.clock += 2 * DAY;
			await watcher.tick();
			expect(state.subjects.length).toBe(before);
			const feat = (await store.listAllForkBranches()).find(
				(r) => r.branch === "feat",
			)!;
			expect(feat.analyzedHead).toBe(feat.head);
		});

	/** A fork whose `feat` holds "PR work" (and optionally "Other work" on top) behind PR 2. */
	async function heldPrFork(name: string, other: boolean) {
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const forkDir = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, forkDir], root);
		await run(["checkout", "-q", "-b", "feat", forkDir], forkDir);
		await commitFile(forkDir, "pr.txt", "PR work");
		await run(["branch", "prbranch", forkDir], forkDir);
		if (other) await commitFile(forkDir, "other.txt", "Other work");
		const pr = await openPr(main, forkDir, "prbranch", 2, 99);
		await run(["branch", "-D", "prbranch", forkDir], forkDir);
		const w = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir: forkDir }],
			[pr],
		);
		return { main, store, pr, ...w };
	}

	/** Force-pushes PR `n` in the upstream fixture to a new commit without the held work. */
	async function rewritePr(main: string, n: number): Promise<string> {
		writeFileSync(join(main, "rw.txt"), "rewritten\n");
		await run(["add", "rw.txt", main], main);
		const tree = await run(["write-tree", main], main);
		await run(["reset", "-q", main], main);
		const sha = await run(
			["commit-tree", tree, "-p", "HEAD", "-m", "Rewritten", main],
			main,
		);
		await run(["update-ref", `refs/pull/${n}/head`, sha, main], main);
		return sha;
	}

	for (const other of [false, true]) {
		const next = other ? ", next to analyzed work" : "";
		test(`held work comes back when an open PR drops it${next}`, async () => {
			const { main, watcher, state, pr } = await heldPrFork(
				`watch-hold-open-rewrite-${other}`,
				other,
			);
			await watcher.tick();
			expect(state.subjects).toEqual(other ? [["Other work"]] : []);
			const sha = await rewritePr(main, 2);
			state.pulls = [{ ...pr, head: { ...pr.head, sha } }];
			state.clock += 2 * DAY;
			await watcher.tick();
			expect(state.subjects.at(-1)).toContain("PR work");
		});

		test(`held work comes back when the PR drops it before its merge${next}`, async () => {
			const { main, watcher, state } = await heldPrFork(
				`watch-hold-rewrite-${other}`,
				other,
			);
			await watcher.tick();
			const sha = await rewritePr(main, 2);
			state.pulls = [];
			state.closed.set(2, { merged_at: "2026-11-09T00:00:00Z", head: sha });
			state.clock += 2 * DAY;
			await watcher.tick();
			expect(state.subjects.at(-1)).toContain("PR work");
			expect(state.subjects.at(-1)).not.toContain("Rewritten");
		});
	}

	test("a failed open-PR listing ports nothing", async () => {
		const name = "watch-pr-fail";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		await makeFork(`${name}-fork`, main);
		let analyzeCalls = 0;
		const logs: string[] = [];
		const watcher = createForkWatcher({
			projects: () => [{ name, path: main, store, github: "o/main" }],
			log: (m) => logs.push(m),
			gh: async (args) =>
				(args.at(-1) ?? "").startsWith("repos/o/main/pulls")
					? { code: 1, stdout: "", stderr: "HTTP 502" }
					: {
							code: 0,
							stdout: JSON.stringify([forkPageEntry(1)]),
							stderr: "",
						},
			git: localFileGit(join(root, `${name}-fork`)),
			analyze: async () => {
				analyzeCalls++;
				throw new Error("never reached");
			},
			now: () => Date.now(),
		});
		await watcher.tick();
		expect(analyzeCalls).toBe(0);
		expect(logs.some((m) => m.includes("HTTP 502"))).toBe(true);
		expect((await store.listTasks()).length).toBe(0);
	});

	test("daily cap blocks the fourth run in 24h", async () => {
		const { main, store, watcher, calls } = await setup(
			"watch-cap",
			async () => {
				throw new Error("never reached");
			},
		);
		await makeFork("watch-cap-fork", main);
		const now = Date.now();
		for (let i = 0; i < FORK_GATES.PROJECT_DAILY_RUNS; i++)
			await store.recordForkRun(1, now - i * 1000);
		await watcher.tick();
		expect(calls()).toBe(0);
	});

	for (const cap of ["daily", "proposals"] as const) {
		test(`concurrent fork analyses respect the ${cap} cap and retain serial events`, async () => {
			const name = `watch-concurrent-${cap}`;
			const main = await initUpstream(name);
			const store = await initStore(main);
			await store.setSettings({ forkResearch: true });
			const forks = [
				{ id: 1, owner: "a", dir: await makeFork(`${name}-a`, main) },
				{ id: 2, owner: "b", dir: await makeFork(`${name}-b`, main) },
			];
			for (const fork of forks) {
				await commitFile(fork.dir, "feature.txt", "fork feature");
				await ensureCache(
					store.serverDir,
					{
						id: fork.id,
						owner: fork.owner,
						name: "r",
						defaultBranch: "feat",
						pushedAt: null,
						sizeKb: 1,
					},
					defaultGit,
				);
			}
			if (cap === "daily") {
				for (let i = 0; i < FORK_GATES.PROJECT_DAILY_RUNS - 1; i++)
					await store.recordForkRun(99, Date.now() - i * 1000);
			}
			const gate = Promise.withResolvers<void>();
			let arrivals = 0;
			const hooks = {
				beforeGit: async (args: string[]) => {
					if (args[0] !== "ls-tree") return;
					arrivals++;
					if (arrivals === 2) gate.resolve();
					await gate.promise;
				},
				proposals: Array.from({ length: 3 }, (_, i) => ({
					title: `proposal ${i}`,
					goal: "goal",
					comparison: "comparison",
					change: "change",
					checks: "checks",
					risk: "risk",
					effort: "S" as const,
					commits: [],
				})),
			};
			const a = prWatcher(name, main, store, forks, [], hooks);
			const b = prWatcher(name, main, store, [...forks].reverse(), [], hooks);
			await Promise.all([a.watcher.tick(), b.watcher.tick()]);
			const cards = await store.listTasks();
			const results = cards.filter((task) => task.topic === "fork research");
			const proposals = cards.filter((task) => task.followUpOf !== null);
			expect(results.length).toBe(cap === "daily" ? 1 : 2);
			expect(proposals.length).toBe(3);
			expect(await store.forkRunsSince(0)).toBe(cap === "daily" ? 3 : 2);
			expect(
				(await store.events()).filter((event) => event.kind === "create")
					.length,
			).toBe(cards.length);
			for (const result of results) {
				expect(result.stage).toBe("done");
				expect((await store.getTask(result.id))!.report).toContain(
					"fork feature",
				);
			}
			const advanced = (await store.listAllForkBranches()).filter(
				(row) => row.branch === "feat" && row.analyzedHead === row.head,
			);
			expect(advanced.length).toBe(results.length);
		});
	}

	for (const changed of ["branch", "holds", "settings"] as const) {
		test(`a model result does not overwrite a newer ${changed} state`, async () => {
			const name = `watch-final-${changed}`;
			const main = await initUpstream(name);
			const store = await initStore(main);
			await store.setSettings({ forkResearch: true });
			const dir = await makeFork(`${name}-fork`, main);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { watcher } = prWatcher(
				name,
				main,
				store,
				[{ id: 1, owner: "o", dir }],
				[],
				{
					beforeAnalyze: async () => {
						entered.resolve();
						await release.promise;
					},
				},
			);
			const tick = watcher.tick();
			await entered.promise;
			const row = (await store.listForkBranches(1)).find(
				(r) => r.branch === "feat",
			)!;
			const replacement = "f".repeat(40);
			if (changed === "branch")
				await store.saveForkBranch({ ...row, head: replacement });
			if (changed === "holds")
				await store.setForkHolds(1, row.branchHash, [
					{ sha: replacement, pr: 8, prHead: replacement, released: true },
				]);
			if (changed === "settings")
				await store.setSettings({ forkResearch: false });
			release.resolve();
			await tick;
			expect(await store.listTasks()).toEqual([]);
			expect(await store.events()).toEqual([]);
			expect(await store.forkRunsSince(0)).toBe(1);
			const final = (await store.listForkBranches(1)).find(
				(r) => r.branch === "feat",
			)!;
			expect(final.analyzedHead).toBeNull();
			expect(final.retries).toBe(0);
			expect(final.head).toBe(changed === "branch" ? replacement : row.head);
			if (changed === "holds")
				expect(await store.listForkHolds(1)).toEqual([
					{
						forkId: 1,
						branchHash: row.branchHash,
						sha: replacement,
						pr: 8,
						prHead: replacement,
						released: 1,
					},
				]);
		});
	}

	// Allow fixture setup to finish before Bun interrupts live Git commands.
	for (const changed of [
		"none",
		"branch",
		"base",
		"holds",
		"settings",
		"failure",
	] as const) {
		test(`legacy expansion preserves its checkpoint across ${changed} interleaving`, async () => {
			const name = `watch-checkpoint-${changed}`;
			const main = await initUpstream(name);
			const base = await shaOf(main);
			const dir = await makeFork(`${name}-fork`, main);
			await commitFile(dir, "first.txt", "first held change");
			const first = await shaOf(dir);
			await commitFile(dir, "last.txt", "last held change");
			const head = await shaOf(dir);
			const pr = await openPr(main, dir, "feat", 5);
			const initial = await initStore(main);
			await initial.setSettings({ forkResearch: true });
			const bh = branchHash("feat");
			await initial.saveForkBranch({
				forkId: 1,
				branchHash: bh,
				branch: "feat",
				head,
				analyzedHead: head,
				firstPendingAt: null,
				lastRunAt: null,
				lastError: null,
				retries: 0,
			});
			await initial.setForkHolds(1, bh, [
				{ sha: head, pr: 5, prHead: head, released: false },
			]);
			await initial.close();
			const raw = new Database(join(initial.serverDir, "tasks.db"));
			try {
				raw.run(
					"UPDATE fork_branch SET hold_base = ? WHERE fork_id = ? AND branch_hash = ?",
					[base, 1, bh],
				);
				if (changed === "failure")
					raw.exec(`
					CREATE TRIGGER reject_expanded_hold BEFORE INSERT ON fork_hold
					WHEN NEW.sha <> (SELECT head FROM fork_branch WHERE fork_id = NEW.fork_id AND branch_hash = NEW.branch_hash)
					BEGIN SELECT RAISE(ABORT, 'hold replacement rejected'); END
				`);
			} finally {
				raw.close();
			}
			const store = await initStore(main);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { watcher, state } = prWatcher(
				name,
				main,
				store,
				[{ id: 1, owner: "o", dir }],
				[pr],
				{
					beforeGit: async (args) => {
						if (args[0] === "rev-list" && args[1] === `${base}..${head}`) {
							entered.resolve();
							await release.promise;
						}
					},
				},
			);
			const tick = watcher.tick();
			await entered.promise;
			expect(await store.legacyForkHoldBase(1, bh)).toBe(base);
			const before = await store.listForkHolds(1);
			expect(before.map((hold) => hold.sha)).toEqual([head]);
			const branch = (await store.listForkBranches(1)).find(
				(row) => row.branchHash === bh,
			)!;
			const replacement = "e".repeat(40);
			if (changed === "branch")
				await store.saveForkBranch({ ...branch, head: replacement });
			if (changed === "base") await store.clearLegacyForkHoldBase(1, bh);
			if (changed === "holds")
				await store.setForkHolds(1, bh, [
					{ sha: replacement, pr: 9, prHead: replacement, released: true },
				]);
			if (changed === "settings")
				await store.setSettings({ forkResearch: false });
			release.resolve();
			await tick;
			const holds = await store.listForkHolds(1);
			if (changed === "none") {
				expect(holds.map((hold) => hold.sha)).toContain(first);
				expect(holds.map((hold) => hold.sha)).toContain(head);
				expect(await store.legacyForkHoldBase(1, bh)).toBeNull();
			} else {
				expect(holds).toEqual(
					changed === "holds"
						? [
								{
									forkId: 1,
									branchHash: bh,
									sha: replacement,
									pr: 9,
									prHead: replacement,
									released: 1,
								},
							]
						: before,
				);
				expect(await store.legacyForkHoldBase(1, bh)).toBe(
					changed === "base" ? null : base,
				);
			}
			if (changed === "failure")
				expect(
					state.logs.some((log) => log.includes("hold replacement rejected")),
				).toBe(true);
			expect(await store.listTasks()).toEqual([]);
			expect(await store.events()).toEqual([]);
			expect(await store.forkRunsSince(0)).toBe(0);
			expect(
				(await store.listForkBranches(1)).find((row) => row.branchHash === bh)!
					.head,
			).toBe(changed === "branch" ? replacement : head);
		}, 60_000);
	}

	for (const holdPrs of ["[]", "[5]"] as const) {
		test(`a legacy ${holdPrs} hold_prs list with no hold rows does not block analysis`, async () => {
			const name = `watch-orphan-base-${holdPrs === "[]" ? "empty" : "numeric"}`;
			const main = await initUpstream(name);
			const base = await shaOf(main);
			const dir = await makeFork(`${name}-fork`, main);
			await commitFile(dir, "held.txt", "held change");
			const head = await shaOf(dir);
			const initial = await initStore(main);
			await initial.setSettings({ forkResearch: true });
			const bh = branchHash("feat");
			await initial.saveForkBranch({
				forkId: 1,
				branchHash: bh,
				branch: "feat",
				head,
				analyzedHead: base,
				firstPendingAt: null,
				lastRunAt: null,
				lastError: null,
				retries: 0,
			});
			await initial.close();
			// The state the retired migration leaves for a hold_prs list it cannot
			// seed: the list is spent, the base stays, and no fork_hold row exists.
			const raw = new Database(join(initial.serverDir, "tasks.db"));
			try {
				raw.run(
					"UPDATE fork_branch SET hold_base = ?, hold_prs = ? WHERE fork_id = ? AND branch_hash = ?",
					[base, holdPrs, 1, bh],
				);
			} finally {
				raw.close();
			}
			const store = await initStore(main);
			const { watcher, state } = prWatcher(
				name,
				main,
				store,
				[{ id: 1, owner: "o", dir }],
				[],
			);
			await watcher.tick();
			expect(state.subjects).toEqual([["fork feature", "held change"]]);
			const final = (await store.listForkBranches(1)).find(
				(row) => row.branchHash === bh,
			);
			expect(final).toMatchObject({
				analyzedHead: head,
				firstPendingAt: null,
				retries: 0,
			});
			expect(await store.listForkHolds(1)).toEqual([]);
			// The spent base stays: only a guarded hold replacement may clear it.
			expect(await store.legacyForkHoldBase(1, bh)).toBe(base);
			const card = (await store.listTasks()).find(
				(t) => t.topic === "fork research",
			);
			expect(card).toBeDefined();
			expect(
				(await store.events()).filter((event) => event.kind === "create"),
			).toHaveLength(1);
			expect(await store.forkRunsSince(0)).toBe(1);
		});
	}

	test("an empty-range apply cannot replace a newer hold or advance its cursor", async () => {
		const name = "watch-empty-final-hold";
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const dir = await makeFork(`${name}-fork`, main);
		await commitFile(dir, "held.txt", "held change");
		const pr = await openPr(main, dir, "feat", 5);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { watcher } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir }],
			[pr],
			{
				beforeGit: async (args) => {
					if (args[0] === "ls-tree") {
						entered.resolve();
						await release.promise;
					}
				},
			},
		);
		const tick = watcher.tick();
		await entered.promise;
		const bh = branchHash("feat");
		const replacement = "d".repeat(40);
		await store.setForkHolds(1, bh, [
			{ sha: replacement, pr: 9, prHead: replacement, released: true },
		]);
		release.resolve();
		await tick;
		expect(await store.listForkHolds(1)).toEqual([
			{
				forkId: 1,
				branchHash: bh,
				sha: replacement,
				pr: 9,
				prHead: replacement,
				released: 1,
			},
		]);
		expect(
			(await store.listForkBranches(1)).find((row) => row.branchHash === bh)!
				.analyzedHead,
		).toBeNull();
		expect(await store.listTasks()).toEqual([]);
		expect(await store.events()).toEqual([]);
		expect(await store.forkRunsSince(0)).toBe(0);
	});

	test("a failed result insert rolls back hold consumption, cursors, cards, and events", async () => {
		const name = "watch-result-rollback";
		const main = await initUpstream(name);
		const base = await shaOf(main);
		const dir = await makeFork(`${name}-fork`, main);
		await commitFile(dir, "released.txt", "released change");
		const head = await shaOf(dir);
		await openPr(main, dir, "feat", 5);
		const initial = await initStore(main);
		await initial.setSettings({ forkResearch: true });
		const bh = branchHash("feat");
		await initial.saveForkBranch({
			forkId: 1,
			branchHash: bh,
			branch: "feat",
			head,
			analyzedHead: base,
			firstPendingAt: null,
			lastRunAt: null,
			lastError: null,
			retries: 0,
		});
		await initial.setForkHolds(1, bh, [
			{ sha: head, pr: 5, prHead: head, released: true },
		]);
		await initial.close();
		const raw = new Database(join(initial.serverDir, "tasks.db"));
		try {
			raw.exec(`CREATE TRIGGER reject_result BEFORE INSERT ON tasks
				BEGIN SELECT RAISE(ABORT, 'result insert rejected'); END`);
		} finally {
			raw.close();
		}
		const store = await initStore(main);
		const { watcher, state } = prWatcher(
			name,
			main,
			store,
			[{ id: 1, owner: "o", dir }],
			[],
		);
		await watcher.tick();
		expect(state.subjects).toHaveLength(1);
		expect(
			state.logs.some((log) => log.includes("result insert rejected")),
		).toBe(true);
		expect(await store.listTasks()).toEqual([]);
		expect(await store.events()).toEqual([]);
		expect(await store.listForkHolds(1)).toEqual([
			{
				forkId: 1,
				branchHash: bh,
				sha: head,
				pr: 5,
				prHead: head,
				released: 1,
			},
		]);
		const final = (await store.listForkBranches(1)).find(
			(row) => row.branchHash === bh,
		)!;
		expect(final.analyzedHead).toBe(base);
		expect(final.retries).toBe(1);
		expect(await store.forkRunsSince(0)).toBe(1);
	});

	for (const changed of ["none", "branch", "holds", "new"] as const) {
		test(`a vanished-fork prune preserves concurrent ${changed} state`, async () => {
			const name = `watch-prune-${changed}`;
			const main = mkRepo(name);
			const store = await initStore(main);
			await store.setSettings({ forkResearch: true });
			const row = {
				forkId: 9,
				branchHash: branchHash("feat"),
				branch: "feat",
				head: "a".repeat(40),
				analyzedHead: null,
				firstPendingAt: null,
				lastRunAt: null,
				lastError: null,
				retries: 0,
			};
			if (changed !== "new") await store.saveForkBranch(row);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const watcher = createForkWatcher({
				projects: () => [{ name, path: main, store, github: "o/main" }],
				log: () => {},
				gh: async () => {
					entered.resolve();
					await release.promise;
					return { code: 0, stdout: "[]", stderr: "" };
				},
			});
			const tick = watcher.tick();
			await entered.promise;
			if (changed === "new") await store.saveForkBranch(row);
			if (changed === "branch")
				await store.saveForkBranch({ ...row, head: "b".repeat(40) });
			if (changed === "holds")
				await store.setForkHolds(9, row.branchHash, [
					{ sha: row.head, pr: 8, prHead: row.head, released: false },
				]);
			release.resolve();
			await tick;
			expect((await store.listForkBranches(9)).length).toBe(
				changed === "none" ? 0 : 1,
			);
			expect((await store.listForkHolds(9)).length).toBe(
				changed === "holds" ? 1 : 0,
			);
			expect(await store.events()).toEqual([]);
		});
	}

	test("empty fork list never calls analyze", async () => {
		const main = mkRepo("watch-empty");
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		let analyzeCalls = 0;
		const watcher = createForkWatcher({
			projects: () => [{ name: "p", path: main, store, github: "o/main" }],
			log: () => {},
			gh: async () => ({ code: 0, stdout: "[]", stderr: "" }),
			git: localGit(main),
			analyze: (async () => {
				analyzeCalls++;
				throw new Error("must not run");
			}) as never,
			now: () => Date.now(),
		});
		await watcher.tick();
		expect(analyzeCalls).toBe(0);
	});

	test("a one-shot projects iterator is re-iterable across ticks", async () => {
		const main = mkRepo("watch-oneshot");
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		let ghCalls = 0;
		// The exact shape app.ts passes: a live Map's values() is a one-shot iterator.
		const projects = new Map([
			[
				"p",
				{
					name: "p",
					path: main,
					store,
					github: "o/main",
				} satisfies ForkProject,
			],
		]);
		const watcher = createForkWatcher({
			projects: () => projects.values(),
			log: () => {},
			gh: (async () => {
				ghCalls++;
				return { code: 0, stdout: "[]", stderr: "" };
			}) as never,
			git: localGit(main),
			now: () => Date.now(),
		});
		await watcher.tick();
		await watcher.tick();
		expect(ghCalls).toBe(2);
	});

	test("a manual check for one project during another project's scan still scans it", async () => {
		const a = mkRepo("watch-overlap-a");
		const b = mkRepo("watch-overlap-b");
		const storeA = await initStore(a);
		await storeA.setSettings({ forkResearch: true });
		const storeB = await initStore(b);
		await storeB.setSettings({ forkResearch: true });
		const calls: string[] = [];
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const watcher = createForkWatcher({
			projects: () => [
				{
					name: "a",
					path: a,
					store: storeA,
					github: "o/a",
				} satisfies ForkProject,
				{
					name: "b",
					path: b,
					store: storeB,
					github: "o/b",
				} satisfies ForkProject,
			],
			log: () => {},
			gh: async (args) => {
				const path = args.at(-1) ?? "";
				calls.push(path);
				if (path.startsWith("repos/o/a/")) await gate;
				return { code: 0, stdout: "[]", stderr: "" };
			},
		});
		const first = watcher.tick({ manual: "a" });
		const second = watcher.tick({ manual: "b" });
		await Promise.resolve();
		// b waits for a's scan: one scan at a time.
		expect(calls.filter((c) => c.startsWith("repos/o/b/"))).toEqual([]);
		release();
		await Promise.all([first, second]);
		expect(calls.filter((c) => c.startsWith("repos/o/a/")).length).toBe(1);
		expect(calls.filter((c) => c.startsWith("repos/o/b/")).length).toBe(1);
	});
});

describe("ensureCache", () => {
	test("creates a bare repo once and reuses it", async () => {
		const dir = await initUpstream("cache");
		const fork = forkPageEntry(77) as never;
		const p1 = await ensureCache(dir, fork, defaultGit);
		expect(existsSync(join(p1, "HEAD"))).toBe(true);
		const p2 = await ensureCache(dir, fork, defaultGit);
		expect(p2).toBe(p1);
	});
});

describe("hold acceptance checks", () => {
	const HOUR = 3_600_000;

	/** Local git remap: the fork URL goes to the fixture fork, the project repo URL to the fixture upstream. */
	function holdGit(forkPath: string, mainPath: string): GitFn {
		return async (args, cwd, timeoutMs) => {
			let a = args.map((u) =>
				u === "https://github.com/o/r.git"
					? forkPath
					: u === "https://github.com/o/main.git"
						? mainPath
						: u,
			);
			const at = a.indexOf("fetch");
			if (at >= 0)
				a = [
					...a.slice(0, at),
					"-c",
					"protocol.file.allow=always",
					...a.slice(at),
				];
			return git(a, cwd, timeoutMs);
		};
	}

	const bySha = (x: { sha: string }, y: { sha: string }) =>
		x.sha < y.sha ? -1 : 1;

	async function holds(store: ProjectStore) {
		return (await store.listForkHolds(1))
			.map((h) => ({
				sha: h.sha,
				pr: h.pr,
				prHead: h.prHead,
				released: h.released,
			}))
			.sort(bySha);
	}

	async function forkCards(store: ProjectStore) {
		return (await store.listTasks()).filter((t) => t.topic === "fork research");
	}

	/** Fork fixture with a feat branch, pull refs in the upstream fixture, and a clock-driven tick. */
	async function holdFixture(name: string) {
		const main = await initUpstream(name);
		const store = await initStore(main);
		await store.setSettings({ forkResearch: true });
		const fork = mkRepo(`${name}-fork`);
		await run(["clone", "-q", main, fork], root);
		await run(["checkout", "-q", "-b", "feat", fork], fork);
		let fileNo = 0;
		const commit = async (msg: string): Promise<string> => {
			fileNo++;
			await Bun.write(join(fork, `f${fileNo}.txt`), `data ${fileNo}\n`);
			await run(["add", `f${fileNo}.txt`, fork], fork);
			await run(["commit", "-q", "-m", msg, fork], fork);
			return shaOf(fork);
		};
		// Publishes a fork commit as the upstream pull ref `refs/pull/<n>/head`; the
		// temp branch never survives a tick, so the watcher never discovers it.
		const setPullRefAt = async (n: number, sha: string) => {
			const tmp = `tmp-pr${n}`;
			await run(["branch", tmp, sha, fork], fork);
			await run(
				[
					"-c",
					"protocol.file.allow=always",
					"fetch",
					"-q",
					fork,
					`+refs/heads/${tmp}:refs/pull/${n}/head`,
				],
				main,
			);
			await run(["branch", "-D", tmp, fork], fork);
		};
		let clock = Date.now();
		let analyzeCalls = 0;
		const tick = async (o: {
			pulls: Array<{ n: number; head: string }>;
			states?: Record<number, { merged: boolean; head: string } | null>;
		}): Promise<number> => {
			// Each tick lands past the one-run-per-day gate of the previous tick.
			clock += FORK_GATES.FORK_RUN_SPACING_MS + HOUR;
			const before = analyzeCalls;
			const gh: GhFn = async (args) => {
				const url = args[1] ?? "";
				if (url.includes("/forks?"))
					return {
						code: 0,
						stdout: JSON.stringify([forkPageEntry(1)]),
						stderr: "",
					};
				if (url.includes("/pulls?state=open"))
					return {
						code: 0,
						stdout: JSON.stringify(
							o.pulls.map((p) => ({
								number: p.n,
								state: "open",
								draft: false,
								title: `pr ${p.n}`,
								head: { sha: p.head },
							})),
						),
						stderr: "",
					};
				const m = url.match(/\/pulls\/(\d+)$/);
				if (m) {
					const s = o.states?.[Number(m[1])] ?? null;
					return {
						code: 0,
						stdout: JSON.stringify(
							s === null
								? { state: "open", head: { sha: "" } }
								: {
										state: "closed",
										head: { sha: s.head },
										merged_at: s.merged ? "2026-01-02T00:00:00Z" : null,
									},
						),
						stderr: "",
					};
				}
				return { code: 0, stdout: "[]", stderr: "" };
			};
			const watcher = createForkWatcher({
				projects: () => [
					{ name, path: main, store, github: "o/main" } satisfies ForkProject,
				],
				log: () => {},
				gh,
				git: holdGit(fork, main),
				analyze: async (range) => {
					analyzeCalls++;
					return {
						features: [],
						proposals: [],
						coverage: "",
						deferred: [],
						commits: range.commits.map((c) => c.sha),
					};
				},
				now: () => clock,
			});
			await watcher.tick();
			return analyzeCalls - before;
		};
		// Marks the branch's pending wait as spent, so the next tick's run passes the quiet gate.
		const waitOut = async () => {
			const row = (await store.listAllForkBranches()).find(
				(r) => r.branch === "feat",
			);
			if (row)
				await store.saveForkBranch({
					...row,
					firstPendingAt: clock - (FORK_GATES.QUIET_MS + HOUR),
				});
		};
		return {
			main,
			fork,
			store,
			commit,
			setPullRefAt,
			tick,
			waitOut,
			calls: () => analyzeCalls,
		};
	}

	const featRow = async (store: ProjectStore) =>
		(await store.listAllForkBranches()).find((r) => r.branch === "feat")!;

	test("a direct PR branch held; a squash merge at the same head files nothing", async () => {
		const f = await holdFixture("hold-squash");
		const a = await f.commit("fork feature one");
		await f.setPullRefAt(5, a);
		// Tick 1: the open PR covers the branch head; it is held, the cursor advances, no run.
		expect(await f.tick({ pulls: [{ n: 5, head: a }] })).toBe(0);
		expect((await forkCards(f.store)).length).toBe(0);
		expect(await holds(f.store)).toEqual([
			{ sha: a, pr: 5, prHead: a, released: 0 },
		]);
		const row = await featRow(f.store);
		expect(row.analyzedHead).toBe(a);
		expect(row.firstPendingAt).toBeNull();
		// Upstream gains only an unrelated squash commit with a different sha.
		touch(join(f.main, "sq.txt"), 1);
		await run(["add", "sq.txt", f.main], f.main);
		await run(["commit", "-q", "-m", "squash: unrelated", f.main], f.main);
		// Tick 2: GitHub reports the PR merged at the held head; the rows drop, no run.
		expect(
			await f.tick({ pulls: [], states: { 5: { merged: true, head: a } } }),
		).toBe(0);
		expect(await holds(f.store)).toEqual([]);
		expect((await forkCards(f.store)).length).toBe(0);
	});

	test("a merged PR not pulled locally drops its holds without a run", async () => {
		const f = await holdFixture("hold-merged-local");
		const a = await f.commit("fork feature one");
		await f.setPullRefAt(5, a);
		expect(await f.tick({ pulls: [{ n: 5, head: a }] })).toBe(0);
		expect((await holds(f.store)).length).toBe(1);
		// The local main fixture never receives the merge; pullState still proves it.
		expect(
			await f.tick({ pulls: [], states: { 5: { merged: true, head: a } } }),
		).toBe(0);
		expect(await holds(f.store)).toEqual([]);
		expect(f.calls()).toBe(0);
		expect((await forkCards(f.store)).length).toBe(0);
	});

	test("a PR append never resends already analyzed work", async () => {
		const f = await holdFixture("hold-append");
		await f.commit("feature a");
		// A analyzed first: one card, cursor at A.
		expect(await f.tick({ pulls: [] })).toBe(1);
		expect(f.calls()).toBe(1);
		const b = await f.commit("feature b");
		await f.setPullRefAt(5, b);
		await f.waitOut();
		// The PR opens with head A+B: B is held, the cursor advances to B, no resend.
		expect(await f.tick({ pulls: [{ n: 5, head: b }] })).toBe(0);
		expect(f.calls()).toBe(1);
		expect((await forkCards(f.store)).length).toBe(1);
		expect((await featRow(f.store)).analyzedHead).toBe(b);
		expect(await holds(f.store)).toEqual([
			{ sha: b, pr: 5, prHead: b, released: 0 },
		]);
		const c = await f.commit("feature c");
		await f.setPullRefAt(5, c);
		await f.waitOut();
		// The append to C re-judges B (covered by C), holds C, and still never re-runs.
		expect(await f.tick({ pulls: [{ n: 5, head: c }] })).toBe(0);
		expect(f.calls()).toBe(1);
		expect((await forkCards(f.store)).length).toBe(1);
		expect((await featRow(f.store)).analyzedHead).toBe(c);
		expect(await holds(f.store)).toEqual(
			[
				{ sha: b, pr: 5, prHead: c, released: 0 },
				{ sha: c, pr: 5, prHead: c, released: 0 },
			].sort(bySha),
		);
	});

	test("a PR that drops a held commit gets that commit analyzed", async () => {
		const f = await holdFixture("hold-drop");
		const b = await f.commit("held feature b");
		await f.setPullRefAt(5, b);
		expect(await f.tick({ pulls: [{ n: 5, head: b }] })).toBe(0);
		expect(await holds(f.store)).toEqual([
			{ sha: b, pr: 5, prHead: b, released: 0 },
		]);
		// The PR force-pushes a rebased head D that lacks B (and shares no patch with it).
		await run(["checkout", "-q", "--detach", "origin/main", f.fork], f.fork);
		touch(join(f.fork, "side.txt"), 1);
		await run(["add", "side.txt", f.fork], f.fork);
		await run(["commit", "-q", "-m", "side rework", f.fork], f.fork);
		const d = await shaOf(f.fork);
		await run(["branch", "-q", "-f", "feat", f.fork], f.fork);
		await run(["checkout", "-q", "feat", f.fork], f.fork);
		await f.setPullRefAt(5, d);
		await f.waitOut();
		// B is not covered by D or any other open PR: it is released and analyzed.
		expect(await f.tick({ pulls: [{ n: 5, head: d }] })).toBe(1);
		// List rows carry no report (OTTR-866); the result card reads fresh.
		const card = (await f.store.getTask((await forkCards(f.store))[0]!.id))!;
		expect(card.report).toContain("held feature b");
		// B's consumed row is deleted after the successful run; D's row survives.
		expect(await holds(f.store)).toEqual([
			{ sha: d, pr: 5, prHead: d, released: 0 },
		]);
		expect((await featRow(f.store)).analyzedHead).toBe(d);
	});

	test("a closed unmerged PR gets its held commits analyzed", async () => {
		const f = await holdFixture("hold-closed");
		const b = await f.commit("held feature b");
		await f.setPullRefAt(5, b);
		expect(await f.tick({ pulls: [{ n: 5, head: b }] })).toBe(0);
		expect(f.calls()).toBe(0);
		const c = await f.commit("feature c");
		await f.waitOut();
		// pullState reports closed unmerged: B is released and rides the run.
		expect(
			await f.tick({
				pulls: [],
				states: { 5: { merged: false, head: b } },
			}),
		).toBe(1);
		// List rows carry no report (OTTR-866); the result card reads fresh.
		const card = (await f.store.getTask((await forkCards(f.store))[0]!.id))!;
		expect(card.report).toContain("held feature b");
		expect(await holds(f.store)).toEqual([]);
		expect((await featRow(f.store)).analyzedHead).toBe(c);
	});

	test("a held commit covered by another open PR re-points and stays held", async () => {
		const f = await holdFixture("hold-move");
		const b = await f.commit("held feature b");
		await f.setPullRefAt(5, b);
		expect(await f.tick({ pulls: [{ n: 5, head: b }] })).toBe(0);
		expect(f.calls()).toBe(0);
		// PR 6 opens with a head that contains B, while PR 5 force-pushes a head that lacks it.
		await run(["checkout", "-q", "-b", "pr6", f.fork], f.fork);
		touch(join(f.fork, "six.txt"), 6);
		await run(["add", "six.txt", f.fork], f.fork);
		await run(["commit", "-q", "-m", "pr six work", f.fork], f.fork);
		const e = await shaOf(f.fork);
		await f.setPullRefAt(6, e);
		await run(["checkout", "-q", "feat", f.fork], f.fork);
		await run(["branch", "-D", "pr6", f.fork], f.fork);
		await run(["checkout", "-q", "--detach", "origin/main", f.fork], f.fork);
		touch(join(f.fork, "side.txt"), 1);
		await run(["add", "side.txt", f.fork], f.fork);
		await run(["commit", "-q", "-m", "side rework", f.fork], f.fork);
		const d = await shaOf(f.fork);
		await run(["branch", "-q", "-f", "feat", f.fork], f.fork);
		await run(["checkout", "-q", "feat", f.fork], f.fork);
		await f.setPullRefAt(5, d);
		await f.waitOut();
		// B re-points to PR 6 and stays held; D is held too, so nothing runs.
		expect(
			await f.tick({
				pulls: [
					{ n: 5, head: d },
					{ n: 6, head: e },
				],
			}),
		).toBe(0);
		expect(await holds(f.store)).toEqual(
			[
				{ sha: b, pr: 6, prHead: e, released: 0 },
				{ sha: d, pr: 5, prHead: d, released: 0 },
			].sort(bySha),
		);
		expect((await featRow(f.store)).analyzedHead).toBe(d);
		expect((await forkCards(f.store)).length).toBe(0);
	});
});

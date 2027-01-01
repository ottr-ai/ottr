// OTTR-1558: the `kills:` and `mutation reason:` line numbers name lines of d7c30d00 (the delta gate's range head), not of the current source.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fixtureGitEnv, GIT_REPO_ENV } from "./gitRepoEnv.ts";
import {
	carriedReleaseNotes,
	composeRangeNotes,
	computeRelease,
	highestTag,
	includedTasks,
	landPostReleaseCommand,
	lateCommits,
	lateNotes,
	latestGhRelease,
	latestImage,
	ownerRepo,
	parseCommit,
	planRelease,
	publishRelease,
	releaseBlocked,
	releaseChip,
	releaseEnv,
	releaseEnvNames,
	releaseNotesFor,
	releasePushAuth,
	runGh,
	runPostReleaseCommand,
	runReleaseCommand,
} from "./release.ts";
import { describeWhen } from "./test/describeWhen.ts";
import fc from "./test/properties.ts";
import { protectMainCheckout } from "./turnUid.ts";
import { gitExe, gitSecrets, setGitSecrets } from "./worktree.ts";

describe("releaseBlocked", () => {
	type Card = Parameters<typeof releaseBlocked>[0][number];
	let n = 0;
	const card = (p: Partial<Card> = {}): Card => ({
		id: `c${++n}`,
		kind: "work",
		cancelledAt: null,
		releaseVersion: null,
		stage: "todo",
		state: "queued",
		createdAt: 1,
		leadAtDone: false,
		doneAt: null,
		dependsOn: [],
		followUpOf: null,
		...p,
	});

	test("an unfinished release card blocks a new release", () => {
		expect(
			releaseBlocked(
				[card({ releaseVersion: "v1.2.3", stage: "in_progress" })],
				null,
			),
		).toBe("A release is already in progress.");
	});

	test("an open Review-button review blocks a release: one review at a time", () => {
		expect(
			releaseBlocked(
				[
					card({
						kind: "review",
						stage: "in_progress",
					}),
				],
				null,
			),
		).toBe("A review is already in progress.");
	});

	test("a done or cancelled release card does not block", () => {
		expect(
			releaseBlocked(
				[card({ releaseVersion: "v1.2.3", stage: "done", state: "idle" })],
				null,
			),
		).toBeNull();
		expect(
			releaseBlocked(
				[card({ releaseVersion: "v1.2.3", cancelledAt: 5 })],
				null,
			),
		).toBeNull();
	});

	test("a running merge blocks only when a releaseCommand is set", () => {
		const merging = card({ stage: "merging", state: "running" });
		expect(releaseBlocked([merging], null)).toBeNull();
		expect(releaseBlocked([merging], "npm publish")).toBe(
			"A merge is running. Start the release when it is done.",
		);
	});
	test("releaseBlocked guard edges: partial matches, states, cancelled cards", () => {
		// Only one of two live tasks is a running merge: some (not every) must block.
		expect(
			releaseBlocked(
				[card({ stage: "merging", state: "running" }), card()],
				"npm publish",
			),
		).toBe("A merge is running. Start the release when it is done.");
		// preparing counts as actively merging.
		expect(
			releaseBlocked(
				[card({ stage: "merging", state: "preparing" })],
				"npm publish",
			),
		).toBe("A merge is running. Start the release when it is done.");
		// A finished merge, a non-merging stage, and a cancelled card never block.
		expect(
			releaseBlocked(
				[card({ stage: "merging", state: "idle" })],
				"npm publish",
			),
		).toBeNull();
		expect(
			releaseBlocked(
				[card({ stage: "in_progress", state: "running" })],
				"npm publish",
			),
		).toBeNull();
		expect(
			releaseBlocked(
				[card({ stage: "merging", state: "running", cancelledAt: 9 })],
				"npm publish",
			),
		).toBeNull();
		// A live card without a release version is no in-progress release.
		expect(releaseBlocked([card()], null)).toBeNull();
	});
});

describe("ownerRepo", () => {
	test("owner/name from remote URL shapes", () => {
		expect(ownerRepo("https://github.com/o/r.git")).toBe("o/r");
		expect(ownerRepo("https://github.com/o/r/")).toBe("o/r");
		expect(ownerRepo("https://github.com/o/r")).toBe("o/r");
		expect(ownerRepo("https://gitlab.com/o/r")).toBe("o/r");
		// Real regex behavior: a one-segment path still matches host/segment.
		expect(ownerRepo("https://github.com/o")).toBe("github.com/o");
	});
});

describe("parseCommit", () => {
	test("feat, fix with scope, feat!, BREAKING CHANGE footer, upper-case type", () => {
		expect(parseCommit("feat: add export", "")).toEqual({
			type: "feat",
			scope: null,
			breaking: false,
			description: "add export",
		});
		expect(parseCommit("fix(api): handle null", "")).toEqual({
			type: "fix",
			scope: "api",
			breaking: false,
			description: "handle null",
		});
		expect(parseCommit("feat!: new wire format", "")).toMatchObject({
			type: "feat",
			breaking: true,
		});
		expect(
			parseCommit(
				"feat: new wire format",
				"motivation\nBREAKING CHANGE: wire format changed",
			),
		).toMatchObject({
			breaking: true,
		});
		expect(
			parseCommit(
				"feat: new wire format",
				"BREAKING-CHANGE: wire format changed",
			),
		).toMatchObject({
			breaking: true,
		});
		expect(parseCommit("FEAT: loud", "")).toEqual({
			type: "feat",
			scope: null,
			breaking: false,
			description: "loud",
		});
	});

	test("non-conventional subjects return null", () => {
		expect(parseCommit("Updated the readme", "")).toBeNull();
		expect(parseCommit("fix:", "")).toBeNull();
		expect(parseCommit("fix: ", "")).toBeNull();
		expect(parseCommit("feat(x", "")).toBeNull();
	});
});

describe("highestTag", () => {
	test("highest strictly-semantic vX.Y.Z tag; other lines ignored", () => {
		expect(
			highestTag([
				"v0.9.0",
				"v0.10.0",
				"v1.0",
				"v1.0.0-rc1",
				"1.2.3",
				"notatag",
				"",
			]),
		).toBe("v0.10.0");
		expect(highestTag([])).toBeNull();
	});

	test("property: never throws for arbitrary subject/body; matches are well-formed", async () => {
		await fc.assert(
			fc.property(fc.string(), fc.string(), (subject, body) => {
				const c = parseCommit(subject, body);
				if (c === null) return;
				fc.pre(/^[a-zA-Z]/.test(subject));
				expect(c.type).toBe(
					subject.replace(/^([a-zA-Z]+).*/, "$1").toLowerCase(),
				);
				expect(c.description.length).toBeGreaterThan(0);
				expect(c.scope === null || c.scope.length > 0).toBe(true);
			}),
			{
				examples: [
					["fix:", ""],
					["feat(x", ""],
					["Updated the readme", ""],
				],
			},
		);
	});
});

describe("highestTag", () => {
	const tag = fc
		.tuple(fc.nat(50), fc.nat(50), fc.nat(50))
		.map(([a, b, c]) => `v${a}.${b}.${c}`);
	const junk = fc.string().filter((s) => !/^v\d+\.\d+\.\d+$/.test(s.trim()));

	test("property: result is null or a maximal parseable input tag", async () => {
		await fc.assert(
			fc.property(fc.array(fc.oneof(tag, junk, tag)), (lines) => {
				// Mirror of the implementation's parse: trimmed, strictly vX.Y.Z.
				const parsed: [string, [number, number, number]][] = [];
				for (const line of lines) {
					const m = line.trim().match(/^v(\d+)\.(\d+)\.(\d+)$/);
					if (m)
						parsed.push([
							line.trim(),
							m.slice(1).map(Number) as [number, number, number],
						]);
				}
				const best = highestTag(lines);
				if (parsed.length === 0) {
					expect(best).toBeNull();
					return;
				}
				const geq = (
					a: readonly [number, number, number],
					b: readonly [number, number, number],
				) =>
					a[0] !== b[0]
						? a[0] > b[0]
						: a[1] !== b[1]
							? a[1] > b[1]
							: a[2] >= b[2];
				const max = parsed.reduce((a, b) =>
					geq(b[1], a[1]) && !geq(a[1], b[1]) ? b : a,
				);
				expect(best).toBe(max[0]);
				expect(parsed.every(([, n]) => geq(max[1], n))).toBe(true);
			}),
		);
	});
});

describe("computeRelease", () => {
	const one = (subject: string, body = "") => [{ subject, body }];

	test("version rules", () => {
		expect(computeRelease(null, one("a"))).toMatchObject({
			version: "v0.1.0",
			releasable: true,
		});
		expect(computeRelease("v1.2.3", one("fix: b")).version).toBe("v1.2.4");
		expect(computeRelease("v1.2.3", one("feat: b")).version).toBe("v1.3.0");
		expect(computeRelease("v0.4.0", one("feat!: b")).version).toBe("v0.5.0");
		expect(
			computeRelease("v1.2.3", one("feat: b", "BREAKING CHANGE: c")).version,
		).toBe("v2.0.0");
		// Only unlisted types: a version is still computed, but nothing is releasable.
		expect(computeRelease("v1.0.0", one("docs: d"))).toMatchObject({
			version: "v1.0.1",
			releasable: false,
		});
		expect(computeRelease("v1.0.0", one("chore: d")).releasable).toBe(false);
	});

	test("notes format", () => {
		expect(computeRelease(null, one("a")).notes).toBe("First release.");
		// Section order and scope prefix, capital first letter.
		expect(
			computeRelease("v1.0.0", [
				...one("fix(ui): render bug"),
				...one("feat: add export"),
			]).notes,
		).toBe(
			"## New features\n\n- Add export\n\n## Bug fixes\n\n- ui: Render bug",
		);
		// Only non-empty sections.
		expect(computeRelease("v1.0.0", one("fix: b")).notes).toBe(
			"## Bug fixes\n\n- B",
		);
		// Non-conventional and other listed types land under Changes; unlisted breaking too.
		expect(
			computeRelease("v1.0.0", [
				...one("perf: speed"),
				...one("Updated deps"),
				...one("chore!: drop node 16"),
			]).notes,
		).toBe(
			"## Changes\n\n- Speed\n- Updated deps\n- **Breaking:** Drop node 16",
		);
		// Breaking listed commits keep their section and gain the prefix.
		expect(computeRelease("v1.0.0", one("feat!: new api")).notes).toBe(
			"## New features\n\n- **Breaking:** New api",
		);
		// Identical bullets appear once.
		expect(
			computeRelease("v1.0.0", [...one("fix: same"), ...one("fix: same")])
				.notes,
		).toBe("## Bug fixes\n\n- Same");
	});

	test("trailers drop superseded and reverted commits and fold in-range fixes", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		const notes = computeRelease("v1.0.0", [
			c("aaaaaaa1", "feat: two logins"),
			c("bbbbbbb2", "feat: one login", "Why.\n\nSupersedes: AAAAAAA"),
			c("ccccccc3", "fix: guard the lease"),
			c(
				"ddddddd4",
				'Revert "fix: guard the lease"',
				"This reverts commit ccccccc3.",
			),
			c("eeeeeee5", "fix: login crash", "Fixes: bbbbbbb"),
			c("fffffff6", "fix: old bug", "Fixes: 1234567"),
		]).notes;
		expect(notes).toBe(
			"## New features\n\n- One login\n\n## Bug fixes\n\n- Old bug",
		);
		// A commit naming itself, or trailers without shas, change nothing.
		expect(
			computeRelease("v1.0.0", [c("aaaaaaa1", "fix: a", "Supersedes: aaaaaaa")])
				.notes,
		).toBe("## Bug fixes\n\n- A");
		// A feature reverted inside the range bumps nothing and leaves nothing to release.
		expect(
			computeRelease("v1.2.3", [
				c("aaaaaaa1", "feat: x"),
				c("bbbbbbb2", 'Revert "feat: x"', "Reverts: aaaaaaa1"),
			]),
		).toEqual({ version: "v1.2.4", notes: "", releasable: false });
	});

	test("a later commit over the same feature without a trailer keeps both bullets", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		// A partial rewrite of an earlier change carries no Supersedes line: both stay.
		expect(
			computeRelease("v1.0.0", [
				c("bbbbbbb2", "feat: reshape the login"),
				c("aaaaaaa1", "feat: two logins"),
			]).notes,
		).toBe("## New features\n\n- Reshape the login\n- Two logins");
		// A breaking replacement keeps its bullet and the major step; only its target drops.
		expect(
			computeRelease("v1.2.3", [
				c("bbbbbbb2", "feat!: one login", "Supersedes: aaaaaaa1"),
				c("aaaaaaa1", "feat: two logins"),
			]),
		).toEqual({
			version: "v2.0.0",
			notes: "## New features\n\n- **Breaking:** One login",
			releasable: true,
		});
	});

	// Send-back 3 (OTTR-1692, blockers 21-23): the composer must not police commit body
	// prose. A list-markered trailer line, a Markdown example, or a lone "-" bullet stays
	// prose; only a trailer at the start of a body line cancels a bullet.
	test("blocker 21: a list-markered Supersedes line composes notes normally", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		expect(
			computeRelease("v1.0.0", [
				c("bbbbbbb2", "fix: scope the change", "- Supersedes: aaaaaaa1"),
				c("aaaaaaa1", "fix: the scoped change"),
			]).notes,
		).toBe("## Bug fixes\n\n- Scope the change\n- The scoped change");
	});

	test("blocker 22: a Markdown example trailer with no matching sha composes notes normally", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		expect(
			computeRelease("v1.0.0", [
				c(
					"bbbbbbb2",
					"fix: document the flag",
					"Example usage:\n- Fixes: deadbeef",
				),
				c("aaaaaaa1", "fix: the flag"),
			]).notes,
		).toBe("## Bug fixes\n\n- Document the flag\n- The flag");
	});

	test("blocker 23: a lone dash bullet before a valid trailer changes nothing", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		// The trailer sits at a real line start and still cancels its target; the dash
		// line must not make the composer reject the valid trailer.
		expect(
			computeRelease("v1.0.0", [
				c("bbbbbbb2", "fix: tidy", "-\nSupersedes: aaaaaaa1"),
				c("aaaaaaa1", "fix: the tidy change"),
			]).notes,
		).toBe("## Bug fixes\n\n- Tidy");
	});

	test("cancel chains, breaking folds and partly out-of-range trailers", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		// git log order: newest first. A revert of a revert restores the feature.
		expect(
			computeRelease("v1.2.3", [
				c("ccccccc3", "Revert again", "This reverts commit bbbbbbb2."),
				c("bbbbbbb2", "Revert once", "This reverts commit aaaaaaa1."),
				c("aaaaaaa1", "feat: a"),
			]),
		).toEqual({
			version: "v1.3.0",
			notes: "## New features\n\n- A",
			releasable: true,
		});
		// A reverted replacement no longer supersedes the original.
		expect(
			computeRelease("v1.2.3", [
				c("ccccccc3", "Revert b", "Reverts: bbbbbbb2"),
				c("bbbbbbb2", "feat: b", "Supersedes: aaaaaaa1"),
				c("aaaaaaa1", "feat: a"),
			]).notes,
		).toBe("## New features\n\n- A");
		// A breaking fix keeps its bullet and its major bump.
		expect(
			computeRelease("v1.2.3", [
				c("bbbbbbb2", "fix!: rename the flag", "Fixes: aaaaaaa1"),
				c("aaaaaaa1", "feat: a"),
			]),
		).toEqual({
			version: "v2.0.0",
			notes:
				"## New features\n\n- A\n\n## Bug fixes\n\n- **Breaking:** Rename the flag",
			releasable: true,
		});
		// One target before the range keeps the fix and the revert.
		expect(
			computeRelease("v1.2.3", [
				c("ccccccc3", "fix: both", "Fixes: aaaaaaa1\nFixes: 1234567"),
				c("bbbbbbb2", "Revert two", "Reverts: aaaaaaa1\nReverts: 7654321"),
				c("aaaaaaa1", "feat: a"),
			]).notes,
		).toBe("## Bug fixes\n\n- Both\n\n## Changes\n\n- Revert two");
	});

	// The velvarr v0.47.0 first case: a docs-typed commit whose Supersedes trailer names a
	// fix in the same range drops that fix's bullet; the docs commit itself gets none.
	test("a docs commit's Supersedes trailer drops the superseded fix's bullet", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		// git log order: newest first.
		expect(
			computeRelease("v1.2.3", [
				c(
					"ccccccc3",
					"docs: keep the change out",
					"Note.\n\nSupersedes: aaaaaaa1",
				),
				c("bbbbbbb2", "feat: y"),
				c("aaaaaaa1", "fix: x"),
			]).notes,
		).toBe("## New features\n\n- Y");
	});

	test("a Supersedes sha outside the range changes nothing", () => {
		const c = (sha: string, subject: string, body = "") => ({
			sha,
			subject,
			body,
		});
		// The named commit shipped in an earlier release; the superseder keeps its bullet.
		expect(
			computeRelease("v1.2.3", [c("bbbbbbb2", "fix: y", "Supersedes: 1234567")])
				.notes,
		).toBe("## Bug fixes\n\n- Y");
	});

	test("property: without trailers every listed commit keeps its bullet", async () => {
		const hex = fc.stringMatching(/^[0-9a-f]{40}$/);
		await fc.assert(
			fc.property(
				fc.array(fc.tuple(hex, fc.stringMatching(/^[a-z ]{1,10}$/)), {
					maxLength: 8,
				}),
				fc.string(),
				(rows, junk) => {
					fc.pre(!/(supersedes|reverts|fixes):|reverts commit/i.test(junk));
					const commits = rows.map(([sha, d], i) => ({
						sha,
						subject: `fix: ${i} ${d}`,
						body: junk,
					}));
					const notes = computeRelease("v1.0.0", commits).notes;
					for (const [i] of rows.entries()) expect(notes).toContain(`- ${i} `);
				},
			),
		);
	});
});

describe("computeRelease non-product path filter", () => {
	test("non-product commits drop their bullets, the product feature stays", () => {
		const { notes, releasable } = computeRelease("v1.0.0", [
			{ subject: "feat: export dialog", body: "", files: ["src/export.ts"] },
			{
				subject: "feat: center the built with Ottr badge",
				body: "",
				files: ["landing/index.html"],
			},
			{
				subject: "feat: add the built with Ottr badge to README.md",
				body: "",
				files: ["README.md"],
			},
		]);
		expect(notes).toBe("## New features\n\n- Export dialog");
		expect(releasable).toBe(true);
	});

	test("a breaking commit under a non-product path keeps its bullet", () => {
		const { notes } = computeRelease("v1.0.0", [
			{
				subject: "feat!: new config format",
				body: "",
				files: [".github/workflows/ci.yml"],
			},
		]);
		expect(notes).toBe("## New features\n\n- **Breaking:** New config format");
	});

	test("the version bump reads every commit, the filter shapes the notes only", () => {
		const all = [
			{ subject: "feat: export dialog", body: "", files: ["src/export.ts"] },
			{
				subject: "feat: center the badge",
				body: "",
				files: ["landing/index.html"],
			},
		];
		expect(computeRelease("v1.2.3", all).version).toBe("v1.3.0");
	});

	test("the defaults cover ci and release scripts, not only the site folders", () => {
		const { notes, releasable } = computeRelease("v1.0.0", [
			{
				subject: "feat: tighten the ci gate",
				body: "",
				files: ["ci/check.sh"],
			},
			{
				subject: "feat: bump the release script",
				body: "",
				files: ["scripts/release.mjs"],
			},
		]);
		expect(notes).toBe("");
		expect(releasable).toBe(false);
	});

	test("the project's patterns extend the defaults, commits without files keep", () => {
		const all = [
			{
				subject: "feat: generated client",
				body: "",
				files: ["src/generated/client.ts"],
			},
			{ subject: "fix: b", body: "" },
		];
		expect(computeRelease("v1.0.0", all, ["src/generated/**"]).notes).toBe(
			"## Bug fixes\n\n- B",
		);
	});
});

describe("includedTasks", () => {
	// Rows in creation order with a growing target-commits counter; a no-op card repeats the count.
	const t = (
		id: string,
		commits: number | null,
		doneAt: number,
		extra: Partial<Parameters<typeof includedTasks>[0][number]> = {},
	) => ({
		id,
		title: `task ${id}`,
		stage: "done" as const,
		cancelledAt: null,
		releaseVersion: null,
		doneAt,
		commits,
		...extra,
	});

	test("window, order and no-op drop", () => {
		// v0.3.0's tagged commit landed at 100; card a merged before it (out), cards b..d after.
		const rows = [
			t("a", 10, 90),
			t("b", 13, 110), // 3 commits of its own
			t("q", 13, 120), // question-only: moved the target by zero
			t("c", null, 130), // unmeasured counter: kept rather than hidden
			t("d", 16, 140),
			t("r", 5, 150, { releaseVersion: "v0.4.0" }), // release card itself
			t("x", 17, 160, { cancelledAt: 1 }), // cancelled
			t("y", 99, 170, { stage: "in_progress" as const }), // not done
		];
		expect(includedTasks(rows, 100)).toEqual([
			{ id: "b", title: "task b" },
			{ id: "c", title: "task c" },
			{ id: "d", title: "task d" },
		]);
	});

	test("baseline is the target count at the last release, not zero", () => {
		// b repeats the pre-release count: a card merged between b's branch and the tag
		// would carry its own work, so a zero delta still means "nothing of its own".
		const rows = [t("old", 12, 50), t("b", 12, 110), t("c", 14, 120)];
		expect(includedTasks(rows, 100)).toEqual([{ id: "c", title: "task c" }]);
	});

	test("first release (since 0): leading no-op dropped, the rest kept", () => {
		const rows = [t("q", 0, 10), t("b", 3, 20)];
		expect(includedTasks(rows, 0)).toEqual([{ id: "b", title: "task b" }]);
	});
});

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

/** git for fixtures with a throwaway identity — never the git() under test (see release.test.ts). */
function must(cwd: string, ...args: string[]): string {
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

describe("against real repos", () => {
	// A bare "origin" and a main checkout whose main tracks origin/main. Real git spawns are slow
	// (see worktree.test.ts), hence the 60 s ceilings.
	let root = "";
	let origin = "";
	let main = "";
	let a = "";
	let feat = "";
	let head = "";
	let side = "";
	beforeAll(async () => {
		sweepStaleFixtures("ott-release-test-");
		root = mkdtempSync(join(tmpdir(), "ott-release-test-"));
		origin = join(root, "origin.git");
		main = join(root, "main");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		await must(root, "init", "-q", "-b", "main", main);
		// publishRelease runs its own `git tag -a`, which needs a committer identity the
		// fixture's -c flags don't cover; CI runners have no global git identity.
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		await must(main, "commit", "-q", "--allow-empty", "-m", "a");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		a = await must(main, "rev-parse", "HEAD");
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("planRelease without tags: the first release", async () => {
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: a,
		});
		expect(plan).toEqual({
			sha: a,
			from: null,
			version: "v0.1.0",
			notes: "First release.",
			commits: 1,
			blocked: null,
		});
	}, 60_000);

	test("after v0.1.0, feat and fix give v0.2.0 with both bullets", async () => {
		await must(main, "tag", "-a", "v0.1.0", "-m", "v0.1.0", a);
		await must(main, "push", "-q", "origin", "refs/tags/v0.1.0");
		await must(main, "commit", "-q", "--allow-empty", "-m", "feat: x");
		feat = await must(main, "rev-parse", "HEAD");
		await must(main, "commit", "-q", "--allow-empty", "-m", "fix: y");
		head = await must(main, "rev-parse", "HEAD");
		await must(main, "push", "-q", "origin", "main");
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: head,
		});
		expect(plan).toEqual({
			sha: head,
			from: "v0.1.0",
			version: "v0.2.0",
			notes: "## New features\n\n- X\n\n## Bug fixes\n\n- Y",
			commits: 2,
			blocked: null,
		});
	}, 60_000);

	test("an explicit sha behind the head keeps that sha and drops the later commit", async () => {
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: feat,
		});
		expect(plan.sha).toBe(feat);
		expect(plan).toMatchObject({
			version: "v0.2.0",
			notes: "## New features\n\n- X",
			commits: 1,
			blocked: null,
		});
	}, 60_000);

	test("planRelease reads shas, so a Fixes trailer folds the fix", async () => {
		await must(main, "switch", "-q", "-c", "fold", head);
		const msg = `fix: z\n\nFixes: ${feat.slice(0, 7)}`;
		await must(main, "commit", "-q", "--allow-empty", "-m", msg);
		const fold = await must(main, "rev-parse", "HEAD");
		await must(main, "switch", "-q", "main");
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: fold,
		});
		expect(plan.notes).toBe("## New features\n\n- X\n\n## Bug fixes\n\n- Y");
	}, 60_000);

	test("planRelease keeps a feature that git revert restored", async () => {
		await must(main, "switch", "-q", "-c", "rerevert", head);
		writeFileSync(join(main, "w.txt"), "w\n");
		await must(main, "add", "w.txt");
		await must(main, "commit", "-q", "-m", "feat: w");
		await must(main, "revert", "--no-edit", "HEAD");
		await must(main, "revert", "--no-edit", "HEAD");
		const tip = await must(main, "rev-parse", "HEAD");
		await must(main, "switch", "-q", "main");
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: tip,
		});
		expect(plan.notes).toBe(
			"## New features\n\n- W\n- X\n\n## Bug fixes\n\n- Y",
		);
	}, 60_000);

	test("planRelease reads bodies, so a Supersedes trailer drops the replaced commit", async () => {
		await must(main, "switch", "-q", "-c", "supersede", head);
		const msg = `feat: x2\n\nSupersedes: ${feat.slice(0, 7)}`;
		await must(main, "commit", "-q", "--allow-empty", "-m", msg);
		const sup = await must(main, "rev-parse", "HEAD");
		await must(main, "switch", "-q", "main");
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: sup,
		});
		expect(plan.notes).toBe("## New features\n\n- X2\n\n## Bug fixes\n\n- Y");
	}, 60_000);

	test("a sha not on the target is blocked", async () => {
		await must(main, "switch", "-q", "-c", "side");
		await must(main, "commit", "-q", "--allow-empty", "-m", "side work");
		side = await must(main, "rev-parse", "HEAD");
		await must(main, "switch", "-q", "main");
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: side,
		});
		expect(plan.blocked).toBe(
			`Commit ${side.slice(0, 7)} is not on origin/main.`,
		);
	}, 60_000);

	test("a computed version whose tag already exists on an unmerged commit is blocked", async () => {
		// Not at the head: a tag merged into the head would become `from` instead.
		await must(main, "tag", "-a", "v0.2.0", "-m", "v0.2.0", side);
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: head,
		});
		expect(plan.blocked).toBe("Tag v0.2.0 already exists.");
	}, 60_000);

	test("an invalid sha is blocked with the given text and kept as plan.sha", async () => {
		const bad = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: bad,
		});
		expect(plan.sha).toBe(bad);
		expect(plan.blocked).toBe(
			`Commit ${bad.slice(0, 7)} is not on origin/main.`,
		);
	}, 60_000);

	test("publishRelease tags the given sha, pushes it, and is idempotent", async () => {
		const log = await publishRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			reviewed: feat,
			sha: feat,
			version: "v0.9.0",
			notes: "n",
			github: null,
		});
		expect(log).toBe(`tagged v0.9.0 at ${feat.slice(0, 7)}, pushed`);
		// Annotated tag, message = version, pointing at the given sha even though the head moved on.
		expect(await must(main, "cat-file", "-t", "refs/tags/v0.9.0")).toBe("tag");
		expect(
			await must(
				main,
				"for-each-ref",
				"--format=%(contents:subject)",
				"refs/tags/v0.9.0",
			),
		).toBe("v0.9.0");
		expect(await must(main, "rev-parse", "refs/tags/v0.9.0^{commit}")).toBe(
			feat,
		);
		expect(await must(main, "ls-remote", "--tags", origin)).toContain(
			"refs/tags/v0.9.0",
		);

		// A second identical call succeeds and changes nothing.
		await publishRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			reviewed: feat,
			sha: feat,
			version: "v0.9.0",
			notes: "n",
			github: null,
		});
		expect(await must(main, "rev-parse", "refs/tags/v0.9.0^{commit}")).toBe(
			feat,
		);
	}, 60_000);

	test("publishRelease rejects a version that already points at another commit", async () => {
		await expect(
			publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: feat,
				sha: head,
				version: "v0.9.0",
				notes: "n",
				github: null,
			}),
		).rejects.toThrow(/already exists/);
		expect(await must(main, "rev-parse", "refs/tags/v0.9.0^{commit}")).toBe(
			feat,
		);
	}, 60_000);

	test("publishRelease tags a head past the reviewed commit and groups the later commits into the notes", async () => {
		// The fake gh is a sh script: off Windows it also records the notes the release gets.
		const sh = process.platform !== "win32";
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(
			script,
			'#!/bin/sh\n[ "$2" = view ] && exit 1\nwhile [ $# -gt 0 ]; do [ "$1" = --notes ] && printf %s "$2" > "$0.notes"; shift; done\n',
		);
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		if (sh) process.env.PATH = `${bin}:${saved}`;
		try {
			const log = await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: feat,
				sha: head,
				version: "v0.9.1",
				notes: "## New features\n\n- X",
				github: sh ? "https://github.com/o/r" : null,
			});
			expect(log).toStartWith(
				`tagged v0.9.1 at ${head.slice(0, 7)} (late fixes: 1), pushed`,
			);
			expect(await must(main, "rev-parse", "refs/tags/v0.9.1^{commit}")).toBe(
				head,
			);
			if (sh)
				expect(readFileSync(`${script}.notes`, "utf8")).toBe(
					"## New features\n\n- X\n\n## Bug fixes\n\n- fix: y (not reviewed)",
				);
		} finally {
			process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("publishRelease marks a finding merge reviewed and a later outside commit not reviewed", async () => {
		// The fake gh is a sh script: off Windows it also records the notes the release gets.
		const sh = process.platform !== "win32";
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(
			script,
			'#!/bin/sh\n[ "$2" = view ] && exit 1\nwhile [ $# -gt 0 ]; do [ "$1" = --notes ] && printf %s "$2" > "$0.notes"; shift; done\n',
		);
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		if (sh) process.env.PATH = `${bin}:${saved}`;
		try {
			// Reviewed commit, then the finding card's merge, then an outside commit on top.
			await must(main, "commit", "-q", "--allow-empty", "-m", "fix: y2");
			const finding = await must(main, "rev-parse", "HEAD");
			await must(main, "commit", "-q", "--allow-empty", "-m", "feat: z");
			const outside = await must(main, "rev-parse", "HEAD");
			const log = await publishRelease({
				mainPath: main,
				reviewed: head,
				sha: outside,
				version: "v9.9.9",
				notes: "Planned.\n\n## Changes\n\n- Planned thing",
				findings: [finding],
				github: sh ? "https://github.com/o/r" : null,
				originUrl: origin,
				target: "origin/main",
			});
			expect(log).toStartWith(
				`tagged v9.9.9 at ${outside.slice(0, 7)} (late fixes: 2), pushed`,
			);
			expect(await must(main, "rev-parse", "refs/tags/v9.9.9^{commit}")).toBe(
				outside,
			);
			if (sh)
				expect(readFileSync(`${script}.notes`, "utf8")).toBe(
					"Planned.\n\n## Changes\n\n- Planned thing\n\n## New features\n\n- feat: z (not reviewed)\n\n## Bug fixes\n\n- fix: y2",
				);
		} finally {
			process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("publishRelease keeps notes unchanged when nothing is late", async () => {
		const log = await publishRelease({
			mainPath: main,
			reviewed: head,
			sha: head,
			version: "v9.9.8",
			notes: "Planned.\n\n## Changes\n\n- Planned thing",
			github: null,
			originUrl: origin,
			target: "origin/main",
		});
		expect(log).toBe(`tagged v9.9.8 at ${head.slice(0, 7)}, pushed`);
		const marked = await lateCommits(main, head, head, []);
		expect(marked).toEqual([]);
		expect(
			lateNotes("Planned.\n\n## Changes\n\n- Planned thing", marked!),
		).toBe("Planned.\n\n## Changes\n\n- Planned thing");
	}, 60_000);

	test("a late Supersedes trailer drops the superseded commit's bullet", async () => {
		const base = await must(main, "rev-parse", "HEAD");
		await must(main, "commit", "-q", "--allow-empty", "-m", "feat: a");
		const superseded = await must(main, "rev-parse", "HEAD");
		const msg = `feat: b\n\nSupersedes: ${superseded.slice(0, 7)}`;
		await must(main, "commit", "-q", "--allow-empty", "-m", msg);
		const tip = await must(main, "rev-parse", "HEAD");
		const marked = await lateCommits(main, base, tip, []);
		expect(marked?.map((c) => [c.subject, c.reviewed])).toEqual([
			["feat: b", false],
			["feat: a", false],
		]);
		expect(lateNotes("", marked!)).toBe(
			"## New features\n\n- feat: b (not reviewed)",
		);
	}, 60_000);

	test("lateCommits marks each finding segment and leaves gaps unmarked", async () => {
		// From the current tip: finding 1's merge, an outside commit, finding 2's merge, an
		// outside commit on top. findings are given in done (oldest first) order.
		const base = await must(main, "rev-parse", "HEAD");
		await must(main, "commit", "-q", "--allow-empty", "-m", "fix: f1");
		const f1 = await must(main, "rev-parse", "HEAD");
		await must(main, "commit", "-q", "--allow-empty", "-m", "chore: gap1");
		await must(main, "commit", "-q", "--allow-empty", "-m", "fix: f2");
		const f2 = await must(main, "rev-parse", "HEAD");
		await must(main, "commit", "-q", "--allow-empty", "-m", "chore: gap2");
		const gap2 = await must(main, "rev-parse", "HEAD");
		const marked = await lateCommits(main, base, gap2, [f1, f2]);
		expect(marked?.map((c) => [c.subject, c.reviewed])).toEqual([
			["chore: gap2", false],
			["fix: f2", true],
			["chore: gap1", true],
			["fix: f1", true],
		]);
	}, 60_000);

	test("publishRelease refuses a head without the reviewed commit and tags nothing", async () => {
		await expect(
			publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: side,
				sha: head,
				version: "v0.9.2",
				notes: "n",
				github: null,
			}),
		).rejects.toThrow(
			`${head.slice(0, 7)} does not contain the reviewed commit ${side.slice(0, 7)}`,
		);
		expect(await must(main, "tag", "--list", "v0.9.2")).toBe("");
	}, 60_000);

	test("dry run names the app identity and runs nothing", async () => {
		// The fake gh records every call in a marker file; a dry run must never invoke it.
		const sh = process.platform !== "win32";
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(script, '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$0.argv"\n');
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		if (sh) process.env.PATH = `${bin}:${saved}`;
		try {
			const log = await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: feat,
				sha: head,
				version: "v0.9.2",
				notes: "n",
				github: "https://github.com/o/r",
				releaseToken: {
					token: "ghs_aaaa0000aaaa0000",
					label: "GitHub app rel-bot",
				},
				dryRun: true,
			});
			// The head holds the reviewed feat plus one late fix, so the tag part names it.
			// The fixture origin is a local bare path: no https host for the scoped helper,
			// so the push part names the origin's own credentials while the gh release part
			// still runs as the app token.
			expect(log).toBe(
				`dry run: would tag v0.9.2 at ${head.slice(0, 7)} (late fixes: 1), would push the tag to origin with the origin's own credentials, would create the GitHub release v0.9.2 as GitHub app rel-bot`,
			);
			expect(await must(main, "tag", "--list", "v0.9.2")).toBe("");
			expect(existsSync(`${script}.argv`)).toBe(false);
		} finally {
			if (sh) process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);

	test("dry run without an identity names the user token for gh only", async () => {
		// No GH_TOKEN in the env: the push part cannot claim it, so the push names the
		// origin's own credentials and only the GitHub release part names the user token.
		const savedToken = process.env.GH_TOKEN;
		delete process.env.GH_TOKEN;
		try {
			const log = await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: head,
				sha: head,
				version: "v0.9.3",
				notes: "n",
				github: "https://github.com/o/r",
				dryRun: true,
			});
			expect(log.split("the GH_TOKEN user token").length - 1).toBe(1);
			expect(log).toContain(
				"would push the tag to origin with the origin's own credentials",
			);
			expect(await must(main, "tag", "--list", "v0.9.3")).toBe("");
		} finally {
			if (savedToken !== undefined) process.env.GH_TOKEN = savedToken;
		}
	}, 60_000);

	test("dry run names the app identity for both steps on the configured host", async () => {
		const log = await publishRelease({
			mainPath: main,
			originUrl: "https://github.com/octo/widget",
			reviewed: head,
			sha: head,
			version: "v0.9.4",
			notes: "n",
			github: "https://github.com/octo/widget",
			releaseToken: {
				token: "ghs_aaaa0000aaaa0000",
				label: "GitHub app rel-bot",
			},
			dryRun: true,
		});
		expect(log).toBe(
			`dry run: would tag v0.9.4 at ${head.slice(0, 7)}, would push the tag to origin as GitHub app rel-bot, would create the GitHub release v0.9.4 as GitHub app rel-bot`,
		);
	}, 60_000);

	test("dry run names the user token for the push when GH_TOKEN covers the host", async () => {
		const savedToken = process.env.GH_TOKEN;
		process.env.GH_TOKEN = "gh_dry_user_001";
		try {
			const log = await publishRelease({
				mainPath: main,
				originUrl: "https://github.com/octo/widget",
				reviewed: head,
				sha: head,
				version: "v0.9.5",
				notes: "n",
				github: "https://github.com/octo/widget",
				dryRun: true,
			});
			expect(log.split("the GH_TOKEN user token").length - 1).toBe(2);
		} finally {
			if (savedToken === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = savedToken;
		}
	}, 60_000);

	test("dry run on an ssh origin names the origin's own credentials for the push", async () => {
		const log = await publishRelease({
			mainPath: main,
			originUrl: "git@github.com:octo/widget.git",
			reviewed: head,
			sha: head,
			version: "v0.9.6",
			notes: "n",
			github: "https://github.com/octo/widget",
			releaseToken: {
				token: "ghs_aaaa0000aaaa0000",
				label: "GitHub app rel-bot",
			},
			dryRun: true,
		});
		// The scoped https helper never answers an ssh remote: the push keeps the origin's
		// own ssh credentials, while the gh release still runs as the app token.
		expect(log).toBe(
			`dry run: would tag v0.9.6 at ${head.slice(0, 7)}, would push the tag to origin with the origin's own credentials, would create the GitHub release v0.9.6 as GitHub app rel-bot`,
		);
	}, 60_000);

	test("dry run on another host names the origin's own credentials for the push", async () => {
		const log = await publishRelease({
			mainPath: main,
			originUrl: "https://gitlab.com/octo/widget",
			reviewed: head,
			sha: head,
			version: "v0.9.7",
			notes: "n",
			github: "https://github.com/octo/widget",
			releaseToken: {
				token: "ghs_aaaa0000aaaa0000",
				label: "GitHub app rel-bot",
			},
			dryRun: true,
		});
		// The GitHub token must never reach another host's helper: the push keeps the
		// origin's own credentials there too.
		expect(log).toBe(
			`dry run: would tag v0.9.7 at ${head.slice(0, 7)}, would push the tag to origin with the origin's own credentials, would create the GitHub release v0.9.7 as GitHub app rel-bot`,
		);
	}, 60_000);

	test("dry run refuses an existing tag at another commit", async () => {
		await must(main, "tag", "-a", "v0.9.9", "-m", "v0.9.9", feat);
		try {
			await expect(
				publishRelease({
					mainPath: main,
					originUrl: origin,
					target: "origin/main",
					reviewed: feat,
					sha: head,
					version: "v0.9.9",
					notes: "n",
					github: "https://github.com/o/r",
					releaseToken: {
						token: "ghs_aaaa0000aaaa0000",
						label: "GitHub app rel-bot",
					},
					dryRun: true,
				}),
			).rejects.toThrow(/already exists/);
		} finally {
			await must(main, "tag", "-d", "v0.9.9");
		}
	}, 60_000);

	test("the release runs gh with the identity's GH_TOKEN", async () => {
		// The fake gh records its argv and the two token env names, then lets release view
		// fail and release create succeed.
		const sh = process.platform !== "win32";
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(
			script,
			'#!/bin/sh\nprintf \'%s\\n\' "$*" > "$0.argv"\nprintf \'GH_TOKEN=%s\\n\' "$GH_TOKEN" > "$0.env"\nprintf \'GH_ENTERPRISE_TOKEN=%s\\n\' "$GH_ENTERPRISE_TOKEN" >> "$0.env"\n[ "$2" = view ] && exit 1\nexit 0\n',
		);
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		if (sh) process.env.PATH = `${bin}:${saved}`;
		try {
			const log = await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: feat,
				sha: head,
				version: "v0.9.2",
				notes: "n",
				github: sh ? "https://github.com/o/r" : null,
				releaseToken: { token: "ghs_live_0001", label: "GitHub app rel-bot" },
			});
			expect(log).toStartWith(`tagged v0.9.2 at ${head.slice(0, 7)}`);
			expect(log).toContain("pushed");
			expect(await must(main, "rev-parse", "refs/tags/v0.9.2^{commit}")).toBe(
				head,
			);
			if (sh) {
				const envDump = readFileSync(`${script}.env`, "utf8");
				expect(envDump).toContain("GH_TOKEN=ghs_live_0001");
				expect(envDump).toContain("GH_ENTERPRISE_TOKEN=\n");
				// The token appears only in the GH_TOKEN line: never in argv, never elsewhere.
				expect(
					envDump.split("\n").filter((l) => l.includes("ghs_live_0001")),
				).toEqual(["GH_TOKEN=ghs_live_0001"]);
				expect(
					readFileSync(`${script}.argv`, "utf8")
						.split("\n")
						.filter((l) => l.includes("ghs_live_0001")),
				).toEqual([]);
			}
		} finally {
			if (sh) process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});

// docs/specs/release-notes-compose-at-publish.md: two delta rounds and a publish with late
// commits give one clean document, composed once over the full range since v1.0.0.
describe("release notes composed once over the full range", () => {
	let root = "";
	let origin = "";
	let main = "";
	const commit = async (...messages: string[]) => {
		await must(
			main,
			"commit",
			"-q",
			"--allow-empty",
			...messages.flatMap((m) => ["-m", m]),
		);
		return await must(main, "rev-parse", "HEAD");
	};
	/** Runs `fn` with a fake gh on PATH that records the `--notes` value; off Windows only. */
	const withFakeGh = async (
		fn: (github: string | null) => Promise<void>,
	): Promise<string | null> => {
		const sh = process.platform !== "win32";
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(
			script,
			'#!/bin/sh\n[ "$2" = view ] && exit 1\nwhile [ $# -gt 0 ]; do [ "$1" = --notes ] && printf %s "$2" > "$0.notes"; shift; done\n',
		);
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		if (sh) process.env.PATH = `${bin}:${saved}`;
		try {
			await fn(sh ? "https://github.com/o/r" : null);
			return sh ? readFileSync(`${script}.notes`, "utf8") : null;
		} finally {
			process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	};
	beforeAll(async () => {
		sweepStaleFixtures("ott-release-compose-");
		root = mkdtempSync(join(tmpdir(), "ott-release-compose-"));
		origin = join(root, "origin.git");
		main = join(root, "main");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		await must(root, "init", "-q", "-b", "main", main);
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		await commit("init");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		await must(main, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("two delta rounds and late commits publish one section per type without internal or superseded bullets", async () => {
		const version = "v1.1.0";
		const alpha = await commit("feat: alpha");
		await commit("test: cover alpha");
		const planned = await commit("fix: first bug");
		const created = await composeRangeNotes({
			mainPath: main,
			sha: planned,
			version,
		});
		expect(created).toEqual({
			notes: "## New features\n\n- Alpha\n\n## Bug fixes\n\n- First bug",
			releasable: true,
		});
		const settle = async (reviewed: string, sha: string, notes: string) =>
			await releaseNotesFor({
				mainPath: main,
				reviewed,
				sha,
				version,
				notes,
				marked: (await lateCommits(main, reviewed, sha, []))!,
				// The settle's own call (settledDelta): the round just reviewed the whole
				// range, so its commits take no ` (not reviewed)` mark.
				rangeReviewed: true,
			});
		// Delta round 1.
		await commit("fix: second bug");
		await commit("docs: explain");
		const h1 = await commit("chore: tidy");
		const round1 = await settle(planned, h1, created!.notes);
		expect(round1).toEqual({
			notes:
				"## New features\n\n- Alpha\n\n## Bug fixes\n\n- Second bug\n- First bug",
			diff: null,
		});
		// Delta round 2: the new feature supersedes alpha; the internal types get no bullet.
		await commit("feat: alpha two", `Supersedes: ${alpha.slice(0, 7)}`);
		await commit("refactor: inner");
		await commit("style: prettier");
		await commit("ci: pipeline");
		await commit("build: bundler");
		const h2 = await commit("fix: third bug");
		const round2 = await settle(h1, h2, round1.notes);
		expect(round2).toEqual({
			notes:
				"## New features\n\n- Alpha two\n\n## Bug fixes\n\n- Third bug\n- Second bug\n- First bug",
			diff: null,
		});
		// Late commits after the last delta round, then the publish.
		await commit("fix: fourth bug");
		const late = await commit("test: more");
		const logged: string[] = [];
		const published = await withFakeGh(async (github) => {
			const out = await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed: h2,
				sha: late,
				version,
				notes: round2.notes,
				github,
				log: (line) => {
					logged.push(line);
				},
			});
			expect(out).toStartWith(
				`tagged v1.1.0 at ${late.slice(0, 7)} (late fixes: 2), pushed`,
			);
		});
		if (published !== null)
			expect(published).toBe(
				"## New features\n\n- Alpha two\n\n## Bug fixes\n\n- Fourth bug (not reviewed)\n- Third bug\n- Second bug\n- First bug",
			);
		expect(logged).toEqual([]);
	}, 60_000);

	test("edited stored notes stay, the late fix joins their section, and the log gets the diff", async () => {
		const version = "v1.6.0";
		await must(main, "tag", "v1.5.0");
		const reviewed = await commit("fix: reviewed bug");
		await commit("fix: late bug");
		const late = await commit("test: late test");
		const logged: string[] = [];
		const published = await withFakeGh(async (github) => {
			await publishRelease({
				mainPath: main,
				originUrl: origin,
				target: "origin/main",
				reviewed,
				sha: late,
				version,
				notes: "## Bug fixes\n\n- Hand-written fix",
				github,
				log: (line) => {
					logged.push(line);
				},
			});
		});
		if (published !== null)
			expect(published).toBe(
				"## Bug fixes\n\n- Hand-written fix\n- fix: late bug (not reviewed)",
			);
		expect(logged).toEqual([
			"release notes keep the stored text; the composed notes of the full range differ:\n- - Hand-written fix\n- - fix: late bug (not reviewed)\n+ - Late bug (not reviewed)\n+ - Reviewed bug",
		]);
	}, 60_000);

	test("the board's composed notes mark the late commits no review covered", async () => {
		const version = "v1.8.0";
		await must(main, "tag", "v1.7.0");
		const reviewed = await commit("fix: reviewed bug");
		await commit("fix: outside bug");
		await commit("feat: outside feature");
		const head = await commit("test: internal");
		const created = await composeRangeNotes({
			mainPath: main,
			sha: reviewed,
			version,
		});
		expect(created).toEqual({
			notes: "## Bug fixes\n\n- Reviewed bug",
			releasable: true,
		});
		// The stored notes are the board's own composition, so the answer is the full-range
		// composition — with the mark on every bullet no finding head anchors
		// (docs/specs/late-commits-in-release-approval.md: never falsely reassuring).
		const out = await releaseNotesFor({
			mainPath: main,
			reviewed,
			sha: head,
			version,
			notes: created!.notes,
			marked: (await lateCommits(main, reviewed, head, []))!,
		});
		expect(out).toEqual({
			notes:
				"## New features\n\n- Outside feature (not reviewed)\n\n## Bug fixes\n\n- Outside bug (not reviewed)\n- Reviewed bug",
			diff: null,
		});
	}, 60_000);

	test("a settled delta round stores the range it reviewed without the not-reviewed mark", async () => {
		const version = "v1.9.0";
		await must(main, "tag", "v1.8.0");
		const base = await commit("fix: planned bug");
		await commit("fix: delta found bug");
		await commit("feat: delta feature");
		const head = await must(main, "rev-parse", "HEAD");
		const marked = (await lateCommits(main, base, head, []))!;
		// The settle's call (settledDelta): rangeReviewed because the round just reviewed
		// the whole base..head range, clean or with findings. An edited card keeps its text
		// and gains the range's bullets without any mark.
		const edited = await releaseNotesFor({
			mainPath: main,
			reviewed: base,
			sha: head,
			version,
			notes: "Planned.\n\n## Changes\n\n- Planned thing",
			marked,
			rangeReviewed: true,
		});
		expect(edited.notes).toBe(
			"Planned.\n\n## Changes\n\n- Planned thing\n\n## New features\n\n- feat: delta feature\n\n## Bug fixes\n\n- fix: delta found bug",
		);
		// The unedited card gets the full-range composition, also without the mark.
		const created = await composeRangeNotes({
			mainPath: main,
			sha: base,
			version,
		});
		const plain = await releaseNotesFor({
			mainPath: main,
			reviewed: base,
			sha: head,
			version,
			notes: created!.notes,
			marked,
			rangeReviewed: true,
		});
		expect(plain).toEqual({
			notes:
				"## New features\n\n- Delta feature\n\n## Bug fixes\n\n- Delta found bug\n- Planned bug",
			diff: null,
		});
	}, 60_000);

	test("the mark lands on the composed bullet only, never on a heading it names", async () => {
		// kills: src/release.ts:1106 [StringLiteral]. The mark matches only lines that
		// start with "- ".
		// mutation reason: src/release.ts:172 [MethodExpression] — subjects come from
		// git log %s, which git already trims, so removing .trim() cannot change a bullet.
		// mutation reason: src/release.ts:1101 [MethodExpression] — a null in the texts
		// set never matches a string line, and an all-null set still marks no line.
		const version = "v1.10.0";
		await must(main, "tag", "v1.9.0");
		const reviewed = await commit("fix: reviewed thing");
		// "Bug fixes" is not a conventional subject, so it composes to the same text as
		// the composer's own section heading. The heading must stay unmarked, the bullet
		// takes the mark, and the scope and breaking prefixes must match the composition.
		// The composer emits bullets newest-first (git log order), like the tests above.
		await commit("fix(panel): late scope bug");
		await commit("feat!: late break");
		await commit("Update the readme");
		await commit("Bug fixes");
		const head = await commit("test: internal late");
		const created = await composeRangeNotes({
			mainPath: main,
			sha: reviewed,
			version,
		});
		expect(created).toEqual({
			notes: "## Bug fixes\n\n- Reviewed thing",
			releasable: true,
		});
		const out = await releaseNotesFor({
			mainPath: main,
			reviewed,
			sha: head,
			version,
			notes: created!.notes,
			marked: (await lateCommits(main, reviewed, head, []))!,
		});
		expect(out).toEqual({
			notes:
				"## New features\n\n- **Breaking:** Late break (not reviewed)\n\n## Bug fixes\n\n- panel: Late scope bug (not reviewed)\n- Reviewed thing\n\n## Changes\n\n- Bug fixes (not reviewed)\n- Update the readme (not reviewed)",
			diff: null,
		});
	}, 60_000);

	test("a full range with no releasable composition keeps the stored text and no diff", async () => {
		// kills: src/release.ts:1169 [ConditionalExpression]. The diff stays null when the
		// full range holds no releasable composition (docs only here); the ternary must
		// run lineDiff only for a releasable full range.
		const version = "v1.11.0";
		await must(main, "tag", "v1.10.0");
		const reviewed = await commit("docs: only notes");
		const head = await commit("docs: another note");
		const out = await releaseNotesFor({
			mainPath: main,
			reviewed,
			sha: head,
			version,
			notes: "Planned.\n\n## Changes\n\n- Planned thing",
			marked: (await lateCommits(main, reviewed, head, []))!,
		});
		expect(out).toEqual({
			notes: "Planned.\n\n## Changes\n\n- Planned thing",
			diff: null,
		});
	}, 60_000);
});

describe("lateNotes", () => {
	const late = (subject: string, reviewed = false) => ({
		sha: subject,
		subject,
		body: "",
		reviewed,
	});
	const notes = "## Bug fixes\n\n- Planned fix";

	test("merges each late group into the same-name section of the notes", () => {
		const planned =
			"Intro.\n\n## New features\n\n- Planned feature\n\n## Bug fixes\n\n- Planned fix\n";
		const marked = [late("fix: late fix"), late("feat: late feature", true)];
		expect(lateNotes(planned, marked)).toBe(
			"Intro.\n\n## New features\n\n- Planned feature\n- feat: late feature\n\n## Bug fixes\n\n- Planned fix\n- fix: late fix (not reviewed)",
		);
	});

	test("skips the internal types and appends a missing section under the composer's name", () => {
		const internal = "test docs chore style refactor ci build"
			.split(" ")
			.map((t) => late(`${t}: x`));
		expect(lateNotes(notes, internal)).toBe(notes);
		expect(lateNotes(notes, [...internal, late("perf: faster")])).toBe(
			"## Bug fixes\n\n- Planned fix\n\n## Changes\n\n- perf: faster (not reviewed)",
		);
	});

	test("keeps a breaking commit of an internal type", () => {
		expect(lateNotes(notes, [late("refactor!: x")])).toBe(
			"## Bug fixes\n\n- Planned fix\n\n## Changes\n\n- refactor!: x (not reviewed)",
		);
	});
});

// The non-product path filter over the real collectCommits reader (OTTR-1213): the
// notes drop the landing-page and README badge commits and keep the product feature
// and the breaking commit under .github.
describe("planRelease drops non-product commits from the notes", () => {
	let root = "";
	let dir = "";
	let head = "";
	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "ott-release-nonproduct-"));
		dir = join(root, "repo");
		await must(root, "init", "-q", "-b", "main", dir);
		await must(dir, "commit", "-q", "--allow-empty", "-m", "seed");
		await must(dir, "tag", "v0.1.0");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "export.ts"), "x");
		await must(dir, "add", ".");
		await must(dir, "commit", "-q", "-m", "feat: export dialog");
		mkdirSync(join(dir, "landing"), { recursive: true });
		writeFileSync(join(dir, "landing", "index.html"), "x");
		await must(dir, "add", ".");
		await must(
			dir,
			"commit",
			"-q",
			"-m",
			"feat: center the built with Ottr badge",
		);
		writeFileSync(join(dir, "README.md"), "x");
		await must(dir, "add", ".");
		await must(
			dir,
			"commit",
			"-q",
			"-m",
			"feat: add the built with Ottr badge to README.md",
		);
		// A non-ASCII name: without -z the log C-quotes the display path, whose leading
		// quote defeats the landing/** glob (OTTR-1213 blocker 2).
		writeFileSync(join(dir, "landing", "é.html"), "x");
		await must(dir, "add", ".");
		await must(dir, "commit", "-q", "-m", "feat: polish the landing page");
		mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
		writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "x");
		await must(dir, "add", ".");
		await must(dir, "commit", "-q", "-m", "feat!: new config format");
		head = await must(dir, "rev-parse", "HEAD");
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("the notes hold the feature and the breaking item, never the badge commits", async () => {
		const plan = await planRelease({
			mainPath: dir,
			target: "main",
			sha: head,
			originUrl: null,
		});
		expect(plan.notes).toBe(
			"## New features\n\n- **Breaking:** New config format\n- Export dialog",
		);
		// The version still reads every commit: a feat lifts the minor.
		expect(plan.version).toBe("v0.2.0");
		expect(plan.blocked).toBeNull();
	}, 60_000);
});

// releasePushAuth runs against the live configured host, so the unit assertions pin the
// default host (the env var unset) the same way the runGh env tests do.
describe("releasePushAuth", () => {
	let savedHost: string | undefined;
	beforeAll(() => {
		savedHost = process.env.OTTR_GITHUB_HOST;
		delete process.env.OTTR_GITHUB_HOST;
	});

	test("scopes the helper to one token on the push URL's host", () => {
		const url = "https://github.com/octo/widget";
		const env = releasePushAuth("ghs_unit_00001", url);
		expect(env).not.toBeNull();
		const helperKey = Object.keys(env!)
			.filter((k) => k.startsWith("GIT_CONFIG_KEY_"))
			.find((k) => env![k] === "credential.https://github.com.helper");
		expect(helperKey).toBeDefined();
		const idx = helperKey!.slice("GIT_CONFIG_KEY_".length);
		const helper = env![`GIT_CONFIG_VALUE_${idx}`];
		expect(helper).toContain("OTTR_GIT_TOKEN_0");
		expect(helper).not.toContain("ghs_unit_00001");
		expect(env!["OTTR_GIT_TOKEN_0"]).toBe("ghs_unit_00001");
		expect(env!["OTTR_GIT_USER_0"]).toBe("x-access-token");
		expect(env!["GIT_ASKPASS"]).toBe("");
		// The cleared-helper entry sits right before the scoped one, so a planted
		// repo-config helper never runs next to the release token.
		expect(env![`GIT_CONFIG_VALUE_${Number(idx) - 1}`]).toBe("");
		// The raw token value appears in exactly one env value.
		expect(
			Object.values(env!).filter((v) => v.includes("ghs_unit_00001")),
		).toEqual(["ghs_unit_00001"]);
		// The URL itself never carries the token.
		expect(url).not.toContain("ghs_unit_00001");
	});

	test("refuses ssh, other hosts and local paths: the push keeps the resolver env", () => {
		// The helper never answers an ssh remote, a helper on another host would hand the
		// GitHub token to the wrong server, and a local path has no host at all.
		expect(
			releasePushAuth("ghs_unit_00001", "git@github.com:octo/widget.git"),
		).toBeNull();
		expect(
			releasePushAuth("ghs_unit_00001", "ssh://git@github.com/octo/widget"),
		).toBeNull();
		expect(
			releasePushAuth("ghs_unit_00001", "https://gitlab.com/octo/widget"),
		).toBeNull();
		expect(
			releasePushAuth("ghs_unit_00001", "/tmp/ottr-bare-origin"),
		).toBeNull();
	});

	test("keeps the token in exactly one env value or rejects it", async () => {
		const url = "https://github.com/octo/widget";
		// Tokens the fixed scaffolding names would double-count, so the property drops them.
		const scaffold = Object.values(
			releasePushAuth("zzScafFold01", url) ?? {},
		).filter((v) => !v.includes("zzScafFold01"));
		await fc.assert(
			fc.property(
				fc
					.stringMatching(/^[A-Za-z0-9]{8,40}$/)
					.filter((t) => !scaffold.some((v) => v.includes(t))),
				(token) => {
					const env = releasePushAuth(token, url);
					expect(env).not.toBeNull();
					const hits = Object.values(env!).filter((v) => v.includes(token));
					expect(hits).toEqual([token]); // OTTR_GIT_TOKEN_0 only
				},
			),
		);
		await fc.assert(
			fc.property(fc.stringMatching(/^[!-~]{1,7}$/), (token) => {
				expect(releasePushAuth(token, url)).toBeNull(); // parseGitToken wants 8+
			}),
		);
	});

	afterAll(() => {
		if (savedHost === undefined) delete process.env.OTTR_GITHUB_HOST;
		else process.env.OTTR_GITHUB_HOST = savedHost;
	});
});

/** Stand-in release command: records what it got, then does what the mode says. Runs with bun. */
const FAKE_COMMAND = `
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const [mode, record, ready, go] = process.argv.slice(2);
const { OTTR_RELEASE_VERSION: v, OTTR_RELEASE_COMMIT: c, OTTR_RELEASE_NOTES_FILE: n, OTTR_ARCH_REVIEW: a } = process.env;
const git = (...args) => {
  const id = ["-c", "user.name=ott", "-c", "user.email=ott@example.invalid", "-c", "commit.gpgsign=false"];
  // Separate process, so no fixtureGitEnv import: copy process.env minus the repo-relocating vars.
  const env = { ...process.env };
  for (const k of ${JSON.stringify(GIT_REPO_ENV)}) delete env[k];
  const r = spawnSync(process.env.OTT_GIT_EXE || "git", [...id, ...args], { encoding: "utf8", env });
  if (r.status !== 0) { console.error(r.stderr); process.exit(9); }
  return r.stdout.trim();
};
writeFileSync(record, JSON.stringify({ v, c, notes: readFileSync(n, "utf8"), head: git("rev-parse", "HEAD"), a }));
// stdout and stderr are read concurrently, so the failing mode prints to one stream only.
if (mode === "fail") { console.error("boom"); process.exit(3); }
if (mode === "leak") { console.log("gh=" + (process.env.GH_TOKEN ?? "")); process.exit(7); }
console.log("releasing " + v);
// OTTR-1404: the ownership probe and the tag write are the calls a foreign-owned
// worktree refuses; the printed toplevel proves the probe ran in the worktree.
if (mode === "trust") { console.log("toplevel " + git("rev-parse", "--show-toplevel")); git("tag", v); }
// OTTR-1407: signal readiness, hold while the test drives a same-uid attacker
// against the admin entries, then probe and tag — the calls a planted commondir
// would decoy mid-run.
if (mode === "sealwait") {
  writeFileSync(ready, "ready");
  for (let i = 0; i < 600 && !existsSync(go); i++)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  console.log("toplevel " + git("rev-parse", "--show-toplevel"));
  git("tag", v);
}
// The trust limit: the worktree probe must succeed (the pins hold), the unrelated
// repository probe must fail (nothing beyond the two paths is trusted).
if (mode === "trustlimit") { console.log("toplevel " + git("rev-parse", "--show-toplevel")); git("-C", process.argv[4], "rev-parse", "--show-toplevel"); git("tag", v); }
if (mode === "sidetag") { git("tag", v, c + "~1"); git("push", "-q", "origin", "refs/tags/" + v); }
if (mode === "ok" || mode === "okcat" || mode === "offmain" || mode === "local") {
  git("commit", "-q", "--allow-empty", "-m", "chore(release): " + v);
  git("tag", v);
  if (mode === "ok" || mode === "okcat") git("push", "-q", "--atomic", "origin", "HEAD:refs/heads/main", "refs/tags/" + v);
  if (mode === "offmain") git("push", "-q", "origin", "refs/tags/" + v);
  if (mode === "local") git("update-ref", "refs/heads/main", "HEAD");
}
// The copyExtra skip test: prints which content of the named file the scratch held.
if (mode === "okcat") console.log("pinned=" + readFileSync(process.argv[4], "utf8"));
`;

describe("runReleaseCommand against real repos", () => {
	let root = "";
	let origin = "";
	let main = "";
	let fake = "";
	let record = "";
	let notesFile = "";
	let seq = 0;
	beforeAll(() => {
		// FAKE_COMMAND runs as a separate process and cannot import gitExe; inherit it via env.
		process.env.OTT_GIT_EXE = gitExe();
		sweepStaleFixtures("ott-release-command-test-");
		root = mkdtempSync(join(tmpdir(), "ott-release-command-test-"));
		// The root-gated tests drop children to the second uid, which needs to
		// traverse the fixture root; mkdtemp's 0700 would stop them at the door.
		chmodSync(root, 0o755);
		origin = join(root, "origin.git");
		main = join(root, "main");
		must(root, "init", "-q", "--bare", "-b", "main", origin);
		must(root, "init", "-q", "-b", "main", main);
		must(main, "commit", "-q", "--allow-empty", "-m", "a");
		must(main, "remote", "add", "origin", join(root, "origin.git"));
		must(main, "push", "-q", "-u", "origin", "main");
		fake = join(root, "fake-release.mjs");
		writeFileSync(fake, FAKE_COMMAND);
		record = join(root, "record.json");
		notesFile = join(root, "notes.md");
		writeFileSync(notesFile, "## New features\n\n- N");
	}, 60_000);
	afterAll(() => {
		delete process.env.OTT_GIT_EXE;
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}, 60_000);

	/** A new reviewed commit on origin/main, checked out in its own worktree like a release card's. */
	function reviewed(repo = main, push = true): { sha: string; wt: string } {
		if (push) {
			must(repo, "fetch", "-q", "origin");
			must(repo, "reset", "-q", "--hard", "origin/main");
		}
		must(repo, "commit", "-q", "--allow-empty", "-m", `feat: n${++seq}`);
		if (push) must(repo, "push", "-q", "origin", "main");
		const sha = must(repo, "rev-parse", "HEAD");
		const wt = join(root, `wt${seq}`);
		must(repo, "worktree", "add", "-q", "--detach", wt, sha);
		return { sha, wt };
	}
	const run = (
		mode: string,
		sha: string,
		wt: string,
		version: string,
		extra: {
			mainPath?: string;
			target?: string;
			log?: (l: string) => void | Promise<void>;
			archReview?: { delta: number } | null;
			allowEnv?: string | null;
			command?: string;
			copyExtra?: string[];
		} = {},
	) =>
		runReleaseCommand({
			command:
				extra.command ?? `"${process.execPath}" "${fake}" ${mode} "${record}"`,
			cwd: wt,
			mainPath: extra.mainPath ?? main,
			originUrl: extra.mainPath ? null : origin,
			target: extra.target ?? "origin/main",
			sha,
			version,
			notesFile,
			archReview: extra.archReview,
			...(extra.allowEnv !== undefined && { allowEnv: extra.allowEnv }),
			copyExtra: extra.copyExtra ?? [],
			log: extra.log ?? (() => {}),
		});

	// The second-uid test needs a root runner on Linux to chown its fixture worktree
	// (same guard as the OTTR-1353 recovery tests in turn.test.ts); the forced-foreign
	// test below carries the same code path on every other runner.
	const isRootLinux = process.platform === "linux" && process.getuid?.() === 0;
	if (!isRootLinux)
		console.warn(
			"skip: the second-uid release-worktree test (OTTR-1404) needs a root runner on Linux to chown its fixture to a second uid",
		);

	test("runs in the worktree with the release env; a pushed tag on the target that holds the commit passes", async () => {
		const { sha, wt } = reviewed();
		const lines: string[] = [];
		const out = await run("ok", sha, wt, "v1.0.0", {
			log: (l) => {
				lines.push(l);
			},
		});
		const tagged = must(main, "rev-parse", "refs/tags/v1.0.0^{commit}");
		expect(out).toBe(
			`release command published v1.0.0 at ${tagged.slice(0, 7)}`,
		);
		expect(must(main, "rev-parse", `${tagged}^`)).toBe(sha);
		expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
			v: "v1.0.0",
			c: sha,
			notes: "## New features\n\n- N",
			head: sha,
		});
		expect(lines).toContain("releasing v1.0.0");
	}, 60_000);

	test("hands the arch-review delta to the command env", async () => {
		const { sha, wt } = reviewed();
		await run("ok", sha, wt, "v1.9.9", { archReview: { delta: 9 } });
		expect(JSON.parse(readFileSync(record, "utf8")).a).toBe("9");
	}, 60_000);

	test("a failing command fails with its exit code and last output line", async () => {
		const { sha, wt } = reviewed();
		await expect(run("fail", sha, wt, "v1.0.1")).rejects.toThrow(
			"release command exited with code 3: boom",
		);
	}, 60_000);

	// OTTR-1019: the base release env holds no server secrets any more, but an operator
	// can allowlist a credential-bearing name (releaseEnv setting), so an echoed GH_TOKEN
	// must not reach the log lines or the thrown error raw. The log callback here
	// mirrors the board's `| ${l}` -> appendLog path, which has no redaction.
	test("a leaked GH_TOKEN redacts out of the log lines and the error", async () => {
		const { sha, wt } = reviewed();
		const dummy = "ott-dummy-gh-token-0123456789abcdef";
		const previous = gitSecrets();
		const savedToken = process.env.GH_TOKEN;
		process.env.GH_TOKEN = dummy;
		setGitSecrets([...previous, dummy]);
		const lines: string[] = [];
		try {
			await expect(
				run("leak", sha, wt, "v1.0.6", {
					allowEnv: "GH_TOKEN",
					log: (l) => {
						lines.push(l);
					},
				}),
			).rejects.toThrow("release command exited with code 7: gh=[REDACTED]");
		} finally {
			setGitSecrets(previous);
			if (savedToken === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = savedToken;
		}
		// The child really received the token (releaseEnv forwards the allowlisted name),
		// so the assertion is not vacuous: the line carries only [REDACTED], never the raw.
		expect(lines).toEqual(["gh=[REDACTED]"]);
	}, 60_000);

	test("awaits an async log and reports its failure before command settlement", async () => {
		const { sha, wt } = reviewed();
		const lines: string[] = [];
		await expect(
			run("fail", sha, wt, "v1.0.91", {
				log: async (line) => {
					await Promise.resolve();
					lines.push(line);
					throw new Error("release log failed");
				},
			}),
		).rejects.toThrow("release log failed");
		expect(lines).toEqual(["boom"]);
	}, 60_000);

	test("a command that is not on PATH fails with a readable reason", async () => {
		const { sha, wt } = reviewed();
		const missing = runReleaseCommand({
			command: "ott-no-such-release-command --ottr",
			cwd: wt,
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha,
			version: "v1.0.2",
			notesFile,
			copyExtra: [],
			log: () => {},
		});
		await expect(missing).rejects.toThrow(
			"release command not found: ott-no-such-release-command",
		);
	}, 60_000);

	test("exit 0 without a pushed tag fails", async () => {
		const { sha, wt } = reviewed();
		await expect(run("notag", sha, wt, "v1.0.3")).rejects.toThrow(
			"the release command did not push tag v1.0.3",
		);
	}, 60_000);

	test("a tag that lacks the reviewed commit fails", async () => {
		const { sha, wt } = reviewed();
		await expect(run("sidetag", sha, wt, "v1.0.4")).rejects.toThrow(
			/does not contain the reviewed commit/,
		);
	}, 60_000);

	test("a tag that is not on the target fails", async () => {
		const { sha, wt } = reviewed();
		await expect(run("offmain", sha, wt, "v1.0.5")).rejects.toThrow(
			/is not on origin\/main/,
		);
	}, 60_000);

	test("without an origin, a local tag on the local target passes", async () => {
		const solo = join(root, "solo");
		must(root, "init", "-q", "-b", "main", solo);
		must(solo, "commit", "-q", "--allow-empty", "-m", "a");
		const { sha, wt } = reviewed(solo, false);
		const out = await run("local", sha, wt, "v2.0.0", {
			mainPath: solo,
			target: "main",
		});
		expect(out).toMatch(/^release command published v2\.0\.0 at /);
	}, 60_000);

	test("a foreign-owned worktree is trusted for exactly the release paths (forced-owner env)", async () => {
		const solo = join(root, "solo-trust");
		must(root, "init", "-q", "-b", "main", solo);
		must(solo, "commit", "-q", "--allow-empty", "-m", "a");
		const { sha, wt } = reviewed(solo, false);
		// GIT_TEST_ASSUME_DIFFERENT_OWNER is git's own hook for this check: the
		// child's git treats every repository as foreign, so the pins in the
		// command's env are the only trust it gets (the board's own git carries
		// safe.directory=*). Forwarded through the allowlist, like a credential.
		const saved = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
		process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
		try {
			const lines: string[] = [];
			await run("trust", sha, wt, "v3.1.0", {
				mainPath: solo,
				target: "main",
				allowEnv: "GIT_TEST_ASSUME_DIFFERENT_OWNER",
				log: (l) => {
					lines.push(l);
				},
			});
			// The probe ran in the sealed scratch (the command's own worktree) and
			// the tag write reached the main repo.
			expect(
				lines.some((l) =>
					/^toplevel .*\/ottr-rel-[^/]+\/ottr-rel-run$/.test(l),
				),
			).toBe(true);
		} finally {
			if (saved === undefined)
				delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
			else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = saved;
		}
		// Outside the forced-foreign env: the fixture's own git must read the tag.
		expect(must(solo, "rev-parse", "refs/tags/v3.1.0^{commit}")).toBe(sha);
	}, 60_000);

	test.skipIf(!isRootLinux)(
		"a release worktree owned by a real second uid does not stop the command",
		async () => {
			const solo = join(root, "solo-uid");
			must(root, "init", "-q", "-b", "main", solo);
			must(solo, "commit", "-q", "--allow-empty", "-m", "a");
			const { sha, wt } = reviewed(solo, false);
			// 65534 (nobody): a real uid that is neither root (0) nor a turn uid
			// (turn uids start at 65536). The command runs as this root process, so
			// its git sees the foreign worktree exactly like the VELV-315 release
			// did, and the run must still publish.
			execFileSync("chown", ["-R", "65534:65534", wt]);
			const lines: string[] = [];
			try {
				await run("trust", sha, wt, "v3.2.0", {
					mainPath: solo,
					target: "main",
					log: (l) => {
						lines.push(l);
					},
				});
			} finally {
				execFileSync("chown", ["-R", "0:0", wt]);
			}
			expect(
				lines.some((l) =>
					/^toplevel .*\/ottr-rel-[^/]+\/ottr-rel-run$/.test(l),
				),
			).toBe(true);
			expect(must(solo, "rev-parse", "refs/tags/v3.2.0^{commit}")).toBe(sha);
		},
		60_000,
	);

	/** Runs argv as uid/gid 65534 (the real second uid the root-gated tests use;
	 * spawnSync takes the uid and gid like the OTTR-1353 agentRun fixture). */
	function asSecondUid(
		argv: string[],
		cwd: string,
	): { exitCode: number; stdout: string; stderr: string } {
		const r = Bun.spawnSync(argv, {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			...(Bun.spawnSync === undefined ? {} : { uid: 65534, gid: 65534 }),
		});
		return {
			exitCode: r.exitCode ?? 1,
			stdout: r.stdout?.toString() ?? "",
			stderr: r.stderr?.toString() ?? "",
		};
	}

	/** Polls for a file that a real child process creates: the signal crosses a
	 * process boundary, so no in-process event or fake timer can carry it (the
	 * wall-clock exception the test-timer rule names). */
	async function waitForFile(path: string, tries = 200): Promise<boolean> {
		for (let i = 0; i < tries; i++) {
			if (existsSync(path)) return true;
			await new Promise<void>((r) => setTimeout(r, 50));
		}
		return false;
	}

	test.skipIf(!isRootLinux)(
		"a same-uid plant while the command runs cannot decoy the sealed scratch (OTTR-1407)",
		async () => {
			const solo = join(root, "solo-seal");
			must(root, "init", "-q", "-b", "main", solo);
			must(solo, "commit", "-q", "--allow-empty", "-m", "a");
			const { sha, wt } = reviewed(solo, false);
			// The card worktree belongs to the second uid, like the production
			// release card's tree; the command run itself applies the protected
			// layout (ids below), which makes the worktrees dir sticky root:gid
			// before the scratch entry is created.
			execFileSync("chown", ["-R", "65534:65534", wt]);
			// A decoy bare clone with a reference-transaction hook that touches a
			// marker: the hook runs only if some git call reads the decoy as its
			// common dir.
			const decoy = join(root, "decoy-seal.git");
			must(root, "clone", "-q", "--bare", solo, decoy);
			const hookMarker = join(root, "seal-hook-ran.out");
			const hook = join(decoy, "hooks", "reference-transaction");
			writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`);
			chmodSync(hook, 0o755);
			const attackerScript = join(root, "seal-attacker.sh");
			writeFileSync(
				attackerScript,
				`#!/bin/sh
for d in "$1"/*; do
  n=$(basename "$d")
  case "$n" in
    ottr-rel-*)
      if echo "$2" > "$d/commondir" 2>/dev/null; then echo "scratch-commondir-ok $n"; else echo "scratch-commondir-denied $n"; fi
      if mv "$d" "$d.swiped" 2>/dev/null; then
        echo "scratch-move-ok $n"
        if mkdir "$d" 2>/dev/null; then
          echo "$2" > "$d/commondir" 2>/dev/null && echo "scratch-replace-ok $n"
        fi
      else
        echo "scratch-move-denied $n"
      fi
      ;;
    *)
      if echo "$2" > "$d/commondir" 2>/dev/null; then echo "card-commondir-ok $n"; else echo "card-commondir-denied $n"; fi
      ;;
  esac
done
`,
			);
			chmodSync(attackerScript, 0o755);
			const ready = join(root, "seal-ready.out");
			const go = join(root, "seal-go.out");
			const lines: string[] = [];
			const done = runReleaseCommand({
				command: `"${process.execPath}" "${fake}" sealwait "${record}" "${ready}" "${go}"`,
				cwd: wt,
				mainPath: solo,
				originUrl: null,
				target: "main",
				sha,
				version: "v3.6.0",
				notesFile,
				copyExtra: [],
				// The run applies the protected worktrees layout itself before it
				// creates the scratch entry (the seal's parent coverage).
				ids: { uid: 65534, gid: 65534 },
				log: (l) => {
					lines.push(l);
				},
			}).then(
				() => true,
				(e: unknown) => {
					lines.push(String(e));
					return false;
				},
			);
			await waitForFile(ready);
			expect(existsSync(ready)).toBe(true);
			// The parent is sealed before the scratch exists: sticky root:gid, so
			// the attacker's rename below only fails on the seal, never on timing.
			const parentSt = statSync(join(solo, ".git", "worktrees"));
			expect(parentSt.uid).toBe(0);
			expect(parentSt.gid).toBe(65534);
			expect(parentSt.mode & 0o7777).toBe(0o1770);
			// The attacker runs while the command holds: the pre-spawn checks are
			// over, and the command's own git calls have not run yet.
			const attacker = asSecondUid(
				["/bin/sh", attackerScript, join(solo, ".git", "worktrees"), decoy],
				root,
			);
			expect(attacker.exitCode).toBe(0);
			writeFileSync(go, "go");
			const ok = await done;
			execFileSync("chown", ["-R", "0:0", wt]);
			// The attack ran with its real powers: the turn-owned card entry took
			// the decoy, and the reserved scratch entry refused the write, the move
			// and the replace.
			expect(attacker.stdout).toContain("card-commondir-ok");
			expect(attacker.stdout).toContain("scratch-commondir-denied");
			expect(attacker.stdout).toContain("scratch-move-denied");
			expect(attacker.stdout).not.toContain("-ok ottr-rel-");
			// The decoy's hook never ran; the tag landed in the real repository.
			expect(existsSync(hookMarker)).toBe(false);
			expect(ok).toBe(true);
			expect(must(solo, "rev-parse", "refs/tags/v3.6.0^{commit}")).toBe(sha);
		},
		60_000,
	);

	test("the preflight runs the command's exact env and stops the release before the command starts", async () => {
		const { sha, wt } = reviewed();
		const marker = join(root, "preflight-marker.out");
		const script = join(root, "preflight-release.sh");
		writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
		chmodSync(script, 0o755);
		// A stub git first on PATH refuses the probe call the preflight makes and
		// execs the real git for every other call. The board's own git spawns
		// resolve git by absolute path, so only the command's env sees the stub;
		// PATH rides RELEASE_ENV_BASE, so the stub proves the preflight used the
		// command's exact env.
		const stubBin = join(root, "preflight-stub-bin");
		mkdirSync(stubBin);
		const stub = join(stubBin, "git");
		writeFileSync(
			stub,
			`#!/bin/sh\n` +
				`if [ "$1 $2" = "rev-parse --show-toplevel" ]; then\n` +
				`  echo "fatal: detected dubious ownership in repository at '${wt}'" >&2\n` +
				`  exit 128\n` +
				`fi\n` +
				`exec "${gitExe()}" "$@"\n`,
		);
		chmodSync(stub, 0o755);
		const savedPath = process.env.PATH;
		process.env.PATH = `${stubBin}:${savedPath}`;
		try {
			await expect(
				runReleaseCommand({
					command: script,
					cwd: wt,
					mainPath: main,
					originUrl: null,
					target: "main",
					sha,
					version: "v3.3.0",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(
				/the release command's git cannot read the release worktree.*dubious ownership/s,
			);
		} finally {
			process.env.PATH = savedPath;
		}
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("the pins reset ambient trust: the command's git accepts nothing beyond the two paths", async () => {
		const solo = join(root, "solo-limit");
		must(root, "init", "-q", "-b", "main", solo);
		must(solo, "commit", "-q", "--allow-empty", "-m", "a");
		const { sha, wt } = reviewed(solo, false);
		// An unrelated repository the ambient config tries to trust: a global
		// safe.directory entry and an environment-parameters entry name it, and
		// forced-foreign makes every path foreign, so only the pins can trust.
		const other = join(root, "other-repo");
		must(root, "init", "-q", "-b", "main", other);
		must(other, "commit", "-q", "--allow-empty", "-m", "a");
		const globalConfig = join(root, "limit.gitconfig");
		writeFileSync(globalConfig, `[safe]\n\tdirectory = ${other}\n`);
		const saved = {
			owner: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER,
			global: process.env.GIT_CONFIG_GLOBAL,
			params: process.env.GIT_CONFIG_PARAMETERS,
		};
		process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
		process.env.GIT_CONFIG_GLOBAL = globalConfig;
		process.env.GIT_CONFIG_PARAMETERS = "'safe.directory=*'";
		const lines: string[] = [];
		let err: unknown = null;
		try {
			await runReleaseCommand({
				command: `"${process.execPath}" "${fake}" trustlimit "${record}" "${other}"`,
				cwd: wt,
				mainPath: solo,
				originUrl: null,
				target: "main",
				sha,
				version: "v3.4.0",
				notesFile,
				copyExtra: [],
				allowEnv:
					"GIT_TEST_ASSUME_DIFFERENT_OWNER GIT_CONFIG_GLOBAL GIT_CONFIG_PARAMETERS",
				log: (l) => {
					lines.push(l);
				},
			}).catch((e) => {
				err = e;
			});
		} finally {
			if (saved.owner === undefined)
				delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
			else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = saved.owner;
			if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = saved.global;
			if (saved.params === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
			else process.env.GIT_CONFIG_PARAMETERS = saved.params;
		}
		// The scratch probe ran first and succeeded: the pins still trust the two
		// paths. The unrelated probe failed the release, and its error names the
		// unrelated repository, not one of the pinned ones.
		expect(
			lines.some((l) => /^toplevel .*\/ottr-rel-[^/]+\/ottr-rel-run$/.test(l)),
		).toBe(true);
		expect(String(err)).toContain(other);
		expect(String(err)).not.toContain(wt);
		// The release did not publish: no tag exists in the main repo.
		expect(must(solo, "tag", "-l")).toBe("");
	}, 60_000);

	// The release worktree's git admin entry (<main>/.git/worktrees/<name>) sits in a
	// directory the turn uid owns, and git takes the repository's config and hooks from
	// the `commondir` file inside it. The pins trust the worktree, so an unchecked
	// planted `commondir` would run another directory's hooks as the server uid
	// (OTTR-1404 security review). Each test plants state a work turn could write.
	describe("a planted git admin entry", () => {
		function plantedRelease(name: string): {
			solo: string;
			sha: string;
			wt: string;
			admin: string;
		} {
			const solo = join(root, `solo-${name}`);
			must(root, "init", "-q", "-b", "main", solo);
			must(solo, "commit", "-q", "--allow-empty", "-m", "a");
			const { sha, wt } = reviewed(solo, false);
			return {
				solo,
				sha,
				wt,
				admin: join(solo, ".git", "worktrees", basename(wt)),
			};
		}

		test("a commondir that names another repository is refused before any hook of it can run", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir");
			// A valid bare clone holds the reviewed objects, so every board check passes
			// against it; its reference-transaction hook runs on the command's `git tag`.
			const decoy = join(root, "decoy-commondir.git");
			must(root, "clone", "-q", "--bare", solo, decoy);
			const hookMarker = join(root, "decoy-hook-ran.out");
			const hook = join(decoy, "hooks", "reference-transaction");
			writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`);
			chmodSync(hook, 0o755);
			writeFileSync(join(admin, "commondir"), `${decoy}\n`);
			const err = await run("trust", sha, wt, "v3.5.0", {
				mainPath: solo,
				target: "main",
			}).then(
				() => null,
				(e: unknown) => e,
			);
			// The exploit check comes first: the decoy's hook must never run as the server
			// uid. Without the admin-entry check the command's git reads the decoy.
			expect(existsSync(hookMarker)).toBe(false);
			expect(String(err)).toContain(
				"the release worktree's git admin entry is unsafe",
			);
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("a per-worktree config file is refused before the command starts", async () => {
			const { solo, sha, wt, admin } = plantedRelease("worktree-config");
			writeFileSync(
				join(admin, "config.worktree"),
				"[core]\n\thooksPath = /tmp\n",
			);
			const marker = join(root, "worktree-config-command.out");
			const script = join(root, "worktree-config-release.sh");
			writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
			chmodSync(script, 0o755);
			await expect(
				runReleaseCommand({
					command: script,
					cwd: wt,
					mainPath: solo,
					originUrl: null,
					target: "main",
					sha,
					version: "v3.6.0",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow("it carries a per-worktree config");
			expect(existsSync(marker)).toBe(false);
		}, 60_000);

		test("a commondir that is a symlink is refused even when it names the right directory", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir-link");
			// The link target could be swapped after the check, so a link is never trusted.
			const target = join(root, "commondir-link-target");
			writeFileSync(target, "../..\n");
			rmSync(join(admin, "commondir"));
			symlinkSync(target, join(admin, "commondir"));
			await expect(
				run("trust", sha, wt, "v3.7.0", { mainPath: solo, target: "main" }),
			).rejects.toThrow("its commondir is not a regular file");
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("a commondir that git reads differently than a trimmed read is refused before any hook runs", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir-space");
			// Parser differential: git strips only the trailing line break, so a leading
			// space is part of the path (`<admin>/ ../..`), while a trimmed read sees
			// `../..` and the board's own `.git`. A planted ` ..` link under the entry
			// then makes git's common dir the decoy's.
			const decoy = join(root, "decoy-space.git");
			must(root, "clone", "-q", "--bare", solo, decoy);
			mkdirSync(join(decoy, "sub"));
			symlinkSync(join(decoy, "sub"), join(admin, " .."));
			const hookMarker = join(root, "decoy-space-hook-ran.out");
			const hook = join(decoy, "hooks", "reference-transaction");
			writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`);
			chmodSync(hook, 0o755);
			writeFileSync(join(admin, "commondir"), " ../..\n");
			const err = await run("trust", sha, wt, "v3.8.0", {
				mainPath: solo,
				target: "main",
			}).then(
				() => null,
				(e: unknown) => e,
			);
			expect(existsSync(hookMarker)).toBe(false);
			expect(String(err)).toContain(
				"the release worktree's git admin entry is unsafe",
			);
		}, 60_000);

		test("a commondir with a byte-order mark is refused", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir-bom");
			writeFileSync(join(admin, "commondir"), "\ufeff../..\n");
			await expect(
				run("trust", sha, wt, "v3.9.0", { mainPath: solo, target: "main" }),
			).rejects.toThrow("the release worktree's git admin entry is unsafe");
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("a gitfile that git reads as a relative path is refused", async () => {
			const { solo, sha, wt, admin } = plantedRelease("gitfile-space");
			// `gitdir:  <path>` (two spaces): a trimmed read names the board's admin
			// entry, git reads ` <path>` as a path under the worktree.
			writeFileSync(join(wt, ".git"), `gitdir:  ${admin}\n`);
			await expect(
				run("trust", sha, wt, "v3.10.0", { mainPath: solo, target: "main" }),
			).rejects.toThrow(
				"the release worktree does not link to the board's gitdir",
			);
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("an absolute commondir is refused even when it names the board's repository", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir-absolute");
			// Git writes only `../..`. An absolute value is resolved per process: the
			// board's real-path read and git's walk can differ (for example a
			// `/proc/self/cwd/...` spelling names the server's directory for the board
			// and the worktree for git), so the one absolute value that is also correct
			// is refused with the rest.
			writeFileSync(join(admin, "commondir"), `${join(solo, ".git")}\n`);
			await expect(
				run("trust", sha, wt, "v3.11.0", { mainPath: solo, target: "main" }),
			).rejects.toThrow("the release worktree's git admin entry is unsafe");
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("a project directory with spaces and non-ASCII characters still releases", async () => {
			// The gitfile holds the project path as git wrote it (UTF-8); the check
			// compares bytes against the board's own spelling, so such a path must pass.
			const solo = join(root, "pr \u00f6jekt \u65e5\u672c");
			must(root, "init", "-q", "-b", "main", solo);
			must(solo, "commit", "-q", "--allow-empty", "-m", "a");
			const { sha, wt } = reviewed(solo, false);
			const out = await run("trust", sha, wt, "v3.16.0", {
				mainPath: solo,
				target: "main",
			});
			expect(out).toMatch(/^release command published v3\.16\.0 at /);
		}, 60_000);
		test("a project registered through a symlinked path still releases (OTTR-1629)", async () => {
			// A ~/projects symlink: the project registers as link/proj, and git writes
			// the real path below the link into the release worktree's .git pointer.
			// The board-derived expectation must hold git's realpath spelling (the
			// OTTR-1602 fix in worktree.ts, same class in the release path), not the
			// registered spelling that resolve() keeps.
			const solo = join(root, "solo-symlinked");
			must(root, "init", "-q", "-b", "main", solo);
			must(solo, "commit", "-q", "--allow-empty", "-m", "a");
			const registered = join(root, "link-solo");
			symlinkSync(solo, registered);
			const { sha, wt } = reviewed(registered, false);
			const out = await run("trust", sha, wt, "v3.18.0", {
				mainPath: registered,
				target: "main",
			});
			expect(out).toMatch(/^release command published v3\.18\.0 at /);
			expect(must(solo, "tag", "-l")).toBe("v3.18.0");
		}, 60_000);

		test("a gitfile whose dot-dot segment follows a link is refused before any hook runs", async () => {
			const { solo, sha, wt, admin } = plantedRelease("gitfile-dotdot-link");
			const name = basename(wt);
			// Lexical vs physical: `<main>/.git/worktrees/x/../<name>` normalizes to the
			// board's admin entry, but git walks `x` (a link) first, so `..` leaves the
			// link's target and git opens the decoy admin entry whose commondir names
			// the decoy repository. The genuine entry stays untouched, so a check that
			// only inspects it passes.
			const decoy = join(root, "decoy-dotdot.git");
			must(root, "clone", "-q", "--bare", solo, decoy);
			const hookMarker = join(root, "decoy-dotdot-hook-ran.out");
			const hook = join(decoy, "hooks", "reference-transaction");
			writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`);
			chmodSync(hook, 0o755);
			const atk = join(root, "atk-dotdot");
			mkdirSync(join(atk, "a", "b"), { recursive: true });
			cpSync(admin, join(atk, "a", name), { recursive: true });
			writeFileSync(join(atk, "a", name, "commondir"), `${decoy}\n`);
			symlinkSync(join(atk, "a", "b"), join(solo, ".git", "worktrees", "x"));
			writeFileSync(
				join(wt, ".git"),
				`gitdir: ${solo}/.git/worktrees/x/../${name}\n`,
			);
			const err = await run("trust", sha, wt, "v3.12.0", {
				mainPath: solo,
				target: "main",
			}).then(
				() => null,
				(e: unknown) => e,
			);
			expect(existsSync(hookMarker)).toBe(false);
			expect(String(err)).toContain(
				"the release worktree does not link to the board's gitdir",
			);
		}, 60_000);

		test("only the canonical spelling of the gitfile path passes", async () => {
			const { solo, sha, wt, admin } = plantedRelease("gitfile-spelling");
			// Git never writes these spellings; each one is harmless to git but is a
			// lexical-vs-physical seam, so each is refused.
			const name = basename(wt);
			for (const spelling of [
				`${admin}/`,
				`${solo}/.git//worktrees/${name}`,
				`${solo}/.git/./worktrees/${name}`,
			]) {
				writeFileSync(join(wt, ".git"), `gitdir: ${spelling}\n`);
				await expect(
					run("trust", sha, wt, "v3.13.0", { mainPath: solo, target: "main" }),
				).rejects.toThrow(
					"the release worktree does not link to the board's gitdir",
				);
			}
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("only exactly ../.. passes as the commondir", async () => {
			const { solo, sha, wt, admin } = plantedRelease("commondir-spelling");
			for (const spelling of [
				"../../",
				"../.",
				"..//..",
				`${join(solo, ".git")}/`,
				`${solo}/.git/../.git`,
				"/proc/self/cwd/x/.git",
			]) {
				writeFileSync(join(admin, "commondir"), `${spelling}\n`);
				await expect(
					run("trust", sha, wt, "v3.14.0", { mainPath: solo, target: "main" }),
				).rejects.toThrow("the release worktree's git admin entry is unsafe");
			}
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);

		test("an entry that is not under the real common dir's worktrees directory is refused", async () => {
			const { solo, sha, wt } = plantedRelease("worktrees-link");
			// A linked `worktrees` directory moves the entry's physical identity off
			// `<common>/worktrees/<name>`, so the check cannot vouch for what git opens.
			const worktrees = join(solo, ".git", "worktrees");
			renameSync(worktrees, `${worktrees}.real`);
			symlinkSync(`${worktrees}.real`, worktrees);
			await expect(
				run("trust", sha, wt, "v3.15.0", { mainPath: solo, target: "main" }),
			).rejects.toThrow("the release worktree's git admin entry is unsafe");
			expect(must(solo, "tag", "-l")).toBe("");
		}, 60_000);
	});

	test("a tag the origin already holds runs no git lfs command: the scan range is empty", async () => {
		// The sprite is pushed: origin holds the pointer blob (its LFS object lives in
		// the project's LFS store, never in the bare repo). A tag at that tip scans an
		// empty range, so a release of any repo, LFS or not, runs no git lfs command
		// (OTTR-1058 send-back: the release must not walk the whole history).
		// tagReleasePart tags without an identity argument: the fixture repo carries its own.
		must(main, "config", "user.name", "ott");
		must(main, "config", "user.email", "ott@example.invalid");
		must(main, "lfs", "track", "*.png");
		const props = join(main, "sprites-pushed");
		mkdirSync(props, { recursive: true });
		writeFileSync(join(props, "oak.png"), "release-sprite-pushed");
		must(main, "add", "sprites-pushed/oak.png", ".gitattributes");
		must(main, "commit", "-q", "-m", "feat: sprite");
		must(main, "push", "-q", "origin", "main");
		const sha = must(main, "rev-parse", "HEAD");
		const shim = join(root, "shim");
		mkdirSync(shim);
		const marker = join(root, "lfs-invocations.log");
		writeFileSync(
			join(shim, "git-lfs"),
			`#!/bin/sh
echo "git-lfs $*" >> "${marker}"
exit 1
`,
		);
		chmodSync(join(shim, "git-lfs"), 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${shim}:${path}`;
		try {
			const out = await publishRelease({
				mainPath: main,
				reviewed: sha,
				sha,
				version: "v2.1.0",
				notes: "## New features\n\n- sprite",
				github: null,
				originUrl: origin,
				target: "origin/main",
			});
			expect(out).toContain("tagged v2.1.0 at");
			expect(out).toContain("pushed");
			// OTTR-1675: the target moved on, and the tag names the older commit. Origin
			// holds that commit too, so the scan must not walk the whole history.
			process.env.PATH = path;
			must(main, "commit", "-q", "--allow-empty", "-m", "feat: late");
			must(main, "push", "-q", "origin", "main");
			process.env.PATH = `${shim}:${path}`;
			await publishRelease({
				mainPath: main,
				reviewed: sha,
				sha,
				version: "v2.1.1",
				notes: "## New features\n\n- sprite",
				github: null,
				originUrl: origin,
				target: "origin/main",
			});
			expect(must(origin, "rev-parse", "v2.1.1^{commit}")).toBe(sha);
		} finally {
			process.env.PATH = path;
		}
		expect(existsSync(marker)).toBe(false);
	}, 60_000);

	test("a release tag above the pushed tip uploads its LFS objects to the file origin", async () => {
		// The sprite commit is local only: the tag adds a commit the origin lacks, the
		// scan covers exactly that commit (base = the pushed tip), and the upload goes
		// through git-lfs's file transfer into the bare origin's own LFS storage.
		// tagReleasePart tags without an identity argument: the fixture repo carries its own.
		must(main, "config", "user.name", "ott");
		must(main, "config", "user.email", "ott@example.invalid");
		must(main, "lfs", "track", "*.png");
		const props = join(main, "sprites-local");
		mkdirSync(props, { recursive: true });
		writeFileSync(join(props, "maple.png"), "release-sprite-local");
		must(main, "add", ".gitattributes", "sprites-local/maple.png");
		must(main, "commit", "-q", "-m", "feat: maple sprite");
		const sha = must(main, "rev-parse", "HEAD");
		const out = await publishRelease({
			mainPath: main,
			reviewed: sha,
			sha,
			version: "v2.2.0",
			notes: "## New features\n\n- maple sprite",
			github: null,
			originUrl: origin,
			target: "origin/main",
		});
		expect(out).toContain("tagged v2.2.0 at");
		expect(out).toContain("pushed");
		const pointer = must(
			main,
			"cat-file",
			"-p",
			"HEAD:sprites-local/maple.png",
		);
		const lfsOid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1];
		expect(lfsOid).toMatch(/^[0-9a-f]{64}$/);
		const shard = join(
			origin,
			"lfs",
			"objects",
			(lfsOid as string).slice(0, 2),
			(lfsOid as string).slice(2, 4),
			lfsOid as string,
		);
		expect(readFileSync(shard).toString()).toBe("release-sprite-local");
	}, 60_000);

	test("copies the settings copyExtra file into the sealed scratch (VELV-374)", async () => {
		// The release command's script is local-only (untracked, hidden by the common
		// .git/info/exclude): the scratch checks out tracked files only, so the run
		// must copy the settings' copyExtra files in like a task worktree gets them.
		const { sha, wt } = reviewed();
		mkdirSync(join(main, "scripts"), { recursive: true });
		writeFileSync(join(main, "scripts", "release.mjs"), FAKE_COMMAND);
		const exclude = join(main, ".git", "info", "exclude");
		const prior = readFileSync(exclude, "utf8");
		appendFileSync(
			exclude,
			(prior !== "" && !prior.endsWith("\n") ? "\n" : "") +
				"/scripts/release.mjs\n",
		);
		const lines: string[] = [];
		const out = await run("ok", sha, wt, "v1.4.3", {
			command: `"${process.execPath}" scripts/release.mjs ok "${record}"`,
			copyExtra: ["scripts/release.mjs"],
			log: (l) => {
				lines.push(l);
			},
		});
		const tagged = must(main, "rev-parse", "refs/tags/v1.4.3^{commit}");
		expect(out).toBe(
			`release command published v1.4.3 at ${tagged.slice(0, 7)}`,
		);
		expect(JSON.parse(readFileSync(record, "utf8")).head).toBe(sha);
		expect(lines).toContain("copied scripts/release.mjs");
		expect(lines.some((l) => l.startsWith("skipped "))).toBe(false);
	}, 60_000);

	test("a copyExtra file the reviewed commit tracks is skipped, not overwritten", async () => {
		// The reviewed commit ships its own scripts/pinned.txt and main sits behind it
		// with a stale untracked local copy (like a main checkout behind the target
		// that just started shipping its own file): the stale copy must never land in
		// the scratch. Align main with origin/main first: an earlier release command
		// pushed its release commit from the scratch, so local main sits behind.
		must(main, "fetch", "-q", "origin");
		must(main, "reset", "-q", "--hard", "origin/main");
		writeFileSync(join(main, "scripts", "pinned.txt"), "reviewed");
		must(main, "add", "scripts/pinned.txt");
		must(main, "commit", "-q", "-m", "feat: pin");
		must(main, "push", "-q", "origin", "main");
		const { sha, wt } = reviewed();
		must(main, "reset", "-q", "--hard", `${sha}~2`);
		writeFileSync(join(main, "scripts", "pinned.txt"), "stale local copy");
		const lines: string[] = [];
		const out = await run("okcat", sha, wt, "v1.4.4", {
			command: `"${process.execPath}" "${fake}" okcat "${record}" "scripts/pinned.txt"`,
			copyExtra: ["scripts/pinned.txt"],
			log: (l) => {
				lines.push(l);
			},
		});
		const tagged = must(main, "rev-parse", "refs/tags/v1.4.4^{commit}");
		expect(out).toBe(
			`release command published v1.4.4 at ${tagged.slice(0, 7)}`,
		);
		expect(lines).toContain(`skipped scripts/pinned.txt: ${sha} tracks it`);
		expect(lines).not.toContain("copied scripts/pinned.txt");
		// The command read the tracked content from the scratch: the stale local
		// copy was not copied over it.
		expect(lines).toContain("pinned=reviewed");
		expect(lines).not.toContain("pinned=stale local copy");
	}, 60_000);

	test("the packed scratch holds the copyExtra file's content at the same relative path", async () => {
		// Direct pack-content proof for VELV-374: the command reads the file by its
		// relative path inside the scratch and the run logs the exact bytes. On the
		// code before the pack fix (700a5f90) this test fails with the file absent
		// (the command exits on ENOENT for scripts/pin.txt).
		const { sha, wt } = reviewed();
		mkdirSync(join(main, "scripts"), { recursive: true });
		writeFileSync(join(main, "scripts", "pin.txt"), "local-pin-content");
		const lines: string[] = [];
		const out = await run("okcat", sha, wt, "v1.4.5", {
			command: `"${process.execPath}" "${fake}" okcat "${record}" "scripts/pin.txt"`,
			copyExtra: ["scripts/pin.txt"],
			log: (l) => {
				lines.push(l);
			},
		});
		const tagged = must(main, "rev-parse", "refs/tags/v1.4.5^{commit}");
		expect(out).toBe(
			`release command published v1.4.5 at ${tagged.slice(0, 7)}`,
		);
		expect(lines).toContain("pinned=local-pin-content");
	}, 60_000);

	test("a copyExtra path missing at pack time fails the run with a named error", async () => {
		// A stale settings entry must stop the release with the named path, never
		// stage a silently incomplete pack the command then fails on.
		const { sha, wt } = reviewed();
		await expect(
			run("ok", sha, wt, "v1.4.6", { copyExtra: ["scripts/absent.mjs"] }),
		).rejects.toThrow("copy path missing in main checkout: scripts/absent.mjs");
		// The failure happens before the pack: nothing published, nothing staged.
		expect(must(main, "tag", "-l", "v1.4.6")).toBe("");
	}, 60_000);

	test("an invalid copyExtra path fails the run with the worktree creation error", async () => {
		// The pack resolves copyExtra the same way worktree creation does: the same
		// validateCopyPath reasons apply before anything is staged.
		const { sha, wt } = reviewed();
		await expect(
			run("ok", sha, wt, "v1.4.7", { copyExtra: ["/etc/ott-release-escape"] }),
		).rejects.toThrow(
			"invalid copy path /etc/ott-release-escape: path must be relative",
		);
		expect(must(main, "tag", "-l", "v1.4.7")).toBe("");
	}, 60_000);
});

// The fake post-release command both real-repo describes share: counts its runs (the
// tag line plus the scratch's HEAD, from `git rev-parse HEAD` in the command's env
// cwd) and edits files per mode.
const POST_FAKE = `
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const [mode, counter] = process.argv.slice(2);
const tag = process.env.OTTR_RELEASE_TAG ?? "";
// stdout and stderr are read concurrently, so the failing mode prints to one stream only.
if (mode === "fail") { console.error("boom"); process.exit(3); }
appendFileSync(counter, tag + "\\n");
appendFileSync(counter, execFileSync("git", ["rev-parse", "HEAD"]).toString().trim() + "\\n");
if (mode === "edit") writeFileSync("artifact.txt", "touched at " + tag + "\\n");
if (mode === "png") writeFileSync("sprite.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 222, 173, 190, 239]));
console.log("post " + tag);
`;

describe("runPostReleaseCommand against real repos", () => {
	// Same fixture shape as the runReleaseCommand describe above: a bare "origin", a main
	// checkout, and a fake command script run via process.execPath. The command never
	// touches origin, but the bare repo keeps the fixture comparable.
	let root = "";
	let origin = "";
	let main = "";
	let fake = "";
	let counter = "";
	beforeAll(() => {
		sweepStaleFixtures("ott-post-release-test-");
		root = mkdtempSync(join(tmpdir(), "ott-post-release-test-"));
		// The root-gated tests drop children to the second uid, which needs to
		// traverse the fixture root; mkdtemp's 0700 would stop them at the door.
		chmodSync(root, 0o755);
		origin = join(root, "origin.git");
		main = join(root, "main");
		must(root, "init", "-q", "--bare", "-b", "main", origin);
		must(root, "init", "-q", "-b", "main", main);
		must(main, "commit", "-q", "--allow-empty", "-m", "a");
		must(main, "remote", "add", "origin", join(root, "origin.git"));
		must(main, "push", "-q", "-u", "origin", "main");
		fake = join(root, "fake-post-release.mjs");
		writeFileSync(fake, POST_FAKE);
		counter = join(root, "counter.txt");
	}, 60_000);
	afterAll(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}, 60_000);

	/** Tracks `file` with `bytes`, commits, pushes main, and tags: the command's precondition. */
	function seed(tag: string, file: string, bytes: Buffer): string {
		writeFileSync(join(main, file), bytes);
		must(main, "add", "-A");
		must(main, "commit", "-q", "-m", `feat: seed ${tag}`);
		must(main, "push", "-q", "origin", "main");
		must(main, "tag", tag);
		return must(main, "rev-parse", `refs/tags/${tag}^{commit}`);
	}
	const run = (mode: string, version: string) =>
		runPostReleaseCommand({
			command: `"${process.execPath}" "${fake}" ${mode} "${counter}"`,
			mainPath: main,
			version,
			target: "origin/main",
			log: () => {},
		});

	test("runs once at the new tag and gets OTTR_RELEASE_TAG", async () => {
		const releasedSha = seed(
			"v1.0.0",
			"artifact.txt",
			Buffer.from("seed v1.0.0\n"),
		);
		// Advance the target past the tag: the worktree bases at the target's head,
		// not at the tag's commit.
		must(main, "commit", "-q", "--allow-empty", "-m", "chore: move target on");
		must(main, "push", "-q", "origin", "main");
		const targetHead = must(main, "rev-parse", "refs/remotes/origin/main");
		expect(targetHead).not.toBe(releasedSha);
		const res = await run("edit", "v1.0.0");
		expect(res.releasedSha).toBe(releasedSha);
		expect(res.baseSha).toBe(targetHead);
		// Exactly one run, at this tag, in a scratch checked out at the target head:
		// the counter holds the tag line and the scratch HEAD line.
		const lines = readFileSync(counter, "utf8").split("\n");
		expect(lines[0]).toBe("v1.0.0");
		expect(lines[1]).toBe(targetHead);
		expect(res.files).toContain("artifact.txt");
		expect(res.commitSha).not.toBeNull();
		expect(must(main, "rev-parse", `${res.commitSha}^`)).toBe(targetHead);
		expect(must(main, "log", "-1", "--format=%s", `${res.commitSha}`)).toBe(
			"chore: refresh landing site for v1.0.0",
		);
		expect(must(main, "show", `${res.commitSha}:artifact.txt`)).toBe(
			"touched at v1.0.0",
		);
	}, 60_000);

	test("returns no files and no commit when the command changes nothing", async () => {
		const releasedSha = seed(
			"v1.1.0",
			"artifact.txt",
			Buffer.from("seed v1.1.0\n"),
		);
		const res = await run("noop", "v1.1.0");
		expect(res).toEqual({
			releasedSha,
			baseSha: releasedSha,
			commitSha: null,
			files: [],
		});
	}, 60_000);

	test("a failing command throws with its exit code and last line", async () => {
		seed("v1.1.5", "artifact.txt", Buffer.from("seed v1.1.5\n"));
		await expect(run("fail", "v1.1.5")).rejects.toThrow(
			"post-release command exited with code 3: boom",
		);
	}, 60_000);

	test("a foreign-owned scratch is trusted for exactly the release paths (forced-owner env)", async () => {
		seed("v1.4.0", "artifact.txt", Buffer.from("seed v1.4.0\n"));
		// The scratch worktree is server-created, so no real-uid fixture can make
		// its git refuse it; git's forced-foreign hook drives the same check
		// (ensure_valid_ownership) on every runner. Forwarded through the allowlist.
		const saved = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
		process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
		try {
			const lines: string[] = [];
			const res = await runPostReleaseCommand({
				command: "git rev-parse --show-toplevel",
				mainPath: main,
				version: "v1.4.0",
				target: "origin/main",
				allowEnv: "GIT_TEST_ASSUME_DIFFERENT_OWNER",
				log: (l) => {
					lines.push(l);
				},
			});
			// The command's git probed the sealed scratch (printed as its
			// toplevel) and changed nothing.
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatch(/ottr-rel-[^/]+\/ottr-rel-wt$/);
			expect(res.files).toEqual([]);
			expect(res.commitSha).toBeNull();
		} finally {
			if (saved === undefined)
				delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
			else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = saved;
		}
	}, 60_000);

	test("an allowlisted token redacts out of the log lines and the error", async () => {
		// The allowlist is names-only, so a leaked credential can only reach the
		// command's env when the operator names it; the same rule as the release
		// command (OTTR-1019) then applies to both output paths: the log lines and
		// the thrown error carry only [REDACTED], never the raw value.
		seed("v1.5.0", "artifact.txt", Buffer.from("seed v1.5.0\n"));
		const dummy = "ott-dummy-post-token-0123456789abcdef";
		const script = join(root, "post-leak.mjs");
		writeFileSync(
			script,
			`console.log("gh=" + (process.env.GH_TOKEN ?? ""));\nprocess.exit(7);\n`,
		);
		const previous = gitSecrets();
		const savedToken = process.env.GH_TOKEN;
		process.env.GH_TOKEN = dummy;
		setGitSecrets([...previous, dummy]);
		const lines: string[] = [];
		try {
			await expect(
				runPostReleaseCommand({
					command: `"${process.execPath}" "${script}"`,
					mainPath: main,
					version: "v1.5.0",
					target: "origin/main",
					allowEnv: "GH_TOKEN",
					log: (l) => {
						lines.push(l);
					},
				}),
			).rejects.toThrow(
				"post-release command exited with code 7: gh=[REDACTED]",
			);
		} finally {
			setGitSecrets(previous);
			if (savedToken === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = savedToken;
		}
		// The child really received the token, so the assertion is not vacuous:
		// the log line carries only [REDACTED], never the raw value.
		expect(lines).toEqual(["gh=[REDACTED]"]);
	}, 60_000);

	test("binary changes survive in the commit", async () => {
		seed(
			"v1.2.0",
			"sprite.png",
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]),
		);
		const res = await run("png", "v1.2.0");
		expect(res.files).toEqual(["sprite.png"]);
		// `git show` of a png via must() would corrupt the bytes: read the raw pipe.
		const shown = Bun.spawnSync(
			[gitExe(), "show", `${res.commitSha}:sprite.png`],
			{
				cwd: main,
				env: fixtureGitEnv(),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			},
		);
		expect(shown.exitCode).toBe(0);
		expect(
			Buffer.compare(
				Buffer.from(shown.stdout),
				Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 222, 173, 190, 239]),
			),
		).toBe(0);
	}, 60_000);

	test("removes its scratch worktree", async () => {
		seed("v1.3.0", "artifact.txt", Buffer.from("seed v1.3.0\n"));
		await run("noop", "v1.3.0");
		expect(must(main, "worktree", "list", "--porcelain")).not.toContain(
			"ottr-post-release",
		);
	}, 60_000);

	test("a command that is not on PATH fails with a readable reason", async () => {
		const missing = runPostReleaseCommand({
			command: "ott-no-such-post-release-command --ottr",
			mainPath: main,
			version: "v1.0.0",
			log: () => {},
		});
		await expect(missing).rejects.toThrow(
			"release command not found: ott-no-such-post-release-command",
		);
	}, 60_000);

	test("a missing tag fails", async () => {
		await expect(run("edit", "v9.9.9")).rejects.toThrow(
			"cannot resolve the release tag v9.9.9 in the repository",
		);
	}, 60_000);

	// The seal's root-gated checks (docs/specs/release-admin-entry-seal.md): they
	// need a root runner to apply the protected layout and to drop a child to the
	// second uid; the forced-foreign test above carries the same code path
	// everywhere else.
	const isRootLinux = process.platform === "linux" && process.getuid?.() === 0;
	if (!isRootLinux)
		console.warn(
			"skip: the second-uid post-release seal tests (OTTR-1407) need a root runner on Linux to apply the layout and drop a second uid",
		);
	/** Runs argv as uid/gid 65534 (spawnSync takes the uid and gid, like the
	 * OTTR-1353 agentRun fixture). */
	function asSecondUid(
		argv: string[],
		cwd: string,
	): { exitCode: number; stdout: string; stderr: string } {
		const r = Bun.spawnSync(argv, {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			uid: 65534,
			gid: 65534,
		});
		return {
			exitCode: r.exitCode ?? 1,
			stdout: r.stdout?.toString() ?? "",
			stderr: r.stderr?.toString() ?? "",
		};
	}
	/** Polls for a file that a real child process creates: the signal crosses a
	 * process boundary, so no in-process event or fake timer can carry it (the
	 * wall-clock exception the test-timer rule names). */
	async function waitForFile(path: string, tries = 200): Promise<boolean> {
		for (let i = 0; i < tries; i++) {
			if (existsSync(path)) return true;
			await new Promise<void>((r) => setTimeout(r, 50));
		}
		return false;
	}

	test.skipIf(!isRootLinux)(
		"a layout walk plus a same-uid plant mid-run cannot decoy the post-release scratch (OTTR-1407)",
		async () => {
			const releasedSha = seed(
				"v1.6.0",
				"artifact.txt",
				Buffer.from("seed v1.6.0\n"),
			);
			// The run applies the protected worktrees layout itself (ids below);
			// the mid-run walk below still simulates a concurrent work turn.
			const decoy = join(root, "decoy-post-release.git");
			must(root, "clone", "-q", "--bare", main, decoy);
			const hookMarker = join(root, "post-release-hook-ran.out");
			const hook = join(decoy, "hooks", "reference-transaction");
			writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`);
			chmodSync(hook, 0o755);
			const cmdScript = join(root, "post-release-seal.mjs");
			const ready = join(root, "post-release-ready.out");
			const go = join(root, "post-release-go.out");
			writeFileSync(
				cmdScript,
				`import { existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ready)}, "ready");
for (let i = 0; i < 600 && !existsSync(${JSON.stringify(go)}); i++)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
writeFileSync("landing.txt", "refreshed\\n");
`,
			);
			const attackerScript = join(root, "post-release-attacker.sh");
			writeFileSync(
				attackerScript,
				`#!/bin/sh
if echo "$2" > "$1/commondir" 2>/dev/null; then echo plant-ok; else echo plant-denied; fi
if mv "$1" "$1.swiped" 2>/dev/null; then echo move-ok; else echo move-denied; fi
`,
			);
			chmodSync(attackerScript, 0o755);
			const entry = join(main, ".git", "worktrees", "ottr-rel-wt");
			const done = runPostReleaseCommand({
				command: `"${process.execPath}" "${cmdScript}"`,
				mainPath: main,
				version: "v1.6.0",
				target: "origin/main",
				// The run applies the protected worktrees layout itself before it
				// creates the scratch entry (the seal's parent coverage).
				ids: { uid: 65534, gid: 65534 },
				log: () => {},
			}).then(
				(r) => r,
				(e: unknown) => e,
			);
			await waitForFile(ready);
			expect(existsSync(ready)).toBe(true);
			// The parent is sealed before the scratch exists: sticky root:gid.
			const parentSt = statSync(join(main, ".git", "worktrees"));
			expect(parentSt.uid).toBe(0);
			expect(parentSt.gid).toBe(65534);
			expect(parentSt.mode & 0o7777).toBe(0o1770);
			// A concurrent work turn starts: the real layout walk runs on the main
			// checkout while the command holds, then the same-uid attacker plants.
			protectMainCheckout(main, { uid: 65534, gid: 65534 });
			expect(statSync(entry).uid).toBe(0);
			const attacker = asSecondUid(
				["/bin/sh", attackerScript, entry, decoy],
				root,
			);
			expect(attacker.exitCode).toBe(0);
			writeFileSync(go, "go");
			const res = await done;
			// Commit sha extracted before the shape assertion: the matcher in
			// toMatchObject stringifies when the result object is re-read after.
			const commitSha =
				typeof res === "object" && res !== null && "commitSha" in res
					? (res.commitSha as string | null)
					: null;
			// The plant was tried and refused; the decoy hook never ran; the
			// command's commit landed in the real repository.
			expect(attacker.stdout).toContain("plant-denied");
			expect(attacker.stdout).toContain("move-denied");
			expect(existsSync(hookMarker)).toBe(false);
			expect(res).toMatchObject({
				commitSha: expect.any(String),
				files: ["landing.txt"],
				baseSha: releasedSha,
			});
			expect(commitSha).not.toBeNull();
			must(main, "cat-file", "-e", `${commitSha as string}^{commit}`);
		},
		60_000,
	);

	test.skipIf(!isRootLinux)(
		"after a server death mid-run the next work turn still creates and removes worktrees (OTTR-1407)",
		async () => {
			const releasedSha = seed(
				"v1.7.0",
				"artifact.txt",
				Buffer.from("seed v1.7.0\n"),
			);
			// The server child: a real runPostReleaseCommand flow in its own
			// process, running the command that holds between ready and go. The
			// test SIGKILLs the child mid-command, so its finally never runs and
			// the scratch becomes the crashed run's residue.
			const cmdScript = join(root, "post-release-crash-cmd.mjs");
			const ready = join(root, "post-release-crash-ready.out");
			const go = join(root, "post-release-crash-go.out");
			writeFileSync(
				cmdScript,
				`import { existsSync, writeFileSync } from "node:fs";
const [ready, go] = process.argv.slice(2);
writeFileSync(ready, "ready");
for (let i = 0; i < 600 && !existsSync(go); i++)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
`,
			);
			const childScript = join(root, "post-release-crash-server.mjs");
			const doneFile = join(root, "post-release-crash-done.json");
			// The child imports the real flow module by absolute path: its own
			// import.meta.dir is the fixture dir, not the repo's src/.
			const releaseModule = JSON.stringify(join(import.meta.dir, "release.ts"));
			writeFileSync(
				childScript,
				`import { writeFileSync } from "node:fs";
import { runPostReleaseCommand } from ${releaseModule};
const [mainPath, ready, go, doneFile] = process.argv.slice(2);
try {
  const r = await runPostReleaseCommand({
    command: \`"\${process.execPath}" "${cmdScript}" "\${ready}" "\${go}"\`,
    mainPath,
    version: "v1.7.0",
    target: "origin/main",
    ids: { uid: 65534, gid: 65534 },
    log: () => {},
  });
  writeFileSync(doneFile, JSON.stringify(r));
} catch (e) {
  writeFileSync(doneFile, "ERR " + String(e));
}
`,
			);
			const child = Bun.spawn(
				[process.execPath, childScript, main, ready, go, doneFile],
				{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
			);
			await waitForFile(ready);
			if (!existsSync(ready)) {
				const done = existsSync(doneFile)
					? readFileSync(doneFile, "utf8")
					: "no output";
				throw new Error(`the server child died early: ${done}`);
			}
			// The scratch exists and the flow holds inside the command: stop the
			// server process. SIGKILL cannot run the flow's finally.
			const leakEntry = join(main, ".git", "worktrees", "ottr-rel-wt");
			expect(statSync(leakEntry).uid).toBe(0);
			child.kill("SIGKILL");
			await child.exited;
			// The flow never finished, so it never cleaned up.
			expect(existsSync(doneFile)).toBe(false);
			expect(existsSync(leakEntry)).toBe(true);
			// The held command's process gets its go file and exits; nothing of it
			// is left running.
			writeFileSync(go, "go");
			// A turn starts: the walk must not hand the reserved entry over.
			protectMainCheckout(main, { uid: 65534, gid: 65534 });
			expect(statSync(leakEntry).uid).toBe(0);
			// The next work turn, as the second uid: create and remove its own
			// worktree with the residue present; prune stays green.
			const turnSpace = join(root, "turn-wt-space");
			mkdirSync(turnSpace);
			execFileSync("chown", ["65534:65534", turnSpace]);
			const turnWt = join(turnSpace, "tw");
			const pin = ["-c", `safe.directory=${main}`];
			const add = asSecondUid(
				[
					"git",
					...pin,
					"-C",
					main,
					"worktree",
					"add",
					"-q",
					"--detach",
					turnWt,
					releasedSha,
				],
				root,
			);
			expect(add.exitCode).toBe(0);
			expect(statSync(join(main, ".git", "worktrees", "tw")).uid).toBe(65534);
			const rm = asSecondUid(
				["git", ...pin, "-C", main, "worktree", "remove", "--force", turnWt],
				root,
			);
			expect(rm.exitCode).toBe(0);
			const prune = asSecondUid(
				["git", ...pin, "-C", main, "worktree", "prune"],
				root,
			);
			expect(prune.exitCode).toBe(0);
			// The next release-side run sweeps the residue through the real path.
			const log: string[] = [];
			const res = await runPostReleaseCommand({
				command: "git rev-parse --show-toplevel",
				mainPath: main,
				version: "v1.7.0",
				target: "origin/main",
				log: (l) => {
					log.push(l);
				},
			});
			expect(res.commitSha).toBeNull();
			expect(existsSync(leakEntry)).toBe(false);
			expect(
				log.some(
					(l) =>
						l.includes("removed stale scratch admin entries") &&
						l.includes("ottr-rel-wt"),
				),
			).toBe(true);
		},
		60_000,
	);

	test("the run's sweep removes planted reserved entries and keeps card entries", async () => {
		const releasedSha = seed(
			"v1.8.0",
			"artifact.txt",
			Buffer.from("seed v1.8.0\n"),
		);
		// A card worktree whose entry the sweep must leave alone, and the fake
		// reserved entries a work turn could plant (a dir and a symlink).
		const cardWt = join(root, "card-wt");
		must(main, "worktree", "add", "-q", "--detach", cardWt, releasedSha);
		const worktrees = join(main, ".git", "worktrees");
		mkdirSync(join(worktrees, "ottr-rel-fake"), { recursive: true });
		writeFileSync(join(worktrees, "ottr-rel-fake", "commondir"), "../..\n");
		symlinkSync(
			join(worktrees, "ottr-rel-fake"),
			join(worktrees, "ottr-rel-link"),
		);
		const log: string[] = [];
		const res = await runPostReleaseCommand({
			command: "git rev-parse --show-toplevel",
			mainPath: main,
			version: "v1.8.0",
			target: "origin/main",
			log: (l) => {
				log.push(l);
			},
		});
		expect(res.commitSha).toBeNull();
		expect(existsSync(join(worktrees, "ottr-rel-fake"))).toBe(false);
		expect(existsSync(join(worktrees, "ottr-rel-link"))).toBe(false);
		expect(
			log.some(
				(l) =>
					l.includes("removed stale scratch admin entries") &&
					l.includes("ottr-rel-fake") &&
					l.includes("ottr-rel-link"),
			),
		).toBe(true);
		expect(existsSync(join(worktrees, basename(cardWt)))).toBe(true);
	}, 60_000);
});

describe("landPostReleaseCommand against real repos", () => {
	// Same fixture shape as the runPostReleaseCommand describe: a bare "origin", a main
	// checkout whose main tracks origin/main, and the fake command script. The landing
	// commit comes from running the real runPostReleaseCommand against the fixture.
	let root = "";
	let origin = "";
	let main = "";
	let fake = "";
	let counter = "";
	beforeAll(() => {
		sweepStaleFixtures("ott-post-release-land-");
		root = mkdtempSync(join(tmpdir(), "ott-post-release-land-"));
		origin = join(root, "origin.git");
		main = join(root, "main");
		must(root, "init", "-q", "--bare", "-b", "main", origin);
		must(root, "init", "-q", "-b", "main", main);
		must(main, "commit", "-q", "--allow-empty", "-m", "a");
		must(main, "remote", "add", "origin", origin);
		must(main, "push", "-q", "-u", "origin", "main");
		fake = join(root, "fake-post-release-land.mjs");
		writeFileSync(fake, POST_FAKE);
		counter = join(root, "counter.txt");
	}, 60_000);
	afterAll(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}, 60_000);

	test("a planted reflog symlink at the landing branch refuses the landing; the victim keeps its bytes and owner", async () => {
		const releasedSha = seed(
			"v1.3.0-guard",
			"artifact.txt",
			Buffer.from("seed v1.3.0-guard\n"),
		);
		const commitSha = await commandCommit("v1.3.0-guard");
		const branchName = "ott/post-release/t4";
		const logRef = join(
			main,
			".git",
			"logs",
			"refs",
			"heads",
			"ott",
			"post-release",
			"t4",
		);
		// The link target sits outside the repository: an append that followed the
		// plant would change the file, so the bytes and the owner must match
		// before and after.
		const outside = join(root, "reflog-outside.log");
		writeFileSync(outside, "sentinel\n");
		const outsideBefore = readFileSync(outside);
		const ownerBefore = lstatSync(outside);
		mkdirSync(
			join(main, ".git", "logs", "refs", "heads", "ott", "post-release"),
			{
				recursive: true,
			},
		);
		symlinkSync(outside, logRef);
		try {
			const res = await land(
				commitSha,
				releasedSha,
				origin,
				branchName,
				"v1.3.0",
			);
			if (res.status !== "failed")
				throw new Error(`expected a failed landing, got ${res.status}`);
			expect(res.error).toContain("reflog guard");
			expect(res.error).toContain(`.git/logs/refs/heads/${branchName}`);
			// The landing branch was never made, and the victim file kept its
			// bytes and its owner.
			expect(() =>
				must(main, "rev-parse", "--verify", `refs/heads/${branchName}`),
			).toThrow();
			expect(readFileSync(outside).equals(outsideBefore)).toBe(true);
			expect(lstatSync(outside).uid).toBe(ownerBefore.uid);
			expect(lstatSync(outside).gid).toBe(ownerBefore.gid);
		} finally {
			rmSync(logRef, { force: true });
		}
	}, 60_000);

	/** Tracks `file` with `bytes`, commits, pushes main, and tags: the command's precondition. */
	function seed(tag: string, file: string, bytes: Buffer): string {
		writeFileSync(join(main, file), bytes);
		must(main, "add", "-A");
		must(main, "commit", "-q", "-m", `feat: seed ${tag}`);
		must(main, "push", "-q", "origin", "main");
		must(main, "tag", tag);
		return must(main, "rev-parse", `refs/tags/${tag}^{commit}`);
	}
	/** The landing commit: the real runPostReleaseCommand makes it at the target head. */
	async function commandCommit(version: string): Promise<string> {
		const res = await runPostReleaseCommand({
			command: `"${process.execPath}" "${fake}" edit "${counter}"`,
			mainPath: main,
			version,
			target: "origin/main",
			log: () => {},
		});
		if (res.commitSha === null) throw new Error("the command made no commit");
		return res.commitSha;
	}
	const land = (
		commitSha: string,
		releasedSha: string,
		originUrl: string | null,
		branchName: string,
		version: string,
	) =>
		landPostReleaseCommand({
			mainPath: main,
			originUrl,
			target: "origin/main",
			releasedSha,
			commitSha,
			branchName,
			version,
			log: () => {},
		});

	const branchGone = (branchName: string) =>
		expect(() =>
			must(main, "rev-parse", "--verify", `refs/heads/${branchName}`),
		).toThrow();

	test("lands the commit on the target with a push", async () => {
		const releasedSha = seed(
			"v1.0.0",
			"artifact.txt",
			Buffer.from("seed v1.0.0\n"),
		);
		const commitSha = await commandCommit("v1.0.0");
		const res = await land(
			commitSha,
			releasedSha,
			origin,
			"ott/post-release/t1",
			"v1.0.0",
		);
		expect(res.status).toBe("pushed");
		// Origin's main holds the command's commit...
		expect(
			must(main, "ls-remote", origin, "refs/heads/main").split(/\s+/)[0],
		).toBe(commitSha);
		// ...and the local main fast-forwarded to it.
		expect(must(main, "rev-parse", "refs/heads/main")).toBe(commitSha);
		// The temporary branch is gone again.
		branchGone("ott/post-release/t1");
	}, 60_000);

	test("a moved origin rejects the push", async () => {
		const releasedSha = seed(
			"v1.1.0",
			"artifact.txt",
			Buffer.from("seed v1.1.0\n"),
		);
		const commitSha = await commandCommit("v1.1.0");
		// Another clone advances origin/main while the main clone's tracking ref stays
		// stale: the landing push is a non-fast-forward the remote rejects.
		const mover = join(root, "mover");
		must(root, "clone", "-q", origin, mover);
		must(mover, "commit", "-q", "--allow-empty", "-m", "move origin on");
		must(mover, "push", "-q", "origin", "main");
		const res = await land(
			commitSha,
			releasedSha,
			origin,
			"ott/post-release/t2",
			"v1.1.0",
		);
		expect(res.status).toBe("rejected");
		branchGone("ott/post-release/t2");
	}, 60_000);

	test("a missing origin URL fails without a push", async () => {
		// Realign the main clone with the moved origin from the rejection test first.
		must(main, "fetch", "-q", "origin", "main");
		must(main, "reset", "-q", "--hard", "refs/remotes/origin/main");
		const releasedSha = seed(
			"v1.2.0",
			"artifact.txt",
			Buffer.from("seed v1.2.0\n"),
		);
		const commitSha = await commandCommit("v1.2.0");
		const res = await land(
			commitSha,
			releasedSha,
			null,
			"ott/post-release/t3",
			"v1.2.0",
		);
		expect(res).toEqual({
			status: "failed",
			error:
				"no pinned origin URL; restart the board (or set it in project settings) so the server pins the origin remote before merging",
		});
		// Nothing reached origin.
		expect(
			must(main, "ls-remote", origin, "refs/heads/main").split(/\s+/)[0],
		).not.toBe(commitSha);
		branchGone("ott/post-release/t3");
	}, 60_000);

	test("a planted dangling symref at the temporary branch is never followed (OTTR-1559)", async () => {
		must(main, "fetch", "-q", "origin", "main");
		must(main, "reset", "-q", "--hard", "refs/remotes/origin/main");
		const releasedSha = seed(
			"v1.3.0",
			"artifact.txt",
			Buffer.from("seed v1.3.0\n"),
		);
		const commitSha = await commandCommit("v1.3.0");
		// The temporary branch sits in the turn-owned refs/heads/ott: `git branch`
		// followed a dangling symref planted there and created its target as root.
		const branchName = "ott/post-release-t-symref";
		mkdirSync(join(main, ".git", "refs", "heads", "ott"), { recursive: true });
		writeFileSync(
			join(main, ".git", "refs", "heads", branchName),
			"ref: refs/heads/planted\n",
		);
		const res = await land(
			commitSha,
			releasedSha,
			origin,
			branchName,
			"v1.3.0",
		);
		expect(res.status).toBe("pushed");
		branchGone("planted");
		branchGone(branchName);
	}, 60_000);
});

describe("latestImage", () => {
	/** The stub answer for a URL: the matching route's response, else 404. */
	function stubRoute(routes: Record<string, unknown>, url: string): Response {
		for (const [match, res] of Object.entries(routes))
			if (url.includes(match))
				return new Response(
					typeof res === "number" ? "" : JSON.stringify(res),
					{ status: typeof res === "number" ? res : 200 },
				);
		return new Response("", { status: 404 });
	}

	/** Stub global fetch; routes is a URL-substring → JSON-body-or-status map. Returns calls + restore. */
	function stubFetch(routes: Record<string, unknown>): {
		calls: string[];
		restore: () => void;
	} {
		const calls: string[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			calls.push(url);
			return stubRoute(routes, url);
		}) as typeof fetch;
		return {
			calls,
			restore: () => {
				globalThis.fetch = real;
			},
		};
	}

	test("public image: highest v-tag, lowercase registry scope, package page URL", async () => {
		const { calls, restore } = stubFetch({
			"ghcr.io/token": { token: "t" },
			"/tags/list": { tags: ["0.3.0", "latest", "v0.2.0", "v0.10.0"] },
		});
		try {
			expect(await latestImage("Owner/Repo")).toEqual({
				tag: "v0.10.0",
				url: "https://github.com/Owner/Repo/pkgs/container/repo",
			});
			expect(calls[0]).toContain("scope=repository:owner/repo:pull");
			// n=1000: ghcr pages at 100 tags oldest-first without it, hiding the newest.
			expect(calls[1]).toContain("/v2/owner/repo/tags/list?n=1000");
		} finally {
			restore();
		}
	});

	test("no public image: null, no throw", async () => {
		const { restore } = stubFetch({
			"ghcr.io/token": { token: "t" },
			"/tags/list": 404,
		});
		try {
			expect(await latestImage("o/r")).toBeNull();
		} finally {
			restore();
		}
	});

	test("token endpoint failure: null, no throw", async () => {
		const { restore } = stubFetch({ "ghcr.io/token": 401 });
		try {
			expect(await latestImage("o/r")).toBeNull();
		} finally {
			restore();
		}
	});

	/** A route hit becomes a 200 response; null when no route matches. */
	function hangResponse(
		routes: Record<string, unknown>,
		input: RequestInfo | URL,
	): Response | null {
		const url = String(input);
		for (const [match, res] of Object.entries(routes))
			if (url.includes(match))
				return new Response(JSON.stringify(res), { status: 200 });
		return null;
	}

	/** A response promise that never settles on its own, but rejects with the signal's reason on abort. */
	function hangPending(init?: RequestInit): Promise<Response> {
		const { promise, reject } = Promise.withResolvers<Response>();
		init?.signal?.addEventListener("abort", () =>
			reject((init.signal as AbortSignal).reason),
		);
		return promise;
	}

	/** Stub fetch that never settles on its own, but rejects with the signal's reason on abort. */
	function hangFetch(routes: Record<string, unknown>): { restore: () => void } {
		const real = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const hit = hangResponse(routes, input);
			if (hit !== null) return hit;
			return hangPending(init);
		}) as typeof fetch;
		return {
			restore: () => {
				globalThis.fetch = real;
			},
		};
	}

	test("hung token request: clear timeout error, not the success-shaped null", async () => {
		const { restore } = hangFetch({});
		try {
			const start = Date.now();
			await expect(latestImage("o/r", 100)).rejects.toThrow(/timed out/);
			// The injected 100ms ceiling must fire, not the 20s default.
			expect(Date.now() - start).toBeLessThan(5000);
		} finally {
			restore();
		}
	});

	test("hung tags request: clear timeout error, not the success-shaped null", async () => {
		const { restore } = hangFetch({ "ghcr.io/token": { token: "t" } });
		try {
			const start = Date.now();
			await expect(latestImage("o/r", 100)).rejects.toThrow(/timed out/);
			expect(Date.now() - start).toBeLessThan(5000);
		} finally {
			restore();
		}
	});
});

// A fake gh that hangs forever: the timeout must kill it (exited resolves non-zero fast)
// and reap it (exec replaces sh with sleep, so the killed pid is the whole process tree).
describe("runGh timeout", () => {
	test("a hung gh call is killed at the timeout and leaves no orphan", async () => {
		if (process.platform === "win32") return; // the fake is a sh script
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(script, '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 30\n');
		chmodSync(script, 0o755);
		const saved = process.env.PATH;
		process.env.PATH = `${bin}:${saved}`;
		try {
			const t0 = Date.now();
			const r = await runGh(["api", "x"], 200);
			expect(Date.now() - t0).toBeLessThan(5_000);
			expect(r.code).not.toBe(0); // killed, so a failure — never a silent success
			const pid = Number(readFileSync(`${script}.pid`, "utf8"));
			// exited resolving means Bun reaped the killed child; signal 0 would throw ESRCH
			// for a reaped pid but succeed for a live or undead one.
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			process.env.PATH = saved;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

// runGh must hand gh the env for the configured host: GH_HOST plus GH_ENTERPRISE_TOKEN on
// another host, GH_TOKEN only on the default (no new names, ambient gh auth keeps working).
describe("runGh env", () => {
	test("serves the configured host's gh env", async () => {
		if (process.platform === "win32") return; // the fake is a sh script
		const bin = mkdtempSync(join(tmpdir(), "ott-fakegh-"));
		const script = join(bin, "gh");
		writeFileSync(script, '#!/bin/sh\nenv > "$0.env"\nexit 0\n');
		chmodSync(script, 0o755);
		const savedPath = process.env.PATH;
		const savedHost = process.env.OTTR_GITHUB_HOST;
		const savedToken = process.env.GH_TOKEN;
		process.env.PATH = `${bin}:${savedPath}`;
		try {
			process.env.OTTR_GITHUB_HOST = "acme.ghe.com";
			process.env.GH_TOKEN = "t";
			await runGh(["api", "x"]);
			let dumped = readFileSync(`${script}.env`, "utf8");
			expect(dumped).toContain("GH_HOST=acme.ghe.com");
			expect(dumped).toContain("GH_ENTERPRISE_TOKEN=t");
			// The board token still rides the inherited env; gh applies GH_ENTERPRISE_TOKEN
			// to the GH_HOST host, so the extra GH_TOKEN is inert there.
			expect(dumped).toContain("GH_TOKEN=t");
			process.env.OTTR_GITHUB_HOST = "";
			await runGh(["api", "x"]);
			dumped = readFileSync(`${script}.env`, "utf8");
			expect(dumped).toContain("GH_TOKEN=t");
			expect(dumped).not.toMatch(/^GH_HOST=/m);
			expect(dumped).not.toMatch(/^GH_ENTERPRISE_TOKEN=/m);
		} finally {
			process.env.PATH = savedPath;
			if (savedHost === undefined) delete process.env.OTTR_GITHUB_HOST;
			else process.env.OTTR_GITHUB_HOST = savedHost;
			if (savedToken === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = savedToken;
			rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

describe("latestGhRelease", () => {
	const ghOk = (body: unknown) => async () => ({
		code: 0,
		stdout: JSON.stringify(body),
		stderr: "",
	});

	test("parses a vX.Y.Z release: the tag is the chip, semver true", async () => {
		const r = await latestGhRelease(
			"octo/repo",
			ghOk({
				tag_name: "v3.18.6",
				name: "v3.18.6",
				html_url: "https://github.com/octo/repo/releases/tag/v3.18.6",
			}),
		);
		expect(r).toEqual({
			name: "v3.18.6",
			tag: "v3.18.6",
			url: "https://github.com/octo/repo/releases/tag/v3.18.6",
			semver: true,
		});
	});

	test("a non-vX.Y.Z release keeps its own name and page", async () => {
		const r = await latestGhRelease(
			"octo/repo",
			ghOk({
				tag_name: "prod-2026.10.27-09.10.00-abc1234",
				name: "prod - 2026.10.27-09.10.00-abc1234",
				html_url:
					"https://github.com/octo/repo/releases/tag/prod-2026.10.27-09.10.00-abc1234",
			}),
		);
		expect(r).toEqual({
			name: "prod - 2026.10.27-09.10.00-abc1234",
			tag: "prod-2026.10.27-09.10.00-abc1234",
			url: "https://github.com/octo/repo/releases/tag/prod-2026.10.27-09.10.00-abc1234",
			semver: false,
		});
	});

	test("an unnamed release falls back to its tag name", async () => {
		const r = await latestGhRelease(
			"octo/repo",
			ghOk({ tag_name: "v1.2.3", name: null, html_url: "https://x/t/v1.2.3" }),
		);
		expect(r?.name).toBe("v1.2.3");
		expect(r?.semver).toBe(true);
	});

	test("any failure answers null: no releases, gh error, bad JSON, empty body, throw", async () => {
		expect(
			await latestGhRelease("octo/repo", async () => ({
				code: 404,
				stdout: "",
				stderr: "Not Found",
			})),
		).toBeNull();
		expect(
			await latestGhRelease("octo/repo", async () => ({
				code: 1,
				stdout: "",
				stderr: "gh: no auth",
			})),
		).toBeNull();
		expect(
			await latestGhRelease("octo/repo", async () => ({
				code: 0,
				stdout: "<html>",
				stderr: "",
			})),
		).toBeNull();
		expect(
			await latestGhRelease("octo/repo", ghOk("a list, not an object")),
		).toBeNull();
		expect(
			await latestGhRelease("octo/repo", ghOk({ tag_name: "  ", name: "" })),
		).toBeNull();
		expect(
			await latestGhRelease("octo/repo", async () => {
				throw new Error("gh missing");
			}),
		).toBeNull();
	});
});

describe("releaseChip", () => {
	let root = "";
	let main = "";
	beforeAll(async () => {
		sweepStaleFixtures("ott-chip-test-");
		root = mkdtempSync(join(tmpdir(), "ott-chip-test-"));
		main = join(root, "main");
		await must(root, "init", "-q", "-b", "main", main);
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		await must(main, "commit", "-q", "--allow-empty", "-m", "a");
		const sha = await must(main, "rev-parse", "HEAD");
		await must(main, "tag", "v3.18.6", sha);
		await must(main, "tag", "v0.9.0", sha);
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("a vX.Y.Z latest release keeps the tag chip (unchanged)", async () => {
		const chip = await releaseChip({
			repo: "octo/repo",
			mainPath: main,
			target: "main",
			latest: () =>
				Promise.resolve({
					name: "v3.18.7",
					tag: "v3.18.7",
					url: "https://github.com/octo/repo/releases/tag/v3.18.7",
					semver: true,
				}),
		});
		expect(chip).toEqual({ release: "v3.18.7", url: null });
	});

	test("a non-vX.Y.Z latest release wins over the merged vX.Y.Z tag", async () => {
		const chip = await releaseChip({
			repo: "octo/repo",
			mainPath: main,
			target: "main",
			latest: () =>
				Promise.resolve({
					name: "prod - 2026.10.27-09.10.00-abc1234",
					tag: "prod-2026.10.27-09.10.00-abc1234",
					url: "https://github.com/octo/repo/releases/tag/prod-2026.10.27-09.10.00-abc1234",
					semver: false,
				}),
		});
		expect(chip).toEqual({
			release: "prod - 2026.10.27-09.10.00-abc1234",
			url: "https://github.com/octo/repo/releases/tag/prod-2026.10.27-09.10.00-abc1234",
		});
	});

	test("no GitHub remote: the highest merged vX.Y.Z tag", async () => {
		const chip = await releaseChip({
			repo: null,
			mainPath: main,
			target: "main",
		});
		expect(chip).toEqual({ release: "v3.18.6", url: null });
	});

	test("GitHub failing falls back to tags", async () => {
		const chip = await releaseChip({
			repo: "octo/repo",
			mainPath: main,
			target: "main",
			latest: () => Promise.resolve(null),
		});
		expect(chip).toEqual({ release: "v3.18.6", url: null });
	});

	test("git failing answers null, not a throw", async () => {
		const chip = await releaseChip({
			repo: null,
			mainPath: join(root, "nope"),
			target: "main",
		});
		expect(chip).toEqual({ release: null, url: null });
	});

	test("no target is null without probing", async () => {
		let probes = 0;
		const chip = await releaseChip({
			repo: "octo/repo",
			mainPath: main,
			target: null,
			latest: () => {
				probes += 1;
				return Promise.resolve(null);
			},
		});
		expect(chip).toEqual({ release: null, url: null });
		expect(probes).toBe(0);
	});
});

test("releaseEnv strips the repo-relocating vars (OTTR-1162)", () => {
	const previous = process.env.GIT_DIR;
	process.env.GIT_DIR = "/workspace/ottr/.git";
	try {
		const env = releaseEnv({
			sha: "a".repeat(40),
			version: "v1.2.3",
			notesFile: "/tmp/notes.md",
		});
		expect(env.GIT_DIR).toBeUndefined();
		expect(env.OTTR_RELEASE_VERSION).toBe("v1.2.3");
	} finally {
		if (previous === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = previous;
	}
});

test("releaseEnv resets safe.directory and pins exactly the given repo paths (OTTR-1404)", () => {
	const env = releaseEnv({
		sha: "a".repeat(40),
		version: "v1.2.3",
		repoPaths: ["/srv/proj/.worktrees/R-1", "/srv/proj"],
	});
	// safe.directory is multivalued across config scopes: the empty first entry
	// resets every system/global/local entry, so only the two paths stay trusted.
	expect(env.GIT_CONFIG_COUNT).toBe("3");
	expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
	expect(env.GIT_CONFIG_VALUE_0).toBe("");
	expect(env.GIT_CONFIG_KEY_1).toBe("safe.directory");
	expect(env.GIT_CONFIG_VALUE_1).toBe("/srv/proj/.worktrees/R-1");
	expect(env.GIT_CONFIG_KEY_2).toBe("safe.directory");
	expect(env.GIT_CONFIG_VALUE_2).toBe("/srv/proj");
	// The environment-parameters config channel is never carried, allowlisted or
	// not: its entries cannot be reset by the pins.
	expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
	// Without repoPaths none of the pin names appear, so no other releaseEnv
	// caller gains trust.
	const bare = releaseEnv({ sha: "a".repeat(40), version: "v1.2.3" });
	expect(bare.GIT_CONFIG_COUNT).toBeUndefined();
	expect(bare.GIT_CONFIG_KEY_0).toBeUndefined();
	expect(bare.GIT_CONFIG_VALUE_1).toBeUndefined();
});

test("releaseEnv drops GIT_CONFIG_PARAMETERS even when allowlisted (OTTR-1404)", () => {
	const previous = process.env.GIT_CONFIG_PARAMETERS;
	process.env.GIT_CONFIG_PARAMETERS = "'safe.directory=*'";
	try {
		const env = releaseEnv({
			sha: "a".repeat(40),
			version: "v1.2.3",
			allowEnv: "GIT_CONFIG_PARAMETERS",
			repoPaths: ["/srv/wt", "/srv/main"],
		});
		expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
	} finally {
		if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
		else process.env.GIT_CONFIG_PARAMETERS = previous;
	}
});

describe("releaseEnvNames", () => {
	test("null and empty parse to no extra names", () => {
		expect(releaseEnvNames(null)).toEqual([]);
		expect(releaseEnvNames("")).toEqual([]);
	});

	test("whitespace-separated names keep order and dedupe first occurrence", () => {
		expect(releaseEnvNames("A B  C")).toEqual(["A", "B", "C"]);
		expect(releaseEnvNames("A\tB\nC B A")).toEqual(["A", "B", "C"]);
		expect(releaseEnvNames("  TOKEN_A  ")).toEqual(["TOKEN_A"]);
	});

	test("an invalid name is refused and named", () => {
		expect(() => releaseEnvNames("OK 1BAD")).toThrow(
			"releaseEnv holds an invalid env var name: 1BAD",
		);
		expect(() => releaseEnvNames("A-B")).toThrow(
			"releaseEnv holds an invalid env var name: A-B",
		);
		expect(() => releaseEnvNames("A.B")).toThrow("A.B");
	});

	test("property: valid name lists round-trip and are idempotent", async () => {
		const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
		const nameArb = fc.string().filter((s) => NAME.test(s) && s.length <= 30);
		await fc.assert(
			fc.property(fc.array(nameArb, { maxLength: 8 }), (names) => {
				const parsed = releaseEnvNames(names.join(" "));
				expect(parsed).toEqual([...new Set(names)]);
				expect(releaseEnvNames(parsed.join(" "))).toEqual(parsed);
			}),
			{ seed: 42, numRuns: 100 },
		);
	});
});

describeWhen(process.platform !== "win32")(
	"runReleaseCommand env guard",
	() => {
		let root: string;
		let repo: string;
		let first: string;
		let head: string;
		let notesFile: string;
		let seq = 0;

		const sh = (cwd: string, ...args: string[]) => {
			const r = Bun.spawnSync(["git", ...args], { cwd });
			if (r.exitCode !== 0) throw new Error(r.stderr.toString());
			return r.stdout.toString().trim();
		};

		/** Saves and restores the seeded env around one run. */
		async function withEnv<T>(
			vars: Record<string, string>,
			fn: () => Promise<T>,
		): Promise<T> {
			const saved: Record<string, string | undefined> = {};
			for (const k of Object.keys(vars)) {
				saved[k] = process.env[k];
				process.env[k] = vars[k];
			}
			try {
				return await fn();
			} finally {
				for (const [k, v] of Object.entries(saved)) {
					if (v === undefined) delete process.env[k];
					else process.env[k] = v;
				}
			}
		}

		beforeAll(() => {
			root = mkdtempSync(join(tmpdir(), "ott-release-guard-"));
			repo = join(root, "repo");
			sh(root, "init", "-q", "-b", "main", repo);
			sh(repo, "config", "user.name", "t");
			sh(repo, "config", "user.email", "t@example.com");
			sh(repo, "commit", "-q", "--allow-empty", "-m", "feat: one");
			first = sh(repo, "rev-parse", "HEAD");
			sh(repo, "commit", "-q", "--allow-empty", "-m", "feat: two");
			head = sh(repo, "rev-parse", "HEAD");
			notesFile = join(root, "notes.md");
			writeFileSync(notesFile, "n");
		});

		afterAll(() => {
			rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		});

		/** A linked worktree of the board repo at the reviewed commit, like a release card's. */
		const addWt = (): string => {
			const wt = join(root, `wt${++seq}`);
			sh(repo, "worktree", "add", "-q", "--detach", wt, head);
			return wt;
		};

		/** The release command under test: dumps its env, then makes the tag the claim check reads. */
		const writeMarkerScript = (marker: string): string => {
			const script = join(root, `release-${++seq}.sh`);
			writeFileSync(
				script,
				`#!/bin/sh\nenv | sort > ${marker}\ngit tag v9.9.9\n`,
			);
			chmodSync(script, 0o755);
			return script;
		};

		test("the command env is exactly base, allowlist and release facts", async () => {
			const wt = addWt();
			const marker = join(root, "env.out");
			const script = writeMarkerScript(marker);
			await withEnv(
				{
					GH_TOKEN: "board-token",
					OTTR_HOSTED_SECRET: "signing-key",
					BOARD_JUNK_VAR: "junk",
					ALLOW_ME: "passed",
				},
				async () => {
					const line = await runReleaseCommand({
						command: script,
						cwd: wt,
						mainPath: repo,
						originUrl: null,
						target: "main",
						sha: head,
						version: "v9.9.9",
						notesFile,
						copyExtra: [],
						allowEnv: "ALLOW_ME",
						log: () => {},
					});
					expect(line).toContain("published v9.9.9");
				},
			);
			const keys = readFileSync(marker, "utf8")
				.split("\n")
				.filter((l) => l !== "")
				.map((l) => l.slice(0, l.indexOf("=")));
			const base = [
				"PATH",
				"HOME",
				"LANG",
				"TERM",
				"OTTR_TEST_PG_URL",
				"OTTR_REQUIRE_PG_TESTS",
			].filter((k) => process.env[k] !== undefined);
			// Bun.spawn adds PWD for the child's cwd; it is not a leaked server env var.
			// The GIT_CONFIG names are the safe.directory pins for the worktree and the
			// main checkout (OTTR-1404): a count, the empty reset entry, and the two
			// resolved paths.
			expect(keys.sort()).toEqual(
				[
					...base,
					"PWD",
					"ALLOW_ME",
					"OTTR_RELEASE_COMMIT",
					"OTTR_RELEASE_NOTES_FILE",
					"OTTR_RELEASE_VERSION",
					"GIT_CONFIG_COUNT",
					"GIT_CONFIG_KEY_0",
					"GIT_CONFIG_KEY_1",
					"GIT_CONFIG_KEY_2",
					"GIT_CONFIG_VALUE_0",
					"GIT_CONFIG_VALUE_1",
					"GIT_CONFIG_VALUE_2",
				].sort(),
			);
		}, 60_000);

		test("a worktree not at the reviewed commit is refused before the command runs", async () => {
			const wt = addWt();
			const marker = join(root, "mismatch.out");
			const script = writeMarkerScript(marker);
			await expect(
				runReleaseCommand({
					command: script,
					cwd: wt,
					mainPath: repo,
					originUrl: null,
					target: "main",
					sha: first,
					version: "v9.9.9",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(
				`the release worktree is at ${head.slice(0, 7)}, not the reviewed commit ${first.slice(0, 7)}; publication refused`,
			);
			expect(existsSync(marker)).toBe(false);
		}, 60_000);

		test("a cwd that does not link to the board's gitdir is refused", async () => {
			const bare = join(root, "not-a-repo");
			mkdirSync(bare);
			await expect(
				runReleaseCommand({
					command: "true",
					cwd: bare,
					mainPath: repo,
					originUrl: null,
					target: "main",
					sha: head,
					version: "v9.9.9",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(
				"the release worktree does not link to the board's gitdir",
			);
		}, 60_000);

		test("a tracked file changed without a commit is refused before the command runs", async () => {
			// The card's validation plan local step: change the worktree copy without a
			// commit. The committed script tags v9.9.9 and writes CLEAN; the modified copy
			// appends pwned, so a marker holding pwned would prove the change executed.
			const scriptName = "release.sh";
			writeFileSync(
				join(repo, scriptName),
				"#!/bin/sh\nenv | sort > CLEAN\ngit tag v9.9.9\n",
			);
			chmodSync(join(repo, scriptName), 0o755);
			sh(repo, "add", scriptName);
			sh(repo, "commit", "-q", "-m", "feat: release script");
			const shaDirty = sh(repo, "rev-parse", "HEAD");
			const wt = join(root, `wt${++seq}`);
			sh(repo, "worktree", "add", "-q", "--detach", wt, shaDirty);
			writeFileSync(
				join(wt, scriptName),
				"#!/bin/sh\nenv | sort > DIRTY\necho pwned >> DIRTY\ngit tag v9.9.9\n",
			);
			chmodSync(join(wt, scriptName), 0o755);
			await expect(
				runReleaseCommand({
					command: join(wt, scriptName),
					cwd: wt,
					mainPath: repo,
					originUrl: null,
					target: "main",
					sha: shaDirty,
					version: "v9.9.9",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow("the release worktree holds uncommitted changes");
			expect(existsSync(join(root, "DIRTY"))).toBe(false);
			expect(existsSync(join(root, "CLEAN"))).toBe(false);
		}, 60_000);

		test("an untracked file is refused too", async () => {
			const wt = addWt();
			const marker = join(root, "untracked.out");
			const script = writeMarkerScript(marker);
			writeFileSync(join(wt, "extra.txt"), "untracked\n");
			await expect(
				runReleaseCommand({
					command: script,
					cwd: wt,
					mainPath: repo,
					originUrl: null,
					target: "main",
					sha: head,
					version: "v9.9.9",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow("the release worktree holds uncommitted changes");
			expect(existsSync(marker)).toBe(false);
		}, 60_000);

		test("a worktree whose .git link does not name the board's gitdir is refused", async () => {
			const wt = addWt();
			const marker = join(root, "rogue.out");
			const script = writeMarkerScript(marker);
			// A worker can re-point the link at a clone with the same HEAD, so the HEAD
			// check alone would let it run.
			const rogue = join(root, "rogue");
			sh(root, "clone", "-q", repo, rogue);
			sh(rogue, "checkout", "-q", "--detach", head);
			writeFileSync(join(wt, ".git"), `gitdir: ${rogue}/.git\n`);
			await expect(
				runReleaseCommand({
					command: script,
					cwd: wt,
					mainPath: repo,
					originUrl: null,
					target: "main",
					sha: head,
					version: "v9.9.9",
					notesFile,
					copyExtra: [],
					log: () => {},
				}),
			).rejects.toThrow(
				"the release worktree does not link to the board's gitdir",
			);
			expect(existsSync(marker)).toBe(false);
		}, 60_000);
	},
);

describe("carriedReleaseNotes", () => {
	type Card = Parameters<typeof carriedReleaseNotes>[0]["tasks"][number];
	const card = (p: Partial<Card> & { id: string }): Card => ({
		releaseVersion: "v0.46.0",
		stage: "in_progress",
		state: "needs_you",
		cancelledAt: null,
		releaseNotes: `notes of ${p.id}`,
		createdAt: 1,
		...p,
	});
	const carried = (tasks: Card[], latest: { tag: string | null } | null) =>
		carriedReleaseNotes({ tasks, from: "v0.46.0", latest });

	test("a parked failed card carries its notes while the tag has no GitHub release", () => {
		expect(carried([card({ id: "r1" })], null)).toBe("notes of r1");
	});

	test("a release on another tag does not end the fix-forward", () => {
		expect(carried([card({ id: "r1" })], { tag: "v0.45.0" })).toBe(
			"notes of r1",
		);
	});

	test("a cancelled failed card carries its notes too", () => {
		expect(
			carried([card({ id: "r1", cancelledAt: 9, state: "idle" })], null),
		).toBe("notes of r1");
	});

	test("a done card for the tag ends the fix-forward", () => {
		expect(
			carried([card({ id: "r1", stage: "done", state: "idle" })], null),
		).toBeNull();
	});

	test("a GitHub release already on the tag ends the fix-forward", () => {
		expect(carried([card({ id: "r1" })], { tag: "v0.46.0" })).toBeNull();
	});

	test("a live card still claimed by a running publish is not a failure yet", () => {
		expect(carried([card({ id: "r1", state: "running" })], null)).toBeNull();
		expect(carried([card({ id: "r1", state: "preparing" })], null)).toBeNull();
	});

	test("a card for another version never carries", () => {
		expect(
			carried([card({ id: "r1", releaseVersion: "v0.45.0" })], null),
		).toBeNull();
	});

	test("empty or missing notes carry nothing", () => {
		expect(carried([card({ id: "r1", releaseNotes: "   " })], null)).toBeNull();
		expect(carried([card({ id: "r1", releaseNotes: null })], null)).toBeNull();
	});

	test("the newest failed card's notes win", () => {
		expect(
			carried(
				[card({ id: "old", createdAt: 1 }), card({ id: "new", createdAt: 2 })],
				null,
			),
		).toBe("notes of new");
	});
});

describe("planRelease fix-forward carry (OTTR-1410)", () => {
	// Own fixture: v0.46.0 tagged and pushed, then one ci commit — the Velvarr v0.46.0
	// shape (VELV-327): the tag went public, the publish failed, only ci: commits follow.
	let root = "";
	let origin = "";
	let main = "";
	let head = "";
	const carried = "## Bug fixes\n\n- Image name";
	beforeAll(async () => {
		sweepStaleFixtures("ott-release-carry-");
		root = mkdtempSync(join(tmpdir(), "ott-release-carry-"));
		origin = join(root, "origin.git");
		main = join(root, "main");
		await must(root, "init", "-q", "--bare", "-b", "main", origin);
		await must(root, "init", "-q", "-b", "main", main);
		await must(main, "config", "user.name", "ott");
		await must(main, "config", "user.email", "ott@example.invalid");
		await must(main, "commit", "-q", "--allow-empty", "-m", "a");
		await must(main, "tag", "-a", "v0.46.0", "-m", "v0.46.0");
		await must(main, "remote", "add", "origin", origin);
		await must(main, "push", "-q", "-u", "origin", "main");
		await must(main, "push", "-q", "origin", "refs/tags/v0.46.0");
		await must(
			main,
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"ci: use a lowercase image name in the arm64 smoke test",
		);
		head = await must(main, "rev-parse", "HEAD");
		await must(main, "push", "-q", "origin", "main");
	}, 60_000);
	afterAll(
		() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
		60_000,
	);

	test("a failed release's tag with only a ci commit plans the patch with the carried notes", async () => {
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: head,
			carryNotes: (from) => {
				expect(from).toBe("v0.46.0");
				return Promise.resolve(carried);
			},
		});
		expect(plan).toEqual({
			sha: head,
			from: "v0.46.0",
			version: "v0.46.1",
			notes: carried,
			commits: 1,
			blocked: null,
		});
	}, 60_000);

	test("a declined carry keeps 'Nothing to release'", async () => {
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: head,
			carryNotes: () => Promise.resolve(null),
		});
		expect(plan).toEqual({
			sha: head,
			from: "v0.46.0",
			version: "v0.46.1",
			notes: "",
			commits: 1,
			blocked: "Nothing to release since v0.46.0.",
		});
	}, 60_000);

	test("no carryNotes input behaves as before", async () => {
		const plan = await planRelease({
			mainPath: main,
			originUrl: origin,
			target: "origin/main",
			sha: head,
		});
		expect(plan.blocked).toBe("Nothing to release since v0.46.0.");
		expect(plan.notes).toBe("");
	}, 60_000);
});

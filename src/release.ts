import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { childDatabaseEnv } from "./childEnv.ts";
import { removeBelow, trustedAnchor } from "./confine.ts";
import { gitAuthEnv, parseGitToken, parseGitUrl } from "./gitHosts.ts";
import { ghEnvFor, githubHost, hostMatcher } from "./githubHost.ts";
import { DEFAULT_COMMIT_EMAIL, DEFAULT_COMMIT_NAME } from "./gitIdentity.ts";
import { stripRepoRelocatingEnv } from "./gitRepoEnv.ts";
import { keepCommitFiles, nonProductGlobs } from "./nonProductPaths.ts";
import { platform } from "./platform/index.ts";
import { type ReviewTask, reviewBlocked } from "./scheduler.ts";
import {
	ensureWorktreesParent,
	protectMainCheckout,
	RELEASE_SCRATCH_PREFIX,
	type TurnIdentity,
} from "./turnUid.ts";
import type { LateCommit, LatestImage, ReleasePlan, Task } from "./types.ts";
import { VERSION_RE } from "./types.ts";
import {
	checkPinnedRemote,
	copyUntrackedCandidates,
	ensureReflogPathsSafe,
	git,
	gitCommonDir,
	gitSecrets,
	hostedGitAuth,
	pushLfsObjects,
	redact,
	redactUrlCredentials,
	rowPath,
	serverMergePush,
	spawnPiped,
	statusRows,
	validateCopyPath,
} from "./worktree.ts";

export interface ConventionalCommit {
	type: string;
	scope: string | null;
	breaking: boolean;
	description: string;
}

/** Types that get a release-notes bullet on their own merit. The internal types (test, docs,
 * chore, style, refactor, ci, build) get one only when breaking. */
const LISTED: Record<string, true> = {
	feat: true,
	fix: true,
	perf: true,
	revert: true,
};
const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/;

/** `type(scope)!: description`; also breaking on a `BREAKING CHANGE:`/`BREAKING-CHANGE:` body line; null otherwise. */
export function parseCommit(
	subject: string,
	body: string,
): ConventionalCommit | null {
	const m = subject.match(/^([a-zA-Z]+)(?:\(([^()]*)\))?(!)?: (.+)$/);
	if (!m) return null;
	const [, type = "", scope, bang = "", description = ""] = m;
	const breakingFooter = body
		.split(/\r?\n/)
		.some((l) => /^BREAKING[ -]CHANGE:/.test(l));
	return {
		type: type.toLowerCase(),
		scope: scope || null,
		breaking: bang === "!" || breakingFooter,
		description,
	};
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Body lines that name a commit by (abbreviated) sha; git's revert line counts as `Reverts:`. */
const TRAILER =
	/^(?:(Supersedes|Reverts|Fixes):\s*|This reverts commit )([0-9a-f]{7,40})\b/gim;

/**
 * Indexes of commits that get no bullet and no version bump.
 * - A `Supersedes:`/`Reverts:` line cancels the named in-range commit, but only while the
 *   canceller itself stays in effect: a revert of a revert, or of a superseding commit,
 *   restores the original.
 * - A non-breaking commit whose `Reverts:`/`Fixes:` lines all name in-range commits folds away:
 *   a revert nets out, a fix joins its feature. One out-of-range target keeps its bullet.
 */
function droppedCommits(
	commits: { sha?: string; subject: string; body: string }[],
): Set<number> {
	const refs = commits.map((c, i) =>
		[...c.body.matchAll(TRAILER)].map(([, kind = "reverts", ref = ""]) => {
			const t = commits.findIndex((o) => o.sha?.startsWith(ref.toLowerCase()));
			return { kind: kind.toLowerCase(), t: t === i ? -1 : t };
		}),
	);
	const memo = new Map<number, boolean>();
	// Sha references only point back in history; the in-progress guard stops a forged cycle.
	const effective = (i: number): boolean => {
		const known = memo.get(i);
		if (known !== undefined) return known;
		memo.set(i, true);
		const cancelled = refs.some(
			(rs, j) =>
				rs.some((r) => r.t === i && r.kind !== "fixes") && effective(j),
		);
		memo.set(i, !cancelled);
		return !cancelled;
	};
	const dropped = new Set<number>();
	for (const [i, c] of commits.entries()) {
		const folds = refs[i]?.filter((r) => r.kind !== "supersedes") ?? [];
		const folded =
			folds.length > 0 &&
			folds.every((r) => r.t >= 0) &&
			!parseCommit(c.subject, c.body)?.breaking;
		if (folded || !effective(i)) dropped.add(i);
	}
	return dropped;
}

/** The semver bump the parsed commits ask for: breaking lifts the major (or the minor before
 * 1.0), a feat lifts the minor, everything else the patch. */
function bumpVersion(
	m: RegExpMatchArray,
	parsed: (ConventionalCommit | null)[],
): string {
	let [x = 0, y = 0, z = 0] = m.slice(1).map(Number);
	if (parsed.some((c) => c?.breaking)) {
		if (x >= 1) {
			x++;
			y = 0;
			z = 0;
		} else {
			y++;
			z = 0;
		}
	} else if (parsed.some((c) => c?.type === "feat")) {
		y++;
		z = 0;
	} else z++;
	return `v${x}.${y}.${z}`;
}

/** The notes heading a commit's bullet lands under: parsed types get their own, the rest Changes. */
function noteSection(c: ConventionalCommit | null): string {
	return c === null
		? "## Changes"
		: c.type === "feat"
			? "## New features"
			: c.type === "fix"
				? "## Bug fixes"
				: "## Changes";
}

/** The bullet text the composer builds for one commit: null when the composer gives it no
 * bullet (an internal type that is not breaking). Shared with the late-commit marks, so the
 * composed bullets and their ` (not reviewed)` marks cannot drift apart. */
function composerBulletText(subject: string, body: string): string | null {
	const c = parseCommit(subject, body);
	if (c !== null && !LISTED[c.type] && !c.breaking) return null;
	let text =
		c === null
			? upperFirst(subject.trim())
			: (c.scope ? `${c.scope}: ` : "") + upperFirst(c.description);
	if (c?.breaking) text = `**Breaking:** ${text}`;
	return text;
}

/** One bullet per listed commit, in commit order; unlisted types only when breaking; dedupe.
 * A commit whose changed files all sit under non-product paths gets no bullet (OTTR-1213),
 * unless it is breaking — breaking items are never dropped. */
function buildNotes(
	commits: { subject: string; body: string; files?: string[] }[],
	parsed: (ConventionalCommit | null)[],
	globs: Bun.Glob[] = [],
): { notes: string; releasable: boolean } {
	const sections: Record<string, string[]> = {
		"## New features": [],
		"## Bug fixes": [],
		"## Changes": [],
	};
	const seen = new Set<string>();
	for (const [i, commit] of commits.entries()) {
		const c = parsed[i] ?? null;
		if (!keepCommitFiles(commit.files, globs, c?.breaking ?? false)) continue;
		const text = composerBulletText(commit.subject, commit.body);
		if (text === null || seen.has(text)) continue;
		seen.add(text);
		const section = noteSection(c);
		const list = sections[section] ?? [];
		list.push(text);
		sections[section] = list;
	}
	const notes = Object.entries(sections)
		.filter(([, bullets]) => bullets.length > 0)
		.map(
			([title, bullets]) =>
				`${title}\n\n${bullets.map((b) => `- ${b}`).join("\n")}`,
		)
		.join("\n\n");
	return { notes, releasable: seen.size > 0 };
}

export function computeRelease(
	from: string | null,
	all: { sha?: string; subject: string; body: string; files?: string[] }[],
	extraNonProductPaths?: string[] | null,
): { version: string; notes: string; releasable: boolean } {
	if (from === null) {
		return {
			version: "v0.1.0",
			notes: "First release.",
			releasable: all.length > 0,
		};
	}
	const m = from.match(SEMVER);
	if (!m) throw new Error(`previous release tag ${from} is not vX.Y.Z`);
	const dropped = droppedCommits(all);
	const commits = all.filter((_, i) => !dropped.has(i));
	const parsed = commits.map((c) => parseCommit(c.subject, c.body));
	const version = bumpVersion(m, parsed);
	const globs = nonProductGlobs(extraNonProductPaths);
	const { notes, releasable } = buildNotes(commits, parsed, globs);
	return { version, notes, releasable };
}

/**
 * The notes a fix-forward patch release carries for `from` (docs/specs/release-fix-forward.md),
 * else null: the newest release card for `from` that never reached done, when no GitHub release
 * exists on the tag. A done card, a GitHub release on the tag (the board's own publish, the
 * post-release step after a good publish, or the operator publishing by hand), or a card still
 * claimed by a running publish keeps the normal "Nothing to release" rule.
 */
export function carriedReleaseNotes(o: {
	tasks: readonly Pick<
		Task,
		| "releaseVersion"
		| "stage"
		| "state"
		| "cancelledAt"
		| "releaseNotes"
		| "createdAt"
	>[];
	from: string;
	/** The repo's latest GitHub release; null when it has none or GitHub is unreachable. */
	latest: { tag: string | null } | null;
}): string | null {
	if (o.latest !== null && o.latest.tag === o.from) return null;
	if (o.tasks.some((t) => t.releaseVersion === o.from && t.stage === "done"))
		return null;
	const failed = o.tasks
		.filter(
			(t) =>
				t.releaseVersion === o.from &&
				t.stage !== "done" &&
				!(
					t.cancelledAt === null &&
					(t.state === "running" || t.state === "preparing")
				),
		)
		.sort((a, b) => b.createdAt - a.createdAt);
	const notes = failed
		.map((t) => t.releaseNotes)
		.find((n) => n !== null && n.trim() !== "");
	return notes ?? null;
}

/** Highest strictly-semantic `vX.Y.Z` tag among lines. */
export function highestTag(lines: string[]): string | null {
	let best: string | null = null;
	let bestN: readonly [number, number, number] = [0, 0, 0];
	for (const line of lines) {
		const tag = line.trim();
		const m = tag.match(SEMVER);
		if (!m) continue;
		const [maj = 0, min = 0, pat = 0] = m.slice(1).map(Number);
		const n: readonly [number, number, number] = [maj, min, pat];
		// Components are unbounded in theory, so compare pairwise, not by a packed number.
		const higher =
			best === null ||
			(n[0] !== bestN[0]
				? n[0] > bestN[0]
				: n[1] !== bestN[1]
					? n[1] > bestN[1]
					: n[2] > bestN[2]);
		if (higher) {
			best = tag;
			bestN = n;
		}
	}
	return best;
}

/** Ceiling for each ghcr.io fetch inside latestImage: slow endpoints must not hold callers. */
const GHCR_FETCH_TIMEOUT_MS = 20_000;

function isTimeout(e: unknown): boolean {
	return (
		e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
	);
}

/** Clear message for a timeout; ms shapes the seconds shown. */
function timeoutText(ms: number): string {
	return `timed out after ${ms / 1000}s`;
}

/** The anonymous pull token of the image; undefined when ghcr answers without one. */
async function ghcrToken(
	image: string,
	timeoutMs: number,
): Promise<string | undefined> {
	const tokenRes = await fetch(
		`https://ghcr.io/token?scope=repository:${image}:pull&service=ghcr.io`,
		{ signal: AbortSignal.timeout(timeoutMs) },
	).catch((e: unknown) => {
		if (isTimeout(e))
			throw new Error(`ghcr token request ${timeoutText(timeoutMs)}`);
		return null;
	});
	// ghcr's token endpoint: { "token": "..." }; anything else means no public pull.
	try {
		const tokenBody = tokenRes?.ok ? await tokenRes.json() : undefined;
		return typeof tokenBody === "object" &&
			tokenBody !== null &&
			"token" in tokenBody &&
			typeof tokenBody.token === "string"
			? tokenBody.token
			: undefined;
	} catch (e: unknown) {
		if (isTimeout(e))
			throw new Error(`ghcr token request ${timeoutText(timeoutMs)}`);
		throw e;
	}
}

/**
 * The image's tag list; an empty list on every "no chip" answer — the 404 of an absent
 * image, the 401/403 of a private one, and any redirect off ghcr.io.
 */
async function ghcrTags(
	image: string,
	token: string,
	timeoutMs: number,
): Promise<string[]> {
	// n=1000: ghcr pages at 100 tags oldest-first, so a bare call loses the newest tags.
	// ponytail: >1000-tag images truncate; follow Link headers if one ever shows up.
	// redirect: "manual": the bearer must never follow a redirect off ghcr.io;
	// a 3xx answer joins 401/403 as "no chip".
	const tagsRes = await fetch(`https://ghcr.io/v2/${image}/tags/list?n=1000`, {
		headers: { authorization: `Bearer ${token}` },
		redirect: "manual",
		signal: AbortSignal.timeout(timeoutMs),
	}).catch((e: unknown) => {
		if (isTimeout(e))
			throw new Error(`ghcr tags request ${timeoutText(timeoutMs)}`);
		return null;
	});
	// 404 without an image, 401/403 for private ones; both mean "no chip".
	if (!tagsRes?.ok) return [];
	try {
		const tagsBody = await tagsRes.json();
		return typeof tagsBody === "object" &&
			tagsBody !== null &&
			"tags" in tagsBody &&
			Array.isArray(tagsBody.tags)
			? tagsBody.tags
			: [];
	} catch (e: unknown) {
		if (isTimeout(e))
			throw new Error(`ghcr tags request ${timeoutText(timeoutMs)}`);
		throw e;
	}
}

/**
 * Latest `vX.Y.Z` tag of the repo's public ghcr.io image (the "owner/name" image, lowercased),
 * with its package page. Anonymous registry pull (the v2 API), so private or absent images
 * come back null. timeoutMs: per-fetch probe ceiling; tests inject a short one.
 */
export async function latestImage(
	repo: string,
	timeoutMs: number = GHCR_FETCH_TIMEOUT_MS,
): Promise<LatestImage | null> {
	const [owner, name] = repo.split("/");
	if (owner === undefined || name === undefined) return null;
	const image = `${owner}/${name}`.toLowerCase();
	const token = await ghcrToken(image, timeoutMs);
	if (token === undefined) return null;
	const tags = await ghcrTags(image, token, timeoutMs);
	const tag = highestTag(tags);
	return tag === null
		? null
		: {
				tag,
				url: `https://github.com/${owner}/${name}/pkgs/container/${name.toLowerCase()}`,
			};
}

/** The repo's latest GitHub release, as the board shows it (GET .../releases/latest). */
export interface LatestGhRelease {
	/** Display name: the release title, else the tag. Never empty. */
	name: string;
	/** The tag the release points at; null when GitHub omits it. */
	tag: string | null;
	/** Web page of the release; null when GitHub omits it. */
	url: string | null;
	/** True when the tag is `vX.Y.Z`, the only format Ottr's release flow speaks. */
	semver: boolean;
}

/** What runGh answers; injectable so tests feed canned `gh api` replies. */
export type GhReply = { code: number; stdout: string; stderr: string };

/**
 * The repo's latest GitHub release via `gh api repos/<repo>/releases/latest` — the same
 * client as the watchers. Total: any failure (gh missing, unauthenticated, network, the
 * 404 of a repo without releases, a malformed reply) returns null and the caller falls
 * back to tags.
 */
export async function latestGhRelease(
	repo: string,
	gh: (args: string[]) => Promise<GhReply> = runGh,
): Promise<LatestGhRelease | null> {
	let r: GhReply;
	try {
		r = await gh(["api", `repos/${repo}/releases/latest`]);
	} catch {
		return null;
	}
	if (r.code !== 0) return null;
	let body: unknown;
	try {
		body = JSON.parse(r.stdout);
	} catch {
		return null;
	}
	if (typeof body !== "object" || body === null) return null;
	const x = body as Record<string, unknown>;
	const tag = typeof x.tag_name === "string" ? x.tag_name.trim() : "";
	const title = typeof x.name === "string" ? x.name.trim() : "";
	if (tag === "" && title === "") return null;
	return {
		name: title === "" ? tag : title,
		tag: tag === "" ? null : tag,
		url:
			typeof x.html_url === "string" && x.html_url !== "" ? x.html_url : null,
		semver: tag !== "" && VERSION_RE.test(tag),
	};
}

// The latest-release probe feeds the chip every scheduler tick and the release dialog;
// one GitHub call per repo per TTL (the image chip's cadence in server.ts).
const LATEST_TTL = 15 * 60_000;
const latestCache = new Map<
	string,
	{ at: number; value: LatestGhRelease | null }
>();

/** Cached latest GitHub release, one probe per repo per TTL; a failed probe seeds null until the next TTL. */
export async function cachedLatestGhRelease(
	repo: string,
): Promise<LatestGhRelease | null> {
	const cached = latestCache.get(repo);
	if (cached !== undefined && Date.now() - cached.at < LATEST_TTL)
		return cached.value;
	// Seed before fetching so a hung probe cannot stack one request per tick.
	latestCache.set(repo, { at: Date.now(), value: null });
	const value = await latestGhRelease(repo);
	latestCache.set(repo, { at: Date.now(), value });
	return value;
}

/** The release chip's fact: the shown release text and the page it links (null = releases/tag link). */
export interface ReleaseChip {
	release: string | null;
	url: string | null;
}

/**
 * The project's latest release for the chip: the repo's latest GitHub release when the
 * project has a GitHub remote and GitHub answers, else the highest `vX.Y.Z` tag merged
 * into the target — the no-GitHub state and the degraded state while GitHub is
 * unreachable. A vX.Y.Z release keeps the tag-text chip; any other release shows its own
 * name and links its page, so a merged vX.Y.Z tag never poses as the current release.
 */
export async function releaseChip(o: {
	/** "owner/name" of the project's GitHub remote; null when it has none. */
	repo: string | null;
	mainPath: string;
	target: string | null;
	latest?: (repo: string) => Promise<LatestGhRelease | null>;
}): Promise<ReleaseChip> {
	if (o.target === null) return { release: null, url: null };
	if (o.repo !== null) {
		const gh = await (o.latest ?? cachedLatestGhRelease)(o.repo);
		if (gh !== null)
			return gh.semver
				? { release: gh.tag, url: null }
				: { release: gh.name, url: gh.url };
	}
	const r = await git(
		["tag", "--list", "v*", "--merged", o.target],
		o.mainPath,
	).catch(() => null);
	return {
		release: r?.code === 0 ? highestTag(r.stdout.split("\n")) : null,
		url: null,
	};
}

/** The task fields includedTasks reads. */
type IncludableTask = Pick<
	Task,
	| "id"
	| "title"
	| "stage"
	| "cancelledAt"
	| "releaseVersion"
	| "doneAt"
	| "commits"
>;

/** Done, not cancelled, not yet in a release, and merged at a known time. */
function isUnreleasedDone(t: IncludableTask): t is IncludableTask & {
	doneAt: number;
} {
	return (
		t.stage === "done" &&
		t.cancelledAt === null &&
		t.releaseVersion === null &&
		t.doneAt !== null
	);
}

/**
 * Done tasks whose work is in the next release: merged after `since` (the last release tag's commit
 * time; 0 before the first release). Cards that moved the target by zero commits (question-only or
 * answer-only tasks) are dropped via the per-task target-commits counter; unmeasured counts keep the
 * task rather than silently hiding it.
 */
export function includedTasks(
	tasks: IncludableTask[],
	since: number,
): { id: string; title: string }[] {
	const done = tasks
		.filter(isUnreleasedDone)
		.sort((a, b) => a.doneAt - b.doneAt);
	// The last task merged before `since` saw the target at count(from), so its counter is the
	// delta baseline; from there each task's delta is its own work (merges are serialized).
	let prev: number = done.filter((t) => t.doneAt <= since).at(-1)?.commits ?? 0;
	const out: { id: string; title: string }[] = [];
	for (const t of done) {
		if (t.doneAt <= since) continue;
		if (t.commits === null || t.commits > prev)
			out.push({ id: t.id, title: t.title });
		if (t.commits !== null) prev = t.commits;
	}
	return out;
}

async function hasOrigin(mainPath: string): Promise<boolean> {
	const r = await git(["remote"], mainPath);
	return r.stdout.split("\n").includes("origin");
}

/** Why Create release can't start now, else null. Pure release policy over one project's task
 * list; `releaseCommand` is the project setting of the same name. */
export function releaseBlocked(
	tasks: readonly (ReviewTask & Pick<Task, "state">)[],
	releaseCommand: string | null,
): string | null {
	// One review at a time: a release runs the same review the Review button starts.
	const review = reviewBlocked(tasks);
	if (review !== null) return review;
	const live = tasks.filter((t) => t.cancelledAt === null);
	// A release command fast-forwards main from the reviewed commit: a merge landing meanwhile would break it.
	if (
		releaseCommand !== null &&
		live.some(
			(t) =>
				t.stage === "merging" &&
				(t.state === "running" || t.state === "preparing"),
		)
	) {
		return "A merge is running. Start the release when it is done.";
	}
	return null;
}

/** The commit the release reads at, and why it is not on the target, else null. */
async function resolveSha(
	mainPath: string,
	target: string,
	wanted: string,
): Promise<{ sha: string; blocked: string | null }> {
	const v = await git(
		["rev-parse", "--verify", "--quiet", `${wanted}^{commit}`],
		mainPath,
	);
	if (v.code !== 0)
		return {
			sha: wanted,
			blocked: `Commit ${wanted.slice(0, 7)} is not on ${target}.`,
		};
	const sha = v.stdout.trim();
	const anc = await git(["merge-base", "--is-ancestor", sha, target], mainPath);
	return {
		sha,
		blocked:
			anc.code !== 0 ? `Commit ${sha.slice(0, 7)} is not on ${target}.` : null,
	};
}

/** The commits the release notes cover: count placeholders before the first release, full
 * bodies plus changed files since `from` after it (the files feed the non-product path
 * filter, OTTR-1213). */
async function collectCommits(
	mainPath: string,
	from: string | null,
	sha: string,
): Promise<
	{ sha?: string; subject: string; body: string; files?: string[] }[]
> {
	if (from === null) {
		const count = await git(
			["rev-list", "--count", "--no-merges", sha],
			mainPath,
		);
		// First release: only the count is needed (notes are fixed), so don't read every body.
		return Array.from({ length: Number(count.stdout.trim()) || 0 }, () => ({
			subject: "",
			body: "",
		}));
	}
	// The format's leading NUL splits the records; `-z` keeps file names as raw bytes
	// (never C-quoted), so `landing/é.html` still matches a landing glob. With -z each
	// record is `<sha>\x1f<subject>\x1f<body>\x1e` followed by `\0\n` and the changed
	// files as NUL-terminated tokens, so a body that quotes or holds newlines cannot
	// shift the fields.
	const log = await git(
		[
			"log",
			"--no-merges",
			"--format=%x00%H%x1f%s%x1f%b%x1e",
			"--name-only",
			"-z",
			`${from}..${sha}`,
		],
		mainPath,
	);
	let current: {
		sha: string;
		subject: string;
		body: string;
		files: string[];
	} | null = null;
	const out: {
		sha: string;
		subject: string;
		body: string;
		files: string[];
	}[] = [];
	let afterFormat = false;
	for (const token of log.stdout.split("\x00")) {
		const metaEnd = token.indexOf("\x1e");
		if (metaEnd >= 0) {
			const [hash = "", subject = "", body = ""] = token
				.slice(0, metaEnd)
				.split("\x1f");
			current = { sha: hash, subject, body, files: [] };
			out.push(current);
			afterFormat = true;
			continue;
		}
		if (current === null) continue;
		if (afterFormat) {
			// The `\n` git emits between the format record and the file list glues to
			// the first file token; strip it before the name is stored.
			afterFormat = false;
			if (token.startsWith("\n")) {
				const first = token.slice(1);
				if (first !== "") current.files.push(first);
				continue;
			}
		}
		if (token !== "") current.files.push(token);
	}
	return out;
}

export async function planRelease(o: {
	mainPath: string;
	target: string;
	sha: string;
	/** The server-pinned origin URL (docs/specs/pinned-origin-url.md); null skips the fetch. */
	originUrl: string | null;
	/** The project's non-product path patterns (besides the defaults); non-breaking commits
	 * that touch only such paths get no notes bullet (OTTR-1213). */
	nonProductPaths?: string[] | null;
	/** Fix-forward carry (docs/specs/release-fix-forward.md): called when the range since
	 * `from` has no releasable commit and `from` exists. A non-null answer plans the patch
	 * version with the carried notes verbatim; null keeps "Nothing to release". */
	carryNotes?: (from: string) => Promise<string | null>;
}): Promise<Omit<ReleasePlan, "tasks">> {
	// R5-1: the fetch names the pinned origin URL, never the remote name a work turn can
	// re-point. No pin (or a refused one): skip — the plan reads the tags already fetched,
	// the same degraded state as a failed fetch.
	if (
		o.originUrl !== null &&
		(await hasOrigin(o.mainPath)) &&
		(await checkPinnedRemote(o.mainPath, o.originUrl)) === null
	)
		await git(["fetch", "--tags", o.originUrl], o.mainPath);
	const { sha, blocked: offTarget } = await resolveSha(
		o.mainPath,
		o.target,
		o.sha,
	);
	const tags = await git(["tag", "--list", "v*", "--merged", sha], o.mainPath);
	const from = highestTag(tags.stdout.split("\n"));
	const commits = await collectCommits(o.mainPath, from, sha);
	const {
		version,
		notes: computed,
		releasable,
	} = computeRelease(from, commits, o.nonProductPaths);
	// Fix-forward: a failed release's tag with no releasable commit after it still plans,
	// carrying the failed release's notes verbatim under their sections. A releasable
	// range never consults the carry, so a normal release plans exactly as before.
	let notes = computed;
	let carried = false;
	if (!releasable && from !== null && o.carryNotes !== undefined) {
		const carriedNotes = await o.carryNotes(from);
		if (carriedNotes !== null && carriedNotes.trim() !== "") {
			notes = carriedNotes;
			carried = true;
		}
	}
	let blocked = offTarget;
	if (blocked === null) {
		if (!releasable && !carried)
			blocked =
				from === null
					? "Nothing to release."
					: `Nothing to release since ${from}.`;
		else if (
			(
				await git(
					["rev-parse", "--verify", "--quiet", `refs/tags/${version}`],
					o.mainPath,
				)
			).code === 0
		) {
			blocked = `Tag ${version} already exists.`;
		}
	}
	return { sha, from, version, notes, commits: commits.length, blocked };
}

/**
 * The composer's notes for the full range since the previous release up to `sha`
 * (docs/specs/release-notes-compose-at-publish.md): `from` is the highest `vX.Y.Z` tag merged
 * into `sha`, the tag `version` excluded, so a publish retry does not read its own tag. Null
 * when no previous tag exists (the first release keeps "First release.") or git fails.
 */
export async function composeRangeNotes(o: {
	mainPath: string;
	sha: string;
	version: string;
	nonProductPaths?: string[] | null;
}): Promise<{ notes: string; releasable: boolean } | null> {
	const tags = await git(
		["tag", "--list", "v*", "--merged", o.sha],
		o.mainPath,
	);
	if (tags.code !== 0) return null;
	const from = highestTag(
		tags.stdout.split("\n").filter((t) => t.trim() !== o.version),
	);
	if (from === null) return null;
	const commits = await collectCommits(o.mainPath, from, o.sha);
	const { notes, releasable } = computeRelease(
		from,
		commits,
		o.nonProductPaths,
	);
	return { notes, releasable };
}

const GH_MISSING =
	"GitHub CLI (gh) not found: install it and run gh auth login";

/** "owner/name" from a GitHub HTTPS remote URL; null when it does not match. */
export function ownerRepo(url: string): string | null {
	return (
		url
			.match(/\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
			?.slice(1)
			.join("/") ?? null
	);
}
export async function runGh(
	args: string[],
	// gh talks to the GitHub API; a hung call must not pin a card for good. 2 min covers the
	// release create/view calls; app.ts's repo create passes its own ceiling if it needs more.
	timeoutMs = 2 * 60_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return spawnGh(args, timeoutMs, {
		...process.env,
		...ghEnvFor(githubHost(), process.env.GH_TOKEN),
	});
}

async function spawnGh(
	args: string[],
	timeoutMs: number,
	env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		return await spawnPiped(["gh", ...args], undefined, timeoutMs, env);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(GH_MISSING);
		throw e;
	}
}

/** gh runner bound to one token: ghEnvFor puts GH_TOKEN in the gh process env (GH_ENTERPRISE_TOKEN plus GH_HOST off the default host), and the output is redacted. */
function tokenGh(token: string): typeof runGh {
	return async (args, timeoutMs = 2 * 60_000) => {
		const r = await spawnGh(args, timeoutMs, {
			...process.env,
			...ghEnvFor(githubHost(), token),
		});
		return {
			...r,
			stdout: redact(r.stdout, [token]),
			stderr: redact(r.stderr, [token]),
		};
	};
}

/** Hosted gh's config dir: empty and private to this process, made on first use. */
let hostedGhConfigDir: string | null = null;

/**
 * Hosted mode's gh for one project (docs/specs/hosted-mode.md section 6): it authenticates
 * with the token the control plane minted for the project that owns cwd and its remote,
 * never the board's GH_TOKEN and never a credential gh stored (hosts.yml, keyring): gh runs
 * with an empty GH_CONFIG_DIR. No token: gh runs without any. The token never leaves raw.
 */
export async function hostedGh(
	cwd: string,
	remote: string | null,
): Promise<typeof runGh> {
	const auth = hostedGitAuth();
	return async (args, timeoutMs = 2 * 60_000) => {
		const token =
			auth === null || remote === null ? null : await auth.ghToken(cwd, remote);
		const env: Record<string, string | undefined> = { ...process.env };
		for (const k of [
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"GH_ENTERPRISE_TOKEN",
			"GITHUB_ENTERPRISE_TOKEN",
		])
			delete env[k];
		hostedGhConfigDir ??= mkdtempSync(join(tmpdir(), "ottr-hosted-gh-"));
		env.GH_CONFIG_DIR = hostedGhConfigDir;
		const r = await spawnGh(args, timeoutMs, {
			...env,
			...ghEnvFor(githubHost(), token ?? undefined),
		});
		if (token === null) return r;
		return {
			...r,
			stdout: redact(r.stdout, [token]),
			stderr: redact(r.stderr, [token]),
		};
	};
}

/** One late commit with its full message body, the shape `lateNotes` groups into notes sections. */
export interface LateCommitInfo extends LateCommit {
	body: string;
}

/** The delta review's round bound (docs/specs/release-delta-review.md): queued delta rounds
 * a release card may run before the gate parks it for the operator. */
export const MAX_DELTA_ROUNDS = 3;

/** The interrupted round's retry bound (docs/specs/release-delta-review.md "The
 * interrupted round"): retries one queued round may spend after its initial attempt,
 * shared by valid gate-wait resumes and operator reply retries. Past the bound the board
 * stops retrying and leaves the decision to the operator; a new round still counts
 * against MAX_DELTA_ROUNDS. */
export const MAX_DELTA_RETRIES = 2;

/** One interrupted delta round's resume verdict, computed at the settle over the round's
 * record (the last turn's board-authored delta input plus the card's queue-time state).
 * "retry" carries the frozen input and the stamped count; "spent" carries the park
 * reason for a past-bound auto-resume and the frozen input a gate-slot wait still
 * re-sends (a wait is no stop, OTTR-1491); null leaves every rule at today's behavior. */
export type DeltaRetry =
	| { kind: "retry"; input: string; deltaRetries: number }
	| { kind: "spent"; input: string; reason: string };

/** The card-log/reason prefix for a past-bound interrupted round. Single producer. */
const DELTA_RETRIES_SPENT_PREFIX = "The delta review round stopped";

/** The park reason for an interrupted round whose retry bound is spent: the board stops
 * retrying; the operator's escapes are the plain reply (the settle's gate re-decides) or
 * a new round from the drawer, which counts against the round bound. */
export function deltaRetriesSpentReason(
	base: string,
	head: string,
	retries: number,
): string {
	return `${DELTA_RETRIES_SPENT_PREFIX} ${retries} time(s) after its last resume and its retry bound (${MAX_DELTA_RETRIES}) is spent. The frozen range \`${base}..${head}\` is still unreviewed. Reply to let the release gate decide again, or start a new delta review from the drawer.`;
}

/** The frozen range a board-authored delta input names, read from the input's delta
 * mutation gate command (`bun run test:mutation:delta <base> <head>`). The input is
 * board-authored state (inputBy "supervisor"), so the parse reads the queue write's own
 * text and no agent reply can forge it; null when the text carries no command. */
export function deltaRangeFromInput(
	input: string,
): { base: string; head: string } | null {
	const m =
		/test:mutation:delta ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64})/.exec(
			input,
		);
	if (m === null) return null;
	return { base: m[1]!, head: m[2]! };
}

/** The interrupted round's verdict over one board-authored delta input and the card's
 * delta record (docs/specs/release-delta-review.md "The interrupted round"), shared by
 * the settle's deltaRoundRetry (the run's delivered input) and the supervisor's resume
 * pass (the record's frozen input, OTTR-1452), so both validate the same record the
 * same way. Null when the card holds no round or the text names another round's range;
 * "spent" carries the bound park reason; "retry" carries the frozen input and the
 * stamped count. */
export function deltaRetryVerdict(
	text: string,
	task: {
		releaseVersion: string | null;
		base: string | null;
		deltaReviewHead: string | null;
		deltaRetries: number;
	},
): DeltaRetry | null {
	if (
		task.releaseVersion === null ||
		task.base === null ||
		task.deltaReviewHead === null
	)
		return null;
	const range = deltaRangeFromInput(text);
	if (
		range === null ||
		range.base !== task.base ||
		range.head !== task.deltaReviewHead
	)
		return null;
	return task.deltaRetries >= MAX_DELTA_RETRIES
		? {
				kind: "spent",
				input: text,
				reason: deltaRetriesSpentReason(
					task.base,
					task.deltaReviewHead,
					task.deltaRetries,
				),
			}
		: {
				kind: "retry",
				input: text,
				deltaRetries: task.deltaRetries + 1,
			};
}

/** The automatic delta start rule (docs/specs/release-delta-review.md): true when the
 * late range is exactly the done finding cards' merge commits — the range holds one
 * commit per finding card whose merge landed inside the range, each at its recorded
 * merge head, in done order, and nothing else. The drawer's positional marks cannot
 * prove provenance (an outside push inside a finding's segment carries the same mark),
 * so the automatic rule needs the exact shape; a finding card whose integration added
 * several commits makes the rule false and the operator starts the delta instead.
 * `marked` is lateCommits' newest-first order; `mergeHeads` is the done-order finding
 * heads already filtered to those inside the range. */
export function lateRangeFromFindings(
	marked: readonly LateCommitInfo[],
	mergeHeads: readonly string[],
): boolean {
	if (marked.length === 0) return false;
	if (mergeHeads.length < marked.length) return false;
	const oldest = [...marked].reverse();
	let at = 0;
	for (const sha of mergeHeads) {
		if (oldest[at]?.sha !== sha) return false;
		at += 1;
	}
	return at === oldest.length;
}

/**
 * Commits in `reviewed..sha` (the range publishRelease tags), newest first; null when git fails.
 * Marking: the findings' mergeHeads, in done order, anchor the range — commits after the previous
 * anchor (the reviewed commit for the first segment) up to and including a finding head are that
 * finding's merge (reviewed: true); commits before the first anchor or between segments are not.
 */
export async function lateCommits(
	mainPath: string,
	reviewed: string,
	sha: string,
	findings: readonly string[],
): Promise<LateCommitInfo[] | null> {
	const log = await git(
		["log", "--format=%H%x1f%s%x1f%b%x1e", `${reviewed}..${sha}`],
		mainPath,
	);
	if (log.code !== 0) return null;
	const all = log.stdout
		.split("\x1e")
		.filter((rec) => rec.trim() !== "")
		.map((rec) => {
			const [sha = "", subject = "", body = ""] = rec.trimStart().split("\x1f");
			return { sha, subject, body };
		});
	// Newest first from git; walk from the tip back to each anchor, so every commit after the
	// previous anchor and up to (and including) the finding head lands in that finding's segment.
	const anchors = new Set([reviewed, ...findings]);
	let marked = false;
	const out: LateCommitInfo[] = [];
	for (const c of all) {
		if (!marked && anchors.has(c.sha) && c.sha !== reviewed) marked = true;
		out.push({ ...c, reviewed: marked });
	}
	return out;
}

/**
 * The kept-notes path: groups the late commits under the composer's headings (`## New features`,
 * `## Bug fixes`, `## Changes`) and merges each group at the end of the same-name section of the
 * notes, or appends it as a new section. Internal types get no bullet unless breaking; a bullet
 * keeps the raw subject and the ` (not reviewed)` mark.
 */
export function lateNotes(notes: string, marked: LateCommitInfo[]): string {
	const dropped = droppedCommits(marked);
	const sections = new Map<string, string[]>();
	for (const [i, c] of marked.entries()) {
		if (dropped.has(i)) continue;
		const parsed = parseCommit(c.subject, c.body);
		if (parsed !== null && !LISTED[parsed.type] && !parsed.breaking) continue;
		const head = noteSection(parsed);
		const list = sections.get(head) ?? [];
		list.push(`- ${c.subject}${c.reviewed ? "" : " (not reviewed)"}`);
		sections.set(head, list);
	}
	if (sections.size === 0) return notes;
	const lines = notes.trim() === "" ? [] : notes.trim().split("\n");
	for (const [head, bullets] of sections) {
		const at = lines.findIndex((l) => l.trim() === head);
		if (at < 0) {
			if (lines.length > 0) lines.push("");
			lines.push(head, "", ...bullets);
			continue;
		}
		const next = lines.findIndex((l, j) => j > at && l.startsWith("## "));
		let end = next < 0 ? lines.length : next;
		while (end > at + 1 && lines[end - 1]?.trim() === "") end--;
		lines.splice(end, 0, ...(end === at + 1 ? ["", ...bullets] : bullets));
	}
	return lines.join("\n");
}

/** Appends ` (not reviewed)` to the composed bullet of every commit in `marked` that no
 * review covered (`reviewed: false`) — docs/specs/late-commits-in-release-approval.md keeps
 * the label visible in the board's own composition too. The bullet text comes from the same
 * derivation the composer uses; a commit the composer gives no bullet (an internal type,
 * non-product paths) finds no line and takes no mark. */
function markUnreviewed(
	notes: string,
	marked: readonly LateCommitInfo[],
): string {
	const texts = new Set(
		marked
			.filter((c) => !c.reviewed)
			.map((c) => composerBulletText(c.subject, c.body))
			.filter((t) => t !== null),
	);
	if (texts.size === 0) return notes;
	const lines = notes.split("\n");
	for (const [i, line] of lines.entries()) {
		if (!line.startsWith("- ") || !texts.has(line.slice(2))) continue;
		lines[i] = `${line} (not reviewed)`;
	}
	return lines.join("\n");
}

/** Lines only in `kept` as `- <line>`, then lines only in `composed` as `+ <line>`, in order;
 * blank lines skipped; null when no line differs. */
function lineDiff(kept: string, composed: string): string | null {
	const a = kept.split("\n").filter((l) => l.trim() !== "");
	const b = composed.split("\n").filter((l) => l.trim() !== "");
	const inA = new Set(a);
	const inB = new Set(b);
	const out = [
		...a.filter((l) => !inB.has(l)).map((l) => `- ${l}`),
		...b.filter((l) => !inA.has(l)).map((l) => `+ ${l}`),
	];
	return out.length > 0 ? out.join("\n") : null;
}

/**
 * The notes for the range up to `sha` (docs/specs/release-notes-compose-at-publish.md). `notes`
 * are the stored notes of the range up to `reviewed`; `marked` are the late commits
 * `reviewed..sha`. Stored notes that equal the composer's notes of the range up to `reviewed`
 * are the board's own: the answer is the composition of the full range up to `sha`, with the
 * ` (not reviewed)` mark on the bullets of the marked commits no review covered. Any other
 * stored notes (an operator edit, a model summary, carried or first-release notes), or a full
 * range without a releasable composition (git failed), stay with the late commits merged in by
 * `lateNotes`; `diff` then holds the line diff to that marked composition of the full range, or
 * null when they agree or no releasable composition exists. `rangeReviewed` covers the whole
 * `reviewed..sha` range: the settle's settled delta round just reviewed it
 * (docs/specs/release-delta-review.md), so no commit in it takes the mark.
 */
export async function releaseNotesFor(o: {
	mainPath: string;
	reviewed: string;
	sha: string;
	version: string;
	notes: string;
	marked: LateCommitInfo[];
	/** The whole `reviewed..sha` range is proven coverage (the settled delta round). */
	rangeReviewed?: boolean;
	nonProductPaths?: string[] | null;
}): Promise<{ notes: string; diff: string | null }> {
	const marked =
		o.rangeReviewed === true
			? o.marked.map((c) => ({ ...c, reviewed: true }))
			: o.marked;
	const range = {
		mainPath: o.mainPath,
		version: o.version,
		nonProductPaths: o.nonProductPaths,
	};
	const stored = await composeRangeNotes({ ...range, sha: o.reviewed });
	const full = await composeRangeNotes({ ...range, sha: o.sha });
	if (
		full?.releasable === true &&
		stored?.releasable === true &&
		stored.notes.trim() === o.notes.trim()
	)
		return { notes: markUnreviewed(full.notes, marked), diff: null };
	const kept = lateNotes(o.notes, marked);
	const diff =
		full?.releasable === true
			? lineDiff(kept, markUnreviewed(full.notes, marked))
			: null;
	return { notes: kept, diff };
}

/** Creates the release tag, or verifies it already sits at `sha`; returns the progress part. */
async function tagReleasePart(
	o: {
		mainPath: string;
		version: string;
		sha: string;
		archReview?: { delta: number } | null;
	},
	marked: LateCommitInfo[],
): Promise<string> {
	// Every step is idempotent so a failed publish can be retried by replying to the release card.
	const cur = await git(
		["rev-parse", "--verify", "--quiet", `refs/tags/${o.version}^{commit}`],
		o.mainPath,
	);
	if (cur.code === 0) {
		const at = cur.stdout.trim();
		if (at !== o.sha)
			throw new Error(
				`tag ${o.version} already exists at ${at.slice(0, 7)}, not ${o.sha.slice(0, 7)}`,
			);
		return `tag ${o.version} already at ${o.sha.slice(0, 7)}`;
	}
	const message = o.archReview
		? `${o.version}\n\narch-review: ${o.archReview.delta}`
		: o.version;
	const t = await git(
		["tag", "-a", o.version, "-m", message, o.sha],
		o.mainPath,
	);
	if (t.code !== 0)
		throw new Error(`git tag ${o.version} failed: ${t.stderr.trim()}`);
	return `tagged ${o.version} at ${o.sha.slice(0, 7)}${marked.length > 0 ? ` (late fixes: ${marked.length})` : ""}`;
}

/** The base for the release tag's LFS scan (OTTR-1058): the target's tracking tip when
 * it is an ancestor of the tag — the release's normal state, the tag riding the target
 * tip the merge push already landed — so the scan covers only what the tag adds. A tag
 * on a commit origin does not hold, or a missing tracking ref, returns null (the whole
 * history; the pointer size pre-pass bounds the read). */
async function releaseLfsBase(
	mainPath: string,
	target: string | null,
	tagSha: string,
): Promise<string | null> {
	if (target === null) return null;
	const tracking = target.startsWith("origin/")
		? `refs/remotes/${target}`
		: `refs/remotes/origin/${target}`;
	const tip = await git(
		["rev-parse", "--verify", "--quiet", `${tracking}^{commit}`],
		mainPath,
	);
	if (tip.code !== 0) return null;
	const anc = await git(
		["merge-base", "--is-ancestor", tip.stdout.trim(), tagSha],
		mainPath,
	);
	return anc.code === 0 ? tip.stdout.trim() : null;
}

/** Pushes the tag to the pinned origin when the repo has one; "pushed" as the progress part. */
async function pushReleaseTag(o: {
	mainPath: string;
	originUrl: string | null;
	version: string;
	/** The resolved target (`origin/<branch>`), when known: its tracking tip is the tag
	 * scan's base. Absent, the scan covers the whole history (size-bounded). */
	target?: string;
	identity?: ReleaseIdentity;
}): Promise<string> {
	if (!(await hasOrigin(o.mainPath))) return "";
	// R5-1: the push names the pinned origin URL, never the remote name a work turn can
	// re-point (the named repo's hooks would run here). No pin: fail loudly, never skip.
	if (o.originUrl === null)
		throw new Error(
			"the origin URL is not pinned; restart the board so the server pins it, then run the release again",
		);
	const guard = await checkPinnedRemote(o.mainPath, o.originUrl);
	if (guard !== null) throw new Error(guard);
	// With an identity the push authenticates exactly as it: the scoped helper env, not the
	// resolver's ambient credentials. Null (ssh, another host, a rejected token): keep the
	// resolver env — the origin's own credentials, never the GitHub token elsewhere.
	const auth =
		o.identity === undefined
			? undefined
			: (releasePushAuth(o.identity.token, o.originUrl) ?? undefined);
	// The tag's LFS objects go first (OTTR-1058): the tag normally rides a tip origin
	// already holds, and the scan then covers only what the tag adds (a release of a
	// large repo never reads its whole history's blobs). A tag on a commit origin does
	// not hold, or a missing tracking ref, falls back to the full history — bounded by
	// the pointer size pre-pass. The upload shares the push's scoped credentials.
	const tagSha = await git(
		["rev-parse", "--verify", "--quiet", `refs/tags/${o.version}`],
		o.mainPath,
	);
	if (tagSha.code === 0) {
		const lfs = await pushLfsObjects(
			o.mainPath,
			o.originUrl,
			o.version,
			tagSha.stdout.trim(),
			await releaseLfsBase(o.mainPath, o.target ?? null, tagSha.stdout.trim()),
			auth,
		);
		if (lfs !== null)
			throw new Error(`git lfs push ${o.version} failed: ${lfs.error}`);
	}
	const p = await git(
		["push", o.originUrl, `refs/tags/${o.version}`],
		o.mainPath,
		undefined,
		auth,
	);
	if (p.code !== 0)
		throw new Error(`git push ${o.version} failed: ${p.stderr.trim()}`);
	return "pushed";
}

/** Creates the GitHub release, or reports it exists; the release page as the progress part. */
async function ghReleasePart(
	o: { github: string | null; version: string; notes: string },
	gh: (args: string[]) => Promise<GhReply>,
): Promise<string> {
	if (o.github === null) return "";
	const repo = ownerRepo(o.github);
	if (repo === null)
		throw new Error(`cannot read owner/name from GitHub remote ${o.github}`);
	if ((await gh(["release", "view", o.version, "--repo", repo])).code === 0)
		return `GitHub release ${o.version} already exists`;
	const c = await gh([
		"release",
		"create",
		o.version,
		"--repo",
		repo,
		"--title",
		o.version,
		"--notes",
		o.notes,
		"--verify-tag",
	]);
	if (c.code !== 0)
		throw new Error(
			`gh release create ${o.version} failed: ${c.stderr.trim()}`,
		);
	return `GitHub release ${githubHost().webBase}/${repo}/releases/tag/${o.version}`;
}

/** The identity a release runs as: one token and the name the logs show. */
export interface ReleaseIdentity {
	token: string;
	label: string;
}

/**
 * Credential env for the release tag push: gitAuthEnv scoped to the identity's one token,
 * no ambient helpers, so the push authenticates exactly as the release identity and a
 * planted helper cannot shadow it. The token rides in OTTR_GIT_TOKEN_0 and the helper
 * reads it from env — never in the URL. The helper answers only its own scheme and host,
 * and ssh never consults one, so the token serves an https origin on the configured
 * GitHub host only: anything else (ssh, a local path, another host — a helper there
 * would hand the GitHub token to the wrong server) returns null, and the push keeps
 * the resolver's own credentials for that origin.
 */
export function releasePushAuth(
	token: string,
	url: string,
): Record<string, string> | null {
	if (!hostMatcher(githubHost().host).test(url)) return null;
	const u = parseGitUrl(url);
	if ("error" in u || u.scheme !== "https") return null;
	const t = parseGitToken({ host: u.host, token });
	if ("error" in t) return null;
	return gitAuthEnv({ tokens: [t], key: null, knownHosts: "" });
}

export async function publishRelease(o: {
	mainPath: string;
	/** The commit the review saw. */
	reviewed: string;
	/** The commit to tag: the target's head, which must contain `reviewed`. */
	sha: string;
	version: string;
	notes: string;
	/** Ordered mergeHeads of the review's finding cards: the anchors that mark which late commits are review fixes. */
	findings?: string[];
	github: string | null;
	archReview?: { delta: number } | null;
	/** The server-pinned origin URL (docs/specs/pinned-origin-url.md); null fails the push. */
	originUrl: string | null;
	/** The resolved target (`origin/<branch>`), when known: its tracking tip is the tag
	 * scan's base, so the scan covers only what the tag adds. Absent, the scan covers the
	 * whole history, bounded by the pointer size pre-pass. */
	target?: string;
	/** gh runner for the release calls; hosted mode passes hostedGh's project-scoped client. */
	gh?: typeof runGh;
	/** The token the release runs as: GH_TOKEN in the gh process env and the tag push's credential helper; unset keeps runGh and the resolver env. */
	releaseToken?: ReleaseIdentity;
	/** Read-only run: no tag, no push, no gh call; the returned line names every step and the identity. */
	dryRun?: boolean;
	/** The project's non-product path patterns; the full-range composition applies them. */
	nonProductPaths?: string[] | null;
	/** Receives the line diff when the stored notes stay and the full-range composition differs. */
	log?: (line: string) => void | Promise<void>;
}): Promise<string> {
	const gh =
		o.gh ??
		(o.releaseToken !== undefined ? tokenGh(o.releaseToken.token) : runGh);
	// The release waits for its review's fixes, and the merge hold keeps every other card off the
	// target, so the commits after `reviewed` are those fixes: the tag holds them, the notes list
	// them. The findings' mergeHeads anchor the attribution; a commit pushed outside the board
	// before the first finding's merge sits in its segment (ponytail; later segments are exact).
	const anc = await git(
		["merge-base", "--is-ancestor", o.reviewed, o.sha],
		o.mainPath,
	);
	if (anc.code !== 0)
		throw new Error(
			`${o.sha.slice(0, 7)} does not contain the reviewed commit ${o.reviewed.slice(0, 7)}`,
		);
	const marked = await lateCommits(
		o.mainPath,
		o.reviewed,
		o.sha,
		o.findings ?? [],
	);
	if (marked === null) throw new Error("git log for the late fixes failed");
	if (o.dryRun === true) return dryRunLine(o, marked);
	// The board's own notes are composed again over the full range; edited notes stay with the
	// late commits merged in (docs/specs/release-notes-compose-at-publish.md).
	const { notes, diff } = await releaseNotesFor({
		mainPath: o.mainPath,
		reviewed: o.reviewed,
		sha: o.sha,
		version: o.version,
		notes: o.notes,
		marked,
		nonProductPaths: o.nonProductPaths,
	});
	if (diff !== null)
		await o.log?.(
			`release notes keep the stored text; the composed notes of the full range differ:\n${diff}`,
		);
	const parts: string[] = [];
	const tagged = await tagReleasePart(o, marked);
	parts.push(tagged);
	const pushed = await pushReleaseTag({ ...o, identity: o.releaseToken });
	if (pushed !== "") parts.push(pushed);
	const released = await ghReleasePart({ ...o, notes }, gh);
	if (released !== "") parts.push(released);
	return parts.join(", ");
}

/** The dry-run line: local git reads only — no tag, no push, no gh call — every would-be step and the identity named. */
async function dryRunLine(
	o: {
		mainPath: string;
		version: string;
		sha: string;
		originUrl: string | null;
		github: string | null;
		releaseToken?: ReleaseIdentity;
		gh?: typeof runGh;
	},
	marked: LateCommitInfo[],
): Promise<string> {
	const label =
		o.releaseToken?.label ??
		(o.gh !== undefined
			? "the project's hosted credentials"
			: "the GH_TOKEN user token");
	const parts: string[] = [];
	// Same read tagReleasePart runs: an existing tag at another commit is refused here too.
	const cur = await git(
		["rev-parse", "--verify", "--quiet", `refs/tags/${o.version}^{commit}`],
		o.mainPath,
	);
	if (cur.code === 0) {
		const at = cur.stdout.trim();
		if (at !== o.sha)
			throw new Error(
				`tag ${o.version} already exists at ${at.slice(0, 7)}, not ${o.sha.slice(0, 7)}`,
			);
		parts.push(`dry run: tag ${o.version} already at ${o.sha.slice(0, 7)}`);
	} else {
		parts.push(
			`dry run: would tag ${o.version} at ${o.sha.slice(0, 7)}${marked.length > 0 ? ` (late fixes: ${marked.length})` : ""}`,
		);
	}
	if (await hasOrigin(o.mainPath)) {
		if (o.originUrl === null)
			throw new Error(
				"the origin URL is not pinned; restart the board so the server pins it, then run the release again",
			);
		// The push part names the identity the push really uses: the release token serves
		// an https origin on the configured GitHub host only; ssh origins, other hosts and
		// a missing token keep the origin's own resolved credentials. Same check the live
		// pushReleaseTag runs, so the dry run cannot promise an identity the push drops.
		const pushToken = o.releaseToken?.token ?? process.env.GH_TOKEN;
		parts.push(
			pushToken !== undefined &&
				releasePushAuth(pushToken, o.originUrl) !== null
				? `would push the tag to origin as ${label}`
				: "would push the tag to origin with the origin's own credentials",
		);
	}
	if (o.github !== null) {
		const repo = ownerRepo(o.github);
		if (repo === null)
			throw new Error(`cannot read owner/name from GitHub remote ${o.github}`);
		parts.push(`would create the GitHub release ${o.version} as ${label}`);
	}
	return parts.join(", ");
}

/** Names the release command's env always keeps from the server env. The two PG names are the
 * safe database env every board child keeps (the test URL and the require-tests flag); the
 * production OTTR_DATABASE_URL never passes (childDatabaseEnv strips it after the merge). */
export const RELEASE_ENV_BASE = [
	"PATH",
	"HOME",
	"LANG",
	"TERM",
	"OTTR_TEST_PG_URL",
	"OTTR_REQUIRE_PG_TESTS",
] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parses the releaseEnv setting: whitespace-separated env var names, deduped in first-occurrence
 * order; null and empty mean no extra names. Invalid names throw — the settings route validates
 * with this same parser. */
export function releaseEnvNames(value: string | null): string[] {
	if (value === null) return [];
	const names: string[] = [];
	for (const name of value.split(/\s+/)) {
		if (name === "") continue;
		if (!ENV_NAME.test(name))
			throw new Error(`releaseEnv holds an invalid env var name: ${name}`);
		if (!names.includes(name)) names.push(name);
	}
	return names;
}

/** Splits the command on spaces; double quotes group a part that holds spaces. No shell, no escapes. */
function releaseArgv(command: string): string[] {
	const argv = (command.match(/"[^"]*"|[^\s"]+/g) ?? []).map((a) =>
		a.startsWith('"') ? a.slice(1, -1) : a,
	);
	if (argv.length === 0) throw new Error("the release command is empty");
	return argv;
}

/** The release command's child env: the command's git names its repos with path arguments,
 * so the ambient repo-relocating vars are stripped (OTTR-1162). Exported for the strip test.
 * The base env holds PATH, HOME, LANG, TERM and the safe PG env, plus the operator's
 * releaseEnv allowlist (names only — values always come from the server env at spawn
 * time), so no setting value and no other server env var reaches the command. When the
 * caller passes repoPaths, the env pins safe.directory for exactly those paths
 * (OTTR-1404: the command's git runs as the server uid against worktrees a turn uid
 * owns, and git refuses a foreign-owned repository). */
export function releaseEnv(o: {
	sha: string;
	version: string;
	/** Optional: the post-release command runs after publish, with no notes file. */
	notesFile?: string;
	archReview?: { delta: number } | null;
	allowEnv?: string | null;
	/** The repos the command's git must trust: the worktree the command runs in and
	 * the main checkout. Derived from the release's own paths, never from server env. */
	repoPaths?: readonly [string, string];
}): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const name of [
		...RELEASE_ENV_BASE,
		...releaseEnvNames(o.allowEnv ?? null),
	]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	env.OTTR_RELEASE_VERSION = o.version;
	env.OTTR_RELEASE_COMMIT = o.sha;
	if (o.notesFile !== undefined) env.OTTR_RELEASE_NOTES_FILE = o.notesFile;
	if (o.archReview) env.OTTR_ARCH_REVIEW = String(o.archReview.delta);
	// OTTR-1162: the command's git names its repos with path arguments, so an inherited
	// GIT_DIR (a git-hook launch) would redirect its tag/commit into a foreign repository.
	stripRepoRelocatingEnv(env);
	// OTTR-1404: safe.directory is multivalued and read across scopes (system, global,
	// local, command line), so the pins must replace the accumulated list, not add to
	// it: an empty safe.directory entry resets the list (git's safe_directory_cb treats
	// an empty value as safe nowhere), and the two paths after it are the only trust
	// left. The GIT_CONFIG_COUNT/KEY/VALUE env pair is command-line config, so the
	// reset also clears system and global entries. Set after the allowlist merge, so
	// an allowlisted GIT_CONFIG_COUNT or KEY_n name cannot shadow the board's pins.
	if (o.repoPaths !== undefined) {
		env.GIT_CONFIG_COUNT = String(o.repoPaths.length + 1);
		env.GIT_CONFIG_KEY_0 = "safe.directory";
		env.GIT_CONFIG_VALUE_0 = "";
		o.repoPaths.forEach((path, i) => {
			env[`GIT_CONFIG_KEY_${i + 1}`] = "safe.directory";
			env[`GIT_CONFIG_VALUE_${i + 1}`] = resolve(path);
		});
	}
	// GIT_CONFIG_PARAMETERS is a config channel of its own whose entries the reset
	// entry cannot clear, so the release env never carries it — an allowlisted name
	// cannot bring it back (OTTR-1404 send-back: 'safe.directory=*' in it widened the
	// trust beyond the two pinned paths).
	delete env.GIT_CONFIG_PARAMETERS;
	return childDatabaseEnv(env);
}

/** Spawns the command's process tree; a missing binary names the command in the error. */
function spawnRelease(
	argv: string[],
	cwd: string,
	env: Record<string, string | undefined>,
): Bun.Subprocess<"ignore", "pipe", "pipe"> {
	try {
		return Bun.spawn(argv, {
			cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			// Stryker disable next-line BooleanLiteral: no test can see a console window
			windowsHide: true,
		});
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`release command not found: ${argv[0]}`);
		throw e;
	}
}

/** Streams one pipe of the command into `emit`, newline-split; the unterminated tail flushes at EOF. */
async function pumpLines(
	stream: ReadableStream<Uint8Array>,
	emit: (raw: string) => void | Promise<void>,
): Promise<void> {
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of stream) {
		buf += decoder.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			await emit(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
		}
	}
	await emit(buf + decoder.decode());
}

/** The commit the command's tag points at: from the pinned origin when the repo has one
 * (and the fetch brings the tag home), else from the local tag. */
async function claimedTagSha(
	mainPath: string,
	originUrl: string | null,
	version: string,
): Promise<string> {
	if (!(await hasOrigin(mainPath))) {
		const t = await git(
			["rev-parse", "--verify", "--quiet", `refs/tags/${version}^{commit}`],
			mainPath,
		);
		if (t.code !== 0)
			throw new Error(`the release command did not create tag ${version}`);
		return t.stdout.trim();
	}
	// R5-1: the claim check reads the pinned origin URL, never the remote name a work
	// turn can re-point. No pin: fail loudly, never fall back to the local tag.
	if (originUrl === null)
		throw new Error(
			"the origin URL is not pinned; restart the board so the server pins it, then run the release again",
		);
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) throw new Error(guard);
	const ls = await git(["ls-remote", "--tags", originUrl], mainPath);
	if (ls.code !== 0)
		throw new Error(`git ls-remote ${originUrl} failed: ${ls.stderr.trim()}`);
	const refs = new Map(
		ls.stdout.split("\n").map((l) => {
			const [hash = "", ref = ""] = l.trim().split(/\s+/);
			return [ref, hash];
		}),
	);
	// An annotated tag's `^{}` line names its commit; a lightweight tag's own line does.
	const remote =
		refs.get(`refs/tags/${version}^{}`) ?? refs.get(`refs/tags/${version}`);
	if (remote === undefined)
		throw new Error(`the release command did not push tag ${version}`);
	const f = await git(["fetch", "--quiet", "--tags", originUrl], mainPath);
	if (f.code !== 0)
		throw new Error(`git fetch ${originUrl} failed: ${f.stderr.trim()}`);
	return remote;
}

/**
 * Whether `file` is a regular file (not a link) holding exactly `expected`, the way git
 * reads a one-line pointer file: only the trailing CR and LF are stripped and every
 * other byte counts. Byte equality with a string the board derived itself leaves nothing
 * to interpret. Every earlier version interpreted the value and was bypassed: a trimmed
 * read (a leading space is part of git's path), a whitespace-tolerant regex, a lexical
 * `..` (git walks it through a link), and an absolute `commondir` that the board
 * resolved in its own process context (`/proc/self/cwd` names another directory for
 * git). Reproduced with git 2.47.3 and a decoy repository's hook each time.
 */
function pointerIs(file: string, expected: string): boolean {
	try {
		if (!lstatSync(file).isFile()) return false;
		const raw = readFileSync(file);
		let end = raw.length;
		while (end > 0 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end--;
		return raw.subarray(0, end).equals(Buffer.from(expected));
	} catch {
		return false;
	}
}

/**
 * Why the release worktree's git admin entry (`<main>/.git/worktrees/<name>`) cannot be
 * trusted, or null. The entry sits in a directory the turn uid owns, and git takes the
 * repository's config, hooks and remote URLs from the `commondir` file inside it. The
 * safe.directory pins trust this worktree (OTTR-1404), so a `commondir` that names
 * another directory would run that directory's hooks and config as the server uid.
 * The entry must be a real directory whose physical path is `<real common dir>/
 * worktrees/<name>` (no link on the way), its `commondir` a regular file holding exactly
 * `../..` (the only value git writes; from that entry it is the real common dir by
 * construction), and no per-worktree config may exist. Checked before any git call
 * reads the worktree: the board's own status reads follow `commondir` too.
 */
function adminEntryProblem(adminDir: string, commonDir: string): string | null {
	try {
		const realCommon = realpathSync(commonDir);
		if (!lstatSync(adminDir).isDirectory()) return "it is not a directory";
		if (
			realpathSync(adminDir) !==
			join(realCommon, "worktrees", basename(adminDir))
		)
			return "it is not the entry the board's repository holds under worktrees";
		if (!pointerIs(join(adminDir, "commondir"), "../.."))
			return "its commondir is not a regular file that holds exactly ../..";
		if (existsSync(join(adminDir, "config.worktree")))
			return "it carries a per-worktree config";
		return null;
	} catch (e) {
		return `it cannot be read (${(e as Error).message})`;
	}
}

/**
 * Applies the protected parent layout when the run carries the project identity
 * and runs as root, and returns whether the seal is in force. A rename needs
 * only the parent's write (Linux checks no write on the renamed directory
 * itself), so the worktrees dir must already be sticky root:gid when the
 * scratch entry is created — the seal cannot rely on a work turn having
 * flipped it first, and cannot rely on the dir existing: the layout walk only
 * processes directories that exist, and git removes the worktrees dir when its
 * last entry goes, so ensureWorktreesParent creates and protects it here.
 */
function applyAdminParentLayout(mainPath: string, ids?: TurnIdentity): boolean {
	if (ids === undefined || process.getuid?.() !== 0) return false;
	protectMainCheckout(mainPath, ids);
	ensureWorktreesParent(mainPath, ids);
	return true;
}

/**
 * The sealed scratch worktrees of the release and post-release commands
 * (docs/specs/release-admin-entry-seal.md). The run applies the protected
 * parent layout first (applyAdminParentLayout), so `.git/worktrees` is a
 * sticky root:gid dir when the server's git creates the entry below the
 * reserved `ottr-rel-` prefix: the entry is root-owned and the turn uid owns
 * neither the entry nor the parent, so it can neither rewrite `commondir` nor
 * rename, remove or replace the entry while the command runs. The entry is
 * checked once right after creation; the layout roles keep that one check
 * holding while the command runs.
 */
async function openSealedScratch(o: {
	mainPath: string;
	/** The commit the scratch checks out (detached). */
	sha: string;
	/** The admin-entry and checkout dir name; must carry the reserved prefix. */
	name: string;
	/** Label for the thrown error and the cleanup log line. */
	label: string;
	/** The landing scratch checks out nothing (`--no-checkout`). */
	noCheckout?: boolean;
	/** True when the run carries the project identity as root: the worktrees
	 * parent must already be sealed, and a scratch is never created beside an
	 * unprocessed parent. */
	sealed?: boolean;
	log: (line: string) => void | Promise<void>;
}): Promise<{ parent: string; dir: string }> {
	if (!o.name.startsWith(RELEASE_SCRATCH_PREFIX))
		throw new Error(
			`the ${o.label} scratch name ${o.name} lacks the reserved ${RELEASE_SCRATCH_PREFIX} prefix`,
		);
	if (o.sealed === true) {
		// The parent is the seal: verify the exact state the entry needs instead
		// of trusting that the layout ran (fail-safe, never permissive).
		const st = lstatSync(join(o.mainPath, ".git", "worktrees"), {
			throwIfNoEntry: false,
		});
		if (
			st === undefined ||
			!st.isDirectory() ||
			st.isSymbolicLink() ||
			st.uid !== 0 ||
			(st.mode & 0o7777) !== 0o1770
		)
			throw new Error(
				`the worktrees parent is not a sticky root:gid dir; the ${o.label} scratch would not be sealed`,
			);
	}
	const parent = mkdtempSync(join(tmpdir(), RELEASE_SCRATCH_PREFIX));
	const dir = join(parent, o.name);
	const args = ["worktree", "add", "--quiet", "--detach", dir, o.sha];
	if (o.noCheckout === true) args.splice(2, 0, "--no-checkout");
	const add = await git(args, o.mainPath);
	if (add.code !== 0) {
		// No checkout ever existed, so the empty scratch dir goes now; only a worktree
		// that hosted a run gets the logged, kept failure below.
		rmSync(parent, { recursive: true, force: true });
		throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
	}
	let problem = adminEntryProblem(
		join(o.mainPath, ".git", "worktrees", basename(dir)),
		join(o.mainPath, ".git"),
	);
	const head = problem === null ? await git(["rev-parse", "HEAD"], dir) : null;
	if (problem === null && head !== null) {
		if (head.code !== 0)
			problem = `there is no HEAD to read (${head.stderr.trim()})`;
		else if (head.stdout.trim() !== o.sha)
			problem = `it is at ${head.stdout.trim().slice(0, 7)}, not ${o.sha.slice(0, 7)}`;
	}
	if (problem !== null) {
		await removeSealedScratch({ ...o, parent, dir });
		throw new Error(`the ${o.label} scratch is unsafe: ${problem}`);
	}
	return { parent, dir };
}

/** Removes a sealed scratch: the admin entry and the checkout dir. A failed
 * removal is logged and kept for the next run's sweep, never thrown. */
async function removeSealedScratch(o: {
	mainPath: string;
	parent: string;
	dir: string;
	label: string;
	log: (line: string) => void | Promise<void>;
}): Promise<void> {
	const rm = await git(["worktree", "remove", "--force", o.dir], o.mainPath);
	if (rm.code === 0) rmSync(o.parent, { recursive: true, force: true });
	else
		await o.log(
			`! ${o.label}: scratch worktree cleanup failed: ${rm.stderr.trim()}`,
		);
}

/**
 * Removes every reserved (`ottr-rel-`) admin entry of the project — a crashed
 * run's residue, or a fake entry a work turn planted (the layout walk strips
 * its write bits; the sweep removes it). The publishing claim is held while a
 * release or post-release command runs, so no live scratch of this project
 * exists and every reserved entry at sweep time is stale. Never follows an
 * entry's `gitdir` file. Returns the removed names.
 */
async function sweepReleaseScratches(mainPath: string): Promise<string[]> {
	const anchor = trustedAnchor(mainPath);
	const dir = join(await gitCommonDir(mainPath), "worktrees");
	const st = lstatSync(dir, { throwIfNoEntry: false });
	if (!st?.isDirectory()) return [];
	const removed: string[] = [];
	for (const name of readdirSync(dir))
		if (name.startsWith(RELEASE_SCRATCH_PREFIX)) {
			removeBelow(anchor, join(dir, name));
			removed.push(name);
		}
	return removed;
}

/**
 * Runs the project's release command instead of Ottr's tag, push and GitHub release, then checks its claim
 * with git: the tag is on origin (a local tag without origin), holds the reviewed commit, and is on the
 * target. A reply to a failed release card runs the command again, so the command must be idempotent.
 */
export async function runReleaseCommand(o: {
	command: string;
	/** The release card's worktree: the board's own linked checkout, clean, at the reviewed
	 * commit. It gates the release; the command itself runs in a sealed scratch at the
	 * reviewed commit (docs/specs/release-admin-entry-seal.md). */
	cwd: string;
	mainPath: string;
	/** The server-pinned origin URL (docs/specs/pinned-origin-url.md); null fails the check. */
	originUrl: string | null;
	target: string;
	sha: string;
	version: string;
	notesFile: string;
	/** Commits since the previous review, exposed as OTTR_ARCH_REVIEW for the command's tag message.
	 * Informational: the board counts its review watermark from review cards, not from tags. */
	archReview?: { delta: number } | null;
	/** The raw releaseEnv setting: extra env var names the command may keep from the server env. */
	allowEnv?: string | null;
	/** The settings' copyExtra files, copied from the main checkout into the scratch like a
	 * task worktree's (copyUntrackedCandidates): the local-only files the command needs
	 * (VELV-374 — the scratch checks out tracked files only). */
	copyExtra: string[];
	/** The project turn identity when uid isolation is on: the run applies the protected
	 * layout to the main checkout before it touches the worktrees dir, so the scratch's
	 * parent is sticky root:gid when the entry is created (release-admin-entry-seal). */
	ids?: TurnIdentity;
	log: (line: string) => void | Promise<void>;
	/** Lets Cancel and shutdown stop the command's process tree. */
	onSpawn?: (h: {
		pid: number;
		done: Promise<unknown>;
		kill(): Promise<void>;
	}) => void;
}): Promise<string> {
	const argv = releaseArgv(o.command);
	// The worktree is worker-writable, so the server binds the tree it is about to
	// execute to the board's own checkout of the reviewed commit before any code
	// runs there: the .git link must name the board's gitdir (a planted link could
	// speak for another repo), the tree must hold no tracked or untracked change,
	// and HEAD must be the reviewed commit.
	const expectedGitdir = resolve(
		join(o.mainPath, ".git", "worktrees", basename(o.cwd)),
	);
	// Git writes the admin entry's absolute path after `gitdir: `; the Windows build
	// writes it with forward slashes.
	const gitfileSpellings =
		process.platform === "win32"
			? [expectedGitdir, expectedGitdir.replaceAll("\\", "/")]
			: [expectedGitdir];
	if (
		!gitfileSpellings.some((p) =>
			pointerIs(join(o.cwd, ".git"), `gitdir: ${p}`),
		)
	)
		throw new Error(
			"the release worktree does not link to the board's gitdir; publication refused",
		);
	const adminProblem = adminEntryProblem(
		expectedGitdir,
		join(o.mainPath, ".git"),
	);
	if (adminProblem !== null)
		throw new Error(
			`the release worktree's git admin entry is unsafe: ${adminProblem}; publication refused`,
		);
	const rows = await statusRows(o.cwd);
	if (rows.length > 0) {
		const names = rows.slice(0, 5).map(rowPath).join(", ");
		throw new Error(
			`the release worktree holds uncommitted changes (${names}${rows.length > 5 ? ` +${rows.length - 5} more` : ""}); publication refused`,
		);
	}
	const head = await git(["rev-parse", "HEAD"], o.cwd);
	if (head.code !== 0)
		throw new Error(
			`the release worktree is not a git checkout: ${head.stderr.trim()}`,
		);
	const headSha = head.stdout.trim();
	if (headSha !== o.sha)
		throw new Error(
			`the release worktree is at ${headSha.slice(0, 7)}, not the reviewed commit ${o.sha.slice(0, 7)}; publication refused`,
		);
	// A listed copyExtra path must exist at pack time: the scratch is the command's
	// whole tree, and a silently skipped path (copyUntrackedCandidates filters by
	// existence) stages an incomplete pack the command then fails on (VELV-374's
	// MODULE_NOT_FOUND). Worktree creation runs the same two checks in createWorktree.
	for (const p of o.copyExtra) {
		const reason = validateCopyPath(p);
		if (reason) throw new Error(`invalid copy path ${p}: ${reason}`);
		if (!existsSync(join(o.mainPath, p)))
			throw new Error(`copy path missing in main checkout: ${p}`);
	}
	// The seal (docs/specs/release-admin-entry-seal.md): the checks above gate the
	// release, and the command itself runs in a server-created scratch at the
	// reviewed commit whose admin entry is root-owned in the reserved namespace
	// for the whole run, so a same-uid process cannot rewrite its commondir or
	// swap it while the command runs. The parent layout goes first: a rename
	// needs only the parent's write, so the worktrees dir is sticky root:gid
	// before the scratch entry is created. Stale reserved entries go next: the
	// publishing claim is held, so none of them is live.
	const sealed = applyAdminParentLayout(o.mainPath, o.ids);
	const swept = await sweepReleaseScratches(o.mainPath);
	if (swept.length > 0)
		await o.log(
			`release: removed stale scratch admin entries: ${swept.join(", ")}`,
		);
	const { parent, dir: scratch } = await openSealedScratch({
		mainPath: o.mainPath,
		sha: o.sha,
		name: "ottr-rel-run",
		label: "release",
		sealed,
		log: o.log,
	});
	try {
		// The scratch checks out tracked files only. The settings' copyExtra files are
		// local-only by design (.git/info/exclude or a .gitignore), so the command gets
		// them copied in from the main checkout like a task worktree does: untracked
		// only, never env files, never a file the reviewed commit already tracks
		// (VELV-374: scripts/release.mjs was missing from the scratch).
		await copyUntrackedCandidates({
			mainPath: o.mainPath,
			destPath: scratch,
			base: o.sha,
			candidates: o.copyExtra,
			log: o.log,
		});
		// The preflight runs one git call with the command's exact env (releaseEnv, pins
		// included) and uid (the spawn inherits the server's uid, like the command): an env
		// fault — VELV-315's dubious-ownership refusal — stops the release before the
		// command starts, with git's own reason instead of the command's output.
		const env = releaseEnv({ ...o, repoPaths: [scratch, o.mainPath] });
		const preflight = spawnRelease(
			["git", "rev-parse", "--show-toplevel"],
			scratch,
			env,
		);
		const [preflightCode, preflightOut, preflightErr] = await Promise.all([
			preflight.exited,
			new Response(preflight.stdout).text(),
			new Response(preflight.stderr).text(),
		]);
		if (preflightCode !== 0)
			throw new Error(
				`the release command's git cannot read the release worktree; the preflight ran the command's exact env and uid: ${redact(
					preflightErr.trim() ||
						preflightOut.trim() ||
						`git rev-parse exited ${preflightCode}`,
					gitSecrets(),
				)}`,
			);
		const proc = spawnRelease(argv, scratch, env);
		const pid = proc.pid;
		o.onSpawn?.({
			pid,
			done: proc.exited,
			kill: async () => platform.killTree(pid),
		});
		let last = "";
		const emit = async (raw: string): Promise<void> => {
			// The command runs with the server's env (releaseEnv), so its output can echo a
			// credential; the run writer's redaction (runner.ts) never sees this path (OTTR-1019).
			const line = redact(raw.replace(/\r$/, ""), gitSecrets());
			if (line.trim() === "") return;
			await o.log(line);
			last = line.trim();
		};
		const [code] = await Promise.all([
			proc.exited,
			pumpLines(proc.stdout, emit),
			pumpLines(proc.stderr, emit),
		]);
		if (code !== 0)
			throw new Error(
				`release command exited with code ${code}${last ? `: ${last}` : ""}`,
			);

		const at = await claimedTagSha(o.mainPath, o.originUrl, o.version);
		const short = at.slice(0, 7);
		if (
			(await git(["merge-base", "--is-ancestor", o.sha, at], o.mainPath))
				.code !== 0
		) {
			throw new Error(
				`tag ${o.version} (${short}) does not contain the reviewed commit ${o.sha.slice(0, 7)}`,
			);
		}
		if (
			(await git(["merge-base", "--is-ancestor", at, o.target], o.mainPath))
				.code !== 0
		) {
			throw new Error(`tag ${o.version} (${short}) is not on ${o.target}`);
		}
		return `release command published ${o.version} at ${short}`;
	} finally {
		await removeSealedScratch({
			mainPath: o.mainPath,
			parent,
			dir: scratch,
			label: "release",
			log: o.log,
		});
	}
}

export interface PostReleaseResult {
	/** The released tag's commit. */
	releasedSha: string;
	/** The worktree base: the target's head when `target` resolved, else the tag's commit; the command commit's parent. */
	baseSha: string;
	/** The commit holding the command's changes; null when it changed nothing. */
	commitSha: string | null;
	/** Changed tracked paths, sorted; empty when nothing changed. */
	files: string[];
}

/**
 * Runs the project's post-release command once at the released tag, in a clean detached
 * worktree based at the target's head when `target` resolves in the repository, else at
 * the tag's commit (the release card's tree stays untouched). The command gets
 * `OTTR_RELEASE_TAG` plus the shared release env, but no `OTTR_RELEASE_NOTES_FILE`: the
 * release is already published, so there is no notes file. Tracked changes (`git add -A`)
 * land as one `chore:` commit with the board's default identity; the command never pushes.
 */
export async function runPostReleaseCommand(o: {
	command: string;
	mainPath: string;
	version: string;
	/** Base the worktree at this target's head (for example "origin/main") when it resolves; without it the worktree bases at the tag's commit. */
	target?: string;
	/** The raw releaseEnv setting: extra env var names the command may keep from the server env. */
	allowEnv?: string | null;
	/** The project turn identity when uid isolation is on: the run applies the protected
	 * layout to the main checkout before it touches the worktrees dir (release-admin-entry-seal). */
	ids?: TurnIdentity;
	log: (line: string) => void | Promise<void>;
	/** Lets Cancel and shutdown stop the command's process tree. */
	onSpawn?: (h: {
		pid: number;
		done: Promise<unknown>;
		kill(): Promise<void>;
	}) => void;
}): Promise<PostReleaseResult> {
	const t = await git(
		["rev-parse", "--quiet", "--verify", `refs/tags/${o.version}^{commit}`],
		o.mainPath,
	);
	if (t.code !== 0)
		throw new Error(
			`cannot resolve the release tag ${o.version} in the repository`,
		);
	const releasedSha = t.stdout.trim();

	// The landing refresh rides the target tip: base at the target's head when the
	// caller names a target that resolves, else at the tag's commit as before.
	let baseSha = releasedSha;
	if (o.target !== undefined) {
		const h = await git(
			["rev-parse", "--quiet", "--verify", `${o.target}^{commit}`],
			o.mainPath,
		);
		if (h.code === 0) baseSha = h.stdout.trim();
	}

	// The seal (docs/specs/release-admin-entry-seal.md): the scratch is
	// server-created in the reserved namespace, so its admin entry stays
	// root-owned for the whole run. The parent layout goes first (a rename
	// needs only the parent's write), and stale reserved entries go next — the
	// publishing claim is held, so none of them is live.
	const sealed = applyAdminParentLayout(o.mainPath, o.ids);
	const swept = await sweepReleaseScratches(o.mainPath);
	if (swept.length > 0)
		await o.log(
			`post-release: removed stale scratch admin entries: ${swept.join(", ")}`,
		);
	const { parent, dir: scratch } = await openSealedScratch({
		mainPath: o.mainPath,
		sha: baseSha,
		name: "ottr-rel-wt",
		label: "post-release",
		sealed,
		log: o.log,
	});
	const argv = releaseArgv(o.command);
	try {
		const proc = spawnRelease(argv, scratch, {
			...releaseEnv({
				sha: releasedSha,
				version: o.version,
				allowEnv: o.allowEnv ?? null,
				// The scratch is server-created, so the fault class cannot occur here as
				// it stands; the pins mirror the release command's trust in case the
				// server's temp dir ever lands on a foreign-owned path (OTTR-1404).
				repoPaths: [scratch, o.mainPath],
			}),
			OTTR_RELEASE_TAG: o.version,
		});
		o.onSpawn?.({
			pid: proc.pid,
			done: proc.exited,
			kill: async () => await platform.killTree(proc.pid),
		});
		let last = "";
		const emit = async (raw: string): Promise<void> => {
			// Same rule as the release command's emit (OTTR-1019): the command runs with
			// allowlisted server env, so its output can echo a credential, and this log
			// reaches the card log unredacted. Redact before the line or the thrown
			// error carries it (OTTR-1404 send-back).
			const line = redact(raw.replace(/\r$/, ""), gitSecrets());
			if (line.trim() === "") return;
			await o.log(line);
			last = line.trim();
		};
		const [code] = await Promise.all([
			proc.exited,
			pumpLines(proc.stdout, emit),
			pumpLines(proc.stderr, emit),
		]);
		if (code !== 0)
			throw new Error(
				`post-release command exited with code ${code}${last ? `: ${last}` : ""}`,
			);

		const staged = await git(["add", "-A"], scratch);
		if (staged.code !== 0)
			throw new Error(`git add failed: ${staged.stderr.trim()}`);
		const status = await git(["status", "--porcelain"], scratch);
		if (status.stdout.trim() === "")
			return { releasedSha, baseSha, commitSha: null, files: [] };

		const committed = await git(
			[
				"-c",
				`user.name=${DEFAULT_COMMIT_NAME}`,
				"-c",
				`user.email=${DEFAULT_COMMIT_EMAIL}`,
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"-m",
				`chore: refresh landing site for ${o.version}`,
			],
			scratch,
		);
		if (committed.code !== 0)
			throw new Error(`git commit failed: ${committed.stderr.trim()}`);
		const head = await git(["rev-parse", "HEAD"], scratch);
		if (head.code !== 0)
			throw new Error(`git rev-parse HEAD failed: ${head.stderr.trim()}`);
		const commitSha = head.stdout.trim();
		const diff = await git(["diff", "--name-only", baseSha, "HEAD"], scratch);
		if (diff.code !== 0)
			throw new Error(`git diff failed: ${diff.stderr.trim()}`);
		const files = diff.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "")
			.sort();
		return { releasedSha, baseSha, commitSha, files };
	} finally {
		await removeSealedScratch({
			mainPath: o.mainPath,
			parent,
			dir: scratch,
			label: "post-release",
			log: o.log,
		});
	}
}

/**
 * Lands a post-release command's commit on the target branch. Commits nothing itself:
 * it puts the command's commit on a temporary branch and lets the merge turn's push
 * step (serverMergePush) fast-forward the local target and push it by the pinned
 * origin URL; the branch goes away afterwards. The push rides no hold gate (leaseTip
 * null): the only commit it carries is the board's own landing refresh, and a moved
 * origin still rejects it. The branch removal runs on every exit path, and a failed
 * removal is logged, not thrown.
 */
export async function landPostReleaseCommand(o: {
	mainPath: string;
	originUrl: string | null;
	target: string;
	/** The tag's commit; logged for context. */
	releasedSha: string;
	/** The command's commit (parent = the worktree base). */
	commitSha: string;
	/** Short-lived branch the push step creates and removes again. */
	branchName: string;
	version: string;
	/** The project turn identity when uid isolation is on: the run applies the
	 * protected worktrees layout itself before it creates the scratch entry. */
	ids?: TurnIdentity;
	log: (line: string) => void | Promise<void>;
}): Promise<
	| { status: "pushed"; output: string }
	| { status: "failed"; error: string; output?: string }
	| { status: "rejected"; error: string; output?: string }
> {
	await o.log(
		`post-release: landing ${o.commitSha.slice(0, 7)} on ${o.target} (tag ${o.version} at ${o.releasedSha.slice(0, 7)})`,
	);
	// OTTR-1559: create-only and --no-deref, like addWorktree's card branch: `git
	// branch` followed a dangling symref a turn planted at the name and created its
	// target as root.
	// OTTR-1571: the landing branch's create and delete append their reflogs
	// in the turn-owned refs/heads/ott; a turn-planted symlink there would
	// receive the append at any path root can write. Refuse before either git
	// command runs.
	const reflogErr = ensureReflogPathsSafe(o.mainPath, [
		`.git/logs/refs/heads/${o.branchName}`,
	]);
	if (reflogErr !== null) return { status: "failed", error: reflogErr };
	const made = await git(
		["update-ref", "--no-deref", `refs/heads/${o.branchName}`, o.commitSha, ""],
		o.mainPath,
	);
	if (made.code !== 0)
		return {
			status: "failed",
			error: redactUrlCredentials(
				made.stderr.trim().split("\n").filter(Boolean).pop() ??
					`git update-ref exited ${made.code}`,
			),
		};
	// The push step reads the integration head from a linked worktree's HEAD
	// (integrationHead): mainPath would report the checked-out target instead of the
	// landing branch, so the branch rides its own no-checkout worktree. Reading HEAD
	// needs no checkout; the worktree is gone again before the status returns.
	// The landing scratch rides the same seal (docs/specs/release-admin-entry-seal.md):
	// its admin entry is root-owned in the reserved namespace while the push runs,
	// and the run establishes the parent state itself instead of trusting the
	// earlier post-release run's layout.
	const sealed = applyAdminParentLayout(o.mainPath, o.ids);
	let parent: string;
	let scratch: string;
	try {
		({ parent, dir: scratch } = await openSealedScratch({
			mainPath: o.mainPath,
			sha: o.commitSha,
			name: "ottr-rel-land",
			label: "post-release landing",
			noCheckout: true,
			sealed,
			log: o.log,
		}));
	} catch (e) {
		return {
			status: "failed",
			error: redactUrlCredentials(
				(e as Error).message.split("\n").filter(Boolean).pop() ??
					`${(e as Error).message}`,
			),
		};
	}
	try {
		const pushed = await serverMergePush(
			o.mainPath,
			scratch,
			o.target,
			o.branchName,
			null,
			o.originUrl,
			true,
		);
		if (pushed.status === "skipped")
			return {
				status: "failed",
				error: `the post-release commit did not reach ${o.target}`,
			};
		return pushed;
	} finally {
		await removeSealedScratch({
			mainPath: o.mainPath,
			parent,
			dir: scratch,
			label: "post-release landing",
			log: o.log,
		});
		// OTTR-1571: the landing branch's delete appends its reflog in the
		// turn-owned refs/heads/ott; the create above was guarded. Refuse the
		// cleanup delete (best effort) rather than append through a plant.
		const rmErr = ensureReflogPathsSafe(o.mainPath, [
			`.git/logs/refs/heads/${o.branchName}`,
		]);
		if (rmErr !== null) {
			await o.log(`! post-release: branch cleanup skipped: ${rmErr}`);
		} else {
			const rm = await git(["branch", "-D", o.branchName], o.mainPath);
			if (rm.code !== 0)
				await o.log(
					`! post-release: branch cleanup failed: ${rm.stderr.trim()}`,
				);
		}
	}
}

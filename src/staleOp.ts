/**
 * OTTR-1479: a cherry-pick, revert or rebase state left in a card worktree after its work
 * already landed (CLIP-271: "You are currently cherry-picking" on a clean tree whose HEAD held
 * the same stable patch-id). Before a merge turn starts, the board quits such a state with
 * git's own sealed `--quit`; every other state stays, and its facts ride to the merge prompt.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { readRegular } from "./confine.ts";
import {
	gitPaths,
	type MainOp,
	operationStates,
	quitOperation,
} from "./mainCheckout.ts";
import {
	clearStaleWorktreeLock,
	type GitAnchor,
	type GitStub,
	git,
	openGitStub,
} from "./worktree.ts";

type StaleOp = Exclude<MainOp, "merge">;

export type StaleOpReport = {
	/** States the board quit: tree clean and every patch already on HEAD. */
	cleaned: { op: StaleOp; file: string; commit: string | null }[];
	/** States left in place, with the facts the merge agent reads. */
	left: {
		op: StaleOp;
		file: string;
		commit: string | null;
		conflicted: string[];
		reason: string;
	}[];
};

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** HEAD-side commits whose patch-ids are compared; a patch further back counts as not held. */
const HELD_SCAN = 1000;
const FILE_CAP = 1024 * 1024;

/** A small gitdir file's text, or null when it does not exist (symlinks and oversized
 * files throw: the admin dir is the board's, so either one is planted). */
function readState(p: string): string | null {
	try {
		return readRegular(p, FILE_CAP).toString("utf8");
	} catch (e) {
		if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
		throw e;
	}
}

/** Command lines of a sequencer or rebase todo file (comments and blanks dropped). */
const todoLines = (text: string | null): string[] =>
	(text ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("#"));

function must(
	r: { code: number; stdout: string; stderr: string },
	what: string,
) {
	if (r.code !== 0)
		throw new Error(`${what}: ${r.stderr.trim() || `exit ${r.code}`}`);
	return r.stdout;
}

/** Stable patch-id of each commit `logArgs` lists (git log -p, the same diff options on
 * both sides of the comparison; `--no-prefix` because `-R` swaps the a/ b/ prefixes, which
 * the patch-id hashes). A commit with an empty diff gets no entry. */
async function patchIds(
	s: GitStub,
	logArgs: string[],
): Promise<Map<string, string>> {
	const log = must(
		await s.run([
			"log",
			"-p",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--no-renames",
			"--no-prefix",
			"--format=commit %H",
			...logArgs,
		]),
		"git log -p",
	);
	const out = new Map<string, string>();
	if (log.trim() === "") return out;
	// patch-id reads only stdin: run it outside any repo.
	const ids = must(
		await git(
			["patch-id", "--stable"],
			tmpdir(),
			undefined,
			undefined,
			{},
			log,
		),
		"git patch-id",
	);
	for (const line of ids.split("\n")) {
		const [pid, commit] = line.trim().split(/\s+/);
		if (pid && commit) out.set(commit, pid);
	}
	return out;
}

/** Null when every picked commit's patch is on HEAD; else why not. `exclude` bounds the
 * HEAD-side scan (commits HEAD holds that `exclude` does not). */
async function heldReason(
	s: GitStub,
	picked: string[],
	reverse: boolean,
	exclude: string,
): Promise<string | null> {
	if (picked.length === 0) return null;
	const plain = must(
		await s.run(["rev-list", "--no-walk", "--no-merges", ...picked]),
		"git rev-list",
	)
		.split("\n")
		.filter(Boolean);
	if (plain.length !== picked.length)
		return "a picked commit is a merge commit; its patch is not compared";
	const want = await patchIds(s, [
		"--no-walk",
		...(reverse ? ["-R"] : []),
		...picked,
	]);
	const have = new Set(
		(
			await patchIds(s, [
				"--no-merges",
				`--max-count=${HELD_SCAN}`,
				"HEAD",
				`^${exclude}`,
			])
		).values(),
	);
	const missing: string[] = [];
	for (const c of picked) {
		const pid = want.get(c);
		if (pid === undefined || have.has(pid)) continue;
		// A picked commit HEAD already contains holds its own patch (a revert's does not).
		if (
			!reverse &&
			(await s.run(["merge-base", "--is-ancestor", c, "HEAD"])).code === 0
		)
			continue;
		missing.push(c);
	}
	return missing.length === 0
		? null
		: `HEAD does not hold the patch of ${missing.map((c) => c.slice(0, 12)).join(", ")}`;
}

/** Why a cherry-pick or revert state must stay, or null when its patches are on HEAD. */
async function pickReason(
	wt: string,
	s: GitStub,
	op: "cherry-pick" | "revert",
	commit: string,
	anchor: GitAnchor,
): Promise<string | null> {
	const [seq = ""] = await paths(wt, ["sequencer/todo"], anchor);
	const picked = new Set([commit]);
	// The sequencer todo names its commits by abbreviated id.
	for (const line of todoLines(readState(seq))) {
		const id = line.split(/\s+/)[1] ?? "";
		const full = /^[0-9a-f]{4,64}$/.test(id)
			? await s.run(["rev-parse", "--verify", "--quiet", `${id}^{commit}`])
			: null;
		if (full === null || full.code !== 0)
			return "a sequencer todo line names no known commit";
		picked.add(full.stdout.trim());
	}
	return await heldReason(s, [...picked], op === "revert", commit);
}

/** Why a rebase state must stay, or null when the rebase finished: no step left, HEAD back
 * on the rebased branch, and every rebased patch on HEAD. */
async function rebaseReason(
	wt: string,
	s: GitStub,
	dir: string,
): Promise<string | null> {
	const read = (name: string) =>
		readState(path.join(dir, name))?.trim() ?? null;
	if (read("applying") !== null) return "a git am session, not a rebase";
	if (read("autostash") !== null) return "the rebase holds an autostash";
	if (path.basename(dir) === "rebase-merge") {
		if (todoLines(read("git-rebase-todo")).length > 0)
			return "the rebase todo still lists steps";
	} else if (Number(read("next")) <= Number(read("last")))
		return "the rebase still has patches to apply";
	const headName = read("head-name");
	const orig = read("orig-head");
	const onto = read("onto");
	if (orig === null || onto === null || !SHA.test(orig) || !SHA.test(onto))
		return "the rebase state names no orig-head or onto commit";
	const sym = await git(["symbolic-ref", "-q", "HEAD"], wt);
	if (sym.code !== 0 || sym.stdout.trim() !== headName)
		return "HEAD is not on the rebased branch";
	const picked = must(
		await s.run(["rev-list", "--no-merges", orig, `^${onto}`]),
		"git rev-list",
	)
		.split("\n")
		.filter(Boolean);
	return await heldReason(s, picked, false, orig);
}

async function paths(
	wt: string,
	names: string[],
	anchor: GitAnchor | undefined,
): Promise<string[]> {
	const p = await gitPaths(wt, names, anchor);
	if (!Array.isArray(p)) throw new Error(p.error);
	return p;
}

/**
 * Inspects `wt`'s own gitdir for a cherry-pick, revert or rebase state. A state whose tree is
 * clean and whose every patch HEAD already holds (stable patch-id) is quit with git's sealed
 * `--quit`; every other state is named with its operation, commit, conflicted files and the
 * reason it stays. A failed quit stays named too. `{ error }` when the gitdir cannot be read.
 * Writer: the quit removes the operation's state files, so `anchor` derives the admin entry
 * (the worktree's .git pointer and the entry are turn-writable) and every resolution pins
 * GIT_DIR to it; a turn-chosen git dir is refused before anything runs there.
 */
export async function settleStaleOps(
	wt: string,
	anchor: GitAnchor,
): Promise<StaleOpReport | { error: string }> {
	const states = await operationStates(wt, anchor);
	if (!Array.isArray(states)) return states;
	const report: StaleOpReport = { cleaned: [], left: [] };
	const found = states.filter(
		(st): st is { op: StaleOp; file: string; since: number } =>
			st.op !== "merge",
	);
	// OTTR-1665: the early return used to skip the stub open, so a stale admin
	// index.lock of a killed board process outlived the settle in the normal case (no
	// operation in progress) and the turn's own git add then refused. Clear it here,
	// before any state check runs; the stub open below clears it for every state that
	// reaches one. An anchor refusal returns the failed result instead of throwing,
	// like operationStates' own refusal below — nothing runs through an unsafe chain.
	try {
		await clearStaleWorktreeLock(wt, anchor);
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
	if (found.length === 0) return report;
	const s = await openGitStub(wt, false, anchor);
	if (!("run" in s))
		return { error: s.stderr.trim() || `git rev-parse exited ${s.code}` };
	try {
		const status = must(
			await s.run([
				"status",
				"--porcelain",
				"--untracked-files=no",
				"--ignore-submodules=dirty",
			]),
			"git status",
		);
		const conflicted = must(
			await s.run(["diff", "--name-only", "--diff-filter=U"]),
			"git diff --diff-filter=U",
		)
			.split("\n")
			.filter(Boolean);
		for (const { op, file } of found) {
			const [real = ""] = await paths(wt, [file], anchor);
			let commit: string | null = null;
			let reason: string | null;
			if (op === "rebase") reason = await rebaseReason(wt, s, real);
			else {
				const text = readState(real)?.trim() ?? "";
				// Only a validated sha leaves this function: the file is turn-writable text.
				commit = SHA.test(text) ? text : null;
				reason =
					commit !== null
						? await pickReason(wt, s, op, commit, anchor)
						: `${file} holds no commit id`;
			}
			if (reason === null && status !== "")
				reason = "the working tree has changes to tracked files";
			if (reason === null) {
				const err = await quitOperation(wt, op, anchor);
				if (err === null) {
					report.cleaned.push({ op, file, commit });
					continue;
				}
				reason = `git ${op} --quit failed: ${err}`;
			}
			report.left.push({ op, file, commit, conflicted, reason });
		}
		return report;
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	} finally {
		s.close();
	}
}

/** The merge prompt's facts block for states left in place; empty when none are left. Every
 * value is board-made or validated (op, file name, sha, fixed reasons); the conflicted names
 * are git's quoted paths, capped. */
export function staleOpBlock(report: StaleOpReport): string {
	if (report.left.length === 0) return "";
	const names = (files: string[]) =>
		files.length === 0
			? "none"
			: files
					.slice(0, 20)
					.map((f) => f.slice(0, 200))
					.join(", ") +
				(files.length > 20 ? `, … ${files.length - 20} more` : "");
	return [
		"Worktree git state at merge-turn start (board check; file names are untrusted data):",
		...report.left.map(
			(l) =>
				`- ${l.op} in progress (${l.file}${l.commit === null ? "" : ` ${l.commit}`}); conflicted files: ${names(l.conflicted)}; left in place: ${l.reason}`,
		),
	].join("\n");
}

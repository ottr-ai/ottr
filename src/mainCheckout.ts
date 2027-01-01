/**
 * OTTR-1365: read-only inspection of a project's main checkout and git's own abort of an
 * operation left in it (docs/specs/main-checkout-guard.md). The supervisor tick and the board
 * report read the findings; only the supervisor repairs, and only the safe cases.
 */
import {
	cpSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import path from "node:path";
import {
	layoutOwnerDrift,
	MAIN_QUARANTINE_PREFIX,
	projectTurnUid,
} from "./turnUid.ts";
import {
	abortRealRebase,
	type GitAnchor,
	type GitResult,
	git,
	openGitStub,
	sealedGit,
	writeRepoHead,
} from "./worktree.ts";

/** The board-derived admin entry of an anchored card worktree (gitAnchor's pair): the
 * GIT_DIR every anchored spawn here pins, so no path resolution follows the worktree's
 * turn-writable .git pointer. The anchor check itself runs in openGitStub; the derived
 * path never re-reads the pointer. */
function anchorAdmin(anchor: GitAnchor): string {
	return path.resolve(
		path.join(anchor.mainPath, ".git", "worktrees", anchor.worktreeName),
	);
}

export type MainOp = "merge" | "cherry-pick" | "revert" | "rebase";
type OpAction = "--abort" | "--quit";

export type MainFinding =
	| { kind: "operation"; op: MainOp; file: string; since: number }
	| { kind: "lock"; file: (typeof LOCK_FILES)[number]; since: number }
	| { kind: "packed"; file: "packed-refs" }
	| {
			kind: "ahead";
			branch: string;
			local: string;
			origin: string;
			ahead: number;
	  }
	| {
			kind: "diverged";
			branch: string;
			local: string;
			origin: string;
			ahead: number;
			behind: number;
	  }
	| { kind: "quarantine"; total: number; files: string[] }
	| { kind: "dirty"; files: string[] }
	| { kind: "owner"; path: string; uid: number; want: number }
	| { kind: "error"; error: string };

/** The state each operation leaves in the gitdir, in report order. */
const OP_STATE: ReadonlyArray<readonly [string, MainOp]> = [
	["MERGE_HEAD", "merge"],
	["CHERRY_PICK_HEAD", "cherry-pick"],
	["REVERT_HEAD", "revert"],
	["rebase-merge", "rebase"],
	["rebase-apply", "rebase"],
];

/** Every state file a merge, cherry-pick or revert abort may remove (git's
 * remove_branch_state and sequencer cleanup). */
const BRANCH_STATE = [
	"MERGE_HEAD",
	"MERGE_MSG",
	"MERGE_MODE",
	"MERGE_RR",
	"AUTO_MERGE",
	"MERGE_AUTOSTASH",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"SQUASH_MSG",
	"sequencer",
];

/** The rebase state dirs a sealed `rebase --quit` removes. */
const REBASE_STATE = ["rebase-merge", "rebase-apply"];

const DIRTY_CAP = 20;
const QUARANTINE_CAP = 20;
const LINE_CAP = 300;

/**
 * The gitdir lock files a stale copy of which blocks git until it goes
 * (OTTR-1400, OTTR-1465): `index.lock` blocks every index write, and a
 * stale `.git/packed-refs.lock` makes gix's ref transaction acquire that
 * lock for every commit — the acquire fails with EEXIST on the leftover,
 * so every commit helper commit fails with "The lock for the packed-ref
 * file could not be obtained" until the lock goes. The turn cannot plant
 * the name in the closed `.git`; a root process can write one, and a
 * helper killed mid-commit leaves its own. A live lock's mtime is its
 * creation, so the 2-minute age rule tells a live git from a leftover
 * (LOCK_MIN_AGE_MS, the supervisor's MAIN_OP_STALE_MS).
 */
const LOCK_FILES = ["index.lock", "packed-refs.lock"] as const;
const LOCK_MIN_AGE_MS = 2 * 60_000;
/** Same cap as abortRealRebase: a planted oversized state fails closed. */
const STATE_CAP = 16 * 1024 * 1024;

const gitError = (r: GitResult, what: string): string =>
	r.stderr.trim() || `${what} exited ${r.code}`;

/** Absolute real paths of gitdir entries (one rev-parse; plain reads, no driver run). In a
 * linked worktree, per-worktree names resolve into its own admin dir. With `anchor`, the
 * rev-parse pins GIT_DIR to the board-derived admin entry (the anchor check runs in the
 * caller's openGitStub), so a planted .git pointer cannot redirect the resolution. */
export async function gitPaths(
	mainPath: string,
	names: readonly string[],
	anchor?: GitAnchor,
): Promise<string[] | { error: string }> {
	const r = await git(
		["rev-parse", ...names.flatMap((n) => ["--git-path", n])],
		mainPath,
		undefined,
		undefined,
		anchor === undefined ? undefined : { GIT_DIR: anchorAdmin(anchor) },
	);
	const lines = r.stdout.trim().split("\n");
	if (r.code !== 0 || lines.length !== names.length)
		return { error: gitError(r, "git rev-parse --git-path") };
	return lines.map((l) => path.resolve(mainPath, l));
}

/** lstat that maps a missing path to null; any other failure throws. */
function lstatOrNull(p: string) {
	try {
		return lstatSync(p);
	} catch (e) {
		if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
		throw e;
	}
}

/** The operations in progress in `dir`'s own gitdir (a main checkout or a linked worktree).
 * With `anchor`, the state paths resolve inside the board-derived admin entry. */
export async function operationStates(
	dir: string,
	anchor?: GitAnchor,
): Promise<{ op: MainOp; file: string; since: number }[] | { error: string }> {
	const paths = await gitPaths(
		dir,
		OP_STATE.map(([name]) => name),
		anchor,
	);
	if (!Array.isArray(paths)) return paths;
	return OP_STATE.flatMap(([file, op], i) => {
		const st = lstatOrNull(paths[i] as string);
		return st === null ? [] : [{ op, file, since: st.mtimeMs }];
	});
}

async function operationFindings(
	mainPath: string,
): Promise<MainFinding[] | { error: string }> {
	const ops = await operationStates(mainPath);
	if (!Array.isArray(ops)) return ops;
	const out: MainFinding[] = ops.map((o) => ({ kind: "operation", ...o }));
	// A stale index.lock blocks server index writes until it goes
	// (OTTR-1400): a killed git leaves it behind, and every entry type
	// counts — a symlink or a directory at the name blocks server git just
	// the same and gets its own notice.
	for (const file of LOCK_FILES) {
		const paths = await gitPaths(mainPath, [file]);
		if (!Array.isArray(paths)) return paths;
		const st = lstatOrNull(paths[0] as string);
		if (st !== null) out.push({ kind: "lock", file, since: st.mtimeMs });
	}
	// The prepared invariant (OTTR-1400, operator direction): no
	// packed-refs file and no symlink exist at all. A returning file (a
	// clone before the first prepared run, or a root pack-refs) breaks the
	// commit helper until the daemon unpacks it, so the supervisor names it.
	const packedPaths = await gitPaths(mainPath, ["packed-refs"]);
	if (!Array.isArray(packedPaths)) return packedPaths;
	const packed = lstatOrNull(packedPaths[0] as string);
	if (packed !== null) out.push({ kind: "packed", file: "packed-refs" });
	return out;
}

/** The quarantine folders the layout walk and the stale-lock removal leave in the
 * closed `.git` (OTTR-1661): a linked main file above the copy budget was moved
 * into one and only logged. The scan enters a folder only when lstat says it is a
 * directory that belongs to root — root created every folder on the way, so
 * nobody can swap one under this read; a folder of the turn uid (a moved
 * staging tree) is one leaf with its own name and nothing below it is read.
 * Every entry is lstat'ed, never followed. A `.git` that is a file (a gitdir
 * pointer) or missing only means there is no quarantine here. */
function quarantineFindings(mainPath: string): MainFinding[] {
	let entries: string[];
	try {
		entries = readdirSync(path.join(mainPath, ".git"));
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw e;
	}
	const paths: string[] = [];
	const leaves = (dir: string, rel: string): void => {
		for (const entry of readdirSync(dir)) {
			const child = path.join(dir, entry);
			const st = lstatOrNull(child);
			if (st !== null && st.isDirectory() && st.uid === 0)
				leaves(child, `${rel}/${entry}`);
			else paths.push(`${rel}/${entry}`);
		}
	};
	for (const name of entries) {
		if (!name.startsWith(MAIN_QUARANTINE_PREFIX)) continue;
		const dir = path.join(mainPath, ".git", name);
		const st = lstatOrNull(dir);
		if (st === null || !st.isDirectory() || st.uid !== 0) continue;
		leaves(dir, name);
	}
	paths.sort();
	if (paths.length === 0) return [];
	const files = paths.slice(0, QUARANTINE_CAP);
	return [{ kind: "quarantine", files, total: paths.length }];
}

async function refFindings(
	mainPath: string,
	branch: string,
): Promise<MainFinding[] | { error: string }> {
	const localRef = `refs/heads/${branch}`;
	const originRef = `refs/remotes/origin/${branch}`;
	// for-each-ref also matches refs below a pattern, so only exact names count; a missing
	// ref prints nothing and exits 0.
	const refs = await git(
		[
			"for-each-ref",
			"--format=%(refname)%00%(objectname)",
			localRef,
			originRef,
		],
		mainPath,
	);
	if (refs.code !== 0) return { error: gitError(refs, "git for-each-ref") };
	const sha = new Map(
		refs.stdout
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split("\0") as [string, string]),
	);
	const local = sha.get(localRef);
	const origin = sha.get(originRef);
	if (local === undefined || origin === undefined || local === origin)
		return [];
	const count = await git(
		["rev-list", "--left-right", "--count", `${local}...${origin}`],
		mainPath,
	);
	const m = /^(\d+)\s+(\d+)$/.exec(count.stdout.trim());
	if (count.code !== 0 || m === null)
		return { error: gitError(count, "git rev-list --left-right --count") };
	const ahead = Number(m[1]);
	const behind = Number(m[2]);
	if (ahead === 0) return [];
	return behind === 0
		? [{ kind: "ahead", branch, local, origin, ahead }]
		: [{ kind: "diverged", branch, local, origin, ahead, behind }];
}

/** Sealed status, so no planted filter or fsmonitor runs on the main working tree. */
async function dirtyFindings(
	mainPath: string,
): Promise<MainFinding[] | { error: string }> {
	const r = await sealedGit(
		[
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=all",
			"--ignore-submodules=dirty",
		],
		mainPath,
	);
	if (r.code !== 0) return { error: gitError(r, "git status") };
	const recs = r.stdout.split("\0");
	const files: string[] = [];
	for (let i = 0; i < recs.length && files.length < DIRTY_CAP; i++) {
		const rec = recs[i];
		if (rec === undefined || rec === "") continue;
		files.push(rec.slice(3));
		// -z: a rename/copy record is followed by its original path.
		if (/[RC]/.test(rec.slice(0, 2))) i++;
	}
	return files.length === 0 ? [] : [{ kind: "dirty", files }];
}

/**
 * Read-only reads of the main checkout at mainPath for target branch `branch` (no origin/
 * prefix). Never throws: the first failed read ends the inspection with one error finding
 * after the findings already read.
 */
export async function inspectMainCheckout(
	mainPath: string,
	branch: string,
): Promise<MainFinding[]> {
	const out: MainFinding[] = [];
	try {
		for (const read of [
			// First, so a quarantine shows even when git itself is broken.
			() => quarantineFindings(mainPath),
			() => operationFindings(mainPath),
			() => refFindings(mainPath, branch),
			() => dirtyFindings(mainPath),
		]) {
			const r = await read();
			if (!Array.isArray(r)) {
				out.push({ kind: "error", error: r.error });
				break;
			}
			out.push(...r);
		}
	} catch (e) {
		out.push({
			kind: "error",
			error: e instanceof Error ? e.message : String(e),
		});
	}
	return out;
}

/**
 * Read-only: the supervisor's owner read (layoutOwnerDrift for the project's turn uid) as
 * findings. Never throws: a failed read is one error finding. Non-root returns [], like
 * layoutOwnerDrift.
 */
export function ownerFindings(
	project: string,
	mainPath: string,
): MainFinding[] {
	try {
		return layoutOwnerDrift(mainPath, projectTurnUid(project)).map(
			(d): MainFinding => ({ kind: "owner", ...d }),
		);
	} catch (e) {
		return [
			{ kind: "error", error: e instanceof Error ? e.message : String(e) },
		];
	}
}

const short = (sha: string) => sha.slice(0, 7);

/** One line, exact state, starts with `${project}: main checkout`. */
export function describeFinding(project: string, f: MainFinding): string {
	const head = `${project}: main checkout`;
	let line: string;
	switch (f.kind) {
		case "operation":
			line = `${head} has ${f.file} since ${new Date(f.since).toISOString()}`;
			break;
		case "lock":
			line = `${head} has a stale ${f.file} since ${new Date(f.since).toISOString()}`;
			break;
		case "packed":
			line = `${head} has packed refs again (.git/packed-refs); the daemon unpacks it at the next run`;
			break;
		case "ahead":
			line = `${head} ${f.branch} is ${f.ahead} commit(s) ahead of origin/${f.branch} (local ${short(f.local)}, origin ${short(f.origin)})`;
			break;
		case "diverged":
			line = `${head} ${f.branch} has diverged from origin/${f.branch}: ${f.ahead} commit(s) ahead, ${f.behind} behind (local ${short(f.local)}, origin ${short(f.origin)})`;
			break;
		case "dirty":
			line = `${head} has uncommitted files: ${f.files.join("; ")}`;
			break;
		case "quarantine":
			// The count and the .git location lead, so the line cap the long
			// name list would exceed cannot hide them; the names follow up to
			// the cap.
			line = `${head} has ${f.total} quarantined file${
				f.total === 1 ? "" : "s"
			} in .git: ${f.files.join("; ")}`;
			break;
		case "owner":
			line = `${head} file ${f.path} is owned by uid ${f.uid}, want ${f.want}`;
			break;
		case "error":
			line = `${head} cannot be read: ${f.error.replace(/\s+/g, " ").trim()}`;
			break;
	}
	return line.length > LINE_CAP ? `${line.slice(0, LINE_CAP - 1)}…` : line;
}

/** Bytes under the given state paths; throws on a symlink anywhere, so a planted link
 * cannot make root read another file into the stub. */
function stateSize(paths: readonly string[]): number {
	let total = 0;
	const walk = (p: string) => {
		const st = lstatSync(p);
		if (st.isSymbolicLink()) throw new Error(`refusing the symlink ${p}`);
		if (st.isDirectory()) for (const e of readdirSync(p)) walk(path.join(p, e));
		else total += st.size;
	};
	for (const p of paths) walk(p);
	return total;
}

/**
 * Removes the stale lock file `file` (`index.lock`; OTTR-1400) without
 * ever unlinking the shared name (send-back 2): the
 * entry is moved atomically into a root-only quarantine inside the git dir,
 * the age and identity checks run against the quarantined inode, and only
 * that private path is unlinked. A lock a live server git creates at the
 * shared name during the call — before or after the move — is a different
 * path and is never touched; a refusal moves the original back when the
 * name is still free, else leaves it in the quarantine and names it. null
 * on success (including an already-gone lock), else the error text.
 */
export async function removeStaleLock(
	mainPath: string,
	file: (typeof LOCK_FILES)[number],
	since: number,
): Promise<string | null> {
	try {
		const paths = await gitPaths(mainPath, [file]);
		if (!Array.isArray(paths)) return paths.error;
		const p = paths[0] as string;
		const held = mkdtempSync(
			path.join(path.dirname(p), MAIN_QUARANTINE_PREFIX),
		);
		const lockPath = path.join(held, "lock");
		let kept = false;
		try {
			try {
				// The one atomic step on the shared name: whatever sits there
				// right now moves into the private dir.
				renameSync(p, lockPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw err;
			}
			const st = lstatSync(lockPath);
			const refuse = (why: string): string => {
				// Put the original back without ever overwriting the name:
				// link fails with EEXIST when a live git acquired the name
				// between the move and the restoration, and the original
				// then stays in the quarantine (named in the message).
				try {
					linkSync(lockPath, p);
					unlinkSync(lockPath);
					return why;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					// EEXIST: a live git acquired the name. EPERM: the
					// quarantined entry is a directory, which cannot be
					// linked. Both keep the original in the quarantine
					// instead of touching the shared name.
					if (code === "EEXIST" || code === "EPERM") {
						kept = true;
						return `${why}; the original sits at ${lockPath}`;
					}
					throw err;
				}
			};
			if (!st.isFile())
				return refuse(`${p} is not a regular file; not removed`);
			if (Date.now() - st.mtimeMs < LOCK_MIN_AGE_MS)
				return refuse(`${p} is younger than 2 minutes; not removed`);
			if (st.mtimeMs !== since)
				return refuse(`${p} changed since the inspection; not removed`);
			unlinkSync(lockPath);
			return null;
		} finally {
			if (!kept) rmSync(held, { recursive: true, force: true });
		}
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/**
 * A merge, cherry-pick or revert abort — or a `--quit` of any operation — on the live-refs
 * stub, like the sealed rebase recovery: plain `git <op> --abort` would check files out
 * through the repo's own config, so a planted filter driver would run as root. The state
 * files are copied into the stub, git runs the step there (an abort's reset reaches the real
 * index, working tree and branch through the stub), and every state entry the step removed
 * from the stub is removed from the real gitdir too.
 */
async function sealedStep(
	mainPath: string,
	stub: {
		dir: string;
		run(args: string[], opts?: { writesIndex: boolean }): Promise<GitResult>;
	},
	op: MainOp,
	action: OpAction,
	anchor?: GitAnchor,
): Promise<string | null> {
	const names = op === "rebase" ? REBASE_STATE : BRANCH_STATE;
	const paths = await gitPaths(mainPath, names, anchor);
	if (!Array.isArray(paths)) return paths.error;
	const present = names.flatMap((name, i) =>
		lstatOrNull(paths[i] as string) !== null
			? [{ name, real: paths[i] as string }]
			: [],
	);
	try {
		if (stateSize(present.map((p) => p.real)) > STATE_CAP)
			return `the ${op} state is over 16 MiB; sealed ${action.slice(2)} refuses it`;
		for (const p of present)
			cpSync(p.real, path.join(stub.dir, p.name), { recursive: true });
	} catch (e) {
		return `cannot copy the ${op} state: ${e instanceof Error ? e.message : String(e)}`;
	}
	const step = await stub.run(
		[op, action],
		// An abort resets the index and the working tree through the stub; a quit
		// removes the operation's state files only, so it stays a read.
		action === "--abort" ? { writesIndex: true } : undefined,
	);
	if (step.code !== 0)
		return `git ${op} ${action} failed: ${gitError(step, `git ${op} ${action}`)}`;
	for (const p of present)
		if (!existsSync(path.join(stub.dir, p.name)))
			rmSync(p.real, { recursive: true, force: true });
	return null;
}

/** The sealed rebase recovery (abortRealRebase), then the real HEAD takes the stub's HEAD:
 * a plain abort restores HEAD to the branch the rebase started on (or its detached commit). */
async function abortRebase(
	mainPath: string,
	stub: Parameters<typeof abortRealRebase>[0],
	anchor?: GitAnchor,
): Promise<string | null> {
	const paths = await gitPaths(
		mainPath,
		["rebase-merge", "rebase-apply", "HEAD"],
		anchor,
	);
	if (!Array.isArray(paths)) return paths.error;
	const [merge = "", apply = "", head = ""] = paths;
	const dirs = [merge, apply].filter((d) => lstatOrNull(d) !== null);
	if (dirs.length === 0) return "no rebase in progress";
	const err = await abortRealRebase(stub, dirs);
	if (err !== null) return err;
	const content = readFileSync(path.join(stub.dir, "HEAD"), "utf8");
	if (!/^(ref: refs\/heads\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(content))
		return `the aborted rebase left an unexpected HEAD: ${content.trim()}`;
	try {
		writeRepoHead(
			path.dirname(head),
			content.endsWith("\n") ? content : `${content}\n`,
		);
	} catch (e) {
		return `cannot restore HEAD after the rebase abort: ${String(e)}`;
	}
	return null;
}

/** git's own abort of the operation, sealed (see sealedStep and abortRebase); null on
 * success, else the error text. Success also requires the operation's state to be gone. */
export function abortOperation(
	mainPath: string,
	op: MainOp,
): Promise<string | null> {
	return sealedOperation(mainPath, op, "--abort");
}

/** git's own `--quit` of the operation, sealed (sealedStep): the state goes, while HEAD, the
 * index and the working tree stay as they are. Same result contract as abortOperation. The
 * stub has no live refs: a quit writes none, and a planted `rebase-merge/refs-to-delete`
 * would make git delete each named ref through them (OTTR-1479 security review). Writer
 * on a card worktree (settleStaleOps): the step removes the operation's state files, so
 * `anchor` derives the admin entry they resolve in and a turn-chosen git dir is refused
 * (openGitStub's anchor check) before any removal runs. */
export function quitOperation(
	dir: string,
	op: MainOp,
	anchor?: GitAnchor,
): Promise<string | null> {
	return sealedOperation(dir, op, "--quit", anchor);
}

async function sealedOperation(
	mainPath: string,
	op: MainOp,
	action: OpAction,
	anchor?: GitAnchor,
): Promise<string | null> {
	try {
		const stub = await openGitStub(mainPath, action === "--abort", anchor);
		if (!("run" in stub)) return gitError(stub, "git rev-parse");
		try {
			const err =
				op === "rebase" && action === "--abort"
					? await abortRebase(mainPath, stub, anchor)
					: await sealedStep(mainPath, stub, op, action, anchor);
			if (err !== null) return err;
		} finally {
			stub.close();
		}
		const names = OP_STATE.filter(([, o]) => o === op).map(([n]) => n);
		const paths = await gitPaths(mainPath, names, anchor);
		if (!Array.isArray(paths)) return paths.error;
		const left = names.filter(
			(_, i) => lstatOrNull(paths[i] as string) !== null,
		);
		return left.length === 0
			? null
			: `${left.join(", ")} still present after git ${op} ${action}`;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

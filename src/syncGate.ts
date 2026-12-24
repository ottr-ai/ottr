// The agent-data sync gate (docs/specs/agent-data-sync-gate.md): the board runs
// alate's sync.mjs against an immutable archive of the card branch's HEAD with
// its own rights, because the turn uid cannot read the alate checkout (OTTR-994)
// and must not be able to steer the installed bytes from the worktree disk. The
// record lands in the store before the turn sees it, so a report cites tracked
// data it cannot forge.
//
// The read gates (docs/specs/server-run-gates.md) answer the checks the install
// gate does not: `sync-projects` records the source and installed sha256 pair of
// every file of one project, and `agent-data-sync` runs ottr's agent-data-sync
// check against a commit. Both read a ref (the card's HEAD or main) and change
// no live file.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
	copyFile,
	lstat,
	mkdtemp,
	readdir,
	readFile,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import {
	AGENT_DATA_SYNC_HEADER,
	AGENT_DATA_SYNC_OK,
	agentDataProblems,
} from "./agentDataSync.ts";
import type {
	SyncGateFileHash,
	SyncGateKind,
	SyncGateRef,
	SyncGateRun,
	SyncGateSkip,
} from "./types.ts";
import { GIT_CONFIG_PINS, NO_EXT_DIFF, openGitStub } from "./worktree.ts";

/** The only project whose cards may run the gate: the data repo the sync installs. */
export const SYNC_GATE_PROJECT = "agent-data";

/** Hard cap on one gate run: a hung sync.mjs must not hold the route forever. */
export const GATE_TIMEOUT_MS = 10 * 60 * 1000;

/** Output cap per run; the tail beyond it is lost and `truncated` says so. */
export const GATE_OUTPUT_CAP = 8192;

/** The task log keeps the newest runs only, like the work check log. */
export const SYNC_GATE_LOG_CAP = 20;

/** Cap on the caller-requested extra hash set (sandbox_run's collect cap). */
export const SYNC_GATE_FILES_CAP = 16;

/** The skip reason when the gate declines to install stale bytes (OTTR-1305):
 *  the branch never changed the path and the installed twin carries fresher
 *  bytes than the branch's snapshot. */
export const STALE_SOURCE_SKIP_REASON =
	"stale source: unchanged in branch, twin differs";

/** A `sync-projects` target name: one plain directory name below projects/. */
export const SYNC_PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The gate home guard (OTTR-1466): a gate child runs with the server's own
 *  rights, so a home that resolves inside an agent layers tree would install
 *  into the live shared layer. A resolvable home with an ancestor `.alate`
 *  component refuses; a missing home stays tolerated here, and a relative
 *  home resolves against the cwd first. */
export function assertFlatGateHome(home: string): void {
	let resolved: string;
	try {
		resolved = realpathSync(home);
	} catch {
		return;
	}
	if (resolved.split(sep).includes(".alate"))
		throw new Error(
			`gate home ${home} resolves into an agent layers tree (${resolved}): a gate installs only into a flat home, never into an agent layer (OTTR-1466)`,
		);
}

/** The data-repo source of ottr's AGENTS.md: the file the agent-data-sync check
 *  compares against the ottr machine copy. */
const OTTR_AGENTS_SOURCE = "projects/ottr/AGENTS.md";

/** The gate target the route composes from its own deps: no path or name is
 *  hardcoded, so tests point every member at temp fixtures. */
export interface SyncGateTarget {
	/** The calling run's own project (must be `agent-data`). */
	project: string;
	/** The card's absolute worktree path (only the git object store is read). */
	worktree: string;
	/** The alate project checkout (holds sync.mjs). */
	alateDir: string;
	/** The workspace root: the parent of the project checkouts (installed twins). */
	workspaceRoot: string;
	/** The home the gate's child runs with: the base of the user-file and rules
	 *  twins. In production this is the server's own HOME (the shared worker home). */
	home: string;
	/** The card branch's fork-point sha; null skips nothing — the changed set comes
	 *  from the archive's commit, but the diff needs the fork point. */
	base: string | null;
	/** Caller-requested data-repo-relative paths to hash in addition to the branch's
	 *  changed files (validated by syncGateFilesError before the run). */
	extraFiles?: string[];
}

/** The members every read gate needs: the calling run's project (the queue key,
 *  must be `agent-data`), the card worktree whose object store holds both refs,
 *  the pinned child env (alate dir and home), and the ref to read. */
interface ReadGateTarget {
	project: string;
	worktree: string;
	alateDir: string;
	home: string;
	ref: SyncGateRef;
	/** With ref main: the commit to read instead of the live refs/heads/main
	 *  (the post-merge check pins the merged tip). */
	at?: string;
}

/** The `sync-projects` target: the hash pair of every file below
 *  projects/<dataProject>/ against its installed twin under workspaceRoot. */
export interface SyncProjectsTarget extends ReadGateTarget {
	workspaceRoot: string;
	dataProject: string;
}

/** The `agent-data-sync` target: the agent-data main checkout (its branch) and
 *  the ottr main checkout (its AGENTS.md machine copy). A null ottrDir means the
 *  ottr project is not registered; the gate records that refusal. */
export interface AgentDataSyncTarget extends ReadGateTarget {
	agentDataDir: string;
	ottrDir: string | null;
}

/** One gate request, as the route queues it. A target without `gate` is the
 *  OTTR-1267 install gate. */
export type SyncGateRequest =
	| (SyncGateTarget & { gate?: "sync" })
	| (SyncProjectsTarget & { gate: "sync-projects" })
	| (AgentDataSyncTarget & { gate: "agent-data-sync" });

/** The installed twin of one data-repo file, per the documented agent-data
 *  install contract (projects/<name>/<file> to the project checkout, user/<path>
 *  below the home, and a root <name>.md rule into .omp/agent/rules). Null when
 *  the data repo's contract maps the path nowhere — the gate then never hashes
 *  it, because there is no installed location to compare against. */
export function installedTwin(
	path: string,
	workspaceRoot: string,
	home: string,
): string | null {
	if (path.startsWith("projects/")) {
		const rest = path.slice("projects/".length);
		if (rest === "") return null;
		return join(workspaceRoot, rest);
	}
	if (path.startsWith("user/")) {
		const rest = path.slice("user/".length);
		if (rest === "") return null;
		return join(home, rest);
	}
	// A root <name>.md file is a global rule: the data repo ships one .md file per
	// rule name (agent-data AGENTS.md, "a global rule ... the root *.md file with
	// the same name").
	if (/^[^/]+\.md$/.test(path))
		return join(home, ".omp", "agent", "rules", path);
	return null;
}

/** Validates the caller-requested extra hash set: present, capped, plain relative
 *  paths (no traversal, no absolute), each mapped by the install contract. Route
 *  level: a bad entry refuses the request before any record exists. */
export function syncGateFilesError(files: unknown): string | null {
	if (files === undefined) return null;
	if (!Array.isArray(files))
		return "files must be a list of data-repo-relative paths";
	if (files.length > SYNC_GATE_FILES_CAP)
		return `files carries at most ${SYNC_GATE_FILES_CAP} paths`;
	for (const entry of files) {
		if (typeof entry !== "string" || entry.trim() === "")
			return "every files entry must be a non-empty string";
		const path = entry.trim();
		if (isAbsolute(path) || path.split(/[/\\]/).includes(".."))
			return `files entry must not traverse: ${path}`;
		if (path.startsWith("projects/") || path.startsWith("user/")) continue;
		if (!/^[^/]+\.md$/.test(path))
			return `files entry maps to no installed location: ${path}`;
	}
	return null;
}

/** The gate a request asked for, after parseSyncGateChoice validated it. */
export type SyncGateChoice =
	| { gate: Exclude<SyncGateKind, "sync-projects">; ref: SyncGateRef }
	| { gate: "sync-projects"; ref: SyncGateRef; project: string };

/** Validates the request body's gate choice (docs/specs/server-run-gates.md):
 *  `gate` defaults to `sync` and `ref` to `head`; the install gate takes only
 *  `head`; `project` is required for `sync-projects` and refused otherwise.
 *  Route level: a bad choice refuses the request before any record exists. */
export function parseSyncGateChoice(
	body: Record<string, unknown>,
): SyncGateChoice | { error: string } {
	const gate = body.gate ?? "sync";
	if (gate !== "sync" && gate !== "sync-projects" && gate !== "agent-data-sync")
		return { error: "gate must be sync, sync-projects or agent-data-sync" };
	const ref = body.ref ?? "head";
	if (ref !== "head" && ref !== "main")
		return { error: "ref must be head or main" };
	if (gate === "sync" && ref !== "head")
		return {
			error:
				"gate sync installs this card's HEAD only; ref main needs a read gate",
		};
	if (gate !== "sync-projects") {
		if (body.project !== undefined)
			return { error: "project applies only to gate sync-projects" };
		return { gate, ref };
	}
	if (
		typeof body.project !== "string" ||
		!SYNC_PROJECT_NAME_RE.test(body.project)
	)
		return {
			error:
				"gate sync-projects needs project: one name matching ^[A-Za-z0-9][A-Za-z0-9._-]*$",
		};
	return { gate, ref, project: body.project };
}

/** Appends one run to a task's log, keeping the newest SYNC_GATE_LOG_CAP records. */
export function appendSyncGateRun(
	log: readonly SyncGateRun[],
	run: SyncGateRun,
): SyncGateRun[] {
	const runs = [...log, run];
	return runs.length <= SYNC_GATE_LOG_CAP
		? runs
		: runs.slice(-SYNC_GATE_LOG_CAP);
}

/** sha256 of a file's bytes; null when it is missing or unreadable. */
export function sha256File(path: string): Promise<string | null> {
	return readFile(path)
		.then((bytes) => createHash("sha256").update(bytes).digest("hex"))
		.catch(() => null);
}

/** The env the gate and git children run with: an allowlist picked from the
 *  server's own env. The server env carries credentials (ALATE_API_KEY), and the
 *  gate's output lands in the store, so nothing else may ride along. HOME comes
 *  from the target so the child's install target equals the twin base. Proxy
 *  vars pass through: a sync.mjs that fetches must reach the board's egress. */
function gateEnv(alateDir: string, home: string): NodeJS.ProcessEnv {
	const passThrough = [
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_SYSTEM",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"NO_PROXY",
	] as const;
	const env: NodeJS.ProcessEnv = {
		ALATE_HOME: alateDir,
		HOME: home,
		PATH: process.env.PATH ?? "",
	};
	for (const key of passThrough) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

/** One pinned-env git query for board-owned checkouts: stdout bytes, or null
 *  when git fails (no repo, unknown ref, missing path). Null never fails the
 *  gate step that tolerates it. A turn-writable worktree never reaches this
 *  spawn — its config and attributes are planted content, so its queries run
 *  through sealedGitBytes instead. */
function gitBytes(
	cwd: string,
	args: string[],
	alateDir: string,
	home: string,
): Promise<Buffer | null> {
	const { promise, resolve } = Promise.withResolvers<Buffer | null>();
	// The R5-1 pins ride every spawn: a planted fsmonitor command must not run as
	// the server uid (the board's own git pins the same list, src/worktree.ts).
	// The pins cannot clear planted filter drivers, which is why turn-writable
	// trees take the sealed path above.
	const child = spawn("git", [...GIT_CONFIG_PINS, ...args], {
		cwd,
		env: gateEnv(alateDir, home),
		stdio: ["ignore", "pipe", "pipe"],
	});
	const chunks: Buffer[] = [];
	child.stdout?.on("data", (chunk: Buffer) => {
		chunks.push(chunk);
	});
	child.on("error", () => resolve(null));
	child.on("close", (code) =>
		resolve(code === 0 ? Buffer.concat(chunks) : null),
	);
	return promise;
}

/** gitBytes decoded as text, for queries whose output is a name or a sha. */
async function gitOut(
	cwd: string,
	args: string[],
	alateDir: string,
	home: string,
): Promise<string | null> {
	return (await gitBytes(cwd, args, alateDir, home))?.toString() ?? null;
}

/** One sealed git query on a turn-writable worktree (R5-1): gitBytes' pins clear
 *  the command names repo config can plant (fsmonitor, hooks, gpg), but no `-c`
 *  can clear a filter driver, and a tracked file's dirty stat data makes
 *  `git status` run the planted `filter.<driver>.clean` command as the server
 *  uid. The stub gitdir from openGitStub carries no repo config and no
 *  info/attributes, so a planted driver name resolves to nothing, while the
 *  checkout's own index, objects and refs still answer the query. The gate's
 *  allowlist env rides the spawn (like the sealed archive), and a missing blob
 *  fails the query instead of starting a promisor fetch. liveRefs must be true
 *  when args name a ref (`refs/heads/main`): the sealed stub's refs dir is
 *  empty, so ref names resolve only through the symlinked real refs. Null on
 *  any failure, like gitBytes. */
async function sealedGitBytes(
	worktree: string,
	args: string[],
	alateDir: string,
	home: string,
	liveRefs: boolean,
): Promise<Buffer | null> {
	const stub = await openGitStub(worktree, liveRefs);
	if (!("run" in stub)) return null;
	try {
		const env: NodeJS.ProcessEnv = {
			...gateEnv(alateDir, home),
			GIT_DIR: stub.dir,
			GIT_OBJECT_DIRECTORY: stub.objectsDir,
			GIT_INDEX_FILE: stub.indexFile,
			GIT_NO_LAZY_FETCH: "1",
		};
		const { promise, resolve } = Promise.withResolvers<Buffer | null>();
		const child = spawn("git", [...stub.pins, ...GIT_CONFIG_PINS, ...args], {
			cwd: worktree,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		child.on("error", () => resolve(null));
		child.on("close", (code) =>
			resolve(code === 0 ? Buffer.concat(chunks) : null),
		);
		return await promise;
	} finally {
		stub.close();
	}
}

/** Guards that run before the gate spawns. `status` carries `git status --porcelain`
 *  output when the tree is dirty, so the error names what the turn must commit. */
export type SyncGateGuard =
	| { ok: true }
	| { ok: false; error: string; status?: string };

/** Checks the worktree is a clean git tree: the evidence must describe the commit
 *  the run installs, and a dirty tree means the turn has not committed its work.
 *  The bytes themselves never come from this tree — the run installs an archive
 *  of HEAD — so index tricks (assume-unchanged edits, ignored files) cannot
 *  smuggle content past this guard into the install. */
export async function checkCleanWorktree(
	worktree: string,
	alateDir: string,
	home: string,
): Promise<SyncGateGuard> {
	// The status runs on the sealed stub: the worktree's .git/config and
	// info/attributes are turn-writable (R5-1), and a tracked file's dirty stat
	// data makes `git status` run a planted `filter.<driver>.clean` command as
	// the server uid — no `-c` pin can clear the driver. The stub seals only the
	// superproject's gitdir: a checked-out submodule gets a nested `git status`
	// on its own gitdir below .git/modules, which the turn plants the same way.
	// `--ignore-submodules=dirty` never starts that process and still reports a
	// moved submodule commit; a submodule's work-tree content is not part of the
	// archived commit (sealedGit callers pass the same flag).
	const out = await sealedGitBytes(
		worktree,
		["status", "--porcelain", "--ignore-submodules=dirty"],
		alateDir,
		home,
		false,
	);
	if (out === null) return { ok: false, error: "not a git worktree" };
	const status = out
		.toString("utf8")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.join("\n");
	if (status !== "")
		return { ok: false, error: "worktree not committed", status };
	return { ok: true };
}

/** Extracts an immutable snapshot of one commit into a fresh root-owned 0700
 *  temp dir: `git archive <sha>` piped into `tar -x`. The worktree's disk bytes
 *  never reach the snapshot, so assume-unchanged edits and ignored files cannot
 *  change what sync installs. The archive runs on the board's sealed git path
 *  (a stub gitdir from openGitStub, like sealedGit): the shared gitdir is
 *  turn-writable (R5-1) and `git archive` applies conversion filters, so a
 *  planted `filter.<driver>.smudge` plus a committed `.gitattributes` naming
 *  that driver would otherwise run the planted command as the server uid at
 *  extract time. The stub holds no repo config and no info/attributes, so the
 *  planted driver name resolves to nothing and the committed blob bytes reach
 *  the snapshot unchanged. The caller removes the dir. */
async function extractSnapshot(
	worktree: string,
	head: string,
	alateDir: string,
	home: string,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ottr-syncgate-snap-"));
	const stub = await openGitStub(worktree, false);
	if (!("run" in stub))
		throw new Error(`sealed archive failed: ${stub.stderr.trim()}`);
	// GIT_NO_LAZY_FETCH stays prohibited: a missing blob must fail the gate, not
	// start a promisor fetch whose transport the planted config could steer.
	const env: NodeJS.ProcessEnv = {
		...gateEnv(alateDir, home),
		GIT_DIR: stub.dir,
		GIT_OBJECT_DIRECTORY: stub.objectsDir,
		GIT_NO_LAZY_FETCH: "1",
	};
	try {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const archive = spawn(
			"git",
			[...stub.pins, ...GIT_CONFIG_PINS, "archive", head],
			{
				cwd: worktree,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const tar = spawn("tar", ["-x", "-C", dir], {
			stdio: ["pipe", "ignore", "pipe"],
		});
		let tarErr = "";
		tar.stderr?.on("data", (chunk: Buffer) => {
			tarErr += chunk.toString();
		});
		archive.stdout?.pipe(tar.stdin!);
		let archiveCode: number | null = null;
		let tarCode: number | null = null;
		let failed = false;
		const settle = (): void => {
			if (failed) return;
			if (archiveCode === null || tarCode === null) return;
			if (archiveCode !== 0)
				reject(new Error(`git archive exited ${archiveCode}`));
			else if (tarCode !== 0)
				reject(new Error(`tar exited ${tarCode}: ${tarErr.trim()}`));
			else resolve();
		};
		archive.on("error", (err) => {
			failed = true;
			reject(err);
		});
		tar.on("error", (err) => {
			failed = true;
			reject(err);
		});
		archive.on("close", (code) => {
			archiveCode = code;
			settle();
		});
		tar.on("close", (code) => {
			tarCode = code;
			settle();
		});
		await promise;
	} finally {
		stub.close();
	}
	return dir;
}

/** sha256 comparison for each requested data-repo path: the snapshot source
 *  against its installed twin. A path the install contract maps nowhere yields
 *  null twins and match false — the record shows why the evidence is missing.
 *  A source path through a symlink in the commit hashes as null: the bytes
 *  behind it are not committed source. */
async function fileHashes(
	target: Pick<SyncGateTarget, "workspaceRoot" | "home">,
	snapshot: string,
	paths: readonly string[],
): Promise<SyncGateFileHash[]> {
	return Promise.all(
		paths.map(async (path) => {
			const twin = installedTwin(path, target.workspaceRoot, target.home);
			const [sourceSha256, installedSha256] = await Promise.all([
				(await symlinkedComponent(snapshot, path)) === null
					? sha256File(join(snapshot, path))
					: Promise.resolve(null),
				twin === null ? Promise.resolve(null) : sha256File(twin),
			]);
			return {
				path,
				sourceSha256,
				installedSha256,
				match:
					sourceSha256 !== null &&
					installedSha256 !== null &&
					sourceSha256 === installedSha256,
			};
		}),
	);
}

/** Runs one bounded child and captures its combined output under the cap. */
function runChild(
	cwd: string,
	argv: string[],
	env: NodeJS.ProcessEnv,
): Promise<{
	code: number | null;
	output: string;
	truncated: boolean;
	spawnError?: string;
}> {
	const { promise, resolve } = Promise.withResolvers<{
		code: number | null;
		output: string;
		truncated: boolean;
		spawnError?: string;
	}>();
	let output = "";
	let truncated = false;
	let spawnError: string | undefined;
	const argv0 = argv[0];
	if (argv0 === undefined) {
		resolve({
			code: null,
			output: "",
			truncated: false,
			spawnError: "gate argv is empty",
		});
		return promise;
	}
	const child = spawn(argv0, argv.slice(1), {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const collect = (chunk: Buffer): void => {
		if (output.length >= GATE_OUTPUT_CAP) {
			truncated = true;
			return;
		}
		output += chunk.toString();
		if (output.length > GATE_OUTPUT_CAP) {
			output = output.slice(0, GATE_OUTPUT_CAP);
			truncated = true;
		}
	};
	child.stdout?.on("data", collect);
	child.stderr?.on("data", collect);
	const timer = setTimeout(() => {
		child.kill("SIGKILL");
	}, GATE_TIMEOUT_MS);
	child.on("error", (err) => {
		clearTimeout(timer);
		spawnError = err.message;
		resolve({ code: null, output, truncated, spawnError });
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		resolve({ code, output, truncated });
	});
	return promise;
}

/** The branch's changed files: the diff from the fork point to the pinned head
 *  sha (the commit the snapshot archives — never the mutable HEAD ref, which a
 *  commit landing mid-run would move), full tree; the hash set filters by the
 *  install contract's mappings afterwards. */
async function changedFiles(
	target: SyncGateTarget,
	head: string,
): Promise<string[]> {
	if (target.base === null) return [];
	const out = await sealedGitBytes(
		target.worktree,
		["diff", ...NO_EXT_DIFF, "--name-only", "-z", `${target.base}...${head}`],
		target.alateDir,
		target.home,
		false,
	);
	if (out === null) return [];
	// The -z format separates names with NUL and never quotes them, so each
	// entry equals the snapshot's raw path bytes: unicode, quotes, and
	// whitespace survive the membership check.
	return out
		.toString("utf8")
		.split("\0")
		.filter((path) => path !== "");
}

/** The first component of a data-repo-relative path that is a symlink in the
 *  snapshot, or null when none is (missing components count as none). A commit
 *  can carry a symlink (`projects` -> /elsewhere), and a gate that followed it
 *  would hash or overwrite files outside the commit and record them as
 *  committed source. */
async function symlinkedComponent(
	snapshot: string,
	rel: string,
): Promise<string | null> {
	let prefix = "";
	for (const part of rel.split("/")) {
		prefix = prefix === "" ? part : `${prefix}/${part}`;
		const info = await lstat(join(snapshot, prefix)).catch(() => null);
		if (info === null) return null;
		if (info.isSymbolicLink()) return prefix;
	}
	return null;
}

/** Every regular file the snapshot carries below one directory (`projects` for
 *  the staleness guard's candidate set, `projects/<name>` for sync-projects), as
 *  data-repo-relative paths; empty when the directory is absent or a component
 *  of it is a symlink. The walk never follows a symlink: directory entries come
 *  from lstat-type dirents, so a linked file or directory is skipped. */
async function snapshotFiles(
	snapshot: string,
	root: string,
): Promise<string[]> {
	if ((await symlinkedComponent(snapshot, root)) !== null) return [];
	const out: string[] = [];
	const walk = async (rel: string): Promise<void> => {
		const entries = await readdir(join(snapshot, rel), { withFileTypes: true });
		for (const entry of entries) {
			const child = `${rel}/${entry.name}`;
			if (entry.isDirectory()) await walk(child);
			else if (entry.isFile()) out.push(child);
		}
	};
	const top = await lstat(join(snapshot, root)).catch(() => null);
	if (top?.isDirectory()) await walk(root);
	return out;
}

/** A record builder for one gate run: it stamps the gate's identity fields, the
 *  start time and the duration onto every record the run returns. */
function gateRecorder(
	tag: Pick<SyncGateRun, "gate" | "ref" | "project">,
): (
	run: Omit<SyncGateRun, "at" | "durationMs" | "gate" | "ref" | "project">,
) => SyncGateRun {
	const startedAt = Date.now();
	return (run) => ({
		...tag,
		...run,
		at: startedAt,
		durationMs: Date.now() - startedAt,
	});
}

/** The record body of a gate that never reached its check. */
function refusal(error: string, head?: string) {
	return {
		...(head !== undefined ? { head } : {}),
		code: null,
		output: "",
		truncated: false,
		files: [],
		error,
	};
}

/** One gate step: guards, an immutable HEAD snapshot, the sync.mjs run inside it,
 *  the per-file hashes against the installed twins, and the tracked record.
 *  Refusals record too, so every attempt is store data. */
export async function runSyncGate(
	target: SyncGateTarget,
): Promise<SyncGateRun> {
	const record = gateRecorder({ gate: "sync", ref: "head" });
	try {
		assertFlatGateHome(target.home);
	} catch (err) {
		return record(refusal(err instanceof Error ? err.message : String(err)));
	}
	if (target.project !== SYNC_GATE_PROJECT)
		return record({
			code: null,
			output: "",
			truncated: false,
			files: [],
			error: `sync_gate runs only on ${SYNC_GATE_PROJECT} cards`,
		});
	const syncMjs = join(target.alateDir, "sync.mjs");
	if (!existsSync(syncMjs))
		return record({
			code: null,
			output: "",
			truncated: false,
			files: [],
			error: `no sync.mjs at ${syncMjs}; register the alate project first`,
		});
	const clean = await checkCleanWorktree(
		target.worktree,
		target.alateDir,
		target.home,
	);
	if (!clean.ok)
		return record({
			code: null,
			output: "",
			truncated: false,
			files: [],
			error: clean.status ? `${clean.error}:\n${clean.status}` : clean.error,
		});
	const headOut = await sealedGitBytes(
		target.worktree,
		["rev-parse", "HEAD"],
		target.alateDir,
		target.home,
		false,
	);
	const head = headOut?.toString("utf8").trim().split("\n")[0]?.trim() ?? "";
	if (!/^[0-9a-f]{40}$/.test(head))
		return record({
			code: null,
			output: "",
			truncated: false,
			files: [],
			error: "cannot resolve the branch head; no snapshot to install",
		});
	const snapshot = await extractSnapshot(
		target.worktree,
		head,
		target.alateDir,
		target.home,
	);
	try {
		// The branch's changed set before the child runs: the staleness guard
		// needs it, and the post-run hash set reuses it. Pinned to the archived
		// commit, so a commit landing mid-run cannot reclassify the snapshot.
		const changed = new Set(await changedFiles(target, head));
		// The staleness guard (OTTR-1305): a branch forked before a mapped
		// projects/ file gained its current content carries stale bytes at HEAD,
		// and sync would install them over the fresher installed twin. For each
		// unchanged path whose snapshot bytes differ from its twin, the gate
		// replaces the snapshot bytes with the twin's own bytes, so the child
		// cannot install anything stale at that path — at worst it rewrites the
		// twin's own bytes. user/ files and root rules keep the plain behavior.
		const skipped: SyncGateSkip[] = [];
		const skipFiles: SyncGateFileHash[] = [];
		for (const path of await snapshotFiles(snapshot, "projects")) {
			if (changed.has(path)) continue;
			const twin = installedTwin(path, target.workspaceRoot, target.home);
			if (twin === null) continue;
			const [sourceSha256, installedSha256] = await Promise.all([
				sha256File(join(snapshot, path)),
				sha256File(twin),
			]);
			if (
				sourceSha256 === null ||
				installedSha256 === null ||
				sourceSha256 === installedSha256
			)
				continue;
			skipped.push({ path, reason: STALE_SOURCE_SKIP_REASON });
			skipFiles.push({ path, sourceSha256, installedSha256, match: false });
			await copyFile(twin, join(snapshot, path));
		}
		// The child runs `--data .` at the snapshot: the documented command, pointed
		// at immutable archive bytes instead of the worktree's disk.
		const result = await runChild(
			snapshot,
			["node", syncMjs, "--data", "."],
			gateEnv(target.alateDir, target.home),
		);
		const paths = new Set<string>();
		for (const path of changed) {
			if (installedTwin(path, target.workspaceRoot, target.home) !== null)
				paths.add(path);
		}
		for (const path of target.extraFiles ?? []) paths.add(path.trim());
		// A skipped path's files entry is already recorded with the pre-run hashes
		// (the stale source against the twin), so the child run must not re-hash it.
		for (const skip of skipped) paths.delete(skip.path);
		const files = [
			...skipFiles,
			...(await fileHashes(target, snapshot, [...paths])),
		];
		return record({
			head,
			code: result.code,
			output: result.output,
			truncated: result.truncated,
			files,
			...(skipped.length > 0 ? { skipped } : {}),
			...(result.spawnError !== undefined ? { error: result.spawnError } : {}),
		});
	} finally {
		await rm(snapshot, { recursive: true, force: true }).catch(() => {});
	}
}

/** Resolves a read gate's ref to a commit sha. `head` keeps the clean-worktree
 *  guard (the evidence must describe a commit); `main` reads no worktree state,
 *  so no guard applies. A pinned `at` sha (the post-merge check's merged tip)
 *  replaces the live ref read, so a later move of main cannot change what the
 *  record describes. */
async function resolveGateRef(
	t: ReadGateTarget,
): Promise<{ head: string } | { error: string }> {
	if (t.ref === "head") {
		const clean = await checkCleanWorktree(t.worktree, t.alateDir, t.home);
		if (!clean.ok)
			return {
				error: clean.status ? `${clean.error}:\n${clean.status}` : clean.error,
			};
	}
	const rev =
		t.ref === "main" && t.at !== undefined
			? `${t.at}^{commit}`
			: t.ref === "head"
				? "HEAD"
				: "refs/heads/main";
	// refs/heads/main names a branch: the sealed stub resolves ref names only
	// through its symlinked real refs, so liveRefs rides this read.
	const out = await sealedGitBytes(
		t.worktree,
		["rev-parse", rev],
		t.alateDir,
		t.home,
		rev.startsWith("refs/"),
	);
	const head = out?.toString("utf8").trim().split("\n")[0]?.trim() ?? "";
	if (!/^[0-9a-f]{40}$/.test(head))
		return { error: `cannot resolve ${rev} to a commit; nothing to read` };
	return { head };
}

/** A read gate's output: one line each with a trailing newline, as a child
 *  prints it, under the install gate's cap. */
function gateOutput(lines: readonly string[]): {
	output: string;
	truncated: boolean;
} {
	const output = `${lines.join("\n")}\n`;
	return output.length > GATE_OUTPUT_CAP
		? { output: output.slice(0, GATE_OUTPUT_CAP), truncated: true }
		: { output, truncated: false };
}

/** The `sync-projects` gate: the source and installed sha256 pair of every file
 *  below projects/<dataProject>/ at the ref's commit. It reads an archive of the
 *  commit and the installed twins, and writes nothing outside its temp dir. */
export async function runSyncProjectsGate(
	target: SyncProjectsTarget,
): Promise<SyncGateRun> {
	const record = gateRecorder({
		gate: "sync-projects",
		ref: target.ref,
		project: target.dataProject,
	});
	if (target.project !== SYNC_GATE_PROJECT)
		return record(refusal(`sync_gate runs only on ${SYNC_GATE_PROJECT} cards`));
	const resolved = await resolveGateRef(target);
	if ("error" in resolved) return record(refusal(resolved.error));
	const { head } = resolved;
	const snapshot = await extractSnapshot(
		target.worktree,
		head,
		target.alateDir,
		target.home,
	);
	try {
		const root = `projects/${target.dataProject}`;
		const linked = await symlinkedComponent(snapshot, root);
		if (linked !== null)
			return record(
				refusal(
					`${linked} is a symlink at ${target.ref} ${head}; the gate reads only committed files, never a link target`,
					head,
				),
			);
		const paths = (await snapshotFiles(snapshot, root)).sort();
		if (paths.length === 0)
			return record(
				refusal(`no files under ${root}/ at ${target.ref} ${head}`, head),
			);
		const files = await fileHashes(target, snapshot, paths);
		const lines = files.map((f) => {
			const status = f.match
				? "match"
				: f.installedSha256 === null
					? "missing"
					: "differ";
			return `${status} ${f.path} source=${f.sourceSha256} installed=${f.installedSha256 ?? "missing"}`;
		});
		const differ = files.filter((f) => !f.match).length;
		lines.push(
			`sync-projects ${target.dataProject} at ${target.ref} ${head}: ${files.length} files, ${differ} differ`,
		);
		return record({
			head,
			code: differ === 0 ? 0 : 1,
			...gateOutput(lines),
			files,
		});
	} finally {
		await rm(snapshot, { recursive: true, force: true }).catch(() => {});
	}
}

/** The `agent-data-sync` gate: ottr's agent-data-sync check (the shared
 *  agentDataProblems), with the source bytes read from the ref's commit instead
 *  of the live agent-data checkout. It only reads. */
export async function runAgentDataSyncGate(
	target: AgentDataSyncTarget,
): Promise<SyncGateRun> {
	const record = gateRecorder({ gate: "agent-data-sync", ref: target.ref });
	if (target.project !== SYNC_GATE_PROJECT)
		return record(refusal(`sync_gate runs only on ${SYNC_GATE_PROJECT} cards`));
	if (target.ottrDir === null)
		return record(
			refusal(
				"the ottr project is not registered; no AGENTS.md machine copy to compare",
			),
		);
	const resolved = await resolveGateRef(target);
	if ("error" in resolved) return record(refusal(resolved.error));
	const { head } = resolved;
	const machinePath = join(target.ottrDir, "AGENTS.md");
	const sourcePath = `${head}:${OTTR_AGENTS_SOURCE}`;
	const [branch, source, machine] = await Promise.all([
		gitOut(
			target.agentDataDir,
			["branch", "--show-current"],
			target.alateDir,
			target.home,
		),
		sealedGitBytes(
			target.worktree,
			["show", ...NO_EXT_DIFF, sourcePath],
			target.alateDir,
			target.home,
			false,
		),
		readFile(machinePath).catch(() => null),
	]);
	const problems = agentDataProblems({
		branch: branch?.trim() ?? "",
		machine,
		source,
		machinePath,
		sourcePath,
	});
	const sourceSha256 =
		source === null ? null : createHash("sha256").update(source).digest("hex");
	const installedSha256 =
		machine === null
			? null
			: createHash("sha256").update(machine).digest("hex");
	return record({
		head,
		code: problems.length === 0 ? 0 : 1,
		// The check's own console lines: the ok line, or the header and each
		// problem indented as `console.error(" ", problem)` prints it.
		...gateOutput(
			problems.length === 0
				? [AGENT_DATA_SYNC_OK]
				: [AGENT_DATA_SYNC_HEADER, ...problems.map((p) => `  ${p}`)],
		),
		files: [
			{
				path: OTTR_AGENTS_SOURCE,
				sourceSha256,
				installedSha256,
				match: sourceSha256 !== null && sourceSha256 === installedSha256,
			},
		],
	});
}

/** Gate runs serialize per project: sync.mjs installs into live state, so two
 *  concurrent runs for one project would race its manifests, and a read gate
 *  must never hash a half install. In-process only; the board is one server
 *  process. */
const chains = new Map<string, Promise<unknown>>();

/** Serialized entry point: queues this run behind the project's previous one,
 *  whichever gate either run is. */
export function runSyncGateQueued(
	request: SyncGateRequest,
): Promise<SyncGateRun> {
	const run = (): Promise<SyncGateRun> => {
		switch (request.gate) {
			case "sync-projects":
				return runSyncProjectsGate(request);
			case "agent-data-sync":
				return runAgentDataSyncGate(request);
			default:
				return runSyncGate(request);
		}
	};
	const previous = chains.get(request.project) ?? Promise.resolve();
	const next = previous.then(run, run);
	chains.set(
		request.project,
		next.then(
			() => undefined,
			() => undefined,
		),
	);
	return next;
}

/** The workspace root for a registered project checkout: its parent dir. */
export function workspaceRootFor(projectPath: string): string {
	return dirname(projectPath);
}

/** The post-merge check (docs/specs/server-run-gates.md): after the board's own
 *  fast-forward of agent-data main, the read gates run at the merged tip. One
 *  `sync-projects` run for each project the merge changed below projects/, and
 *  `agent-data-sync` when the merge changed projects/ottr/AGENTS.md. Empty when
 *  the merge changed no project file. A changed set the gate cannot list records
 *  an error run, never an empty pass. */
export async function runPostMergeGates(o: {
	/** The agent-data main checkout: its object store holds the merged tip. */
	repo: string;
	alateDir: string;
	home: string;
	workspaceRoot: string;
	ottrDir: string | null;
	/** The main tip before the fast-forward; null when unknown. */
	before: string | null;
	/** The merged tip the fast-forward recorded. */
	tip: string;
}): Promise<SyncGateRun[]> {
	// A throw flows to the settle's catch, which logs the failed post-merge run.
	assertFlatGateHome(o.home);
	const out =
		o.before === null
			? null
			: await gitOut(
					o.repo,
					[
						"diff",
						...NO_EXT_DIFF,
						"--name-only",
						"-z",
						`${o.before}..${o.tip}`,
					],
					o.alateDir,
					o.home,
				);
	if (out === null)
		return [
			gateRecorder({ gate: "sync-projects", ref: "main" })(
				refusal(
					`cannot list the files the merge changed (${o.before ?? "unknown base"}..${o.tip})`,
					o.tip,
				),
			),
		];
	const paths = out.split("\0").filter((path) => path !== "");
	const changed = new Set<string>();
	for (const path of paths) {
		const name = /^projects\/([^/]+)\//.exec(path)?.[1];
		if (name !== undefined && SYNC_PROJECT_NAME_RE.test(name))
			changed.add(name);
	}
	const common = {
		project: SYNC_GATE_PROJECT,
		worktree: o.repo,
		alateDir: o.alateDir,
		home: o.home,
		ref: "main" as const,
		at: o.tip,
	};
	const runs: SyncGateRun[] = [];
	for (const dataProject of [...changed].sort())
		runs.push(
			await runSyncGateQueued({
				...common,
				gate: "sync-projects",
				workspaceRoot: o.workspaceRoot,
				dataProject,
			}),
		);
	if (paths.includes(OTTR_AGENTS_SOURCE))
		runs.push(
			await runSyncGateQueued({
				...common,
				gate: "agent-data-sync",
				agentDataDir: o.repo,
				ottrDir: o.ottrDir,
			}),
		);
	return runs;
}

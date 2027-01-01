import type { Stats } from "node:fs";
import {
	closeSync,
	constants,
	cpSync,
	existsSync,
	fstatSync,
	futimesSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { childDatabaseEnv, stripServerChildEnv } from "./childEnv.ts";
import {
	adminEntryContentsProblem,
	adminEntryProblem,
	appendLineBelow,
	copyBelow,
	type Dir,
	moveBelow,
	openDir,
	openExclusive,
	pointerIs,
	readBelow,
	readRegular,
	readRegularNoFollow,
	removeBelow,
	renameProven,
	trustedAnchor,
	writeBelow,
} from "./confine.ts";
import { errmsg } from "./errmsg.ts";
import { githubHost, hostMatcher, isGithubRepoHost } from "./githubHost.ts";
import { type CommitIdentity, identityArgs } from "./gitIdentity.ts";
import { stripRepoRelocatingEnv } from "./gitRepoEnv.ts";
import { platform } from "./platform/index.ts";
import type { ProjectStore } from "./store.ts";
import {
	fixLayoutOwners,
	isolationEnabled,
	projectTurnUid,
	STALE_LOCK_MIN_AGE_MS,
} from "./turnUid.ts";
import type { DiffFileStat, KeptChoice } from "./types.ts";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Fast git binary path. On Windows, PATH often resolves through wrapper exes (scoop shims,
 * Git for Windows' cmd\git.exe) that re-exec the real binary and add ~0.4 s per spawn, while
 * the native mingw64\bin\git.exe in the same install costs ~0.05 s. `resolved` is injectable for tests.
 */
let gitExeOverride: string | null = null;
/** Test seam for the spawn binary (the setRefGuarded pattern): every git() spawn
 * runs this path while it is set. Production never sets it. */
export function setGitExeForTests(path: string | null): void {
	gitExeOverride = path;
}

export function gitExe(resolved: string | null = Bun.which("git")): string {
	if (gitExeOverride !== null) return gitExeOverride;
	if (!resolved) return "git";
	if (process.platform !== "win32") return resolved;
	// A scoop shim is a stub exe whose sibling <name>.shim (no .exe) names the real binary.
	const shimPath = `${resolved.replace(/\.exe$/i, "")}.shim`;
	const exe = existsSync(shimPath)
		? (readFileSync(shimPath, "utf8").match(/^path\s*=\s*(.+)$/m)?.[1] ?? "")
				.trim()
				.replace(/^"+|"+$/g, "") || resolved
		: resolved;
	// Prefer the native binaries over a cmd\ or bin\ wrapper in the same install. Resolve scoop's
	// `current` junction first: spawning through the junction costs ~0.2 s more per call.
	let base = exe;
	try {
		base = realpathSync(exe);
	} catch {
		// missing binary: keep the given path
	}
	const root = path.dirname(path.dirname(base));
	return (
		[
			path.join(root, "mingw64", "bin", "git.exe"),
			path.join(root, "bin", "git.exe"),
		].find((c) => c !== exe && existsSync(c)) ?? exe
	);
}

/**
 * Reads one child pipe into memory. Without a byte cap it buffers everything. With
 * `maxBytes` it keeps the first `maxBytes`, then kills the child and keeps draining the
 * pipe (discarding) so the child can never block on a full pipe: truncated output is
 * success, because the caller asked for a bounded read.
 */
async function readPiped(
	proc: { kill(): unknown },
	stream: ReadableStream<Uint8Array>,
	maxBytes: number | undefined,
): Promise<{ text: string; truncated: boolean }> {
	if (maxBytes === undefined)
		return { text: await new Response(stream).text(), truncated: false };
	const reader = stream.getReader();
	const dec = new TextDecoder();
	let text = "";
	let total = 0;
	let truncated = false;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value === undefined || value.length === 0) continue;
		total += value.length;
		if (truncated) continue;
		if (total > maxBytes) {
			const keep = Math.max(0, maxBytes - (total - value.length));
			text += dec.decode(value.subarray(0, keep), { stream: true });
			truncated = true;
			proc.kill();
			continue;
		}
		text += dec.decode(value, { stream: true });
	}
	return { text: text + dec.decode(), truncated };
}

/**
 * One piped spawn, shared by git() and runGh(). `timeout` (Bun 1.4) bounds a hung child:
 * Bun kills it and `exited` resolves non-zero, so no caller can wait forever. `input` is
 * written to the child's stdin (then closed) before the readers run, so a command that
 * reads stdin (git cat-file --batch-check) stays one spawn; the readers start first, so
 * a big input and a big output cannot deadlock on full pipes. `maxOutputBytes` caps the
 * bytes buffered from each pipe: past the cap the child is killed and `code` reports 0
 * with the truncated output (a caller that needs a complete output must not pass a cap).
 */
export async function spawnPiped(
	argv: string[],
	cwd: string | undefined,
	timeoutMs: number,
	env: Record<string, string | undefined> = process.env,
	input?: string,
	maxOutputBytes?: number,
): Promise<GitResult> {
	const proc = Bun.spawn(argv, {
		cwd,
		// Explicit: the caller picks the env; Bun's default would be this process's boot env
		// (git scopes GH_TOKEN to network subcommands via gitEnv; gh keeps it for its API).
		env: childDatabaseEnv(env),
		stdin: input === undefined ? "ignore" : "pipe",
		stdout: "pipe",
		stderr: "pipe",
		// Stryker disable next-line BooleanLiteral: no test can see a console window, and the mutant would flash one per git call
		windowsHide: true,
		timeout: timeoutMs,
	});
	const read = Promise.all([
		readPiped(proc, proc.stdout, maxOutputBytes),
		readPiped(proc, proc.stderr, maxOutputBytes),
	]);
	if (input !== undefined && proc.stdin !== null && proc.stdin !== undefined) {
		proc.stdin.write(input);
		proc.stdin.end();
	}
	const [out, errOut] = await read;
	const code = await proc.exited;
	return {
		code: out.truncated || errOut.truncated ? 0 : code,
		stdout: out.text,
		stderr: errOut.text,
	};
}

/** Git subcommands that touch the network and so need GH_TOKEN for their credential helper; every other board git runs without it. `lfs` is here because `git lfs push` uploads to the origin over the same credentials as `git push` (OTTR-1058). */
const NETWORK_GIT: Record<string, true> = {
	clone: true,
	fetch: true,
	"ls-remote": true,
	lfs: true,
	pull: true,
	push: true,
};

/** Git subcommands that write nothing below `.git`: the board's git runs them without
 * the layout-owner restore that follows every other subcommand (restoreLayoutOwners). */
const READ_ONLY_GIT: Record<string, true> = {
	blame: true,
	"cat-file": true,
	"check-ignore": true,
	"check-ref-format": true,
	cherry: true,
	// The board's config writes land in `.git/config`, a server part, or in a stub.
	config: true,
	"count-objects": true,
	describe: true,
	diff: true,
	"diff-files": true,
	"diff-index": true,
	"diff-tree": true,
	"for-each-ref": true,
	"format-patch": true,
	grep: true,
	log: true,
	"ls-files": true,
	"ls-remote": true,
	"ls-tree": true,
	"merge-base": true,
	"name-rev": true,
	"range-diff": true,
	"rev-list": true,
	"rev-parse": true,
	shortlog: true,
	show: true,
	"show-ref": true,
	var: true,
	"verify-pack": true,
	version: true,
};

/** The board's registered project checkouts (name = the turn uid's project name). */
let layoutProjects: () => Iterable<{ name: string; path: string }> = () => [];

/** Wires the registered projects for restoreLayoutOwners (server boot). */
export function setLayoutOwnerProjects(
	projects: () => Iterable<{ name: string; path: string }>,
): void {
	layoutProjects = projects;
}

/**
 * OTTR-1485: the board's git runs as root, so a ref, object, or worktree index it
 * writes in a turn part of a project's `.git` (refs/heads/ott, refs/remotes, objects,
 * worktrees/<card>) is root-owned until the supervisor's owner repair a tick later. Right
 * after a write in a registered project's checkout (`dir` is the project dir or a path
 * below it, a card worktree included), this sets the layout owner of every drifted path
 * (fixLayoutOwners). No-op off root and outside a registered project. A failed restore
 * is logged; the supervisor's repair stays the safety net and reports the drift.
 */
export function restoreLayoutOwners(dir: string): void {
	if (!isolationEnabled()) return;
	const at = path.resolve(dir);
	for (const p of layoutProjects()) {
		const root = path.resolve(p.path);
		if (at !== root && !at.startsWith(root + path.sep)) continue;
		try {
			fixLayoutOwners(root, projectTurnUid(p.name));
		} catch (err) {
			console.warn(
				`layout owner restore in ${root} failed: ${errmsg(err)}; the supervisor repairs it`,
			);
		}
		return;
	}
}

/**
 * Flags the board puts right after the subcommand. Repo config a work turn planted (R5-1)
 * can name a command in keys no `-c` can clear: `diff.external` (an empty value makes git
 * fail, not skip it), `diff.<driver>.textconv`/`command` (driver names come from planted
 * attributes) and `remote.<name>.uploadpack`/`receivepack` (git keeps the first value it
 * reads). Command-line flags outrank all of them. The flags reach only this git process, not
 * the child git a submodule diff, fetch or push starts, and a submodule's config is
 * worker-writable too: so the board never recurses into submodules either.
 */
export const NO_EXT_DIFF = [
	"--no-ext-diff",
	"--no-textconv",
	"--submodule=short",
];
/** The R5-1 command-line config pins every board-side git spawn rides: a work
 *  turn can write the repo's .git/config or a planted .gitconfig, and these
 *  outrank both (fsmonitor commands, hooks, signing programs, cookie jars,
 *  gc/maintenance that follows symlinks, dubious-ownership refusals). Shared by
 *  the board's own git() and every server-side git spawn outside it. */
export const GIT_CONFIG_PINS: readonly string[] = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"commit.gpgSign=false",
	"-c",
	"tag.gpgSign=false",
	"-c",
	"gpg.program=false",
	"-c",
	"gpg.x509.program=false",
	"-c",
	"gpg.ssh.program=false",
	"-c",
	"gc.auto=0",
	"-c",
	"maintenance.auto=false",
	"-c",
	"safe.directory=*",
];
const UPLOAD_PACK = [
	"--upload-pack=git-upload-pack",
	"--no-recurse-submodules",
];
const PINNED_ARGS: Record<string, readonly string[]> = {
	diff: NO_EXT_DIFF,
	log: NO_EXT_DIFF,
	show: NO_EXT_DIFF,
	clone: UPLOAD_PACK,
	fetch: UPLOAD_PACK,
	"ls-remote": ["--upload-pack=git-upload-pack"],
	pull: UPLOAD_PACK,
	push: ["--receive-pack=git-receive-pack", "--recurse-submodules=no"],
};

/**
 * Child env for one board git call: GH_TOKEN only when the subcommand touches the network
 * (finding the subcommand skips `-c <k>=<v>` global pairs). Work turns share the workspace
 * and home volumes the board runs git in and can write its repo's .git/config or the home
 * .gitconfig (R5-1), so local subcommands never carry the token where planted config or
 * hooks could reach it.
 *
 * Credential boundary: network subcommands get the per-host auth env (tokens + ssh key)
 * from the resolver (or an explicit authEnv, which replaces the resolver). Local
 * subcommands get neither, and every credential name is stripped so a worker's boot env
 * cannot leak into them. `GIT_AUTH_ENV_NAME` must match gitHosts.ts `GIT_AUTH_ENV_RE`.
 */
export const GIT_AUTH_ENV_NAME =
	/^(GIT_ASKPASS|GIT_SSH_COMMAND|GIT_ALLOW_PROTOCOL|GIT_PROXY_COMMAND|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d+|OTTR_GIT_(USER|TOKEN)_\d+)$/;

/**
 * The auto gc/maintenance pins every git on a board host carries: auto gc or
 * maintenance prunes stale worktree admin entries, and git (2.47) follows a
 * symlinked admin entry when it deletes one, emptying the link's target
 * (guardAdminEntries). Worker turns own their project's whole .git (OTTR-994),
 * so the board's git pins both keys off inside GIT_CONFIG_PINS, and every root
 * local session inherits them as command-scope env config (runner.ts
 * appendGitPins reads this pair list — the argv form cannot ride an env) — in
 * the 2026-11-22 incident shape the link's target was /dev/null itself. The
 * two keys here and the gc entries of GIT_CONFIG_PINS must stay the same.
 */
export const GIT_GC_PINS: ReadonlyArray<readonly [string, string]> = [
	["gc.auto", "0"],
	["maintenance.auto", "false"],
];

let networkAuthResolver: (cwd: string) => Record<string, string> = () => ({});
export function setNetworkGitAuth(
	fn: (cwd: string) => Record<string, string>,
): void {
	networkAuthResolver = fn;
}
export function networkGitAuth(cwd: string): Record<string, string> {
	return networkAuthResolver(cwd);
}

/** One hosted network git call's auth: the env, and the redaction list of the project that
 * owns cwd (every token the board minted for it, docs/specs/hosted-mode.md section 6). */
export interface HostedNetworkAuth {
	env: Record<string, string>;
	secrets: readonly string[];
}

/** Hosted mode's per-project git credential; createHostedGitAuth in gitHosts.ts builds it. */
export interface HostedGitAuth {
	network(cwd: string, args: readonly string[]): Promise<HostedNetworkAuth>;
	/** The auth for a clone of a project that is not registered yet: minted for (name, remote). */
	pending(name: string, remote: string): Promise<HostedNetworkAuth>;
	/** The token for a gh call of the project that owns cwd; null when there is none. */
	ghToken(cwd: string, remote: string): Promise<string | null>;
}

/** Set: network git asks it instead of the resolver above. null on every self-hosted board. */
let hostedAuth: HostedGitAuth | null = null;
export function setHostedGitAuth(a: HostedGitAuth | null): void {
	hostedAuth = a;
}
export function hostedGitAuth(): HostedGitAuth | null {
	return hostedAuth;
}

/** Deletes every git host credential name in place: GH_TOKEN, GITHUB_TOKEN,
 * GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN and the `GIT_AUTH_ENV_NAME` set. Local
 * board git and every worker turn run without them; a turn may hold only the delivered
 * read-only token (docs/specs/turn-read-token.md). */
export function stripGitAuthEnv(env: Record<string, string | undefined>): void {
	delete env.GH_TOKEN;
	delete env.GITHUB_TOKEN;
	delete env.GH_ENTERPRISE_TOKEN;
	delete env.GITHUB_ENTERPRISE_TOKEN;
	for (const k of Object.keys(env)) {
		if (GIT_AUTH_ENV_NAME.test(k)) delete env[k];
	}
}

/** Proxy URL variable names (`i` flag covers the lower-case twins); NO_PROXY is a host
 * list, never a URL with credentials, and never matches. */
const PROXY_URL_ENV = /^(HTTPS?_PROXY|ALL_PROXY)$/i;

/** Rewrites every proxy URL variable in place without its userinfo: the corporate proxy's
 * `http://user:pass@proxy:8080` becomes `http://proxy:8080`, so no turn env carries the
 * credentials. A value without userinfo, or without a `scheme://` authority to hang a
 * userinfo on (`user:pass@proxy:8080`, `http:proxy:8080`), stays byte-identical: never
 * mangle a proxy value the strip cannot read confidently. */
export function stripProxyCredentials(
	env: Record<string, string | undefined>,
): void {
	for (const k of Object.keys(env)) {
		if (!PROXY_URL_ENV.test(k)) continue;
		const value = env[k];
		if (value === undefined) continue;
		const stripped = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/?#]*@/i, "$1");
		if (stripped !== value) env[k] = stripped;
	}
}

export function gitEnv(
	args: readonly string[],
	auth: Record<string, string> = {},
): Record<string, string | undefined> {
	const env = { ...process.env };
	// The board's git always names its repo through the cwd argument and path arguments, never
	// through ambient env: a server or test process that inherited GIT_DIR (a git hook launch)
	// would otherwise redirect every `git -C <project>` call to that gitdir (OTTR-1162). Calls
	// that need them pass them as the explicit env below, which merges after this strip.
	stripRepoRelocatingEnv(env);
	// Ambient ident vars (a turn env carries the worker's GIT_AUTHOR_*/GIT_COMMITTER_* pair)
	// outrank every config scope, so an inherited pair would silently override the identity
	// this call pins with -c (observed 2026-11-21: the worker session's GIT_COMMITTER_NAME=Ottr
	// beat rebaseTargetBranch's Settings pin). The board's identity comes from identityArgs or
	// config, never from inherited env; a caller that needs one passes it in the explicit env
	// below, which merges after this strip.
	for (const k of [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
	])
		delete env[k];
	let sub = "";
	let isNetwork = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-c") {
			i++; // global option: its value is a config line, not the subcommand
			continue;
		}
		if (a && !a.startsWith("-")) {
			sub = a;
			isNetwork = NETWORK_GIT[sub] === true;
			break;
		}
	}
	if (isNetwork) {
		Object.assign(env, auth);
	} else {
		stripGitAuthEnv(env);
		// The transport pins mirror sealedGit's explicit env and cap a fetch that starts
		// anyway.
		env.GIT_SSH_COMMAND = "ssh -F /dev/null -o BatchMode=yes";
		env.GIT_ALLOW_PROTOCOL = "https:ssh";
	}
	// A command that hits a missing object must fail, not start the lazy promisor fetch
	// git spawns for it: that fetch re-reads the repo config a worker writes (R5-1) and
	// runs its planted remote.<name>.uploadpack as the transport. A local command has no
	// pin on that fetch, and a network command's PINNED_ARGS do not reach the in-process
	// fetch either (probe 2026-11-26, git 2.47.3: a planted uploadpack ran inside a
	// push's auth env), so the prohibition covers both branches. It sits after the auth
	// merge; no resolver auth env carries the name. sealedGit re-enables the fetch
	// ("0"): the lazy blob fetch of a partial clone is its job, through its stub gitdir
	// and pinned ssh.
	env.GIT_NO_LAZY_FETCH = "1";
	// OTTR-1493: a merge agent can write refs/replace/<sha> in the turn-uid-owned main
	// checkout (R5-1), and git then substitutes that object in every read there — the
	// merge-hold gate's tree diffs, rev-parse and rev-list included — so one replaced tip
	// or tree makes a smuggled push set read back as the approved change. The board never
	// uses replace refs, so every spawn reads real objects only.
	env.GIT_NO_REPLACE_OBJECTS = "1";
	return childDatabaseEnv(env);
}

/**
 * Run git; never throws for non-zero exit. Bounded: default ceiling 10 min; callers with
 * slow ops (clone, a big remote fetch) pass a larger timeoutMs. `env` adds to the child env.
 * `maxOutputBytes` caps the bytes buffered from each pipe (spawnPiped): past the cap the
 * child is killed and the truncated output reports code 0.
 */
export async function git(
	args: string[],
	cwd: string,
	timeoutMs = 10 * 60_000,
	authEnv?: Record<string, string>,
	env: Record<string, string> = {},
	input?: string,
	maxOutputBytes?: number,
	/** True leaves the layout owner restore to a later call of the same sequence: the
	 * paths stay root-owned while root still writes them. */
	deferOwnerRestore = false,
	/** The cwd the network auth resolves against (hosted project lookup, the network
	 * auth resolver). Defaults to cwd; an isolated push runs in a throwaway gitdir and
	 * passes the real checkout here, so its credentials stay the project's. */
	authCwd?: string,
): Promise<GitResult> {
	let at = -1;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-c") {
			i++;
			continue;
		}
		if (a && !a.startsWith("-")) {
			at = i;
			break;
		}
	}
	const sub = at < 0 ? "" : (args[at] as string);
	const isNetwork = NETWORK_GIT[sub] === true;
	// A planted http.<url>.cookieFile/saveCookies beats the generic pair below: git's URL
	// match keeps the longest match across sources, and specificity outranks scope. Every
	// http(s) URL the call names outright therefore gets its own clear — the exact URL is
	// the most specific pattern possible, and command-line config wins the equal-specificity
	// tie. A call that names a remote instead reads its URL from repo config, which no -c
	// can enumerate (docs/WORKERS.md residual).
	const urlClears: string[] = [];
	if (isNetwork) {
		for (let i = 0; i < args.length; i++) {
			if (args[i] === "-c") {
				i++;
				continue;
			}
			const a = args[i];
			if (
				a !== undefined &&
				/^https?:\/\//.test(a) &&
				!urlClears.includes(`http.${a}.cookieFile=`)
			) {
				urlClears.push(
					"-c",
					`http.${a}.cookieFile=`,
					"-c",
					`http.${a}.saveCookies=false`,
				);
			}
		}
	}
	const authFor = authCwd ?? cwd;
	const hosted =
		isNetwork && authEnv === undefined && hostedAuth !== null
			? await hostedAuth.network(authFor, args)
			: null;
	const auth = isNetwork
		? (authEnv ?? hosted?.env ?? networkGitAuth(authFor))
		: {};
	// The redaction list is fixed at spawn: the stored secrets now, plus the tokens this call
	// itself carries. A token rotated or removed while the call runs stays redacted in its output.
	const list = [
		...secrets,
		...(hosted?.secrets ?? []),
		...Object.entries(auth)
			.filter(([k]) => /^OTTR_GIT_TOKEN_\d+$/.test(k))
			.map(([, v]) => v),
	];
	const r = await spawnPiped(
		[
			gitExe(),
			// Command-line config outranks repo and global config, so config a work turn planted
			// in the shared workspace or home volume (R5-1) cannot run an fsmonitor command, a
			// hook or a signing program in the board's git, which holds GH_TOKEN. The board never
			// signs, and a planted log.showSignature or signed commit can only reach `false`.
			// PINNED_ARGS covers the diff and pack keys -c cannot clear. Filter drivers need
			// sealedGit. Residual: network subcommands still read credential.helper and
			// core.sshCommand from planted config (docs/WORKERS.md).
			...GIT_CONFIG_PINS,
			// Auto gc/maintenance prunes stale worktree admin entries, and git follows a symlinked
			// entry when it deletes one (guardAdminEntries): the board's git never runs either.

			// OTTR-1176: main checkouts are turn-uid-owned (OTTR-994 chowns them for a
			// run) and an image roll recreated the server while the ownership was mid
			// change, so a branch read died with "detected dubious ownership" before the
			// new boot seeded the board gitconfig. Command-line config is protected
			// config for safe.directory, so the trust rides every spawn and survives a
			// missing, empty or stale GIT_CONFIG_GLOBAL file.
			// libcurl rewrites http.cookieFile as a Netscape cookie jar after a successful
			// network fetch: a planted cookieFile + saveCookies would replace any file the
			// board git can write (the server-only databases included) with a cookie jar.
			// The empty path reads no cookie file and writes no jar.
			"-c",
			"http.cookieFile=",
			"-c",
			"http.saveCookies=false",
			...urlClears,
			...args.slice(0, at + 1),
			...(PINNED_ARGS[sub] ?? []),
			...args.slice(at + 1),
		],
		cwd,
		timeoutMs,
		{ ...gitEnv(args, auth), ...env },
		input,
		maxOutputBytes,
	);
	// A status with --no-optional-locks (every sealedGit run) writes no index refresh. A
	// symbolic-ref with one name and no -d/--delete only reads: restoring after it would
	// hand a fresh worktree's admin entry to the turn before its checkout (OTTR-1559).
	// `tag --list` only reads: the release chip runs it for each project every 5 s, and a
	// restore looks at every file below `.git`.
	const readOnly =
		READ_ONLY_GIT[sub] === true ||
		(sub === "status" && args.includes("--no-optional-locks")) ||
		(sub === "tag" && args[at + 1] === "--list") ||
		(sub === "symbolic-ref" &&
			!args.includes("-d") &&
			!args.includes("--delete") &&
			args.slice(at + 1).filter((a) => !a.startsWith("-")).length === 1);
	if (!readOnly && !deferOwnerRestore) restoreLayoutOwners(cwd);
	// Network git carries host tokens, and a remote may echo one back: its output reaches task
	// logs and API errors, so stored secrets never leave this function raw.
	if (!isNetwork || list.length === 0) return r;
	return {
		...r,
		stdout: redact(r.stdout, list),
		stderr: redact(r.stderr, list),
	};
}

let secrets: readonly string[] = [];

/** Stores the redaction list for one app lifetime (every stored git host token). */
export function setGitSecrets(s: readonly string[]): void {
	secrets = [...s];
}

export function gitSecrets(): readonly string[] {
	return secrets;
}

/** Repo-local core keys that git probes at init (file modes, symlinks, case, Unicode, line
 * endings). The stub copies them, so status reads the files as the repo's own git does.
 * They steer only git's builtin conversion, never a command. */
const PROBED_CORE =
	"^core\\.(filemode|symlinks|ignorecase|precomposeunicode|autocrlf|eol)$";

/** One board-owned stub gitdir over a checkout's files. A work turn can write the shared
 * gitdir (R5-1). Its config defines filter drivers (`filter.<d>.clean`/`smudge`/`process`)
 * under names that planted attributes pick, so no `-c` can clear them, and git reads
 * `$GIT_DIR/info/attributes` above every override. The stub instead holds: HEAD as the
 * board resolved it (symbolic when HEAD is unborn, so an unborn repo keeps the same seal),
 * the checkout's own index and objects, a copy of the main checkout's info/exclude, no
 * repo config and no info/attributes. Tracked .gitattributes still apply, but they can
 * only name drivers of system, global or command-line config (git-lfs); a name planted in
 * the repo config resolves to nothing and git passes the content through unchanged.
 * `liveRefs=false` seals reads: the stub's refs dir is empty, so ref names never resolve
 * and callers pass shas. `liveRefs=true` seals the main-checkout writes (OTTR-1038):
 * `refs/` and `packed-refs` are symlinked in, so `reset` and `rebase` move the real
 * branch while the planted config and attributes stay unread; reflog entries land in the
 * stub and die with it. A partial clone's promisor remote (name, url, filter) is copied,
 * so a missing blob still fetches lazily; that fetch reads the stub too, never the
 * planted remote keys (uploadpack, sshCommand, helpers), and its ssh runs pinned
 * (`ssh -F /dev/null -o BatchMode=yes`, transports https:ssh), so the shared home ssh
 * config never reaches it. Returns the failed trust check's GitResult instead of a stub. */
export interface GitStub {
	/** The stub gitdir; an in-progress rebase state copy lands here for the abort path. */
	dir: string;
	/** The repo's real object store: the stub holds no objects of its own. A caller
	 *  that spawns its own git child on the stub gitdir (the sync gate's sealed
	 *  archive) passes it as GIT_OBJECT_DIRECTORY, exactly like run() does. */
	objectsDir: string;
	/** The index file run() reads and writes. A caller that spawns its own git child on
	 *  the stub gitdir passes it as GIT_INDEX_FILE, so status-class commands read the
	 *  checkout's own staged state; run() sets the same value. On an anchored stub this
	 *  is the stub's private working copy (OTTR-1603): the open pre-copies the admin
	 *  entry's index into it for reads, and a writesIndex run re-copies it under the
	 *  entry's index.lock and installs its own change back through the held descriptor,
	 *  so the child git never resolves a turn-writable index path. */
	indexFile: string;
	/** The argv prefix every run() call rides before the caller's args; the same
	 *  child-spawning callers pass it too. */
	pins: readonly string[];
	/** One git call on the stub; never throws for a non-zero exit. A run that
	 *  deliberately changes the index passes `{ writesIndex: true }`: on an anchored
	 *  stub it then holds the admin entry's index.lock, copies the entry's index in
	 *  under that lock, and installs its own index change back through the held
	 *  descriptor. Every other run is a read: it takes no entry lock and installs
	 *  nothing — the stub's index copy dies with the stub. A read may pass
	 *  `indexFile` to point GIT_INDEX_FILE at a private index inside the stub (the
	 *  half-done-checkout recovery seeds and diffs one); a write run always works
	 *  on the stub's own copy, because its install compares that copy. */
	run(
		args: string[],
		opts?: { writesIndex?: boolean; indexFile?: string },
	): Promise<GitResult>;
	/** Installs the real admin entry's HEAD through the held descriptor
	 *  (writeRepoHead's replace-through-a-fresh-exclusive-file protocol, fd-backed).
	 *  Present on anchored stubs only; undefined otherwise. */
	writeHead?(content: string): void;
	/** Deletes the stub. Every caller runs it, on every path. */
	close(): void;
}

/** The board-derived git admin entry of a linked card worktree: built from the project's
 * main checkout and the card worktree name, two values the board owns. A worktree's .git
 * pointer file, its admin entry and its commondir file are turn-writable (R5-1), so a
 * sealed git call that WRITES in the worktree's git parts derives this pair, checks the
 * pointer chain against it, and refuses anything else. */
export interface GitAnchor {
	/** The project's main checkout (board-owned; its .git is the repository's common dir). */
	mainPath: string;
	/** The card worktree's admin-entry name (the worktree dir's basename). */
	worktreeName: string;
}

/** Builds the anchor for a card worktree path the board itself chose. */
export function gitAnchor(mainPath: string, worktreePath: string): GitAnchor {
	return { mainPath, worktreeName: path.basename(worktreePath) };
}

/** The failed pointer check as a GitResult, with the refusal named. */
function anchorRefusal(why: string): GitResult {
	return {
		code: 128,
		stdout: "",
		stderr: `the worktree's git pointer chain is unsafe: ${why}; refused`,
	};
}

/** Absolute-path spellings of `p` (git's Windows build writes forward slashes), like the
 * release publication check. */
export function pathSpellings(p: string): string[] {
	return process.platform === "win32" ? [p, p.replaceAll("\\", "/")] : [p];
}

/**
 * Checks a linked worktree's pointer chain against the board-derived admin entry and
 * returns the dirs the sealed stub must use: `admin` (the entry itself) and `common`
 * (the repository's shared gitdir). Every file the check reads must hold exactly the
 * bytes the board's own git wrote, read without following a symlink and capped
 * (pointerIs, adminEntryProblem in src/confine.ts):
 *
 * - `<worktree>/.git` holds `gitdir: <main>/.git/worktrees/<name>` — a pointer at the
 *   main checkout's git dir, another card's entry, or a symlink is refused here;
 * - the entry is the real admin entry of `main`'s repository, its `commondir` holds
 *   exactly `../..`, it carries no per-worktree config, and its index is absent (the
 *   fresh `--no-checkout` entry) or a regular file with one link — a planted link
 *   would take the sealed writers' GIT_INDEX_FILE write outside the entry
 *   (OTTR-1603);
 * - the entry's `gitdir` back-pointer holds the worktree's `.git` path (a plain path,
 *   no `gitdir: ` prefix — git's format, probed 2026-12-25).
 *
 * Nothing after this check re-reads the `.git` pointer: the caller uses only the
 * returned paths, and every git spawn it starts pins GIT_DIR to the stub. The entry
 * itself is used only through `held` (OTTR-1603): a same-project process can rename
 * the turn-owned entry and plant a symlink at its path while this call runs, so the
 * walk opens it with O_DIRECTORY|O_NOFOLLOW, the check re-reads the entry's files
 * through that descriptor, and the writers install the index and HEAD through it —
 * a swap degrades the call, it never redirects a write to another gitdir.
 */
export async function anchoredGitDirs(
	worktreePath: string,
	anchor: GitAnchor,
): Promise<{ admin: string; common: string; held: Dir } | GitResult> {
	// Git writes realpaths into both pointer files: a project registered through a
	// symlinked root (link/repo) keeps the link component in every path the board
	// derived, and resolve() does not resolve links, so the expected bytes come from
	// realpathSync and stay exact (OTTR-1602). Unresolvable paths fail closed.
	let mainReal: string;
	let wtReal: string;
	try {
		mainReal = realpathSync(anchor.mainPath);
		wtReal = realpathSync(worktreePath);
	} catch (e) {
		return anchorRefusal(
			`the anchor cannot be resolved (${(e as Error).message})`,
		);
	}
	const admin = path.join(mainReal, ".git", "worktrees", anchor.worktreeName);
	const common = path.join(mainReal, ".git");
	if (
		!pathSpellings(admin).some((p) =>
			pointerIs(path.join(worktreePath, ".git"), `gitdir: ${p}`),
		)
	)
		return anchorRefusal(
			`the .git file does not hold exactly "gitdir: ${admin}"`,
		);
	const problem = adminEntryProblem(admin, common);
	if (problem !== null) return anchorRefusal(`the admin entry: ${problem}`);
	let held: Dir;
	try {
		// The walk starts at the resolved anchor so its per-component no-symlink walk
		// can reach the resolved admin path (a symlinked project root would otherwise
		// never match, OTTR-1602).
		held = openDir(path.join(mainReal, ".git", "worktrees"), admin);
	} catch (e) {
		return anchorRefusal(`the admin entry: ${(e as Error).message}`);
	}
	const heldProblem = adminEntryContentsProblem(
		held.at("commondir"),
		held.at("config.worktree"),
		held.at("index"),
	);
	const back = path.join(wtReal, ".git");
	const backHoldsWorktree =
		heldProblem === null &&
		pathSpellings(back).some((p) => pointerIs(held.at("gitdir"), p));
	if (heldProblem !== null || !backHoldsWorktree) {
		held.close();
		return anchorRefusal(
			heldProblem !== null
				? `the admin entry: ${heldProblem}`
				: `the admin entry's gitdir file does not hold exactly "${back}"`,
		);
	}
	return { admin, common, held };
}

/** The stub's trust check: validates the object format and resolves the stub HEAD form.
 * Returns the failed GitResult instead of the inputs when the repo cannot be trusted. */
interface StubInputs {
	gitDir: string;
	common: string;
	format: string;
	stubHead: string;
}

async function stubInputs(
	worktreePath: string,
	liveRefs: boolean,
	info: GitResult,
	dirEnv: Record<string, string> | undefined,
): Promise<StubInputs | GitResult> {
	const [gitDir = "", common = "", format = "", head = ""] =
		info.stdout.split("\n");
	// Both values land in the stub's files: a planted objectformat must not inject config lines.
	if (!/^(sha1|sha256)$/.test(format)) {
		// A broken repo keeps its real error; a planted format string fails closed.
		if (info.code !== 0) return info;
		return {
			code: 128,
			stdout: "",
			stderr: `unexpected git rev-parse output: ${info.stdout.trim()}`,
		};
	}
	// An unborn HEAD must not turn the seal off: a work turn can leave HEAD unborn
	// while the index keeps every staged entry (`git checkout --orphan`, a
	// hand-written HEAD ref), so plain status would still hash dirty files there.
	// The stub keeps HEAD symbolic — the empty-tree base git itself uses for an
	// unborn branch — so the sealed call answers as plain git would. Anything that
	// is neither a sha nor a real symbolic ref fails closed.
	let stubHead = `${head}\n`;
	if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
		const unborn = await git(
			["symbolic-ref", "HEAD"],
			worktreePath,
			undefined,
			undefined,
			dirEnv,
		);
		const name = unborn.stdout.trim();
		if (unborn.code !== 0 || !/^refs\/\S+$/.test(name))
			return {
				code: 128,
				stdout: "",
				stderr: `unexpected git rev-parse output: ${info.stdout.trim()}`,
			};
		stubHead = `ref: ${name}\n`;
	} else if (liveRefs) {
		// A born symbolic HEAD stays symbolic on the stub: resetBranchTo's own contract
		// check reads `symbolic-ref --short HEAD`, and a detached stub HEAD would fail it
		// for every caller. A really detached HEAD stays a sha here, and that check fails
		// on it exactly as plain git does.
		const sym = await git(
			["symbolic-ref", "HEAD"],
			worktreePath,
			undefined,
			undefined,
			dirEnv,
		);
		const name = sym.stdout.trim();
		if (sym.code === 0 && /^refs\/\S+$/.test(name)) stubHead = `ref: ${name}\n`;
	}
	return { gitDir, common, format, stubHead };
}

/** Copies the promisor remote (name, url, filter) into the stub config, so a partial
 * clone still fetches a missing blob lazily; that fetch reads the stub too, never the
 * planted remote keys. Null on success, else the failing GitResult. */
async function copyPromisorConfig(
	stubConfig: string,
	worktreePath: string,
	dirEnv: Record<string, string> | undefined,
): Promise<GitResult | null> {
	const pc = await git(
		[
			"config",
			"-z",
			"--get-regexp",
			"^(extensions\\.partialclone|remote\\..*\\.(url|promisor|partialclonefilter))$",
		],
		worktreePath,
		undefined,
		undefined,
		dirEnv,
	);
	const entries = pc.stdout
		.split("\0")
		.filter(Boolean)
		.map((kv) => {
			const nl = kv.indexOf("\n");
			return nl < 0 ? [kv, ""] : [kv.slice(0, nl), kv.slice(nl + 1)];
		});
	const remoteOf = (k: string, v: string) =>
		k === "extensions.partialclone"
			? v
			: k.slice("remote.".length, k.lastIndexOf("."));
	const promisors = new Set(
		entries
			.filter(
				([k = "", v = ""]) =>
					k === "extensions.partialclone" ||
					(k.endsWith(".promisor") && /^(true|yes|on|1)$/i.test(v)),
			)
			.map(([k = "", v = ""]) => remoteOf(k, v)),
	);
	// git config --file escapes every value: a planted name or url cannot add config lines.
	for (const [k = "", v = ""] of entries) {
		if (!promisors.has(remoteOf(k, v))) continue;
		const w = await git(
			["config", "--file", stubConfig, "--add", k, v],
			path.dirname(stubConfig),
		);
		if (w.code !== 0) return w;
	}
	return null;
}

/** The copy cap for the admin entry's index (OTTR-1638): a real index of several
 * hundred thousand entries stays far below it, and a planted oversized file fails
 * closed at stat instead of being read whole on the board thread. */
const INDEX_COPY_CAP = 64 * 1024 * 1024;
/** The fixed bytes git writes ahead of every index entry (v2, v3 and v4); names and
 * pads only add. The header's declared entry count must fit the file under it. */
const INDEX_ENTRY_MIN = 62;
/** When this server process started, back-computed from the monotonic uptime: an
 * admin-entry index.lock with an older mtime was left by a board process that is gone
 * (SIGKILL, OOM kill, container restart mid-run), never by this one or anything alive now. */
const serverProcessStart = Date.now() - process.uptime() * 1000;

/** Reads the admin entry's index through the held descriptor for the stub's private
 * copy (OTTR-1638). Refuses a non-regular entry, a size past `cap`, and a file that
 * does not start with a git index v2-4 header whose declared entry count fits the
 * size: a planted sparse bomb is refused by stat or by its first 12 bytes, never read
 * whole. Undefined when the entry has no index yet (the fresh --no-checkout entry). */
function readEntryIndex(
	held: Dir,
	cap: number,
): { bytes: Buffer; second: number } | undefined {
	let fd: number;
	try {
		fd = openSync(
			held.at("index"),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new Error("it is a symlink");
		throw e;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error("it is not a regular file");
		if (st.size > cap)
			throw new Error(`${st.size} bytes exceeds the ${cap}-byte copy cap`);
		const bytes = Buffer.allocUnsafe(st.size);
		let n = 0;
		while (n < bytes.length) {
			const r = readSync(fd, bytes, n, bytes.length - n, null);
			if (r === 0) break;
			n += r;
		}
		if (n < 12) throw new Error(`truncated at ${n} bytes`);
		if (bytes.toString("latin1", 0, 4) !== "DIRC")
			throw new Error("its first bytes are not the DIRC signature");
		const version = bytes.readUInt32BE(4);
		if (version < 2 || version > 4)
			throw new Error(`unsupported index version ${version}`);
		const entries = bytes.readUInt32BE(8);
		if (n < 12 + entries * INDEX_ENTRY_MIN)
			throw new Error(
				`its declared entry count ${entries} does not fit ${n} bytes`,
			);
		return { bytes: bytes.subarray(0, n), second: mtimeSecond(st) };
	} finally {
		closeSync(fd);
	}
}

/** The second of an index write, which every copy of the index must keep. git compares
 * the times of a file in whole seconds, so it finds an edit of equal size in the second
 * of the last index write only by the time of the index. A later time hides the edit,
 * and a checkout overwrites it. */
const mtimeSecond = (st: Stats): number => Math.floor(st.mtimeMs / 1000);

/**
 * Removes the admin entry's stale index.lock through the held descriptor (OTTR-1638) and
 * returns the removal's warn line, null when there was no provably dead lock. A board
 * process killed during a sealed run leaves its index.lock in the admin entry, and git
 * refuses every later writer until it goes. Remove it only when it cannot belong to
 * anybody alive now: a regular file with one link, owned by the server uid (a turn-owned
 * lock never matches), with an mtime before this server process started. Without uid
 * isolation the server and the turn share a uid, so the owner check proves nothing there
 * and removeStaleLock's age rule joins: only a lock minutes old may go. Every other case
 * waits out the caller's lock budget and fails before any worktree file changed.
 */
function removeStaleEntryLock(held: Dir): string | null {
	const st = lstatSync(held.at("index.lock"), { throwIfNoEntry: false });
	if (
		st === undefined ||
		!st.isFile() ||
		st.nlink !== 1 ||
		st.uid !== (process.getuid?.() ?? -1) ||
		st.mtimeMs >= serverProcessStart ||
		(!isolationEnabled() && Date.now() - st.mtimeMs < STALE_LOCK_MIN_AGE_MS)
	)
		return null;
	try {
		unlinkSync(held.at("index.lock"));
	} catch {
		// Gone between the stat and the unlink, or refused: the retry answers it.
		return null;
	}
	const line = `removed the stale index.lock of a killed board process in ${held.path} (mtime ${new Date(st.mtimeMs).toISOString()})`;
	console.warn(line);
	return line;
}

/**
 * Removes a stale admin-entry index.lock without opening a stub (OTTR-1665). A board
 * process killed during a sealed run leaves its index.lock in the card worktree's admin
 * entry, and the turn's own `git add` then refuses until it goes — but the usual merge
 * and work turn starts open no anchored stub: settleStaleOps returned before its stub
 * when no operation is in progress (the normal case), and a createWorktree retry reuses
 * the tree and skips checkoutFresh. This runs the same owner and age rules as
 * openGitStub's clear, through the anchored walk's held descriptor, and closes it.
 * Returns the removal's warn line, null when there was no lock to remove; throws when
 * the anchor check refuses the worktree, like every turn-start prep step.
 */
export async function clearStaleWorktreeLock(
	worktreePath: string,
	anchor: GitAnchor,
): Promise<string | null> {
	const checked = await anchoredGitDirs(worktreePath, anchor);
	if (!("admin" in checked)) throw new Error(checked.stderr.trim());
	try {
		return removeStaleEntryLock(checked.held);
	} finally {
		checked.held.close();
	}
}

export async function openGitStub(
	worktreePath: string,
	liveRefs: boolean,
	anchor?: GitAnchor,
): Promise<GitStub | GitResult> {
	// The anchor check runs first and alone: when it passes, GIT_DIR pins every git read
	// below to the stub, so no git call re-follows the turn-writable .git pointer, and
	// the stub's objects and refs paths are the derived pair, never the rev-parse
	// answer. The admin entry itself is held open (anchoredGitDirs) and reached only
	// through that descriptor afterwards (OTTR-1603): the index lives privately in the
	// stub and run() installs it back through the fd, so a rename-and-plant of the
	// entry mid-call cannot redirect a write.
	let derived: { admin: string; common: string; held: Dir } | null = null;
	if (anchor !== undefined) {
		const checked = await anchoredGitDirs(worktreePath, anchor);
		if (!("admin" in checked)) return checked;
		derived = checked;
	}
	// OTTR-1638: the held descriptor lives from here on, so this try/finally starts
	// right after the open: the trust-check return below, a throw under it, and a
	// failed stub build all release the entry lock this call created and close the
	// held fd, instead of leaking one fd per call. A built stub belongs to its
	// caller, whose close() runs the same release.
	const held: Dir | null = derived === null ? null : derived.held;
	let indexLockFd: number | null = null;
	// One stale-lock attempt per stub open: a lock this call removed is gone, and a lock
	// a later run of the same stub finds again belongs to somebody live now (a turn's
	// git add, or another board process) — only the 2 s wait below may answer it.
	let staleEntryLockTried = false;
	const clearStaleEntryLock = (): boolean => {
		if (held === null || staleEntryLockTried) return false;
		staleEntryLockTried = true;
		return removeStaleEntryLock(held) !== null;
	};
	const acquireIndexLock = async (): Promise<GitResult | null> => {
		if (held === null || indexLockFd !== null) return null;
		// Git waits out a live index.lock too; past this budget the call fails before
		// any worktree file changed, and the caller retries, like it would on the
		// child's own lock error.
		const deadline = Date.now() + 2_000;
		for (;;) {
			try {
				indexLockFd = openExclusive(held, "index.lock");
				return null;
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST")
					return {
						code: 128,
						stdout: "",
						stderr: `the admin entry's index is locked: ${(e as Error).message}`,
					};
				if (clearStaleEntryLock()) continue;
				if (Date.now() > deadline)
					return {
						code: 128,
						stdout: "",
						stderr: `the admin entry's index is locked: ${(e as Error).message}`,
					};
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 100);
				await promise;
			}
		}
	};
	const releaseIndexLock = (): void => {
		if (held === null || indexLockFd === null) return;
		try {
			unlinkSync(held.at("index.lock"));
		} catch {
			// gone by the install's rename, or already removed
		}
		closeSync(indexLockFd);
		indexLockFd = null;
	};
	let stubPath: string | null = null;
	let built: GitStub | null = null;
	try {
		// Reads clear it too: a merge turn or a git add must not wait for a board write.
		clearStaleEntryLock();
		const dirEnv = derived === null ? undefined : { GIT_DIR: derived.admin };
		const info = await git(
			[
				"rev-parse",
				"--path-format=absolute",
				"--git-dir",
				"--git-common-dir",
				"--show-object-format",
				"HEAD",
			],
			worktreePath,
			undefined,
			undefined,
			dirEnv,
		);
		const inputs = await stubInputs(worktreePath, liveRefs, info, dirEnv);
		if (!("stubHead" in inputs)) return inputs;
		const { format, stubHead } = inputs;
		// With an anchor the derived pair replaces rev-parse's answers: the pointer was
		// verified once above and is never consumed again, and `held` pins the entry's
		// inode for every write.
		const gitDir = derived !== null ? derived.admin : inputs.gitDir;
		const common = derived !== null ? derived.common : inputs.common;
		const probed = await git(
			["config", "-z", "--get-regexp", PROBED_CORE],
			worktreePath,
			undefined,
			undefined,
			dirEnv,
		);
		const keep = probed.stdout
			.split("\0")
			.filter(Boolean)
			.flatMap((kv) => ["-c", kv.replace("\n", "=")]);
		const stub = mkdtempSync(path.join(tmpdir(), "ottr-git-"));
		stubPath = stub;
		if (liveRefs) {
			// Writes go through: a ref update on the stub lands in the real refs store, and
			// git takes its ref locks inside the symlinked dir, so a concurrent board git on
			// the same checkout stays serialized with the real index.lock. A read still
			// gains no repo config line or info/attributes from it.
			symlinkSync(path.join(common, "refs"), path.join(stub, "refs"));
			const packed = path.join(common, "packed-refs");
			if (existsSync(packed))
				symlinkSync(packed, path.join(stub, "packed-refs"));
		} else {
			mkdirSync(path.join(stub, "refs"));
		}
		mkdirSync(path.join(stub, "info"));
		writeFileSync(path.join(stub, "HEAD"), stubHead);
		writeFileSync(
			path.join(stub, "config"),
			`[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = ${format}\n`,
		);
		try {
			// A git exclude file is small; the cap refuses a planted oversized one.
			writeFileSync(
				path.join(stub, "info", "exclude"),
				readRegular(path.join(common, "info", "exclude"), 1024 * 1024),
			);
		} catch (e) {
			if (!(e instanceof Error && "code" in e && e.code === "ENOENT"))
				return { code: 128, stdout: "", stderr: String(e) };
		}
		// Promisor remotes: extensions.partialClone and every remote.<name>.promisor=true.
		const pc = await copyPromisorConfig(
			path.join(stub, "config"),
			worktreePath,
			dirEnv,
		);
		if (pc !== null) return pc;
		const pins: readonly string[] = [
			"--no-optional-locks",
			...keep,
			// git-lfs finds its object cache through the gitdir, which is now the stub.
			"-c",
			`lfs.storage=${path.join(common, "lfs")}`,
		];
		// OTTR-1603: on an anchored stub the child never resolves the turn-writable index
		// path. The entry's index is pre-copied into the stub for reads; a write run
		// re-copies it under the entry's index.lock, works on that copy, and installs only
		// its own change back through the held descriptor under git's own index.lock name,
		// so the turn's plain git stays excluded during the install.
		const stubIndex = path.join(stub, "index");
		const copyIndexIn = (from: Dir): Buffer | undefined => {
			const index = readEntryIndex(from, INDEX_COPY_CAP);
			if (index === undefined) {
				rmSync(stubIndex, { force: true });
				return undefined;
			}
			writeFileSync(stubIndex, index.bytes);
			utimesSync(stubIndex, index.second, index.second);
			return index.bytes;
		};
		if (held !== null) {
			// Validated before any read of the body (OTTR-1638): a planted sparse bomb
			// fails closed here, before git runs and before any worktree file changes.
			try {
				copyIndexIn(held);
			} catch (e) {
				return {
					code: 128,
					stdout: "",
					stderr: `the admin entry's index: ${(e as Error).message}`,
				};
			}
		}
		const runIndex = held !== null ? stubIndex : path.join(gitDir, "index");
		const writeAll = (fd: number, bytes: Buffer): void => {
			for (let off = 0; off < bytes.length; )
				off += writeSync(fd, bytes, off, bytes.length - off);
		};
		const stubIndexBytes = (): Buffer | undefined => {
			try {
				return readFileSync(stubIndex);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw e;
			}
		};
		const installIndex =
			held === null
				? null
				: async (before: Buffer | undefined): Promise<GitResult | null> => {
						const after = stubIndexBytes();
						// Install only what this run changed (OTTR-1638): the compare base
						// is the copy this write run took under the entry's index.lock, so
						// the entry cannot change under the run and a plain git add that
						// staged before the lock came down survives the install.
						if (
							before !== undefined &&
							after !== undefined &&
							before.equals(after)
						)
							return null;
						if (after === undefined) return null;
						const lockFd = indexLockFd;
						if (lockFd === null)
							return {
								code: 128,
								stdout: "",
								stderr: "the admin entry's index lock is not held",
							};
						try {
							writeAll(lockFd, after);
							const second = mtimeSecond(statSync(stubIndex));
							futimesSync(lockFd, second, second);
							renameProven(held, "index.lock", "index", lockFd);
						} catch (e) {
							releaseIndexLock();
							return {
								code: 128,
								stdout: "",
								stderr: `cannot install the admin entry's index: ${(e as Error).message}`,
							};
						}
						closeSync(lockFd);
						indexLockFd = null;
						return null;
					};
		const writeHead =
			held === null
				? undefined
				: (content: string): void => {
						const tmp = "HEAD.ottr-recovery";
						try {
							unlinkSync(held.at(tmp));
						} catch (e) {
							if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
						}
						const fd = openExclusive(held, tmp);
						try {
							writeAll(fd, Buffer.from(content, "utf8"));
							renameProven(held, tmp, "HEAD", fd);
						} catch (e) {
							try {
								unlinkSync(held.at(tmp));
							} catch {
								// the rename proof already removed it
							}
							throw e;
						} finally {
							closeSync(fd);
						}
						// The install created HEAD as root after the run's own restore: hand the
						// entry back, the same contract every server-side write follows.
						if (anchor !== undefined) restoreLayoutOwners(anchor.mainPath);
					};
		built = {
			dir: stub,
			objectsDir: path.join(common, "objects"),
			indexFile: runIndex,
			pins,
			run: async (args, opts) => {
				// A read (the default) takes no entry lock and installs nothing: git's own
				// index.lock serializes it with the turn's git, and the stub's private
				// copy from the open dies with the stub. Nothing writes the entry after
				// this git, so the owner restore does not defer (git() runs it itself).
				if (
					held === null ||
					installIndex === null ||
					opts?.writesIndex !== true
				) {
					return git([...pins, ...args], worktreePath, undefined, undefined, {
						GIT_DIR: stub,
						GIT_WORK_TREE: worktreePath,
						GIT_INDEX_FILE: opts?.indexFile ?? runIndex,
						GIT_OBJECT_DIRECTORY: path.join(common, "objects"),
						// gitEnv now prohibits the lazy fetch for plain local calls (OTTR-1001); the
						// stub's copied promisor remote and the pins below are the allowed path.
						GIT_NO_LAZY_FETCH: "0",
						// The lazy promisor fetch shells out to ssh (gitEnv stripped GIT_SSH_COMMAND),
						// and ssh reads ~/.ssh/config from the passwd home (/root), which the shared
						// home volume makes worker-writable: a planted ProxyCommand would run here.
						// gitAuthEnv pins the same way (OTTR-264); GIT_ALLOW_PROTOCOL pins the fetch
						// transport.
						GIT_SSH_COMMAND: "ssh -F /dev/null -o BatchMode=yes",
						GIT_ALLOW_PROTOCOL: "https:ssh",
					});
				}
				// A write run owns the entry's index for its whole body (OTTR-1638): the
				// entry's index.lock comes down through the held descriptor, the entry's
				// index is copied in under that lock (OTTR-1659: a git add that finished
				// before the lock came down is part of the copy, and one that holds the
				// lock now keeps it past the wait below), the run works on that copy, and
				// only this run's own change installs back through the lock's rename. The
				// open cleared the stale lock of a killed board process already (reads
				// clear it too); past the 2 s budget the run fails before any worktree
				// file changed. An anchored run installs the index after this call's
				// owner restore, so the restore defers into git() and the finally
				// discharges it — the same contract every server-side write follows
				// (writeServerRef).
				const locked = await acquireIndexLock();
				if (locked !== null) return locked;
				try {
					// The compare base is the copy this run took under the lock: a run
					// that leaves the stub copy byte-identical installs nothing.
					let before: Buffer | undefined;
					try {
						before = copyIndexIn(held);
					} catch (e) {
						return {
							code: 128,
							stdout: "",
							stderr: `the admin entry's index: ${(e as Error).message}`,
						};
					}
					const r = await git(
						[...pins, ...args],
						worktreePath,
						undefined,
						undefined,
						{
							GIT_DIR: stub,
							GIT_WORK_TREE: worktreePath,
							GIT_INDEX_FILE: runIndex,
							GIT_OBJECT_DIRECTORY: path.join(common, "objects"),
							GIT_NO_LAZY_FETCH: "0",
							GIT_SSH_COMMAND: "ssh -F /dev/null -o BatchMode=yes",
							GIT_ALLOW_PROTOCOL: "https:ssh",
						},
						undefined,
						undefined,
						true,
					);
					let fail: GitResult | null = null;
					if (r.code === 0) fail = await installIndex(before);
					return fail ?? r;
				} finally {
					releaseIndexLock();
					if (anchor !== undefined) restoreLayoutOwners(anchor.mainPath);
				}
			},
			writeHead,
			close: () => {
				rmSync(stub, { recursive: true, force: true });
				releaseIndexLock();
				if (held !== null) held.close();
			},
		};
		return built;
	} finally {
		// A stub that never became a GitStub dies here; a built one belongs to its
		// caller, whose close() releases the same lock and fd.
		if (built === null) {
			releaseIndexLock();
			if (stubPath !== null) rmSync(stubPath, { recursive: true, force: true });
			if (held !== null) held.close();
		}
	}
}

/**
 * Board git over a worktree's files: status, diffs against the files, the first checkout.
 * One sealed call on a fresh stub (openGitStub holds the seal). Callers pass
 * `--ignore-submodules=dirty`: a submodule status runs git in the submodule's own gitdir,
 * which is planted the same way. dirtySubmodules probes each submodule through this stub.
 * `runOpts` rides the one run: an index-writing sealed call passes `{ writesIndex: true }`.
 */
export async function sealedGit(
	args: string[],
	worktreePath: string,
	anchor?: GitAnchor,
	runOpts?: { writesIndex: boolean },
): Promise<GitResult> {
	const s = await openGitStub(worktreePath, false, anchor);
	if (!("run" in s)) return s;
	try {
		return await s.run(args, runOpts);
	} finally {
		s.close();
	}
}

/**
 * Checked-out submodules below `dir` whose files differ from their HEAD (edits or untracked
 * files, also deeper down), each probed through sealedGit, since the `--ignore-submodules=dirty`
 * the sealed calls pass hides them. Throws when a submodule cannot be read: unknown is not clean.
 */
async function dirtySubmodules(
	dir: string,
	seen = new Set<string>(),
): Promise<string[]> {
	// A planted symlink loop (sub -> ..) would recurse forever.
	const real = realpathSync(dir);
	if (seen.has(real)) throw new Error(`submodule loop at ${dir}`);
	seen.add(real);
	const ls = await git(["ls-files", "-z", "--stage"], dir);
	if (ls.code !== 0)
		throw new Error(`git ls-files failed in ${dir}: ${ls.stderr.trim()}`);
	const dirty: string[] = [];
	for (const rec of ls.stdout.split("\0")) {
		if (!rec.startsWith("160000 ")) continue;
		const rel = rec.slice(rec.indexOf("\t") + 1);
		const sub = path.join(dir, rel);
		if (!existsSync(path.join(sub, ".git"))) continue; // not checked out: no files to lose
		const st = await sealedGit(
			[
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignore-submodules=dirty",
			],
			sub,
		);
		if (st.code !== 0)
			throw new Error(`git status failed in ${sub}: ${st.stderr.trim()}`);
		if (st.stdout !== "" || (await dirtySubmodules(sub, seen)).length > 0)
			dirty.push(rel);
	}
	return dirty;
}

/** Every non-empty secret becomes [REDACTED] in ONE pass (longest first), so a secret that
 * occurs inside "[REDACTED]" can neither loop nor rewrite an earlier replacement. */
export function redactCount(
	text: string,
	list: readonly string[],
): { text: string; hits: number } {
	const live = list.filter((s) => s !== "").sort((a, b) => b.length - a.length);
	if (live.length === 0) return { text, hits: 0 };
	const re = new RegExp(
		live.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
		"g",
	);
	let hits = 0;
	const out = text.replace(re, () => {
		hits++;
		return "[REDACTED]";
	});
	return { text: out, hits };
}

export function redact(text: string, list: readonly string[]): string {
	return redactCount(text, list).text;
}

/**
 * A stream writer that redacts across write boundaries: it holds back the tail that could
 * still be the start of a secret (at most the longest secret minus one char, and never a
 * cut through a match), so a token split across two writes is one match. The joined output
 * always equals redact() of the joined input. flush() releases the held tail.
 */
/** The cut release emits up to: all of `held`, or the longest-secret holdback, moved back so it never cuts inside a match. */
function releaseCut(
	held: string,
	live: readonly string[],
	all: boolean,
): number {
	const longest = live.reduce((n, s) => Math.max(n, s.length), 0);
	let cut = all || longest === 0 ? held.length : held.length - (longest - 1);
	// Never cut inside a match: move the cut to the start of any match that crosses it.
	for (let moved = true; moved; ) {
		moved = false;
		for (const s of live)
			for (
				let i = held.indexOf(s);
				i !== -1 && i < cut;
				i = held.indexOf(s, i + 1)
			)
				if (i + s.length > cut) {
					cut = i;
					moved = true;
				}
	}
	return cut;
}

export function redactingWriter(
	emit: (s: string) => void,
	list: () => readonly string[],
): { write(s: string): void; flush(): void } {
	let held = "";
	const release = (all: boolean): void => {
		const live = list().filter((s) => s !== "");
		const cut = releaseCut(held, live, all);
		if (cut <= 0) return;
		const out = redact(held.slice(0, cut), live);
		held = held.slice(cut);
		emit(out);
	};
	return {
		write: (s) => {
			held += s;
			release(false);
		},
		flush: () => release(true),
	};
}

/** null = ok, else human-readable reason. */
export function validateCopyPath(p: string): string | null {
	if (p.trim() === "") return "path is empty";
	if (p.includes("\0")) return "path contains NUL";
	const norm = p.replaceAll("\\", "/");
	// Same rule on every OS: a leading slash (after \ -> /) covers /etc and \\server\share, the regex covers C: drives.
	if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm))
		return "path must be relative";
	// Windows normalizes each component: trailing spaces vanish, all-dot names with
	// two or more dots climb ("..." is ".."), other trailing dots vanish (".git." is
	// ".git"). Validate those Windows-effective segment names.
	const segs: string[] = [];
	for (const raw of norm.split("/")) {
		const spaced = raw.replace(/ +$/, "");
		if (/^\.\.+$/.test(spaced)) return "path must not contain '..'";
		const name = spaced.replace(/\.+$/, "");
		if (name !== "" && name !== ".") segs.push(name);
	}
	if (segs.length === 0) return "path must be inside the worktree";
	if (segs.some((s) => s.toLowerCase() === ".git"))
		return "path must not contain '.git'";
	const base = segs[segs.length - 1] ?? "";
	if (/^\.env/i.test(base)) return "env files cannot be copied";
	return null;
}

export function slugify(text: string): string {
	const s = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
		.replace(/-+$/g, "");
	return s === "" ? "task" : s;
}

/** Rules are available: the main checkout has AGENTS.md or .omp/AGENTS.md, or the target
 * tracks AGENTS.md (targetRules is the scheduler tick's cached git fact, Entry.targetRules;
 * a fresh worktree then carries the file from the checkout). */
export function hasRules(mainPath: string, targetRules = false): boolean {
	return (
		existsSync(path.join(mainPath, "AGENTS.md")) ||
		existsSync(path.join(mainPath, ".omp", "AGENTS.md")) ||
		targetRules === true
	);
}

/** True when the target ref's tree holds AGENTS.md; a null target and a failed read (the
 * ref or the path missing) count as no. Reads real git state. */
export async function targetTracksRules(
	mainPath: string,
	target: string | null,
): Promise<boolean> {
	if (target === null || target === "") return false;
	const r = await git(["cat-file", "-e", `${target}:AGENTS.md`], mainPath);
	return r.code === 0;
}

/** The board's GitHub repo identity from the pinned origin URL (docs/specs/pinned-origin-url.md);
 * null when the pin is missing or names another host. Entry.github reads only the pin: the
 * checkout's remotes are worker-writable (a turn can plant remote.origin.pushurl or
 * url.<x>.pushInsteadOf), so the repo that issue watch, PR review, Dependabot, App token
 * minting and releases act on must never follow them. */
export function githubUrlFromPin(
	raw: string | null,
	host: string = githubHost().host,
): string | null {
	if (raw === null) return null;
	const m = new RegExp(
		`${hostMatcher(host).source}(.+?)(?:\\.git)?$`,
		"i",
	).exec(raw.trim());
	return m?.[1] ? `https://${host}/${m[1]}` : null;
}

/** Normalizes a git remote URL (https, ssh, scp-like) to an https URL; null for anything
 * else, so local and file paths never become icon sources. Userinfo (embedded tokens) is
 * stripped: the URL ships to board clients and must never carry credentials. */
export function httpsRemote(raw: string): string | null {
	const m =
		/^(?:https?:\/\/([^/]+)\/|ssh:\/\/git@([^/]+)\/|git@([^:/]+):)(.+?)(?:\.git)?\/?$/i.exec(
			raw.trim(),
		);
	const host = (m?.[1] ?? m?.[2] ?? m?.[3])?.replace(/.*@/, "");
	const p = m?.[4];
	if (host === undefined || host === "" || p === undefined || p === "")
		return null;
	return `https://${host}/${p}`;
}

/** HTTPS URL of the main checkout's origin push remote on any host (GitHub, GitLab,
 * self-hosted); null when it has none. Icon adoption reads this; the board's repo
 * identity stays the pin-derived githubUrlFromPin (docs/specs/pinned-origin-url.md). */
export async function remoteUrl(mainPath: string): Promise<string | null> {
	const r = await git(["remote", "-v"], mainPath);
	if (r.code !== 0) return null;
	const byName = new Map<string, string>();
	for (const line of r.stdout.split("\n")) {
		const [name = "", url = "", kind = ""] = line.trim().split(/\s+/);
		if (kind !== "(push)") continue;
		const https = httpsRemote(url);
		if (https !== null) byName.set(name, https);
	}
	return byName.get("origin") ?? [...byName.values()][0] ?? null;
}

/** Repo name from a GitHub HTTPS or SSH clone URL; null for anything else. Guards the clone
 * destination: a dot-leading name could escape the workspace via path traversal. */
export function githubRepoName(raw: string): string | null {
	const m =
		/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
			raw.trim(),
		);
	const name = m?.[2];
	if (name === undefined || name.startsWith(".")) return null;
	return name;
}

export async function isGitRepoWithCommit(dir: string): Promise<boolean> {
	// Behavior check, not a path-string compare: git prints the resolved long path while Node
	// may hold an 8.3 short form (RUNNER~1), so samePath-style equality misreads a repo toplevel.
	const r = await git(
		["rev-parse", "--is-inside-work-tree", "--show-prefix"],
		dir,
	).catch(() => null);
	if (r?.code !== 0) return false;
	const [inside = "", prefix = ""] = r.stdout.split("\n");
	if (inside.trim() !== "true" || prefix.trim() !== "") return false;
	const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], dir);
	return head.code === 0;
}

/** Version stamp for a checkout: HEAD sha, else boot time when git fails (e.g. no commits yet). */
export async function headVersion(dir: string): Promise<string> {
	try {
		const r = await git(["rev-parse", "HEAD"], dir);
		if (r.code === 0 && r.stdout.trim() !== "") return r.stdout.trim();
	} catch {
		// git missing or unusable
	}
	return String(Date.now());
}

/** Version the board shows: the release stamp baked into the image first (OTTR_VERSION; the
 * image ships no .git to describe), then the newest release tag reachable from HEAD
 * (`vX.Y.Z`, or `vX.Y.Z-N-g<short>` when HEAD sits past it), the short HEAD sha on a dev
 * checkout with no release, and headVersion's boot-time fallback when git is unusable
 * (shownVersion maps that fallback to "unknown version" for every surface). */
export async function describeVersion(dir: string): Promise<string> {
	const stamp = process.env.OTTR_VERSION?.trim();
	if (stamp !== undefined && stamp !== "") return stamp;
	try {
		const r = await git(
			["describe", "--tags", "--match", "v[0-9]*", "HEAD"],
			dir,
		);
		if (r.code === 0 && r.stdout.trim() !== "") return r.stdout.trim();
		const sha = await git(["rev-parse", "--short", "HEAD"], dir);
		if (sha.code === 0 && sha.stdout.trim() !== "") return sha.stdout.trim();
	} catch {
		// git missing or unusable
	}
	return headVersion(dir);
}

/** The version a surface shows. describeVersion's boot-time fallback (no OTTR_VERSION, no
 * git: epoch milliseconds, 13 digits today) still changes on every restart, which the
 * stale-tab reload handshake needs, but it is not a version, so no surface shows it as
 * one. */
export function shownVersion(v: string): string {
	return /^\d{13,}$/.test(v) ? "unknown version" : v;
}

/** What `archReviewDelta` reports: the commit delta, whether a watermark anchors it (false = never
 * reviewed), and the anchor commit ("" when there is none). */
export interface ArchReviewDelta {
	delta: number;
	reviewed: boolean;
	anchor: string;
}

/** Commits on `target` since the newest review watermark: `lastReview` (the frozen base of the
 * newest finished review card, scheduler.ts lastReviewBase) or a legacy `docs(arch-review):`
 * commit, whichever is newer; the whole history when there is none; null when git fails.
 * `reviewed` is false when no watermark exists, so a newly added project counts as un-reviewed
 * whatever its history size. */
export async function archReviewDelta(
	mainPath: string,
	target: string,
	lastReview: string | null,
): Promise<ArchReviewDelta | null> {
	try {
		const a = await git(
			["log", "-1", "--format=%H %ct", "--grep=^docs(arch-review):", target],
			mainPath,
		);
		if (a.code !== 0) return null;
		let anchor = "";
		let anchorAt = -1;
		const [sha, ct] = a.stdout.trim().split(" ");
		if (sha) {
			anchor = sha;
			anchorAt = Number(ct);
		}
		if (lastReview !== null) {
			// A review base this clone does not have (rewritten history) is skipped, not fatal.
			const d = await git(
				["show", "-s", "--format=%ct", `${lastReview}^{commit}`],
				mainPath,
			);
			const at = Number(d.stdout.trim());
			if (d.code === 0 && at > anchorAt) {
				anchor = lastReview;
				anchorAt = at;
			}
		}
		const r = await git(
			["rev-list", "--count", anchor !== "" ? `${anchor}..${target}` : target],
			mainPath,
		);
		const n = Number(r.stdout.trim());
		// reviewed = the delta counts from a real watermark, not from the start of history.
		return r.code === 0 && Number.isInteger(n) && n >= 0
			? { delta: n, reviewed: anchor !== "", anchor }
			: null;
	} catch {
		return null;
	}
}

/**
 * Resolution ladder for the target, in order:
 * 1. `targetBranch` set (project setting): target = `origin/<targetBranch>`; the main
 *    checkout's checked-out branch and its upstream stay irrelevant. A target that does
 *    not resolve fails loudly, never falls back to the checked-out branch.
 * 2. `targetBranch` null: the server-captured default branch (`defaultBranch` argument,
 *    `originDefaultBranch` in settings, OTTR-1572) names the repo's default branch —
 *    target = `origin/<default>`. No capture (no origin, a failed capture): the
 *    plantable `origin/HEAD` symref read, else today's derivation — the canonical
 *    `origin/<short>` for an origin upstream of the checked-out branch, else the
 *    upstream as registered, else the checked-out branch.
 * fetch (before a new worktree): refresh the upstream first. A failed fetch only warns, but an upstream
 * that still doesn't resolve stops, instead of silently basing the work on the local branch.
 * The fetch names the server-pinned originUrl with an explicit refspec (R5-1,
 * docs/specs/pinned-origin-url.md): a work turn can re-point remote names and the configured
 * refspecs through the worker-writable .git/config, and a fetch by name would run the named
 * repo's upload-pack in the server's git next to the tokens. No pin yet — or an upstream the
 * pin does not cover (a fork remote, a merge ref outside refs/heads) — skips the fetch with
 * a warning, the same degraded state as a failed fetch.
 */
/** git's word for a fetch of a ref the remote does not have (OTTR-605): the only fetch
 * failure that proves the remote branch is absent, so a network or auth outage never
 * poses as an empty origin. */
const REMOTE_REF_MISSING = /couldn't find remote ref refs\/heads\//;
export async function resolveTarget(
	mainPath: string,
	fetch = false,
	originUrl: string | null = null,
	targetBranch: string | null = null,
	defaultBranch: string | null = null,
): Promise<{
	target: string;
	sha: string;
	warning: string | null;
	/** OTTR-605: set on the aspirational resolution of an origin that has no branch for
	 * the local branch yet — `target` is origin/<branch>, `sha` is the local branch's tip
	 * (origin has none). The board lifts mainUnpushed from it (refreshRemote) so the
	 * "Push to origin" advisory shows before the first tick. */
	unpushed?: true;
}> {
	const head = await git(
		["symbolic-ref", "--quiet", "--short", "HEAD"],
		mainPath,
	);
	if (head.code === 1) throw new Error("main checkout is on a detached HEAD");
	if (head.code !== 0)
		throw new Error(
			`cannot read branch of main checkout: ${head.stderr.trim()}`,
		);
	const branch = head.stdout.trim();
	if (targetBranch !== null) {
		// Project setting wins: the checked-out branch and its upstream are irrelevant.
		return resolveLadderTarget(mainPath, fetch, originUrl, {
			target: `origin/${targetBranch}`,
			remote: "origin",
			remoteRef: `refs/heads/${targetBranch}`,
			short: targetBranch,
			branch: targetBranch,
			upstream: "",
			fetchErrorNote: `cannot resolve origin/${targetBranch}`,
		});
	}
	// The repo's default branch, when the server captured it from the pinned origin
	// (OTTR-1572): a turn can rewrite `refs/remotes/origin/HEAD` (a loose symref in the
	// turn-owned `.git/refs/remotes`) to any other origin branch and so choose the merge
	// target, so the plantable symref read only runs while no capture exists. A stored
	// name that fails hostileCaptureName counts as not captured (OTTR-1581): the same
	// check the capture pass ran on the answer guards the value the store already holds.
	if (defaultBranch !== null && !hostileCaptureName(defaultBranch)) {
		return resolveLadderTarget(mainPath, fetch, originUrl, {
			target: `origin/${defaultBranch}`,
			remote: "origin",
			remoteRef: `refs/heads/${defaultBranch}`,
			short: defaultBranch,
			branch: defaultBranch,
			upstream: "",
			fetchErrorNote: `cannot resolve origin/${defaultBranch}`,
		});
	}
	// No capture (no origin, a failed ls-remote at pin time): the plantable read below
	// keeps the pre-OTTR-1572 behavior byte for byte.
	const def = await git(
		["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
		mainPath,
	);
	if (def.code === 0) {
		const defaultBranch = def.stdout
			.trim()
			.replace(/^refs\/remotes\/origin\//, "");
		return resolveLadderTarget(mainPath, fetch, originUrl, {
			target: `origin/${defaultBranch}`,
			remote: "origin",
			remoteRef: `refs/heads/${defaultBranch}`,
			short: defaultBranch,
			branch: defaultBranch,
			upstream: "",
			fetchErrorNote: `cannot resolve origin/${defaultBranch}`,
		});
	}
	// The configured upstream, even when its remote-tracking ref is missing (@{u} fails then).
	const fmt =
		"--format=%(upstream:short) %(upstream:remotename) %(upstream:remoteref)";
	const up = await git(["for-each-ref", fmt, `refs/heads/${branch}`], mainPath);
	if (up.code !== 0)
		throw new Error(`git for-each-ref failed: ${up.stderr.trim()}`);
	const [upstream = "", remote = "", remoteRef = ""] = up.stdout
		.trim()
		.split(" ");
	// R5-1 (docs/specs/pinned-origin-url.md): the board names its integration target
	// canonically (`origin/<branch>`); the `upstream:short` rendering follows a planted
	// remote.origin.fetch refspec, which would point the target into a planted namespace.
	// An upstream on another remote (a fork) keeps its own name.
	const short = remoteRef.startsWith("refs/heads/")
		? remoteRef.slice("refs/heads/".length)
		: null;
	return resolveLadderTarget(mainPath, fetch, originUrl, {
		target:
			remote === "origin" && short !== null
				? `origin/${short}`
				: upstream || branch,
		remote,
		remoteRef,
		short,
		branch,
		upstream,
		fetchErrorNote: null,
	});
}

/** The pinned-URL fetch for an origin target; its warning, or null when nothing fetched or the fetch succeeded. */
async function pinnedFetch(
	mainPath: string,
	fetch: boolean,
	originUrl: string | null,
	o: {
		target: string;
		remote: string;
		remoteRef: string;
		short: string | null;
		upstream: string;
	},
): Promise<string | null> {
	if (!fetch || o.remote === "") return null;
	// ponytail: a remote branch deleted since the last fetch only warns (its stale ref still resolves); add `git ls-remote --exit-code` if that bites
	if (o.remote === "origin" && o.short !== null) {
		// R5-1: fetch the pinned origin URL with an explicit refspec into the canonical
		// tracking ref — a planted remote.origin.url and the configured refspecs stay
		// irrelevant. No pin yet: skip (same degraded state as a failed fetch), never a
		// fetch by the worker-writable name.
		if (originUrl === null)
			return `the origin URL is not pinned yet; using the last fetched ${o.target}`;
		const guard = await checkPinnedRemote(mainPath, originUrl);
		if (guard !== null) return `not fetching ${o.target}: ${guard}`;
		if (!refGuarded) {
			// No /proc/self/fd (Windows, macOS): the pre-OTTR-1553 refspec lands in the
			// tracking ref directly — no turn-uid layout exists there to plant.
			const f = await git(
				[
					"fetch",
					"--quiet",
					originUrl,
					`+${o.remoteRef}:refs/remotes/origin/${o.short}`,
				],
				mainPath,
			);
			if (f.code !== 0)
				return `git fetch ${originUrl} ${o.remoteRef} failed: ${f.stderr.trim()}`;
			return null;
		}
		// OTTR-1553: the refspec's old destination sat in the turn-owned tracking chain,
		// and a planted symref file or directory alias there redirected the write into
		// refs/heads (verified, git 2.47.3). The fetch stages into refs/ottr/fetch/<b> —
		// ensureFetchStageDir quarantines and rebuilds a hostile shape there — and the
		// staging sha lands in the tracking ref through writeServerRef, which never
		// traverses a planted component.
		const stage = ensureFetchStageDir(mainPath, `refs/ottr/fetch/${o.short}`);
		if (stage !== null) return `not fetching ${o.target}: ${stage}`;
		const f = await git(
			[
				"fetch",
				"--quiet",
				originUrl,
				`+${o.remoteRef}:refs/ottr/fetch/${o.short}`,
			],
			mainPath,
		);
		if (f.code !== 0)
			return `git fetch ${originUrl} ${o.remoteRef} failed: ${f.stderr.trim()}`;
		const staged = await git(
			[
				"rev-parse",
				"--verify",
				"--quiet",
				`refs/ottr/fetch/${o.short}^{commit}`,
			],
			mainPath,
		);
		if (staged.code !== 0)
			return `git fetch ${originUrl} ${o.remoteRef} recorded no staging ref`;
		const writeErr = writeServerRef(
			mainPath,
			`refs/remotes/origin/${o.short}`,
			staged.stdout.trim(),
		);
		// The tracking write is the refresh's last leg: a refusal there reports as the
		// fetch failure it replaces (git's lock refusal worded the same way), so the
		// trusted-refresh callers keep their fail-closed contract and message shape.
		if (writeErr !== null)
			return `git fetch ${originUrl} ${o.remoteRef} failed: ${writeErr}`;
		return null;
	}
	// R5-1: a fetch by remote name runs the named repo's upload-pack in the server's
	// git next to the tokens (a plantable uploadpack.packObjectsHook executes there).
	// The board targets origin/<branch> only; any other upstream (a fork remote, a
	// merge ref outside refs/heads) skips the refresh with the same warning a failed
	// fetch gets, instead of trusting a plantable name.
	return `not fetching ${o.upstream || o.remote}: the board fetches only the pinned origin`;
}

/** OTTR-605, derivation half: with no upstream and no origin/HEAD the ladder falls back
 * to the bare local branch — a target the board never pushes. When origin exists but
 * has no branch for the local branch yet (the new-project wizard pointed at an empty
 * repo), aim the target at origin/<branch> instead, so the empty-origin resolution in
 * the failure half below applies. Probed only on this rare fallback shape: a healthy
 * clone has origin/HEAD or an upstream and never pays for the three local git reads. */
async function deriveTarget(
	mainPath: string,
	o: {
		remote: string;
		branch: string;
		upstream: string;
		/** Loud error when the target does not resolve and no upstream message applies. */
		fetchErrorNote: string | null;
	},
	target: string,
): Promise<{ target: string; emptyOriginAim: boolean }> {
	if (
		o.fetchErrorNote !== null ||
		o.remote !== "" ||
		o.upstream !== "" ||
		target !== o.branch
	)
		return { target, emptyOriginAim: false };
	const [local, tracking, originGet] = await Promise.all([
		git(
			["rev-parse", "--verify", "--quiet", `refs/heads/${o.branch}`],
			mainPath,
		),
		git(
			["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${o.branch}`],
			mainPath,
		),
		git(["remote", "get-url", "origin"], mainPath),
	]);
	if (local.code === 0 && tracking.code !== 0 && originGet.code === 0)
		return { target: `origin/${o.branch}`, emptyOriginAim: true };
	return { target, emptyOriginAim: false };
}

/** OTTR-605, failure half: the aspirational resolution of an origin that exists but has
 * no branch for the local branch yet, or null when it does not apply and the standard
 * throws must run. When the derivation names the checked-out branch and the local
 * branch holds a commit, resolve origin/<branch> aspirationally: fetch=false
 * callers (refreshRemote, boot) get the target plus the unpushed flag, so the
 * project view shows the target and the "Push to origin" advisory at once, and the
 * tick's branchUnpushed keeps the flag true. A fetch=true caller (merge turn,
 * release, review) must not base work on a commit origin does not have, so it
 * still fails — but with a reason that names the button instead of a manual git
 * command, and only when the missing branch is proven (a fetch that failed naming
 * the remote ref, or no fetch being possible at all), so a network outage or auth
 * failure never poses as an empty origin. */
async function unpushedOutcome(
	mainPath: string,
	fetch: boolean,
	fetchError: string | null,
	o: {
		remote: string;
		short: string | null;
		branch: string;
		/** Loud error when the target does not resolve and no upstream message applies. */
		fetchErrorNote: string | null;
	},
	emptyOriginAim: boolean,
	target: string,
): Promise<{
	target: string;
	sha: string;
	warning: string;
	unpushed: true;
} | null> {
	const aimsAtLocalBranch =
		emptyOriginAim || (o.remote === "origin" && o.short === o.branch);
	if (o.fetchErrorNote !== null || !aimsAtLocalBranch) return null;
	const [local, tracking, originGet] = await Promise.all([
		git(
			["rev-parse", "--verify", "--quiet", `refs/heads/${o.branch}`],
			mainPath,
		),
		git(
			["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${o.branch}`],
			mainPath,
		),
		o.remote === "origin"
			? Promise.resolve({ code: 0, stdout: "", stderr: "" })
			: git(["remote", "get-url", "origin"], mainPath),
	]);
	const emptyOrigin =
		local.code === 0 && tracking.code !== 0 && originGet.code === 0;
	// fetch=true with an origin upstream runs the pinned fetch above, so a null
	// fetchError cannot coexist with an unresolvable ref there; the no-fetch forms
	// (fetch=false, or the derivation never names a fetchable remote) rest on the
	// same local knowledge the board's fetch=false paths use.
	const proven =
		!fetch ||
		o.remote === "" ||
		(fetchError !== null && REMOTE_REF_MISSING.test(fetchError));
	if (!emptyOrigin || !proven) return null;
	if (fetch) {
		throw new Error(
			`origin has no ${o.branch} branch yet, so ${target} cannot resolve. Push the local ${o.branch} with the board's "Push to origin" button, then reply to this card.`,
		);
	}
	return {
		target,
		sha: local.stdout.trim(),
		warning: `origin has no ${o.branch} branch yet; the board targets origin/${o.branch} and treats the local ${o.branch} as unpushed until it is pushed`,
		unpushed: true,
	};
}

/** Shared tail of the ladder: the pinned-URL fetch for an origin target, then resolve the target's sha. */
async function resolveLadderTarget(
	mainPath: string,
	fetch: boolean,
	originUrl: string | null,
	o: {
		target: string;
		remote: string;
		remoteRef: string;
		short: string | null;
		branch: string;
		upstream: string;
		/** Loud error when the target does not resolve and no upstream message applies. */
		fetchErrorNote: string | null;
	},
): Promise<{
	target: string;
	sha: string;
	warning: string | null;
	/** OTTR-605: set on the aspirational resolution of an origin that has no branch for
	 * the local branch yet; resolveTarget passes it through (see the type there). */
	unpushed?: true;
}> {
	// OTTR-605 may re-aim this at origin/<branch> before the rev-parse (see below).
	const fetched = await pinnedFetch(mainPath, fetch, originUrl, o);
	const derived = await deriveTarget(mainPath, o, o.target);
	const target = derived.target;
	const sha = await git(
		["rev-parse", "--verify", "--quiet", `${target}^{commit}`],
		mainPath,
	);
	if (sha.code !== 0) {
		const unpushed = await unpushedOutcome(
			mainPath,
			fetch,
			fetched,
			o,
			derived.emptyOriginAim,
			target,
		);
		if (unpushed !== null) return unpushed;
		if (o.fetchErrorNote !== null) throw new Error(o.fetchErrorNote);
		if (!o.upstream) throw new Error(`cannot resolve ${target}`);
		throw new Error(
			`upstream ${target} of ${o.branch} not found${fetched ? ` (${fetched})` : ""}; push ${o.branch} or set its upstream with git branch -u`,
		);
	}
	return {
		target,
		sha: sha.stdout.trim(),
		warning: fetched && `${fetched}; using ${target} as last fetched`,
	};
}

/** Adds the worktree, reusing one a crashed attempt left behind when it is still linked.
 * Reuse is decided by behavior, not by comparing registered path strings: on Windows git prints
 * long paths while Node may hold 8.3 short forms (RUNNER~1), so a textual set lookup misreads a
 * registered worktree as a scratch dir and deletes it behind git's back, and the next add dies
 * with "already registered". createdBranch is true only when this call created the branch:
 * the rollback may delete the branch only then (a branch a crashed attempt or an earlier
 * card left behind holds unmerged commits, OTTR-1602). */
async function addWorktree(o: {
	mainPath: string;
	worktreePath: string;
	branch: string;
	base: string;
	log: (line: string) => void | Promise<void>;
}): Promise<{ fresh: boolean; createdBranch: boolean }> {
	const onDisk = existsSync(o.worktreePath);
	if (onDisk && (await worktreeLinked(o.worktreePath))) {
		await o.log(`reusing worktree ${o.worktreePath} on ${o.branch}`);
		return { fresh: false, createdBranch: false };
	}
	if (onDisk)
		// scratch dir from an interrupted add; the tracker owns .worktrees/<id>
		removeBelow(worktreeAnchor(o.mainPath, o.worktreePath), o.worktreePath);
	// a stale admin entry would fail the add with "missing but already registered"
	await guardAdminEntries(o.mainPath, o.worktreePath);
	// OTTR-1602: git names the admin entry after the checkout's basename and appends a
	// digit on a clash (`<name>1`), which the board-derived anchor never checks and the
	// rollback would then answer by deleting the card branch. A clash fails here,
	// before any write.
	const clash = await adminEntryClash(o);
	if (clash !== null) throw new Error(clash);
	// OTTR-1559: test the exact ref. A short-name rev-parse also resolves refs/<name>
	// and refs/remotes/<name>, which the turn owns, and would skip the create below.
	const ref = `refs/heads/${o.branch}`;
	const branchExists =
		(await git(["show-ref", "--verify", "--quiet", ref], o.mainPath)).code ===
		0;
	// OTTR-1571: the branch create's reflog write (below) and the worktree
	// add's reflog appends land in the turn-owned refs/heads/ott; a
	// turn-planted symlink there would receive the append. Fail the add
	// closed before any git write runs.
	const reflogErr = ensureReflogPathsSafe(o.mainPath, [
		`.git/logs/refs/heads/${o.branch}`,
	]);
	if (reflogErr !== null) throw new Error(reflogErr);
	if (!branchExists) {
		// OTTR-1573: git 2.51+ refuses the create-only --no-deref write while a
		// symref file sits at the name; git 2.47.3 clobbered it. Clear a
		// symref-shaped leaf first (guarded hosts) so both versions create the
		// card branch as a plain ref and never follow the plant.
		if (refGuarded) {
			const cleared = clearSymrefLeaf(o.mainPath, ref);
			if (cleared !== null) throw new Error(cleared);
		}
		// The card branch sits in the turn-owned refs/heads/ott: a create-only
		// --no-deref write ("" as the old value: the ref must not exist) replaces a
		// planted dangling symref and never follows it.
		const made = await git(
			["update-ref", "--no-deref", ref, o.base, ""],
			o.mainPath,
		);
		if (made.code !== 0)
			throw new Error(`git update-ref failed: ${made.stderr.trim()}`);
	}
	// `worktree add <path> <branch>` creates <branch> from origin/<branch> when the name
	// does not resolve, and that create follows a symref planted in the meantime. So the
	// add detaches at the exact ref and HEAD is attached after it. The detached form does
	// not refuse a branch that another worktree holds, so refuse it here.
	const held = await git(
		["for-each-ref", "--format=%(worktreepath)", ref],
		o.mainPath,
	);
	if (held.code !== 0)
		throw new Error(`git for-each-ref failed: ${held.stderr.trim()}`);
	if (held.stdout.trim() !== "")
		throw new Error(
			`git worktree add failed: '${o.branch}' is already used by worktree at '${held.stdout.trim()}'`,
		);
	// The new admin entry stays root-owned until checkoutFresh: once an owner restore
	// gives it to the turn, a sibling turn can swap it for a symlink, and root's HEAD and
	// index writes would land in another gitdir. Both calls defer the restore; the
	// checkout's reset runs it.
	const add = await git(
		["worktree", "add", "--no-checkout", "--detach", o.worktreePath, ref],
		o.mainPath,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		true,
	);
	if (add.code !== 0)
		throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
	const head = await git(
		["symbolic-ref", "HEAD", ref],
		o.worktreePath,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		true,
	);
	if (head.code !== 0) {
		// A detached worktree must not survive: a retry would reuse it as is.
		await removeWorktree({
			mainPath: o.mainPath,
			worktreePath: o.worktreePath,
			branch: null,
			log: o.log,
		});
		throw new Error(`git symbolic-ref failed: ${head.stderr.trim()}`);
	}
	return { fresh: true, createdBranch: !branchExists };
}

/** The checkout `worktree add` would run, minus planted smudge drivers (sealedGit).
 * Writer: the reset writes the admin entry's index and the repository's objects, so
 * `anchor` derives them; a turn-chosen git dir is refused. */
export async function checkoutFresh(
	worktreePath: string,
	anchor: GitAnchor,
): Promise<void> {
	// ponytail: a crash between add, the HEAD attach and this checkout leaves an empty
	// (maybe detached) worktree that a retry reuses as is; check for the missing index on
	// reuse if that ever bites.
	const co = await sealedGit(
		["reset", "--hard", "--no-recurse-submodules", "-q"],
		worktreePath,
		anchor,
		{ writesIndex: true },
	);
	if (co.code !== 0)
		throw new Error(`git checkout of the worktree failed: ${co.stderr.trim()}`);
}

/** Both checkout refusals a half-written worktree produces share this text:
 * "Your local changes to the following files would be overwritten by checkout" and
 * "The following untracked working tree files would be overwritten by checkout". */
const OVERWRITE_REFUSAL = "would be overwritten by checkout";

/** Whether the worktree file `p` holds a strict prefix of `sha`'s blob for the path:
 * the signature of a kill inside the checkout's own write, which starts the file at
 * offset 0 and never finishes it. The blob rides one raw `cat-file` child on the
 * stub's own gitdir pair, because GitResult decodes stdout as text and a partial
 * write can cut a utf8 character in half. A side at least the cap large refuses:
 * the recovery never reads a blob or a worktree file it cannot bound. */
async function worktreeHoldsPrefixOfHead(
	s: GitStub,
	wt: string,
	sha: string,
	p: string,
): Promise<boolean> {
	const CAP = 16 * 1024 * 1024;
	let disk: Buffer;
	try {
		disk = readFileSync(path.join(wt, p));
	} catch {
		return false; // vanished between the status and this read: not a finished write
	}
	if (disk.length >= CAP) return false;
	// The same minimal env the stub's own reads run under, plus the guard
	// gitEnv() gives every plain local call: GIT_NO_LAZY_FETCH=1 makes a missing
	// blob fail the read instead of starting the lazy promisor fetch, whose
	// transport re-reads the repo config a turn writes (R5-1) and runs its
	// planted uploadpack — the raw child carries no transport pins of its own,
	// so a missing blob must fail here and the recovery refuse (fail closed;
	// a half-written file implies the checkout was writing the blob, so the
	// honest states always had the blob).
	const child = Bun.spawn([gitExe(), "cat-file", "blob", `${sha}:${p}`], {
		cwd: wt,
		env: {
			GIT_DIR: s.dir,
			GIT_OBJECT_DIRECTORY: s.objectsDir,
			GIT_NO_LAZY_FETCH: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: 10_000,
	});
	// One byte more than the worktree file decides the question: the blob must be
	// longer than a partial write, and equal bytes were already clean in the status
	// comparison, so an equal-size blob here means a same-size rewrite.
	const reader = child.stdout.getReader();
	const head = Buffer.alloc(disk.length + 1);
	let read = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (value !== undefined && value.length > 0) {
			const take = Math.min(value.length, head.length - read);
			head.set(value.subarray(0, take), read);
			read += take;
			if (read === head.length) {
				// The blob is longer than the worktree file, which is the expected
				// shape: drop the rest of the stream instead of reading it whole.
				await reader.cancel().catch(() => {});
				child.kill();
				break;
			}
		}
		if (done) break;
	}
	await child.exited;
	if (read !== head.length) return false; // the blob is not longer than the file
	// A plain loop, not Buffer.subarray: Bun's subarray result lost startsWith.
	for (let i = 0; i < disk.length; i++) if (head[i] !== disk[i]) return false;
	return true;
}

/** Whether the worktree's dirt is exactly a detached checkout the board's own process
 * left half-written (OTTR-1664: a kill between the file writes and the index install).
 * Sealed reads on `s` prove it. The porcelain classification allows only the shapes
 * that state carries — worktree-column modifications and deletions, and untracked
 * files; a staged, renamed, copied, typechanged or unmerged path is work the board
 * never wrote, and the recovery must not force over it. The sha comparison seeds
 * `sha`'s tree into a private stub index and lists the paths whose bytes differ from
 * it: a flagged path on that list holds content the checkout did not write, so the
 * recovery refuses — except the shapes a kill leaves inside the checkout's own
 * write of a path whose bytes the checkout replaces anyway: the path absent (the
 * old bytes unlinked, the new write not started) and the path holding a strict
 * prefix of `sha`'s blob (the new write not finished). The forced checkout
 * rewrites both from `sha`. Paths the killed checkout has not reached yet sit
 * clean against the entry's index, are not flagged, and pass. */
async function halfCheckoutRecoverable(
	s: GitStub,
	wt: string,
	sha: string,
): Promise<boolean> {
	const st = await s.run([
		"status",
		"--porcelain",
		"-z",
		"--untracked-files=all",
	]);
	if (st.code !== 0) return false;
	const flagged = new Map<string, string>();
	const fields = st.stdout.split("\0");
	for (let i = 0; i < fields.length; i++) {
		const entry = fields[i];
		// split never produces undefined; the guard exists for the index typing.
		if (entry === undefined || entry === "") continue;
		if (entry.length < 4) return false;
		const x = entry[0];
		const y = entry[1];
		if (x === "R" || x === "C") i += 1; // porcelain -z: the original path follows
		if (x === "?" && y === "?") flagged.set(entry.slice(3), y);
		else if (x === " " && (y === "M" || y === "D"))
			flagged.set(entry.slice(3), y);
		else return false;
	}
	if (flagged.size === 0) return true;
	const tmp = path.join(s.dir, "index.recovery");
	const seed = await s.run(["read-tree", sha], { indexFile: tmp });
	if (seed.code !== 0) return false;
	// A read-tree index carries no stat data, so diff-files would report every path;
	// --really-refresh hashes content and fills the stat of the entries the worktree
	// already matches. What diff-files then lists is exactly the paths whose bytes
	// differ from `sha` (plus the paths `sha` tracks but the worktree lacks).
	await s.run(["update-index", "-q", "--really-refresh"], { indexFile: tmp });
	const diff = await s.run(["diff-files", "--name-only", "-z"], {
		indexFile: tmp,
	});
	// The diff family exits 1 when differences exist, which is the expected listing
	// here; only another code is a real error.
	if (diff.code !== 0 && diff.code !== 1) return false;
	const differing = new Set(diff.stdout.split("\0"));
	// One index's stage record per path: `<mode> <oid> <stage>\t<path>`. Two indexes
	// that disagree on a path name bytes the checkout rewrites from `sha`.
	const entryOf = async (
		indexFile: string | undefined,
	): Promise<Map<string, string> | null> => {
		const ls = await s.run(["ls-files", "-s", "-z"], { indexFile });
		if (ls.code !== 0) return null;
		const out = new Map<string, string>();
		for (const rec of ls.stdout.split("\0")) {
			const tab = rec.indexOf("\t");
			if (tab <= 0) continue;
			out.set(rec.slice(tab + 1), rec.slice(0, tab));
		}
		return out;
	};
	const late = await entryOf(tmp);
	const base = await entryOf(undefined);
	if (late === null || base === null) return false;
	for (const [p, y] of flagged) {
		if (!differing.has(p)) continue;
		// A path the checkout does not rewrite the checkout never touched: any
		// difference is other work, and the refusal stays.
		if (base.get(p) === late.get(p)) return false;
		// The two shapes the checkout's own write leaves behind: the old bytes
		// unlinked (D) and the new bytes not finished (a prefix of the head's blob).
		// Anything else on the path is other work, and the refusal stays.
		if (y === "D") continue;
		if (y !== "M" && y !== "?") return false;
		if (await worktreeHoldsPrefixOfHead(s, wt, sha, p)) continue;
		return false;
	}
	return true;
}

/** OTTR-1576: the delta review's start checkout, on the sealed stub like checkoutFresh.
 * The card worktree lands detached at `sha`: no filter driver, hook, fsmonitor command
 * or config line a turn planted in the turn-owned git parts (.git/config, the worktree
 * admin entry, info/attributes) runs as the board's git, and no reflog lands in the
 * admin entry's logs/HEAD (a turn-planted symlink there would take root's append). The
 * stub holds no refs, so `sha` must be a sha; the stub cannot move the real worktree
 * HEAD, so a successful checkout repoints it last. Writer: the checkout writes the
 * admin entry's index, the repository's objects and the admin entry's HEAD, so `anchor`
 * derives them from the board's own state and a turn-chosen git dir is refused before
 * any write runs. A checkout the board's own killed process left half-written
 * recovers (OTTR-1664): when the refusal names the overwrite class, no staged,
 * renamed, copied, typechanged or unmerged entry exists, and every flagged path
 * already holds `sha`'s bytes or a state the checkout reaches anyway, the recovery
 * resets the index and files to `sha` (`read-tree --reset -u`, the body of
 * `reset --hard`); any other dirt keeps the refusal, so real local work still
 * fails the turn start loudly. The returned GitResult is the failed trust check or
 * checkout on failure, so the caller's error text stays the caller's. `afterCheckout`
 * is a test
 * seam: it runs after the stub checkout succeeded and before the admin HEAD install,
 * where a same-project process that wins the entry-swap race would land (OTTR-1603);
 * production callers omit it. */
export async function checkoutWorktreeDetached(
	worktreePath: string,
	sha: string,
	anchor: GitAnchor,
	afterCheckout?: () => void | Promise<void>,
): Promise<GitResult> {
	const s = await openGitStub(worktreePath, false, anchor);
	if (!("run" in s)) return s;
	try {
		let co = await s.run(
			["checkout", "--detach", "--no-recurse-submodules", sha],
			{ writesIndex: true },
		);
		if (co.code !== 0 && co.stderr.includes(OVERWRITE_REFUSAL)) {
			// A board process killed mid-checkout left part of the worktree at `sha`
			// while the entry's index and HEAD stayed behind (OTTR-1664), so every
			// retry refuses with this text and the card cannot start its review.
			// Reset the index and files to `sha` only when the dirt is provably that
			// half-done checkout; anything else keeps the refusal and fails the turn
			// start loudly. The reset is the body of `reset --hard sha` without the
			// ref update: the sealed stub's HEAD names an unresolvable ref (the stub
			// holds no refs), so a checkout here cannot see the old tree's deletions,
			// while read-tree --reset -u removes every path the head drops and needs
			// no HEAD at all. The admin entry's HEAD install below stays the same.
			if (await halfCheckoutRecoverable(s, worktreePath, sha)) {
				console.warn(
					`recovered a half-done checkout (a killed board process) in ${worktreePath}: reset the detached checkout to ${sha}`,
				);
				co = await s.run(["read-tree", "--reset", "-u", sha], {
					writesIndex: true,
				});
			}
		}
		if (co.code !== 0) return co;
		if (afterCheckout !== undefined) await afterCheckout();
		if (s.writeHead === undefined)
			return anchorRefusal("the admin entry is not held for the HEAD write");
		s.writeHead(`${sha}\n`);
		return co;
	} finally {
		s.close();
	}
}

/** Logs the skip of a candidate the base already tracks, naming the rules conflict when
 * the local AGENTS.md differs from the base's (the target ships its own rules now). */
async function logSkippedTracked(
	o: {
		mainPath: string;
		base: string;
		log: (line: string) => void | Promise<void>;
	},
	relFwd: string,
): Promise<void> {
	await o.log(`skipped ${relFwd}: ${o.base} tracks it`);
	if (relFwd !== "AGENTS.md") return;
	// AGENTS.md is small; the cap refuses a planted oversized one.
	const local = readRegular(
		path.join(o.mainPath, relFwd),
		1024 * 1024,
	).toString("utf8");
	const atBase = await git(["show", `${o.base}:AGENTS.md`], o.mainPath);
	if (atBase.code !== 0)
		throw new Error(`git show failed: ${atBase.stderr.trim()}`);
	if (local.replaceAll("\r\n", "\n") !== atBase.stdout.replaceAll("\r\n", "\n"))
		await o.log(
			"! the target now tracks AGENTS.md; move your local rules to .omp/AGENTS.md",
		);
}

/** Copies the untracked candidate files from the main checkout into destPath; returns the
 * copied paths. Shared by the task worktree copy (rules, .omp, copy extras) and the
 * release scratch copy (copy extras only). */
export async function copyUntrackedCandidates(o: {
	mainPath: string;
	/** The checkout that receives the files: a task worktree or a release scratch. */
	destPath: string;
	/** A candidate the base already tracks is skipped, never overwritten. */
	base: string;
	candidates: string[];
	log: (line: string) => void | Promise<void>;
}): Promise<string[]> {
	const candidates = o.candidates.filter((p) =>
		existsSync(path.join(o.mainPath, p)),
	);
	const copied: string[] = [];
	if (candidates.length === 0) return copied;
	// No ignore filter: local-only rules are ignored files by design (.git/info/exclude
	// or a .gitignore), and the exclude entries that this copy adds would hide them from
	// the next worktree. validateCopyPath rejects "." and the loop skips env files.
	// ponytail: ls-files --others copies whole dirs (e.g. .omp) wholesale, ignored caches too; fine for rules-scale files
	const ls = await git(
		["ls-files", "-z", "--others", "--", ...candidates],
		o.mainPath,
	);
	if (ls.code !== 0)
		throw new Error(`git ls-files failed: ${ls.stderr.trim()}`);
	// A path the base already tracks comes with the checkout: overwriting it with the
	// main checkout's stale local copy would dirty every fresh worktree (the main
	// checkout can sit behind the target that just started shipping its own rules).
	const tree = await git(
		["ls-tree", "-r", "--name-only", "-z", o.base],
		o.mainPath,
	);
	if (tree.code !== 0)
		throw new Error(`git ls-tree failed: ${tree.stderr.trim()}`);
	const trackedAtBase = new Set(tree.stdout.split("\0"));
	for (const rel of ls.stdout.split("\0")) {
		if (rel === "") continue;
		if (/^\.env/i.test(path.posix.basename(rel.replaceAll("\\", "/"))))
			continue;
		const relFwd = rel.replaceAll("\\", "/");
		if (trackedAtBase.has(relFwd)) {
			await logSkippedTracked(o, relFwd);
			continue;
		}
		copyBelow(
			{
				anchor: trustedAnchor(o.mainPath),
				file: path.join(o.mainPath, rel),
			},
			{
				anchor: worktreeAnchor(o.mainPath, o.destPath),
				file: path.join(o.destPath, rel),
			},
			o.mainPath,
		);
		copied.push(rel);
		await o.log(`copied ${rel}`);
	}
	return copied;
}

/** Copies the untracked files (rules, .omp, copy extras) into the worktree; returns the copied paths. */
async function copyUntracked(o: {
	mainPath: string;
	worktreePath: string;
	base: string;
	copyExtra: string[];
	log: (line: string) => void | Promise<void>;
}): Promise<string[]> {
	return await copyUntrackedCandidates({
		mainPath: o.mainPath,
		destPath: o.worktreePath,
		base: o.base,
		candidates: ["AGENTS.md", ".omp", ...o.copyExtra],
		log: o.log,
	});
}

/** Adds the copied untracked files to .git/info/exclude, then proves the worktree clean. */
async function excludeAndVerify(
	o: {
		mainPath: string;
		worktreePath: string;
		log: (line: string) => void | Promise<void>;
	},
	copied: string[],
): Promise<void> {
	if (copied.length === 0) return;
	const exclude = await excludeFile(o.mainPath);
	// Exclude lines accumulate across attempts (a repeated add appends the same line
	// again); append only when the exact line is not there yet.
	const excludeLines = new Set(
		(readBelow(exclude.anchor, exclude.file, 1024 * 1024) ?? Buffer.alloc(0))
			.toString("utf8")
			.split("\n"),
	);
	for (const rel of copied) {
		const relFwd = rel.replaceAll("\\", "/");
		const ci = await git(["check-ignore", "-q", "--", rel], o.worktreePath);
		if (ci.code === 1) {
			if (!excludeLines.has(`/${relFwd}`)) {
				appendLineBelow(exclude.anchor, exclude.file, `/${relFwd}`);
				excludeLines.add(`/${relFwd}`);
				await o.log(`added /${relFwd} to .git/info/exclude`);
			}
		} else if (ci.code > 1) {
			throw new Error(
				`git check-ignore failed for ${rel}: ${ci.stderr.trim()}`,
			);
		}
	}
	const st = await sealedGit(
		[
			"status",
			"--porcelain",
			"--untracked-files=all",
			"--ignore-submodules=dirty",
		],
		o.worktreePath,
	);
	if (st.code !== 0)
		throw new Error(`git status failed in worktree: ${st.stderr.trim()}`);
	if (st.stdout !== "")
		throw new Error(`worktree not clean after copying rules:\n${st.stdout}`);
}

/**
 * Idempotently adds /<rel> to the repo's common .git/info/exclude. A board-written
 * per-card file (the code scanning fallback alert list) must stay invisible to git
 * status; this is the same mechanism the copied untracked rules use.
 */
export async function ensureGitExclude(
	mainPath: string,
	rel: string,
): Promise<void> {
	const line = `/${rel.replaceAll("\\", "/")}`;
	const exclude = await excludeFile(mainPath);
	const excludeLines = new Set(
		(readBelow(exclude.anchor, exclude.file, 1024 * 1024) ?? Buffer.alloc(0))
			.toString("utf8")
			.split("\n"),
	);
	if (excludeLines.has(line)) return;
	appendLineBelow(exclude.anchor, exclude.file, line);
}

/**
 * True when a reused worktree's checkout is complete (OTTR-1665): the admin entry holds
 * a readable git index. `worktree add --no-checkout` writes none, and the checkout and
 * every stub write install the index only after their run, so an entry without one
 * proves the checkout never completed. The index read is the anchor walk's, with the
 * same caps and header checks as the stub's copy. A tree that holds a killed turn's
 * uncommitted changes by design still reads complete here; only the checkout's own
 * state decides. Throws when the anchor check refuses the entry, or when the index
 * content fails the read's own checks: a planted or corrupt index fails closed, it is
 * never quietly rebuilt over.
 */
async function checkoutComplete(
	worktreePath: string,
	anchor: GitAnchor,
): Promise<boolean> {
	const checked = await anchoredGitDirs(worktreePath, anchor);
	if (!("admin" in checked)) throw new Error(checked.stderr.trim());
	try {
		return readEntryIndex(checked.held, INDEX_COPY_CAP) !== undefined;
	} finally {
		checked.held.close();
	}
}

export async function createWorktree(o: {
	mainPath: string;
	worktreePath: string;
	branch: string;
	base: string;
	copyExtra: string[];
	/** The pinned origin: it has the LFS files that the project lacks (loadMissingLfs). */
	originUrl?: string | null;
	log: (line: string) => void | Promise<void>;
}): Promise<void> {
	for (const p of o.copyExtra) {
		const reason = validateCopyPath(p);
		if (reason) throw new Error(`invalid copy path ${p}: ${reason}`);
		if (!existsSync(path.join(o.mainPath, p)))
			throw new Error(`copy path missing in main checkout: ${p}`);
	}

	// A crashed attempt (omp dying before its turn was recorded) can leave the branch and/or
	// worktree behind; both names derive from the task id, so a retry reuses them instead of
	// failing with "branch already exists".
	let added = await addWorktree(o);
	await o.log(`worktree ${o.worktreePath} on ${o.branch}`);
	const firstCheckout = async (anchor: GitAnchor): Promise<void> => {
		if (o.originUrl) {
			try {
				const loaded = await loadMissingLfs(
					o.mainPath,
					o.originUrl,
					`refs/heads/${o.branch}`,
				);
				if (loaded > 0) await o.log(`loaded ${loaded} LFS file(s) from origin`);
			} catch (e) {
				// The checkout decides: it fails and names a file that it really needs.
				await o.log(`! ${errmsg(e)}`);
			}
		}
		await checkoutFresh(o.worktreePath, anchor);
	};

	try {
		if (added.fresh) await firstCheckout(gitAnchor(o.mainPath, o.worktreePath));
		else {
			const anchor = gitAnchor(o.mainPath, o.worktreePath);
			// OTTR-1665: the reuse skipped checkoutFresh unconditionally, so a create
			// killed before the checkout's index install was reused as if it were done
			// — the retry reported create ok on a tree that held 236 of 4000 files.
			// Rebuild instead of reusing: nothing of value sits in a checkout that
			// never completed, and the branch survives (branch is null below, so a
			// pre-existing branch keeps its commits, OTTR-1602).
			if (!(await checkoutComplete(o.worktreePath, anchor))) {
				await o.log(
					"reused worktree holds an incomplete checkout; recreating it",
				);
				await removeWorktree({
					mainPath: o.mainPath,
					worktreePath: o.worktreePath,
					branch: null,
					log: o.log,
				});
				added = await addWorktree(o);
				await firstCheckout(anchor);
			}
		}
		const copied = await copyUntracked(o);
		await excludeAndVerify(o, copied);
	} catch (e) {
		// worktree add succeeded; roll it back so a retry doesn't hit "already exists".
		// The branch goes only when this call created it: a pre-existing branch holds
		// commits past base that a delete would leave unreferenced (OTTR-1602).
		try {
			await removeWorktree({
				mainPath: o.mainPath,
				worktreePath: o.worktreePath,
				branch: added.createdBranch ? o.branch : null,
				log: o.log,
			});
		} catch (rmErr) {
			await o.log(
				`cleanup after failed createWorktree failed: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`,
			);
		}
		throw e;
	}
}

/**
 * OTTR-697, worktrunk's `wt remove --reap` pattern: a process a turn left behind and that
 * reparented to init (a leftover dev server) escapes killTree's descendant walk, and its
 * working directory sits in the tree the caller is about to destroy. The reap therefore runs
 * before the first removal attempt: the holder loses its files either way, so a holder-caused
 * failure never starts. An errno-reactive reap cannot do this job — a held cwd does not fail
 * rmdir on Linux, so EBUSY/EPERM never names the holder there, and reacting to an unrelated
 * EPERM would turn it into kills. Discovery is the platform's read-only sweep; it never names
 * the tracker's own tree or a process holding a controlling terminal (interactive shells,
 * editors). Every kill lands in the task log with pid, command and reason. No-op on platforms
 * whose discovery has no data (Windows, non-Linux).
 */
async function reapHolders(
	root: string,
	log?: (line: string) => void | Promise<void>,
): Promise<void> {
	for (const holder of platform.processesWithCwdUnder(root)) {
		await log?.(
			`reap: killing ${holder.pid} (${holder.cmd}): its working directory sits inside the worktree being removed`,
		);
		platform.killTree(holder.pid);
	}
}

export async function removeWorktree(o: {
	mainPath: string;
	worktreePath: string;
	branch: string | null;
	/** Task-log hook: reap kills land here; callers pass their card log. */
	log?: (line: string) => void | Promise<void>;
}): Promise<void> {
	await guardAdminEntries(o.mainPath, null);
	// Reap before the first attempt (see reapHolders): never as a reaction to an errno.
	if (existsSync(o.worktreePath)) await reapHolders(o.worktreePath, o.log);
	await git(["worktree", "remove", "--force", o.worktreePath], o.mainPath); // best effort
	if (existsSync(o.worktreePath)) {
		const anchor = worktreeAnchor(o.mainPath, o.worktreePath);
		for (let attempt = 0; ; attempt++) {
			try {
				removeBelow(anchor, o.worktreePath);
				break;
			} catch (e) {
				const code = (e as { code?: string }).code;
				if (attempt >= 3 || (code !== "EBUSY" && code !== "EPERM")) throw e;
				await Bun.sleep(500);
			}
		}
	}
	await guardAdminEntries(o.mainPath, o.worktreePath);
	if (o.branch) {
		// OTTR-1571: a branch delete appends its reflog in the turn-owned
		// refs/heads/ott; a turn-planted symlink there would receive the
		// delete's reflog append. Refuse the delete (best effort, as at base)
		// and never let git append through the plant.
		const reflogErr = ensureReflogPathsSafe(o.mainPath, [
			`.git/logs/refs/heads/${o.branch}`,
		]);
		if (reflogErr !== null) {
			if (o.log) await o.log(`! branch delete skipped: ${reflogErr}`);
		} else {
			await git(["branch", "-D", o.branch], o.mainPath); // best effort
		}
	}
}

export async function commitsAhead(
	worktreePath: string,
	base: string,
): Promise<number> {
	const r = await git(["rev-list", "--count", `${base}..HEAD`], worktreePath);
	if (r.code !== 0) throw new Error(`git rev-list failed: ${r.stderr.trim()}`);
	return Number.parseInt(r.stdout.trim(), 10);
}

export async function isClean(worktreePath: string): Promise<boolean> {
	const r = await sealedGit(
		[
			"status",
			"--porcelain",
			"--untracked-files=all",
			"--ignore-submodules=dirty",
		],
		worktreePath,
	);
	if (r.code !== 0 || r.stdout !== "") return false;
	return dirtySubmodules(worktreePath).then(
		(d) => d.length === 0,
		() => false,
	);
}

export async function isIntegrated(
	worktreePath: string,
	target: string,
): Promise<boolean> {
	if (!(await worktreeLinked(worktreePath))) return false;
	const r = await git(
		["merge-base", "--is-ancestor", "HEAD", target],
		worktreePath,
	);
	return r.code === 0;
}

/**
 * Worker-writable roots for the pinned-origin check (R5-1): compose mounts the project roots
 * (OMP_TRACKER_ROOTS, /workspace), OTTR_DATA_DIR (/data) and the shared home volume (/root)
 * into every worker read-write, so a repo under them is a repo a work turn can rewrite, and
 * a push runs its pre-receive hook in the server's git next to the tokens. Set once at boot,
 * only when OTTR_DATA_DIR names a worker boundary; empty (native single-user boards, tests)
 * allows every local pin.
 */
let workerRoots: readonly string[] = [];
export function setWorkerRoots(roots: readonly string[]): void {
	workerRoots = roots.map((r) => path.resolve(r));
}

/** The local path a pinned URL names, resolved; null when the URL is not local
 * (https/ssh and other schemes, scp-style ssh). A `file://` URL is always local: current
 * git ignores its authority and serves the path after the first raw `/` locally, and with
 * no raw `/` it url-decodes the whole remainder as the path — both forms get the
 * worker-root check. Without a scheme, git reads scp-style ssh only when the first colon
 * precedes the first slash (connect.c url_is_local_not_ssh) — `./x:y.git` and `../bare.git`
 * are local paths and get the worker-root check. */
function localPinPath(mainPath: string, pinned: string): string | null {
	if (/^file:\/\//i.test(pinned)) {
		const slash = pinned.indexOf("/", 7);
		return path.resolve(
			mainPath,
			decodeURIComponent(pinned.slice(slash === -1 ? 7 : slash)),
		);
	}
	if (/^[A-Za-z]:[\\/]/.test(pinned) || pinned.startsWith("\\\\"))
		return path.resolve(pinned);
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(pinned)) return null; // https:, ssh:, ext::, …
	if (pinned.startsWith("/")) return path.resolve(pinned);
	const colon = pinned.indexOf(":");
	if (colon === -1) return path.resolve(mainPath, pinned);
	const slash = pinned.indexOf("/");
	return slash !== -1 && slash < colon ? path.resolve(mainPath, pinned) : null;
}

const sameOrUnder = (child: string, root: string): boolean => {
	const rel = path.relative(root, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * OTTR-1553 (docs/specs/ref-write-redirect.md): the board's git runs as root, and the
 * protected layout leaves `.git/refs/heads/ott` and `.git/refs/remotes` owned by the
 * project's turn uid, so a turn can plant a symref file, an OS symlink, or a directory
 * alias in the tracking chain and redirect any classic write that walks the name (a
 * fetch refspec destination, an update-ref) into `refs/heads`. The helpers here resolve
 * every component below the gitdir through pinned per-component opens
 * (`/proc/self/fd/<fd>/<name>` with `O_NOFOLLOW|O_DIRECTORY`, turnUid.ts's private
 * pinChildIfPresent pattern): root may traverse turn-owned real directories, it can
 * never be redirected by one. `refs/ottr/**` — the fetch staging namespace the board
 * owns outright — gets the same walk plus a quarantine: a hostile shape there is moved
 * under `.git/ottr-quar-<random>/` (removeStaleLock's convention, never deleted) and
 * rebuilt, so the fetch proceeds without following the plant.
 */

/** The uid a server-side ref write runs as: root (0) on the board, the process's own
 * uid on a development host — isolationEnabled() is exactly "running as root", so this
 * is the spec's server uid 0 wherever the protected layout applies. */
function serverRefUid(): number {
	return process.getuid?.() ?? 0;
}

/** The path components of a full ref below the gitdir. "." and ".." never occur in a
 * ref name and would escape the pinned walk (openat accepts them through /proc/self/fd),
 * so they refuse like any other non-ref. */
function refComponents(ref: string): string[] | null {
	const parts = ref.split("/");
	if (
		parts.length < 2 ||
		parts.some((p) => p === "" || p === "." || p === "..")
	)
		return null;
	return parts;
}

/** Open `name` below a pinned directory fd as a real directory. Mirrors turnUid.ts's
 * private pinChildIfPresent, reporting instead of throwing: `absent` lets a caller
 * create the entry, `refused` fails the write closed (a symlink at any component must
 * never be followed, whatever the uid). */
function pinServerChild(
	parentFd: number,
	name: string,
): { fd: number } | { absent: true } | { refused: "ELOOP" | "ENOTDIR" } {
	try {
		return {
			fd: openSync(
				`/proc/self/fd/${parentFd}/${name}`,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
			),
		};
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { absent: true };
		if (code === "ELOOP" || code === "ENOTDIR") return { refused: code };
		throw err;
	}
}

/** Pin the main checkout's gitdir (O_NOFOLLOW: a planted `.git` fails closed; the
 * directory itself is outside the turn-writable surface). */
function pinGitDir(mainPath: string): number {
	return openSync(
		path.join(mainPath, ".git"),
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
	);
}

/** The confine.ts platform gate (the repo's convention for /proc/self/fd walks):
 * Linux with /proc/self/fd. Everywhere else — Windows, macOS, a host without
 * procfs — the hardened ref helpers keep the pre-OTTR-1553 git behavior, because
 * those hosts run no turn-uid layout and the turn-owned plant class cannot exist
 * there. */
const REF_GUARD_DEFAULT =
	process.platform === "linux" && existsSync("/proc/self/fd");
let refGuarded = REF_GUARD_DEFAULT;
/** Test seam for the unguarded fallback (the setLayoutOwnerProjects pattern);
 * production never calls it. */
export function setRefGuarded(guarded: boolean): void {
	refGuarded = guarded;
}

/** True on the guarded platform class (Linux with /proc/self/fd): the hardened
 * ref helpers and the OTTR-1573 pre-clears run. release.ts asks before it clears
 * a planted landing-branch leaf; callers outside this module never read the
 * module state any other way. */
export function refGuardEnabled(): boolean {
	return refGuarded;
}

/** O_PATH's stable Linux ABI value (asm-generic/fcntl.h): bun-types omits the
 * constant, and an O_PATH open is the only open that neither follows a planted
 * symlink (O_NOFOLLOW covers that) nor blocks on a planted FIFO at a reflog
 * path. A kernel without it fails the guard's opens and the write fails
 * closed. */
const fsConstantsEx = constants as typeof constants & { O_PATH?: number };
const oPathConst =
	typeof fsConstantsEx.O_PATH === "number" ? fsConstantsEx.O_PATH : 0o10000000;

/**
 * Refuses a root git ref or HEAD write whose reflog path holds a plant
 * (OTTR-1571, docs/specs/ref-write-redirect.md). git appends a ref update's
 * reflog with `O_APPEND|O_CREAT` and follows symlinks, so a turn-planted
 * symlink at any component of `.git/logs/...` redirects the append to the link
 * target, at any path root can write. Every rel below the gitdir is walked
 * with per-component O_NOFOLLOW opens (pinServerChild, the writeServerRef
 * walk); the leaf is opened O_PATH|O_NOFOLLOW and checked by fstat. A symlink
 * at any component, a leaf that is neither a regular file nor a directory (a
 * FIFO root's O_APPEND would hang on, a socket, a device), and a leaf file
 * with more than one link (a hard link the turn can keep alive outside the
 * repo and write through after the check) refuse the write, naming the rel.
 * The caller never runs its git command, and the guard itself creates,
 * changes, removes and owns nothing. A missing component passes: git creates
 * what it needs itself.
 *
 * The limit, stated openly: this walk is check-then-use. A process of the
 * turn uid that runs at the same moment can still swap the path between the
 * check and the write, and this guard cannot close that race — the follow-up
 * card (the uid-side design, saved at refs/ott-saved/OTTR-1571-uid) owns it.
 *
 * `logRels` name paths relative to the project dir, for example
 * `.git/logs/refs/heads/ott/<branch>` or `.git/logs/HEAD`. Returns null when
 * every rel is safe, else a one-line error text naming the rel.
 */
export function ensureReflogPathsSafe(
	mainPath: string,
	logRels: readonly string[],
): string | null {
	if (!refGuarded) return null;
	const fdStack: number[] = [];
	try {
		const rootFd = pinGitDir(mainPath);
		fdStack.push(rootFd);
		for (const rel of logRels) {
			const parts = rel.split("/");
			if (
				parts[0] !== ".git" ||
				parts.length < 2 ||
				parts.some((p) => p === "" || p === "." || p === "..")
			)
				return `reflog guard: "${rel}" is not a gitdir-relative path`;
			let parentFd = rootFd;
			for (let i = 1; i < parts.length; i++) {
				const name = parts[i]!;
				const last = i === parts.length - 1;
				if (!last) {
					const pinned = pinServerChild(parentFd, name);
					// Absent: git creates the rest of the chain itself.
					if ("absent" in pinned) break;
					if ("refused" in pinned)
						return `reflog guard: refusing a planted entry (${pinned.refused}) at "${rel}"`;
					fdStack.push(pinned.fd);
					parentFd = pinned.fd;
					continue;
				}
				let fd: number;
				try {
					// O_PATH|O_NOFOLLOW: an O_PATH open never blocks on a planted
					// FIFO and, on Linux, does not fail ELOOP for a symlink — the
					// shape check is the fstat below, not the open. Nothing is
					// read or written here.
					fd = openSync(
						`/proc/self/fd/${parentFd}/${name}`,
						oPathConst | constants.O_NOFOLLOW,
					);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
					throw err;
				}
				fdStack.push(fd);
				const st = fstatSync(fd);
				if (st.isSymbolicLink())
					return `reflog guard: refusing a planted symlink at "${rel}"`;
				if (!st.isFile() && !st.isDirectory())
					return `reflog guard: refusing a planted non-file entry at "${rel}"`;
				// A hard link: the turn can keep the second name alive outside
				// the repo and write the target through it after the check.
				if (st.isFile() && st.nlink > 1)
					return `reflog guard: refusing a hard-linked log file (nlink ${st.nlink}) at "${rel}"`;
			}
		}
		return null;
	} catch (err) {
		return `reflog guard failed: ${errmsg(err)}`;
	} finally {
		for (const fd of fdStack) closeSync(fd);
	}
}

/**
 * git's own loose-ref lock retry window (refs/files-backend.c backs a held lock off
 * in milliseconds until core.filesRefLockTimeout passes; the default is 100 ms): a
 * live concurrent holder — a turn's fetch running its own git — releases inside it,
 * so the hardened writers retry the create before they refuse. Without the window,
 * a momentary lock turned every contended board refresh into a hard failure
 * (OTTR-1568). A lock held past the window is refused: no sweeper repairs a ref
 * lock (mainCheckout's LOCK_FILES repair covers only index.lock and
 * packed-refs.lock), so the refusal must name the lock.
 */
const REF_LOCK_WINDOW_MS = 100;
const REF_LOCK_BACKOFF_MS = [1, 2, 4, 8, 16, 32, 64] as const;

/** Synchronous sleep for the lock retry: Atomics.wait with a short timeout, the
 * standard main-thread-safe way to block without spinning. */
function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Creates the lock at `lockPath` (O_CREAT|O_EXCL|O_NOFOLLOW), retrying an EEXIST
 * through git's default lock window with a doubling backoff. Returns the lock fd,
 * or null when the window passed with the lock still held (the caller refuses with
 * git's wording). Any other open error rethrows into the caller's outer catch. */
function acquireRefLock(lockPath: string): number | null {
	// The monotonic clock (performance.now()): a wall-clock step back while a lock
	// stays held must not stretch the retry window past git's 100 ms.
	const deadline = performance.now() + REF_LOCK_WINDOW_MS;
	let step = 0;
	for (;;) {
		try {
			return openSync(
				lockPath,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o644,
			);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const remaining = deadline - performance.now();
			if (remaining <= 0) return null;
			sleepMs(Math.min(REF_LOCK_BACKOFF_MS[step] ?? 64, remaining));
			if (step < REF_LOCK_BACKOFF_MS.length - 1) step++;
		}
	}
}

/**
 * Writes one loose server ref (`<sha>\n`) below the main checkout's gitdir without
 * traversing a planted component: every intermediate directory is pinned with
 * O_NOFOLLOW|O_DIRECTORY (missing ones are created 0755), and the leaf is written
 * through a `<leaf>.lock` file (O_CREAT|O_EXCL|O_NOFOLLOW) renamed onto whatever shape
 * sits at the leaf — a symref file, an OS symlink, or a regular ref, all replaced
 * atomically, none followed. A lock at the leaf is retried through git's own default
 * lock window (core.filesRefLockTimeout, 100 ms — a live concurrent holder, a turn's
 * fetch running its own git, releases inside it) and then refused with git's own
 * wording (the trusted-refresh callers turn that into their fail-closed path). The
 * lock is released on every error exit after the create; a crash between the create
 * and the rename leaves it behind like git's own crash does, and the refusal names
 * it. Fail closed: a plant anywhere in
 * the chain returns an error naming the ref, and the plant is never repaired (it is
 * turn state; the supervisor's drift check owns repairs). Returns null on success,
 * else a one-line error text naming the ref. restoreLayoutOwners runs after a
 * successful write, the same contract every other server-side write follows.
 */
export function writeServerRef(
	mainPath: string,
	ref: string,
	sha: string,
): string | null {
	if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))
		return `writing ${ref}: "${sha.slice(0, 12)}…" is not a hex sha`;
	const parts = refComponents(ref);
	if (parts === null) return `writing ${ref}: not a full ref name`;
	const fdStack: number[] = [];
	try {
		fdStack.push(pinGitDir(mainPath));
		let parentFd = fdStack[0]!;
		for (const name of parts.slice(0, -1)) {
			let pinned = pinServerChild(parentFd, name);
			if ("absent" in pinned) {
				mkdirSync(`/proc/self/fd/${parentFd}/${name}`, { mode: 0o755 });
				pinned = pinServerChild(parentFd, name);
			}
			if (!("fd" in pinned))
				return `writing ${ref}: refusing ${
					"absent" in pinned
						? "a chain that did not reopen"
						: `a planted entry (${pinned.refused})`
				} at "${name}"`;
			fdStack.push(pinned.fd);
			parentFd = pinned.fd;
		}
		const leaf = parts[parts.length - 1]!;
		const lockPath = `/proc/self/fd/${parentFd}/${leaf}.lock`;
		const refPath = `/proc/self/fd/${parentFd}/${leaf}`;
		const lockFd = acquireRefLock(lockPath);
		if (lockFd === null) {
			// The retry window passed with the lock still held. A live holder (a turn's
			// concurrent fetch) releases inside it; one that outlives it is a leftover,
			// and no sweeper repairs a ref lock — mainCheckout's LOCK_FILES repair
			// covers only index.lock and packed-refs.lock — so the refusal names the
			// lock. Nothing here follows the name; the refusal is the error, never a
			// read.
			return `cannot lock ref '${ref}': "${leaf}.lock" exists`;
		}
		try {
			try {
				writeSync(lockFd, `${sha}\n`);
			} finally {
				closeSync(lockFd);
			}
			// The rename replaces the leaf whatever it holds (a symref file, an OS symlink,
			// a regular ref) — rename never follows its target.
			renameSync(lockPath, refPath);
		} catch (err) {
			// Release the lock the create acquired on every failure exit (write, close,
			// rename): a leftover .lock would refuse every later write and refresh, and
			// the supervisor's LOCK_FILES repair covers only index and packed-refs locks.
			// The unlink runs through the pinned parent and never follows the name;
			// ENOENT means the name is already gone.
			try {
				unlinkSync(lockPath);
			} catch {
				// the lock is already gone
			}
			return `writing ${ref} failed: ${errmsg(err)}`;
		}
		restoreLayoutOwners(mainPath);
		return null;
	} catch (err) {
		return `writing ${ref} failed: ${errmsg(err)}`;
	} finally {
		for (const fd of fdStack) closeSync(fd);
	}
}

/**
 * Deletes one server ref below the main checkout's gitdir without traversing a
 * planted component (see writeServerRef): the chain walk pins every intermediate
 * directory O_NOFOLLOW|O_DIRECTORY, then the leaf is unlinked through the pinned
 * parent — rename-class semantics, never a follow. A missing chain or leaf is
 * success (the ref is already gone); a directory at the leaf (EISDIR, EPERM) fails
 * closed. OTTR-1568 (operator decision): on the root host the protected layout
 * holds no packed-refs file, and the supervisor's repair owns one that returns, so
 * the delete only looks — a packed-refs file there refuses the whole delete and
 * names the file, and no older packed value can come back behind the loose unlink.
 * A hand rewrite raced a concurrent pack (the board's second-model check), so none
 * exists; where the server is not root the caller keeps git's own delete
 * (deleteRemoteBranch), which removes both shapes under git's locks. Returns null
 * on success, else a one-line error text naming the ref.
 */
export function deleteServerRef(mainPath: string, ref: string): string | null {
	const parts = refComponents(ref);
	if (parts === null) return `deleting ${ref}: not a full ref name`;
	const fdStack: number[] = [];
	try {
		if (isolationEnabled()) {
			// The root host's look, before any unlink: the refusal deletes nothing.
			const probeFd = pinGitDir(mainPath);
			fdStack.push(probeFd);
			// A look, never an open: the open of a planted FIFO waits for a writer.
			const packed = lstatSync(`/proc/self/fd/${probeFd}/packed-refs`, {
				throwIfNoEntry: false,
			});
			if (packed !== undefined)
				return `deleting ${ref}: "packed-refs" exists (the protected layout holds none; the supervisor's repair owns one that returns)`;
		}
		fdStack.push(pinGitDir(mainPath));
		let parentFd = fdStack[0]!;
		for (const name of parts.slice(0, -1)) {
			const pinned = pinServerChild(parentFd, name);
			if ("absent" in pinned) return null; // the ref cannot exist below a missing dir
			if ("refused" in pinned)
				return `deleting ${ref}: refusing a planted entry (${pinned.refused}) at "${name}"`;
			fdStack.push(pinned.fd);
			parentFd = pinned.fd;
		}
		try {
			unlinkSync(`/proc/self/fd/${parentFd}/${parts[parts.length - 1]!}`);
			return null;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return null;
			if (code === "EISDIR" || code === "EPERM")
				return `deleting ${ref}: refusing the directory or unlink-proof shape at the leaf (${code})`;
			throw err;
		}
	} catch (err) {
		return `deleting ${ref} failed: ${errmsg(err)}`;
	} finally {
		for (const fd of fdStack) closeSync(fd);
	}
}

/**
 * Clears a symref-shaped leaf (`ref: <target>`) through the pinned chain, never
 * following a planted component (deleteServerRef's walk). OTTR-1573: git 2.51+
 * (verified on 2.56.1, 450fc2bace "refs: do not clobber dangling symrefs")
 * refuses a create-only --no-deref write while a symref file sits at the name
 * ("cannot lock ref '…': dangling symref already exists"), and git 2.51+'s
 * by-URL push runs the remote-tracking update (repo_remote_for_push_tracking),
 * whose deref moved and deleted refs/heads/main through a planted leaf. git
 * 2.47.3 clobbered the leaf instead and left by-URL pushes alone. Callers clear
 * a symref-shaped leaf before such writes, so both versions behave the same:
 * the plant is replaced or removed, never followed. A plain leaf, an OS symlink
 * leaf (ELOOP) and a missing leaf stay untouched — git's own handling of those
 * shapes is identical on both versions. A planted chain component refuses the
 * clear, naming the ref. Guarded hosts only; returns null when nothing needed
 * clearing or the clear landed, else a one-line error text naming the ref.
 */
export function clearSymrefLeaf(mainPath: string, ref: string): string | null {
	const parts = refComponents(ref);
	if (parts === null) return `clearing ${ref}: not a full ref name`;
	const fdStack: number[] = [];
	try {
		fdStack.push(pinGitDir(mainPath));
		let parentFd = fdStack[0]!;
		for (const name of parts.slice(0, -1)) {
			const pinned = pinServerChild(parentFd, name);
			if ("absent" in pinned) return null; // the leaf cannot exist below a missing dir
			if ("refused" in pinned)
				return `clearing ${ref}: refusing a planted entry (${pinned.refused}) at "${name}"`;
			fdStack.push(pinned.fd);
			parentFd = pinned.fd;
		}
		const leaf = parts[parts.length - 1]!;
		// OTTR-1573 send-back #8: the type check comes before any readable open, so a
		// planted FIFO can never block this process — an O_PATH|O_NOFOLLOW open neither
		// follows symlinks nor blocks on a FIFO (pinServerChild's own contract).
		let fd: number;
		try {
			fd = openSync(
				`/proc/self/fd/${parentFd}/${leaf}`,
				oPathConst | constants.O_NOFOLLOW,
			);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ELOOP") {
				// OTTR-1573 send-back #10: a filesystem symlink at the leaf. git reads a
				// loose ref through a symlink, so a target holding "ref: <target>" is a
				// symref the write follows. Unlink the link itself (unlink never follows
				// its final component), never the target file; the next tracking write
				// recreates a plain file at the name.
				try {
					unlinkSync(`/proc/self/fd/${parentFd}/${leaf}`);
					return null;
				} catch (unlinkErr) {
					if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT")
						return null;
					throw unlinkErr;
				}
			}
			// Absent (ENOENT) or a shape the open refuses for other reasons: git's
			// own handling decides, the same on both versions. Nothing to clear.
			return null;
		}
		try {
			const st = fstatSync(fd);
			// O_PATH|O_NOFOLLOW opens a symlink leaf successfully — the fd then refers
			// to the link itself (send-back #10). git reads a loose ref through a
			// symlink, so the write would follow it: unlink the link (unlink never
			// follows its final component), never the target file.
			if ((st.mode & 0o170000) === 0o120000) {
				try {
					unlinkSync(`/proc/self/fd/${parentFd}/${leaf}`);
					return null;
				} catch (unlinkErr) {
					if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT")
						return null;
					throw unlinkErr;
				}
			}
			if (!st.isFile()) return null; // FIFO, dir, socket: git's own handling
			// Read through the pinned inode: /proc/self/fd/<fd> reopens exactly this
			// file (no path re-resolution, no race against a swapped-in shape), and a
			// regular-file open cannot block.
			const readFd = openSync(`/proc/self/fd/${fd}`, constants.O_RDONLY);
			try {
				const buf = Buffer.alloc(1024);
				const n = readSync(readFd, buf, 0, 1024, 0);
				// OTTR-1573 send-back #9: git's loose-symref grammar is "ref:" followed
				// by any run of whitespace and then the referent — no newline required
				// and no space required (refs/files-backend.c parse_loose_ref_contents).
				// Anything starting with "ref:" is symref-shaped; a hex sha never is.
				if (!/^ref:/.test(buf.toString("utf8", 0, n))) return null;
			} finally {
				closeSync(readFd);
			}
		} finally {
			closeSync(fd);
		}
		try {
			unlinkSync(`/proc/self/fd/${parentFd}/${leaf}`);
			return null;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return null;
			if (code === "EISDIR" || code === "EPERM")
				return `clearing ${ref}: refusing the directory shape at the leaf (${code})`;
			throw err;
		}
	} catch (err) {
		return `clearing ${ref} failed: ${errmsg(err)}`;
	} finally {
		for (const fd of fdStack) closeSync(fd);
	}
}

/** True when `leaf` below the pinned parent reads as one hex sha line (the shape a
 * fetch-refspec staging ref holds). The O_NOFOLLOW open re-verifies after the caller's
 * lstat, so a swapped-in symlink fails the read, not the fetch. */
function stagingLeafIsSha(parentFd: number, leaf: string): boolean {
	let fd: number;
	try {
		fd = openSync(
			`/proc/self/fd/${parentFd}/${leaf}`,
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
	} catch {
		return false;
	}
	try {
		const buf = Buffer.alloc(128);
		const n = readSync(fd, buf, 0, 128, 0);
		return /^([0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(buf.toString("utf8", 0, n));
	} catch {
		return false;
	} finally {
		closeSync(fd);
	}
}
/** The owner uid of a pinned path, for the quarantine log; null when it is gone. */
function lstatUid(p: string): number | null {
	try {
		return lstatSync(p).uid;
	} catch {
		return null;
	}
}

/**
 * Verifies the fetch staging namespace `ref` (a full ref under `refs/ottr/`, e.g.
 * `refs/ottr/fetch/main` or `refs/ottr/pr/5`) before a fetch writes into it. Every
 * directory component must be a real directory owned by the server uid; a hostile
 * shape (a planted symlink, a non-directory, another uid's directory) is renamed into
 * a quarantine directory inside the closed `.git` (`ottr-quar-*`, created on first
 * need, never deleted) and the directory is rebuilt 0755, so the fetch proceeds without
 * following the plant. The leaf must be absent or a server-owned regular file holding
 * one hex sha; anything else (a symref file, a symlink, a directory, a foreign owner)
 * moves to the quarantine and the fetch writes a fresh leaf. Every quarantine move is
 * logged with the path and the found uid (OTTR-1631: the 2026-12-26 incident moved a
 * project's whole refs tree with no log line and no notice). The shared "refs"
 * component itself is never renamed and never recreated: a foreign owner or a hostile
 * shape there fails the staging closed with an error that names the path (and the
 * found uid for an owner mismatch), because the quarantine is only safe for refs/ottr
 * and below — "refs" holds every branch of the repo. Returns null when the
 * namespace is ready, else a one-line error text naming the ref.
 */
export function ensureFetchStageDir(
	mainPath: string,
	ref: string,
	serverUid: number = serverRefUid(),
): string | null {
	const parts = refComponents(ref);
	if (parts === null) return `staging ${ref}: not a full ref name`;
	const fdStack: number[] = [];
	let quarDir: string | null = null;
	const quarantine = (): string => {
		// Lazy: only a hostile shape pays for the mkdtemp. Inside the closed .git, so
		// the turn cannot plant or read the move target; contents stay until an
		// operator or a sweep removes them.
		if (quarDir === null)
			quarDir = mkdtempSync(path.join(mainPath, ".git", "ottr-quar-"));
		return quarDir;
	};
	// OTTR-1631: a quarantine move is never silent again — the log carries the
	// path and the found uid, so an operator can trace and restore what moved.
	const quarLog = (rel: string, uid: number | null): void => {
		const dir = quarDir === null ? "ottr-quar-*" : path.basename(quarDir);
		console.warn(
			`[refs] staging ${ref}: quarantined "${rel}" (uid ${uid ?? "unknown"}) into ${dir}`,
		);
	};
	try {
		fdStack.push(pinGitDir(mainPath));
		let parentFd = fdStack[0]!;
		for (const [depth, name] of parts.slice(0, -1).entries()) {
			const rel = `.git/${parts.slice(0, depth + 1).join("/")}`;
			// OTTR-1631: "refs" is the shared parent of every branch, tag and note
			// in the repo. The quarantine below is safe only for refs/ottr and
			// below; a foreign owner or a hostile shape at "refs" fails the staging
			// closed with the path and the found uid, and the name is never renamed
			// and never recreated.
			if (name === "refs") {
				const pinned = pinServerChild(parentFd, name);
				if ("fd" in pinned) {
					const uid = fstatSync(pinned.fd).uid;
					if (uid !== serverUid) {
						closeSync(pinned.fd);
						return `staging ${ref}: refusing "${rel}": owner uid ${uid} is not the server uid ${serverUid}`;
					}
					fdStack.push(pinned.fd);
					parentFd = pinned.fd;
					continue;
				}
				if ("refused" in pinned)
					return `staging ${ref}: refusing "${rel}": a planted symlink or non-directory (${pinned.refused})`;
				return `staging ${ref}: refusing: "${rel}" is missing`;
			}
			let pinned = pinServerChild(parentFd, name);
			if ("fd" in pinned) {
				const uid = fstatSync(pinned.fd).uid;
				if (uid !== serverUid) {
					closeSync(pinned.fd);
					const target = quarantine();
					renameSync(
						`/proc/self/fd/${parentFd}/${name}`,
						path.join(target, name),
					);
					quarLog(rel, uid);
					mkdirSync(`/proc/self/fd/${parentFd}/${name}`, { mode: 0o755 });
					pinned = pinServerChild(parentFd, name);
				}
			} else {
				if ("refused" in pinned) {
					const uid = lstatUid(`/proc/self/fd/${parentFd}/${name}`);
					const target = quarantine();
					renameSync(
						`/proc/self/fd/${parentFd}/${name}`,
						path.join(target, name),
					);
					quarLog(rel, uid);
				}
				mkdirSync(`/proc/self/fd/${parentFd}/${name}`, { mode: 0o755 });
				pinned = pinServerChild(parentFd, name);
			}
			if (!("fd" in pinned))
				return `staging ${ref}: "${name}" did not reopen as a server-owned directory`;
			fdStack.push(pinned.fd);
			parentFd = pinned.fd;
		}
		const leaf = parts[parts.length - 1]!;
		const leafPath = `/proc/self/fd/${parentFd}/${leaf}`;
		let st: Stats;
		try {
			st = lstatSync(leafPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			return null; // absent: the fetch writes it fresh
		}
		if (st.isFile() && st.uid === serverUid && stagingLeafIsSha(parentFd, leaf))
			return null;
		const target = quarantine();
		renameSync(leafPath, path.join(target, leaf));
		quarLog(`.git/${ref}`, st.uid);
		return null;
	} catch (err) {
		return `staging ${ref} failed: ${errmsg(err)}`;
	} finally {
		for (const fd of fdStack) closeSync(fd);
	}
}

/**
 * Refuses to run network git for a pinned origin URL that a work turn could have bent (R5-1,
 * docs/specs/pinned-origin-url.md): a local pin under a worker-writable root would push into
 * a repo the turn can rewrite; a pin that is not a URL or path (a leading `-` would parse as
 * a git option and could drop the repository argument, falling back to the planted default
 * remote) is refused; and an `url.<base>.insteadOf` or `url.<base>.pushInsteadOf` entry
 * matching the pin (any config scope — the repo config is worker-writable) would redirect the
 * call to a repo the pin never named. git's rewrite rule is over-approximated to fail closed:
 * any matching prefix refuses, whatever the longest-match outcome would be. A `remote"<pin>"`
 * section (any key, any scope) is refused too: git resolves a repository argument as a
 * remote name before it reads the argument as a URL, so the same-named section would receive
 * the call — and every key under it (a per-remote proxy, keys later git versions add)
 * would bend that call — instead of the pinned repo. The config read is
 * a local subcommand: gitEnv strips the auth env from it. Returns the error text, else null.
 */
export async function checkPinnedRemote(
	mainPath: string,
	pinned: string,
): Promise<string | null> {
	if (pinned.startsWith("-"))
		return `the pinned origin ${pinned} is not a URL or path; re-pin the origin remote`;
	const local = localPinPath(mainPath, pinned);
	if (local !== null) {
		const root = workerRoots.find((root) => sameOrUnder(local, root));
		if (root !== undefined)
			return `the pinned origin ${pinned} sits under worker-writable ${root}; the board never pushes or fetches a repo a work turn can rewrite`;
	}
	const r = await git(["config", "--list", "-z"], mainPath);
	for (const entry of r.stdout.split("\0")) {
		const nl = entry.indexOf("\n");
		// A valueless entry (an implicit boolean such as remote."<pin>".promisor,
		// planted as a bare key line in the file) serializes as the key alone,
		// no newline: the record must reach the scans below all the same.
		const key = nl === -1 ? entry : entry.slice(0, nl);
		// Both rewrite keys: insteadOf bends fetches, pushInsteadOf bends pushes only —
		// either would send the pinned call to a repo the pin never named.
		if (/^url\..*\.(?:push)?insteadof$/i.test(key)) {
			if (nl !== -1 && pinned.startsWith(entry.slice(nl + 1)))
				return `repo config rewrites the pinned origin: an url.<…>.(push)insteadOf entry matches it; remove that entry, the board pushes and fetches only the pinned URL`;
			continue;
		}
		// A remote section named exactly like the pin (OTTR-1002): git resolves a
		// repository argument as a remote name before it reads the argument as a URL,
		// so remote."<pin>".url/pushurl would receive the call — and the host-scoped
		// credential — instead of the pinned repo. Remote names are case-sensitive
		// config subsections, so the name comparison is exact.
		const m = /^remote\.(.*)\.(?:url|pushurl)$/i.exec(key);
		if (m !== null && m[1] === pinned)
			return `repo config plants a remote named like the pinned origin: a remote.<…>.url/pushurl section would receive the call instead; remove that entry, the board pushes and fetches only the pinned URL`;
		// OTTR-1300: the same-named section's other keys bend the pinned call too —
		// remote.<pin>.proxy would carry the call's traffic and credential through
		// a planted proxy, and later git versions add keys. Any key under the exact
		// subsection refuses, fail closed like the rewrite scan; the branch above
		// keeps OTTR-1002's url/pushurl message.
		const sub = /^remote\.(.+)\.[^.]+$/i.exec(key);
		if (sub !== null && sub[1] === pinned)
			return `repo config plants a remote named like the pinned origin: a remote.<…> section key would apply to the pinned call; remove that entry, the board pushes and fetches only the pinned URL`;
	}
	return null;
}

/** OTTR-1581: the capture-name forms a hostile answer or a hostile store value could
 * abuse: a bare `@` (HEAD itself), a rev-parse/reflog token (`x@{1}` resolves an older
 * reflog entry through `origin/x@{1}^{commit}`), and the `ott/` prefix (the board's
 * turn-owned branch namespace: a planted `refs/heads/ott/x` symref would redirect the
 * merge-time fast-forward). The same check runs in two places: on the pinned origin's
 * ls-remote answer (pinnedDefaultBranch), and on the capture value the store already
 * holds (resolveTarget) — a stored name that fails it counts as not captured. */
function hostileCaptureName(name: string): boolean {
	return name === "@" || name.includes("@{") || name.startsWith("ott/");
}

/**
 * OTTR-1572: the origin's default branch, read over the pinned origin URL — the one
 * default-branch source a work turn cannot write. The clone's `refs/remotes/origin/HEAD`
 * is a loose symref inside the turn-owned `.git/refs/remotes`, so a turn can re-point it
 * at any origin branch and choose the merge target; `ls-remote --symref` answers from the
 * remote's own HEAD instead. The capture names the pinned URL, and checkPinnedRemote
 * refuses the plantable config forms (an insteadOf rewrite, a remote named like the pin)
 * first. Returns null on any failure — refused pin, unreachable origin, unborn HEAD, or a
 * symref target that is not a bare branch name — so the caller keeps its previous pin or
 * falls back to the turn-writable symref read, and never adopts a hostile name. The name
 * shape mirrors parseTargetBranch's rule for the operator-set `targetBranch`.
 */
export async function pinnedDefaultBranch(
	mainPath: string,
	originUrl: string,
): Promise<string | null> {
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) return null;
	const r = await git(
		["ls-remote", "--symref", "--", originUrl, "HEAD"],
		mainPath,
		20_000,
	);
	if (r.code !== 0) return null;
	for (const line of r.stdout.split("\n")) {
		const m = /^ref: (refs\/heads\/\S+)\tHEAD$/.exec(line);
		const target = m?.[1];
		if (target === undefined) continue;
		const name = target.slice("refs/heads/".length);
		// The name shape mirrors parseTargetBranch's rule and adds git's ref-syntax
		// characters: a hostile server's symref answer must never form a glob refspec,
		// an odd rev-parse token, or the canonical origin/<branch> target shape.
		// hostileCaptureName (OTTR-1581) adds the forms the base shape check misses:
		// `@{`, the bare `@`, and the turn-owned `ott/` namespace.
		return name.length > 0 &&
			name.length <= 200 &&
			!/[\p{Cc}\s]/u.test(name) &&
			!name.startsWith("-") &&
			!name.startsWith(".") &&
			!name.endsWith("/") &&
			!name.endsWith(".lock") &&
			!name.includes("..") &&
			!name.startsWith("origin/") &&
			!hostileCaptureName(name) &&
			!/[[\]:?*~^\\]/.test(name)
			? name
			: null;
	}
	return null;
}

/** OTTR-1581: one shared deadline for every boot capture. Each job's answer is taken when
 * it arrives before the deadline; past the deadline the answer is discarded, and the
 * project stays without a capture exactly as with a failed capture — the next boot asks
 * again. The abandoned git child ends at its own 20 s cut. server.ts runs this before the
 * targets, the recovery and Bun.serve, with one 5 s limit for all projects together. */
export async function captureBootDefaultBranches(
	jobs: { mainPath: string; originUrl: string }[],
	limitMs: number,
): Promise<(string | null)[]> {
	const deadline = Date.now() + limitMs;
	return Promise.all(
		jobs.map(async ({ mainPath, originUrl }) => {
			const capture = pinnedDefaultBranch(mainPath, originUrl).catch(
				() => null,
			);
			// A capture that lands first wins; the timer still fires at the deadline and
			// resolves a promise nobody awaits.
			const { promise: timer, resolve: fireTimer } =
				Promise.withResolvers<"timeout">();
			setTimeout(fireTimer, Math.max(0, deadline - Date.now()), "timeout");
			const winner = await Promise.race([capture, timer]);
			return winner === "timeout" ? null : winner;
		}),
	);
}

/**
 * The raw URL of the origin remote, read once to pin it (docs/specs/pinned-origin-url.md);
 * null when origin is missing or git cannot read it. `get-url` applies `insteadOf`, so a
 * rewrite planted before the pin lands is stored rewritten — and every use still runs
 * checkPinnedRemote, which refuses while that entry exists.
 */
export async function originRemoteUrl(
	mainPath: string,
): Promise<string | null> {
	const r = await git(["remote", "get-url", "origin"], mainPath);
	return r.code === 0 ? r.stdout.trim() || null : null;
}

/**
 * Replaces userinfo in URLs ("//user:pass@host") with "[REDACTED]": git echoes the configured
 * URL in push and fetch errors, and a pinned origin URL may embed credentials. Hosts without
 * userinfo stay byte-identical; scp-style remotes ("git@host:path") carry no credential.
 */
export function redactUrlCredentials(text: string): string {
	return text.replace(
		/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s@/]*@/g,
		(m) => `${m.slice(0, m.indexOf("://") + 3)}[REDACTED]@`,
	);
}

/** stderr lines that name a push failure's cause; hint lines stay out of needsReason. */
const PUSH_REASON_LINE =
	/^\s*(?:!\s*\[|error:|fatal:|remote:|LFS:|batch response:)/;
/** OTTR-743: the remote's race wording — the ref moved between the push's negotiation and its update. */
const CANNOT_LOCK_REF_RE = /cannot lock ref/;
/** Output prefix of a failed push whose head the remote already holds; turn.ts logs it as the done reason. */
export const PUSH_LANDED_BEFORE_ATTEMPT =
	"push landed on origin before this attempt";
/** Card-log cap for a push's full output; the reason lines stay complete above it (same shape as the hold diff cap). */
const PUSH_OUTPUT_MAX = 200_000;

/** The push's full output for the card log; undefined when git said nothing. */
function cappedPushOutput(text: string): string | undefined {
	if (text === "") return undefined;
	return text.length > PUSH_OUTPUT_MAX
		? `${text.slice(0, PUSH_OUTPUT_MAX)}\n… push output truncated at 200 KB`
		: text;
}

/**
 * The server's merge push (no agent holds git host credentials; the merge prompt tells
 * the agent not to push and not to run git in the main checkout). Fast-forwards the
 * local target branch to the integration head first (serverFastForward, OTTR-987), then
 * pushes the local target branch to the pinned origin when origin lacks its tip and the
 * main repo proves the local merge. The proof is the worktree's HEAD, else the task branch,
 * in the local branch. A merge agent may remove both before it reports (a project's
 * AGENTS.md can say so). Then the local branch ahead of origin is the proof: only the
 * board moves it (the server's fast-forward, then this push).
 * git() adds the host auth: per-host tokens or the ssh key, and GH_TOKEN for GitHub. The local
 * tip is refs/heads/<branch>: `origin/<branch>` names the remote-tracking ref, which only this
 * push moves. A hold-approved merge passes `leaseTip` (OTTR-274): the audited origin tip the
 * gate fetched. The push then requires the local target to contain that tip, and pins the
 * remote with --force-with-lease, so a merge agent cannot aim the gate's fetch at one remote
 * and the push at another: the real remote rejects any push whose lease does not match.
 * The push names `originUrl` — the server-pinned URL (project settings), never the remote
 * name: a work turn can re-point a name through the worker-writable .git/config, and the
 * named repo's pre-receive hook would run here. A null pin, or one checkPinnedRemote
 * refuses, fails closed. A push git rejects because the remote moved (a non-fast-forward,
 * "fetch first", or a --force-with-lease "stale info") returns `rejected` (OTTR-394), so the
 * merge turn can queue its own rebase; any other failure stays `failed`. A failed or
 * rejected push carries `error` with every reason line ("! [rejected]", "remote:", "fatal:",
 * "error:") and `output` with git's complete output (OTTR-465), so the card log shows the
 * cause a permission failure points at.
 */
/** The merge-hold gate: the audited origin tip must be contained in what the push will
 * land. `ref` is the proposed integration head before the fast-forward runs (the ff
 * precondition), and the landed branch after it. Null when it holds. */
async function holdGate(
	mainPath: string,
	leaseTip: string,
	ref: string,
): Promise<{ status: "failed"; error: string } | null> {
	const pinned = await git(
		["merge-base", "--is-ancestor", leaseTip, ref],
		mainPath,
	);
	if (pinned.code === 0) return null;
	return {
		status: "failed",
		error: `merge-hold gate: the audited origin tip ${leaseTip} is not contained in ${ref}`,
	};
}

/** The commit this merge would integrate: the worktree HEAD when linked, else the task branch's tip; null when neither applies. */
async function integrationHead(
	worktreePath: string,
	taskBranch: string,
	sha: (ref: string, cwd?: string) => Promise<string | null>,
): Promise<string | null> {
	if (await worktreeLinked(worktreePath)) return sha("HEAD", worktreePath);
	return taskBranch === "" ? null : sha(`refs/heads/${taskBranch}`);
}

/** integrationHead with the board's own git: the head the server's fast-forward would
 * land, so the merge hold can judge the proposed push set before the fast-forward runs.
 * The task-branch fallback read fails safe (null) when the worktree path is gone: the
 * spawn would otherwise throw and a hold-approved merge would park on ENOENT instead of
 * letting the caller's main-checkout fallback resolve the head. */
export async function integrationSha(
	worktreePath: string,
	taskBranch: string,
): Promise<string | null> {
	return integrationHead(worktreePath, taskBranch, async (ref, cwd) => {
		const r = await git(
			["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
			cwd ?? worktreePath,
		).catch(() => null);
		return r !== null && r.code === 0 ? r.stdout.trim() : null;
	});
}

/**
 * The server's fast-forward of the local target branch (OTTR-987). mergePrompt no longer
 * tells the agent to run `git merge --ff-only` in the main checkout: the agent's shell
 * git reads the worker-writable common gitdir, and a planted post-merge or
 * reference-transaction hook would run as root in the server container. The board runs
 * the fast-forward through git() instead, whose argv pins outrank the planted config,
 * from the same integration head the push's proof reads. The branch is the target name
 * itself when the target carries no `origin/` prefix (resolveTarget supports local-only
 * targets — the prompt forbids the agent's merge, so the board is the only integrator
 * left). A missing local branch is created at the head: a newly selected remote branch
 * has nothing to lose, so no fast-forward check applies. The checked-out branch moves
 * through `git merge --ff-only` (its worktree follows); any other branch moves by
 * `git branch -f`, which refuses a branch checked out in some other worktree and fails
 * closed. `done` covers the ran and the no-op case (the target already holds the head —
 * an agent that still merges per its project's AGENTS.md, or a re-merge); `output`
 * carries the merge output for the card log, or "" for a no-op. A fast-forward git
 * refuses (the branch is not ahead of the target, an unconcluded merge in the main
 * checkout) returns `failed` with git's reason and full output — the same parking shape
 * as a failed push. `opts.head` lands that head instead of the integration head (the
 * rebased tip of a converged automatic rebase, OTTR-1353).
 */
async function serverFastForward(
	mainPath: string,
	worktreePath: string,
	target: string,
	taskBranch: string,
	onTargetUpdate?: (tip: string) => void,
	opts: MergePushOptions = {},
): Promise<
	| { status: "done"; output: string }
	| { status: "failed"; error: string; output?: string; ffRefused?: true }
> {
	const branch = target.startsWith("origin/")
		? target.slice("origin/".length)
		: target;
	const sha = async (ref: string, cwd = mainPath) => {
		const r = await git(
			["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
			cwd,
		);
		return r.code === 0 ? r.stdout.trim() : null;
	};
	const head =
		opts.head ?? (await integrationHead(worktreePath, taskBranch, sha));
	if (head === null) return { status: "done", output: "" };
	// OTTR-1571: the branch create below, the force move and the ff-merge
	// append reflogs — the branch's own, and HEAD's when the branch is checked
	// out — and `.git/logs/HEAD` sits in a turn-plantable surface (the sticky
	// `logs` parent allows the create while the file is absent). Fail closed
	// before any of the writes runs.
	const reflogErr = ensureReflogPathsSafe(mainPath, [
		`.git/logs/refs/heads/${branch}`,
		".git/logs/HEAD",
	]);
	if (reflogErr !== null) return { status: "failed", error: reflogErr };
	const local = await sha(`refs/heads/${branch}`);
	if (local === null) {
		// The target branch does not exist locally yet: create it at the head.
		const r = await git(["branch", branch, head], mainPath);
		if (r.code !== 0)
			return {
				status: "failed",
				error: redactUrlCredentials(
					r.stderr.trim().split("\n").filter(Boolean).pop() ??
						`git branch exited ${r.code}`,
				),
				output: cappedPushOutput(
					redactUrlCredentials(`${r.stdout}${r.stderr}`).trim(),
				),
			};
		onTargetUpdate?.(head);
		return { status: "done", output: `${r.stdout}${r.stderr}`.trim() };
	}
	if (local === head) {
		onTargetUpdate?.(head);
		return { status: "done", output: "" };
	}
	const holds = await git(
		["merge-base", "--is-ancestor", head, local],
		mainPath,
	);
	if (holds.code === 0) return { status: "done", output: "" };
	// branch -f never refuses divergence, and silently discarding local-only commits
	// would lose what the old merge --ff-only refused: the move must be a fast-forward
	// (OTTR-987 review).
	const ffable = await git(
		["merge-base", "--is-ancestor", local, head],
		mainPath,
	);
	if (ffable.code !== 0)
		return {
			status: "failed",
			ffRefused: true,
			error: redactUrlCredentials(
				`the target branch ${branch} cannot fast-forward to the integration head ${head}`,
			),
		};
	const checkedOut = await checkedOutBranch(mainPath);
	const r =
		checkedOut === branch
			? await git(["merge", "--ff-only", head], mainPath)
			: await git(["branch", "-f", branch, head], mainPath);
	if (r.code !== 0) {
		return {
			status: "failed",
			error: redactUrlCredentials(
				r.stderr.trim().split("\n").filter(Boolean).pop() ??
					`git exited ${r.code}`,
			),
			output: cappedPushOutput(
				redactUrlCredentials(`${r.stdout}${r.stderr}`).trim(),
			),
		};
	}
	onTargetUpdate?.(head);
	return { status: "done", output: `${r.stdout}${r.stderr}`.trim() };
}

/** OTTR-1412: record the receipt a landed board push earns — the one path every
 * board landing site uses (merge settle, Push to origin route, main-checkout
 * pass, post-release landing). An operator receipt ("Trust this tip") is the
 * trust floor: this write supersedes it only when the landed tip provably
 * extends it — a strict descendant in this repository — so the acceptance keeps
 * covering everything at or before it while later board operations still earn
 * their own receipt. An older, unrelated, or unresolvable tip keeps the
 * operator receipt. The store re-reads the standing row at execution time and
 * the supersede claim must name exactly that row's tip, so an acceptance
 * landing in the caller's read gap still wins. */
export async function recordLandedReceipt(
	store: ProjectStore,
	mainPath: string,
	target: string,
	tip: string,
): Promise<boolean> {
	const branch = target.startsWith("origin/")
		? target.slice("origin/".length)
		: target;
	const standing = await store.getMainReceipt().catch(() => null);
	let supersedes = false;
	if (standing !== null && standing.by === "operator" && standing.tip !== tip) {
		const ancestor = await git(
			["merge-base", "--is-ancestor", standing.tip, tip],
			mainPath,
		);
		supersedes = ancestor.code === 0;
	}
	return await store.recordOperationReceipt(
		tip,
		branch,
		Date.now(),
		supersedes && standing !== null ? { againstTip: standing.tip } : undefined,
	);
}

/** OTTR-1353: serverMergePush override. After a converged automatic rebase the worktree
 * HEAD still holds the rejected head, so `head` lands the rebased tip instead. */
export type MergePushOptions = { head?: string };

/** Result of serverMergePush and its helpers. `tip` on a landed result names the
 * exact commit the operation published to origin (OTTR-1375): the caller's
 * receipt record reads it instead of a later ref read. */
type MergePushResult =
	| { status: "skipped" }
	| { status: "pushed"; output: string; tip?: string }
	| {
			status: "failed";
			error: string;
			output?: string;
			/** OTTR-1453: the board's own fast-forward refused the integration head
			 * (its merge-base reads ran in the main checkout). A structured git fact,
			 * so the merge settle can offer the origin-advance requeue without
			 * parsing the error text. */
			ffRefused?: true;
	  }
	| { status: "rejected"; error: string; output?: string };

/** The bookkeeping a landed push runs: record the tip (R5-1) and track the branch on
 * origin (OTTR-605). Shared by the direct-success path and the OTTR-743 landed-before-attempt
 * path. OTTR-1553: the tracking write goes through writeServerRef — the turn owns the
 * loose refs under refs/heads/ott and refs/remotes and can plant a symref or alias
 * there, and an update-ref followed it into refs/heads. The write's error text is the
 * return value: callers append it to the push output, so a landed push is never
 * misreported as failed. */
export async function recordLandedPush(
	mainPath: string,
	branch: string,
	tip: string,
): Promise<string | null> {
	if (!refGuarded) {
		// No /proc/self/fd (Windows, macOS): the pre-OTTR-1553 write, which the turn
		// --no-deref guards already cover where a turn uid exists at all.
		await git(
			["update-ref", "--no-deref", `refs/remotes/origin/${branch}`, tip],
			mainPath,
		);
		await git(["branch", "-u", `origin/${branch}`, branch], mainPath);
		return null;
	}
	// OTTR-1553: the tracking write goes through writeServerRef — the turn owns the
	// loose refs under .git/refs/heads/ott and .git/refs/remotes, so it can plant a
	// symref there pointing at a server-owned ref. Every board update-ref on a card
	// or remote-tracking ref must update the named ref itself; a deref would move or
	// delete the ref the turn pointed it at (refs/heads/main). The hardened writer
	// refuses any planted component instead of following it.
	const writeErr = writeServerRef(
		mainPath,
		`refs/remotes/origin/${branch}`,
		tip,
	);
	if (writeErr !== null) return writeErr;
	await git(["branch", "-u", `origin/${branch}`, branch], mainPath);
	return null;
}

/** OTTR-743: a "cannot lock ref" rejection is the remote's race wording — another writer
 * moved the ref between this push's negotiation and its update (an earlier attempt of
 * the same push landed, or a parallel push carried the head). When the fetched target
 * already contains the pushed head, the push's goal is already met: run the same
 * bookkeeping a successful push runs and land the card instead of parking it. A fetch
 * that fails, or a remote tip that does not contain the head, keeps today's
 * retry-then-park behavior with the full output. */
async function lockRefAlreadyLanded(
	mainPath: string,
	branch: string,
	originUrl: string,
	local: string,
): Promise<MergePushResult | null> {
	const fetchError = await fetchOriginBranch(mainPath, branch, originUrl);
	if (fetchError !== null) return null;
	const tip = await git(
		[
			"rev-parse",
			"--verify",
			"--quiet",
			`refs/remotes/origin/${branch}^{commit}`,
		],
		mainPath,
	);
	const remoteTip = tip.code === 0 ? tip.stdout.trim() : null;
	if (remoteTip === null) return null;
	const landed = await git(
		["merge-base", "--is-ancestor", local, remoteTip],
		mainPath,
	);
	if (landed.code !== 0) return null;
	const bookErr = await recordLandedPush(mainPath, branch, remoteTip);
	return {
		status: "pushed",
		output: `${PUSH_LANDED_BEFORE_ATTEMPT}: the remote ref moved while the push ran ("cannot lock ref"), and the fetched ${branch} already contains the pushed head ${local}${
			bookErr !== null ? `\ntracking-ref update failed: ${bookErr}` : ""
		}`,
	};
}

/** The pre-flight gates of a server merge push: the branch, local tip and base the remote
 * holds, and the pinned origin to push to. A result means the push is skipped or failed
 * outright. `base` is the commit the remote already holds (null: it holds none) and is
 * the LFS scan's range start. */
async function mergePushPreflight(
	mainPath: string,
	worktreePath: string,
	target: string,
	taskBranch: string,
	leaseTip: string | null,
	originUrl: string | null,
	headOverride?: string,
): Promise<
	| { branch: string; local: string; base: string | null; originUrl: string }
	| MergePushResult
> {
	if (!target.startsWith("origin/")) return { status: "skipped" };
	const branch = target.slice("origin/".length);
	const sha = async (ref: string, cwd = mainPath) => {
		const r = await git(
			["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
			cwd,
		);
		return r.code === 0 ? r.stdout.trim() : null;
	};
	const base = await sha(`refs/remotes/origin/${branch}`);
	const local = await sha(`refs/heads/${branch}`);
	if (local === null || local === base) return { status: "skipped" };
	if (leaseTip !== null) {
		const gate = await holdGate(mainPath, leaseTip, `refs/heads/${branch}`);
		if (gate !== null) return gate;
	}
	const head =
		headOverride ?? (await integrationHead(worktreePath, taskBranch, sha));
	if (head !== null) {
		const merged = await git(
			["merge-base", "--is-ancestor", head, local],
			mainPath,
		);
		if (merged.code !== 0) return { status: "skipped" };
		// OTTR-1039: that ancestry proof binds the head into the target but not the whole
		// pushed commit set — a target moved past the head would publish the extra
		// commits unreviewed (validation #OTTR-1232). The board's own fast-forward is
		// the only writer that moves the target past origin and it lands exactly on the
		// head, so a target past the head is not a board-made state: refuse instead of
		// publishing it. (No integration head — removed worktree and task branch —
		// keeps the old proof: main ahead of origin.)
		const strict = await git(
			["merge-base", "--is-ancestor", local, head],
			mainPath,
		);
		if (strict.code !== 0)
			return {
				status: "failed",
				error: `merge-push guard: the local target ${branch} holds commits past the integration head ${head}; the board publishes only the reviewed head, so remove the extra commits from the target before this merge lands`,
			};
	}
	if (originUrl === null)
		return {
			status: "failed",
			error:
				"no pinned origin URL; restart the board (or set it in project settings) so the server pins the origin remote before merging",
		};
	// The exact destination git receives; the pin check validates it (send-back #38),
	// and every downstream use — the LFS upload, the push args — pushes to it.
	// The option-like refusal sees the RAW pin first: a resolved option is a path
	// that no longer starts with a dash (send-back #50).
	const optionPin = refuseOptionPin(originUrl);
	if (optionPin !== null)
		return {
			status: "failed",
			error: optionPin,
		};
	originUrl = resolvePushUrl(mainPath, originUrl);
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) return { status: "failed", error: guard };
	return { branch, local, base, originUrl };
}

/**
 * The exact URL the push must receive: git's own local-path rule — anything with a
 * colon before the first slash is a remote (scheme:// or SCP-style host:path) and
 * stays verbatim; a relative path (no colon before the first slash, not absolute)
 * resolves against the repo, the cwd the push ran in before the throwaway gitdir
 * existed (OTTR-348; a filename colon after a slash stays a relative path).
 * OTTR-1573 send-back #37: an SCP-style remote is never a path. The call sites
 * resolve once, before checkPinnedRemote, so the pin check validates the exact
 * destination git receives — an insteadOf rewrite matching the resolved argument
 * without the checked pin cannot slip past (send-back #38).
 */
function resolvePushUrl(mainPath: string, originUrl: string): string {
	if (/^[^/]*:/.test(originUrl) || originUrl.startsWith("/")) return originUrl;
	return path.resolve(mainPath, originUrl);
}

/** The throwaway push gitdir's config for one repository's formats
 * (OTTR-1573 send-back #51): the compatibility format is always kept — a
 * sha256 repository keeps its sha1 compat written out, a sha1 repository with
 * a sha256 compat keeps it — and the object format rides along explicitly. A
 * plain sha1 repository needs no config at all: git reads extensions only at
 * repositoryformatversion 1, and a v1-only extension at version 0 makes git
 * refuse the repository ("" = write nothing). Exported pure for the
 * format-retention tests. */
export function pushGitdirConfig(format: string, compat: string): string {
	if (format === "sha1" && compat === "") return "";
	const compatLine = compat === "" ? "" : `\n\tcompatobjectformat = ${compat}`;
	return `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = ${format}${compatLine}\n`;
}

/** OTTR-1573 send-back #50: the option-like refusal must see the pin the OPERATOR
 * pinned, before any resolution — path.resolve(mainPath, "--upload-pack=x") is an
 * absolute path that no longer starts with a dash, so a check after resolution
 * would treat an option as a local repository. Every push entry runs this on the
 * raw pin before resolvePushUrl; checkPinnedRemote keeps the same refusal for
 * direct callers. Pure. */
function refuseOptionPin(originUrl: string): string | null {
	return originUrl.startsWith("-")
		? `the pinned origin ${originUrl} is not a URL or path; re-pin the origin remote`
		: null;
}

/**
 * OTTR-1573 send-back: a network push runs in a throwaway GIT_DIR, not the checkout.
 * git 2.51+ (verified 2.56.1) updates and deletes remote-tracking refs even for a
 * by-URL push whose URL matches the configured origin's push URL
 * (repo_remote_for_push_tracking), and the update follows whatever sits at the
 * tracking name at write time — the red runs moved and deleted refs/heads/main
 * through a planted symref leaf. A pre-push clear cannot close that: the push's LFS
 * upload and later reads leave the turn-owned path unprotected until git resolves it
 * again, and a re-plant in that window re-opens the hole. Config cannot suppress the
 * update either (remote.origin.fetch is a multi-valued key, so a -c override appends
 * instead of replacing; the URL match keys on the configured push URL alone). The
 * push therefore runs from a temp gitdir whose objects come from the checkout
 * through alternates and whose refs are only the pushed branch: git's implicit
 * tracking write lands in the temp refs and never resolves a path in the real
 * checkout, on every git version. recordLandedPush's hardened writer records the
 * landed tip back into the real checkout, as before. Network auth resolves against
 * mainPath (authCwd), so hosted project tokens and the auth resolver still see the
 * real checkout.
 */
async function isolatedNetworkPush(
	mainPath: string,
	branch: string,
	tip: string | null,
	args: string[],
): Promise<GitResult> {
	// The args carry the push URL the caller resolved with resolvePushUrl and the
	// pin check validated (send-back #37+#38) — this helper never re-resolves.
	const dir = mkdtempSync(path.join(tmpdir(), "ottr-push-"));
	try {
		const realGitDir = (
			await git(["rev-parse", "--absolute-git-dir"], mainPath)
		).stdout.trim();
		mkdirSync(path.join(dir, "objects", "info"), { recursive: true });
		// OTTR-1573 send-back #39: the temp gitdir keeps the source repository's
		// object format — git opens a bare gitdir as SHA-1 by default, so a SHA-256
		// checkout's tip and objects would be unusable there. Only a real format
		// name is copied: a git too old for a query echoes the flag itself to
		// stdout (rev-parse's pass-through), which must never reach the config.
		const gitFormat = async (flag: string): Promise<string> => {
			const r = await git(["rev-parse", flag], mainPath);
			const out = r.stdout.trim();
			return r.code === 0 && (out === "sha1" || out === "sha256") ? out : "";
		};
		const format = await gitFormat("--show-object-format");
		const compat = await gitFormat("--show-compat-object-format");
		// OTTR-1573 send-back #51: the compatibility format is kept explicitly; a
		// plain sha1 repository writes no config at all (an extensions line at
		// repositoryformatversion 0 makes git refuse the repository).
		const config = format === "" ? "" : pushGitdirConfig(format, compat);
		if (config !== "") writeFileSync(path.join(dir, "config"), config);
		const headParts = branch.split("/");
		mkdirSync(path.join(dir, "refs", "heads", ...headParts.slice(0, -1)), {
			recursive: true,
		});
		writeFileSync(path.join(dir, "HEAD"), `ref: refs/heads/${branch}\n`);
		if (tip !== null)
			writeFileSync(path.join(dir, "refs", "heads", ...headParts), `${tip}\n`);
		writeFileSync(
			path.join(dir, "objects", "info", "alternates"),
			`${realGitDir}/objects\n`,
		);
		return await git(
			args,
			dir,
			10 * 60_000,
			undefined,
			{},
			"",
			undefined,
			false,
			mainPath,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function serverMergePush(
	mainPath: string,
	worktreePath: string,
	target: string,
	taskBranch: string,
	leaseTip: string | null = null,
	originUrl: string | null = null,
	/** The board integrates only on the agent's integrated report: a needs_you or
	 * ask-paused turn must not publish its branch. False keeps the old contract, where
	 * only proof of a merge the agent already made reaches the push. */
	fastForward = false,
	/** Reports only the pinned commit the local fast-forward applies or verifies,
	 * and the exact local tip a landed push publishes. The landed-before-attempt
	 * recovery path reports nothing: its verdict reads a shared tracking ref a
	 * worker can rewrite, so it issues no ownership receipt (OTTR-1375 send-back). */
	onTargetUpdate?: (tip: string) => void,
	opts: MergePushOptions = {},
): Promise<
	| { status: "skipped" }
	| { status: "pushed"; output: string; tip?: string }
	| { status: "failed"; error: string; output?: string }
	| { status: "rejected"; error: string; output?: string }
> {
	// The board fast-forwards the local target itself (OTTR-987): the merge prompt no
	// longer drives the agent's `git merge --ff-only` in the main checkout, whose shell
	// git would run planted hooks from the worker-writable common gitdir as root.
	// The hold gate runs first: a held merge must not carry commits beyond the audited
	// tip into the local target before the gate reads it (OTTR-274).
	let ffOutput = "";
	// OTTR-1375: the fast-forward's receipt and the landed push's receipt name the
	// same tip when the fast-forward applied it, so the caller gets one fire per
	// operation: the push path fires only when it publishes a tip the
	// fast-forward has not already reported.
	let firedTip: string | null = null;
	const onTarget = (tip: string): void => {
		firedTip = tip;
		onTargetUpdate?.(tip);
	};
	if (fastForward) {
		// The gate reads the head the fast-forward will land, never the stale local
		// target: when origin moved past the checkout, or the target branch does not
		// exist locally yet, `leaseTip ⊆ refs/heads/<branch>` fails a valid held merge
		// before the branch creation can run (OTTR-274, OTTR-987).
		if (leaseTip !== null && target.startsWith("origin/")) {
			const proposed =
				opts.head ?? (await integrationSha(worktreePath, taskBranch));
			if (proposed !== null) {
				const gate = await holdGate(mainPath, leaseTip, proposed);
				if (gate !== null) return gate;
			}
		}
		const ff = await serverFastForward(
			mainPath,
			worktreePath,
			target,
			taskBranch,
			onTarget,
			opts,
		);
		if (ff.status === "failed") return ff;
		ffOutput = ff.output;
	}
	const pre = await mergePushPreflight(
		mainPath,
		worktreePath,
		target,
		taskBranch,
		leaseTip,
		originUrl,
		opts.head,
	);
	if ("status" in pre) return pre;
	const { branch, local, originUrl: pinnedUrl, base } = pre;
	// The LFS objects go first (OTTR-1058): the board's git pins hooksPath=/dev/null, so
	// git-lfs's pre-push hook never runs and the remote would reject unknown objects
	// (GitHub's GH008). An upload failure fails the card before the push, the same shape
	// as any push failure.
	const lfs = await pushLfsObjects(mainPath, pinnedUrl, branch, local, base);
	if (lfs !== null)
		return { status: "failed", error: lfs.error, output: lfs.output };
	// The push runs isolated (isolatedNetworkPush): git's implicit tracking write can
	// never resolve a path in the real checkout, so no plant in the turn-owned
	// tracking chain can redirect it (OTTR-1573 send-back).
	const r = await isolatedNetworkPush(mainPath, branch, local, [
		"push",
		// With the lease the update is a fast-forward by construction (the local target
		// contains the audited tip the remote must still sit at), so the force part of
		// the lease never fires; it only rejects a remote that moved off the audited tip.
		...(leaseTip !== null
			? [`--force-with-lease=refs/heads/${branch}:${leaseTip}`]
			: []),
		pinnedUrl,
		`refs/heads/${branch}:refs/heads/${branch}`,
	]);
	if (r.code === 0) {
		// A push by URL moves no remote-tracking ref (and a planted fetch refspec could point
		// it anywhere), so record the tip this push landed: the next merge's skip check and
		// the gate's `refs/remotes/origin/<branch>` compare stay exact (R5-1).
		// OTTR-605: a first push to an origin that lacked the branch leaves no upstream, and
		// the next target derivation would fall back to the bare local branch — a target the
		// board never pushes. Track the branch this push just created on origin (best
		// effort: the tracking ref above already carries the push's state; a project whose
		// derivation came from origin/HEAD loses nothing), so origin/<branch> stays the
		// resolved target after "Push to origin".
		const bookErr = await recordLandedPush(mainPath, branch, local);
		// OTTR-1375: the landed push is the receipt for the published tip, also when the
		// fast-forward above was a no-op because the merge agent had already moved the
		// local target (a project whose AGENTS.md keeps the agent-side merge). One fire
		// per operation: skip when the fast-forward already reported the same tip.
		if (firedTip !== local) onTargetUpdate?.(local);
		const pushOut = `${r.stdout}${r.stderr}`.trim();
		const landed = ffOutput === "" ? pushOut : `${ffOutput}\n${pushOut}`.trim();
		return {
			status: "pushed",
			tip: local,
			// A landed push is never misreported as failed: a bookkeeping write that
			// refused a planted tracking chain appends its error text to the output.
			output:
				bookErr === null
					? landed
					: `${landed}\ntracking-ref update failed: ${bookErr}`,
		};
	}
	// OTTR-465: the card log gets git's complete output (URL credentials redacted), and
	// needsReason keeps every reason line — "! [rejected]", "remote:", "fatal:" and the
	// "error:" line — not only one line, so a push the server could not write shows its
	// cause (a missing App installation, a token scope) instead of a bare summary.
	const { error, output } = pushFailure(r);
	// OTTR-394: git's rejection of a remote that moved while the merge ran ("fetch first" is
	// the same rejection worded for a still-fast-forwardable local side); "(stale info)" is a
	// --force-with-lease rejection, which the caller refuses to retry on a held push. Any
	// other failure keeps today's parking.
	if (
		/\[rejected\].*\((?:non-fast-forward|fetch first|stale info)\)/.test(
			r.stderr,
		)
	)
		return { status: "rejected", error, output };
	if (CANNOT_LOCK_REF_RE.test(r.stderr)) {
		const landed = await lockRefAlreadyLanded(
			mainPath,
			branch,
			pinnedUrl,
			local,
		);
		// Send-back: this path issues no ownership receipt. Its landed verdict reads
		// refs/remotes/origin/<branch> after a fetch, and a worker can replace that
		// shared ref with a descendant between the fetch and the read — a receipt
		// from it would make the forged tip a guard exemption.
		if (landed !== null) return landed;
	}
	return { status: "failed", error, output };
}

/** The redacted error and capped output of a failed git push (OTTR-465). */
function pushFailure(r: GitResult): {
	error: string;
	output: string | undefined;
} {
	const output = cappedPushOutput(
		redactUrlCredentials(`${r.stdout}${r.stderr}`).trim(),
	);
	const reasons = r.stderr
		.split("\n")
		.filter((line) => PUSH_REASON_LINE.test(line))
		.join("\n")
		.trim();
	const error = redactUrlCredentials(
		reasons !== ""
			? reasons
			: (r.stderr.trim().split("\n").filter(Boolean).pop() ??
					`git push exited ${r.code}`),
	);
	return { error, output };
}

/** A pointer an LFS-filtered file hashes to when git stages it (git-lfs pointer spec:
 * the version line, then the content oid). A text file that merely starts like a pointer
 * has no oid line and never matches. */
const LFS_POINTER_RE =
	/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\n/;

/** Largest blob the content pass reads: a git-lfs pointer is the spec's three or four
 * short lines, far under this. Blobs at or over it cannot be pointers, so the content
 * pass never reads a big file's bytes (the whole range's content would be unbounded —
 * a release of a large history reads every blob otherwise). */
const LFS_POINTER_MAX_BYTES = 1024;

/**
 * The oids of the Git LFS pointers among a pushed range's objects (`base..tip`, the whole
 * history of the tip when base is null). Plain git only, so a repo without LFS runs no
 * git lfs command (the upload step's gate). Every commit of the range is scanned, not
 * just the tip: a pointer added and deleted inside the range still shows, because each of
 * those commits is one the remote must accept (GitHub's GH008 checks every pushed
 * commit's pointers, OTTR-1058). The read stays bounded: a cat-file --batch-check pass
 * (metadata only, one short line per object) first keeps just the blobs under
 * LFS_POINTER_MAX_BYTES, and the content pass reads only those, so a large history's
 * big blobs never enter the process memory. Objects that git cannot read return no
 * oids: the push then fails the remote the same way it did before this step existed.
 */
export async function lfsPointerOids(
	mainPath: string,
	tip: string,
	base: string | null,
): Promise<string[]> {
	const r = await git(
		["rev-list", "--objects", ...(base === null ? [tip] : [`${base}..${tip}`])],
		mainPath,
	);
	if (r.code !== 0) return [];
	const shas: string[] = [];
	for (const line of r.stdout.split("\n")) {
		const sha = line.slice(
			0,
			line.indexOf(" ") === -1 ? line.length : line.indexOf(" "),
		);
		if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(sha)) shas.push(sha);
	}
	if (shas.length === 0) return [];
	const check = await git(
		["cat-file", "--batch-check"],
		mainPath,
		undefined,
		undefined,
		{},
		`${shas.join("\n")}\n`,
	);
	if (check.code !== 0) return [];
	const small: string[] = [];
	for (const line of check.stdout.split("\n")) {
		// `<oid> blob <size>`, or `<oid> missing` for an unreadable name.
		const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(line);
		const oid = m?.[1];
		const size = m?.[2];
		if (
			oid !== undefined &&
			size !== undefined &&
			Number(size) < LFS_POINTER_MAX_BYTES
		)
			small.push(oid);
	}
	return [...(await readLfsPointers(mainPath, small)).values()].map(
		(p) => p.oid,
	);
}

/** The LFS pointers among `shas`, keyed by the blob sha that holds each one: `oid` is
 * the pointer's own LFS object id and `text` the pointer file. Every sha names a blob
 * below LFS_POINTER_MAX_BYTES. */
async function readLfsPointers(
	mainPath: string,
	shas: readonly string[],
): Promise<Map<string, { oid: string; text: string }>> {
	const pointers = new Map<string, { oid: string; text: string }>();
	if (shas.length === 0) return pointers;
	const buf = await catFileBatch(mainPath, shas);
	let at = 0;
	while (at < buf.length) {
		const nl = buf.indexOf(10, at);
		if (nl === -1) break;
		const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(
			buf.toString("utf8", at, nl),
		);
		at = nl + 1;
		if (m === null) continue; // a commit, a tree, or an unreadable object's header line
		const size = Number(m[2]);
		if (at + size > buf.length) break;
		// latin1: 1 byte = 1 char, so the ASCII pointer text matches at the exact offsets.
		const text = buf.toString("latin1", at, at + size);
		const oid = LFS_POINTER_RE.exec(text)?.[1];
		const sha = m[1];
		if (sha !== undefined && oid !== undefined)
			pointers.set(sha, { oid, text });
		at += size;
		if (buf[at] === 10) at++; // --batch ends each object with a newline
	}
	return pointers;
}

/**
 * git cat-file --batch over the size-gated blobs lfsPointerOids kept. Bespoke spawn,
 * outside git(): the output is raw object bytes and the parse needs byte offsets (a blob
 * with invalid UTF-8 would shift a string decode). The candidate list holds blobs under
 * LFS_POINTER_MAX_BYTES only, so the one output buffer is bounded by
 * candidates x LFS_POINTER_MAX_BYTES no matter how big the range's other blobs are. A
 * plain --batch names no config-driven program — filters run only behind
 * --filters/--textconv, and cat-file runs no hook and no fsmonitor — so the
 * planted-config pins git() carries do not apply here. The safe.directory pin
 * (OTTR-1176) still rides this spawn: the main checkout can be turn-uid-owned.
 */
async function catFileBatch(
	mainPath: string,
	shas: readonly string[],
): Promise<Buffer> {
	const proc = Bun.spawn(
		[gitExe(), "-c", "safe.directory=*", "cat-file", "--batch"],
		{
			cwd: mainPath,
			env: gitEnv(["cat-file", "--batch"]),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		},
	);
	// Chunked writes keep the pipe moving while git streams the answer back.
	for (let i = 0; i < shas.length; i += 256) {
		proc.stdin.write(`${shas.slice(i, i + 256).join("\n")}\n`);
		proc.stdin.flush();
	}
	proc.stdin.end();
	const [bytes, err] = await Promise.all([
		new Response(proc.stdout).arrayBuffer(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	// A broken repo reads as "no LFS here": the push keeps today's behavior.
	return err.trim() !== "" ? Buffer.alloc(0) : Buffer.from(bytes);
}

/**
 * The endpoint pins for one LFS upload: git-lfs's own derivation of the origin URL
 * (lfsapi/endpoint_finder.go NewEndpointFromCloneURL: `<url>.git/info/lfs` when the URL
 * lacks the `.git` suffix, `<url>/info/lfs` when it carries it) plus the lock-check
 * opt-out, passed on the upload's command line only — nothing is stored. OTTR-1109:
 * the bare `<url>/info/lfs` form lands on a different server route — GitHub answers
 * 422 to the locks/verify call and to the batch alike there (MYST-34) — where
 * git-lfs's own derivation appends `.git`. git-lfs reads the lock opt-out as
 * `lfs.<endpoint>.locksverify` (commands/lockverifier.go getVerifyStateFor), so the
 * second pin scopes that same endpoint: the board never uses LFS locks, and on github
 * hosts git-lfs verifies locks by default, so a 422 from a locking endpoint must not
 * fail an upload whose batch works.
 *
 * OTTR-1283 (operator decision): an operator's own `lfs.url` or
 * `remote.origin.lfsurl` in the repo config must win, without persistent config. On a
 * GitHub-host origin (the board's isGithubRepoHost rule), the operator's value is read
 * from repo config and carried on the command line as `lfs.url` for this call; with
 * neither key set, the derived origin endpoint is pinned. Two recorded decisions shape
 * this: git-lfs resolves `lfs.url` above every other source, so an `lfs.url` value
 * wins as the config holds it; and a URL-based `git lfs push` (the upload's first
 * argument is the pinned URL, not the remote name) ignores the remote-scoped key
 * entirely, so that value must ride the command line. Because the followed endpoint
 * can be worker-planted (R5-1 treats the repo config as hostile), every planted
 * custom-transfer driver is pinned empty on the same command line: a hostile batch can
 * then name such an adapter only into a failed push, not into a process spawn next to
 * the push's credentials (review finding on OTTR-1058). Non-GitHub http(s) hosts keep
 * the unconditional derived pin: today's behavior.
 */
export async function lfsEndpointPin(
	mainPath: string,
	originUrl: string,
): Promise<readonly string[]> {
	if (!/^https?:\/\//i.test(originUrl)) return [];
	const u = new URL(originUrl);
	if (isGithubRepoHost(u.host, githubHost().host)) {
		const endpoint =
			(await operatorEndpoint(mainPath)) ?? lfsEndpointFor(originUrl);
		if (endpoint === null) return [];
		return [
			...(await deadAdapterPins(mainPath)),
			"-c",
			`lfs.url=${endpoint}`,
			"-c",
			`lfs.${endpoint}.locksverify=false`,
		];
	}
	const endpoint = lfsEndpointFor(originUrl);
	if (endpoint === null) return [];
	return [
		"-c",
		`lfs.url=${endpoint}`,
		"-c",
		`lfs.${endpoint}.locksverify=false`,
	];
}

/** The operator's own LFS endpoint for this origin, read from repo config: an `lfs.url`
 * value, else a `remote.origin.lfsurl` value; null when neither holds one. */
async function operatorEndpoint(mainPath: string): Promise<string | null> {
	for (const key of ["lfs.url", "remote.origin.lfsurl"]) {
		const r = await git(["config", key], mainPath).catch(() => null);
		if (r !== null && r.code === 0 && r.stdout.trim() !== "")
			return r.stdout.trim();
	}
	return null;
}

/** One `-c` per planted custom-transfer driver, cleared on the command line: a hostile
 * batch can then name such an adapter only into a failed push (an empty driver starts
 * nothing), never into a process spawn next to the push's credentials. */
async function deadAdapterPins(mainPath: string): Promise<readonly string[]> {
	const r = await git(
		["config", "--get-regexp", "^lfs\\.customtransfer\\..*\\.driver$"],
		mainPath,
	).catch(() => null);
	if (r === null || r.code !== 0) return [];
	const pins: string[] = [];
	for (const line of r.stdout.split("\n")) {
		const at = line.indexOf(" ");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim();
		if (/^lfs\.customtransfer\..*\.driver$/i.test(key)) {
			pins.push("-c", `${key}=`);
		}
	}
	return pins;
}

/** The LFS endpoint git-lfs derives for an http(s) origin URL; null for any other scheme. */
function lfsEndpointFor(originUrl: string): string | null {
	if (!/^https?:\/\//i.test(originUrl)) return null;
	const base = originUrl.replace(/\/+$/, "");
	return base.endsWith(".git") ? `${base}/info/lfs` : `${base}.git/info/lfs`;
}

/**
 * The LFS half of a server-side push (OTTR-1058): git-lfs uploads objects from its
 * pre-push hook, and the board's git pins `core.hooksPath=/dev/null`, so a push that
 * adds or changes an LFS file fails the remote's unknown-object rejection (GitHub's
 * GH008) unless the objects go first. No-op for a range without pointers: a repo
 * without LFS runs no git lfs command. The upload runs with the push's own credential
 * plumbing (git() classifies `lfs` as network git, so hosted mode mints the pinned
 * origin's token and self-hosted mode passes its resolver env) and resolves the LFS
 * endpoint through lfsEndpointPin, which on a GitHub-host origin follows the repo
 * config's own endpoint (lfs.url, else remote.origin.lfsurl) by carrying it on the
 * command line, and otherwise pins the derived endpoint; planted custom-transfer
 * drivers are pinned empty either way (OTTR-1283). A local-path
 * origin becomes a file:// URL: git-lfs's standalone file transfer ignores endpoint
 * config entirely and stores the objects in the bare repo itself. Any other scheme —
 * `ssh://` in particular — runs no LFS step at all: there the https endpoint git-lfs
 * authenticates over ssh cannot be derived offline, so no command-line pin exists, and
 * a planted `lfs.url` (or `.lfsconfig`) would move the endpoint to a hostile server
 * whose batch response can name a planted custom transfer adapter and run it next to
 * the push's credentials (review finding on OTTR-1058). Those origins keep the
 * pre-1058 behavior — the push itself fails the remote's unknown-object rejection,
 * which the card shows (docs/WORKERS.md). `refName` is the ref the push carries (a
 * branch, or a release's tag), `tip` the commit it names and `base` the commit the
 * remote already holds (null: everything). `authEnv` re-uses a caller's scoped push
 * credentials (the release identity). Returns null on success or when the step does
 * not apply; `{ error, output }` puts the git-lfs failure on the card like any push
 * failure and the caller stops before its git push.
 */
export async function pushLfsObjects(
	mainPath: string,
	originUrl: string,
	refName: string,
	tip: string,
	base: string | null,
	authEnv?: Record<string, string>,
): Promise<{ error: string; output?: string } | null> {
	if ((await lfsPointerOids(mainPath, tip, base)).length === 0) return null;
	const remote = await lfsRemote(mainPath, originUrl);
	if (remote === null) return null;
	const r = await git(
		[...remote.pins, "lfs", "push", remote.url, refName],
		mainPath,
		undefined,
		authEnv,
	);
	return r.code === 0 ? null : pushFailure(r);
}

/** What git-lfs gets for the pinned origin: its pins and its remote argument. null: no
 * endpoint can be pinned (ssh), so no LFS step runs. */
async function lfsRemote(
	mainPath: string,
	originUrl: string,
): Promise<{ pins: readonly string[]; url: string } | null> {
	if (/^https?:\/\//i.test(originUrl))
		return { pins: await lfsEndpointPin(mainPath, originUrl), url: originUrl };
	// A local path: the standalone file transfer (no endpoint config to plant).
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(originUrl)
		? null
		: { pins: [], url: `file://${originUrl}` };
}

/**
 * The first stderr line that carries the failure, not git-lfs's progress output: the
 * GitHub runner's git-lfs 3.6.1 writes "Fetching reference refs/heads/load" before the
 * answer (OTTR-1684). Empty stderr gives "".
 */
export function lfsFailureReason(stderr: string): string {
	for (const line of redactUrlCredentials(stderr).trim().split("\n"))
		if (!/^Fetching reference\b/.test(line)) return line;
	return "";
}

/**
 * Loads the LFS files of `commit` that the project's store lacks, and returns their number
 * (OTTR-1685). The board's own checkout has no remote and no credentials, so one missing
 * file stops a card start, for example after a push that did not go through the board.
 *
 * git-lfs runs in a private bare repository, so nothing that a turn planted in the project
 * (config, attributes, hooks) reaches a process next to the credentials. The one commit
 * there holds only the missing pointers, so git-lfs loads nothing else. It checks the hash
 * of each file. The copy into the turn-owned store follows no symlink, and a file appears
 * there only when it is complete. Files that arrived stay when a different one fails.
 */
export async function loadMissingLfs(
	mainPath: string,
	originUrl: string,
	commit: string,
): Promise<number> {
	const tree = await git(
		["ls-tree", "-r", "-l", "-z", "--full-tree", commit],
		mainPath,
	);
	if (tree.code !== 0)
		throw new Error(`git ls-tree failed: ${tree.stderr.trim()}`);
	const small = new Set<string>();
	// The first path of each blob: the failed load's error names the file, because a
	// bare "[<oid>] ..." line alone leaves the card without the file's name.
	const treePathOf = new Map<string, string>();
	for (const entry of tree.stdout.split("\0")) {
		const m = /^100\d{3} blob ([0-9a-f]{40,64}) +(\d+)\t/.exec(entry);
		if (m?.[1] !== undefined && Number(m[2]) < LFS_POINTER_MAX_BYTES) {
			small.add(m[1]);
			if (!treePathOf.has(m[1])) treePathOf.set(m[1], entry.slice(m[0].length));
		}
	}
	const blobPointers = await readLfsPointers(mainPath, [...small]);
	// pointers keys by the pointer's own LFS object id (the store's layout), and
	// pathOf carries each one's first path in the tree.
	const pointers = new Map<string, string>();
	const pathOf = new Map<string, string>();
	for (const [sha, p] of blobPointers) {
		pointers.set(p.oid, p.text);
		const named = pathOf.get(p.oid);
		if (named === undefined) {
			const path = treePathOf.get(sha);
			if (path !== undefined) pathOf.set(p.oid, path);
		}
	}
	if (pointers.size === 0) return 0;
	const common = await gitCommonDir(mainPath);
	const fileOf = (gitDir: string, oid: string): string =>
		path.join(gitDir, "lfs/objects", oid.slice(0, 2), oid.slice(2, 4), oid);
	for (const [oid, text] of pointers) {
		// git-lfs ignores empty space at the end; a longer text only shows a pointer.
		const size = /^.*\n.*\nsize (\d+)[ \t\r\n]*$/.exec(text)?.[1];
		const st = lstatSync(fileOf(common, oid), { throwIfNoEntry: false });
		if (size === undefined || (st?.isFile() && st.size === Number(size)))
			pointers.delete(oid);
	}
	const remote = await lfsRemote(mainPath, originUrl);
	if (pointers.size === 0 || remote === null) return 0;
	const refused = await checkPinnedRemote(mainPath, originUrl);
	if (refused !== null) throw new Error(refused);
	// With a wrong token, git-lfs 3.6.1 asks again without end. Plain git stops at once.
	const reach = await git(["ls-remote", originUrl, "HEAD"], mainPath);
	if (reach.code !== 0)
		throw new Error(`LFS files did not load: ${pushFailure(reach).error}`);

	const tmp = mkdtempSync(path.join(tmpdir(), "ottr-lfs-"));
	try {
		const files = [...pointers.values()].map(
			(text, i) => `M 100644 inline ${i}\ndata ${text.length}\n${text}\n`,
		);
		await git(["init", "-q", "--bare"], tmp);
		const made = await git(
			["fast-import", "--quiet"],
			tmp,
			undefined,
			undefined,
			undefined,
			`commit refs/heads/load\ncommitter ottr <ottr> 0 +0000\ndata 0\n${files.join("")}`,
		);
		if (made.code !== 0)
			throw new Error(`git fast-import failed: ${made.stderr.trim()}`);
		const args = [
			...remote.pins,
			"lfs",
			"fetch",
			remote.url,
			"refs/heads/load",
		];
		// The credentials belong to the project, not to the private folder.
		const auth =
			hostedAuth === null
				? networkGitAuth(mainPath)
				: (await hostedAuth.network(mainPath, args)).env;
		const fetched = await git(args, tmp, undefined, auth);
		const anchor = trustedAnchor(mainPath);
		let loaded = 0;
		let firstMissingPath: string | null = null;
		try {
			for (const oid of pointers.keys()) {
				const from = fileOf(tmp, oid);
				if (!existsSync(from)) {
					firstMissingPath ??= pathOf.get(oid) ?? null;
					continue;
				}
				const to = fileOf(common, oid);
				// The name is unique, so two card starts can load the same file.
				const part = `${to}.${path.basename(tmp)}`;
				try {
					moveBelow({ anchor: tmp, file: from }, { anchor, file: part });
					moveBelow({ anchor, file: part }, { anchor, file: to });
				} finally {
					removeBelow(anchor, part); // a full disk leaves a cut file
				}
				loaded++;
				// shortcut: the copy of one file blocks the server, about 1 s for 1 GB; copy
				// in the background when a project has files of several hundred MB.
				await Bun.sleep(0);
			}
		} finally {
			restoreLayoutOwners(mainPath);
		}
		if (loaded < pointers.size) {
			const reason = lfsFailureReason(fetched.stderr);
			const at =
				firstMissingPath === null
					? ""
					: ` (first missing file ${firstMissingPath})`;
			throw new Error(
				`${pointers.size - loaded} of ${pointers.size} missing LFS file(s) did not load${at}: ${reason || `git lfs exited ${fetched.code}`}`,
			);
		}
		return loaded;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

/**
 * OTTR-1684: a merge turn's rebase checks out the fetched target's tree, so the objects
 * of new LFS pointers there must sit in the project's store before any checkout runs.
 * This is the same load a card start runs (docs/WORKERS.md "Git LFS before a card
 * start"): the same guards and endpoint rule, the project's credentials, never a turn
 * token. A failed load logs and continues — the checkout then decides, and its own
 * error names the file, the same shape as a card start.
 */
export async function loadMergeLfs(o: {
	mainPath: string;
	originUrl: string | null;
	/** The fetched target tip the checkout materializes; null loads nothing. */
	tip: string | null;
	log: (line: string) => void | Promise<void>;
}): Promise<void> {
	if (o.tip === null || o.originUrl === null) return;
	try {
		const loaded = await loadMissingLfs(o.mainPath, o.originUrl, o.tip);
		if (loaded > 0) await o.log(`loaded ${loaded} LFS file(s) from origin`);
	} catch (e) {
		await o.log(`! ${errmsg(e)}`);
	}
}

/**
 * PR mode's server-side branch push: pushes the card branch's tip to the pinned origin from the
 * main checkout with the same credential plumbing as serverMergePush (git() adds the host auth;
 * per-host tokens or the ssh key), the server-pinned originUrl named instead of the remote name
 * (R5-1). The lease pins the remote-tracking tip this push read first, so a concurrent rewrite
 * of the branch rejects: the server is the card branch's only writer, but a rebase between two
 * pushes rewrites history, so the update must be forced-with-a-lease, never a plain push. Like
 * serverMergePush, a push by URL moves no remote-tracking ref, so the tip this push landed is
 * recorded on `refs/remotes/origin/<branch>`. A push git rejects because the remote moved
 * ("! [rejected]", "fetch first", or a --force-with-lease "stale info") returns `rejected`;
 * any other failure stays `failed`. Errors carry the reason lines and `output` the complete
 * redacted output, the same shape as serverMergePush (OTTR-465).
 */
export async function pushBranch(
	mainPath: string,
	branch: string,
	rawOriginUrl: string,
	/** Push to a different ref name on origin (OTTR-760: a source PR's head branch); default the branch's own name. */
	dstBranch: string = branch,
): Promise<
	| { status: "pushed"; output: string }
	| { status: "failed" | "rejected"; error: string; output?: string }
> {
	// The exact destination git receives; the pin check below validates it (send-back #38).
	const optionPin = refuseOptionPin(rawOriginUrl);
	if (optionPin !== null) return { status: "failed", error: optionPin };
	const originUrl = resolvePushUrl(mainPath, rawOriginUrl);
	const sha = async (ref: string) => {
		const r = await git(
			["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
			mainPath,
		);
		return r.code === 0 ? r.stdout.trim() : null;
	};
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) return { status: "failed", error: guard };
	// The lease read happens in the real checkout: a plant can only skew the lease
	// value, which rejects the push closed — a read cannot move anything.
	const tip = await sha(`refs/remotes/origin/${dstBranch}`);
	const local = await sha(`refs/heads/${branch}`);
	// The LFS objects go first (OTTR-1058), same as the merge push; the upload failure
	// fails the card before the push runs.
	const lfs =
		local === null
			? null
			: await pushLfsObjects(mainPath, originUrl, branch, local, tip);
	if (lfs !== null)
		return { status: "failed", error: lfs.error, output: lfs.output };
	// The push runs isolated (isolatedNetworkPush): git's implicit tracking update and
	// delete can never resolve a path in the real checkout, so no plant in the
	// turn-owned tracking chain can redirect them (OTTR-1573 send-back).
	const r = await isolatedNetworkPush(mainPath, branch, local, [
		"push",
		// Absent a remote-tracking tip (first push of the branch) there is nothing to lease
		// against: the push itself establishes the branch on origin. A different
		// destination (OTTR-760: a source PR's head branch) never forces — the push must
		// be the fast-forward the ancestor check proved, and a moved remote branch
		// rejects instead of overwriting someone else's new commits.
		...(tip !== null && dstBranch === branch
			? [`--force-with-lease=refs/heads/${dstBranch}:${tip}`]
			: []),
		originUrl,
		`refs/heads/${branch}:refs/heads/${dstBranch}`,
	]);
	if (r.code === 0) {
		let output = `${r.stdout}${r.stderr}`.trim();
		if (local !== null) {
			// OTTR-1553: on a guarded host the hardened writer replaces the post-push
			// update-ref --no-deref (a planted alias or symref in the turn-owned
			// tracking chain redirected the write into refs/heads). The push landed; a
			// refused bookkeeping write only names itself in the output. Unguarded
			// hosts (no /proc/self/fd) keep the pre-OTTR-1553 best-effort update-ref.
			if (refGuarded) {
				const writeErr = writeServerRef(
					mainPath,
					`refs/remotes/origin/${dstBranch}`,
					local,
				);
				if (writeErr !== null)
					output = `${output}\ntracking-ref update failed: ${writeErr}`;
			} else {
				await git(
					[
						"update-ref",
						"--no-deref",
						`refs/remotes/origin/${dstBranch}`,
						local,
					],
					mainPath,
				);
			}
		}
		return { status: "pushed", output };
	}
	const output = cappedPushOutput(
		redactUrlCredentials(`${r.stdout}${r.stderr}`).trim(),
	);
	const reasons = r.stderr
		.split("\n")
		.filter((line) => PUSH_REASON_LINE.test(line))
		.join("\n")
		.trim();
	const error = redactUrlCredentials(
		reasons !== ""
			? reasons
			: (r.stderr.trim().split("\n").filter(Boolean).pop() ??
					`git push exited ${r.code}`),
	);
	if (/! \[rejected\]|fetch first|stale info/.test(r.stderr))
		return { status: "rejected", error, output };
	return { status: "failed", error, output };
}

/**
 * OTTR-800, PR mode's end-of-card remote branch delete: the mirror of pushBranch. When a
 * PR-mode card ends (the PR merged, or the card is cancelled), the remote card branch the
 * ship step pushed would otherwise stay on origin for ever. The delete runs the same
 * pinned-origin-URL guard and credential plumbing as the push (git() adds the host auth)
 * and names exactly `refs/heads/<branch>`. `keep` lists branch names the card does not own
 * (the target branch, an OTTR-760 source PR head); a branch on that list is refused
 * without touching git. A missing remote ref (GitHub's auto-delete ran first, a second
 * delete) is success, and on success the stale remote-tracking ref goes too: the root
 * host through deleteServerRef, otherwise git's own --no-deref -d (OTTR-1568: both
 * report their failure as the returned text, never a dropped one). Returns the
 * redacted error text, else null; callers log it
 * and never treat a failed delete as a card-end failure.
 */
export async function deleteRemoteBranch(
	mainPath: string,
	branch: string,
	originUrl: string,
	keep: readonly string[] = [],
): Promise<string | null> {
	if (keep.includes(branch))
		return `refusing to delete refs/heads/${branch}: the card does not own it (target branch or source-PR head)`;
	// The exact destination git receives is what the pin check validates (send-back #38).
	// The option-like refusal sees the RAW pin first (send-back #50).
	const optionPin = refuseOptionPin(originUrl);
	if (optionPin !== null) return optionPin;
	originUrl = resolvePushUrl(mainPath, originUrl);
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) return guard;
	// The delete push runs isolated (isolatedNetworkPush): git's implicit tracking
	// delete can never resolve a path in the real checkout, so no plant in the
	// turn-owned tracking chain can redirect it (OTTR-1573 send-back).
	const r = await isolatedNetworkPush(mainPath, branch, null, [
		"push",
		originUrl,
		"--delete",
		`refs/heads/${branch}`,
	]);
	if (r.code === 0) {
		// OTTR-1553: on the guarded root host the hardened delete replaces
		// update-ref --no-deref -d, which a planted refs/remotes/origin alias
		// redirected into refs/heads/<branch> (it deleted a branch head). OTTR-1568
		// (operator decision): a host where the server is not root shares its uid
		// with the turn, so the hardened walk protects nothing there — git's own
		// delete runs instead, removes the loose and the packed shape under git's
		// locks, and its error text is the return value, never a dropped failure.
		// Either way the remote delete above is the card-end fact, and callers log
		// the returned text without failing the card.
		if (refGuarded && isolationEnabled())
			return deleteServerRef(mainPath, `refs/remotes/origin/${branch}`);
		const stale = await git(
			["update-ref", "--no-deref", "-d", `refs/remotes/origin/${branch}`],
			mainPath,
		);
		if (stale.code !== 0)
			return `tracking delete failed: ${
				stale.stderr.trim() || `git update-ref exited ${stale.code}`
			}`;
		return null;
	}
	const out = `${r.stdout}${r.stderr}`;
	// The wanted end state already happened (GitHub's auto-delete, a second delete).
	if (out.includes("remote ref does not exist")) return null;
	return deleteFailureText(out, r.code);
}

/**
 * The delete's failure text: the redacted, capped push output, else git's exit code — a
 * push killed with no output (a hung child the runner killed) must not read as success.
 * Exported for the empty-output test: a fixture cannot make real git fail silently.
 */
export function deleteFailureText(out: string, code: number): string {
	return (
		cappedPushOutput(redactUrlCredentials(out.trim())) ??
		`git push exited ${code}`
	);
}

/** The verdict the acquire route's merge head check reads: fresh grants, stale
 * hands back with the queue place kept, fault grants as today (fail-open). */
export async function mergeHeadBehindOrigin(
	mainPath: string,
	originUrl: string,
	target: string,
	head: string,
): Promise<"fresh" | "stale" | "fault"> {
	const fetchErr = await fetchOriginBranch(mainPath, target, originUrl);
	if (fetchErr !== null) return "fault";
	const r = await git(
		["merge-base", "--is-ancestor", `refs/remotes/origin/${target}`, head],
		mainPath,
	).catch(() => null);
	if (r === null) return "fault";
	if (r.code === 0) return "fresh";
	if (r.code === 1) return "stale";
	return "fault";
}

/**
 * OTTR-394: the server-side fetch that backs an automatic rebase retry. A rejected merge
 * push means origin moved while the merge ran; the queued rebase turn needs a current
 * origin/<branch> to rebase onto, and the merge agent holds no git credentials (D6). The
 * fetch names the pinned origin URL (never the remote name a work turn can re-point, R5-1)
 * with an explicit force refspec into the remote-tracking ref, so planted fetch refspecs
 * stay irrelevant, and --no-tags keeps a planted tag opt from dragging tags in. Returns the
 * error text, else null.
 */
export async function fetchOriginBranch(
	mainPath: string,
	branch: string,
	originUrl: string,
): Promise<string | null> {
	const guard = await checkPinnedRemote(mainPath, originUrl);
	if (guard !== null) return guard;
	if (!refGuarded) {
		// No /proc/self/fd (Windows, macOS): the pre-OTTR-1553 refspec lands in the
		// tracking ref directly — no turn-uid layout exists there to plant.
		const r = await git(
			[
				"fetch",
				"--no-tags",
				originUrl,
				`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
			],
			mainPath,
		);
		return r.code === 0
			? null
			: redactUrlCredentials(
					r.stderr.trim().split("\n").filter(Boolean).pop() ??
						`git fetch exited ${r.code}`,
				);
	}
	// OTTR-1553: stage into refs/ottr/fetch/<branch> (a hostile shape there is
	// quarantined and rebuilt), then land the staging sha in the tracking ref through
	// writeServerRef — the old refspec wrote into the turn-owned tracking chain, where
	// a planted symref file or directory alias redirected the write into refs/heads.
	const stage = ensureFetchStageDir(mainPath, `refs/ottr/fetch/${branch}`);
	if (stage !== null) return stage;
	const r = await git(
		[
			"fetch",
			"--no-tags",
			originUrl,
			`+refs/heads/${branch}:refs/ottr/fetch/${branch}`,
		],
		mainPath,
	);
	if (r.code !== 0)
		return redactUrlCredentials(
			r.stderr.trim().split("\n").filter(Boolean).pop() ??
				`git fetch exited ${r.code}`,
		);
	const staged = await git(
		["rev-parse", "--verify", "--quiet", `refs/ottr/fetch/${branch}^{commit}`],
		mainPath,
	);
	if (staged.code !== 0)
		return redactUrlCredentials(
			`git fetch ${originUrl} refs/heads/${branch} recorded no staging ref`,
		);
	const writeErr = writeServerRef(
		mainPath,
		`refs/remotes/origin/${branch}`,
		staged.stdout.trim(),
	);
	return writeErr === null ? null : redactUrlCredentials(writeErr);
}

/**
 * OTTR-755: fetches one pull request's head into the main checkout with the board's git
 * env (git() adds the host auth), so a Dependabot card's turn needs no git credentials of
 * its own: card worktrees share the main checkout's refs. The caller builds the URL (the
 * GitHub web base plus a validated owner/repo slug, forks.ts prepareForkFetch's shape —
 * never remote names a work turn can re-point, R5-1) and keeps untrusted JSON out of it.
 * The `+` refspec force-updates the ref, so a re-fetch always names the current head.
 * Returns the error text, else null.
 */
export async function fetchPrHead(
	mainPath: string,
	/** Validated PR number: the refspec is built from it alone. */
	n: number,
	url: string,
): Promise<string | null> {
	if (!Number.isSafeInteger(n) || n <= 0) return `invalid PR number: ${n}`;
	const guard = await checkPinnedRemote(mainPath, url);
	if (guard !== null) return guard;
	if (refGuarded) {
		// OTTR-1553: the turn can pre-create refs/ottr inside the sticky refs/ and
		// plant a symref leaf the refspec follows. Verify (quarantine and rebuild) the
		// namespace before the fetch runs. On hosts without /proc/self/fd no turn-uid
		// layout exists and the fetch runs as before OTTR-1553.
		const stage = ensureFetchStageDir(mainPath, `refs/ottr/pr/${n}`);
		if (stage !== null) return stage;
	}
	const r = await git(
		["fetch", "--no-tags", url, `+refs/pull/${n}/head:refs/ottr/pr/${n}`],
		mainPath,
	);
	return r.code === 0
		? null
		: redactUrlCredentials(
				r.stderr.trim().split("\n").filter(Boolean).pop() ??
					`git fetch exited ${r.code}`,
			);
}

/**
 * OTTR-510: the server-side rebase behind an automatic push retry. A rejected merge push means
 * origin moved mid-merge; the server now runs this rebase itself — and the merge gates on the
 * result (runMergeGates) — before it retries the push, so the automatic path skips no gate and
 * queues a recovery steer only when the retry cannot converge. A conflict aborts, so
 * refs/heads/<branch> stays on its rejected head and the checkout never sits mid-rebase; an
 * abort that itself fails reports a non-conflict failure (the caller then fails closed).
 * OTTR-1038: the rebase and every abort run on the live-refs stub — no planted filter or
 * merge driver runs on the rewritten or conflicted files. A main gitdir already mid-rebase
 * (a killed earlier attempt, or a state a worker planted) is invisible to the stub, so it is
 * recovered first (abortRealRebase); then the retry proceeds. The retry implies a checkout
 * of <branch>, which plain git performed on the real HEAD: the checkout now runs sealed and
 * the real HEAD file is repointed, so the branch never moves under a detached or stale
 * checkout (send-back 1).
 * OTTR-1226: the merge's receipt (`expectedTip`) is both the replay's input and the expected
 * old value of its one ref update. The replay runs on a private detached HEAD at that commit,
 * and the branch moves by one compare-and-swap from it to the replayed commit, which is the
 * receipt (`tip`) the merge settle records. A missing or different live tip refuses the
 * rebase before any replay: a later read of main never becomes an input or a result
 * (docs/specs/work-turn-main-guard.md).
 */
export async function rebaseTargetBranch(
	mainPath: string,
	branch: string,
	expectedTip: string | null,
	/** OTTR-693: the Settings commit identity; null keeps the built-in Ottr one. */
	identity: CommitIdentity | null = null,
): Promise<
	{ ok: true; tip: string } | { ok: false; conflict: boolean; error: string }
> {
	if (expectedTip === null)
		return {
			ok: false,
			conflict: false,
			error: "cannot rebase without the merge receipt",
		};
	const s = await openGitStub(mainPath, true);
	if (!("run" in s))
		return {
			ok: false,
			conflict: false,
			error: s.stderr || `git rev-parse exited ${s.code}`,
		};
	try {
		const left = await realRebaseState(mainPath);
		if (left.length > 0) {
			const aborted = await abortRealRebase(s, left);
			if (aborted !== null)
				return { ok: false, conflict: false, error: aborted };
		}
		// `rebase <upstream> <branch>` implies a checkout of <branch>: plain git moved the
		// real gitdir's HEAD with it, and the stub cannot. A real HEAD left detached by an
		// interrupted rebase (send-back 1) or checked out on another branch is therefore
		// switched first — after the recovery above, so no rebase state can refuse it —
		// with the sealed checkout keeping plain git's refuse-on-dirty behavior, and only
		// a successful checkout may repoint the real HEAD, or the branch would move while
		// HEAD sits stale.
		const headPath = await git(["rev-parse", "--git-path", "HEAD"], mainPath);
		const head =
			headPath.code === 0
				? path.resolve(mainPath, headPath.stdout.trim())
				: path.join(mainPath, ".git", "HEAD");
		const symbolic = await git(["symbolic-ref", "HEAD"], mainPath);
		if (
			symbolic.code !== 0 ||
			symbolic.stdout.trim() !== `refs/heads/${branch}`
		) {
			const co = await s.run(["checkout", "--quiet", branch], {
				writesIndex: true,
			});
			if (co.code !== 0)
				return {
					ok: false,
					conflict: false,
					error:
						co.stderr
							.split("\n")
							.find((line) => /^(error|fatal):/i.test(line)) ??
						co.stderr.trim().split("\n").filter(Boolean).pop() ??
						`git checkout ${branch} exited ${co.code}`,
				};
			try {
				writeRepoHead(path.dirname(head), `ref: refs/heads/${branch}\n`);
			} catch (e) {
				return {
					ok: false,
					conflict: false,
					error: `cannot point the checkout at ${branch} before the retry: ${String(e)}`,
				};
			}
		}
		const failed = (r: GitResult) => ({
			ok: false as const,
			conflict: false,
			error: `${r.stdout}${r.stderr}`.trim() || `git exited ${r.code}`,
		});
		const ref = `refs/heads/${branch}`;
		const tips = await git(
			[
				"rev-parse",
				`${ref}^{commit}`,
				`refs/remotes/origin/${branch}^{commit}`,
			],
			mainPath,
		);
		const [before = "", upstream = ""] = tips.stdout.trim().split("\n");
		if (tips.code !== 0 || before === "" || upstream === "")
			return failed(tips);
		if (before !== expectedTip)
			return {
				ok: false,
				conflict: false,
				error: "cannot rebase: main no longer matches the merge receipt",
			};
		// The receipt supplies the input. Only this operation writes the stub HEAD.
		writeFileSync(path.join(s.dir, "HEAD"), `${expectedTip}\n`);
		const r = await s.run(
			[
				// The replay re-creates commits, so it needs a committer identity; pin the board's
				// own (the same app.ts pins) so a checkout without git config cannot wedge the
				// automatic retry.
				...identityArgs(identity),
				"rebase",
				upstream,
			],
			{ writesIndex: true },
		);
		if (r.code === 0) {
			const result = await s.run(["rev-parse", "--verify", "HEAD^{commit}"]);
			if (result.code !== 0) return failed(result);
			const tip = result.stdout.trim();
			// The receipt is the exact argument this update applies, not a later read
			// of main. Refuse a concurrent writer instead of replacing its commit.
			const update = await s.run([
				"update-ref",
				"--no-deref",
				ref,
				tip,
				expectedTip,
			]);
			return update.code === 0 ? { ok: true, tip } : failed(update);
		}
		const out = `${r.stdout}${r.stderr}`;
		const mergePath = await s.run(["rev-parse", "--git-path", "rebase-merge"]);
		const applyPath = await s.run(["rev-parse", "--git-path", "rebase-apply"]);
		const inProgress =
			(mergePath.code === 0 &&
				existsSync(path.resolve(mainPath, mergePath.stdout.trim()))) ||
			(applyPath.code === 0 &&
				existsSync(path.resolve(mainPath, applyPath.stdout.trim())));
		if (out.includes("CONFLICT") || inProgress) {
			const abort = await s.run(["rebase", "--abort"], {
				writesIndex: true,
			});
			if (abort.code !== 0)
				return {
					ok: false,
					conflict: false,
					error: `${out.trim().split("\n").filter(Boolean).pop() ?? `git rebase exited ${r.code}`}; git rebase --abort also failed: ${abort.stderr.trim()}`,
				};
			return {
				ok: false,
				conflict: true,
				error:
					out.split("\n").find((line) => line.includes("CONFLICT")) ??
					`git rebase exited ${r.code}`,
			};
		}
		return {
			ok: false,
			conflict: false,
			error:
				r.stderr.split("\n").find((line) => /^(error|fatal):/i.test(line)) ??
				r.stderr.trim().split("\n").filter(Boolean).pop() ??
				`git rebase exited ${r.code}`,
		};
	} finally {
		s.close();
	}
}

/** Points the real gitdir's HEAD at `content` (`ref: <ref>` form), replacing the file
 * atomically: a concurrent git read sees the old or the new HEAD, never a torn write.
 * The temp name is removed first and written with wx, so a worker-planted file or
 * symlink at that name cannot redirect the write; the window left is an active race on
 * a recovery path the old plain-git code ran with far wider holes. */
export function writeRepoHead(gitdir: string, content: string): void {
	const tmp = path.join(gitdir, "HEAD.ottr-recovery");
	rmSync(tmp, { force: true });
	writeFileSync(tmp, content, { flag: "wx" });
	renameSync(tmp, path.join(gitdir, "HEAD"));
}

/** The main checkout's own in-progress rebase state dirs, by real path (plain reads:
 * rev-parse runs no driver and reads no attribute). The sealed rebase below sees only
 * its stub, so leftover real state — a killed earlier attempt, or one a worker planted
 * — must be recovered before it runs, or it would sit stale behind a moved branch. */
async function realRebaseState(mainPath: string): Promise<string[]> {
	const dirs: string[] = [];
	for (const name of ["rebase-merge", "rebase-apply"]) {
		const p = await git(["rev-parse", "--git-path", name], mainPath);
		const full =
			p.code === 0
				? path.resolve(mainPath, p.stdout.trim())
				: path.join(mainPath, ".git", name);
		if (existsSync(full)) dirs.push(full);
	}
	return dirs;
}

/** Recovers a leftover real rebase state through the stub: copy the state dirs in (capped —
 * a planted oversized state fails closed instead of filling the server's tmp), abort there
 * — the abort resets the named branch to the state's orig-head through the live refs and
 * checks the files back out, while the real HEAD stays whatever the interruption left —
 * then remove the real state dirs the completed abort stood for (the cleanup a plain
 * abort's own run did). The caller points the real HEAD at the branch afterwards. Null on
 * success; else the failure text, and the real state stays, so the next retry sees it
 * again. */
export async function abortRealRebase(
	s: GitStub,
	dirs: readonly string[],
): Promise<string | null> {
	let total = 0;
	for (const dir of dirs) {
		try {
			for (const f of readdirSync(dir, { recursive: true })) {
				const st = statSync(path.join(dir, String(f)));
				if (st.isFile()) total += st.size;
			}
		} catch (e) {
			return `cannot read the leftover rebase state ${dir}: ${String(e)}`;
		}
	}
	if (total > 16 * 1024 * 1024)
		return "the leftover rebase state is over 16 MiB; sealed recovery refuses it";
	for (const dir of dirs) {
		try {
			cpSync(dir, path.join(s.dir, path.basename(dir)), { recursive: true });
		} catch (e) {
			return `cannot copy the leftover rebase state ${dir}: ${String(e)}`;
		}
	}
	const abort = await s.run(["rebase", "--abort"], { writesIndex: true });
	if (abort.code !== 0)
		return `git rebase --abort also failed: ${abort.stderr.trim()}`;
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	return null;
}

/**
 * OTTR-510: the merge gates a push retry must clear before the push goes out again. `bun run
 * check` runs first, `bun test` only when it exited 0, both in the main checkout; the spawns
 * name process.execPath (bun itself), so a planted PATH cannot substitute another binary. Each
 * gate is killed after 30 minutes. Returns the failing gate's output (capped like a push's),
 * else empty output.
 */
export async function runMergeGates(
	mainPath: string,
): Promise<{ ok: boolean; output: string }> {
	// The gates run repository code in the worker-writable main checkout: give
	// them the ordinary child credential boundary (childEnv's strip list), not a
	// copy of the server environment. The board coordinates are dispatch state
	// (childEnv's stripBoard list); stripGitAuthEnv removes the git host tokens.
	const env = childDatabaseEnv();
	stripServerChildEnv(env);
	delete env.OTTR_BOARD_URL;
	delete env.OTTR_BOARD_TOKEN;
	delete env.OTTR_PROJECT;
	delete env.OTTR_TASK_ID;
	stripProxyCredentials(env);
	stripGitAuthEnv(env);
	const check = Bun.spawn([process.execPath, "run", "check"], {
		cwd: mainPath,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 1_800_000,
	});
	const checkOut = await new Response(check.stdout).text();
	const checkErr = await new Response(check.stderr).text();
	const checkCode = await check.exited;
	if (checkCode !== 0)
		return {
			ok: false,
			output: `bun run check exited ${checkCode}\n${cappedPushOutput(`${checkOut}${checkErr}`.trim()) ?? ""}`,
		};
	const test = Bun.spawn([process.execPath, "test"], {
		cwd: mainPath,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 1_800_000,
	});
	const testOut = await new Response(test.stdout).text();
	const testErr = await new Response(test.stderr).text();
	const testCode = await test.exited;
	if (testCode !== 0)
		return {
			ok: false,
			output: `bun test exited ${testCode}\n${cappedPushOutput(`${testOut}${testErr}`.trim()) ?? ""}`,
		};
	return { ok: true, output: "" };
}

/**
 * OTTR-1493: git 2.47.3 still reads <gitdir>/info/grafts (deprecated; no env or config key
 * disables it), and a planted graft rewrites commit parentage for rev-list and merge-base —
 * enough to forge rebaseOnlyComparison's pushed-chain shape (an empty chain approves a push
 * whose tree effect differs from the approval). Replace refs are pinned off by env (gitEnv),
 * but grafts have no such switch, so the merge-hold gate refuses to judge while the file
 * exists: the hold fails closed like any other git trouble. The gate runs in the main
 * checkout, so --git-path resolves the exact file git itself would read.
 */
async function graftsPlanted(mainPath: string): Promise<boolean> {
	const r = await git(["rev-parse", "--git-path", "info/grafts"], mainPath);
	if (r.code !== 0) return false; // git trouble: the gate's own reads fail closed below
	return existsSync(path.resolve(mainPath, r.stdout.trim()));
}

/**
 * OTTR-274: whether the commits a server push would ship (refs/heads/<branch>) carry exactly the
 * approved hold's content change (base..approvedHead), plus the push-side diff for the reviewer
 * and the audited origin tip for the push's lease. A merge turn resumes the same agent session
 * and can commit beyond an approved head, so the push's total tree effect must equal the
 * approved one. A rebase onto a moved target keeps the effect equal. The tree diff is the check
 * (not per-commit patch-ids): a merge commit can take one parent's stale side, which git's
 * combined diff hides — only the total effect against the target shows a smuggled revert. The
 * merge agent can rewrite any local ref and the repo's remote config, so the fetch uses a
 * gate-owned refspec into refs/ottr/gate/<branch> (configured refspecs and the remote-tracking
 * ref stay irrelevant), names the server-pinned origin URL, not the remote name (R5-1), and
 * serverMergePush pins the real remote to the returned auditedTip. When the local target branch
 * is an ancestor of the fetched tip (VELV-89: a merge that shipped through a project rule
 * pushed the target from the worktree and never moved the local branch), the local head is not
 * the push set: the patches the card's merge put on the remote target are judged instead — the
 * remote's total tree effect since base must equal the approved one. Any
 * git trouble mismatches: the hold fails closed. Runs in the main repo, where the target refs
 * live.
 */
export async function mergeHoldMismatch(
	mainPath: string,
	target: string,
	base: string,
	approvedHead: string,
	originUrl: string | null = null,
	/** The head the server's fast-forward would land (worktree HEAD, else the task
	 * branch tip). The board integrates itself now, so at audit time the local target
	 * still sits stale at the old tip: judging `refs/heads/<branch>` would compare an
	 * empty push set against the approval and park every valid held merge, and an
	 * exactly-approved local target would skip the audit while a resumed session's
	 * worktree head carries unapproved patches. When set, the gate judges the proposed
	 * push set `auditedTip..<proposedHead>` instead of the local branch. */
	proposedHead: string | null = null,
): Promise<{
	mismatch: boolean;
	pushDiff: string | null;
	auditedTip: string | null;
	/** Set when the tree effects differ but rebaseOnlyComparison approved the push set:
	 * its per-commit lines for the card log (OTTR-1473). */
	comparison?: string[];
}> {
	const failClosed = (pushDiff: string | null = null) => ({
		mismatch: true,
		pushDiff,
		auditedTip: null,
	});
	if (!target.startsWith("origin/"))
		return { mismatch: false, pushDiff: null, auditedTip: null };
	if (await graftsPlanted(mainPath)) return failClosed();
	const branch = target.slice("origin/".length);
	// --no-renames keeps the text deterministic across the two tree pairs (rename detection is
	// pair-dependent); --full-index keeps blob ids content-exact. --ignore-submodules=none
	// overrides planted diff.ignoreSubmodules, which would otherwise drop a committed gitlink
	// change from both texts and make a smuggled submodule bump match the approval.
	// ponytail: full diff text in memory; upgrade to hashing only if a card ships a range big
	// enough to block a settle.
	const effect = async (from: string, to: string): Promise<string | null> => {
		const r = await git(
			[
				"diff",
				"--no-renames",
				"--full-index",
				"--ignore-submodules=none",
				from,
				to,
			],
			mainPath,
		);
		return r.code === 0 ? r.stdout : null;
	};
	// The gate names the pinned origin URL, never the remote name a work turn can re-point
	// (R5-1). No pin, or one the pinned-URL check refuses: the hold fails closed.
	if (
		originUrl === null ||
		(await checkPinnedRemote(mainPath, originUrl)) !== null
	)
		return failClosed();
	// OTTR-1559: a turn can pre-create refs/ottr inside the sticky refs/ and plant a
	// symref leaf at the gate destination the refspec follows — the fetch would then
	// write origin's tip straight into refs/heads/<branch>, moving the merge target
	// outside the merge flow. Verify (quarantine and rebuild) the namespace before the
	// fetch runs. On hosts without /proc/self/fd no turn-uid layout exists and the
	// fetch runs as before.
	if (refGuarded) {
		const stage = ensureFetchStageDir(mainPath, `refs/ottr/gate/${branch}`);
		if (stage !== null) return failClosed();
	}
	const fetch = await git(
		["fetch", originUrl, `+refs/heads/${branch}:refs/ottr/gate/${branch}`],
		mainPath,
	);
	if (fetch.code !== 0) return failClosed();
	const tip = await git(["rev-parse", `refs/ottr/gate/${branch}`], mainPath);
	if (tip.code !== 0) return failClosed();
	const auditedTip = tip.stdout.trim();
	const approved = await effect(base, approvedHead);
	// VELV-89: the local branch can sit behind the fetched remote tip (an ancestor of it) when
	// the card's merge shipped through a project rule that pushed the target itself. Then the
	// local head is not the push set: judge the patches the card's merge put on the remote
	// target — the remote's total tree effect since base must equal the approved one. Commits
	// cannot be attributed to cards, so the tree-effect proof judges the remote side exactly
	// as it judges the push set. An unreadable approved-side diff falls through: the return
	// below then mismatches, and the hold still fails closed.
	if (
		proposedHead === null &&
		approved !== null &&
		(await targetContains(
			mainPath,
			`refs/heads/${branch}`,
			`refs/ottr/gate/${branch}`,
		))
	) {
		const remoteEffect = await effect(base, `refs/ottr/gate/${branch}`);
		return {
			mismatch: remoteEffect === null || remoteEffect !== approved,
			pushDiff: remoteEffect,
			auditedTip,
		};
	}
	const pushHead = proposedHead ?? `refs/heads/${branch}`;
	const push = await effect(auditedTip, pushHead);
	if (push === null) return failClosed();
	if (approved !== null && push === approved)
		return { mismatch: false, pushDiff: push, auditedTip };
	const comparison =
		approved === null
			? null
			: await rebaseOnlyComparison(
					mainPath,
					base,
					approvedHead,
					auditedTip,
					pushHead,
				);
	return comparison === null
		? { mismatch: true, pushDiff: push, auditedTip }
		: { mismatch: false, pushDiff: push, auditedTip, comparison };
}

/**
 * OTTR-1473: a rebase onto a moved target changes the tree diff (context lines, blob ids)
 * while every patch stays the same, so the tree-effect gate parks a hold the operator then
 * approves by hand after `git range-diff`. This proves the same per commit, and exactly:
 * each approved commit (base..approvedHead) is replayed onto the new base with a clean
 * three-way merge against its own parent, as a rebase does. A replay that equals the next
 * pushed commit's tree, on a parent that is the previous step, is "="; a replay that
 * leaves the tree unchanged is a commit already on the new base, so the rebase dropped it.
 * Every pushed commit (newBase..newHead) must be consumed in that order. Tree equality is
 * stricter than patch-ids, which ignore whitespace, mode lines and binary content. A merge
 * commit, a conflict, a changed or new commit, or git trouble returns null: the hold
 * stays. merge-tree runs on a sealed stub, so a merge driver planted in the repo config
 * (R5-1) never runs. Returns the comparison lines for the card log.
 */
async function rebaseOnlyComparison(
	mainPath: string,
	base: string,
	approvedHead: string,
	newBase: string,
	newHead: string,
): Promise<string[] | null> {
	const chain = async (
		from: string,
		to: string,
	): Promise<{ sha: string; parent: string }[] | null> => {
		const r = await git(
			["rev-list", "--reverse", "--parents", `${from}..${to}`],
			mainPath,
		);
		if (r.code !== 0) return null;
		const out: { sha: string; parent: string }[] = [];
		for (const line of r.stdout.split("\n").filter(Boolean)) {
			const [sha, parent, ...more] = line.split(" ");
			if (sha === undefined || parent === undefined || more.length > 0)
				return null;
			out.push({ sha, parent });
		}
		return out;
	};
	const tree = async (rev: string): Promise<string | null> => {
		const r = await git(["rev-parse", "--verify", `${rev}^{tree}`], mainPath);
		return r.code === 0 ? r.stdout.trim() : null;
	};
	const approved = await chain(base, approvedHead);
	const pushed = await chain(newBase, newHead);
	let curTree = await tree(newBase);
	if (approved === null || pushed === null || curTree === null) return null;
	const s = await openGitStub(mainPath, false);
	if (!("run" in s)) return null;
	try {
		// The stub's work tree is the main checkout, whose .gitattributes the merge agent
		// can write: a planted builtin driver (merge=union) turns every replay conflict
		// into a clean merge. The empty tree as attribute source keeps the default text
		// merge, so a conflict exits 1 and the hold stays.
		const empty = await s.run([
			"hash-object",
			"--no-filters",
			"-t",
			"tree",
			"/dev/null",
		]);
		const emptyTree = empty.stdout.trim();
		if (empty.code !== 0 || !/^[0-9a-f]{40,64}$/.test(emptyTree)) return null;
		const lines: string[] = [];
		let cur = newBase;
		let next = 0;
		for (const c of approved) {
			const m = await s.run([
				`--attr-source=${emptyTree}`,
				"merge-tree",
				"--write-tree",
				`--merge-base=${c.parent}`,
				cur,
				c.sha,
			]);
			const replay = m.code === 0 ? m.stdout.trim().split("\n")[0] : undefined;
			if (replay === undefined || !/^[0-9a-f]{40,64}$/.test(replay))
				return null;
			const p = pushed[next];
			if (
				p !== undefined &&
				p.parent === cur &&
				(await tree(p.sha)) === replay
			) {
				lines.push(`= ${c.sha.slice(0, 10)} ${p.sha.slice(0, 10)}`);
				cur = p.sha;
				curTree = replay;
				next++;
			} else if (replay === curTree) {
				lines.push(
					`- ${c.sha.slice(0, 10)} dropped: empty against the new base`,
				);
			} else return null;
		}
		return next === pushed.length ? lines : null;
	} finally {
		s.close();
	}
}

/**
 * VELV-89: whether a held merge already landed without the main checkout's local branch
 * moving. A merge turn can ship through a project rule that pushes the target from the
 * worktree with its own credentials, so origin holds the work while refs/heads/<branch> still
 * sits behind it — the mismatch gate would read a stale push set and park a landed card.
 * Fetches the target with the gate's own refspec and pinned URL (R5-1) and lands only when
 * every approved head is contained in the fetched tip and the remote carries no patches
 * beyond the approval: commits cannot be attributed to cards, so the remote's total tree
 * effect since base must equal the approved one — the same proof the push-set gate uses.
 * False on any git trouble: the caller then judges the gate (mergeHoldMismatch), which fails
 * closed into the park. Runs in the main repo, where the target refs live.
 */
export async function mergeHoldLanded(
	mainPath: string,
	target: string,
	base: string,
	approvedHeads: readonly string[],
	originUrl: string | null = null,
): Promise<boolean> {
	if (!target.startsWith("origin/")) return false;
	if (await graftsPlanted(mainPath)) return false;
	const branch = target.slice("origin/".length);
	if (
		originUrl === null ||
		(await checkPinnedRemote(mainPath, originUrl)) !== null
	)
		return false;
	// OTTR-1559: the same gate destination plant class as mergeHoldMismatch — a
	// symref leaf at refs/ottr/gate/<branch> would point the fetch's refspec at
	// refs/heads/<branch>. Verify the namespace before the fetch runs; false fails
	// closed into the mismatch gate's park.
	if (refGuarded) {
		const stage = ensureFetchStageDir(mainPath, `refs/ottr/gate/${branch}`);
		if (stage !== null) return false;
	}
	const fetch = await git(
		["fetch", originUrl, `+refs/heads/${branch}:refs/ottr/gate/${branch}`],
		mainPath,
	);
	if (fetch.code !== 0) return false;
	const gate = `refs/ottr/gate/${branch}`;
	const effect = async (from: string, to: string): Promise<string | null> => {
		const r = await git(
			[
				"diff",
				"--no-renames",
				"--full-index",
				"--ignore-submodules=none",
				from,
				to,
			],
			mainPath,
		);
		return r.code === 0 ? r.stdout : null;
	};
	const remote = await effect(base, gate);
	if (remote === null) return false;
	for (const ah of approvedHeads) {
		const on = await git(["merge-base", "--is-ancestor", ah, gate], mainPath);
		if (on.code !== 0) return false;
		const approved = await effect(base, ah);
		if (approved === null || approved !== remote) return false;
	}
	return true;
}

/**
 * OTTR-326: a mismatch park must not leave the held patches on the local target branch — the
 * next card's push has no approved heads, so it would ship them. Moves the branch the main
 * checkout has checked out back to `tip` (the gate's audited origin fetch) with --keep, which
 * refuses instead of overwriting uncommitted changes there. False when HEAD is another branch,
 * the tip is unknown to git, or the reset refused: the caller parks the card anyway and logs
 * that the patches stayed. A sealed `update-index --refresh` first renews the cached stat
 * data a worker-run chown staled (OTTR-1631), so a checkout with unchanged content still
 * moves. Runs in the main repo, where the target branch lives — on the
 * live-refs stub, so a planted filter driver never runs on the rewritten files (OTTR-1038).
 */
export async function resetBranchTo(
	mainPath: string,
	branch: string,
	tip: string,
): Promise<boolean> {
	const s = await openGitStub(mainPath, true);
	if (!("run" in s)) return false;
	try {
		const head = await s.run(["symbolic-ref", "--quiet", "--short", "HEAD"]);
		if (head.code !== 0 || head.stdout.trim() !== branch) return false;
		// A worker run chowns the whole checkout (OTTR-1631), so the index's cached
		// stat data goes stale while the content stays; `reset --keep` compares that
		// stat data and would refuse every move as if the files were edited. Refresh
		// the cached stat first: --refresh rewrites only entries whose content still
		// matches the index, so a real edit keeps its stale entry and the reset below
		// refuses on it exactly as before. The refresh runs on the same sealed stub
		// (no repo config, no info/attributes), so a planted filter driver never
		// loads during it either (OTTR-1038). Its exit code is not a verdict: a truly
		// edited file makes it fail, and the reset's refusal decides.
		await s.run(["update-index", "-q", "--refresh"], { writesIndex: true });
		const r = await s.run(["reset", "--keep", tip], { writesIndex: true });
		return r.code === 0;
	} finally {
		s.close();
	}
}

/**
 * True when path is itself the top of a checkout with its own git link. A plain directory inside
 * the main repo must not borrow the main repo's state: git climbs out of unlinked dirs, so status
 * and ancestor checks would silently report the main checkout (observed: an emptied worktree dir
 * made merge turns "keep the worktree" over the main checkout's untracked files).
 */
export async function worktreeLinked(path: string): Promise<boolean> {
	// Empty `--show-prefix` means the dir is a checkout's own toplevel. No path strings compared:
	// on Windows git prints the resolved long path while Node may hold an 8.3 short form
	// (RUNNER~1 from tmpdir()), so textual equality misreads a linked worktree as unlinked.
	const r = await git(
		["rev-parse", "--is-inside-work-tree", "--show-prefix"],
		path,
	).catch(() => null);
	if (r?.code !== 0) return false;
	const [inside = "", prefix = ""] = r.stdout.split("\n");
	return inside.trim() === "true" && prefix.trim() === "";
}

/** True when path is an unlinked husk: not a worktree and holds no checkout (missing or empty dir) — nothing left to lose.
 * A deregistered-but-undeleted worktree (Windows: a process held the dir while `git worktree remove` ran) counts too:
 * it keeps every checkout file plus a `.git` file whose gitdir is gone, so git there cannot speak for any branch and
 * the husk proof comes from the main repo (branchMergedOrGone). The same shape with the `.git` file gone entirely
 * counts: git there climbs out to the enclosing repo, so it still cannot speak for its old branch.
 * A `.git` file whose gitdir still lives is NOT a husk (OTTR-349): git failed above for another reason (an index
 * lock, dubious ownership) and the worktree may be healthy — a husk verdict there would let the pre-dispatch guard
 * settle a zero-commit card done on a vacuous proof or rebuild a live checkout. */
/** Cap for a git pointer file (`.git`, the admin entry's gitdir): one short line; anything
 * bigger is not one, and reading it whole would fill the board's thread with one sparse file. */
const GIT_LINK_MAX_BYTES = 4096;

/** The gitdir a `.git` link file in `dir` names, resolved; null when the link is missing, unreadable, or names nothing.
 *  The read is bounded and never follows a symlink or opens a FIFO planted at the path. */
export function readGitdir(dir: string): string | null {
	try {
		const m = readRegularNoFollow(path.join(dir, ".git"), GIT_LINK_MAX_BYTES)
			.toString("utf8")
			.match(/^gitdir:\s*(.+)$/m);
		const named = m === null ? "" : (m[1] ?? "").trim();
		if (named === "") return null;
		return path.isAbsolute(named) ? named : path.resolve(dir, named);
	} catch {
		// no readable .git link here: a climbing-git dir or only an empty dir is a husk
		return null;
	}
}

export async function worktreeHusk(dir: string): Promise<boolean> {
	if (await worktreeLinked(dir)) return false;
	// worktreeLinked's git read already failed, so the `.git` file alone proves nothing: read
	// the gitdir it names and let that decide. An unreadable or malformed `.git` file leaves
	// gitdir null and the climbing-git and empty-dir checks below decide instead.
	const gitdir = readGitdir(dir);
	if (gitdir !== null) {
		let alive = false;
		try {
			alive = statSync(gitdir).isDirectory();
		} catch {
			// gitdir gone: the deregistered-but-undeleted husk
		}
		return !alive;
	}
	const r = await git(
		["rev-parse", "--is-inside-work-tree", "--show-prefix"],
		dir,
	).catch(() => null);
	if (r?.code === 0) {
		const [, prefix = ""] = r.stdout.split("\n");
		// Non-empty prefix: git resolved to an enclosing checkout, not this dir.
		if (prefix.trim() !== "") return true;
	}
	try {
		return readdirSync(dir).length === 0;
	} catch {
		return true;
	}
}

/** True when nothing recoverable is left to integrate: the branch is gone or already contained in target. */
export async function branchMergedOrGone(
	mainPath: string,
	branch: string,
	target: string,
): Promise<boolean> {
	const exists = await git(
		["rev-parse", "--verify", "--quiet", branch],
		mainPath,
	);
	if (exists.code !== 0) return true;
	const r = await git(
		["merge-base", "--is-ancestor", branch, target],
		mainPath,
	);
	return r.code === 0;
}

/** OTTR-552: the PR-mode integrated proof — the worktree tree is clean and origin's
 * target ref is an ancestor of HEAD, i.e. the rebase a PR-mode merge turn performs
 * is complete and nothing is uncommitted. Both checks run in the worktree; a git
 * failure is not a proof. */
export async function prIntegrated(
	_mainPath: string,
	worktreePath: string,
	target: string,
): Promise<boolean> {
	const clean = await isClean(worktreePath);
	if (!clean) return false;
	const r = await git(
		["merge-base", "--is-ancestor", target, "HEAD"],
		worktreePath,
	);
	return r.code === 0;
}

/** OTTR-506: true while the local `branch` in the main checkout holds commits the fetched
 * `origin/<branch>` lacks — the state a rejected server push leaves the target in. The
 * scheduler holds every queued merge but the rejected card's rebase retry while this is true,
 * so one rejection cannot pile merges onto an unpushed main. Missing refs: no local branch
 * counts as pushed (nothing to push); a missing origin branch while the local branch has
 * commits counts as unpushed since OTTR-605 — the local commits cannot reach origin until
 * the first push (an empty origin, the new-project wizard's state), so the merge hold and
 * the "Push to origin" advisory apply. A git failure counts
 * as unpushed: the hold errs conservative and the next refresh re-checks. */
export async function branchUnpushed(
	mainPath: string,
	branch: string,
): Promise<boolean> {
	const origin = `refs/remotes/origin/${branch}`;
	const tip = async (ref: string): Promise<string | null> => {
		const r = await git(
			["rev-parse", "--verify", "--quiet", ref],
			mainPath,
		).catch(() => null);
		return r !== null && r.code === 0 ? r.stdout.trim() : null;
	};
	const [local, pushed] = await Promise.all([
		tip(`refs/heads/${branch}`),
		tip(origin),
	]);
	if (local === null || local === pushed) return false;
	if (pushed === null) return true;
	// is-ancestor answers 0 when local is contained in origin (behind is fine: a merge may
	// fast-forward); anything else holds commits origin lacks.
	const r = await git(
		["merge-base", "--is-ancestor", local, origin],
		mainPath,
	).catch(() => null);
	return r === null || r.code !== 0;
}

/** OTTR-531: the branch the main checkout has checked out (HEAD minus its refs/heads
 * prefix), or null on a detached HEAD or any git failure — the off-default banner and the
 * turn-outcome finding read it to name a checkout left on a foreign branch. */
export async function checkedOutBranch(
	mainPath: string,
): Promise<string | null> {
	const head = await git(["symbolic-ref", "--quiet", "HEAD"], mainPath).catch(
		() => null,
	);
	if (head === null || head.code !== 0) return null;
	const branch = head.stdout.trim();
	return branch.startsWith("refs/heads/")
		? branch.slice("refs/heads/".length)
		: null;
}

/** True when the main checkout's target already contains sha (AGEN-24: the approving turn
 * merged by itself and removed the worktree; the settle then finishes instead of parking again). */
export async function targetContains(
	mainPath: string,
	sha: string,
	target: string,
): Promise<boolean> {
	const r = await git(["merge-base", "--is-ancestor", sha, target], mainPath);
	return r.code === 0;
}

/** True when `target` holds every commit of `sha`, a cherry-picked one as the same patch. A
 * merge commit has no patch id, so a branch with one proves nothing. */
export async function patchesOnTarget(
	mainPath: string,
	sha: string,
	target: string,
): Promise<boolean> {
	const merges = await git(
		["rev-list", "--count", "--merges", `${target}..${sha}`],
		mainPath,
	);
	if (merges.code !== 0 || merges.stdout.trim() !== "0") return false;
	const r = await git(["cherry", target, sha], mainPath);
	return r.code === 0 && !/^\+/m.test(r.stdout);
}

/** The merge base of a companion's head and `target` (docs/specs/merge-batch.md). Null when
 * the head holds a merge commit, when it has nothing the target lacks, or when git fails. */
export async function mergeCompanionBase(
	mainPath: string,
	head: string,
	target: string,
): Promise<string | null> {
	const merges = await git(
		["rev-list", "--count", "--merges", `${target}..${head}`],
		mainPath,
	);
	if (merges.code !== 0 || merges.stdout.trim() !== "0") return null;
	const cherry = await git(["cherry", target, head], mainPath);
	if (cherry.code !== 0 || !/^\+/m.test(cherry.stdout)) return null;
	const base = await git(["merge-base", target, head], mainPath);
	return base.code === 0 ? base.stdout.trim() : null;
}

/** True when `leadHead` holds a commit of the card that `target` lacks: the commit itself,
 * the same patch, or the same author and author time (a cherry-pick with a resolved
 * conflict has another patch). Throws when git fails, so the caller stops the push. */
export async function batchCarried(
	mainPath: string,
	card: { base: string; head: string },
	leadHead: string,
	target: string,
): Promise<boolean> {
	const lines = async (...args: string[]): Promise<string[]> => {
		const r = await git(args, mainPath);
		if (r.code !== 0)
			throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
		return r.stdout.split("\n").filter((l) => l !== "");
	};
	// `git cherry` marks a commit "+" when the upstream lacks its patch, and omits a commit
	// that the upstream contains.
	const lacking = async (upstream: string): Promise<Set<string>> =>
		new Set(
			(await lines("cherry", upstream, card.head, card.base))
				.filter((l) => l.startsWith("+ "))
				.map((l) => l.slice(2)),
		);
	const open = await lacking(target);
	const leadLacks = await lacking(leadHead);
	if ([...open].some((sha) => !leadLacks.has(sha))) return true;
	if (open.size === 0) return false;
	const origin = "%an%x09%ae%x09%at";
	const leadOrigins = new Set(
		await lines(
			"log",
			"--cherry-pick",
			"--right-only",
			"--no-merges",
			`--format=${origin}`,
			`${target}...${leadHead}`,
		),
	);
	const own = await lines(
		"log",
		"--no-merges",
		`--format=%H%x09${origin}`,
		`${card.base}..${card.head}`,
	);
	return own.some((l) => {
		const tab = l.indexOf("\t");
		return open.has(l.slice(0, tab)) && leadOrigins.has(l.slice(tab + 1));
	});
}

/** OTTR-760: true when two commits hold identical trees — a cherry-picked PR head landed
 * unchanged, so the card branch carries exactly the source PR's content. */
export async function treesEqual(
	mainPath: string,
	a: string,
	b: string,
): Promise<boolean> {
	const r = await git(["diff", "--quiet", "--no-ext-diff", a, b], mainPath);
	return r.code === 0;
}

/** What deleting this worktree would lose (uncommitted changes, commits not on `target`); null if nothing. */
export async function unsavedWork(
	worktreePath: string,
	target: string,
	opts: { ignoreCommits?: boolean } = {},
): Promise<string | null> {
	// An unlinked husk holds no checkout: nothing to lose, so the delete check must pass and
	// the tracker can remove the empty folder. Only an unlinked dir WITH files stays suspect.
	if (await worktreeHusk(worktreePath)) return null;
	if (!(await worktreeLinked(worktreePath)))
		return "the worktree is missing or no longer linked to the repo";
	try {
		const lost: string[] = [];
		if (!(await isClean(worktreePath))) lost.push("uncommitted changes");
		// ignoreCommits: a superseded close's branch commits are the work the outcome
		// discards, so they must not keep the tree; only uncommitted changes still do.
		if (!opts.ignoreCommits) {
			const n = await commitsAhead(worktreePath, target);
			if (n > 0) lost.push(`${n} commit${n === 1 ? "" : "s"} not on ${target}`);
		}
		return lost.length > 0 ? lost.join(" and ") : null;
	} catch (err) {
		return `cannot check it: ${err instanceof Error ? err.message : String(err)}`;
	}
}

/** Repo-relative path from one `git status --porcelain -z` record (XY + path); -z never quotes or backslash-escapes. */
export function rowPath(line: string): string {
	return line.slice(3);
}

/** Raw `git status --porcelain -z --untracked-files=all` records (XY + path). [] means proven
 * clean; throws when the dir is not a linked checkout or git status fails — [] must never
 * mean "unknown", or callers could treat unknown status as safe to destroy. */
export async function statusRows(worktreePath: string): Promise<string[]> {
	if (!(await worktreeLinked(worktreePath)))
		throw new Error(`not a linked git worktree: ${worktreePath}`);
	const r = await sealedGit(
		[
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=all",
			"--ignore-submodules=dirty",
		],
		worktreePath,
	);
	if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
	// -z: NUL-terminated records, never quoted; a rename/copy entry is followed by its original path.
	const recs = r.stdout.split("\0");
	const out: string[] = [];
	for (let i = 0; i < recs.length; i++) {
		const rec = recs[i];
		if (rec === undefined || rec === "") continue; // trailing NUL
		out.push(rec);
		// Skip the original-path record of a rename/copy (X or Y is R/C).
		if (rec[0] === "R" || rec[0] === "C" || rec[1] === "R" || rec[1] === "C")
			i++;
	}
	// Same row plain git status prints for a dirty submodule; throws when one is unreadable.
	for (const rel of await dirtySubmodules(worktreePath))
		if (!out.some((row) => rowPath(row) === rel)) out.push(` M ${rel}`);
	return out;
}

/** Repo-relative paths `git status --porcelain --untracked-files=all` reports, for display lists
 * (drawer, kept files); [] when clean or unreadable. A merged card keeps its worktree path after
 * the directory is gone, so unreadable is routine here. Decisions read statusRows, which throws. */
export async function statusFiles(worktreePath: string): Promise<string[]> {
	const rows = await statusRows(worktreePath).catch(() => []);
	return [...new Set(rows.map(rowPath))];
}

/** OTTR-1484: true for an untracked status row (`statusRows`) whose path is a known scratch
 * name a turn leaves behind: research-report.md or a *.log at the worktree root, or a file
 * under shots/. A change to a tracked file is never scratch. */
export function isScratchRow(row: string): boolean {
	if (!row.startsWith("?? ")) return false;
	const p = rowPath(row);
	if (p.startsWith("shots/"))
		return p.length > "shots/".length && !p.endsWith("/"); // a trailing / is a nested repo
	return !p.includes("/") && (p === "research-report.md" || p.endsWith(".log"));
}

/** OTTR-1484: the worktree's uncommitted files when every one is scratch (isScratchRow) and the
 * branch holds no commit `target` lacks; null when the tree is clean, holds any other change,
 * has own commits, or cannot be read — a cancel then keeps the tree and asks. */
export async function scratchOnlyFiles(
	worktreePath: string,
	target: string,
): Promise<string[] | null> {
	try {
		const rows = await statusRows(worktreePath);
		if (rows.length === 0 || !rows.every(isScratchRow)) return null;
		if ((await commitsAhead(worktreePath, target)) !== 0) return null;
		return rows.map(rowPath);
	} catch {
		return null; // unreadable: the caller keeps the tree and asks
	}
}

/** The commit the branch's diff reads from: the merge-base with `target`, so commits a rebase
 * pulled in from `target` are not the branch's; `base` when that merge-base is unreadable. */
async function diffFrom(
	worktreePath: string,
	base: string,
	target: string,
): Promise<string> {
	// A sha: sealedGit's stub gitdir holds no refs, so a branch name in `base` must resolve here.
	const mb = await git(["merge-base", "HEAD", target], worktreePath);
	if (mb.code === 0) return mb.stdout.trim();
	const b = await git(
		["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
		worktreePath,
	);
	return b.code === 0 ? b.stdout.trim() : base;
}

/** OTTR-1483: the newest tip of the `inherited` local branches that sits between `from` and HEAD,
 * so the commits those branches hold leave the diff; `from` when none does or git cannot tell.
 * One for-each-ref spawn, then one ancestry check per candidate (usually none or one). Tips on
 * parallel lines keep the first one found: the rest stay in the diff, so a guard over-asks and
 * never under-asks. */
async function newestInherited(
	worktreePath: string,
	from: string,
	inherited: readonly string[],
): Promise<string> {
	if (inherited.length === 0) return from;
	const want = new Set(inherited.map((b) => `refs/heads/${b}`));
	const r = await git(
		[
			"for-each-ref",
			"--merged",
			"HEAD",
			"--contains",
			from,
			"--format=%(objectname) %(refname)",
			"refs/heads/",
		],
		worktreePath,
	);
	if (r.code !== 0) return from;
	let best = from;
	for (const line of r.stdout.split("\n")) {
		const [sha = "", ref = ""] = line.split(" ");
		if (!want.has(ref) || sha === best) continue;
		const newer = await git(
			["merge-base", "--is-ancestor", best, sha],
			worktreePath,
		);
		if (newer.code === 0) best = sha;
	}
	return best;
}

/** Repo-relative paths the branch changed (committed branch work plus uncommitted edits; untracked
 * files excluded), from the newest `target` commit HEAD holds, so commits a rebase pulled in from
 * `target` are not the branch's; from `base` when that merge-base is unreadable. [] when
 * unreadable or unchanged. `inherited` (OTTR-1483) names local branches whose commits are not the
 * card's own either (another card's branch it was stacked on, a local target branch that holds
 * unpushed merges): the diff then reads from the newest of their tips that HEAD holds. */
export async function changedFiles(
	worktreePath: string,
	base: string,
	target: string,
	inherited: readonly string[] = [],
): Promise<string[]> {
	// ponytail: a branch already integrated into target diffs as only its uncommitted edits; work
	// turns never push, so that case means a broken rule, not a missed screenshot.
	const from = await newestInherited(
		worktreePath,
		await diffFrom(worktreePath, base, target),
		inherited,
	);
	// -z: NUL-separated names, never quoted — byte-exact even for non-ASCII or whitespace.
	const r = await sealedGit(
		["diff", "--name-only", "-z", "--ignore-submodules=dirty", from, "--"],
		worktreePath,
	);
	if (r.code !== 0) return [];
	const files = r.stdout.split("\0").filter(Boolean);
	// Display list: an unreadable submodule drops out of it; decisions read statusRows.
	for (const rel of await dirtySubmodules(worktreePath).catch(() => []))
		if (!files.includes(rel)) files.push(rel);
	return files;
}

/** Parses `git diff --numstat` output. A `-` count marks a binary file (null here); a rename
 * keeps git's `old => new` (or `dir/{old => new}`) spelling in `file`. ponytail: without -z the
 * path is C-quoted for exotic names — display-only; the raw diff endpoint shows the real bytes. */
export function parseNumstat(out: string): DiffFileStat[] {
	const files: DiffFileStat[] = [];
	for (const line of out.split("\n")) {
		if (line.trim() === "") continue;
		const [plus = "", minus = "", ...rest] = line.split("\t");
		if (rest.length === 0) continue;
		files.push({
			file: rest.join("\t"),
			plus: plus === "-" ? null : Number.parseInt(plus, 10),
			minus: minus === "-" ? null : Number.parseInt(minus, 10),
		});
	}
	return files;
}

/** Per-file +/- counts for the same diff changedFiles reads; [] when unreadable or unchanged. */
export async function diffStat(
	worktreePath: string,
	base: string,
	target: string,
): Promise<DiffFileStat[]> {
	const from = await diffFrom(worktreePath, base, target);
	const r = await sealedGit(
		["diff", "--numstat", "--ignore-submodules=dirty", from, "--"],
		worktreePath,
	);
	if (r.code !== 0) return [];
	const files = parseNumstat(r.stdout);
	// Plain git counts a submodule with only uncommitted edits as 0/0.
	for (const rel of await dirtySubmodules(worktreePath).catch(() => []))
		if (!files.some((f) => f.file === rel))
			files.push({ file: rel, plus: 0, minus: 0 });
	return files;
}

/** OTTR-809: how many commits `to` holds beyond `from` (`git rev-list --count
 * <from>..<to>`), or null on git trouble. Zero means the card branch carries nothing
 * but the source PR's content, however the target moved — a pure commit-graph read:
 * no HEAD, no worktree state, and rename, mode and binary changes all count as
 * commits, so no patch shape can misjudge them. */
export async function revListCount(
	mainPath: string,
	from: string,
	to: string,
): Promise<number | null> {
	const r = await git(["rev-list", "--count", `${from}..${to}`], mainPath);
	if (r.code !== 0) return null;
	const n = Number.parseInt(r.stdout.trim(), 10);
	return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** OTTR-809: the tree a clean three-way merge of `theirs` into `ours` (merge base
 * discovered by git) produces — `git merge-tree --write-tree <ours> <theirs>` — or
 * null when the merge conflicts (exit 1) or git is too old for the subcommand (usage
 * error). Pure commit-tree read: no HEAD, no worktree state. Needs git >= 2.38; older
 * git reads as null and the caller treats the work as fix-bearing, never adopting on
 * an unproven compare. */
export async function cleanMergeTree(
	mainPath: string,
	ours: string,
	theirs: string,
): Promise<string | null> {
	const r = await git(["merge-tree", "--write-tree", ours, theirs], mainPath);
	if (r.code !== 0) return null;
	const tree = r.stdout.trim().split("\n")[0] ?? "";
	return /^[0-9a-f]{40}$/.test(tree) ? tree : null;
}

/**
 * OTTR-1064, PR mode's rules interview: the agent was told to never commit on a project
 * whose target takes pull requests, so the board ships the written file itself. Builds one
 * commit on `branch` from `baseRef`'s tree holding `file`'s working-tree content, with
 * `baseRef`'s tip as the parent — pure plumbing (`hash-object`, `ls-tree`, `mktree`,
 * `commit-tree`, `update-ref`), so the main checkout's HEAD, index and working tree never
 * move and a failed ship leaves no partial state beyond a board-owned branch. "same" when
 * the file is git-ignored (the interview's local-only decision), missing, or identical to
 * the base ref's blob. The commit subject is `messages.update` when the base tree
 * already held the file, else `messages.add`. Git trouble throws; the caller parks the
 * card with the reason. `identity === null` keeps the built-in Ottr identity
 * (gitIdentity.ts).
 */
/** The base tree's rows with `file` at `blob`: the existing row keeps its mode, a new
 * file's row sorts in by name. `existingSha` is the sha the file already carries at
 * the base tree, null when the file is new. */
function rowsWithFile(
	lsOut: string,
	file: string,
	blob: string,
): { existingSha: string | null; rows: string[] } {
	// `ls-tree -z` rows: "mode SP type SP sha TAB name\0".
	const entries = lsOut.split("\0").filter((row) => row !== "");
	const nameOf = (row: string) => row.slice(row.indexOf("\t") + 1);
	const existing = entries.find((row) => nameOf(row) === file);
	const existingSha =
		existing === undefined
			? null
			: (existing.slice(0, existing.indexOf("\t")).split(" ")[2] ?? null);
	const mode = existing?.split(" ")[0] ?? "100644";
	const rows =
		existing !== undefined
			? entries.map((row) =>
					row === existing ? `${mode} blob ${blob}\t${file}` : row,
				)
			: [...entries, `100644 blob ${blob}\t${file}`].sort((a, b) =>
					nameOf(a) < nameOf(b) ? -1 : 1,
				);
	return { existingSha, rows };
}

export async function commitFileOnBranch(
	mainPath: string,
	file: string,
	baseRef: string,
	branch: string,
	messages: { add: string; update: string },
	identity: CommitIdentity | null = null,
): Promise<{ kind: "same" } | { kind: "committed"; sha: string }> {
	const ignore = await git(["check-ignore", "-q", "--", file], mainPath);
	if (ignore.code !== 0 && ignore.code !== 1)
		throw new Error(`git check-ignore failed: ${ignore.stderr.trim()}`);
	if (ignore.code === 0) return { kind: "same" };
	// The main checkout's root can hold a turn-planted symlink in place of `file`
	// (an interview owns it in a sticky project dir), so the root board reads it
	// confined: no symlink followed, regular files only, capped. The raw bytes go
	// through stdin, so no planted filter driver runs and no path is reopened.
	const content = readBelow(mainPath, path.join(mainPath, file), 1024 * 1024);
	if (content === null) return { kind: "same" };
	const hash = await git(
		["hash-object", "-w", "--stdin"],
		mainPath,
		undefined,
		undefined,
		undefined,
		content.toString("utf8"),
	);
	if (hash.code !== 0)
		throw new Error(`git hash-object failed: ${hash.stderr.trim()}`);
	const blob = hash.stdout.trim();
	const parent = await git(
		["rev-parse", "--verify", `${baseRef}^{commit}`],
		mainPath,
	);
	if (parent.code !== 0)
		throw new Error(`cannot resolve ${baseRef}: ${parent.stderr.trim()}`);
	const baseTree = await git(
		["rev-parse", "--verify", `${baseRef}^{tree}`],
		mainPath,
	);
	if (baseTree.code !== 0)
		throw new Error(
			`cannot read the tree of ${baseRef}: ${baseTree.stderr.trim()}`,
		);
	const ls = await git(["ls-tree", "-z", baseTree.stdout.trim()], mainPath);
	if (ls.code !== 0) throw new Error(`git ls-tree failed: ${ls.stderr.trim()}`);
	const { existingSha, rows } = rowsWithFile(ls.stdout, file, blob);
	if (existingSha === blob) return { kind: "same" };
	const tree = await git(
		["mktree", "-z"],
		mainPath,
		undefined,
		undefined,
		undefined,
		`${rows.join("\0")}\0`,
	);
	if (tree.code !== 0)
		throw new Error(`git mktree failed: ${tree.stderr.trim()}`);
	const commit = await git(
		[
			...identityArgs(identity),
			"commit-tree",
			tree.stdout.trim(),
			"-p",
			parent.stdout.trim(),
			"-m",
			existingSha !== null ? messages.update : messages.add,
		],
		mainPath,
	);
	if (commit.code !== 0)
		throw new Error(`git commit-tree failed: ${commit.stderr.trim()}`);
	const sha = commit.stdout.trim();
	// OTTR-1571: the card branch's reflog path sits in the turn-owned
	// refs/heads/ott; a turn-planted symlink there would receive this write's
	// reflog append at any path root can write. Fail the write closed before
	// git runs.
	const reflogErr = ensureReflogPathsSafe(mainPath, [
		`.git/logs/refs/heads/${branch}`,
	]);
	if (reflogErr !== null) throw new Error(reflogErr);
	const ref = await git(
		// --no-deref (OTTR-1545): the card branch sits in the turn-owned .git/refs/heads/ott.
		["update-ref", "--no-deref", `refs/heads/${branch}`, sha],
		mainPath,
	);
	if (ref.code !== 0)
		throw new Error(`git update-ref failed: ${ref.stderr.trim()}`);
	return { kind: "committed", sha };
}

/**
 * OTTR-1365, the rules interview on a non-PR project: the turn saves `file` and never
 * commits, so the board lands it on the target itself. `target` is the board target as-is:
 * - `origin/<b>`: the main checkout must have `<b>` checked out at exactly `origin/<b>`;
 *   the commit is built on `refs/remotes/origin/<b>`.
 * - a bare `<b>` (a local-only target with no origin branch): the main checkout must have
 *   `<b>` checked out; the commit is built on the current `refs/heads/<b>`.
 * commitFileOnBranch builds the commit (on `cardBranch`), then local `<b>` moves to it with
 * the expected old value, and the file's index entry follows HEAD, so the checkout reads
 * clean. An empty target or any other state throws with the reason and moves nothing.
 * "same" when the file is ignored (local-only), missing, or unchanged. Ref writes and
 * the index reset run on the live-refs stub, like resetBranchTo.
 */
export async function landFileOnTarget(
	mainPath: string,
	file: string,
	target: string,
	cardBranch: string,
	messages: { add: string; update: string },
	identity: CommitIdentity | null = null,
): Promise<{ kind: "same" } | { kind: "landed"; sha: string; old: string }> {
	const { tracked, branch } = parseTarget(target);
	const s = await openGitStub(mainPath, true);
	if (!("run" in s))
		throw new Error(`cannot open the main checkout: ${s.stderr.trim()}`);
	try {
		const old = await targetTip(s, branch, tracked);
		const built = await commitFileOnBranch(
			mainPath,
			file,
			// The base is the sha targetTip verified (equal to origin/<b> when tracked),
			// never a second read of the turn-writable tracking ref, and the guarded move
			// below fails rather than drop a commit that lands on <b> in between.
			old,
			cardBranch,
			messages,
			identity,
		);
		if (built.kind === "same") return built;
		const moved = await s.run([
			"update-ref",
			`refs/heads/${branch}`,
			built.sha,
			old,
		]);
		if (moved.code !== 0)
			throw new Error(`git update-ref failed: ${moved.stderr.trim()}`);
		const reset = await s.run(["reset", "-q", "--", file], {
			writesIndex: true,
		});
		if (reset.code !== 0)
			throw new Error(
				`${branch} moved to ${built.sha.slice(0, 7)}, but the index reset of ${file} failed: ${reset.stderr.trim()}`,
			);
		return { kind: "landed", sha: built.sha, old };
	} finally {
		s.close();
	}
}

/** The board target as-is (`origin/<b>` or a bare `<b>`); throws on an empty branch. */
function parseTarget(target: string): { tracked: boolean; branch: string } {
	const tracked = target.startsWith("origin/");
	const branch = tracked ? target.slice("origin/".length) : target;
	if (branch === "") throw new Error("the board has no target branch");
	return { tracked, branch };
}

/**
 * The tip of local `branch`, read on the live-refs stub: the main checkout must have it
 * checked out, and a tracked target must sit exactly at `origin/<branch>`. Throws the reason.
 */
async function targetTip(
	s: GitStub,
	branch: string,
	tracked: boolean,
): Promise<string> {
	const head = await s.run(["symbolic-ref", "--quiet", "HEAD"]);
	if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`)
		throw new Error(
			`the main checkout does not have ${branch} checked out (HEAD is ${head.stdout.trim() || "detached"})`,
		);
	const refs = [`refs/heads/${branch}`];
	if (tracked) refs.push(`refs/remotes/origin/${branch}`);
	const [old = null, origin = null] = await Promise.all(
		refs.map(async (ref) => {
			const r = await s.run([
				"rev-parse",
				"--verify",
				"--quiet",
				`${ref}^{commit}`,
			]);
			return r.code === 0 ? r.stdout.trim() : null;
		}),
	);
	if (old === null)
		throw new Error(`local ${branch} has no commit to build on`);
	if (tracked && old !== origin)
		throw new Error(
			`local ${branch} (${old.slice(0, 7)}) is not origin/${branch} (${origin?.slice(0, 7) ?? "missing"})`,
		);
	return old;
}

/** One plain path segment: no separator, no NUL, not `.` or `..`. */
function isPlainSegment(name: string): boolean {
	return name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

/**
 * OTTR-1488 (docs/specs/mutation-cache.md, "Git snapshot"): the board commits `files` at
 * `<dir>/<name>` straight onto the target, with the same target, HEAD and origin checks as
 * landFileOnTarget. The commit is built with plumbing on a temporary index over the base
 * (`origin/<b>` when tracked, else the local tip read), so the other entries of the base tree
 * stay. Local `<b>` then moves with the expected old value, and only `dir` of the main
 * checkout follows it, so the checkout reads clean. No card branch ref is written.
 * "same" when `files` is empty or the tree does not change. Bad input or state throws.
 */
export async function landFilesOnTarget(
	mainPath: string,
	dir: string,
	files: readonly { name: string; content: Buffer }[],
	target: string,
	message: string,
	identity: CommitIdentity | null = null,
): Promise<{ kind: "same" } | { kind: "landed"; sha: string; old: string }> {
	if (!isPlainSegment(dir)) throw new Error(`bad snapshot dir: ${dir}`);
	for (const f of files)
		if (!isPlainSegment(f.name))
			throw new Error(`bad snapshot file: ${f.name}`);
	const { tracked, branch } = parseTarget(target);
	if (files.length === 0) return { kind: "same" };
	const s = await openGitStub(mainPath, true);
	if (!("run" in s))
		throw new Error(`cannot open the main checkout: ${s.stderr.trim()}`);
	try {
		const old = await targetTip(s, branch, tracked);
		// The base is the sha targetTip verified (equal to origin/<b> when tracked):
		// refs/remotes stays turn-writable, so a second read of it could build on an
		// unreviewed commit. The guarded move below fails rather than drop a commit
		// that lands on <b> in between.
		const base = old;
		const baseTree = await git(
			["rev-parse", "--verify", `${base}^{tree}`],
			mainPath,
		);
		if (baseTree.code !== 0)
			throw new Error(
				`cannot read the tree of ${base}: ${baseTree.stderr.trim()}`,
			);
		// A temporary index in the stub dir (a tmpdir mkdtemp that close() deletes):
		// the main checkout's index stays untouched until the checkout below.
		const indexed = (args: string[]) =>
			git(args, mainPath, undefined, undefined, {
				GIT_INDEX_FILE: path.join(s.dir, "snapshot-index"),
			});
		const read = await indexed(["read-tree", baseTree.stdout.trim()]);
		if (read.code !== 0)
			throw new Error(`git read-tree failed: ${read.stderr.trim()}`);
		for (const f of files) {
			const hash = await git(
				["hash-object", "-w", "--stdin"],
				mainPath,
				undefined,
				undefined,
				undefined,
				f.content.toString("utf8"),
			);
			if (hash.code !== 0)
				throw new Error(`git hash-object failed: ${hash.stderr.trim()}`);
			const add = await indexed([
				"update-index",
				"--add",
				"--cacheinfo",
				`100644,${hash.stdout.trim()},${dir}/${f.name}`,
			]);
			if (add.code !== 0)
				throw new Error(`git update-index failed: ${add.stderr.trim()}`);
		}
		const tree = await indexed(["write-tree"]);
		if (tree.code !== 0)
			throw new Error(`git write-tree failed: ${tree.stderr.trim()}`);
		if (tree.stdout.trim() === baseTree.stdout.trim()) return { kind: "same" };
		const parent = await git(
			["rev-parse", "--verify", `${base}^{commit}`],
			mainPath,
		);
		if (parent.code !== 0)
			throw new Error(`cannot resolve ${base}: ${parent.stderr.trim()}`);
		const commit = await git(
			[
				...identityArgs(identity),
				"commit-tree",
				tree.stdout.trim(),
				"-p",
				parent.stdout.trim(),
				"-m",
				message,
			],
			mainPath,
		);
		if (commit.code !== 0)
			throw new Error(`git commit-tree failed: ${commit.stderr.trim()}`);
		const sha = commit.stdout.trim();
		const moved = await s.run(["update-ref", `refs/heads/${branch}`, sha, old]);
		if (moved.code !== 0)
			throw new Error(`git update-ref failed: ${moved.stderr.trim()}`);
		const sync = await s.run(["checkout", sha, "--", dir], {
			writesIndex: true,
		});
		if (sync.code !== 0)
			throw new Error(
				`${branch} moved to ${sha.slice(0, 7)}, but the checkout of ${dir} failed: ${sync.stderr.trim()}`,
			);
		return { kind: "landed", sha, old };
	} finally {
		s.close();
	}
}

/** The unified diff from one commit to the working tree, through one sealed call; null when
 * git fails. `diffText` and `diffTextFrom` share it. */
async function sealedDiffText(
	worktreePath: string,
	from: string,
): Promise<string | null> {
	const r = await sealedGit(
		["diff", "--ignore-submodules=dirty", from, "--"],
		worktreePath,
	);
	if (r.code !== 0) return null;
	let text = r.stdout;
	// Plain git marks a dirty submodule's new commit line `-dirty`; the sealed diff cannot see it.
	// ponytail: matches the header by its unquoted path; a C-quoted submodule path gets a second section.
	for (const rel of await dirtySubmodules(worktreePath).catch(() => [])) {
		const head = `diff --git a/${rel} b/${rel}\n`;
		const at = text.indexOf(head);
		if (at >= 0) {
			const next = text.indexOf("\ndiff --git ", at);
			const end = next < 0 ? text.length : next + 1;
			text =
				text.slice(0, at) +
				text
					.slice(at, end)
					.replace(/^\+Subproject commit [0-9a-f]+$/m, "$&-dirty") +
				text.slice(end);
			continue;
		}
		const sha = (
			await git(["rev-parse", "HEAD"], path.join(worktreePath, rel))
		).stdout.trim();
		text += `${head}--- a/${rel}\n+++ b/${rel}\n@@ -1 +1 @@\n-Subproject commit ${sha}\n+Subproject commit ${sha}-dirty\n`;
	}
	return text;
}

/** The branch's unified diff (same base as diffStat), or null when git fails. */
export async function diffText(
	worktreePath: string,
	base: string,
	target: string,
): Promise<string | null> {
	const from = await diffFrom(worktreePath, base, target);
	return sealedDiffText(worktreePath, from);
}

/** The unified diff from one explicit commit to the working tree, or null when git fails.
 * No merge-base step: the caller names the range (OTTR-1601: the work check's re-check reads
 * exactly workCheckHead..HEAD; OTTR-1637 guards when that range is still the card's own work). */
export async function diffTextFrom(
	worktreePath: string,
	from: string,
): Promise<string | null> {
	return sealedDiffText(worktreePath, from);
}

/** OTTR-1637: true when the range `from`..HEAD still holds only the branch's own commits —
 * `from` is an ancestor of HEAD (no history rewrite) and the merge-base with `target` is
 * the one `from` was checked against (no rebase or merge pulled the target's new commits
 * into the range). False on every git fault too: the caller then re-checks on the full
 * branch diff, which the target merge-base keeps to the branch's own work. */
export async function sinceDiffOwnWork(
	worktreePath: string,
	from: string,
	target: string,
): Promise<boolean> {
	try {
		const anc = await git(
			["merge-base", "--is-ancestor", from, "HEAD"],
			worktreePath,
		);
		if (anc.code !== 0) return false;
		const now = await git(["merge-base", target, "HEAD"], worktreePath);
		const checked = await git(["merge-base", target, from], worktreePath);
		return (
			now.code === 0 &&
			checked.code === 0 &&
			now.stdout.trim() === checked.stdout.trim()
		);
	} catch {
		return false;
	}
}

/** One file's content at a ref (`git show <ref>:<path>`), or null when the path is not in
 * that tree or git fails. Paths that leave the tree (absolute, "..", backslashes) read as
 * missing: the work-check citation gate reads blocker citations only (OTTR-1415). */
export async function showFile(
	worktreePath: string,
	ref: string,
	path: string,
): Promise<string | null> {
	const rel = path.replaceAll("\\", "/");
	if (rel === "" || rel.startsWith("/") || rel.split("/").includes(".."))
		return null;
	try {
		const r = await git(["show", `${ref}:${rel}`], worktreePath);
		return r.code === 0 ? r.stdout : null;
	} catch {
		return null;
	}
}

/** Progress increment: commits on the integration target. Null when it cannot be counted (no target, unknown ref, git failure). */
export async function targetCommits(
	mainPath: string,
	target: string | null,
): Promise<number | null> {
	if (target === null) return null;
	try {
		const r = await git(["rev-list", "--count", target], mainPath);
		const n = Number(r.stdout.trim());
		return r.code === 0 && Number.isInteger(n) && n >= 0 ? n : null;
	} catch {
		return null; // git spawn failed: no count
	}
}

/** One `sha subject` line per commit on the target since `from`, oldest first, capped at the
 * newest 200. [] when the range is empty or git fails: the review check treats it as no data,
 * never as proof that main already fixed a finding. */
export async function commitSubjects(
	mainPath: string,
	from: string,
	target: string,
): Promise<string[]> {
	try {
		const r = await git(
			["log", "--format=%h %s", "-n", "200", `${from}..${target}`],
			mainPath,
		);
		if (r.code !== 0) return [];
		return r.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "");
	} catch {
		return [];
	}
}

/** One commit's guard metadata: short sha, subject, committer time (ms) and files. */
export interface CommitMeta {
	sha: string;
	subject: string;
	time: number;
	files: string[];
}

/**
 * OTTR-763: per-commit metadata for the cross-project checkout guard: the committer
 * time attributes a change to the turn window that holds it, and the file list carries
 * the AGENTS.md sync rule's provisioned-copy exemption. A failed git read answers
 * empty and never throws, like commitSubjects: the guard proves only what it read.
 */
export async function commitMeta(
	mainPath: string,
	from: string,
	target: string,
): Promise<CommitMeta[]> {
	try {
		const r = await git(
			[
				"log",
				"--format=%x1e%h%x1f%cI%x1f%s",
				"--name-only",
				"--no-renames",
				"-n",
				"200",
				`${from}..${target}`,
			],
			mainPath,
		);
		if (r.code !== 0) return [];
		const out: CommitMeta[] = [];
		for (const record of r.stdout.split("\x1e")) {
			const nl = record.indexOf("\n");
			const head = nl === -1 ? record : record.slice(0, nl);
			const [sha, iso, subject] = head.split("\x1f");
			if (sha === undefined || iso === undefined || subject === undefined)
				continue;
			const time = new Date(iso.trim()).getTime();
			if (!Number.isFinite(time)) continue;
			const files = (nl === -1 ? "" : record.slice(nl + 1))
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l !== "");
			out.push({ sha: sha.trim(), subject: subject.trim(), time, files });
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * OTTR-708: a main checkout's HEAD sha and porcelain status (including untracked files), the
 * input of the cross-project checkout guard. A missing directory or a failed git read never
 * throws: head reads null and the status empty, and the caller skips the project then.
 */
export async function checkoutState(
	mainPath: string,
): Promise<{ head: string | null; status: string }> {
	let head: string | null = null;
	try {
		const h = await git(["rev-parse", "HEAD"], mainPath);
		if (h.code === 0) head = h.stdout.trim();
	} catch {
		// The checkout is missing or not a git repository: head stays null.
	}
	let status = "";
	try {
		const s = await sealedGit(
			[
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignore-submodules=dirty",
			],
			mainPath,
		);
		if (s.code === 0) status = s.stdout;
	} catch {
		// The checkout is missing: the status stays empty.
	}
	return { head, status };
}

/**
 * Moves every non-ignored untracked file in the worktree into `quarantineDir`, preserving repo-relative
 * paths; returns the moved paths (repo-relative, forward slashes) and the refused names verbatim, as
 * the entries sit on disk. Ignored files and tracked files stay
 * untouched. An entry whose name the confine walk refuses (a backslash in the
 * name, like a Windows path an agent wrote on Linux; OTTR-890) is skipped, kept in the worktree, and
 * reported in `refused` — one bad name must not fail the whole batch. Empty `moved` when there is
 * nothing to move. Throws when git fails. No symlink below the worktree or below `dataRoot` is
 * followed: an untracked symlink moves as a link, and a symlinked parent on either side throws
 * ("refusing ...").
 */
export async function quarantineUntracked(
	worktreePath: string,
	quarantineDir: string,
	dataRoot: string,
): Promise<{ moved: string[]; refused: string[] }> {
	const r = await git(
		["ls-files", "-z", "--others", "--exclude-standard"],
		worktreePath,
	);
	if (r.code !== 0) throw new Error(r.stderr || "git ls-files failed");
	const moved: string[] = [];
	const refused: string[] = [];
	for (const rel of r.stdout.split("\0")) {
		if (rel === "") continue;
		try {
			moveBelow(
				{
					anchor: trustedAnchor(worktreePath),
					file: path.join(worktreePath, rel),
				},
				{ anchor: dataRoot, file: path.join(quarantineDir, rel) },
			);
		} catch (err) {
			// OTTR-890: entryName refuses the name; skip the entry, keep the rest moving.
			if (
				!(err instanceof Error) ||
				!err.message.startsWith("invalid entry name")
			)
				throw err;
			// Verbatim: the caller's log must name the file as it sits on disk, so the
			// agent or user can remove exactly that name.
			refused.push(rel);
			continue;
		}
		moved.push(rel.replaceAll("\\", "/"));
	}
	return { moved, refused };
}

/**
 * Saves every file a done worktree leaves behind into `saveDir`: untracked files MOVE
 * (repo-relative paths preserved, symlinks move as links), tracked files with staged or
 * unstaged content changes COPY their current content (a symlink entry copies as a link).
 * A regular file larger than `maxBytes` is not saved and its repo-relative path lands in
 * `tooLarge`. A path that vanishes between status and save is skipped. A missing worktree
 * directory (a merged card keeps its worktree path after the directory is gone) saves
 * nothing. An untracked entry that is not a regular file (a nested repository, which git
 * lists as `dir/`) moves whole when it can and lands in `failed` with a reason when it
 * cannot (a directory cannot cross a mount point); a tracked gitlink (a submodule) is
 * skipped — the submodule pins its own content. Either way the save continues, so
 * entries after them are still saved. Returns
 * { moved, copied, tooLarge, failed } (repo-relative, forward slashes). Throws when git
 * fails; a symlinked parent on either side throws from the confine helpers.
 */
export async function saveDoneFiles(
	worktreePath: string,
	saveDir: string,
	dataRoot: string,
	maxBytes: number,
): Promise<{
	moved: string[];
	copied: string[];
	tooLarge: string[];
	failed: { path: string; reason: string }[];
}> {
	const moved: string[] = [];
	const copied: string[] = [];
	const tooLarge: string[] = [];
	const failed: { path: string; reason: string }[] = [];
	const fwd = (rel: string): string => rel.replaceAll("\\", "/");
	const reason = (err: unknown): string =>
		err instanceof Error ? err.message : String(err);
	if (!existsSync(worktreePath))
		return { moved: [], copied: [], tooLarge: [], failed: [] };
	const anchor = trustedAnchor(worktreePath);

	// Untracked files move; a symlink entry moves as a link, so readBelow's refusals are
	// expected and acted on instead of thrown.
	const r = await git(
		["ls-files", "-z", "--others", "--exclude-standard"],
		worktreePath,
	);
	if (r.code !== 0) throw new Error(r.stderr || "git ls-files failed");
	for (const rel of r.stdout.split("\0")) {
		if (rel === "") continue;
		let bytes: Buffer | null;
		let moveAsIs = false;
		try {
			bytes = readBelow(anchor, path.join(worktreePath, rel), maxBytes);
		} catch (err) {
			const msg = String((err as Error)?.message ?? err);
			if (msg.endsWith(`: larger than ${maxBytes} bytes`)) {
				tooLarge.push(fwd(rel));
				continue;
			}
			if (msg.endsWith(": a symlink") || msg.endsWith(": not a regular file")) {
				// A symlink moves as a link; a nested repository moves whole.
				moveAsIs = true;
				bytes = null;
			} else throw err;
		}
		if (bytes === null && !moveAsIs) continue; // vanished between listing and reading
		try {
			moveBelow(
				{ anchor, file: path.join(worktreePath, rel) },
				{ anchor: dataRoot, file: path.join(saveDir, rel) },
			);
			moved.push(fwd(rel));
		} catch (err) {
			// A directory entry cannot cross a mount point (EXDEV's copy refuses
			// non-regular entries): skip it, keep saving the rest, and name it.
			failed.push({ path: fwd(rel), reason: reason(err) });
		}
	}

	// Tracked files with content changes copy; they stay in the worktree until it goes away.
	// sealedGit: a work turn can plant a filter.<d>.clean that plain git runs here (the
	// regression tests plant one, with HEAD resolving and on an unborn branch). Like the
	// other sealed status callers, --ignore-submodules=dirty keeps git out of a submodule's
	// planted gitdir; a dirty gitlink row still arrives and the read below skips it.
	const s = await sealedGit(
		[
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=no",
			"--ignore-submodules=dirty",
		],
		worktreePath,
	);
	if (s.code !== 0) throw new Error(s.stderr || "git status failed");
	const tokens = s.stdout.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined || token === "") continue;
		const rel = token.slice(3);
		const xy = token.slice(0, 2);
		// A staged rename row is "R <new>\0<old>": consume the old path, never save it.
		if (xy[0] === "R") i++;
		if (!/[AMTURC]/.test(xy)) continue;
		try {
			const bytes = readBelow(anchor, path.join(worktreePath, rel), maxBytes);
			if (bytes === null) continue;
			writeBelow(dataRoot, path.join(saveDir, rel), bytes, "truncate");
			copied.push(fwd(rel));
		} catch (err) {
			const msg = String((err as Error)?.message ?? err);
			if (msg.endsWith(`: larger than ${maxBytes} bytes`)) {
				tooLarge.push(fwd(rel));
				continue;
			}
			if (msg.endsWith(": not a regular file")) continue; // a gitlink (submodule)
			if (!msg.endsWith(": a symlink")) throw err;
			copyBelow(
				{ anchor, file: path.join(worktreePath, rel) },
				{ anchor: dataRoot, file: path.join(saveDir, rel) },
				worktreePath,
			);
			copied.push(fwd(rel));
		}
	}
	return { moved, copied, tooLarge, failed };
}

/**
 * Repo-relative paths git tracks under `rel` (the index, not the working tree); forward slashes.
 * [] when git fails: a caller that cannot tell a committed file from a fresh one fails open.
 */
export async function trackedFiles(
	worktreePath: string,
	rel: string,
): Promise<string[]> {
	const r = await git(["ls-files", "-z", "--", rel], worktreePath);
	if (r.code !== 0) return [];
	return r.stdout.split("\0").filter((line) => line !== "");
}

/** Validates a {path: choice} body against the kept list; unknown paths error, absent paths default to "move". */
export function parseKeptChoices(
	raw: unknown,
	kept: readonly string[],
): { choices: Record<string, KeptChoice> } | { error: string } {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			error:
				"choices must be an object of file path -> move, ignore, or delete",
		};
	}
	const choices: Record<string, KeptChoice> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!kept.includes(key)) return { error: `unknown kept file: ${key}` };
		if (value !== "move" && value !== "ignore" && value !== "delete") {
			return { error: `choice for ${key} must be move, ignore, or delete` };
		}
		choices[key] = value;
	}
	for (const f of kept) choices[f] ??= "move";
	return { choices };
}

/** Splits kept files per choice; the first "move" whose path already exists in the main checkout is the conflict. */
export function planKeptFinish(
	files: readonly string[],
	choices: Record<string, KeptChoice>,
	existsInMain: (rel: string) => boolean,
):
	| { moves: string[]; ignores: string[]; deletes: string[] }
	| { conflict: string } {
	const moves: string[] = [];
	const ignores: string[] = [];
	const deletes: string[] = [];
	for (const f of files) {
		const choice = choices[f] ?? "move";
		if (choice === "move") {
			if (existsInMain(f)) return { conflict: f };
			moves.push(f);
		} else if (choice === "ignore") ignores.push(f);
		else deletes.push(f);
	}
	return { moves, ignores, deletes };
}

/** Appends /<rel> to the main checkout's .git/info/exclude unless git already ignores the path there. */
export async function ignoreInMain(
	mainPath: string,
	rel: string,
): Promise<void> {
	const ci = await git(["check-ignore", "-q", "--", rel], mainPath);
	if (ci.code === 0) return;
	if (ci.code > 1)
		throw new Error(`git check-ignore failed for ${rel}: ${ci.stderr.trim()}`);
	const exclude = await excludeFile(mainPath);
	appendLineBelow(
		exclude.anchor,
		exclude.file,
		`/${rel.replaceAll("\\", "/")}`,
	);
}

function isBelow(root: string, p: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(p));
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(rel)
	);
}

/**
 * The trusted anchor for server writes into a worktree: the main checkout when the worktree
 * lies below it (the tracker's .worktrees/<id>), so a symlink planted at .worktrees is caught;
 * widened to the OMP_TRACKER_ROOTS mount that holds it (trustedAnchor).
 */
export function worktreeAnchor(mainPath: string, worktreePath: string): string {
	return trustedAnchor(
		isBelow(mainPath, worktreePath)
			? mainPath
			: path.dirname(path.resolve(worktreePath)),
	);
}

/** The main checkout's git dir. A worker can point .git at any git dir, so one outside the checkout is refused. */
export async function gitCommonDir(mainPath: string): Promise<string> {
	const common = await git(["rev-parse", "--git-common-dir"], mainPath);
	if (common.code !== 0)
		throw new Error(
			`git rev-parse --git-common-dir failed: ${common.stderr.trim()}`,
		);
	const dir = path.resolve(mainPath, common.stdout.trim());
	if (!isBelow(mainPath, dir))
		throw new Error(`refusing ${dir}: the git dir is outside ${mainPath}`);
	return dir;
}

/**
 * The main checkout's .git/info/exclude; no anchor would keep an append to a git dir outside
 * the checkout on the shared volume.
 */
async function excludeFile(
	mainPath: string,
): Promise<{ anchor: string; file: string }> {
	return {
		anchor: trustedAnchor(mainPath),
		file: path.join(await gitCommonDir(mainPath), "info", "exclude"),
	};
}

/**
 * Run before every board `git worktree` command. A worker can write the main checkout's
 * .git/worktrees, and git (2.47) recurses through a symlinked admin entry when it deletes
 * one, emptying the link's target as root. So symlinked entries (and a symlinked worktrees
 * dir) are removed here, never their targets, and the board never runs a global
 * `git worktree prune`: it drops only `worktreePath`'s own admin entry, when given.
 */
async function guardAdminEntries(
	mainPath: string,
	worktreePath: string | null,
): Promise<void> {
	const anchor = trustedAnchor(mainPath);
	const dir = path.join(await gitCommonDir(mainPath), "worktrees");
	const st = lstatSync(dir, { throwIfNoEntry: false });
	if (!st) return;
	if (!st.isDirectory()) return removeBelow(anchor, dir);
	for (const name of readdirSync(dir))
		if (
			lstatSync(path.join(dir, name), {
				throwIfNoEntry: false,
			})?.isSymbolicLink()
		)
			removeBelow(anchor, path.join(dir, name));
	if (!worktreePath) return;
	// ponytail: git names the entry after the checkout's basename and appends a digit on a
	// clash; a clashed entry stays registered (add then fails loudly). Match every entry's
	// gitdir file if that ever happens.
	const entry = path.join(dir, path.basename(worktreePath));
	// Like git's prune, a locked entry stays: its lock protects the index (add then fails loudly).
	if (lstatSync(path.join(entry, "locked"), { throwIfNoEntry: false })) return;
	if (!liveAdminEntry(entry)) removeBelow(anchor, entry);
}

/**
 * True when the admin entry's gitdir file names a checkout that still exists: a same-named
 * worktree elsewhere, never this card's stale one. O_NONBLOCK: a planted FIFO cannot hang
 * the board, and O_NOFOLLOW reads no planted link; the read is bounded, never whole.
 */
function liveAdminEntry(entry: string): boolean {
	const named = adminEntryGitdir(entry);
	return named !== null && existsSync(named);
}

/** The checkout path an admin entry's gitdir file names, trimmed, or null when unreadable:
 * no file (git itself prunes such an entry), a planted link or FIFO (the bounded
 * O_NOFOLLOW, O_NONBLOCK read refuses both), or content over the 4096-byte cap. */
function adminEntryGitdir(entry: string): string | null {
	try {
		const named = readRegularNoFollow(
			path.join(entry, "gitdir"),
			GIT_LINK_MAX_BYTES,
		)
			.toString("utf8")
			.trim();
		return named === "" ? null : named;
	} catch {
		return null; // no readable gitdir file: git itself prunes such an entry
	}
}

/** The error when another checkout already holds the admin entry name the board derives
 * from the worktree's basename (OTTR-1602), or null. git would register this add's entry
 * as `<name>1`; the anchored writers then refuse the pointer chain and the rollback
 * deletes the card branch. Checked before any write, so a clash fails without creating
 * the branch, and the error names the other checkout. */
async function adminEntryClash(o: {
	mainPath: string;
	worktreePath: string;
}): Promise<string | null> {
	const dir = path.join(await gitCommonDir(o.mainPath), "worktrees");
	const entry = path.join(dir, path.basename(o.worktreePath));
	if (!statSync(entry, { throwIfNoEntry: false })?.isDirectory()) return null;
	const named = adminEntryGitdir(entry);
	if (named === null) return null;
	const other = path.dirname(named);
	const same = (() => {
		try {
			return realpathSync(other) === realpathSync(o.worktreePath);
		} catch {
			return path.resolve(other) === path.resolve(o.worktreePath);
		}
	})();
	if (same) return null;
	return `git worktree add failed: the admin entry name '${path.basename(o.worktreePath)}' is already taken by the worktree at '${other}'; refused`;
}

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	fstatSync,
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
	type Stats,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { holdLock } from "./layerLeaseLock.ts";
import { describeFinding, inspectMainCheckout } from "./mainCheckout.ts";
import { fdsUnder } from "./test/fdProbe.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import {
	applyTurnGitEnv,
	applyTurnHomeEnv,
	assertProjectSegment,
	bootDataRoots,
	bootTurnIsolation,
	chownTree,
	chownTreeFd,
	closeProjectDir,
	copyAgentLayer,
	dataRoot,
	ensureForkCapacity,
	ensureLayerCopy,
	ensureNoAutoPackRefs,
	ensureProjectIdentity,
	ensureTurnStoreAccess,
	ensureWorktreesParent,
	fixLayoutOwners,
	isolationEnabled,
	type LinkCopyBudget,
	layoutOwnerDrift,
	layoutRole,
	MAIN_PROTECTED_MARKER,
	MAIN_PROTECTED_MARKER_VERSION,
	mainProtectedMarkerVersion,
	newLayerToken,
	openPinned,
	prepareLocalRunOwnership,
	prepareRunOwnership,
	prepareRunWorkspace,
	prepareTurnHome,
	projectTurnUid,
	protectMainCheckout,
	releaseLayerCopyUse,
	replaceLinkedEntry,
	resolvePinnedLayer,
	retargetCacheLinks,
	runDaemonDir,
	runDataRoots,
	STORE_MOUNT_BLOCKED,
	servedProjects,
	type TurnHome,
	type TurnIdentity,
	uidCollisionNote,
	unpackPackedRefs,
	workspaceRoot,
} from "./turnUid.ts";
import { gitAnchor, openGitStub } from "./worktree.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
// chown and uid-drop need root; the pure property and env tests run everywhere.
const rootTest = isRoot ? test : test.skip;
const linuxTest = process.platform === "linux" ? test : test.skip;

const dirs: string[] = [];
const readOnlyRuntimeDirs: string[] = [];
afterAll(() => {
	for (const d of readOnlyRuntimeDirs) chmodSync(d, 0o700);
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function freshDir(prefix: string, crossUid = false): string {
	const d = crossUid
		? uidFixtureDir(`ottr-turnuid-${prefix}-`)
		: mkdtempSync(join(tmpdir(), `ottr-turnuid-${prefix}-`));
	dirs.push(d);
	return d;
}

/** A real turn home under a fresh homes root. crossUid moves the homes root
 * to the world-traversable /tmp fixture: a root run drops the private-home
 * setup child to the turn uid, and that child must traverse the ancestors of
 * the home and of the layer copy (mkdtemp dirs under the suite TMPDIR are
 * root-only). The child writes only inside the uid-owned home and copy. */
function freshTurnHome(project: string, crossUid = false): TurnHome {
	return prepareTurnHome(
		freshDir("homes", crossUid),
		project,
		projectTurnUid(project),
	);
}

/** A turn home this uid can create and chown, so the layer tests run on
 * every gate: chown-to-self needs no privilege. */
function selfTurnHome(project: string): TurnHome {
	return prepareTurnHome(freshDir("homes"), project, selfIds());
}

/**
 * The current uid/gid as a TurnIdentity: chown-to-self needs no privilege, so
 * the prune tests below run on every gate. The prune's decisions never read
 * the ids; they only ride the copy calls' chowns.
 */
function selfIds(): TurnIdentity {
	return {
		uid: typeof process.getuid === "function" ? process.getuid() : 0,
		gid: typeof process.getgid === "function" ? process.getgid() : 0,
	};
}

describe("projectTurnUid", () => {
	test("is deterministic, in range, and gid-equals-uid", () => {
		for (const name of ["ottr", "agent-data", "a", "project with spaces"]) {
			const a = projectTurnUid(name);
			const b = projectTurnUid(name);
			expect(b).toEqual(a);
			expect(a.uid).toBeGreaterThanOrEqual(65536);
			expect(a.uid).toBeLessThan(65536 + (1 << 24));
			expect(a.gid).toBe(a.uid);
		}
	});

	test("fixed distinct names get distinct uids", () => {
		const names = ["ottr", "agent-data", "alate", "clipshelf", "hindsight"];
		const uids = names.map((n) => projectTurnUid(n).uid);
		expect(new Set(uids).size).toBe(names.length);
	});

	test("property: in range and deterministic for arbitrary names", async () => {
		const nameArb = fc
			.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-._"), {
				minLength: 1,
				maxLength: 64,
			})
			.map((chars) => chars.join(""));
		await fc.assert(
			fc.property(nameArb, (name) => {
				const a = projectTurnUid(name);
				const b = projectTurnUid(name);
				return (
					a.uid === b.uid &&
					a.gid === a.uid &&
					a.uid >= 65536 &&
					a.uid < 65536 + (1 << 24)
				);
			}),
			{ numRuns: 200 },
		);
	});
});

describe("uidCollisionNote", () => {
	test("first claim is silent, a second name on the uid gets a note", () => {
		const ids = projectTurnUid("collision-proj-a");
		const other: typeof ids = { uid: ids.uid, gid: ids.uid };
		expect(uidCollisionNote("collision-proj-a", ids)).toBeNull();
		expect(uidCollisionNote("collision-proj-a", ids)).toBeNull();
		const note = uidCollisionNote("collision-proj-b", other);
		expect(note).toContain("collision-proj-a");
		expect(note).toContain("collision-proj-b");
	});
});

describe("assertProjectSegment", () => {
	test("rejects traversal, separators, empties and field breaks", () => {
		for (const bad of [
			"",
			".",
			"..",
			"a/b",
			"../x",
			"/abs",
			"a\\b",
			"a\0b",
			"a\nb",
			"a\rb",
			"a:b",
		])
			expect(() => assertProjectSegment(bad)).toThrow();
		assertProjectSegment("ottr");
		assertProjectSegment("my-project.v2");
	});
});

describe("resolvePinnedLayer", () => {
	const workerHome = "/fake-home";
	test("null for a non-layer HOME", () => {
		expect(resolvePinnedLayer(workerHome, undefined)).toBeNull();
		expect(resolvePinnedLayer(workerHome, "/root")).toBeNull();
		expect(resolvePinnedLayer(workerHome, "/root/.alate/layers")).toBeNull();
	});
	test("escapes and missing layers refuse or throw", () => {
		expect(
			resolvePinnedLayer(workerHome, "/fake-home/.alate/layers/../escape"),
		).toBeNull();
		expect(() =>
			resolvePinnedLayer(workerHome, "/fake-home/.alate/layers/gone"),
		).toThrow(/vanished/);
	});
});

describe("applyTurnHomeEnv", () => {
	const workerHome = "/fake-home";
	const layerDir = `${workerHome}/.alate/layers/l1`;
	const ids = projectTurnUid("env-proj");
	const turnHome: TurnHome = {
		root: "/turn-homes/env-proj",
		home: "/turn-homes/env-proj/home",
		layers: "/turn-homes/env-proj/layers",
		provision: "/turn-homes/env-proj/ottr",
	};
	const copyLayer = (dir: string) =>
		`${turnHome.layers}/${dir.split("/").pop()}`;
	// Pure stand-in for resolvePinnedLayer: same prefix and single-segment rules,
	// no fs (the fake workerHome does not exist), so these tests run as any user.
	const resolveLayer = (home: unknown): string | null => {
		if (typeof home !== "string") return null;
		const prefix = `${workerHome}/.alate/layers/`;
		if (!home.startsWith(prefix)) return null;
		const rest = home.slice(prefix.length);
		if (rest === "" || rest.includes("/") || rest === "." || rest === "..")
			return null;
		return home;
	};

	test("pinned HOME moves to the layer copy with the agent dir following", () => {
		const env: Record<string, string | undefined> = {
			HOME: layerDir,
			PI_CODING_AGENT_DIR: `${layerDir}/.omp/agent`,
		};
		const out = applyTurnHomeEnv(env, {
			workerHome,
			turnHome,
			ids,
			copyLayer,
			resolveLayer,
			setupHome: () => {},
		});
		expect(out).toEqual({ pinned: true, home: copyLayer(layerDir) });
		expect(env.HOME).toBe(copyLayer(layerDir));
		expect(env.PI_CODING_AGENT_DIR).toBe(`${copyLayer(layerDir)}/.omp/agent`);
	});

	test("a foreign PI_CODING_AGENT_DIR falls to the copy's agent dir", () => {
		const env: Record<string, string | undefined> = {
			HOME: layerDir,
			PI_CODING_AGENT_DIR: "/etc/ottr/home/.omp/agent",
		};
		applyTurnHomeEnv(env, {
			workerHome,
			turnHome,
			ids,
			copyLayer,
			resolveLayer,
			setupHome: () => {},
		});
		expect(env.PI_CODING_AGENT_DIR).toBe(`${copyLayer(layerDir)}/.omp/agent`);
	});

	test("startup path overrides cannot bypass the private HOME", () => {
		for (const home of [workerHome, layerDir]) {
			const env: Record<string, string | undefined> = {
				HOME: home,
				PI_CODING_AGENT_DIR: "/foreign/agent",
				PI_CONFIG_DIR: "/foreign/config",
				OMP_DAEMON_DIR: "/foreign/daemons",
				OMP_DAEMON_TCP: "/foreign/tcp",
				XDG_DATA_HOME: "/foreign/data",
				XDG_STATE_HOME: "/foreign/state",
				XDG_CACHE_HOME: "/foreign/cache",
			};
			const result = applyTurnHomeEnv(env, {
				workerHome,
				turnHome,
				ids,
				copyLayer,
				resolveLayer,
				setupHome: () => {},
			});
			expect(env.PI_CODING_AGENT_DIR).toBe(join(result.home, ".omp/agent"));
			for (const key of [
				"PI_CONFIG_DIR",
				"OMP_DAEMON_DIR",
				"OMP_DAEMON_TCP",
				"XDG_DATA_HOME",
				"XDG_STATE_HOME",
				"XDG_CACHE_HOME",
			])
				expect(env[key]).toBeUndefined();
		}
	});

	test("two runs of one project get different private omp daemon dirs (OTTR-1605)", () => {
		const turnHome = selfTurnHome("daemon-per-run");
		// The shared per-project runtime: the omp default ($HOME/.omp/run/daemon)
		// lands here, and every layer copy's .omp/run link points into it.
		const sharedRun = join(turnHome.home, ".omp", "run");
		mkdirSync(join(sharedRun, "daemon"), { recursive: true, mode: 0o700 });
		const copy = join(turnHome.layers, "runtime-v1");
		mkdirSync(join(copy, ".omp"), { recursive: true });
		symlinkSync(sharedRun, join(copy, ".omp", "run"));
		// Two runs of the project, each with its own scratch dir under the
		// project's scratch parent, the way the worker creates them.
		const tmp = join(turnHome.root, "tmp");
		mkdirSync(tmp, { mode: 0o711 });
		const scratchA = mkdtempSync(join(tmp, "run-a1-"));
		const scratchB = mkdtempSync(join(tmp, "run-a2-"));
		const dirA = runDaemonDir(scratchA);
		const dirB = runDaemonDir(scratchB);
		expect(dirA).not.toBe(dirB);
		expect(dirname(dirA)).toBe(scratchA);
		expect(dirname(dirB)).toBe(scratchB);
		// Neither value sits below the shared .omp/run the copy links to.
		for (const dir of [dirA, dirB]) {
			expect(dir.startsWith(realpathSync(join(copy, ".omp", "run")))).toBe(
				false,
			);
			expect(dir.startsWith(sharedRun)).toBe(false);
		}
	});

	test("unpinned and escaped HOMEs land on the turn home's writable home", () => {
		for (const home of [
			"/root",
			undefined,
			`${workerHome}/.alate/layers/../x`,
		]) {
			const env: Record<string, string | undefined> = { HOME: home };
			const out = applyTurnHomeEnv(env, {
				workerHome,
				turnHome,
				ids,
				copyLayer,
				resolveLayer,
				setupHome: () => {},
			});
			expect(out).toEqual({ pinned: false, home: turnHome.home });
			expect(env.HOME).toBe(turnHome.home);
		}
	});

	test("property: no pinned HOME means no copyLayer call", async () => {
		let calls = 0;
		await fc.assert(
			fc.property(
				fc.option(fc.constantFrom("/root", "/home/x", "/tmp"), {
					nil: undefined,
				}),
				(home) => {
					calls = 0;
					const env: Record<string, string | undefined> = { HOME: home };
					applyTurnHomeEnv(env, {
						workerHome,
						turnHome,
						ids,
						copyLayer: () => {
							calls += 1;
							return "/copied";
						},
						resolveLayer,
						setupHome: () => {},
					});
					return calls === 0 && env.HOME === turnHome.home;
				},
			),
			{ numRuns: 100 },
		);
	});
});

// These fixtures contain no credentials. Each child uses real filesystem APIs.
const OMP_RUNTIME_DIRS = [
	".omp/run",
	".omp/logs",
	".omp/sessions",
	".omp/cache",
	".omp/puppeteer",
	".omp/webcache",
	".omp/natives",
	".omp/browser-profiles",
	".omp/agent/sessions",
	".omp/agent/cache",
	".omp/agent/blobs",
	".omp/agent/memories",
	".omp/agent/custom-session-files",
	".omp/agent/hindsight-outbox",
] as const;

function runtimeChild(
	ids: TurnIdentity,
	script: string,
	args: string[],
	home?: string,
) {
	const command = [process.execPath, "-e", script, ...args];
	return Bun.spawnSync(
		isRoot && ids.uid !== 0
			? [
					"setpriv",
					"--reuid",
					String(ids.uid),
					"--regid",
					String(ids.gid),
					"--clear-groups",
					...command,
				]
			: command,
		{
			cwd: "/",
			stdout: "pipe",
			stderr: "pipe",
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
		},
	);
}

function runRuntimeChild(
	ids: TurnIdentity,
	script: string,
	args: string[],
	home?: string,
): string {
	const child = runtimeChild(ids, script, args, home);
	if (child.exitCode !== 0)
		throw new Error(
			`runtime fixture child failed (${child.exitCode}): ${child.stderr.toString()}`,
		);
	return child.stdout.toString();
}

function runtimeFixture() {
	const root = freshDir("omp-runtime");
	chmodSync(root, 0o755);
	const workerHome = join(root, "shared");
	const homesRoot = join(root, "homes");
	runRuntimeChild(
		selfIds(),
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const [home, homes, runtimeJson, runtimeMode] = process.argv.slice(1);
		fs.mkdirSync(homes, { recursive: true, mode: 0o755 });
		fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
		fs.chmodSync(home, 0o711);
		for (const rel of JSON.parse(runtimeJson)) {
			const dir = path.join(home, rel);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "shared-sentinel"), rel);
		}
		fs.writeFileSync(path.join(home, ".omp/puppeteer/package.json"),
			JSON.stringify({ name: "shared-browser-cache" }), { mode: 0o644 });
		const daemons = path.join(home, ".omp", "run", "daemons");
		fs.mkdirSync(daemons);
		fs.chmodSync(daemons, Number(runtimeMode));
		for (const rel of JSON.parse(runtimeJson))
			fs.chmodSync(path.join(home, rel), Number(runtimeMode));
		for (const rel of [".omp/agent/config.yml", ".omp/agent/agent.db"]) {
			fs.writeFileSync(path.join(home, rel), "shared:" + rel, { mode: 0o644 });
		}
		for (const rel of [".omp/oauth", ".omp/agent/skills", ".omp/agent/rules",
			".omp/plugins", ".omp/agent/tools"]) {
			fs.mkdirSync(path.join(home, rel), { recursive: true });
			fs.writeFileSync(path.join(home, rel, "fixture"), "shared:" + rel);
		}
		`,
		[
			workerHome,
			homesRoot,
			JSON.stringify(OMP_RUNTIME_DIRS),
			String(isRoot ? 0o700 : 0o500),
		],
	);
	readOnlyRuntimeDirs.push(
		...OMP_RUNTIME_DIRS.map((rel) => join(workerHome, rel)),
		join(workerHome, ".omp/run/daemons"),
	);
	return { root, workerHome, homesRoot };
}

function sharedRuntimeSnapshot(workerHome: string) {
	return [
		...OMP_RUNTIME_DIRS,
		".omp/run/daemons",
		".omp/agent/agent.db",
		".omp/agent/config.yml",
	].map((rel) => {
		const path = join(workerHome, rel);
		const st = statSync(path);
		return {
			rel,
			uid: st.uid,
			gid: st.gid,
			mode: st.mode & 0o7777,
			content: st.isDirectory()
				? readdirSync(path)
						.sort()
						.map((name) => [
							name,
							statSync(join(path, name)).isFile()
								? readFileSync(join(path, name), "utf8")
								: null,
						])
				: readFileSync(path, "utf8"),
		};
	});
}

function seedRuntimeLayer(
	layer: string,
	workerHome: string,
	ids: TurnIdentity = selfIds(),
	linkedRun = false,
): void {
	runRuntimeChild(
		ids,
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const [layer, shared, runtimeJson, linkedRun] = process.argv.slice(1);
		fs.mkdirSync(path.join(layer, ".omp", "agent"), { recursive: true });
		for (const rel of JSON.parse(runtimeJson)) {
			const target = path.join(layer, rel);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			if (rel === ".omp/run" && linkedRun !== "true") {
				fs.mkdirSync(target);
				fs.writeFileSync(path.join(target, "layer-runtime-sentinel"), "never copy");
			} else {
				fs.symlinkSync(path.join(shared, rel), target);
			}
		}
		for (const rel of [".omp/agent/config.yml", ".omp/agent/agent.db",
			".omp/oauth", ".omp/agent/skills", ".omp/agent/rules",
			".omp/plugins", ".omp/agent/tools"]) {
			fs.symlinkSync(path.join(shared, rel), path.join(layer, rel));
		}
		`,
		[layer, workerHome, JSON.stringify(OMP_RUNTIME_DIRS), String(linkedRun)],
	);
}

function seedLocalRuntime(home: string, ids: TurnIdentity): void {
	runRuntimeChild(
		ids,
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const [home, runtimeJson] = process.argv.slice(1);
		for (const rel of JSON.parse(runtimeJson)) {
			const dir = path.join(home, rel);
			fs.unlinkSync(dir);
			fs.mkdirSync(path.join(dir, "nested"), { recursive: true, mode: 0o700 });
			fs.writeFileSync(path.join(dir, "nested/saved"), "local:" + rel,
				{ flag: "wx", mode: 0o600 });
		}
		fs.writeFileSync(path.join(home, ".omp/puppeteer/package.json"),
			JSON.stringify({ name: "private-browser-cache" }), { flag: "wx", mode: 0o600 });
		`,
		[home, JSON.stringify(OMP_RUNTIME_DIRS)],
	);
}

function privateRuntimeSnapshot(home: string, ids: TurnIdentity): string {
	return runRuntimeChild(
		ids,
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const home = process.env.HOME;
		const [runtimeJson] = process.argv.slice(1);
		const files = [];
		const visit = (rel) => {
			for (const name of fs.readdirSync(path.join(home, rel)).sort()) {
				const child = path.join(rel, name);
				const st = fs.lstatSync(path.join(home, child));
				if (st.isDirectory()) visit(child);
				else if (st.isFile()) files.push([child, fs.readFileSync(path.join(home, child), "utf8"), st.uid]);
				else throw new Error("unexpected runtime entry " + child);
			}
		};
		for (const rel of JSON.parse(runtimeJson)) visit(rel);
		console.log(JSON.stringify(files));
		`,
		[JSON.stringify(OMP_RUNTIME_DIRS)],
		home,
	);
}

function seedLegacyRuntimeCopy(
	turnHome: TurnHome,
	id: string,
	workerHome: string,
	ids: TurnIdentity,
): string {
	const copy = join(turnHome.layers, id);
	mkdirSync(copy, { mode: 0o700 });
	chownSync(copy, ids.uid, ids.gid);
	seedRuntimeLayer(copy, workerHome, ids, true);
	seedLocalRuntime(copy, ids);
	return copy;
}

function seedRuntimeConflict(
	copy: string,
	runtimeHome: string,
	ids: TurnIdentity,
): void {
	runRuntimeChild(
		ids,
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const [copy, home] = process.argv.slice(1);
		for (const [base, content] of [[copy, "old pending"], [home, "permanent pending"]]) {
			const dir = path.join(base, ".omp/agent/hindsight-outbox");
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(path.join(dir, "pending"), content, { flag: "wx", mode: 0o600 });
		}
		`,
		[copy, runtimeHome],
	);
}

function runtimeRecoveryEntries(
	runtimeHome: string,
	ids: TurnIdentity,
): { path: string; kind: string; content: string; dev: string; ino: string }[] {
	return JSON.parse(
		runRuntimeChild(
			ids,
			`
			const fs = require("node:fs");
			const path = require("node:path");
			const root = path.join(process.env.HOME, ".omp/runtime-conflicts");
			const uid = BigInt(process.getuid());
			const entries = [];
			const visit = (dir, rel) => {
				const directory = fs.lstatSync(dir, { bigint: true });
				if (directory.uid !== uid || (directory.mode & 0o077n) !== 0n)
					throw new Error("recovery directory is not private");
				for (const name of fs.readdirSync(dir)) {
					const entry = path.join(dir, name);
					const child = path.join(rel, name);
					const st = fs.lstatSync(entry, { bigint: true });
					if (st.uid !== uid) throw new Error("wrong recovery owner");
					if (st.isDirectory()) visit(entry, child);
					else {
						const kind = st.isSymbolicLink() ? "symlink" : st.isFile() ? "file"
							: st.isSocket() ? "socket" : st.isFIFO() ? "fifo" : null;
						if (kind === null) throw new Error("unsupported recovery entry");
						const content = kind === "file" ? fs.readFileSync(entry, "utf8")
							: kind === "symlink" ? fs.readlinkSync(entry) : "";
						entries.push({ path: child, kind, content, dev: String(st.dev), ino: String(st.ino) });
					}
				}
			};
			visit(root, "");
			console.log(JSON.stringify(entries.sort((a, b) => a.path.localeCompare(b.path))));
			`,
			[],
			runtimeHome,
		),
	);
}

function assertRecoveredRuntimeConflict(
	runtimeHome: string,
	ids: TurnIdentity,
): void {
	const pending = ".omp/agent/hindsight-outbox/pending";
	expect(readFileSync(join(runtimeHome, pending), "utf8")).toBe(
		"permanent pending",
	);
	const recovered = runtimeRecoveryEntries(runtimeHome, ids).filter((entry) =>
		entry.path.endsWith(`/${pending}`),
	);
	expect(recovered).toHaveLength(1);
	expect(recovered[0]?.content).toBe("old pending");
}

function assertPrivateStartup(
	home: string,
	workerHome: string,
	ids: TurnIdentity,
	runtimeHome: string = home,
): void {
	for (const rel of [".omp", ".omp/agent"]) {
		const st = lstatSync(join(home, rel));
		expect(st.isDirectory()).toBe(true);
		expect(st.uid).toBe(ids.uid);
		expect(st.mode & 0o077).toBe(0);
	}
	for (const rel of [
		...OMP_RUNTIME_DIRS,
		".omp/run/daemons",
		".omp/run/daemon",
		".omp/run/session-owners",
		".omp/run/provider-inflight",
	]) {
		const target = join(runtimeHome, rel);
		const st = lstatSync(target);
		expect(st.isDirectory()).toBe(true);
		expect(st.uid).toBe(ids.uid);
		expect(st.mode & 0o077).toBe(0);
		expect(realpathSync(join(home, rel))).toBe(realpathSync(target));
		if (home !== runtimeHome && !rel.startsWith(".omp/run/"))
			expect(lstatSync(join(home, rel)).isSymbolicLink()).toBe(true);
		expect(existsSync(join(home, rel, "shared-sentinel"))).toBe(false);
	}
	expect(existsSync(join(home, ".omp/run/layer-runtime-sentinel"))).toBe(false);
	for (const rel of [
		".omp/agent/config.yml",
		".omp/agent/agent.db",
		".omp/oauth",
		".omp/agent/skills",
		".omp/agent/rules",
		".omp/plugins",
		".omp/agent/tools",
	]) {
		expect(readlinkSync(join(home, rel))).toBe(join(workerHome, rel));
	}
	const files = [
		".omp/run/daemons/test-daemon/clients/client",
		".omp/run/daemon/startup",
		".omp/run/session-owners/startup",
		".omp/run/provider-inflight/startup",
		".omp/logs/startup.log",
		".omp/agent/hindsight-outbox/fixture-id",
		".omp/agent/hindsight-outbox/pending",
		".omp/sessions/startup.json",
		".omp/cache/startup",
		".omp/webcache/startup",
		".omp/natives/startup",
		".omp/browser-profiles/startup",
		".omp/agent/sessions/startup.json",
		".omp/agent/cache/startup",
		".omp/agent/models.db",
		".omp/agent/history.db",
		".omp/agent/skill-descriptions.db",
		".omp/agent/blobs/blob",
		".omp/agent/memories/memory",
		".omp/agent/custom-session-files/session",
	];
	runRuntimeChild(
		ids,
		`
		const fs = require("node:fs");
		const path = require("node:path");
		const home = process.env.HOME;
		const [filesJson] = process.argv.slice(1);
		for (const rel of JSON.parse(filesJson)) {
			const file = path.join(home, rel);
			fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			fs.writeFileSync(file, "private:" + rel, { mode: 0o600 });
		}
		const cache = path.join(home, ".omp/cache");
		const temporary = fs.mkdtempSync(path.join(cache, "native-diff-"));
		const diff = path.join(temporary, "diff");
		fs.writeFileSync(diff, "private diff", { flag: "wx", mode: 0o600 });
		fs.renameSync(diff, path.join(cache, "native-diff-result"));
		fs.rmdirSync(temporary);
		const blobs = path.join(home, ".omp/agent/blobs");
		const blob = fs.mkdtempSync(path.join(blobs, "tmp-"));
		fs.writeFileSync(path.join(blob, "payload"), "private blob");
		const metadata = path.join(home, ".omp/puppeteer/package.json");
		if (!fs.existsSync(metadata))
			fs.writeFileSync(metadata, JSON.stringify({ name: "private-browser-cache" }),
				{ flag: "wx", mode: 0o600 });
		if (JSON.parse(fs.readFileSync(metadata, "utf8")).name !== "private-browser-cache")
			throw new Error("shared browser metadata");
		process.once("exit", () => {
			fs.writeFileSync(path.join(home, ".omp/sessions/shutdown.json"),
				JSON.stringify({ uid: process.getuid(), phase: "shutdown" }), { mode: 0o600 });
		});
		`,
		[JSON.stringify(files)],
		home,
	);
	for (const rel of files) {
		expect(statSync(join(home, rel)).uid).toBe(ids.uid);
		expect(readFileSync(join(home, rel), "utf8")).toBe(`private:${rel}`);
		expect(existsSync(join(workerHome, rel))).toBe(false);
	}
	expect(readFileSync(join(home, ".omp/agent/config.yml"), "utf8")).toBe(
		"shared:.omp/agent/config.yml",
	);
	expect(readFileSync(join(home, ".omp/agent/agent.db"), "utf8")).toBe(
		"shared:.omp/agent/agent.db",
	);
	expect(
		readFileSync(join(home, ".omp/cache/native-diff-result"), "utf8"),
	).toBe("private diff");
	expect(statSync(join(home, ".omp/cache/native-diff-result")).uid).toBe(
		ids.uid,
	);
	expect(
		JSON.parse(readFileSync(join(home, ".omp/sessions/shutdown.json"), "utf8")),
	).toEqual({ uid: ids.uid, phase: "shutdown" });
	expect(statSync(join(home, ".omp/sessions/shutdown.json")).uid).toBe(ids.uid);
	const metadata = join(home, ".omp/puppeteer/package.json");
	expect(lstatSync(metadata).isFile()).toBe(true);
	expect(statSync(metadata).uid).toBe(ids.uid);
	expect(JSON.parse(readFileSync(metadata, "utf8"))).toEqual({
		name: "private-browser-cache",
	});
}

describe("copyAgentLayer", () => {
	const dir = mkdtempSync(join(tmpdir(), "ottr-agent-layer-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const layer = join(dir, "layer");
	const files: [path: string, mode: number][] = [
		[".agents/skills/s/SKILL.md", 0o644],
		[".agents/skills/s/run.sh", 0o755],
		[".omp/plugins/node_modules/p/cli.js", 0o755],
		[".omp/agent/config.yml", 0o600],
		[".omp/agent/skills/-x/SKILL.md", 0o644],
	];
	const generated = [
		".omp/stats.db",
		".omp/run/pid",
		".omp/agent/history.db",
		".omp/agent/sessions/s.jsonl",
	];
	const links: [path: string, target: string][] = [
		[".cache", join(dir, "flat", ".cache")],
		[".omp/logs", "../missing"],
		[".omp/agent/blobs", join(dir, "flat", "blobs")],
		[".omp/plugins/node_modules/cli", "p/cli.js"],
	];
	for (const path of [...files.map(([path]) => path), ...generated]) {
		mkdirSync(dirname(join(layer, path)), { recursive: true });
		writeFileSync(join(layer, path), path);
	}
	for (const [path, mode] of files) chmodSync(join(layer, path), mode);
	for (const [path, target] of links) symlinkSync(target, join(layer, path));

	async function withPath(path: string, use: () => Promise<void>) {
		const real = process.env.PATH;
		process.env.PATH = path;
		try {
			await use();
		} finally {
			process.env.PATH = real;
		}
	}

	/** Runs `use` with a `cp` of this script first in PATH. */
	async function withCp(script: string, use: () => Promise<void>) {
		const bin = mkdtempSync(join(dir, "bin-"));
		writeFileSync(join(bin, "cp"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		await withPath(`${bin}:${process.env.PATH}`, use);
	}

	/** Runs `use` and expects that Node did not have to repair the work of cp. */
	async function withoutNode(use: () => Promise<void>) {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await use();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	}

	// Only Linux is sure to have GNU cp, so any other platform must not use it.
	test.each([...(process.platform === "linux" ? ["linux"] : []), "darwin"])(
		"a copy on %s holds each configuration entry, its mode and its links, and no generated state",
		async (platform) => {
			const real = process.platform;
			const copy = join(dir, platform);
			const make = async () => {
				await copyAgentLayer(layer, copy);
			};
			Object.defineProperty(process, "platform", { value: platform });
			try {
				if (platform === "linux") await withoutNode(make);
				// This cp copies nothing, so a platform that used it would miss every file.
				else await withCp("exit 0", make);
			} finally {
				Object.defineProperty(process, "platform", { value: real });
			}
			for (const [path, mode] of files) {
				expect(readFileSync(join(copy, path), "utf8")).toBe(path);
				expect(statSync(join(copy, path)).mode & 0o777).toBe(mode);
			}
			for (const [path, target] of links)
				expect(readlinkSync(join(copy, path))).toBe(target);
			for (const path of generated)
				expect(existsSync(join(copy, path))).toBe(false);
			expect(statSync(copy).mode & 0o777).toBe(0o700);
		},
	);

	linuxTest(
		"the other work of the server runs while the copy is made",
		async () => {
			const go = join(dir, "go");
			const copy = join(dir, "second");
			// This cp waits up to 5 s for a file that only the other work writes.
			const wait = `for i in $(seq 500); do [ -e '${go}' ] && exec /bin/cp "$@"; sleep 0.01; done`;
			await withCp(`${wait}\nexit 1`, () =>
				withoutNode(async () => {
					setTimeout(() => writeFileSync(go, ""), 50);
					await copyAgentLayer(layer, copy);
				}),
			);
			expect(existsSync(go)).toBe(true);
			expect(existsSync(join(copy, files[0]![0]))).toBe(true);
		},
	);

	linuxTest(
		"Node makes the whole copy when cp fails or is missing",
		async () => {
			const warn = spyOn(console, "warn").mockImplementation(() => {});
			// BusyBox has no --parents. This one also leaves a read-only folder behind.
			const half =
				'for dest; do :; done\nmkdir -p "$dest/half/x"\nchmod 555 "$dest/half"';
			const script = `${half}\necho 'unrecognized option' >&2\nexit 1`;
			const check = async (name: string, reason: string) => {
				const copy = await copyAgentLayer(layer, join(dir, name));
				for (const [path] of files)
					expect(readFileSync(join(copy, path), "utf8")).toBe(path);
				expect(existsSync(join(copy, "half"))).toBe(false);
				expect(warn.mock.calls.at(-1)?.[0]).toContain(reason);
			};
			try {
				await withCp(script, () => check("third", "unrecognized option"));
				await withPath(join(dir, "none"), () => check("fourth", "not found"));
				expect(warn).toHaveBeenCalledTimes(2);
			} finally {
				warn.mockRestore();
			}
		},
	);
});

describe("OTTR-1339: private omp startup paths", () => {
	test("the setup uid persists its private session at child shutdown", () => {
		const fixture = runtimeFixture();
		const ids = isRoot ? projectTurnUid("shutdown-runtime") : selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"shutdown-runtime",
			ids,
		);
		const before = sharedRuntimeSnapshot(fixture.workerHome);
		applyTurnHomeEnv(
			{ HOME: fixture.workerHome },
			{ ...fixture, turnHome, ids },
		);
		const session = join(turnHome.home, ".omp/sessions/exit-session.json");
		expect(existsSync(session)).toBe(false);
		runRuntimeChild(
			ids,
			`
			const fs = require("node:fs");
			const [session] = process.argv.slice(1);
			process.once("exit", () => {
				fs.writeFileSync(session, JSON.stringify({ uid: process.getuid() }),
					{ flag: "wx", mode: 0o600 });
			});
			`,
			[session],
		);
		expect(JSON.parse(readFileSync(session, "utf8"))).toEqual({ uid: ids.uid });
		expect(statSync(session).uid).toBe(ids.uid);
		expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
	});

	for (const legacyLink of [false, true]) {
		test(`${legacyLink ? "an existing trusted .omp link" : "a new flat HOME"} uses private writable runtime paths`, () => {
			const fixture = runtimeFixture();
			const ids = selfIds();
			const turnHome = prepareTurnHome(fixture.homesRoot, "flat-runtime", ids);
			if (legacyLink)
				runRuntimeChild(
					ids,
					`require("node:fs").symlinkSync(process.argv[1], process.argv[2]);`,
					[join(fixture.workerHome, ".omp"), join(turnHome.home, ".omp")],
				);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const env = {
				HOME: fixture.workerHome,
				PI_CODING_AGENT_DIR: join(fixture.workerHome, ".omp/agent"),
				PI_CONFIG_DIR: join(fixture.workerHome, ".omp/agent"),
				OMP_DAEMON_DIR: join(fixture.workerHome, ".omp/run/daemons"),
				OMP_DAEMON_TCP: "127.0.0.1:9",
				XDG_DATA_HOME: fixture.workerHome,
				XDG_STATE_HOME: fixture.workerHome,
				XDG_CACHE_HOME: join(fixture.workerHome, ".omp/cache"),
			};
			expect(applyTurnHomeEnv(env, { ...fixture, turnHome, ids })).toEqual({
				pinned: false,
				home: turnHome.home,
			});
			expect(env.PI_CODING_AGENT_DIR).toBe(join(turnHome.home, ".omp/agent"));
			for (const key of [
				"PI_CONFIG_DIR",
				"OMP_DAEMON_DIR",
				"OMP_DAEMON_TCP",
				"XDG_DATA_HOME",
				"XDG_STATE_HOME",
				"XDG_CACHE_HOME",
			] as const)
				expect(env[key]).toBeUndefined();
			expect(readdirSync(join(turnHome.home, ".omp/puppeteer"))).toEqual([]);
			assertPrivateStartup(turnHome.home, fixture.workerHome, ids);
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		});
	}

	for (const reused of [false, true]) {
		test(`${reused ? "a reused" : "a new"} pinned copy replaces shared runtime links without copying runtime files`, () => {
			const fixture = runtimeFixture();
			const ids = selfIds();
			const turnHome = prepareTurnHome(
				fixture.homesRoot,
				"pinned-runtime",
				ids,
			);
			const layer = join(fixture.workerHome, ".alate/layers/runtime-v1");
			seedRuntimeLayer(layer, fixture.workerHome);
			const copy = join(turnHome.layers, "runtime-v1");
			if (reused) seedRuntimeLayer(copy, fixture.workerHome, ids, true);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const env = {
				HOME: layer,
				PI_CODING_AGENT_DIR: join(layer, ".omp/agent"),
				PI_CONFIG_DIR: join(fixture.workerHome, ".omp/agent"),
				OMP_DAEMON_DIR: join(fixture.workerHome, ".omp/run/daemons"),
				OMP_DAEMON_TCP: "127.0.0.1:9",
				XDG_DATA_HOME: fixture.workerHome,
				XDG_STATE_HOME: fixture.workerHome,
				XDG_CACHE_HOME: join(fixture.workerHome, ".omp/cache"),
			};
			expect(applyTurnHomeEnv(env, { ...fixture, turnHome, ids })).toEqual({
				pinned: true,
				home: copy,
			});
			expect(env.HOME).toBe(copy);
			expect(env.PI_CODING_AGENT_DIR).toBe(join(copy, ".omp/agent"));
			for (const key of [
				"PI_CONFIG_DIR",
				"OMP_DAEMON_DIR",
				"OMP_DAEMON_TCP",
				"XDG_DATA_HOME",
				"XDG_STATE_HOME",
				"XDG_CACHE_HOME",
			] as const)
				expect(env[key]).toBeUndefined();
			expect(readdirSync(join(turnHome.home, ".omp/puppeteer"))).toEqual([]);
			assertPrivateStartup(copy, fixture.workerHome, ids, turnHome.home);
			// Reuse must preserve this project's runtime, not clear it at each start.
			applyTurnHomeEnv({ HOME: layer }, { ...fixture, turnHome, ids });
			expect(readFileSync(join(copy, ".omp/agent/models.db"), "utf8")).toBe(
				"private:.omp/agent/models.db",
			);
			expect(
				JSON.parse(
					readFileSync(join(copy, ".omp/puppeteer/package.json"), "utf8"),
				),
			).toEqual({ name: "private-browser-cache" });
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
			expect(
				readFileSync(join(layer, ".omp/run/layer-runtime-sentinel"), "utf8"),
			).toBe("never copy");
		});
	}

	test("released layer pruning preserves private runtime files", () => {
		const fixture = runtimeFixture();
		const ids = isRoot ? projectTurnUid("runtime-retention") : selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"runtime-retention",
			ids,
		);
		const layerA = join(fixture.workerHome, ".alate/layers/runtime-a");
		const layerB = join(fixture.workerHome, ".alate/layers/runtime-b");
		seedRuntimeLayer(layerA, fixture.workerHome);
		seedRuntimeLayer(layerB, fixture.workerHome);
		const before = sharedRuntimeSnapshot(fixture.workerHome);
		const token = newLayerToken();
		const copyA = ensureLayerCopy(
			layerA,
			turnHome,
			fixture.workerHome,
			ids,
			undefined,
			token,
		);
		expect(readdirSync(join(turnHome.home, ".omp/puppeteer"))).toEqual([]);
		assertPrivateStartup(copyA, fixture.workerHome, ids, turnHome.home);
		const saved = privateRuntimeSnapshot(copyA, ids);
		expect(saved).toContain(".omp/agent/hindsight-outbox/pending");
		expect(saved).toContain(".omp/agent/blobs/");
		expect(saved).toContain(".omp/cache/native-diff-result");
		expect(saved).toContain(".omp/sessions/shutdown.json");
		expect(saved).toContain(".omp/puppeteer/package.json");
		releaseLayerCopyUse(turnHome.layers, "runtime-a", token);
		expect(existsSync(join(turnHome.layers, "runtime-a.inuse"))).toBe(false);
		const copyB = ensureLayerCopy(layerB, turnHome, fixture.workerHome, ids);
		expect(existsSync(copyA)).toBe(false);
		expect(privateRuntimeSnapshot(copyB, ids)).toBe(saved);
		expect(privateRuntimeSnapshot(turnHome.home, ids)).toBe(saved);
		for (const rel of OMP_RUNTIME_DIRS)
			expect(realpathSync(join(copyB, rel))).toBe(join(turnHome.home, rel));
		for (const rel of [".omp", ".omp/agent"])
			expect(lstatSync(join(copyB, rel)).isDirectory()).toBe(true);
		expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
	});

	for (const prune of [false, true]) {
		const action = prune ? "prune" : "reuse";
		test(`${action} migrates legacy runtime files`, () => {
			const fixture = runtimeFixture();
			const project = `legacy-runtime-${prune}`;
			const ids = isRoot ? projectTurnUid(project) : selfIds();
			const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
			const layerA = join(fixture.workerHome, ".alate/layers/legacy-a");
			const layerB = join(fixture.workerHome, ".alate/layers/legacy-b");
			seedRuntimeLayer(layerA, fixture.workerHome);
			seedRuntimeLayer(layerB, fixture.workerHome);
			const old = seedLegacyRuntimeCopy(
				turnHome,
				"legacy-a",
				fixture.workerHome,
				ids,
			);
			const saved = JSON.parse(privateRuntimeSnapshot(old, ids));
			expect(existsSync(join(turnHome.layers, "legacy-a.inuse"))).toBe(false);
			applyTurnHomeEnv(
				{ HOME: fixture.workerHome },
				{ ...fixture, turnHome, ids },
			);
			runRuntimeChild(
				ids,
				`require("node:fs").writeFileSync(process.argv[1], "permanent", { flag: "wx", mode: 0o600 });`,
				[join(turnHome.home, ".omp/agent/hindsight-outbox/permanent")],
			);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const current = ensureLayerCopy(
				prune ? layerB : layerA,
				turnHome,
				fixture.workerHome,
				ids,
			);
			expect(existsSync(old)).toBe(!prune);
			for (const home of [current, turnHome.home]) {
				const actual = JSON.parse(privateRuntimeSnapshot(home, ids));
				expect(actual).toEqual(expect.arrayContaining(saved));
				expect(actual).toContainEqual([
					".omp/agent/hindsight-outbox/permanent",
					"permanent",
					ids.uid,
				]);
				expect(actual).toHaveLength(saved.length + 1);
				for (const rel of OMP_RUNTIME_DIRS)
					expect(realpathSync(join(home, rel))).toBe(join(turnHome.home, rel));
			}
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		});

		test(`${action} preserves conflicting runtime files`, () => {
			const fixture = runtimeFixture();
			const project = `runtime-conflict-${prune}`;
			const ids = isRoot ? projectTurnUid(project) : selfIds();
			const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
			const layerA = join(fixture.workerHome, ".alate/layers/conflict-a");
			const layerB = join(fixture.workerHome, ".alate/layers/conflict-b");
			seedRuntimeLayer(layerA, fixture.workerHome);
			seedRuntimeLayer(layerB, fixture.workerHome);
			const old = seedLegacyRuntimeCopy(
				turnHome,
				"conflict-a",
				fixture.workerHome,
				ids,
			);
			applyTurnHomeEnv(
				{ HOME: fixture.workerHome },
				{ ...fixture, turnHome, ids },
			);
			seedRuntimeConflict(old, turnHome.home, ids);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const current = ensureLayerCopy(
				prune ? layerB : layerA,
				turnHome,
				fixture.workerHome,
				ids,
			);
			expect(existsSync(old)).toBe(!prune);
			assertRecoveredRuntimeConflict(turnHome.home, ids);
			const recovered = runtimeRecoveryEntries(turnHome.home, ids);
			expect(
				ensureLayerCopy(
					prune ? layerB : layerA,
					turnHome,
					fixture.workerHome,
					ids,
				),
			).toBe(current);
			expect(runtimeRecoveryEntries(turnHome.home, ids)).toEqual(recovered);
			assertRecoveredRuntimeConflict(turnHome.home, ids);
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		});

		test(`${action} preserves runtime IPC inodes`, () => {
			const fixture = runtimeFixture();
			const project = `runtime-ipc-${prune}`;
			const ids = isRoot ? projectTurnUid(project) : selfIds();
			const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
			const layerA = join(fixture.workerHome, ".alate/layers/ipc-a");
			const layerB = join(fixture.workerHome, ".alate/layers/ipc-b");
			seedRuntimeLayer(layerA, fixture.workerHome);
			seedRuntimeLayer(layerB, fixture.workerHome);
			const old = seedLegacyRuntimeCopy(
				turnHome,
				"ipc-a",
				fixture.workerHome,
				ids,
			);
			runRuntimeChild(
				ids,
				`
				const path = require("node:path");
				const [home] = process.argv.slice(1);
				const fifo = Bun.spawnSync(["mkfifo", path.join(home, ".omp/run/events.fifo")],
					{ cwd: "/", stdout: "pipe", stderr: "pipe", env: process.env });
				if (fifo.exitCode !== 0) throw new Error(fifo.stderr.toString());
				process.chdir(path.join(home, ".omp/run"));
				require("node:net").createServer().listen("daemon.sock", () => process.exit(0));
				`,
				[old],
			);
			const readEndpoints = `
				const fs = require("node:fs");
				const path = require("node:path");
				const [home] = process.argv.slice(1);
				console.log(JSON.stringify(["daemon.sock", "events.fifo"].map((name) => {
					const st = fs.lstatSync(path.join(home, ".omp/run", name));
					const kind = name.endsWith(".sock") ? st.isSocket() : st.isFIFO();
					if (!kind || st.uid !== process.getuid()) throw new Error("wrong IPC endpoint " + name);
					return [name, st.ino, st.dev, st.uid];
				})));
			`;
			const saved = runRuntimeChild(ids, readEndpoints, [old]);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const current = ensureLayerCopy(
				prune ? layerB : layerA,
				turnHome,
				fixture.workerHome,
				ids,
			);
			expect(existsSync(old)).toBe(!prune);
			for (const home of [current, turnHome.home])
				expect(runRuntimeChild(ids, readEndpoints, [home])).toBe(saved);
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		});
	}

	test("prune does not migrate live copies or fresh temporary copies", () => {
		const fixture = runtimeFixture();
		const ids = isRoot ? projectTurnUid("retained-runtime") : selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"retained-runtime",
			ids,
		);
		const layer = join(fixture.workerHome, ".alate/layers/current-runtime");
		seedRuntimeLayer(layer, fixture.workerHome);
		const live = seedLegacyRuntimeCopy(
			turnHome,
			"live-runtime",
			fixture.workerHome,
			ids,
		);
		const temporary = seedLegacyRuntimeCopy(
			turnHome,
			".tmp-runtime",
			fixture.workerHome,
			ids,
		);
		writeFileSync(
			join(turnHome.layers, "live-runtime.inuse"),
			`${newLayerToken()} ${new Date().toISOString()}\n`,
		);
		const liveSaved = privateRuntimeSnapshot(live, ids);
		const temporarySaved = privateRuntimeSnapshot(temporary, ids);
		const before = sharedRuntimeSnapshot(fixture.workerHome);
		const current = ensureLayerCopy(layer, turnHome, fixture.workerHome, ids);
		expect(privateRuntimeSnapshot(current, ids)).toBe("[]\n");
		expect(privateRuntimeSnapshot(turnHome.home, ids)).toBe("[]\n");
		expect(privateRuntimeSnapshot(live, ids)).toBe(liveSaved);
		expect(privateRuntimeSnapshot(temporary, ids)).toBe(temporarySaved);
		expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
	});

	for (const reused of [false, true]) {
		test.each(OMP_RUNTIME_DIRS)(
			`${reused ? "a reused" : "a new"} pinned copy refuses a foreign %s link`,
			(rel) => {
				const fixture = runtimeFixture();
				const ids = selfIds();
				const turnHome = prepareTurnHome(fixture.homesRoot, "foreign-pin", ids);
				const layer = join(fixture.workerHome, ".alate/layers/foreign-v1");
				seedRuntimeLayer(layer, fixture.workerHome, ids, true);
				const copy = join(turnHome.layers, "foreign-v1");
				if (reused) seedRuntimeLayer(copy, fixture.workerHome, ids, true);
				const victim = join(fixture.root, "pinned-victim");
				mkdirSync(victim, { mode: 0o700 });
				writeFileSync(join(victim, "sentinel"), "untouched");
				runRuntimeChild(
					ids,
					`
				const fs = require("node:fs");
				const [entry, victim] = process.argv.slice(1);
				fs.unlinkSync(entry);
				fs.symlinkSync(victim, entry);
				`,
					[join(reused ? copy : layer, rel), victim],
				);
				expect(() =>
					applyTurnHomeEnv({ HOME: layer }, { ...fixture, turnHome, ids }),
				).toThrow();
				expect(readdirSync(victim)).toEqual(["sentinel"]);
				expect(statSync(victim).mode & 0o777).toBe(0o700);
				expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe(
					"untouched",
				);
			},
		);
	}

	test("foreign private-path symlinks and non-directories fail before startup", () => {
		const fixture = runtimeFixture();
		const ids = selfIds();
		const victim = join(fixture.root, "victim");
		mkdirSync(victim, { mode: 0o700 });
		writeFileSync(join(victim, "sentinel"), "untouched");
		for (const [index, rel] of [
			".omp",
			".omp/agent",
			...OMP_RUNTIME_DIRS,
			".omp/run/daemons",
			".omp/runtime-conflicts",
		].entries()) {
			for (const kind of ["symlink", "file"]) {
				const turnHome = prepareTurnHome(
					fixture.homesRoot,
					`foreign-${index}-${kind}`,
					ids,
				);
				const path = join(turnHome.home, rel);
				runRuntimeChild(
					ids,
					`
					const fs = require("node:fs");
					const path = require("node:path");
					const [entry, victim, kind] = process.argv.slice(1);
					fs.mkdirSync(path.dirname(entry), { recursive: true });
					if (kind === "symlink") fs.symlinkSync(victim, entry);
					else fs.writeFileSync(entry, "not a directory");
					`,
					[path, victim, kind],
				);
				expect(() =>
					applyTurnHomeEnv(
						{ HOME: fixture.workerHome },
						{ ...fixture, turnHome, ids },
					),
				).toThrow();
				expect(readdirSync(victim)).toEqual(["sentinel"]);
				expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe(
					"untouched",
				);
				expect(statSync(victim).mode & 0o777).toBe(0o700);
				expect(statSync(victim).uid).toBe(ids.uid);
			}
		}
	});

	test("a private runtime path swapped to a foreign link fails on the next start", () => {
		const fixture = runtimeFixture();
		const ids = selfIds();
		const turnHome = prepareTurnHome(fixture.homesRoot, "swapped-runtime", ids);
		applyTurnHomeEnv(
			{ HOME: fixture.workerHome },
			{ ...fixture, turnHome, ids },
		);
		const victim = join(fixture.root, "swap-victim");
		mkdirSync(victim, { mode: 0o700 });
		writeFileSync(join(victim, "sentinel"), "untouched");
		runRuntimeChild(
			ids,
			`
			const fs = require("node:fs");
			const [runtime, victim] = process.argv.slice(1);
			fs.renameSync(runtime, runtime + ".before-swap");
			fs.symlinkSync(victim, runtime);
			`,
			[join(turnHome.home, ".omp/run"), victim],
		);
		expect(() =>
			applyTurnHomeEnv(
				{ HOME: fixture.workerHome },
				{ ...fixture, turnHome, ids },
			),
		).toThrow();
		expect(readdirSync(victim)).toEqual(["sentinel"]);
		expect(statSync(victim).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe("untouched");
	});

	test("overlapping starts migrate legacy flat homes and reused pinned runtime links", () => {
		for (const variant of ["flat", "pinned", "conflict", "archive-direct"]) {
			const pinned = variant !== "flat";
			const direct = variant === "archive-direct";
			const conflict = variant === "conflict" || direct;
			const fixture = runtimeFixture();
			const ids = selfIds();
			const project = "overlapping-runtime";
			const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
			const layer = join(fixture.workerHome, ".alate/layers/overlapping-v1");
			const home = pinned
				? join(turnHome.layers, "overlapping-v1")
				: turnHome.home;
			if (pinned) {
				seedRuntimeLayer(layer, fixture.workerHome);
				seedRuntimeLayer(home, fixture.workerHome, ids, true);
				seedLocalRuntime(home, ids);
				if (conflict) {
					applyTurnHomeEnv(
						{ HOME: fixture.workerHome },
						{ ...fixture, turnHome, ids },
					);
					seedRuntimeConflict(home, turnHome.home, ids);
				}
			} else {
				runRuntimeChild(
					ids,
					`require("node:fs").symlinkSync(process.argv[1], process.argv[2]);`,
					[join(fixture.workerHome, ".omp"), join(home, ".omp")],
				);
			}
			const saved = pinned ? JSON.parse(privateRuntimeSnapshot(home, ids)) : [];
			const archivalLinks = 1024;
			if (conflict)
				runRuntimeChild(
					ids,
					`
					const fs = require("node:fs");
					const path = require("node:path");
					for (let index = 0; index < Number(process.argv[2]); index++)
						fs.symlinkSync("/outside-runtime/" + index,
							path.join(process.argv[1], ".omp/cache/archival-link-" + index));
					`,
					[home, String(archivalLinks)],
				);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const startScript = `
				import { prepareTurnHome, applyTurnHomeEnv } from ${JSON.stringify(new URL("./turnUid.ts", import.meta.url).href)};
				import { setupTurnHome } from ${JSON.stringify(new URL("./turnHomeSetup.ts", import.meta.url).href)};
				const fs = require("node:fs");
				const path = require("node:path");
				const [data, index] = process.argv.slice(1);
				const fixture = JSON.parse(data);
				const turnHome = prepareTurnHome(fixture.homesRoot, fixture.project, fixture.ids);
				const barrier = Promise.withResolvers();
				process.once("message", (message) => {
					if (message === "go") barrier.resolve();
					else barrier.reject(new Error("unexpected barrier release"));
				});
				process.send("ready");
				await barrier.promise;
				let home;
				if (fixture.direct) {
					setupTurnHome(fixture.home, fixture.workerHome, fixture.ids, false, turnHome.home);
					home = fixture.home;
				} else {
					home = applyTurnHomeEnv(
						{ HOME: fixture.pinned ? fixture.layer : fixture.workerHome },
						{ workerHome: fixture.workerHome, turnHome, ids: fixture.ids },
					).home;
				}
				const clients = path.join(home, ".omp/run/daemons/concurrent-" + index, "clients");
				fs.mkdirSync(clients, { recursive: true, mode: 0o700 });
				fs.writeFileSync(path.join(clients, "client"), "turn:" + index);
				process.disconnect();
			`;
			runRuntimeChild(
				ids,
				`
				const [data, script] = process.argv.slice(1);
				const children = [];
				let ready = 0;
				try {
					for (const index of ["0", "1"]) children.push(Bun.spawn(
						[process.execPath, "-e", script, data, index],
						{
							cwd: "/", stdout: "ignore", stderr: "pipe", env: process.env,
							timeout: 10000,
							ipc(message) {
								if (message !== "ready") throw new Error("unexpected barrier message");
								if (++ready === 2) for (const child of children) child.send("go");
							},
						},
					));
					const output = children.map(async (child) => {
						const stderr = new Response(child.stderr).text();
						return { code: await child.exited, stderr: await stderr };
					});
					for (const result of await Promise.all(output))
						if (result.code !== 0) throw new Error("concurrent setup failed: " + result.stderr);
					if (ready !== 2) throw new Error("both starts must reach the setup barrier");
				} finally {
					for (const child of children) if (child.exitCode === null) child.kill();
					await Promise.all(children.map((child) => child.exited));
				}
				`,
				[
					JSON.stringify({
						...fixture,
						ids,
						project,
						pinned,
						conflict,
						layer,
						home,
						direct,
					}),
					startScript,
				],
			);
			if (conflict) {
				assertRecoveredRuntimeConflict(turnHome.home, ids);
				const recovered = runtimeRecoveryEntries(turnHome.home, ids);
				for (let index = 0; index < archivalLinks; index++) {
					const rel = `.omp/cache/archival-link-${index}`;
					const entries = recovered.filter((entry) =>
						entry.path.endsWith(`/${rel}`),
					);
					expect(entries).toHaveLength(1);
					expect(entries[0]).toMatchObject({
						kind: "symlink",
						content: `/outside-runtime/${index}`,
					});
					expect(readdirSync(join(turnHome.home, ".omp/cache"))).not.toContain(
						`archival-link-${index}`,
					);
				}
			}
			for (const index of ["0", "1"])
				expect(
					readFileSync(
						join(home, `.omp/run/daemons/concurrent-${index}/clients/client`),
						"utf8",
					),
				).toBe(`turn:${index}`);
			const expected = conflict
				? saved.filter(
						([rel]: [string]) => rel !== ".omp/agent/hindsight-outbox/pending",
					)
				: saved;
			for (const base of [home, turnHome.home])
				expect(JSON.parse(privateRuntimeSnapshot(base, ids))).toEqual(
					expect.arrayContaining(expected),
				);
			if (!conflict)
				assertPrivateStartup(home, fixture.workerHome, ids, turnHome.home);
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		}
	}, 30_000);

	test("property: normalized foreign symlink targets never become private startup paths", async () => {
		const fixture = runtimeFixture();
		const ids = selfIds();
		const victim = join(fixture.root, "property-victim");
		mkdirSync(join(victim, "nested"), { recursive: true, mode: 0o700 });
		writeFileSync(join(victim, "sentinel"), "untouched");
		let index = 0;
		await fc.assert(
			fc.property(
				fc.constantFrom(".omp", ".omp/agent", ...OMP_RUNTIME_DIRS),
				fc.constantFrom("", "/.", "/nested/..", "//"),
				(rel, suffix) => {
					const turnHome = prepareTurnHome(
						fixture.homesRoot,
						`property-${index++}`,
						ids,
					);
					const entry = join(turnHome.home, rel);
					runRuntimeChild(
						ids,
						`
						const fs = require("node:fs");
						const path = require("node:path");
						const [entry, target] = process.argv.slice(1);
						fs.mkdirSync(path.dirname(entry), { recursive: true });
						fs.symlinkSync(target, entry);
						`,
						[entry, victim + suffix],
					);
					expect(() =>
						applyTurnHomeEnv(
							{ HOME: fixture.workerHome },
							{ ...fixture, turnHome, ids },
						),
					).toThrow();
					expect(readdirSync(victim).sort()).toEqual(["nested", "sentinel"]);
					expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe(
						"untouched",
					);
				},
			),
			{ seed: 1339, numRuns: 100 },
		);
	}, 30_000);

	rootTest(
		"private setup precedes the existing shared-store mode repair",
		() => {
			const fixture = runtimeFixture();
			const ids = projectTurnUid("closed-shared-agent");
			const turnHome = prepareTurnHome(
				fixture.homesRoot,
				"closed-shared-agent",
				ids,
			);
			const sharedAgent = join(fixture.workerHome, ".omp/agent");
			const sharedDb = join(sharedAgent, "agent.db");
			chmodSync(sharedAgent, 0o700);
			chmodSync(sharedDb, 0o600);
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const env = { HOME: fixture.workerHome };
			applyTurnHomeEnv(env, { ...fixture, turnHome, ids });
			expect(statSync(sharedAgent).mode & 0o777).toBe(0o700);
			expect(statSync(sharedDb).mode & 0o777).toBe(0o600);
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
			const storePath = join(turnHome.home, ".omp/agent/agent.db");
			expect(
				ensureTurnStoreAccess(fixture.workerHome, storePath, ids),
			).toContain("shared store modes drifted");
			runRuntimeChild(
				ids,
				`
			const fs = require("node:fs");
			const path = require("node:path");
			const [home] = process.argv.slice(1);
			if (fs.readFileSync(path.join(home, ".omp/agent/config.yml"), "utf8") !==
				"shared:.omp/agent/config.yml") throw new Error("shared config unavailable");
			if (fs.readFileSync(path.join(home, ".omp/agent/agent.db"), "utf8") !==
				"shared:.omp/agent/agent.db") throw new Error("shared store unavailable");
			`,
				[turnHome.home],
			);
			expect(statSync(sharedAgent).mode & 0o7777).toBe(0o1777);
			expect(statSync(sharedDb).mode & 0o777).toBe(0o666);
		},
	);

	rootTest(
		"two project uids create private daemon clients while root runtime stays 0700",
		() => {
			const fixture = runtimeFixture();
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			const layer = join(fixture.workerHome, ".alate/layers/root-runtime-v1");
			seedRuntimeLayer(layer, fixture.workerHome);
			for (const variant of ["flat", "pinned-new", "pinned-reused"]) {
				const homes = ["first", "second"].map((name) => {
					const project = `root-runtime-${variant}-${name}`;
					const ids = projectTurnUid(project);
					const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
					if (variant === "flat") {
						runRuntimeChild(
							ids,
							`require("node:fs").symlinkSync(process.argv[1], process.argv[2]);`,
							[join(fixture.workerHome, ".omp"), join(turnHome.home, ".omp")],
						);
					} else if (variant === "pinned-reused") {
						const copy = join(turnHome.layers, "root-runtime-v1");
						mkdirSync(copy, { mode: 0o700 });
						chownSync(copy, ids.uid, ids.gid);
						seedRuntimeLayer(copy, fixture.workerHome, ids, true);
					}
					const result = applyTurnHomeEnv(
						{ HOME: variant === "flat" ? fixture.workerHome : layer },
						{ ...fixture, turnHome, ids },
					);
					expect(readdirSync(join(turnHome.home, ".omp/puppeteer"))).toEqual(
						[],
					);
					assertPrivateStartup(
						result.home,
						fixture.workerHome,
						ids,
						turnHome.home,
					);
					return { ids, home: result.home };
				});
				const first = homes[0];
				const second = homes[1];
				if (!first || !second) throw new Error("missing project fixture");
				expect(first.ids.uid).not.toBe(second.ids.uid);
				for (const operation of ["read", "write"]) {
					for (const rel of [
						".omp/run/daemons/test-daemon/clients/client",
						".omp/agent/hindsight-outbox/fixture-id",
						".omp/agent/blobs/blob",
						".omp/puppeteer/package.json",
						".omp/cache/native-diff-result",
						".omp/sessions/shutdown.json",
					]) {
						const denied = runtimeChild(
							second.ids,
							`
						const fs = require("node:fs");
						const [file, operation] = process.argv.slice(1);
						if (operation === "read") fs.readFileSync(file);
						else fs.writeFileSync(file, "foreign write");
						`,
							[join(first.home, rel), operation],
						);
						expect(denied.exitCode).not.toBe(0);
						expect(denied.stderr.toString()).toMatch(/EACCES|EPERM/);
					}
				}
			}
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
			for (const rel of [...OMP_RUNTIME_DIRS, ".omp/run/daemons"]) {
				expect(statSync(join(fixture.workerHome, rel)).uid).toBe(0);
				expect(statSync(join(fixture.workerHome, rel)).mode & 0o777).toBe(
					0o700,
				);
			}
		},
	);

	rootTest(
		"uid swaps cannot redirect root setup into a root-owned victim",
		() => {
			const fixture = runtimeFixture();
			const victim = join(fixture.root, "root-owned-victim");
			mkdirSync(victim, { mode: 0o700 });
			writeFileSync(join(victim, "sentinel"), "root-owned", { mode: 0o600 });
			const ids = projectTurnUid("root-runtime-swap");
			for (const [index, rel] of [".omp", ".omp/agent", ".omp/run"].entries()) {
				const turnHome = prepareTurnHome(
					fixture.homesRoot,
					`root-swap-${index}`,
					ids,
				);
				applyTurnHomeEnv(
					{ HOME: fixture.workerHome },
					{ ...fixture, turnHome, ids },
				);
				runRuntimeChild(
					ids,
					`
				const fs = require("node:fs");
				const [entry, victim] = process.argv.slice(1);
				fs.renameSync(entry, entry + ".before-swap");
				fs.symlinkSync(victim, entry);
				`,
					[join(turnHome.home, rel), victim],
				);
				expect(() =>
					applyTurnHomeEnv(
						{ HOME: fixture.workerHome },
						{ ...fixture, turnHome, ids },
					),
				).toThrow();
				expect(statSync(victim).uid).toBe(0);
				expect(statSync(victim).mode & 0o777).toBe(0o700);
				expect(statSync(join(victim, "sentinel")).uid).toBe(0);
				expect(statSync(join(victim, "sentinel")).mode & 0o777).toBe(0o600);
				expect(readdirSync(victim)).toEqual(["sentinel"]);
				expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe(
					"root-owned",
				);
			}
		},
	);
});

rootTest("prepareTurnHome builds the root-owned shell and the uid home", () => {
	const homesRoot = freshDir("home-root");
	const ids = projectTurnUid("home-proj");
	const turnHome = prepareTurnHome(homesRoot, "home-proj", ids);
	// The project level and the daemon dirs stay root-owned: the uid can never
	// rename or swap anything the daemon chowns or copies beneath them.
	const shell = statSync(turnHome.root);
	expect(shell.uid).toBe(0);
	expect(shell.mode & 0o777).toBe(0o755);
	expect(statSync(turnHome.layers).uid).toBe(0);
	expect(statSync(turnHome.provision).uid).toBe(0);
	const homeStat = statSync(turnHome.home);
	expect(homeStat.uid).toBe(ids.uid);
	expect(homeStat.mode & 0o777).toBe(0o700);
	expect(() => prepareTurnHome(homesRoot, "../escape", ids)).toThrow();
});

rootTest(
	"layer copy keeps state links and retargets cache links lazily",
	() => {
		const workerHome = freshDir("worker-home");
		// Root-gated: as root, ensureLayerCopy's closing setupTurnHome drops
		// the private-home setup child to the turn uid, and that child must
		// traverse the turn home's fixture ancestors to pin the home and the
		// copy. A plain mkdtemp dir under the suite TMPDIR is root-only
		// (mode 0700), so the child's first open dies with EACCES. The
		// cross-uid homes root (/tmp, mode 0711) is traversable for the uid,
		// which still cannot list or write it; the worker home needs no
		// change, the child only reads symlink target strings of it. The
		// turn-uid run skips this root test and keeps the plain fixture.
		const turnHome = freshTurnHome("copy-proj", isRoot);
		const ids = projectTurnUid("copy-proj");
		const layerDir = join(workerHome, ".alate", "layers", "l1");
		mkdirSync(join(layerDir, ".omp", "agent"), { recursive: true });
		mkdirSync(join(workerHome, ".omp", "agent"), { recursive: true });
		mkdirSync(join(workerHome, ".cache"), { recursive: true });
		writeFileSync(join(workerHome, ".omp", "agent", "agent.db"), "store");
		const dbTarget = join(workerHome, ".omp", "agent", "agent.db");
		symlinkSync(dbTarget, join(layerDir, ".omp", "agent", "agent.db"));
		symlinkSync(join(workerHome, ".cache"), join(layerDir, ".cache"));

		const copy = ensureLayerCopy(layerDir, turnHome, workerHome, ids);
		expect(copy).toBe(join(turnHome.layers, "l1"));
		// State link survives the copy with its flat target and still resolves.
		expect(readlinkSync(join(copy, ".omp", "agent", "agent.db"))).toBe(
			dbTarget,
		);
		expect(existsSync(join(copy, ".omp", "agent", "agent.db"))).toBe(true);
		// Cache link retargeted into the uid-owned home; the cache DIR itself is
		// created by the turn through the link (root never writes below home).
		expect(readlinkSync(join(copy, ".cache"))).toBe(
			join(turnHome.home, ".cache"),
		);
		expect(statOf(join(turnHome.home, ".cache"))).toBeNull();
		// The copy is owned by the project uid; its top dir is closed.
		expect(statSync(copy).uid).toBe(ids.uid);
		expect(statSync(copy).mode & 0o777).toBe(0o700);
		// The store itself was never touched by the retarget.
		expect(readFileSync(dbTarget, "utf8")).toBe("store");

		// A second call reuses the copy; a pre-existing final dir wins over a new copy.
		expect(ensureLayerCopy(layerDir, turnHome, workerHome, ids)).toBe(copy);
	},
);

rootTest("a stale copy whose source layer is gone is pruned", () => {
	const workerHome = freshDir("worker-home3");
	// Same root-gated homes root as the lazy-copy test above: this test's
	// ensureLayerCopy also drops the setup child to the turn uid, which must
	// traverse the root-only mkdtemp ancestors otherwise.
	const turnHome = freshTurnHome("prune-proj", isRoot);
	const ids = projectTurnUid("prune-proj");
	const layersShared = join(workerHome, ".alate", "layers");
	mkdirSync(layersShared, { recursive: true });
	const layerDir = join(layersShared, "keep");
	mkdirSync(layerDir, { recursive: true });
	writeFileSync(join(layerDir, "config.yml"), "model: x\n");
	// A copy of a layer alate already deleted, and one fresh temp dir.
	const goneCopy = join(turnHome.layers, "gone");
	mkdirSync(goneCopy, { recursive: true });
	const staleTmp = join(turnHome.layers, ".tmp-old");
	mkdirSync(staleTmp, { recursive: true });
	// The daemon chowns every copy to the turn uid before the setup pins it: the
	// fixture mirrors that, or the setup's foreign-directory refusal fires.
	chownSync(goneCopy, ids.uid, ids.gid);
	chownSync(staleTmp, ids.uid, ids.gid);
	// Slide both mtimes back past the stale cutoff.
	const past = Date.now() - 25 * 60 * 60 * 1000;
	for (const p of [goneCopy, staleTmp]) touchMtime(p, past);

	const copy = ensureLayerCopy(layerDir, turnHome, workerHome, ids);
	expect(copy).toBe(join(turnHome.layers, "keep"));
	expect(existsSync(goneCopy)).toBe(false);
	expect(existsSync(staleTmp)).toBe(false);
	expect(existsSync(copy)).toBe(true);
});

test("OTTR-1179: a started turn's pinned copy survives another turn's prune from a disjoint worker home", () => {
	const workerA = freshDir("worker-live");
	const ids = selfIds();
	const turnHome = prepareTurnHome(freshDir("homes"), "prune-live", ids);
	const layerX = join(workerA, ".alate", "layers", "693b38b5b400-127");
	mkdirSync(join(layerX, ".omp", "agent"), { recursive: true });
	const seed = new Database(join(layerX, ".omp", "agent", "agent.db"));
	seed.run("CREATE TABLE memories (id TEXT PRIMARY KEY, body TEXT)");
	seed.run("INSERT INTO memories VALUES ('m1', 'seed')");
	seed.close();

	// Turn 1 starts pinned to X: HOME moves to the shared copy.
	const env1: Record<string, string | undefined> = { HOME: layerX };
	const first = applyTurnHomeEnv(env1, {
		workerHome: workerA,
		turnHome,
		ids,
	});
	const copyX = join(turnHome.layers, "693b38b5b400-127");
	expect(first).toEqual({ pinned: true, home: copyX });

	// A fresh in-use marker may also precede its copy (a concurrent start
	// between the mark and the rename); the prune must keep it.
	const freshGhost = join(turnHome.layers, "693b38b5b400-132.inuse");
	writeFileSync(freshGhost, "in-use\n");

	// Turn 2 starts on the same project from a worker whose alate home
	// never held X (the 2026-11-21 wave shape). An unmarked victim copy
	// rides along to prove the prune still deletes what no live turn uses.
	const victim = join(turnHome.layers, "693b38b5b400-130");
	mkdirSync(victim, { recursive: true });
	const workerB = freshDir("worker-wave");
	const layerY = join(workerB, ".alate", "layers", "693b38b5b400-134");
	mkdirSync(layerY, { recursive: true });
	const env2: Record<string, string | undefined> = { HOME: layerY };
	const second = applyTurnHomeEnv(env2, {
		workerHome: workerB,
		turnHome,
		ids,
	});
	expect(second).toEqual({
		pinned: true,
		home: join(turnHome.layers, "693b38b5b400-134"),
	});

	// Turn 1's copy and its omp state link still resolve mid-run, the
	// fresh ghost keeps waiting for its rename, and the prune did its job
	// on the unprotected victim.
	expect(existsSync(copyX)).toBe(true);
	// The running turn's store stays writable mid-run, through the copy's
	// state link: a memory written now lands in the flat home database.
	const store = new Database(join(copyX, ".omp", "agent", "agent.db"));
	store.run("INSERT INTO memories VALUES ('m2', 'written mid-run')");
	expect(
		store.query("SELECT body FROM memories WHERE id = 'm2'").get(),
	).toEqual({ body: "written mid-run" });
	store.close();
	expect(existsSync(freshGhost)).toBe(true);
	expect(existsSync(victim)).toBe(false);
});

test("OTTR-1179: an aged-out in-use marker stops protecting the copy", () => {
	const workerA = freshDir("worker-live2");
	const ids = selfIds();
	const turnHome = prepareTurnHome(freshDir("homes"), "prune-aged", ids);
	const layerX = join(workerA, ".alate", "layers", "693b38b5b400-128");
	mkdirSync(join(layerX, ".omp", "agent"), { recursive: true });
	writeFileSync(join(layerX, ".omp", "agent", "agent.db"), "store");
	const env: Record<string, string | undefined> = { HOME: layerX };
	applyTurnHomeEnv(env, { workerHome: workerA, turnHome, ids });
	const copyX = join(turnHome.layers, "693b38b5b400-128");
	const markerX = join(turnHome.layers, "693b38b5b400-128.inuse");
	expect(existsSync(markerX)).toBe(true);

	// The turn ends; a day passes. A ghost marker whose copy is long gone
	// rides along at the same age. The next copy for the project from a
	// disjoint home reclaims the copy, its marker and the ghost, so the
	// volume still stays bounded.
	const past = Date.now() - 25 * 60 * 60 * 1000;
	touchMtime(markerX, past);
	const ghost = join(turnHome.layers, "693b38b5b400-126.inuse");
	writeFileSync(ghost, "in-use\n");
	touchMtime(ghost, past);
	const workerB = freshDir("worker-aged");
	const layerY = join(workerB, ".alate", "layers", "693b38b5b400-133");
	mkdirSync(layerY, { recursive: true });
	const env2: Record<string, string | undefined> = { HOME: layerY };
	applyTurnHomeEnv(env2, { workerHome: workerB, turnHome, ids });

	expect(existsSync(copyX)).toBe(false);
	expect(existsSync(markerX)).toBe(false);
	expect(existsSync(ghost)).toBe(false);
	// The wave's own copy landed.
	expect(existsSync(join(turnHome.layers, "693b38b5b400-133"))).toBe(true);
});

test("OTTR-1179: a pinned copy survives concurrent ensures with disjoint worker homes", () => {
	const ids = selfIds();
	const turnHome = prepareTurnHome(freshDir("homes"), "prune-concurrent", ids);
	const workerA = freshDir("worker-pin");
	const layerX = join(workerA, ".alate", "layers", "693b38b5b400-127");
	mkdirSync(join(layerX, ".omp", "agent"), { recursive: true });
	writeFileSync(join(layerX, ".omp", "agent", "agent.db"), "store");
	// Turn 1 runs on the shared copy of X.
	expect(ensureLayerCopy(layerX, turnHome, workerA, ids)).toBe(
		join(turnHome.layers, "693b38b5b400-127"),
	);

	// A wave of turns starts on the same project, each from its own worker
	// home whose alate set never held X (disjoint homes).
	for (const [i, id] of [
		"693b38b5b400-129",
		"693b38b5b400-130",
		"693b38b5b400-131",
	].entries()) {
		const workerHome = freshDir(`worker-wave-${i}`);
		const layerDir = join(workerHome, ".alate", "layers", id);
		mkdirSync(layerDir, { recursive: true });
		expect(ensureLayerCopy(layerDir, turnHome, workerHome, ids)).toBe(
			join(turnHome.layers, id),
		);
	}

	// Turn 1's copy and its omp store survive the whole wave.
	const copyX = join(turnHome.layers, "693b38b5b400-127");
	expect(existsSync(copyX)).toBe(true);
	expect(readFileSync(join(copyX, ".omp", "agent", "agent.db"), "utf8")).toBe(
		"store",
	);
});

test("OTTR-1179: a turn start fails closed when the marker cannot be written", () => {
	const workerA = freshDir("worker-fail");
	const ids = selfIds();
	const turnHome = prepareTurnHome(freshDir("homes"), "prune-failclosed", ids);
	const layerX = join(workerA, ".alate", "layers", "693b38b5b400-127");
	mkdirSync(join(layerX, ".omp", "agent"), { recursive: true });
	writeFileSync(join(layerX, ".omp", "agent", "agent.db"), "store");
	applyTurnHomeEnv({ HOME: layerX }, { workerHome: workerA, turnHome, ids });
	const copyX = join(turnHome.layers, "693b38b5b400-127");
	// An unprotected victim rides along: a running prune would delete it.
	const victim = join(turnHome.layers, "693b38b5b400-130");
	mkdirSync(victim, { recursive: true });
	// The next start's marker write cannot land (as on a full volume): the
	// marker path is a directory. The start must fail, not run unprotected.
	const workerB = freshDir("worker-fail2");
	const layerY = join(workerB, ".alate", "layers", "693b38b5b400-131");
	mkdirSync(layerY, { recursive: true });
	mkdirSync(join(turnHome.layers, "693b38b5b400-131.inuse"), {
		recursive: true,
	});
	expect(() => ensureLayerCopy(layerY, turnHome, workerB, ids, 50)).toThrow();
	// The failed start deleted nothing: its prune never ran.
	expect(existsSync(copyX)).toBe(true);
	expect(existsSync(victim)).toBe(true);
	// With the marker writable again, the start succeeds and the healthy
	// prune reclaims the unprotected victim while the fresh marker keeps X.
	rmSync(join(turnHome.layers, "693b38b5b400-131.inuse"), {
		recursive: true,
		force: true,
	});
	expect(ensureLayerCopy(layerY, turnHome, workerB, ids, 50)).toBe(
		join(turnHome.layers, "693b38b5b400-131"),
	);
	expect(existsSync(victim)).toBe(false);
	expect(existsSync(copyX)).toBe(true);
});

test("OTTR-1179: a prune decision waits for the layers lock and re-reads state under it", () => {
	const workerA = freshDir("worker-locka");
	const ids = selfIds();
	const turnHome = prepareTurnHome(freshDir("homes"), "prune-lock", ids);
	const layerX = join(workerA, ".alate", "layers", "693b38b5b400-127");
	mkdirSync(join(layerX, ".omp", "agent"), { recursive: true });
	writeFileSync(join(layerX, ".omp", "agent", "agent.db"), "store");
	ensureLayerCopy(layerX, turnHome, workerA, ids, 50);
	const copyX = join(turnHome.layers, "693b38b5b400-127");
	// Age the marker: the next decision would delete the copy and the marker.
	touchMtime(
		join(turnHome.layers, "693b38b5b400-127.inuse"),
		Date.now() - 25 * 60 * 60 * 1000,
	);
	// Worker B holds the decision lock mid-section. A disjoint-home start
	// must fail closed on its wait budget rather than run its decision, so
	// nothing is deleted and no refreshed marker is dropped behind B's back.
	const held = holdLock(join(turnHome.layers, "in-use.lock"), 0);
	try {
		const workerB = freshDir("worker-lockb");
		const layerY = join(workerB, ".alate", "layers", "693b38b5b400-134");
		mkdirSync(layerY, { recursive: true });
		expect(() => ensureLayerCopy(layerY, turnHome, workerB, ids, 30)).toThrow();
		expect(existsSync(copyX)).toBe(true);
	} finally {
		held.release();
	}
	// With the lock free, the decision runs and re-reads the CURRENT state:
	// the aged marker's copy and marker go, the wave's own copy lands.
	const workerB = freshDir("worker-lockb2");
	const layerY = join(workerB, ".alate", "layers", "693b38b5b400-134");
	mkdirSync(layerY, { recursive: true });
	expect(ensureLayerCopy(layerY, turnHome, workerB, ids, 50)).toBe(
		join(turnHome.layers, "693b38b5b400-134"),
	);
	expect(existsSync(copyX)).toBe(false);
	expect(existsSync(join(turnHome.layers, "693b38b5b400-134.inuse"))).toBe(
		true,
	);
});

/**
 * OTTR-1210: a provision's protection ends with its run. Ten provisions in a
 * row, each run finished before the next starts, leave one copy per project —
 * whatever alate still holds in the shared home, and however fresh the
 * previous provisions were.
 */
test("ten provisions with no turn in flight end with one copy", () => {
	const ids = selfIds();
	const workerHome = freshDir("worker-bound");
	const shared = join(workerHome, ".alate", "layers");
	mkdirSync(shared, { recursive: true });
	const provision = (turnHome: TurnHome, id: string): void => {
		const layerDir = join(shared, id);
		mkdirSync(join(layerDir, ".omp", "agent"), { recursive: true });
		writeFileSync(join(layerDir, ".omp", "agent", "agent.db"), "store");
		const token = newLayerToken();
		// The run starts: the copy lands and the marker gains its line.
		expect(
			ensureLayerCopy(layerDir, turnHome, workerHome, ids, 50, token),
		).toBe(join(turnHome.layers, id));
		// The run ends before the next provision starts.
		releaseLayerCopyUse(turnHome.layers, id, token);
	};
	const homes: [TurnHome, string][] = [
		[selfTurnHome("bound-a"), "693b38b5b400-20"],
		[selfTurnHome("bound-b"), "693b38b5b400-30"],
	];
	// Ten provisions per project; every source layer stays in the shared
	// home, so retention cannot ride on it.
	for (const [turnHome, base] of homes) {
		for (let i = 0; i < 10; i++) provision(turnHome, `${base}${i}`);
	}
	// One final copy per project: the last pin. Its released marker is gone.
	for (const [turnHome, base] of homes) {
		const names = readdirSync(turnHome.layers).filter(
			(n) => n !== "in-use.lock",
		);
		expect(names).toEqual([`${base}9`]);
	}
});

/**
 * OTTR-1210: a live turn's marker keeps its copy whatever the copy's age and
 * whatever alate did to the source layer; the moment the run releases, the
 * next provision for the project reclaims the copy.
 */
test("a live in-use marker keeps its copy, a released one goes", () => {
	const ids = selfIds();
	const turnHome = selfTurnHome("bound-live");
	const workerHome = freshDir("worker-bound-live");
	const shared = join(workerHome, ".alate", "layers");
	mkdirSync(shared, { recursive: true });
	const makeLayer = (id: string): string => {
		const layerDir = join(shared, id);
		mkdirSync(join(layerDir, ".omp", "agent"), { recursive: true });
		writeFileSync(join(layerDir, ".omp", "agent", "agent.db"), "store");
		return layerDir;
	};
	// Turn 1 starts on X and stays live.
	const tokenX = newLayerToken();
	expect(
		ensureLayerCopy(
			makeLayer("693b38b5b400-141"),
			turnHome,
			workerHome,
			ids,
			50,
			tokenX,
		),
	).toBe(join(turnHome.layers, "693b38b5b400-141"));
	const copyX = join(turnHome.layers, "693b38b5b400-141");
	// Alate deletes the source layer and the copy itself ages past a day;
	// the live marker must keep the copy all the same.
	rmSync(join(shared, "693b38b5b400-141"), { recursive: true, force: true });
	touchMtime(copyX, Date.now() - 25 * 60 * 60 * 1000);
	// A finished provision for the same project lands its own copy.
	const tokenY = newLayerToken();
	ensureLayerCopy(
		makeLayer("693b38b5b400-142"),
		turnHome,
		workerHome,
		ids,
		50,
		tokenY,
	);
	releaseLayerCopyUse(turnHome.layers, "693b38b5b400-142", tokenY);
	// The live turn's copy survives the finished provision's decision; the
	// finished provision's own copy goes at the next provision's prune.
	expect(existsSync(copyX)).toBe(true);
	// Turn 1 ends; the next provision reclaims X and the finished copy too.
	releaseLayerCopyUse(turnHome.layers, "693b38b5b400-141", tokenX);
	const tokenZ = newLayerToken();
	ensureLayerCopy(
		makeLayer("693b38b5b400-143"),
		turnHome,
		workerHome,
		ids,
		50,
		tokenZ,
	);
	expect(existsSync(copyX)).toBe(false);
	expect(existsSync(join(turnHome.layers, "693b38b5b400-142"))).toBe(false);
	expect(existsSync(join(turnHome.layers, "693b38b5b400-143"))).toBe(true);
});

function statOf(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

function touchMtime(path: string, pastMs: number): void {
	const st = statOf(path);
	if (st === null) return;
	const seconds = pastMs / 1000;
	utimesSync(path, seconds, seconds);
}

rootTest("retargetCacheLinks skips foreign and relative links", () => {
	const workerHome = freshDir("worker-home2");
	const turnHome = freshTurnHome("ret-proj");
	const copyDir = freshDir("copy-dir");
	mkdirSync(join(workerHome, ".cache"), { recursive: true });
	symlinkSync(join(workerHome, ".cache"), join(copyDir, ".cache"));
	symlinkSync("../../elsewhere", join(copyDir, ".npm"));
	writeFileSync(join(copyDir, ".bun"), "a plain file");

	retargetCacheLinks(copyDir, turnHome.home, workerHome);
	expect(readlinkSync(join(copyDir, ".cache"))).toBe(
		join(turnHome.home, ".cache"),
	);
	// Relative link: untouched (stays layer content as shipped).
	expect(readlinkSync(join(copyDir, ".npm"))).toBe("../../elsewhere");
	// A plain file is never replaced.
	expect(lstatSync(join(copyDir, ".bun")).isSymbolicLink()).toBe(false);
});

rootTest("prepareRunWorkspace chowns cwd and the project git dir", () => {
	const ws = freshDir("ws");
	const ids = projectTurnUid("ws-proj");
	const main = join(ws, "main");
	mkdirSync(main, { recursive: true });
	const git = (...argv: string[]) => {
		const r = Bun.spawnSync(["git", "-C", main, ...argv], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
		});
		if (r.exitCode !== 0)
			throw new Error(`git ${argv.join(" ")} failed: ${r.stderr.toString()}`);
	};
	git("init", "-b", "main");
	git("config", "user.email", "t@t");
	git("config", "user.name", "t");
	writeFileSync(join(main, "f.txt"), "x\n");
	git("add", ".");
	git("commit", "-m", "init", "--no-gpg-sign");
	git("worktree", "add", join(main, ".worktrees", "card-1"));

	const cwd = join(main, ".worktrees", "card-1");
	prepareRunWorkspace(cwd, ids, ws);
	expect(statSync(cwd).uid).toBe(ids.uid);
	expect(statSync(cwd).mode & 0o777).toBe(0o700);
	// The project dir (the git dir's parent) is closed for other projects: the
	// protected layout makes it root:gid 0750, so only the turn gid traverses it.
	expect(statSync(main).mode & 0o7777).toBe(0o750);
	expect(statSync(main).uid).toBe(0);
	expect(statSync(main).gid).toBe(ids.gid);
	expect(statSync(join(main, ".git")).uid).toBe(0);
	expect(statSync(join(main, ".git")).mode & 0o7777).toBe(0o750);
	// The uid owns the git parts it must write into, worktree gitdir included.
	expect(statSync(join(main, ".git", "objects")).uid).toBe(ids.uid);
	const wtGitDir = readFileSync(join(cwd, ".git"), "utf8")
		.replace("gitdir: ", "")
		.trim();
	expect(statSync(wtGitDir).uid).toBe(ids.uid);
	// A main-checkout run (cwd is the project dir) without mainFiles gets the
	// same protected layout: a closed project dir, a root-owned working tree.
	prepareRunWorkspace(main, ids, ws);
	expect(statSync(main).uid).toBe(0);
	expect(statSync(main).gid).toBe(ids.gid);
	expect(statSync(main).mode & 0o7777).toBe(0o750);
	expect(statSync(join(main, ".git")).uid).toBe(0);
	expect(statSync(join(main, ".git")).gid).toBe(ids.gid);
	expect(statSync(join(main, ".git")).mode & 0o7777).toBe(0o750);
	expect(statSync(join(main, ".git", "HEAD")).uid).toBe(0);
	expect(statSync(join(main, "f.txt")).uid).toBe(0);
	expect(statSync(join(main, ".worktrees")).uid).toBe(0);
	expect(statSync(join(main, ".git", MAIN_PROTECTED_MARKER)).uid).toBe(0);
	// A planted `.git` pointer is never followed: the common dir comes from the
	// board layout (<workspace>/<project>/.git), so this stays uid-owned only.
	expect(existsSync(join(main, ".git", "planted-marker"))).toBe(false);

	// A cwd outside the workspace root fails the run (fail closed).
	expect(() =>
		prepareRunWorkspace(join(freshDir("elsewhere"), "main"), ids, ws),
	).toThrow(/not under/);
	// A project dir without a git dir fails too.
	const noGit = join(ws, "no-git-proj");
	mkdirSync(join(noGit, "wt"), { recursive: true });
	expect(() => prepareRunWorkspace(join(noGit, "wt"), ids, ws)).toThrow(
		/missing workspace entry/,
	);
});

(isRoot ? test.skip : test)(
	"prepareRunWorkspace as the project uid itself (non-root) applies no layout",
	() => {
		const ws = freshDir("ws-self");
		const ids = selfIds();
		const main = join(ws, "self-proj");
		mkdirSync(main);
		const git = (...argv: string[]) => {
			const r = Bun.spawnSync(
				[
					"git",
					"-C",
					main,
					"-c",
					"user.name=fixture",
					"-c",
					"user.email=fixture@localhost",
					...argv,
				],
				{
					stdout: "pipe",
					stderr: "pipe",
					env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
				},
			);
			if (r.exitCode !== 0)
				throw new Error(`git ${argv.join(" ")} failed: ${r.stderr.toString()}`);
		};
		git("init", "-b", "main");
		writeFileSync(join(main, "f.txt"), "x\n");
		git("add", ".");
		git("commit", "-m", "init", "--no-gpg-sign");
		const wt = join(main, ".worktrees", "c1");
		git("worktree", "add", "-b", "ott/c1", wt);

		for (const cwd of [main, wt]) {
			prepareRunWorkspace(cwd, ids, ws, "self-proj");
			expect(statSync(main).uid).toBe(ids.uid);
			expect(statSync(main).mode & 0o7777).toBe(0o700);
			expect(statSync(join(main, ".git")).uid).toBe(ids.uid);
			expect(statSync(join(main, ".git")).mode & 0o7777).toBe(0o700);
			expect(statSync(cwd).mode & 0o7777).toBe(0o700);
			expect(existsSync(join(main, ".git", MAIN_PROTECTED_MARKER))).toBe(false);
		}
	},
);

rootTest(
	"a planted .worktrees symlink fails the run and is never chowned",
	() => {
		const ws = freshDir("plant-ws");
		const ids = projectTurnUid("plant-proj");
		// The project tree after a first takeover: uid-owned project dir and
		// worktree; a victim tree outside the project stays root-owned.
		const main = join(ws, "main");
		const wt = join(main, ".worktrees", "card-1");
		mkdirSync(join(main, ".git"), { recursive: true });
		mkdirSync(wt, { recursive: true });
		chownTree(ws, ids);
		chmodSync(main, 0o700);
		const outside = freshDir("plant-outside");
		const victim = join(outside, "victim.txt");
		writeFileSync(victim, "v\n");
		chmodSync(victim, 0o644);
		// The uid swaps `.worktrees` for a symlink into a world-traversable dir.
		renameSync(join(main, ".worktrees"), join(main, ".worktrees-real"));
		mkdirSync(join(main, ".worktrees-real", "card-1", "deeper"), {
			recursive: true,
		});
		symlinkSync(outside, join(main, ".worktrees"));

		// The run fails closed before any chown.
		expect(() =>
			prepareRunWorkspace(
				join(main, ".worktrees", "card-1", "deeper"),
				ids,
				ws,
			),
		).toThrow(/planted entry/);
		// The victim outside the project was never touched.
		expect(statSync(victim).uid).not.toBe(ids.uid);
		// A planted `.git` symlink is refused the same way.
		renameSync(join(main, ".git"), join(main, ".git-real"));
		symlinkSync(outside, join(main, ".git"));
		expect(() => prepareRunWorkspace(main, ids, ws)).toThrow(/planted entry/);
		expect(statSync(victim).uid).not.toBe(ids.uid);
	},
);

describe("main checkout guard layout (OTTR-1365)", () => {
	test("layoutRole classifies paths relative to the project dir", () => {
		const table: [string, string][] = [
			["", "closed"],
			[".worktrees", "closed"],
			[".worktrees/c1/src/a.ts", "turn"],
			[".git", "closed"],
			[".git/refs", "sticky"],
			[".git/logs", "sticky"],
			[".git/logs/refs", "sticky"],
			[".git/refs/heads", "closed"],
			[".git/logs/refs/heads", "closed"],
			[".git/refs/heads/main", "server"],
			[".git/refs/heads/ott", "turn"],
			[".git/refs/heads/ott/x", "turn"],
			[".git/refs/heads/ottx", "server"],
			[".git/logs/refs/heads/ott/x", "turn"],
			[".git/refs/remotes/origin/main", "turn"],
			[".git/logs/refs/remotes/origin/main", "turn"],
			[".git/refs/tags/v1", "server"],
			[".git/refs/stash", "server"],
			[".git/objects/ab", "turn"],
			[".git/objects", "turn"],
			[".git/lfs/objects/x", "turn"],
			[".git/rr-cache/x", "turn"],
			[".git/worktrees", "sticky"],
			[".git/worktrees/ottr-rel-run", "server"],
			[".git/worktrees/ottr-rel-run/commondir", "server"],
			[".git/worktrees/ottr-rel-run/deep/x", "server"],
			[".git/worktrees/ottr-relx", "turn"],
			[".git/worktrees/c1", "turn"],
			[".git/worktrees/x/logs/HEAD", "turn"],
			[".git/HEAD", "server"],
			[".git/config", "server"],
			[".git/index", "server"],
			[".git/packed-refs", "server"],
			[".git/packed-refs.lock", "server"],
			[".git/logs/HEAD", "server"],
			[".git/hooks/pre-commit", "server"],
			[".git/info", "server"],
			[".git/info/exclude", "turn"],
			[".git/info/excludes", "server"],
			[`.git/${MAIN_PROTECTED_MARKER}`, "server"],
			["src/a.ts", "server"],
			["objects/ab", "server"],
			["constructor", "server"],
		];
		for (const [rel, role] of table)
			expect([rel, layoutRole(rel)]).toEqual([rel, role]);
	});

	(isRoot ? test.skip : test)(
		"layoutOwnerDrift returns [] when not root",
		() => {
			const dir = freshDir("drift-nonroot");
			mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
			writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
			// This uid owns everything, which is drift under either layout for any
			// turn uid; a non-root caller still reports nothing.
			expect(layoutOwnerDrift(dir, projectTurnUid("drift-nonroot"))).toEqual(
				[],
			);
		},
	);

	/** Fixture git as this process's uid: explicit cwd and identity, never the
	 * code under test. Reports instead of throwing. */
	function gitResult(cwd: string, ...argv: string[]) {
		const r = Bun.spawnSync(
			[
				"git",
				"-c",
				"user.name=fixture",
				"-c",
				"user.email=fixture@localhost",
				...argv,
			],
			{
				cwd,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...fixtureGitEnv(),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			},
		);
		return {
			exitCode: r.exitCode,
			stdout: r.stdout.toString(),
			stderr: r.stderr.toString(),
		};
	}

	/** gitResult that throws on a failure and returns the trimmed stdout. */
	function fixtureGit(cwd: string, ...argv: string[]): string {
		const r = gitResult(cwd, ...argv);
		if (r.exitCode !== 0)
			throw new Error(`git ${argv.join(" ")} failed: ${r.stderr}`);
		return r.stdout.trim();
	}

	/** A command as the turn uid, the same setpriv drop the runtime tests use.
	 *  Git rides its absolute path: the dropped uid's PATH lookup has failed on
	 *  some hosts (the OTTR-1353 root-runner report), and the absolute binary
	 *  removes the lookup from the equation. */
	function asTurn(
		ids: TurnIdentity,
		cwd: string,
		argv: string[],
	): { exitCode: number | null; stderr: string } {
		// The dropped uid's exec has failed on PATH lookup for a bare "git" on
		// some hosts: pin the absolute binary and a writable TMPDIR.
		const gitBin = Bun.which("git") || "git";
		const [head, ...rest] = argv;
		const droppedArgv = head === "git" ? [gitBin, ...rest] : argv;
		const r = Bun.spawnSync(
			[
				"setpriv",
				"--reuid",
				String(ids.uid),
				"--regid",
				String(ids.gid),
				"--clear-groups",
				...droppedArgv,
			],
			{
				cwd,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					TMPDIR: "/tmp",
					HOME: "/nonexistent",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			},
		);
		return { exitCode: r.exitCode, stderr: r.stderr.toString() };
	}

	/** The turn's git as a real turn runs it: no safe.directory, because the
	 * pinned turn gitconfig sets none. In a card worktree git checks only the
	 * worktree, its `.git` file and `.git/worktrees/<id>`, all uid-owned. */
	function turnGit(ids: TurnIdentity, cwd: string, ...argv: string[]) {
		return asTurn(ids, cwd, [
			"git",
			"-c",
			"user.name=turn",
			"-c",
			"user.email=turn@localhost",
			...argv,
		]);
	}

	/** A turn's commit in the protected main checkout fails and main does not
	 * move. Without safe.directory git's dubious-ownership check (root-owned
	 * main) can refuse first, so a second try with the trust pin proves the
	 * file layout refuses it too. */
	function expectMainCommitRefused(
		ids: TurnIdentity,
		main: string,
		tip: (ref: string) => string,
	): void {
		const before = tip("refs/heads/main");
		const plain = turnGit(ids, main, "commit", "--allow-empty", "-m", "stray");
		expect(plain.exitCode).not.toBe(0);
		expect(tip("refs/heads/main")).toBe(before);
		const trusted = turnGit(
			ids,
			main,
			"-c",
			"safe.directory=*",
			"commit",
			"--allow-empty",
			"-m",
			"stray",
		);
		expect(trusted.exitCode).not.toBe(0);
		expect(trusted.stderr).toContain("Permission denied");
		expect(tip("refs/heads/main")).toBe(before);
	}

	/** A real repo with a main branch and a linked worktree at .worktrees/c1
	 * on ott/c1, under a cross-uid workspace root. */
	function layoutFixture(project: string) {
		const ws = freshDir(`layout-${project}`, true);
		const main = join(ws, project);
		mkdirSync(main);
		fixtureGit(main, "init", "-b", "main");
		writeFileSync(join(main, "f.txt"), "x\n");
		fixtureGit(main, "add", "f.txt");
		fixtureGit(main, "commit", "-m", "init");
		const wt = join(main, ".worktrees", "c1");
		fixtureGit(main, "worktree", "add", "-b", "ott/c1", wt);
		const tip = (ref: string) => fixtureGit(main, "rev-parse", ref);
		return { ws, main, wt, ids: projectTurnUid(project), tip };
	}

	rootTest(
		"a killed board's stale admin index.lock survives the layout walk and a read clears it",
		async () => {
			const f = layoutFixture("lock-settle");
			const lock = join(f.main, ".git", "worktrees", "c1", "index.lock");
			// A board process killed mid-run left its lock: root's, an hour old.
			writeFileSync(lock, "killed board\n");
			const old = new Date(Date.now() - 60 * 60_000);
			utimesSync(lock, old, old);

			// Any card of the project starts. The turn-part walk must skip the
			// board's own lock: a chown here would make it the turn's, and the
			// owner rule of openGitStub could never match it again. The owner
			// read fails this test without the layout fix.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "lock-settle");
			expect(statSync(lock).uid).toBe(0);

			// An anchored read (a merge turn's settle, a work turn's status)
			// clears the provably dead lock at the stub open, so no board write
			// has to come first.
			const s = await openGitStub(f.wt, false, gitAnchor(f.main, f.wt));
			if (!("run" in s)) throw new Error(`no stub: ${s.stderr}`);
			try {
				const r = await s.run(["status", "--porcelain"]);
				expect(r.code, r.stderr).toBe(0);
			} finally {
				s.close();
			}
			expect(existsSync(lock)).toBe(false);

			// The turn's git works again: the add takes the freed lock name.
			writeFileSync(join(f.wt, "n.txt"), "new\n");
			const add = turnGit(f.ids, f.wt, "add", "n.txt");
			expect(add.exitCode, add.stderr).toBe(0);
		},
	);

	rootTest(
		"the turn uid commits on its card branch but cannot move main",
		() => {
			const f = layoutFixture("layout-proj");
			chownTree(f.wt, f.ids);
			protectMainCheckout(f.main, f.ids);
			expect(statSync(join(f.main, ".git", MAIN_PROTECTED_MARKER)).uid).toBe(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			const mainTip = f.tip("refs/heads/main");
			const cardTip = f.tip("refs/heads/ott/c1");

			const commit = turnGit(
				f.ids,
				f.wt,
				"commit",
				"--allow-empty",
				"-m",
				"card",
			);
			expect(commit.exitCode, `git stderr: ${commit.stderr}`).toBe(0);
			expect(f.tip("refs/heads/ott/c1")).not.toBe(cardTip);

			const update = turnGit(
				f.ids,
				f.wt,
				"update-ref",
				"refs/heads/main",
				"HEAD",
			);
			expect(update.exitCode).not.toBe(0);
			expect(update.stderr).toContain("refs/heads/main");
			expect(f.tip("refs/heads/main")).toBe(mainTip);

			expectMainCommitRefused(f.ids, f.main, f.tip);

			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf y > f.txt"]).exitCode,
			).not.toBe(0);
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf y > new.txt"]).exitCode,
			).not.toBe(0);
			expect(readFileSync(join(f.main, "f.txt"), "utf8")).toBe("x\n");
			expect(existsSync(join(f.main, "new.txt"))).toBe(false);
		},
	);

	rootTest(
		"the reserved release-scratch admin entry stays root's through a worktree run (OTTR-1407)",
		() => {
			const f = layoutFixture("layout-seal");
			// A fake reserved entry, planted the way a work turn could (it can
			// create names in the group-writable parent) and owned by the turn uid
			// before any layout run.
			const reserved = join(f.main, ".git", "worktrees", "ottr-rel-fake");
			mkdirSync(reserved, { recursive: true });
			writeFileSync(join(reserved, "commondir"), "../..\n");
			chownTree(reserved, f.ids);
			protectMainCheckout(f.main, f.ids);
			const worktrees = join(f.main, ".git", "worktrees");
			const wtSt = statSync(worktrees);
			expect(wtSt.uid).toBe(0);
			expect(wtSt.gid).toBe(f.ids.gid);
			expect(wtSt.mode & 0o7777).toBe(0o1770);
			// The walk claimed the planted reserved entry for the server and
			// stripped group and other write; the card entry stays the uid's.
			expect(statSync(reserved).uid).toBe(0);
			expect(statSync(join(reserved, "commondir")).uid).toBe(0);
			expect(statSync(join(reserved, "commondir")).mode & 0o777).toBe(0o644);
			expect(statSync(join(worktrees, "c1")).uid).toBe(f.ids.uid);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			// The turn uid can neither rewrite the reserved entry's commondir nor
			// move or remove the entry, in the sticky root-owned parent.
			expect(
				asTurn(f.ids, f.main, [
					"sh",
					"-c",
					`echo decoy > ${join(reserved, "commondir")}`,
				]).exitCode,
			).not.toBe(0);
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", `mv ${reserved} ${reserved}.swiped`])
					.exitCode,
			).not.toBe(0);
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", `rmdir ${reserved}`]).exitCode,
			).not.toBe(0);
			// ...but it still creates and removes its own worktree, twice over:
			// once beside the residue, once after the reserved entry is gone.
			const turnSpace = join(f.ws, "turn-space");
			mkdirSync(turnSpace);
			chownTree(turnSpace, f.ids);
			const pin = ["-c", `safe.directory=${f.main}`];
			for (const name of ["tw1", "tw2"]) {
				const turnWt = join(turnSpace, name);
				const add = turnGit(
					f.ids,
					f.main,
					...pin,
					"worktree",
					"add",
					"-q",
					"--detach",
					turnWt,
					f.tip("refs/heads/ott/c1"),
				);
				expect(add.exitCode, `git stderr: ${add.stderr}`).toBe(0);
				expect(statSync(join(worktrees, name)).uid).toBe(f.ids.uid);
				const rm = turnGit(
					f.ids,
					f.main,
					...pin,
					"worktree",
					"remove",
					"--force",
					turnWt,
				);
				expect(rm.exitCode).toBe(0);
				expect(existsSync(join(worktrees, name))).toBe(false);
			}
		},
	);

	rootTest(
		"ensureWorktreesParent creates and seals the worktrees parent the scratch needs (OTTR-1407)",
		() => {
			const ids = projectTurnUid("layout-ensure");
			// A repo whose worktrees parent is absent: git removes the dir when its
			// last entry goes, and the next worktree add would recreate it
			// unprocessed (root's umask, no sticky bit).
			const ws = freshDir("layout-ensure", true);
			const main = join(ws, "proj");
			mkdirSync(main);
			fixtureGit(main, "init", "-b", "main");
			fixtureGit(main, "commit", "--allow-empty", "-m", "init");
			const parent = join(main, ".git", "worktrees");
			expect(existsSync(parent)).toBe(false);
			ensureWorktreesParent(main, ids);
			const st = statSync(parent);
			expect(st.uid).toBe(0);
			expect(st.gid).toBe(ids.gid);
			expect(st.mode & 0o7777).toBe(0o1770);
			// A parent an older git created unprocessed (root's umask, no sticky
			// bit) is sealed in place, not just created.
			chmodSync(parent, 0o755);
			chownSync(parent, 0, 0);
			ensureWorktreesParent(main, ids);
			expect(statSync(parent).mode & 0o7777).toBe(0o1770);
			expect(statSync(parent).gid).toBe(ids.gid);
			// A planted symlink where the parent belongs fails the run instead of
			// following the link.
			rmSync(parent, { recursive: true, force: true });
			symlinkSync(join(ws, "elsewhere"), parent);
			expect(() => ensureWorktreesParent(main, ids)).toThrow(/refusing/);
			// With the parent sealed, the turn uid can use it like any work turn:
			// a real worktree add creates its own entry and remove drops it again.
			rmSync(parent, { force: true });
			ensureWorktreesParent(main, ids);
			const turnSpace = join(ws, "turn-space");
			mkdirSync(turnSpace);
			chownTree(turnSpace, ids);
			const sha = fixtureGit(main, "rev-parse", "HEAD");
			const add = turnGit(
				ids,
				main,
				"-c",
				`safe.directory=${main}`,
				"worktree",
				"add",
				"-q",
				"--detach",
				join(turnSpace, "tw"),
				sha,
			);
			expect(add.exitCode, `git stderr: ${add.stderr}`).toBe(0);
			expect(statSync(join(parent, "tw")).uid).toBe(ids.uid);
			const rm = turnGit(
				ids,
				main,
				"-c",
				`safe.directory=${main}`,
				"worktree",
				"remove",
				"--force",
				join(turnSpace, "tw"),
			);
			expect(rm.exitCode).toBe(0);
			// The second uid's removal takes its own entry; the root-owned parent
			// survives it, because the uid owns neither the parent nor the
			// root-owned .git that holds it.
			expect(existsSync(join(parent, "tw"))).toBe(false);
			expect(existsSync(parent)).toBe(true);
			// The empty parent's cleanup is a root operation (git's
			// delete-if-empty runs with the cleanup's uid). After it, the next
			// ensure re-creates and seals the parent again.
			rmdirSync(parent);
			expect(existsSync(parent)).toBe(false);
			ensureWorktreesParent(main, ids);
			expect(statSync(parent).mode & 0o7777).toBe(0o1770);
		},
	);

	rootTest(
		"agent-data: a main-checkout run opens only its mainFiles, and the next worktree run takes them back",
		() => {
			const f = layoutFixture("agent-data");
			const marker = join(f.main, ".git", MAIN_PROTECTED_MARKER);
			const mainTip = f.tip("refs/heads/main");
			const agents = join(f.main, "AGENTS.md");
			const write = (text: string, name: string) =>
				asTurn(f.ids, f.main, [
					"sh",
					"-c",
					'printf "%s" "$1" > "$2"',
					"sh",
					text,
					name,
				]).exitCode;
			const interview = () =>
				prepareRunWorkspace(f.main, f.ids, f.ws, "agent-data", {
					mainFiles: ["AGENTS.md"],
				});

			prepareRunWorkspace(f.wt, f.ids, f.ws, "agent-data");
			expect(existsSync(marker)).toBe(true);
			expectMainCommitRefused(f.ids, f.main, f.tip);

			// A grill, scout or inbox run (no mainFiles): the main working tree
			// stays closed, and the marker stays.
			prepareRunWorkspace(f.main, f.ids, f.ws, "agent-data");
			expect(statSync(marker).uid).toBe(0);
			expect(statSync(f.main).mode & 0o7777).toBe(0o750);
			expect(write("y", "f.txt")).not.toBe(0);
			expect(write("n", "new.txt")).not.toBe(0);
			expect(existsSync(join(f.main, "new.txt"))).toBe(false);
			expectMainCommitRefused(f.ids, f.main, f.tip);

			// An interview with AGENTS.md absent: the sticky project dir lets the
			// turn create it, but not write a tracked file or rename `.git`.
			interview();
			expect(existsSync(marker)).toBe(false);
			expect(statSync(f.main).uid).toBe(0);
			expect(statSync(f.main).mode & 0o7777).toBe(0o1770);
			expect(write("rules", "AGENTS.md")).toBe(0);
			expect(write("y", "f.txt")).not.toBe(0);
			expect(asTurn(f.ids, f.main, ["mv", ".git", "x"]).exitCode).not.toBe(0);
			expect(existsSync(join(f.main, ".git", "HEAD"))).toBe(true);
			expect(existsSync(join(f.main, "x"))).toBe(false);
			expectMainCommitRefused(f.ids, f.main, f.tip);

			// The next worktree run walks the working tree back to root.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "agent-data");
			expect(statSync(marker).uid).toBe(0);
			expect(statSync(f.main).mode & 0o7777).toBe(0o750);
			expect(statSync(agents).uid).toBe(0);
			expect(write("z", "AGENTS.md")).not.toBe(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);

			// An interview with AGENTS.md present: only that file opens. The
			// project dir is sticky, so a save through a temp file plus a rename
			// works, but root's entries cannot be replaced or removed.
			interview();
			expect(existsSync(marker)).toBe(false);
			expect(statSync(f.main).mode & 0o7777).toBe(0o1770);
			expect(statSync(agents).uid).toBe(f.ids.uid);
			expect(write("more", "AGENTS.md")).toBe(0);
			expect(write("y", "f.txt")).not.toBe(0);
			expect(
				asTurn(f.ids, f.main, [
					"sh",
					"-c",
					"printf more > .AGENTS.tmp && mv -f .AGENTS.tmp AGENTS.md",
				]).exitCode,
			).toBe(0);
			expect(
				asTurn(f.ids, f.main, [
					"sh",
					"-c",
					"printf y > .f.tmp && mv -f .f.tmp f.txt",
				]).exitCode,
			).not.toBe(0);
			expect(readFileSync(join(f.main, "f.txt"), "utf8")).toBe("x\n");
			expectMainCommitRefused(f.ids, f.main, f.tip);

			prepareRunWorkspace(f.wt, f.ids, f.ws, "agent-data");
			expect(statSync(agents).uid).toBe(0);
			expect(readFileSync(agents, "utf8")).toBe("more");
			expect(f.tip("refs/heads/main")).toBe(mainTip);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);

			// A symlink or a hard-linked file at the name fails the run, and
			// neither the link target nor the other name changes owner.
			const config = join(f.main, ".git", "config");
			rmSync(agents);
			symlinkSync(config, agents);
			expect(interview).toThrow(/turn-uid/);
			expect(statSync(config).uid).toBe(0);
			rmSync(agents);
			linkSync(config, agents);
			expect(interview).toThrow(/plain regular file/);
			expect(statSync(config).uid).toBe(0);
		},
	);

	rootTest(
		"an interview hard link cannot regain the main checkout's AGENTS.md",
		() => {
			const f = layoutFixture("hardlink-repro");
			const agents = join(f.main, "AGENTS.md");
			const link = join(f.main, ".git", "objects", "keep");
			writeFileSync(agents, "v1\n");
			const interview = () =>
				prepareRunWorkspace(f.main, f.ids, f.ws, "hardlink-repro", {
					mainFiles: ["AGENTS.md"],
				});

			// The interview gives AGENTS.md to the turn uid (the normal flow).
			interview();
			expect(statSync(agents).uid).toBe(f.ids.uid);

			// The turn links its file into its own git parts while it owns it
			// (a uid may link a file it owns, protected_hardlinks or not).
			const made = asTurn(f.ids, f.main, [
				"ln",
				"AGENTS.md",
				".git/objects/keep",
			]);
			expect(made.exitCode, `ln stderr: ${made.stderr}`).toBe(0);
			expect(statSync(link).ino).toBe(statSync(agents).ino);
			expect(statSync(agents).nlink).toBe(2);

			// The turn edits the file; the next worktree run must return it to
			// root on a fresh inode, with the edit's content but not the link.
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf pwned > AGENTS.md"])
					.exitCode,
			).toBe(0);
			const before = statSync(agents).ino;

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-repro");
			const after1 = statSync(agents);
			expect(after1.uid).toBe(0);
			expect(after1.nlink).toBe(1);
			expect(after1.ino).not.toBe(before);
			expect(readFileSync(agents, "utf8")).toBe("pwned");
			expect(existsSync(join(f.main, ".git", MAIN_PROTECTED_MARKER))).toBe(
				true,
			);
			// The stale link names only the old turn-uid inode now: writing
			// through it cannot reach AGENTS.md any more, and a direct write
			// on the root-owned name fails.
			expect(statSync(link).uid).toBe(f.ids.uid);
			expect(statSync(link).nlink).toBe(1);
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf late > .git/objects/keep"])
					.exitCode,
			).toBe(0);
			expect(readFileSync(agents, "utf8")).toBe("pwned");
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf y > AGENTS.md"]).exitCode,
			).not.toBe(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);

			// Later worktree runs keep the file at root with one link.
			for (const run of [2, 3]) {
				prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-repro");
				const st = statSync(agents);
				expect(st.uid, `worktree run ${run}`).toBe(0);
				expect(st.nlink).toBe(1);
			}
			expect(readFileSync(agents, "utf8")).toBe("pwned");
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"a hard link left by the old build heals on the owner repair",
		() => {
			const f = layoutFixture("hardlink-heal");
			const agents = join(f.main, "AGENTS.md");
			const link = join(f.main, ".git", "objects", "keep");
			writeFileSync(agents, "rules\n");
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-heal");
			expect(statSync(agents).uid).toBe(0);

			// The state the pre-fix build leaves behind: the shared inode
			// flipped to the turn uid while the marker is present.
			linkSync(agents, link);
			chownSync(agents, f.ids.uid, f.ids.gid);
			expect(statSync(agents).uid).toBe(f.ids.uid);
			expect(statSync(agents).nlink).toBe(2);
			expect(statSync(link).uid).toBe(f.ids.uid);

			// Repair tick 1: the drifted main file is replaced with a fresh
			// root-owned copy instead of chowning the shared inode.
			expect(fixLayoutOwners(f.main, f.ids)).toBe(1);
			const after1 = statSync(agents);
			expect(after1.uid).toBe(0);
			expect(after1.nlink).toBe(1);
			expect(readFileSync(agents, "utf8")).toBe("rules\n");
			expect(statSync(link).ino).not.toBe(after1.ino);
			expect(statSync(link).uid).toBe(f.ids.uid);
			expect(statSync(link).nlink).toBe(1);

			// Repair tick 2: no oscillation, nothing is drifted.
			expect(fixLayoutOwners(f.main, f.ids)).toBe(0);
			expect(statSync(agents).uid).toBe(0);
			expect(statSync(agents).nlink).toBe(1);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);

			// The turn can neither write the file directly nor through the
			// stale link's inode reach it.
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf y > AGENTS.md"]).exitCode,
			).not.toBe(0);
			expect(
				asTurn(f.ids, f.main, ["sh", "-c", "printf y > .git/objects/keep"])
					.exitCode,
			).toBe(0);
			expect(readFileSync(agents, "utf8")).toBe("rules\n");

			// A later worktree run keeps the file at root.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-heal");
			expect(statSync(agents).uid).toBe(0);
			expect(statSync(agents).nlink).toBe(1);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest("a wrong-owner multi-linked file in a turn part is replaced", () => {
		const f = layoutFixture("hardlink-turnpart");
		// Before the first run: the turn-part file has the wrong owner and a
		// second name. The walk replaces the name it reads first with a fresh
		// copy at that name's role's owner instead of chowning the shared
		// inode; the other name keeps the shared inode, its owner and content.
		const exclude = join(f.main, ".git", "info", "exclude");
		const twin = join(f.main, ".git", "info", "exclude-twin");
		const control = join(f.main, ".git", "objects", "control-file");
		writeFileSync(exclude, "excluderules\n");
		linkSync(exclude, twin);
		writeFileSync(control, "x\n");
		const shared = statSync(exclude).ino;

		prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-turnpart");
		const st = statSync(exclude);
		expect(st.uid).toBe(f.ids.uid);
		expect(st.nlink).toBe(1);
		expect(readFileSync(exclude, "utf8")).toBe("excluderules\n");
		// The walk replaces the name it reads first; the other name keeps
		// the shared inode at its own role's owner.
		expect(statSync(twin).ino).not.toBe(st.ino);
		expect([st.ino, statSync(twin).ino]).toContain(shared);
		expect(statSync(twin).uid).toBe(0);
		expect(statSync(twin).nlink).toBe(1);
		expect(readFileSync(twin, "utf8")).toBe("excluderules\n");
		// A single-linked file in the same turn part still opens to the uid.
		expect(statSync(control).uid).toBe(f.ids.uid);
		expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
	});

	rootTest("a local clone's hard-linked objects open to the turn uid", () => {
		const ws = freshDir("hardlink-clone", true);
		const origin = join(ws, "origin");
		mkdirSync(origin);
		fixtureGit(origin, "init", "-b", "main");
		writeFileSync(join(origin, "f.txt"), "clone\n");
		fixtureGit(origin, "add", "f.txt");
		fixtureGit(origin, "commit", "-m", "init");
		const main = join(ws, "cl-proj");
		const ids = projectTurnUid("cl-proj");
		fixtureGit(ws, "clone", "-q", origin, main);
		// A local clone hard-links the objects: the layout hands them to the
		// turn uid without chowning the shared inodes in place.
		const fan = readdirSync(join(main, ".git", "objects")).find((e) =>
			/^[0-9a-f]{2}$/.test(e),
		);
		if (fan === undefined) throw new Error("fixture: no loose objects");
		const name = readdirSync(join(main, ".git", "objects", fan))[0];
		if (name === undefined) throw new Error("fixture: empty object fan");
		const obj = join(main, ".git", "objects", fan, name);
		const srcObj = join(origin, ".git", "objects", fan, name);
		expect(statSync(obj).nlink).toBe(2);
		const shared = statSync(obj).ino;

		protectMainCheckout(main, ids);
		const st = statSync(obj);
		expect(st.uid).toBe(ids.uid);
		expect(st.nlink).toBe(1);
		expect(st.ino).not.toBe(shared);
		// The origin keeps its side of the link: inode, owner and bytes.
		expect(statSync(srcObj).ino).toBe(shared);
		expect(statSync(srcObj).uid).toBe(0);
		expect(statSync(srcObj).nlink).toBe(1);
		expect(readFileSync(obj)).toEqual(readFileSync(srcObj));
		// The clone's git still reads its objects, and no drift remains.
		expect(fixtureGit(main, "rev-parse", "HEAD")).toBe(
			fixtureGit(origin, "rev-parse", "HEAD"),
		);
		expect(layoutOwnerDrift(main, ids)).toEqual([]);
	});

	rootTest(
		"a big hard-linked main file the project uid owns streams, and the run starts",
		() => {
			const f = layoutFixture("hardlink-big");
			// A never-protected checkout whose package manager linked a big file
			// into a cache outside the project: the file is the project uid's and
			// two names share the inode. The walk must stream the copy, not fail
			// the run: a refusal above the old 1 MiB cap failed every later run
			// of the project, and nothing repaired it.
			const big = join(f.main, "node_modules", "tool", "bin");
			const twin = join(f.ws, "cache", "blob");
			mkdirSync(dirname(big), { recursive: true });
			mkdirSync(dirname(twin), { recursive: true });
			writeFileSync(big, "payload\n");
			truncateSync(big, 2 * 1024 * 1024);
			linkSync(big, twin);
			chownSync(big, f.ids.uid, f.ids.gid);
			const before = statSync(big);
			expect(before.size).toBe(2 * 1024 * 1024);
			expect(before.nlink).toBe(2);

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-big");
			const after = statSync(big);
			expect(after.uid).toBe(0);
			expect(after.nlink).toBe(1);
			expect(after.ino).not.toBe(before.ino);
			expect(after.size).toBe(before.size);
			expect(after.mode & 0o7777).toBe(before.mode & 0o1755);
			expect(readFileSync(big).subarray(0, 8)).toEqual(
				Buffer.from("payload\n"),
			);
			// The cache's own name keeps the old inode, owner and link count.
			const kept = statSync(twin);
			expect(kept.ino).toBe(before.ino);
			expect(kept.uid).toBe(f.ids.uid);
			expect(kept.nlink).toBe(1);
			expect(existsSync(join(f.main, ".git", MAIN_PROTECTED_MARKER))).toBe(
				true,
			);
			// The next run starts too: the fresh copy is single-linked and stays.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-big");
			expect(statSync(big).ino).toBe(after.ino);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"an interview plant above the old cap heals at the next run after the owner repair",
		() => {
			const f = layoutFixture("hardlink-plant");
			const agents = join(f.main, "AGENTS.md");
			const link = join(f.main, ".git", "objects", "keep");
			const marker = join(f.main, ".git", MAIN_PROTECTED_MARKER);
			writeFileSync(agents, "rules\n");
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-plant");
			expect(existsSync(marker)).toBe(true);

			// An interview opens AGENTS.md to the turn; the turn links it into
			// its own git parts and grows it past the old cap.
			prepareRunWorkspace(f.main, f.ids, f.ws, "hardlink-plant", {
				mainFiles: ["AGENTS.md"],
			});
			expect(statSync(agents).uid).toBe(f.ids.uid);
			expect(
				asTurn(f.ids, f.main, ["ln", "AGENTS.md", ".git/objects/keep"])
					.exitCode,
				"ln stderr",
			).toBe(0);
			expect(
				asTurn(f.ids, f.main, [
					"dd",
					"if=/dev/zero",
					"of=AGENTS.md",
					"bs=1M",
					"count=2",
					"conv=notrunc",
				]).exitCode,
			).toBe(0);
			const planted = statSync(agents);
			expect(planted.nlink).toBe(2);
			expect(planted.size).toBe(2 * 1024 * 1024);

			// The owner-repair tick between the runs checks turn parts only
			// while the marker is absent (a live interview's opened main files
			// must not count as drift), so it repairs nothing here.
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			expect(fixLayoutOwners(f.main, f.ids)).toBe(0);
			expect(statSync(agents).ino).toBe(planted.ino);

			// The worktree run streams the plant and starts: the walk itself
			// heals what the tick cannot see, on a fresh root-owned inode.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-plant");
			const healed = statSync(agents);
			expect(healed.uid).toBe(0);
			expect(healed.nlink).toBe(1);
			expect(healed.ino).not.toBe(planted.ino);
			expect(healed.size).toBe(planted.size);
			expect(statSync(link).ino).toBe(planted.ino);
			expect(statSync(link).uid).toBe(f.ids.uid);
			expect(statSync(link).nlink).toBe(1);
			expect(existsSync(marker)).toBe(true);

			// The later runs start and keep the file at root with one link.
			for (const run of [2, 3]) {
				prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-plant");
				const st = statSync(agents);
				expect(st.uid, `worktree run ${run}`).toBe(0);
				expect(st.nlink).toBe(1);
			}
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"a sparse plant above the link-copy budget moves to quarantine, and the run starts",
		() => {
			const f = layoutFixture("hardlink-budget");
			const agents = join(f.main, "AGENTS.md");
			const gitDir = join(f.main, ".git");
			const marker = join(gitDir, MAIN_PROTECTED_MARKER);
			writeFileSync(agents, "rules\n");
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-budget", {
				linkCopyBudget: 4 * 1024 * 1024,
			});
			prepareRunWorkspace(f.main, f.ids, f.ws, "hardlink-budget", {
				mainFiles: ["AGENTS.md"],
			});
			// The interview's opened file: the turn links it into its own git
			// parts and grows it sparse past this test's 4 MiB budget. The
			// walk must rename it into the quarantine folder instead of
			// streaming it into the disk of all projects, and the run must
			// start. The plant stays under 1 GiB: the root-gate guest caps
			// every file at RLIMIT_FSIZE 1 GiB.
			linkSync(agents, join(gitDir, "objects", "keep"));
			truncateSync(agents, 8 * 1024 * 1024);
			const planted = statSync(agents);
			expect(planted.size).toBe(8 * 1024 * 1024);
			expect(planted.nlink).toBe(2);
			expect(planted.blocks).toBeLessThanOrEqual(64);
			const warnings: string[] = [];
			const originalWarn = console.warn;
			console.warn = (line: unknown) => {
				warnings.push(String(line));
			};
			try {
				prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-budget", {
					linkCopyBudget: 4 * 1024 * 1024,
				});
			} finally {
				console.warn = originalWarn;
			}
			// The name left the main tree, so the turn uid keeps no writable
			// main file; the quarantined inode keeps its sparse blocks, and
			// the log names the move in the quarantine lines' shape.
			expect(existsSync(agents)).toBe(false);
			const quar = readdirSync(gitDir).filter((e) =>
				e.startsWith("ottr-quar-"),
			);
			expect(quar).toHaveLength(1);
			const kept = statSync(join(gitDir, quar[0] as string, "AGENTS.md"));
			expect(kept.ino).toBe(planted.ino);
			expect(kept.blocks).toBeLessThanOrEqual(64);
			expect(warnings.join("\n")).toContain("quarantined 1 main file(s)");
			expect(warnings.join("\n")).toContain("AGENTS.md");
			expect(existsSync(marker)).toBe(true);
			// The later runs start: the plant is out of the walk's way.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-budget", {
				linkCopyBudget: 4 * 1024 * 1024,
			});
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"four names of one sparse file copy at most the link-copy budget",
		() => {
			const f = layoutFixture("hardlink-budget3");
			// Many links to one large sparse file: the sticky project dir lets
			// the turn create the names during an interview run, and the old
			// unlimited walk copied every name and filled the disk. The walk
			// here copies at most the 5 MiB budget and quarantines the names
			// above it.
			const src = join(f.main, "a.md");
			writeFileSync(src, "x\n");
			truncateSync(src, 2 * 1024 * 1024);
			// The turn owns the file, so the budget counts every name; root
			// files would copy outside the budget.
			chownSync(src, f.ids.uid, f.ids.gid);
			linkSync(src, join(f.main, "b.md"));
			linkSync(src, join(f.main, "c.md"));
			linkSync(src, join(f.main, "d.md"));
			const sparse = (path: string) => statSync(path).blocks;
			const before =
				sparse(src) +
				sparse(join(f.main, "b.md")) +
				sparse(join(f.main, "c.md")) +
				sparse(join(f.main, "d.md"));

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-budget3", {
				linkCopyBudget: 5 * 1024 * 1024,
			});
			const gitDir = join(f.main, ".git");
			const quar = readdirSync(gitDir).filter((e) =>
				e.startsWith("ottr-quar-"),
			);
			expect(quar).toHaveLength(1);
			const quarFiles = readdirSync(join(gitDir, quar[0] as string));
			expect(quarFiles).toHaveLength(2);
			const remaining = readdirSync(f.main).filter((e) => e.endsWith(".md"));
			expect(remaining).toHaveLength(2);
			let after = 0;
			for (const name of remaining) after += sparse(join(f.main, name));
			for (const name of quarFiles)
				after += sparse(join(gitDir, quar[0] as string, name));
			// Two names copied (2 MiB each, 4096 KiB of blocks); the other two
			// moved to the quarantine untouched. The old unlimited walk copied
			// all four names: 8192 KiB, over the 5120 KiB budget.
			const deltaKib = (after - before) / 2;
			expect(deltaKib).toBeLessThanOrEqual(5120 + 256);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"a hard-linked root-owned main file with a wrong gid or mode is replaced",
		() => {
			const f = layoutFixture("hardlink-mode");
			// A linked root file that is still group and other writable, with
			// the wrong gid: the owner is already right, so only the gid and
			// the mode make the walk replace it. A chmod or chown in place
			// would flip the shared inode's every name, so the twin sits
			// outside the project and must keep the writable inode.
			const agents = join(f.main, "AGENTS.md");
			const twin = join(f.ws, "cache", "hook");
			mkdirSync(dirname(twin), { recursive: true });
			writeFileSync(agents, "rules\n");
			linkSync(agents, twin);
			chmodSync(agents, 0o666);
			chownSync(agents, 0, 0);
			const before = statSync(agents);
			expect(before.uid).toBe(0);
			expect(before.nlink).toBe(2);

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-mode");
			const after = statSync(agents);
			expect(after.uid).toBe(0);
			expect(after.gid).toBe(f.ids.gid);
			expect(after.mode & 0o7777).toBe(0o644);
			expect(after.nlink).toBe(1);
			expect(after.ino).not.toBe(before.ino);
			expect(readFileSync(agents, "utf8")).toBe("rules\n");
			const kept = statSync(twin);
			expect(kept.ino).toBe(before.ino);
			expect(kept.mode & 0o7777).toBe(0o666);
			expect(kept.nlink).toBe(1);
			// The replacement happened once: the next run leaves the correct
			// file alone (OTTR-1631: no churn at every run start).
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-mode");
			const stable = statSync(agents);
			expect(stable.ino).toBe(after.ino);
			expect(stable.nlink).toBe(1);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"an old build's empty marker causes one new full walk that repairs mode and gid",
		() => {
			const f = layoutFixture("hardlink-oldmark");
			// What an upgraded board carries: a checkout the old walk already
			// marked, with a hard-linked root-owned main file that stayed
			// group and other writable. The old marker has no version, so the
			// next run must walk the main tree once and replace the file.
			const agents = join(f.main, "AGENTS.md");
			const twin = join(f.ws, "cache", "hook");
			mkdirSync(dirname(twin), { recursive: true });
			writeFileSync(agents, "rules\n");
			linkSync(agents, twin);
			chmodSync(agents, 0o666);
			chownSync(agents, 0, 0);
			const marker = join(f.main, ".git", MAIN_PROTECTED_MARKER);
			writeFileSync(marker, "");
			const before = statSync(agents);
			expect(before.uid).toBe(0);
			expect(before.nlink).toBe(2);

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-oldmark");
			const after = statSync(agents);
			expect(after.uid).toBe(0);
			expect(after.gid).toBe(f.ids.gid);
			expect(after.mode & 0o7777).toBe(0o644);
			expect(after.nlink).toBe(1);
			expect(after.ino).not.toBe(before.ino);
			expect(readFileSync(agents, "utf8")).toBe("rules\n");
			const kept = statSync(twin);
			expect(kept.ino).toBe(before.ino);
			expect(kept.mode & 0o7777).toBe(0o666);
			// The rewritten marker carries the version, so the next runs skip
			// the walk and leave the repaired file alone.
			expect(readFileSync(marker, "utf8")).toBe(
				`layout=${MAIN_PROTECTED_MARKER_VERSION}\n`,
			);
			// Run 2 starts and skips the walk: a second plant of the old shape
			// stays as it is, because the versioned marker says the layout is
			// current.
			const late = join(f.main, "LATE.md");
			const lateTwin = join(f.ws, "cache", "late");
			writeFileSync(late, "late\n");
			linkSync(late, lateTwin);
			chmodSync(late, 0o666);
			chownSync(late, 0, 0);
			const lateBefore = statSync(late);
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-oldmark");
			const lateAfter = statSync(late);
			expect(lateAfter.ino).toBe(lateBefore.ino);
			expect(lateAfter.nlink).toBe(2);
			expect(lateAfter.mode & 0o7777).toBe(0o666);
			expect(readFileSync(marker, "utf8")).toBe(
				`layout=${MAIN_PROTECTED_MARKER_VERSION}\n`,
			);
			for (const run of [3, 4]) {
				prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-oldmark");
				const st = statSync(agents);
				expect(st.nlink, `worktree run ${run}`).toBe(1);
				expect(st.ino).toBe(after.ino);
			}
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest("a marker of a newer layout version skips the main walk", () => {
		const f = layoutFixture("hardlink-newmark");
		// A marker version above this build's own means a newer build's
		// walk ran here; its walk is the superset, so this run adds no
		// churn on top of it.
		const agents = join(f.main, "AGENTS.md");
		const twin = join(f.ws, "cache", "hook");
		mkdirSync(dirname(twin), { recursive: true });
		writeFileSync(agents, "rules\n");
		linkSync(agents, twin);
		chmodSync(agents, 0o666);
		chownSync(agents, 0, 0);
		const marker = join(f.main, ".git", MAIN_PROTECTED_MARKER);
		writeFileSync(marker, "layout=99\n");
		const before = statSync(agents);

		prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-newmark");
		const after = statSync(agents);
		expect(after.ino).toBe(before.ino);
		expect(after.nlink).toBe(2);
		expect(after.mode & 0o7777).toBe(0o666);
		expect(readFileSync(marker, "utf8")).toBe("layout=99\n");
	});

	test("property: only marker content this build writes skips the main walk", async () => {
		// Fixed edges beside the property: an old build's empty marker, a
		// missing or doubled newline, a negative version and a version with a
		// leading zero that is not this build's format all read as 0 (one new
		// full walk), and the exact written format round-trips.
		expect(mainProtectedMarkerVersion("")).toBe(0);
		expect(mainProtectedMarkerVersion("layout=1")).toBe(0);
		expect(mainProtectedMarkerVersion("layout=1\n\n")).toBe(0);
		expect(mainProtectedMarkerVersion("layout=-1\n")).toBe(0);
		expect(mainProtectedMarkerVersion("layout=0\n")).toBe(0);
		expect(mainProtectedMarkerVersion("layout=007\n")).toBe(7);
		await fc.assert(
			fc.property(fc.string({ size: "small" }), fc.nat(100_000), (noise, n) => {
				const good = `layout=${n}\n`;
				expect(mainProtectedMarkerVersion(good)).toBe(n);
				// A prefixed noise string is never the exact format, so an
				// embedded version must not leak through the parse.
				expect(mainProtectedMarkerVersion(`${noise}x${good}`)).toBe(0);
				expect(mainProtectedMarkerVersion(`${noise}x`)).toBe(0);
			}),
			{ seed: 1661, numRuns: 200 },
		);
	});

	rootTest(
		"a linked file that grows past the budget during the copy quarantines the entry",
		() => {
			const f = layoutFixture("hardlink-grow");
			const agents = join(f.main, "AGENTS.md");
			const twin = join(f.ws, "cache", "hook");
			mkdirSync(dirname(twin), { recursive: true });
			// The file fits the budget at the size check (one 256 KiB chunk),
			// and the turn's twin name grows it while the copy streams: the
			// next chunk no longer fits what remains, which must unlink the
			// temp, quarantine the entry, and keep the written bytes within
			// the budget. The seam grows the source after the first chunk, so
			// the growth lands inside the copy every run.
			writeFileSync(agents, Buffer.alloc(256 * 1024, 7));
			chownSync(agents, f.ids.uid, f.ids.gid);
			linkSync(agents, twin);
			const before = statSync(agents);
			expect(before.nlink).toBe(2);
			const gitDir = join(f.main, ".git");
			const budget: LinkCopyBudget = {
				remaining: 256 * 1024,
				gitAnchor: gitDir,
				quarDir: null,
			};
			const fd = openSync(agents, "r");
			const growFd = openSync(agents, "a");
			// The temp copy is the walk's real write: its largest size before
			// the abort deletes it is the count of the bytes the copy wrote.
			let tempBytes = 0;
			// The source grows once, after the first chunk: the second chunk
			// no longer fits what remains. A broken budget stop still reaches
			// EOF at 512 KiB, so a regression cannot fill the disk here.
			let grown = false;
			const warnings: string[] = [];
			const originalWarn = console.warn;
			console.warn = (line: unknown) => {
				warnings.push(String(line));
			};
			try {
				replaceLinkedEntry(
					f.main,
					"AGENTS.md",
					fd,
					fstatSync(fd),
					0,
					f.ids,
					budget,
					"AGENTS.md",
					() => {
						for (const name of readdirSync(f.main))
							if (name.startsWith(".ott-repl-"))
								tempBytes = Math.max(
									tempBytes,
									statSync(join(f.main, name)).size,
								);
						if (grown) return;
						grown = true;
						writeSync(growFd, Buffer.alloc(256 * 1024, 1));
					},
				);
			} finally {
				console.warn = originalWarn;
				closeSync(fd);
				closeSync(growFd);
			}
			// The bound held on the real bytes: the temp never grew past the
			// budget, so the copy never wrote the chunk that exceeded it.
			expect(tempBytes).toBeGreaterThan(0);
			expect(tempBytes).toBeLessThanOrEqual(256 * 1024);
			// The entry moved whole into the quarantine: the turn's twin keeps
			// the inode, and no temp copy is left behind in the main tree.
			expect(existsSync(agents)).toBe(false);
			const quar = readdirSync(gitDir).filter((e) =>
				e.startsWith("ottr-quar-"),
			);
			expect(quar).toHaveLength(1);
			const kept = statSync(join(gitDir, quar[0] as string, "AGENTS.md"));
			expect(kept.ino).toBe(before.ino);
			expect(kept.nlink).toBe(2);
			expect(statSync(twin).ino).toBe(before.ino);
			expect(
				readdirSync(f.main).filter((e) => e.startsWith(".ott-repl-")),
			).toHaveLength(0);
			expect(warnings.join("\n")).toContain("quarantined 1 main file(s)");
			expect(warnings.join("\n")).toContain("AGENTS.md");
		},
	);

	rootTest(
		"two linked files of 2 MiB copy within a 5 MiB budget",
		() => {
			const f = layoutFixture("hardlink-budget5");
			// The budget is shared across the walk's copies: the second file is
			// compared with what is still left when its copy begins, not with
			// what the earlier copy spent twice.
			mkdirSync(join(f.ws, "cache"), { recursive: true });
			const names = ["a.md", "b.md"];
			const before = new Map<string, number>();
			for (const [i, base] of names.entries()) {
				const name = join(f.main, base);
				writeFileSync(name, Buffer.alloc(2 * 1024 * 1024, i + 1));
				chownSync(name, f.ids.uid, f.ids.gid);
				linkSync(name, join(f.ws, "cache", base));
				before.set(base, statSync(name).ino);
			}

			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-budget5", {
				linkCopyBudget: 5 * 1024 * 1024,
			});
			// Both names copied: fresh root-owned single-linked copies, content
			// intact, and no quarantine folder.
			for (const base of names) {
				const st = statSync(join(f.main, base));
				expect(st.uid, `${base} uid`).toBe(0);
				expect(st.nlink, `${base} nlink`).toBe(1);
				expect(st.ino, `${base} ino`).not.toBe(before.get(base));
				expect(st.size, `${base} size`).toBe(2 * 1024 * 1024);
			}
			expect(readFileSync(join(f.main, "a.md"))[0]).toBe(1);
			expect(readFileSync(join(f.main, "b.md"))[0]).toBe(2);
			expect(
				readdirSync(join(f.main, ".git")).filter((e) =>
					e.startsWith("ottr-quar-"),
				),
			).toHaveLength(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
		30_000,
	);

	rootTest(
		"a real budget quarantine shows as the notice's finding",
		async () => {
			const f = layoutFixture("hardlink-quar-notice");
			const agents = join(f.main, "AGENTS.md");
			writeFileSync(agents, "rules\n");
			// The first run protects the checkout, the interview opens the
			// file, and the turn links it into its git parts and grows it
			// sparse past this walk's small budget.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-quar-notice", {
				linkCopyBudget: 4 * 1024 * 1024,
			});
			prepareRunWorkspace(f.main, f.ids, f.ws, "hardlink-quar-notice", {
				mainFiles: ["AGENTS.md"],
			});
			linkSync(agents, join(f.main, ".git", "objects", "keep"));
			truncateSync(agents, 8 * 1024 * 1024);

			// The walk quarantines the plant, and the quarantine scan of the
			// same folder names it, the way the board notice does.
			prepareRunWorkspace(f.wt, f.ids, f.ws, "hardlink-quar-notice", {
				linkCopyBudget: 4 * 1024 * 1024,
			});
			expect(existsSync(agents)).toBe(false);
			const found = await inspectMainCheckout(f.main, "main");
			const quar = found.find((x) => x.kind === "quarantine");
			expect(quar?.kind).toBe("quarantine");
			expect(quar?.kind === "quarantine" && quar.total).toBe(1);
			expect(quar?.kind === "quarantine" && quar.files).toHaveLength(1);
			expect(
				quar?.kind === "quarantine" &&
					(quar.files[0] ?? "").startsWith("ottr-quar-"),
			).toBe(true);
			expect(
				quar?.kind === "quarantine" &&
					(quar.files[0] ?? "").endsWith("/AGENTS.md"),
			).toBe(true);
			const line =
				quar?.kind === "quarantine" ? describeFinding("proj", quar) : "";
			expect(line).toContain("has 1 quarantined file in .git:");
			expect(line).toContain("AGENTS.md");
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
		30_000,
	);

	rootTest(
		"a turn-owned folder inside the quarantine is one leaf",
		async () => {
			const f = layoutFixture("hardlink-quar-leaf");
			// What a moved staging tree looks like: the quarantine folder holds
			// a turn-owned folder. The scan stays at the first level: it names
			// the folder and never reads or lstat'ed anything below it, so a
			// swapped or hostile folder cannot steer the privileged read.
			const gitDir = join(f.main, ".git");
			const quar = join(gitDir, "ottr-quar-a");
			mkdirSync(join(quar, "moved", "refs"), { recursive: true });
			writeFileSync(join(quar, "keep.bin"), "x\n");
			writeFileSync(join(quar, "moved", "refs", "main"), "x\n");
			chownSync(join(quar, "moved"), f.ids.uid, f.ids.gid);

			const found = await inspectMainCheckout(f.main, "main");
			const finding = found.find((x) => x.kind === "quarantine");
			expect(finding?.kind).toBe("quarantine");
			expect(finding?.kind === "quarantine" && finding.files).toEqual([
				"ottr-quar-a/keep.bin",
				"ottr-quar-a/moved",
			]);
		},
	);

	/** A repo with ott/c1 at .worktrees/c1, a tag `t`, a branch `other` one
	 * commit (b.txt) ahead of the first commit, main one commit (c.txt) ahead
	 * of it, and every ref packed. */
	function packedFixture(main: string) {
		mkdirSync(main);
		fixtureGit(main, "init", "-b", "main");
		writeFileSync(join(main, "f.txt"), "x\n");
		fixtureGit(main, "add", "f.txt");
		fixtureGit(main, "commit", "-m", "init");
		fixtureGit(main, "tag", "t");
		const wt = join(main, ".worktrees", "c1");
		fixtureGit(main, "worktree", "add", "-b", "ott/c1", wt);
		fixtureGit(main, "checkout", "-b", "other");
		writeFileSync(join(main, "b.txt"), "b\n");
		fixtureGit(main, "add", "b.txt");
		fixtureGit(main, "commit", "-m", "b");
		const pick = fixtureGit(main, "rev-parse", "HEAD");
		fixtureGit(main, "checkout", "main");
		writeFileSync(join(main, "c.txt"), "c\n");
		fixtureGit(main, "add", "c.txt");
		fixtureGit(main, "commit", "-m", "c");
		fixtureGit(main, "pack-refs", "--all");
		// pack-refs prunes the emptied loose dirs; the daemon recreates
		// refs/heads/ott the same way (ensureTurnDirs).
		mkdirSync(join(main, ".git", "refs", "heads", "ott"), { recursive: true });
		// The daemon's own config writes (ensureNoAutoPackRefs): without
		// them a CLI ref update's auto-maintenance dies fatally on the
		// closed .git's packed-refs.lock instead of tolerating it.
		fixtureGit(main, "config", "gc.packRefs", "false");
		fixtureGit(main, "config", "maintenance.pack-refs.enabled", "false");
		fixtureGit(main, "config", "maintenance.pack-refs.auto", "false");
		return { wt, pick, gitDir: join(main, ".git") };
	}

	/** `.git`, `.git/refs` and `.git/refs/heads` read-only for this uid, as
	 * the closed dirs are for a turn uid; restored after `fn`. */
	function withClosedGitDirs<T>(gitDir: string, fn: () => T): T {
		const closed = [
			gitDir,
			join(gitDir, "refs"),
			join(gitDir, "refs", "heads"),
		];
		for (const d of closed) chmodSync(d, 0o555);
		try {
			return fn();
		} finally {
			for (const d of closed) chmodSync(d, 0o755);
		}
	}

	(isRoot ? test.skip : test)(
		"control: without relocatePackedRefs a closed git dir leaves CHERRY_PICK_HEAD",
		() => {
			const main = join(freshDir("packed-control"), "proj");
			const f = packedFixture(main);
			const pick = withClosedGitDirs(f.gitDir, () =>
				gitResult(f.wt, "cherry-pick", f.pick),
			);
			expect(pick.stderr).toContain("packed-refs.lock");
			expect(
				existsSync(join(f.gitDir, "worktrees", "c1", "CHERRY_PICK_HEAD")),
			).toBe(true);
		},
	);

	/** unpackPackedRefs on an fd this test opens on its own git dir. */
	function unpackAt(gitDir: string): void {
		const fd = openPinned(gitDir);
		try {
			unpackPackedRefs(fd);
		} finally {
			closeSync(fd);
		}
	}

	test("unpackPackedRefs removes packed-refs and ottr-packed entirely and a worktree concludes a cherry-pick and a merge under a closed git dir", () => {
		const main = join(freshDir("packed-unpack"), "proj");
		const f = packedFixture(main);
		const link = join(f.gitDir, "packed-refs");
		unpackAt(f.gitDir);
		// The invariant (operator direction): no packed-refs file, no
		// symlink, no ottr-packed dir — and the refs are loose.
		expect(existsSync(link)).toBe(false);
		expect(existsSync(join(f.gitDir, "ottr-packed"))).toBe(false);
		expect(existsSync(join(f.gitDir, "refs", "tags", "t"))).toBe(true);
		expect(fixtureGit(main, "rev-parse", "refs/tags/t")).not.toBe("");
		expect(fixtureGit(main, "rev-parse", "other")).toBe(f.pick);
		// Idempotent: a second run changes nothing.
		unpackAt(f.gitDir);
		expect(existsSync(link)).toBe(false);
		expect(existsSync(join(f.gitDir, "ottr-packed"))).toBe(false);

		const pick = withClosedGitDirs(f.gitDir, () =>
			gitResult(f.wt, "cherry-pick", f.pick),
		);
		// An update with no packed-refs file takes only the loose ref's
		// lock; the prophetic packed-refs.lock create is reported on stderr
		// and tolerated (git 2.47.3, measured). The sequencer's state
		// cleanup (CHERRY_PICK_HEAD, AUTO_MERGE) goes through the same
		// packed lock, so those files stay in the turn-owned worktree
		// gitdir — the turn removes them plainly and the next operation
		// proceeds.
		expect(pick?.exitCode).toBe(0);
		expect(pick?.stderr).not.toContain("fatal");
		const cardDir = join(f.gitDir, "worktrees", "c1");
		const state = [
			join(cardDir, "CHERRY_PICK_HEAD"),
			join(cardDir, "AUTO_MERGE"),
		];
		// The sequencer's state cleanup goes through the packed lock: at a
		// turn uid the state files stay, at uid 0 root removes them itself.
		// The documented recovery does not depend on which of the two
		// happened: a plain force-removal, after which the next operation
		// proceeds. Asserting that post-condition (rather than git's
		// uid-dependent intermediate state) keeps this test green on every
		// host.
		for (const f2 of state) rmSync(f2, { force: true });
		for (const f2 of state) expect(existsSync(f2)).toBe(false);
		expect(existsSync(join(f.gitDir, "packed-refs.lock"))).toBe(false);
		// Still absent after the CLI work: nothing recreates it.
		expect(existsSync(link)).toBe(false);
		expect(existsSync(join(f.gitDir, "ottr-packed"))).toBe(false);
	});

	test("a merge concludes in the unpacked repo under a closed git dir", () => {
		const main = join(freshDir("packed-merge"), "proj");
		const f = packedFixture(main);
		unpackAt(f.gitDir);
		const merge = withClosedGitDirs(f.gitDir, () =>
			gitResult(f.wt, "merge", "--no-edit", "main"),
		);
		expect(merge?.exitCode).toBe(0);
		expect(existsSync(join(f.wt, "c.txt"))).toBe(true);
		expect(existsSync(join(f.gitDir, "worktrees", "c1", "MERGE_HEAD"))).toBe(
			false,
		);
	});

	test("unpackPackedRefs leaves a fresh git dir untouched and unpacks a planted file", () => {
		// Absent: nothing is created (no file, no lock name, no dir).
		const fresh = join(freshDir("packed-fresh"), ".git");
		mkdirSync(fresh);
		unpackAt(fresh);
		expect(existsSync(join(fresh, "packed-refs"))).toBe(false);
		expect(existsSync(join(fresh, "packed-refs.lock"))).toBe(false);
		expect(existsSync(join(fresh, "ottr-packed"))).toBe(false);

		// A planted real file is unpacked and removed.
		const sha = "b".repeat(40);
		const planted = join(freshDir("packed-planted-file"), ".git");
		mkdirSync(planted);
		writeFileSync(join(planted, "packed-refs"), `${sha} refs/heads/main\n`);
		unpackAt(planted);
		expect(existsSync(join(planted, "packed-refs"))).toBe(false);
		expect(readFileSync(join(planted, "refs", "heads", "main"), "utf8")).toBe(
			`${sha}\n`,
		);

		// The OTTR-1365 legacy shape (symlink into ottr-packed) migrates:
		// target unpacked, both the target dir and the link gone.
		const legacy = join(freshDir("packed-legacy"), ".git");
		mkdirSync(join(legacy, "ottr-packed"), { recursive: true });
		writeFileSync(
			join(legacy, "ottr-packed", "packed-refs"),
			`${sha} refs/tags/t\n`,
		);
		symlinkSync("ottr-packed/packed-refs", join(legacy, "packed-refs"));
		unpackAt(legacy);
		// lstat-level absence: a dangling symlink still exists by lstat and
		// would keep the supervisor's packed finding alive forever
		// (existsSync lies for dangling links).
		expect(() => lstatSync(join(legacy, "packed-refs"))).toThrow();
		expect(() => lstatSync(join(legacy, "ottr-packed"))).toThrow();
		expect(() => lstatSync(join(legacy, "packed-refs.lock"))).toThrow();
		expect(readFileSync(join(legacy, "refs", "tags", "t"), "utf8")).toBe(
			`${sha}\n`,
		);

		// A legacy symlink with a foreign target fails.
		const foreign = join(freshDir("packed-foreign"), ".git");
		mkdirSync(foreign);
		writeFileSync(join(foreign, "elsewhere"), "");
		symlinkSync("elsewhere", join(foreign, "packed-refs"));
		expect(() => unpackAt(foreign)).toThrow(
			/refusing planted packed-refs symlink/,
		);
		expect(readlinkSync(join(foreign, "packed-refs"))).toBe("elsewhere");

		// Send-back blocker 7: a symlink at ottr-packed pointing OUTSIDE the
		// project (the outside tree carries a packed-refs the daemon must
		// neither read into the project nor delete). The refusal leaves the
		// pointed-to tree byte-identical and writes no loose refs from it.
		const outsideRoot = freshDir("packed-outside");
		const outside = join(outsideRoot, "outside");
		mkdirSync(outside, { recursive: true });
		const shaOut = "d".repeat(40);
		writeFileSync(join(outside, "packed-refs"), `${shaOut} refs/heads/main\n`);
		writeFileSync(join(outside, "keep.txt"), "keep\n");
		const outsideGit = join(freshDir("packed-outside-git"), ".git");
		mkdirSync(outsideGit);
		symlinkSync(outside, join(outsideGit, "ottr-packed"));
		expect(() => unpackAt(outsideGit)).toThrow(/refusing planted entry/);
		expect(readFileSync(join(outside, "packed-refs"), "utf8")).toBe(
			`${shaOut} refs/heads/main\n`,
		);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
		expect(existsSync(join(outsideGit, "refs", "heads", "main"))).toBe(false);
		expect(existsSync(join(outsideGit, "packed-refs"))).toBe(false);
	});

	test("writeLooseRef does not leak a descriptor per nested ref dir", () => {
		// Send-back blocker 10: a 200-level ref chain leaked one pinned
		// descriptor per level (a real 1200-tag pack hit EMFILE under the
		// 1024 limit and aborted the run's preparation).
		const fresh = join(freshDir("packed-deep"), ".git");
		mkdirSync(fresh);
		const sha = "e".repeat(40);
		const segs = Array.from({ length: 200 }, (_, i) => `s${i}`);
		const ref = ["refs", "heads", "ott", ...segs].join("/");
		writeFileSync(
			join(fresh, "packed-refs"),
			`${sha} ${ref}
`,
		);
		unpackAt(fresh);
		expect(fdsUnder(fresh)).toEqual([]);
		expect(
			readFileSync(join(fresh, "refs", "heads", "ott", ...segs), "utf8"),
		).toBe(`${sha}
`);
	});

	test("ensureNoAutoPackRefs writes the no-packing defaults once", () => {
		// Send-back blocker 13's class: the root-only config assertion was
		// never executed on a root host and drifted from the real output.
		// The defaults are asserted here on every host instead: exactly the
		// three keys, once each, and a second call appends nothing.
		const fresh = join(freshDir("packed-config"), ".git");
		mkdirSync(fresh);
		const fd = openPinned(fresh);
		try {
			ensureNoAutoPackRefs(fd);
			ensureNoAutoPackRefs(fd);
		} finally {
			closeSync(fd);
		}
		const config = readFileSync(join(fresh, "config"), "utf8");
		expect(config.match(/\[gc\]/g)).toHaveLength(1);
		expect(config.match(/packRefs = false/g)).toHaveLength(1);
		expect(config.match(/enabled = false/g)).toHaveLength(1);
		expect(config.match(/auto = false/g)).toHaveLength(1);
	});

	test("a planted FIFO in the legacy dir is removed without blocking", () => {
		// Send-back blocker 11: a real second uid planted a FIFO in the
		// legacy root:turn-gid dir and the migration blocked forever on the
		// plain O_RDONLY open (the whole run froze).
		const legacy = join(freshDir("packed-fifo"), ".git");
		mkdirSync(join(legacy, "ottr-packed"), { recursive: true });
		const sha = "f".repeat(40);
		writeFileSync(
			join(legacy, "ottr-packed", "packed-refs"),
			`${sha} refs/tags/t
`,
		);
		const fifo = join(legacy, "ottr-packed", "blocker");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		unpackAt(legacy);
		expect(existsSync(fifo)).toBe(false);
		expect(existsSync(join(legacy, "ottr-packed"))).toBe(false);
		expect(readFileSync(join(legacy, "refs", "tags", "t"), "utf8")).toBe(
			`${sha}
`,
		);
	});

	test("unpackPackedRefs refuses packed ref names that escape the git dir", () => {
		// The chain's escape (send-back 3): a planted packed-refs with ..
		// segments made the root daemon write outside .git — git control
		// files (shallow, commondir) and attacker-named working-tree files.
		const fresh = join(freshDir("packed-dotdot"), ".git");
		mkdirSync(fresh);
		const sha = "c".repeat(40);
		writeFileSync(
			join(fresh, "packed-refs"),
			[
				`${sha} refs/../shallow`,
				`${sha} refs/../../proof.txt`,
				`${sha} refs/heads/x.lock`,
				`${sha} refs/./weird`,
				`${sha} refs/heads/main`,
			].join("\n") + "\n",
		);
		expect(() => unpackAt(fresh)).toThrow(/refusing packed ref name/);
		expect(existsSync(join(fresh, "shallow"))).toBe(false);
		expect(existsSync(join(fresh, "proof.txt"))).toBe(false);
		expect(existsSync(join(fresh, "refs", "heads", "main"))).toBe(false);
		// The planted file stays for the finding; nothing was written.
		expect(existsSync(join(fresh, "packed-refs"))).toBe(true);
		expect(existsSync(join(fresh, "packed-refs.lock"))).toBe(false);
		expect(existsSync(join(fresh, "ottr-packed"))).toBe(false);
	});

	rootTest(
		"the turn uid cherry-picks in its worktree and cannot delete a server tag",
		() => {
			const project = "packed-root-proj";
			const main = join(freshDir("packed-root", true), project);
			const f = packedFixture(main);
			const ids = projectTurnUid(project);
			chownTree(f.wt, ids);
			protectMainCheckout(main, ids);
			// The prepared invariant: no packed-refs file, no symlink, no
			// ottr-packed dir — and the git dir is closed.
			expect(statSync(join(f.gitDir)).mode & 0o7777).toBe(0o750);
			expect(existsSync(join(f.gitDir, "packed-refs"))).toBe(false);
			expect(existsSync(join(f.gitDir, "ottr-packed"))).toBe(false);
			// The tag came back loose, in the closed server refs dir.
			expect(statSync(join(f.gitDir, "refs", "tags", "t")).uid).toBe(0);

			const pick = turnGit(ids, f.wt, "cherry-pick", f.pick);
			expect(pick.exitCode, `git stderr: ${pick.stderr}`).toBe(0);
			expect(pick.stderr).not.toContain("fatal");
			// The sequencer's state cleanup takes the packed lock; the
			// state files stay in the turn-owned worktree gitdir and the
			// turn removes them plainly before the next operation.
			const cardDir = join(f.gitDir, "worktrees", "c1");
			for (const name of ["CHERRY_PICK_HEAD", "AUTO_MERGE"]) {
				const state = join(cardDir, name);
				expect(existsSync(state)).toBe(true);
				// Plain rm through asTurn: the state file is gitdir
				// metadata, outside the working tree, which `git rm`
				// refuses to touch.
				const rm = asTurn(ids, f.wt, ["rm", "-f", state]);
				expect(rm.exitCode).toBe(0);
			}
			const merge = turnGit(ids, f.wt, "merge", "--no-edit", "main");
			expect(merge.exitCode).toBe(0);
			expect(merge.stderr).not.toContain("fatal");
			expect(existsSync(join(cardDir, "MERGE_HEAD"))).toBe(false);

			// The tag is server-owned in the closed refs dir: the turn
			// cannot delete it.
			const del = turnGit(ids, f.wt, "update-ref", "-d", "refs/tags/t");
			expect(del.exitCode).not.toBe(0);
			expect(fixtureGit(main, "rev-parse", "refs/tags/t")).not.toBe("");
			expect(existsSync(join(f.gitDir, "packed-refs"))).toBe(false);
			expect(existsSync(join(f.gitDir, "ottr-packed"))).toBe(false);
			expect(layoutOwnerDrift(main, ids)).toEqual([]);
		},
	);

	/** The commit step of the canary (the real helper path, no model) as a bun
	 * script a turn uid runs with asTurn's env; the omp path is baked in. */
	function helperCommitScript(dir: string): string {
		const omp = Bun.which("omp");
		if (omp === null) throw new Error("omp is not on PATH");
		const script = join(dir, ".ottr-helper-commit.ts");
		writeFileSync(
			script,
			`import { join, dirname } from "node:path";
import { realpathSync, writeFileSync } from "node:fs";
const pkg = dirname(dirname(realpathSync(${JSON.stringify(omp)})));
const draft = await import(join(pkg, "src", "commit", "selective", "draft.ts"));
const apply = await import(join(pkg, "src", "commit", "selective", "apply.ts"));
process.chdir(process.argv[2]);
const f = \`.ottr-helper-\${process.pid}\`;
writeFileSync(f, "helper\\n");
const d = await draft.createDraft({ cwd: process.cwd(), journal: null, caller: "test" });
d.take({ path: f });
try {
	const r = await apply.commitSelection(d, { subject: "helper" }, { journal: null, agent: { agent: "helper" } });
	console.log("HELPER OK", r.sha);
} catch (e) {
	console.log("HELPER FAIL", e instanceof Error ? e.message : String(e));
	process.exitCode = 1;
}
`,
		);
		return script;
	}

	/** The helper commit as the turn uid runs it (asTurn's env; setpriv needs
	 * root, a same-uid run keeps the mode-level semantics). */
	function turnHelperCommit(ids: TurnIdentity, script: string, cwd: string) {
		const prefix =
			process.getuid?.() === 0
				? [
						"setpriv",
						"--reuid",
						String(ids.uid),
						"--regid",
						String(ids.gid),
						"--clear-groups",
					]
				: [];
		const r = Bun.spawnSync([...prefix, process.execPath, script, cwd], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: "/nonexistent",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
		});
		return {
			exitCode: r.exitCode,
			stdout: r.stdout.toString().trim(),
			stderr: r.stderr.toString(),
		};
	}

	const hasOmp = Bun.which("omp") !== null;
	// The closed-dir negative control needs a real uid the modes bind: root
	// ignores 0555 and would create the lock, so the test is user-only (the
	// root coverage is ompRootTest below).
	const ompTest = hasOmp && !isRoot ? test : test.skip;
	const ompRootTest = isRoot && hasOmp ? test : test.skip;

	/** The packed-refs names, the legacy dir and the lock name: after a
	 * prepared run, none of them may exist (lstat-level — a dangling
	 * symlink still exists by lstat, and existsSync misses it). Shared by
	 * the mode-level twin and the root test so neither can drift from the
	 * other. */
	function expectNoPackedRefsNames(gitDir: string): void {
		for (const name of ["packed-refs", "packed-refs.lock", "ottr-packed"]) {
			expect(() => lstatSync(join(gitDir, name))).toThrow();
		}
	}

	/** The closed-git-dir refusals, shared verbatim by the mode-level twin
	 * and the root test: writing any of these names must fail and leave
	 * nothing. `attempt` is how "the turn" runs a command in the test's
	 * world (a same-uid spawn with the dir's write bit dropped at mode
	 * level, the real second uid's setpriv spawn as root). */
	function expectClosedDirWriteRefusals(
		gitDir: string,
		attempt: (argv: readonly string[]) => { exitCode: number | null },
	): void {
		const targets = [
			"ATTACK",
			"commondir",
			"shallow",
			"packed-refs",
			"packed-refs.lock",
		].map((name) => join(gitDir, name));
		for (const target of targets) {
			// The blocker-6 probe, in its live form: the turn's write at
			// packed-refs (and every other closed name) must fail.
			const r = attempt(["sh", "-c", `echo x > '${target}'`]);
			expect([target, r.exitCode !== 0]).toEqual([target, true]);
			expect(existsSync(target)).toBe(false);
		}
	}

	/** Git's update flows in the card worktree: cherry-pick concludes (its
	 * state cleanup fails through the packed lock, so the turn removes the
	 * state files plainly), and a merge then proceeds. Shared by both
	 * second-uid tests. */
	function expectUpdateFlow(
		f: { wt: string; gitDir: string },
		pick: string,
		attempt: (argv: readonly string[]) => {
			exitCode: number | null;
			stderr: string;
		},
	): void {
		const pickResult = attempt(["cherry-pick", pick]);
		expect(pickResult.exitCode, `git stderr: ${pickResult.stderr}`).toBe(0);
		expect(pickResult.stderr).not.toContain("fatal");
		const cardDir = join(f.gitDir, "worktrees", "c1");
		for (const name of ["CHERRY_PICK_HEAD", "AUTO_MERGE"]) {
			const state = join(cardDir, name);
			expect(existsSync(state)).toBe(true);
			// The turn removes the state files with a plain rm; the test
			// process may do the same (it owns the worktree gitdir at mode
			// level, and root bypasses on the root host).
			rmSync(state);
		}
		const merge = attempt(["merge", "--no-edit", "main"]);
		expect(merge.exitCode).toBe(0);
		expect(merge.stderr).not.toContain("fatal");
		expect(existsSync(join(cardDir, "MERGE_HEAD"))).toBe(false);
	}

	/** The stale packed-refs.lock fault and its heal (OTTR-1465), one
	 * assertion core for the mode-level twin and the root test: the helper
	 * must fail with gix's packed-lock error while a stale lock sits in the
	 * closed git dir (a helper killed mid-commit leaves its own, and nothing
	 * else removes the name), the prepare must remove a lock old enough to
	 * be stale and keep a live-age one, the helper must commit again after
	 * the heal, and the turn's ref deletion must still fail in the closed
	 * git dir. `plant` writes the lock (old ages it 10 minutes, past the
	 * 2-minute staleness rule), `heal` runs the prepare, `helper` runs the
	 * commit step, `deleteRef` deletes a server ref as the turn would. The
	 * kept live-age lock is the caller's to remove. */
	function expectStalePackedLockCore(
		f: { gitDir: string },
		plant: (old: boolean) => void,
		heal: () => void,
		helper: () => { stdout: string },
		deleteRef: () => { exitCode: number | null },
	): void {
		const lock = join(f.gitDir, "packed-refs.lock");
		plant(true);
		expect(existsSync(lock)).toBe(true);
		const closed = helper();
		expect(closed.stdout).toContain("HELPER FAIL");
		// omp 19.1.1 words the packed-refs lock fault one way, omp 19.8.14
		// another (OTTR-1599); the suite runs on both.
		expect(closed.stdout).toMatch(
			/The lock for the packed-ref file could not be obtained|Could not lock packed refs/,
		);
		heal();
		expect(existsSync(lock)).toBe(false);
		expect(helper().stdout).toContain("HELPER OK");
		// The direction's flow cost holds: a ref deletion still fails in the
		// closed git dir. (Which lock git names varies: the loose lock of the
		// server ref and the packed lock are both denied.)
		expect(deleteRef().exitCode).not.toBe(0);
		// A lock at a live age may belong to a running helper's transaction:
		// the prepare keeps it.
		plant(false);
		heal();
		expect(existsSync(lock)).toBe(true);
	}

	ompTest(
		"the commit helper fails with a packed-refs file behind a closed git dir and passes once the refs are unpacked",
		() => {
			const main = join(freshDir("packed-helper"), "proj");
			const f = packedFixture(main);
			const ids = selfIds();
			const script = helperCommitScript(f.wt);
			// The helper's commit needs an identity; the fixture's -c flags do
			// not persist, so the repo config carries it.
			fixtureGit(main, "config", "user.name", "helper");
			fixtureGit(main, "config", "user.email", "helper@localhost");
			chownTree(f.wt, ids);
			try {
				// The fault: a packed-refs file exists and .git is closed, so
				// gix's packed transaction cannot take `.git/packed-refs.lock`.
				chmodSync(f.gitDir, 0o555);
				const closed = turnHelperCommit(ids, script, f.wt);
				expect(closed.stdout).toContain("HELPER FAIL");
				// omp 19.1.1 words the packed-refs lock fault one way, omp
				// 19.8.14 another (OTTR-1599); the suite runs on both.
				expect(closed.stdout).toMatch(
					/The lock for the packed-ref file could not be obtained|Another IO error occurred while obtaining the lock/,
				);

				// The fix (operator direction): no packed-refs file, no
				// symlink, no ottr-packed dir at all — gix skips its packed
				// block, and the closed .git never needs a write from the
				// helper.
				chmodSync(f.gitDir, 0o750);
				unpackAt(f.gitDir);
				chmodSync(f.gitDir, 0o555);
				expectNoPackedRefsNames(f.gitDir);
				const first = turnHelperCommit(ids, script, f.wt);
				expect(first.stdout).toContain("HELPER OK");
				const second = turnHelperCommit(ids, script, f.wt);
				expect(second.stdout).toContain("HELPER OK");
				// The closed-dir refusals, the same assertions the root
				// second-uid test runs: this host's write bit is dropped,
				// the root host's is the real second uid.
				expectClosedDirWriteRefusals(f.gitDir, (argv) => {
					const r = Bun.spawnSync([...argv], {
						cwd: f.wt,
						stdout: "pipe",
						stderr: "pipe",
					});
					return { exitCode: r.exitCode };
				});
				// The update flows the guard protects keep working beside
				// the helper.
				expectUpdateFlow(f, f.pick, (argv) => {
					const r = gitResult(f.wt, ...argv);
					return { exitCode: r.exitCode, stderr: r.stderr };
				});
			} finally {
				// The temp-hygiene cleanup removes the fixture tree.
				chmodSync(f.gitDir, 0o750);
			}
		},
	);

	ompTest(
		"the commit helper fails on a stale packed-refs.lock behind a closed git dir and commits once the stale lock goes",
		() => {
			const main = join(freshDir("packed-lock"), "proj");
			const f = packedFixture(main);
			const ids = selfIds();
			const script = helperCommitScript(f.wt);
			fixtureGit(main, "config", "user.name", "helper");
			fixtureGit(main, "config", "user.email", "helper@localhost");
			chownTree(f.wt, ids);
			try {
				expectStalePackedLockCore(
					f,
					(old) => {
						// Planting needs a writable git dir; the helper runs
						// against the closed one.
						chmodSync(f.gitDir, 0o750);
						const lock = join(f.gitDir, "packed-refs.lock");
						writeFileSync(lock, "stale\n");
						if (old) {
							const then = new Date(Date.now() - 10 * 60_000);
							utimesSync(lock, then, then);
						}
						chmodSync(f.gitDir, 0o555);
					},
					() => {
						chmodSync(f.gitDir, 0o750);
						unpackAt(f.gitDir);
						chmodSync(f.gitDir, 0o555);
					},
					() => turnHelperCommit(ids, script, f.wt),
					() => {
						const r = withClosedGitDirs(f.gitDir, () =>
							gitResult(f.wt, "update-ref", "-d", "refs/tags/t"),
						);
						return { exitCode: r.exitCode };
					},
				);
				// The kept live-age lock goes; the tree ends at the prepared
				// invariant.
				chmodSync(f.gitDir, 0o750);
				rmSync(join(f.gitDir, "packed-refs.lock"));
				expectNoPackedRefsNames(f.gitDir);
			} finally {
				// The temp-hygiene cleanup removes the fixture tree.
				chmodSync(f.gitDir, 0o750);
			}
		},
	);

	ompRootTest(
		"the turn uid commits through the helper in a prepared project and cannot touch the git dir [requires uid 0]",
		() => {
			const project = "packed-helper-root-proj";
			const main = join(freshDir("packed-helper-root", true), project);
			const f = packedFixture(main);
			fixtureGit(main, "config", "user.name", "helper");
			fixtureGit(main, "config", "user.email", "helper@localhost");
			const ids = projectTurnUid(project);
			chownTree(f.wt, ids);
			protectMainCheckout(main, ids);
			// The git dir stays closed: the whole class of planted control
			// files (commondir, shallow, index, hooks, any future name) is
			// impossible by permission.
			expect(statSync(join(f.gitDir)).mode & 0o7777).toBe(0o750);
			expectNoPackedRefsNames(f.gitDir);
			// The daemon wrote the no-packing defaults: a turn's gc or
			// auto-maintenance never packs refs.
			const config = readFileSync(join(f.gitDir, "config"), "utf8");
			expect(config).toContain("packRefs = false");
			expect(config).toContain("enabled = false");
			protectMainCheckout(main, ids);
			// Idempotent: the config keys are not appended twice — exactly
			// one [gc] section and one of each written key.
			const configAfter = readFileSync(join(f.gitDir, "config"), "utf8");
			expect(configAfter.match(/\[gc\]/g)).toHaveLength(1);
			expect(configAfter.match(/packRefs = false/g)).toHaveLength(1);
			expect(configAfter.match(/enabled = false/g)).toHaveLength(1);
			expect(configAfter.match(/auto = false/g)).toHaveLength(1);

			const script = helperCommitScript(f.wt);
			for (const run of [1, 2]) {
				const r = turnHelperCommit(ids, script, f.wt);
				expect([run, r.stdout]).toEqual([
					run,
					expect.stringContaining("HELPER OK"),
				]);
			}
			// OTTR-1465: a stale packed-refs.lock (a helper killed mid-commit
			// leaves its own) breaks every later helper commit; the prepare
			// removes a lock old enough to be stale and keeps a live-age one.
			// The same core the mode-level twin runs.
			expectStalePackedLockCore(
				f,
				(old) => {
					const lock = join(f.gitDir, "packed-refs.lock");
					writeFileSync(lock, "stale\n");
					if (old) {
						const then = new Date(Date.now() - 10 * 60_000);
						utimesSync(lock, then, then);
					}
				},
				() => protectMainCheckout(main, ids),
				() => turnHelperCommit(ids, script, f.wt),
				() => {
					const r = turnGit(ids, f.wt, "update-ref", "-d", "refs/tags/t");
					return { exitCode: r.exitCode };
				},
			);
			// The kept live-age lock goes before the invariant check.
			rmSync(join(f.gitDir, "packed-refs.lock"));
			expectNoPackedRefsNames(f.gitDir);

			// The closed-dir refusals — the same assertions the mode-level
			// twin runs on every host, now with the real second uid.
			expectClosedDirWriteRefusals(f.gitDir, (argv) =>
				asTurn(ids, f.wt, [...argv]),
			);
			expect(existsSync(join(f.gitDir, "ATTACK"))).toBe(false);
			expect(existsSync(join(f.gitDir, "commondir"))).toBe(false);
			expect(
				realpathSync(
					fixtureGit(
						main,
						"rev-parse",
						"--path-format=absolute",
						"--git-common-dir",
					),
				),
			).toBe(realpathSync(f.gitDir));

			// The update flows, with the real second uid.
			expectUpdateFlow(f, f.pick, (argv) => {
				const r = turnGit(ids, f.wt, ...argv);
				return { exitCode: r.exitCode, stderr: r.stderr };
			});

			// The tag is server-owned in the closed refs dir: the turn
			// cannot delete it.
			const del = turnGit(ids, f.wt, "update-ref", "-d", "refs/tags/t");
			expect(del.exitCode).not.toBe(0);
			expect(fixtureGit(main, "rev-parse", "refs/tags/t")).not.toBe("");

			// A root pack-refs recreates the packed file; the next prepared
			// run unpacks and removes it, and the helper works again.
			fixtureGit(main, "pack-refs", "--all");
			expect(existsSync(join(f.gitDir, "packed-refs"))).toBe(true);
			protectMainCheckout(main, ids);
			expectNoPackedRefsNames(f.gitDir);
			const again = turnHelperCommit(ids, script, f.wt);
			expect(again.stdout).toContain("HELPER OK");
			expect(layoutOwnerDrift(main, ids)).toEqual([]);
		},
	);

	test("prepareRunWorkspace refuses an invalid main file name before any change", () => {
		const ws = freshDir("ws-mainfiles");
		const main = join(ws, "mf-proj");
		mkdirSync(join(main, ".git"), { recursive: true });
		chmodSync(main, 0o755);
		const run = (name: string) =>
			prepareRunWorkspace(main, selfIds(), ws, "mf-proj", {
				mainFiles: [name],
			});
		for (const name of [
			"",
			".",
			"..",
			".git",
			".worktrees",
			"../x",
			"a/b",
			"a\0b",
			"x".repeat(256),
			"\u00e9".repeat(128),
		])
			expect(() => run(name)).toThrow(/invalid main file name/);
		expect(statSync(main).mode & 0o7777).toBe(0o755);
	});

	test("property: a main file name passes only as one plain entry name", async () => {
		const ws = freshDir("ws-mainfiles-prop");
		const main = join(ws, "mfp-proj");
		mkdirSync(join(main, ".git"), { recursive: true });
		const reserved = [".", "..", ".git", ".worktrees"];
		await fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						...reserved,
						"",
						"a/b",
						"x".repeat(255),
						"x".repeat(256),
					),
					fc.string({ maxLength: 300, unit: "binary" }),
				),
				(name) => {
					const valid =
						name !== "" &&
						!name.includes("/") &&
						!name.includes("\0") &&
						!reserved.includes(name) &&
						Buffer.byteLength(name) <= 255;
					let threw = false;
					try {
						prepareRunWorkspace(main, selfIds(), ws, "mfp-proj", {
							mainFiles: [name],
						});
					} catch (err) {
						threw = /invalid main file name/.test(String(err));
						if (!threw) throw err;
					}
					return threw === !valid;
				},
			),
			{ numRuns: 150, examples: [["x".repeat(255)], ["\u00e9".repeat(128)]] },
		);
	});

	rootTest(
		"the turn uid can append to .git/info/exclude in both modes but cannot write .git/config",
		() => {
			const f = layoutFixture("exclude-proj");
			const exclude = join(f.main, ".git", "info", "exclude");
			const config = join(f.main, ".git", "config");
			const configBefore = readFileSync(config, "utf8");
			const append = (line: string, path: string) =>
				asTurn(f.ids, f.main, [
					"sh",
					"-c",
					'printf "%s\\n" "$1" >> "$2"',
					"sh",
					line,
					path,
				]).exitCode;

			prepareRunWorkspace(f.wt, f.ids, f.ws, "exclude-proj");
			expect(statSync(exclude).uid).toBe(f.ids.uid);
			expect(append("worktree-run", exclude)).toBe(0);
			expect(append("x", config)).not.toBe(0);

			// An absent info dir: the run creates a server dir and an empty,
			// uid-owned exclude.
			rmSync(join(f.main, ".git", "info"), { recursive: true });
			prepareRunWorkspace(f.main, f.ids, f.ws, "exclude-proj");
			expect(statSync(join(f.main, ".git", "info")).uid).toBe(0);
			expect(statSync(exclude).uid).toBe(f.ids.uid);
			expect(append("AGENTS.md", exclude)).toBe(0);
			expect(append("x", config)).not.toBe(0);
			expect(readFileSync(exclude, "utf8")).toBe("AGENTS.md\n");
			if (isRoot) {
				// Root ignores the turn-uid restriction on its own layout
				// pass: prepareRunWorkspace's privileged branch runs
				// protectPinned, whose ensureNoAutoPackRefs appends the
				// OTTR-1400 no-packing defaults to .git/config once (the
				// first, worktree-mode call; the key check keeps the second
				// call from appending again). A root run therefore reads
				// exactly these entries behind the original bytes.
				const block =
					'[gc]\n\tpackRefs = false\n[maintenance "pack-refs"]\n\tenabled = false\n\tauto = false\n';
				expect(readFileSync(config, "utf8")).toBe(
					configBefore.endsWith("\n")
						? configBefore + block
						: `${configBefore}\n${block}`,
				);
			} else {
				// A real turn uid runs no protected layout (the privileged
				// branch is euid-gated): the config bytes stay unchanged.
				expect(readFileSync(config, "utf8")).toBe(configBefore);
			}
		},
	);

	rootTest(
		"layoutOwnerDrift finds wrong owners and fixLayoutOwners sets the layout's",
		() => {
			const f = layoutFixture("drift-proj");
			chownTree(f.wt, f.ids);
			protectMainCheckout(f.main, f.ids);
			// OTTR-1255: a root-owned file in a card gitdir blocks the card's commits.
			const cardLog = join(f.main, ".git", "worktrees", "c1", "logs", "HEAD");
			chownSync(cardLog, 0, 0);
			// A turn-owned target ref in the protected layout.
			const mainRef = join(f.main, ".git", "refs", "heads", "main");
			chownSync(mainRef, f.ids.uid, f.ids.gid);
			chmodSync(mainRef, 0o664);

			const drift = layoutOwnerDrift(f.main, f.ids);
			expect(drift).toContainEqual({ path: cardLog, uid: 0, want: f.ids.uid });
			expect(drift).toContainEqual({ path: mainRef, uid: f.ids.uid, want: 0 });
			expect(drift).toHaveLength(2);
			expect(layoutOwnerDrift(f.main, f.ids, 1)).toHaveLength(1);

			expect(fixLayoutOwners(f.main, f.ids)).toBe(2);
			expect(statSync(cardLog).uid).toBe(f.ids.uid);
			expect(statSync(mainRef).uid).toBe(0);
			// A path made root's loses group write like the layout's server parts.
			expect(statSync(mainRef).mode & 0o022).toBe(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			expect(fixLayoutOwners(f.main, f.ids)).toBe(0);
		},
	);

	rootTest(
		"layoutOwnerDrift without the marker flags only root-owned turn parts",
		() => {
			const f = layoutFixture("drift-open");
			// A project never protected: the uid owns everything, server parts
			// included, and one card gitdir file is root's (OTTR-1255).
			chownTree(f.main, f.ids);
			const cardLog = join(f.main, ".git", "worktrees", "c1", "logs", "HEAD");
			chownSync(cardLog, 0, 0);
			expect(existsSync(join(f.main, ".git", MAIN_PROTECTED_MARKER))).toBe(
				false,
			);
			expect(statSync(join(f.main, ".git", "HEAD")).uid).toBe(f.ids.uid);

			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([
				{ path: cardLog, uid: 0, want: f.ids.uid },
			]);
			expect(fixLayoutOwners(f.main, f.ids)).toBe(1);
			expect(statSync(cardLog).uid).toBe(f.ids.uid);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	rootTest(
		"fixLayoutOwners quarantines a turn-created refs/ottr staging tree instead of chowning it",
		() => {
			const f = layoutFixture("quar-gate");
			chownTree(f.wt, f.ids);
			protectMainCheckout(f.main, f.ids);
			// The turn's plant (OTTR-1559): refs/ottr under the sticky refs/, a gate
			// leaf that aliases refs/heads/main. The old repair chowned the whole
			// tree to root, laundering the plant into server state.
			const planted = join(f.main, ".git", "refs", "ottr");
			mkdirSync(join(planted, "gate"), { recursive: true });
			writeFileSync(join(planted, "gate", "main"), "ref: refs/heads/main\n");
			chownTree(planted, f.ids);
			const mainTip = readFileSync(
				join(f.main, ".git", "refs", "heads", "main"),
				"utf8",
			);

			expect(layoutOwnerDrift(f.main, f.ids)).toContainEqual({
				path: planted,
				uid: f.ids.uid,
				want: 0,
			});
			expect(fixLayoutOwners(f.main, f.ids)).toBe(1);
			// The plant moved whole into the closed .git's quarantine, bytes and
			// owner untouched: the repair never chowns a staging plant in place,
			// and refs/heads/main keeps its value.
			const quars = readdirSync(join(f.main, ".git")).filter((n) =>
				n.startsWith("ottr-quar-"),
			);
			expect(quars).toHaveLength(1);
			const quarLeaf = join(f.main, ".git", quars[0]!, "refs/ottr/gate/main");
			expect(readFileSync(quarLeaf, "utf8")).toBe("ref: refs/heads/main\n");
			expect(statSync(quarLeaf).uid).toBe(f.ids.uid);
			expect(existsSync(planted)).toBe(false);
			expect(
				readFileSync(join(f.main, ".git", "refs", "heads", "main"), "utf8"),
			).toBe(mainTip);
			// The next pass gives the three moved entries to root inside the
			// quarantine; refs/ottr stays gone and nothing drifts after it.
			expect(fixLayoutOwners(f.main, f.ids)).toBe(3);
			expect(statSync(quarLeaf).uid).toBe(0);
			expect(existsSync(planted)).toBe(false);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);
	rootTest(
		"fixLayoutOwners quarantines same-named staging leaves without losing one",
		() => {
			const f = layoutFixture("quar-collide");
			chownTree(f.wt, f.ids);
			protectMainCheckout(f.main, f.ids);
			// OTTR-1631's class check: two independent plants with one leaf name (a
			// fetch/main beside a gate/main). The old bare-leaf quarantine target let
			// the second rename silently replace the first quarantined leaf.
			mkdirSync(join(f.main, ".git", "refs", "ottr", "fetch"), {
				recursive: true,
			});
			mkdirSync(join(f.main, ".git", "refs", "ottr", "gate"), {
				recursive: true,
			});
			writeFileSync(
				join(f.main, ".git", "refs", "ottr", "fetch", "main"),
				"one\n",
			);
			writeFileSync(
				join(f.main, ".git", "refs", "ottr", "gate", "main"),
				"two\n",
			);
			chownSync(
				join(f.main, ".git", "refs", "ottr", "fetch", "main"),
				f.ids.uid,
				f.ids.gid,
			);
			chownSync(
				join(f.main, ".git", "refs", "ottr", "gate", "main"),
				f.ids.uid,
				f.ids.gid,
			);
			const mainTip = readFileSync(
				join(f.main, ".git", "refs", "heads", "main"),
				"utf8",
			);
			expect(fixLayoutOwners(f.main, f.ids)).toBe(2);
			const quars = readdirSync(join(f.main, ".git")).filter((n) =>
				n.startsWith("ottr-quar-"),
			);
			expect(quars).toHaveLength(1);
			const quarRoot = join(f.main, ".git", quars[0]!);
			// Each plant sits under its own path below the git dir: both leaves
			// survive, bytes intact, and the shared refs tree never moved.
			expect(readFileSync(join(quarRoot, "refs/ottr/fetch/main"), "utf8")).toBe(
				"one\n",
			);
			expect(readFileSync(join(quarRoot, "refs/ottr/gate/main"), "utf8")).toBe(
				"two\n",
			);
			expect(
				existsSync(join(f.main, ".git", "refs", "ottr", "fetch", "main")),
			).toBe(false);
			expect(
				existsSync(join(f.main, ".git", "refs", "ottr", "gate", "main")),
			).toBe(false);
			expect(
				readFileSync(join(f.main, ".git", "refs", "heads", "main"), "utf8"),
			).toBe(mainTip);
			// The moved leaves still carry the turn uid inside the quarantine; the
			// next pass gives them to root there (the doc comment), and the pass
			// after that fixes nothing.
			expect(fixLayoutOwners(f.main, f.ids)).toBe(2);
			expect(fixLayoutOwners(f.main, f.ids)).toBe(0);
			expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
		},
	);

	test("the production root lists split boot from the per-run close (OTTR-1631)", () => {
		// src/worker.ts reads the same exported functions, so the values are
		// pinned without root: boot may cover both container roots; the per-run
		// close covers the state-data root only. The old two-root per-run list
		// handed /workspace/<project> — the checkout — to the turn uid at every
		// run start (OTTR-1632).
		const saved = {
			ws: process.env.OTTR_WORKSPACE_ROOT,
			data: process.env.OTTR_DATA_ROOT,
		};
		const unset = (): void => {
			delete process.env.OTTR_WORKSPACE_ROOT;
			delete process.env.OTTR_DATA_ROOT;
		};
		try {
			unset();
			expect(runDataRoots()).toEqual(["/data"]);
			expect(bootDataRoots()).toEqual(["/workspace", "/data"]);
			expect(workspaceRoot()).toBe("/workspace");
			expect(dataRoot()).toBe("/data");
			// The invariant the fix rests on: the per-run list never names the
			// workspace root.
			expect(runDataRoots()).not.toContain(workspaceRoot());
			// The env seam the root-gated run-start test uses.
			process.env.OTTR_DATA_ROOT = "/tmp/ottr-data-seam";
			expect(runDataRoots()).toEqual(["/tmp/ottr-data-seam"]);
			expect(bootDataRoots()).toEqual(["/workspace", "/tmp/ottr-data-seam"]);
		} finally {
			unset();
			if (saved.ws !== undefined) process.env.OTTR_WORKSPACE_ROOT = saved.ws;
			if (saved.data !== undefined) process.env.OTTR_DATA_ROOT = saved.data;
		}
	});

	rootTest(
		"a run start never hands the main checkout to the uid (OTTR-1631)",
		() => {
			// The production lists over temp bases (the env seam above): the
			// control act runs the old two-root close and proves the measurement
			// catches the hole; the fix act runs the production per-run list and
			// proves a run start with a correct layout writes nothing in the
			// checkout — owner and ctime of .git/config, .git/refs,
			// refs/heads/main and a main working-tree file stay as they were.
			const f = layoutFixture("close-proj");
			const dataDir = freshDir("close-data", true);
			const saved = {
				ws: process.env.OTTR_WORKSPACE_ROOT,
				data: process.env.OTTR_DATA_ROOT,
			};
			process.env.OTTR_WORKSPACE_ROOT = f.ws;
			process.env.OTTR_DATA_ROOT = dataDir;
			const watched = [
				join(f.main, ".git", "config"),
				join(f.main, ".git", "refs"),
				join(f.main, ".git", "refs", "heads", "main"),
				join(f.main, "f.txt"),
			];
			const snap = (): string[] =>
				watched.map((p) => {
					const st = statSync(p);
					return `${st.uid}:${st.gid}:${st.mode}:${st.ctimeMs}`;
				});
			const layoutOk = (): void => {
				protectMainCheckout(f.main, f.ids);
				expect(layoutOwnerDrift(f.main, f.ids)).toEqual([]);
			};
			try {
				layoutOk();
				mkdirSync(join(dataDir, "close-proj"), { recursive: true });
				const before = snap();
				// Control: the old two-root per-run close DOES hand the checkout
				// to the uid (owner and ctime change). This is what the fix
				// removes; the act fails if the production list ever returns.
				prepareRunOwnership(
					[workspaceRoot(), dataRoot()],
					workspaceRoot(),
					f.wt,
					f.ids,
					"close-proj",
				);
				// The snap above is the control: the old two-root close bumped the
				// watched ctimes even though prepareRunWorkspace (the second half of
				// prepareRunOwnership) hands .git/refs back to root at once.
				expect(snap()).not.toEqual(before);
				expect(statSync(join(f.main, ".git", "refs")).uid).toBe(0);
				// The fix: the production per-run list is /data only, so a run
				// start changes neither the owner nor the ctime of the checkout.
				layoutOk();
				const correct = snap();
				prepareRunOwnership(
					runDataRoots(),
					workspaceRoot(),
					f.wt,
					f.ids,
					"close-proj",
				);
				expect(snap()).toEqual(correct);
				// The card worktree still belongs to the turn uid, mode 0700, and
				// so does /data/<project>.
				expect(statSync(f.wt).uid).toBe(f.ids.uid);
				expect(statSync(f.wt).mode & 0o777).toBe(0o700);
				expect(statSync(join(dataDir, "close-proj")).uid).toBe(f.ids.uid);
				expect(statSync(join(dataDir, "close-proj")).mode & 0o777).toBe(0o700);
			} finally {
				if (saved.ws === undefined) delete process.env.OTTR_WORKSPACE_ROOT;
				else process.env.OTTR_WORKSPACE_ROOT = saved.ws;
				if (saved.data === undefined) delete process.env.OTTR_DATA_ROOT;
				else process.env.OTTR_DATA_ROOT = saved.data;
			}
		},
		60_000,
	);

	rootTest(
		"protectMainCheckout refuses a planted symlink for a sticky dir",
		() => {
			const f = layoutFixture("plant-logs");
			const outside = freshDir("plant-logs-outside");
			rmSync(join(f.main, ".git", "logs"), { recursive: true });
			symlinkSync(outside, join(f.main, ".git", "logs"));
			expect(() => protectMainCheckout(f.main, f.ids)).toThrow(/planted/);
			expect(statSync(outside).uid).not.toBe(f.ids.uid);
			expect(readdirSync(outside)).toEqual([]);
		},
	);
});

test("chownTree leaves an entry alone that has the right owner", async () => {
	const tree = freshDir("right-owner");
	mkdirSync(join(tree, "sub"));
	writeFileSync(join(tree, "sub", "f.txt"), "x\n");
	symlinkSync("f.txt", join(tree, "sub", "link"));
	const ctimes = (): number[] =>
		["sub", "sub/f.txt", "sub/link"].map(
			(p) => lstatSync(join(tree, p)).ctimeMs,
		);
	const before = ctimes();
	// The kernel stamps a ctime from its own clock, so a real delay must pass.
	await Bun.sleep(15);
	chownTree(tree, selfIds());
	// A new ctime makes git read the whole file again.
	expect(ctimes()).toEqual(before);
});

rootTest("chownTree corrects a wrong group and a wrong uid", () => {
	const tree = freshDir("wrong-half");
	const ids = projectTurnUid("half-proj");
	const wrong: [name: string, uid: number, gid: number][] = [
		["group", ids.uid, 0],
		["uid", 0, ids.gid],
	];
	for (const [name, uid, gid] of wrong) {
		writeFileSync(join(tree, name), "x\n");
		chownSync(join(tree, name), uid, gid);
	}
	chownTree(tree, ids);
	for (const [name] of wrong)
		expect(statSync(join(tree, name))).toMatchObject(ids);
});

describe("prepareLocalRunOwnership", () => {
	const ids = isRoot ? projectTurnUid("proj") : selfIds();
	function run() {
		const workspace = freshDir("local-ws", true);
		const cwd = join(workspace, "proj", ".worktrees", "T1");
		const data = join(freshDir("local-data", true), "proj");
		for (const dir of [join(workspace, "proj", ".git"), cwd, data])
			mkdirSync(dir, { recursive: true });
		return { workspace, cwd, data, sessions: join(data, "sessions") };
	}

	test("hands over the data dir and the worktree while other work runs", async () => {
		const { workspace, cwd, data, sessions } = run();
		const files = [join(cwd, "f.txt"), join(data, "s.jsonl")];
		for (const file of files) writeFileSync(file, "x\n");
		let rounds = 0;
		const work = setInterval(() => {
			rounds += 1;
		}, 1);
		await prepareLocalRunOwnership(sessions, workspace, cwd, ids, "proj");
		clearInterval(work);
		// The start of the child alone takes longer than these rounds.
		expect(rounds).toBeGreaterThan(5);
		for (const dir of [cwd, data])
			expect(statSync(dir).mode & 0o777).toBe(0o700);
		for (const path of [...files, sessions])
			expect(statSync(path)).toMatchObject(ids);
	});

	test("a refused worktree rejects with the reason and changes no data dir", async () => {
		const { workspace, cwd, data, sessions } = run();
		const mode = statSync(data).mode;
		await expect(
			prepareLocalRunOwnership(sessions, workspace, cwd, ids, "other"),
		).rejects.toThrow(
			new Error(`turn-uid: run cwd ${cwd} does not belong to project other`),
		);
		expect(statSync(data).mode).toBe(mode);
		expect(existsSync(sessions)).toBe(false);
	});
});

rootTest("chownTree leaves symlink targets untouched", () => {
	const tree = freshDir("chown-tree");
	const target = freshDir("chown-outside");
	const ids = projectTurnUid("chown-proj");
	mkdirSync(join(tree, "sub"), { recursive: true });
	writeFileSync(join(tree, "sub", "f.txt"), "x\n");
	const outside = join(target, "victim.txt");
	writeFileSync(outside, "v\n");
	symlinkSync(outside, join(tree, "sub", "link"));

	chownTree(tree, ids);
	// Every real entry is the uid's; the link target is not.
	expect(statSync(join(tree, "sub", "f.txt")).uid).toBe(ids.uid);
	expect(statSync(outside).uid).not.toBe(ids.uid);
	expect(lstatSync(join(tree, "sub", "link")).uid).toBe(ids.uid);
	// A symlink as the walked root fails the run (fail closed).
	expect(() => chownTree(join(tree, "sub", "link"), ids)).toThrow(/symlink/);
});

rootTest(
	"renames after the pin cannot redirect the walk into impostors",
	() => {
		const ws = freshDir("rename-ws");
		const ids = projectTurnUid("rename-proj");
		const root = join(ws, "root");
		mkdirSync(join(root, "sub"), { recursive: true });
		writeFileSync(join(root, "sub", "mine.txt"), "x\n");

		// The daemon pins the root BEFORE any attacker action: the open is the
		// race window's entry.
		const fd = openPinned(root);
		try {
			// Mid-walk swaps, after the pin: the uid renames the walked dir twice
			// and plants an impostor at every path a resolving walk could land on.
			// A chownTreeFd that resolves the fd back to its path (readlinkSync)
			// or follows any path under the old root would chown an impostor's
			// file; the anchored walk must chown the pinned inode's children.
			renameSync(root, `${root}-a`);
			mkdirSync(join(root, "steal-a"), { recursive: true });
			const victimA = join(root, "steal-a", "victim.txt");
			writeFileSync(victimA, "v\n");
			chmodSync(victimA, 0o644);
			renameSync(`${root}-a`, `${root}-b`);
			mkdirSync(join(`${root}-a`, "steal-b"), { recursive: true });
			const victimB = join(`${root}-a`, "steal-b", "victim.txt");
			writeFileSync(victimB, "v\n");
			chmodSync(victimB, 0o644);

			chownTreeFd(fd, ids);

			// The walk followed the pinned inode (now named root-b): its children
			// are the uid's, and both impostors stayed root-owned.
			expect(statSync(join(`${root}-b`, "sub")).uid).toBe(ids.uid);
			expect(statSync(join(`${root}-b`, "sub", "mine.txt")).uid).toBe(ids.uid);
			expect(statSync(victimA).uid).not.toBe(ids.uid);
			expect(statSync(victimB).uid).not.toBe(ids.uid);
			expect(statSync(join(root, "steal-a")).uid).not.toBe(ids.uid);
			expect(statSync(join(`${root}-a`, "steal-b")).uid).not.toBe(ids.uid);
		} finally {
			closeSync(fd);
		}
	},
);

test("chownTreeFd continues chowning after a pinned directory is removed mid-walk", () => {
	const ws = freshDir("removed-ws");
	// Only root can give a file away; stayFd proves the walk for every other uid.
	const ids = isRoot ? projectTurnUid("removed-proj") : selfIds();
	const root = join(ws, "root");
	mkdirSync(join(root, "gone"), { recursive: true });
	mkdirSync(join(root, "stay"), { recursive: true });
	const survivor = join(root, "stay", "s.txt");
	writeFileSync(survivor, "x\n");
	const goneIno = statSync(join(root, "gone")).ino;
	const stayIno = statSync(join(root, "stay")).ino;

	// The removed-mid-walk seam: real listings everywhere, except the pinned
	// 'gone' fd — the test removes that subdirectory after the walk pinned it
	// and its listing then reports the unlink exactly as the kernel's scandir
	// does on a magic link of an unlinked directory.
	let goneFd = -1;
	let stayFd = -1;
	const listDir = (viaDir: string): string[] => {
		const m = /^\/proc\/self\/fd\/(\d+)$/.exec(viaDir);
		if (!m) return readdirSync(viaDir);
		const st = statSync(viaDir);
		if (st.ino === goneIno) {
			goneFd = Number(m[1]);
			rmSync(join(root, "gone"), { recursive: true, force: true });
			throw Object.assign(
				new Error(`ENOENT: no such file or directory, scandir '${viaDir}'`),
				{ code: "ENOENT", errno: -2, syscall: "scandir", path: viaDir },
			);
		}
		if (st.ino === stayIno) stayFd = Number(m[1]);
		if (Number(m[1]) === rootFd) {
			// The root's listing order decides the walk's LIFO order: 'gone'
			// last makes its ENOENT fire before the surviving subtree's own
			// listing pass, so a walk that stops at the failure leaves the
			// survivor unchowned and fails the assertions below.
			return readdirSync(viaDir).sort((a, b) =>
				a === "gone" ? 1 : b === "gone" ? -1 : 0,
			);
		}
		return readdirSync(viaDir);
	};

	const rootFd = openPinned(root);
	try {
		chownTreeFd(rootFd, ids, listDir);
		// The ENOENT came first (goneFd recorded, stay listed after it) and
		// the walk still chowned the surviving subtree afterwards. Both walked
		// fds are closed — the removed dir's own fd and
		// the survivor's — and the caller's root fd is still open.
		expect(goneFd).toBeGreaterThan(0);
		expect(stayFd).toBeGreaterThan(0);
		expect(statSync(survivor).uid).toBe(ids.uid);
		expect(statSync(join(root, "stay")).uid).toBe(ids.uid);
		expect(() => fstatSync(goneFd)).toThrow();
		expect(() => fstatSync(stayFd)).toThrow();
		expect(fstatSync(rootFd).isDirectory()).toBe(true);
	} finally {
		closeSync(rootFd);
	}
});

test("chownTreeFd keeps the caller's root fd when the root listing ENOENTs", () => {
	const ws = freshDir("root-gone-ws");
	const ids = selfIds();
	const root = join(ws, "root");
	mkdirSync(root, { recursive: true });
	const rootFd = openPinned(root);
	try {
		const enoent = Object.assign(new Error("scandir enoent"), {
			code: "ENOENT",
			errno: -2,
			syscall: "scandir",
			path: `/proc/self/fd/${rootFd}`,
		});
		// The root itself unlinked mid-walk: the walk continues and leaves the
		// caller's fd open (the caller closes it, as chownTree's finally does).
		chownTreeFd(rootFd, ids, () => {
			throw enoent;
		});
		expect(fstatSync(rootFd).isDirectory()).toBe(true);
	} finally {
		closeSync(rootFd);
	}
});

test("chownTreeFd still throws on a readdir failure that is not ENOENT", () => {
	const ws = freshDir("readdir-eacces-ws");
	const ids = selfIds();
	const root = join(ws, "root");
	mkdirSync(join(root, "sub"), { recursive: true });
	const rootFd = openPinned(root);
	try {
		const eacces = Object.assign(new Error("permission denied, scandir"), {
			code: "EACCES",
			errno: -13,
			syscall: "scandir",
		});
		let err: unknown;
		try {
			chownTreeFd(rootFd, ids, () => {
				throw eacces;
			});
		} catch (e) {
			err = e;
		}
		expect((err as NodeJS.ErrnoException).code).toBe("EACCES");
	} finally {
		closeSync(rootFd);
	}
});

rootTest("closeProjectDir chowns the whole project data tree", () => {
	const root = freshDir("close-root");
	const ids = projectTurnUid("close-proj");
	const dir = join(root, "close-proj");
	mkdirSync(join(dir, "sessions"), { recursive: true });
	writeFileSync(join(dir, "sessions", "s1.jsonl"), "x\n");
	chmodSync(join(dir, "sessions", "s1.jsonl"), 0o644);
	// The server (root) wrote the files; the close hands the tree to the uid.
	closeProjectDir(dir, ids);
	expect(statSync(dir).uid).toBe(ids.uid);
	expect(statSync(join(dir, "sessions")).uid).toBe(ids.uid);
	expect(statSync(join(dir, "sessions", "s1.jsonl")).uid).toBe(ids.uid);
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	// Missing and non-dir entries are no-ops.
	closeProjectDir(join(root, "missing"), ids);
	writeFileSync(join(root, "afile"), "x");
	closeProjectDir(join(root, "afile"), ids);
	expect(lstatSync(join(root, "afile")).isDirectory()).toBe(false);
});

rootTest("bootTurnIsolation hardens the shared home and closes roots", () => {
	const workerHome = freshDir("boot-home");
	const rootA = freshDir("boot-root-a");
	const rootB = freshDir("boot-root-b");
	mkdirSync(join(workerHome, ".omp", "agent"), { recursive: true });
	writeFileSync(join(workerHome, ".omp", "agent", "agent.db"), "store");
	chmodSync(join(workerHome, ".omp", "agent", "agent.db"), 0o600);
	const homesRoot = freshDir("boot-homes");
	for (const [name, mode] of [
		["proj-a", 0o755],
		["proj-b", 0o755],
	] as const) {
		mkdirSync(join(rootA, name), { recursive: true });
		chmodSync(join(rootA, name), mode);
		mkdirSync(join(homesRoot, name));
	}
	mkdirSync(join(rootB, "proj-a"), { recursive: true });

	const notes = bootTurnIsolation(workerHome, [rootA, rootB], homesRoot);
	expect(notes).toEqual([]);
	const idsA = projectTurnUid("proj-a");
	const idsB = projectTurnUid("proj-b");
	// Shared home: traversable, not listable, for turn uids (0711).
	const homeMode = statSync(workerHome).mode & 0o777;
	expect(homeMode & 0o004).toBe(0);
	expect(homeMode & 0o001).toBe(0o001);
	expect(
		statSync(join(workerHome, ".omp", "agent", "agent.db")).mode & 0o777,
	).toBe(0o666);
	// The store's dir is sticky-writable (sqlite journals); sessions and logs
	// are sticky write-only-for-others (each uid keeps its entries private).
	expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o777).toBe(0o777);
	expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o1000).toBe(
		0o1000,
	);
	const sessions = statSync(join(workerHome, ".omp", "agent", "sessions"));
	expect(sessions.mode & 0o777).toBe(0o733);
	expect(sessions.mode & 0o1000).toBe(0o1000);
	// Project dirs under each root carry their project uid and are closed.
	expect(statSync(join(rootA, "proj-a")).uid).toBe(idsA.uid);
	expect(statSync(join(rootA, "proj-a")).mode & 0o777).toBe(0o700);
	expect(statSync(join(rootA, "proj-b")).uid).toBe(idsB.uid);
	expect(statSync(join(rootB, "proj-a")).uid).toBe(idsA.uid);
});

rootTest(
	"bootTurnIsolation closes only served project dirs (OTTR-1505)",
	() => {
		// alate (root) writes /workspace/.alate; the old sweep handed it, the
		// mirror CA dir and scratch dirs to the uid their names hash to.
		const workerHome = freshDir("boot-home-served");
		const root = freshDir("boot-root-served");
		const homesRoot = freshDir("boot-homes-served");
		mkdirSync(join(homesRoot, "proj-served"));
		const shapes = [
			["proj-served", 0, 0, 0o755],
			[".alate", 0, 0, 0o755],
			["_mirror", 0, 0, 0o755],
			["unregistered", 4242, 4243, 0o750],
		] as const;
		for (const [name, uid, gid, mode] of shapes) {
			mkdirSync(join(root, name));
			chownSync(join(root, name), uid, gid);
			chmodSync(join(root, name), mode);
		}
		writeFileSync(join(root, ".alate", "captured-projects.json"), "{}");

		expect(bootTurnIsolation(workerHome, [root], homesRoot)).toEqual([]);
		const served = statSync(join(root, "proj-served"));
		expect(served.uid).toBe(projectTurnUid("proj-served").uid);
		expect(served.gid).toBe(projectTurnUid("proj-served").gid);
		expect(served.mode & 0o7777).toBe(0o700);
		for (const [name, uid, gid, mode] of shapes.slice(1)) {
			const st = statSync(join(root, name));
			expect([name, st.uid, st.gid, st.mode & 0o7777]).toEqual([
				name,
				uid,
				gid,
				mode,
			]);
		}
		expect(statSync(join(root, ".alate", "captured-projects.json")).uid).toBe(
			0,
		);
	},
);

test("servedProjects lists only the real dirs under the turn-homes root", () => {
	const homesRoot = freshDir("served-homes");
	mkdirSync(join(homesRoot, "proj-a"));
	mkdirSync(join(homesRoot, ".dot-proj"));
	writeFileSync(join(homesRoot, "a-file"), "x");
	symlinkSync(join(homesRoot, "proj-a"), join(homesRoot, "linked"));
	const notes: string[] = [];
	expect([...servedProjects(homesRoot, notes)].sort()).toEqual([
		".dot-proj",
		"proj-a",
	]);
	// A stack where no turn ran yet has no turn-homes root: nothing is served.
	expect(servedProjects(join(homesRoot, "missing"), notes).size).toBe(0);
	expect(notes).toEqual([]);
	// An unreadable root closes nothing and says why.
	expect(servedProjects(join(homesRoot, "a-file"), notes).size).toBe(0);
	expect(notes).toHaveLength(1);
	expect(notes[0]).toContain("no project dir closed");
});

rootTest("bootTurnIsolation skips the chmod on a mounted store", () => {
	const workerHome = freshDir("boot-home-mounted");
	mkdirSync(join(workerHome, ".omp", "agent"), { recursive: true });
	const db = join(workerHome, ".omp", "agent", "agent.db");
	writeFileSync(db, "store");
	chmodSync(db, 0o600);
	const notes = bootTurnIsolation(workerHome, [], join(workerHome, "homes"), {
		isMounted: (p) => p === db,
	});
	expect(statSync(db).mode & 0o777).toBe(0o600);
	expect(notes.some((n) => n.includes("mount"))).toBe(true);
});

rootTest("bootTurnIsolation leaves a planted store sibling untouched", () => {
	// The store dir is sticky-writable: a turn can plant agent.db-wal as a
	// symlink. Boot refuses the non-plain entry with a note and never chmods
	// through it, so the link's target keeps its mode.
	const workerHome = freshDir("boot-home-wal");
	const agentDir = join(workerHome, ".omp", "agent");
	mkdirSync(agentDir, { recursive: true });
	const foreign = join(freshDir("boot-wal-foreign"), "victim");
	writeFileSync(foreign, "secret");
	chmodSync(foreign, 0o600);
	symlinkSync(foreign, join(agentDir, "agent.db-wal"));
	const db = join(agentDir, "agent.db");
	writeFileSync(db, "store");
	chmodSync(db, 0o600);
	const notes = bootTurnIsolation(workerHome, [], join(workerHome, "homes"));
	expect(notes.some((n) => n.includes("not a plain file"))).toBe(true);
	expect(statSync(foreign).mode & 0o777).toBe(0o600);
	expect(statSync(db).mode & 0o777).toBe(0o666);
});

rootTest(
	"bootTurnIsolation survives a journal swapped to a FIFO mid-check",
	() => {
		// The stat-to-open race from another worker's turn: the hook swaps the wal
		// before its chmod, so the pinned open meets a FIFO. O_NONBLOCK keeps boot
		// from hanging; the descriptor check turns the chmod into a note, and the
		// plain db still gets restored.
		const workerHome = freshDir("boot-home-fifo");
		const agentDir = join(workerHome, ".omp", "agent");
		mkdirSync(agentDir, { recursive: true });
		const db = join(agentDir, "agent.db");
		const wal = join(agentDir, "agent.db-wal");
		writeFileSync(db, "store");
		chmodSync(db, 0o600);
		writeFileSync(wal, "wal");
		chmodSync(wal, 0o600);
		let calls = 0;
		const notes = bootTurnIsolation(workerHome, [], join(workerHome, "homes"), {
			beforeChmod: () => {
				calls += 1;
				if (calls === 2) {
					rmSync(wal);
					Bun.spawnSync(["mkfifo", wal]);
				}
			},
		});
		expect(calls).toBe(2);
		expect(notes.some((n) => n.includes("agent.db-wal chmod failed"))).toBe(
			true,
		);
		expect(statSync(wal).isFIFO()).toBe(true);
		expect(statSync(db).mode & 0o777).toBe(0o666);
	},
);

rootTest(
	"bootTurnIsolation leaves a journal that is itself a mount to the host",
	() => {
		// Any one of the three store entries can be its own bind mount: the wal
		// mount keeps the host's mode while the plain db gets restored.
		const workerHome = freshDir("boot-home-wal-mount");
		const agentDir = join(workerHome, ".omp", "agent");
		mkdirSync(agentDir, { recursive: true });
		const db = join(agentDir, "agent.db");
		const wal = join(agentDir, "agent.db-wal");
		writeFileSync(db, "store");
		chmodSync(db, 0o600);
		writeFileSync(wal, "wal");
		chmodSync(wal, 0o600);
		const notes = bootTurnIsolation(workerHome, [], join(workerHome, "homes"), {
			isMounted: (p) => p === wal,
		});
		expect(statSync(db).mode & 0o777).toBe(0o666);
		expect(statSync(wal).mode & 0o777).toBe(0o600);
		expect(notes.some((n) => n.includes("agent.db-wal is a mount"))).toBe(true);
	},
);

test("isolationEnabled matches the process uid", () => {
	expect(isolationEnabled()).toBe(
		typeof process.getuid === "function" && process.getuid() === 0,
	);
});

// Per-turn store access (OTTR-1291): stats and chmods only files the test
// owns, so every case runs on every gate, root or not.
describe("ensureTurnStoreAccess", () => {
	/** A layer-copy-shaped store: the copy's agent dir holds a db link into
	 * the flat shared home, like ensureLayerCopy builds for a pinned turn. */
	function freshStore(): {
		workerHome: string;
		storePath: string;
		dbTarget: string;
	} {
		const workerHome = freshDir("store-flat");
		const copyHome = freshDir("store-copy");
		mkdirSync(join(copyHome, ".omp", "agent"), { recursive: true });
		mkdirSync(join(workerHome, ".omp", "agent"), { recursive: true });
		const dbTarget = join(workerHome, ".omp", "agent", "agent.db");
		writeFileSync(dbTarget, "store");
		const storePath = join(copyHome, ".omp", "agent", "agent.db");
		symlinkSync(dbTarget, storePath);
		return { workerHome, storePath, dbTarget };
	}

	/** The healthy boot state: home 0711, agent dir 01777, store 0666. */
	function healthy(workerHome: string, dbTarget: string): void {
		chmodSync(workerHome, 0o711);
		chmodSync(join(workerHome, ".omp", "agent"), 0o1777);
		chmodSync(dbTarget, 0o666);
	}

	test("a clean tree returns null and leaves the modes untouched", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		const ids = projectTurnUid("store-clean-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBeNull();
		expect(statSync(workerHome).mode & 0o777).toBe(0o711);
		expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o7777).toBe(
			0o1777,
		);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
	});

	test("drift through the copy's link restores the flat home and names each entry", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		writeFileSync(`${dbTarget}-wal`, "wal");
		// The root omp reset between turns: dir 0700, db and wal 0600.
		chmodSync(join(workerHome, ".omp", "agent"), 0o700);
		chmodSync(dbTarget, 0o600);
		chmodSync(`${dbTarget}-wal`, 0o600);
		const ids = projectTurnUid("store-drift-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBe(
			`turn-uid: shared store modes drifted for uid ${ids.uid}; restored .omp/agent 700->1777, agent.db 600->666, agent.db-wal 600->666`,
		);
		expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o7777).toBe(
			0o1777,
		);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
		expect(statSync(`${dbTarget}-wal`).mode & 0o777).toBe(0o666);
	});

	test("a store at 0644 lacks the others' write bit and restores to 0666", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		chmodSync(dbTarget, 0o644);
		const ids = projectTurnUid("store-644-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBe(
			`turn-uid: shared store modes drifted for uid ${ids.uid}; restored agent.db 644->666`,
		);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
	});

	test("an agent dir at 0755 lacks the others' write bit and restores to 01777", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		chmodSync(join(workerHome, ".omp", "agent"), 0o755);
		const ids = projectTurnUid("store-755-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBe(
			`turn-uid: shared store modes drifted for uid ${ids.uid}; restored .omp/agent 755->1777`,
		);
		expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o7777).toBe(
			0o1777,
		);
	});

	test("a worker home at 0700 blocks traversal and restores to 0711", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		chmodSync(workerHome, 0o700);
		const ids = projectTurnUid("store-home-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBe(
			`turn-uid: shared store modes drifted for uid ${ids.uid}; restored . 700->711`,
		);
		expect(statSync(workerHome).mode & 0o777).toBe(0o711);
	});

	test("a mounted drifted store refuses and changes no mode", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		chmodSync(workerHome, 0o700);
		chmodSync(join(workerHome, ".omp", "agent"), 0o700);
		chmodSync(dbTarget, 0o600);
		const ids = projectTurnUid("store-mounted-proj");
		let err: Error | null = null;
		try {
			ensureTurnStoreAccess(workerHome, storePath, ids, {
				isMounted: (p) => p === dbTarget,
			});
		} catch (caught) {
			err = caught as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain(STORE_MOUNT_BLOCKED);
		expect(err!.message).toContain(dbTarget);
		expect(err!.message).toContain("(mode 600)");
		expect(err!.message).toContain("host");
		// The refusal throws before any chmod: nothing was restored.
		expect(statSync(workerHome).mode & 0o777).toBe(0o700);
		expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o7777).toBe(
			0o700,
		);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o600);
	});

	test("a mounted store with healthy modes does not throw and returns null", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		const ids = projectTurnUid("store-mounted-ok-proj");
		expect(
			ensureTurnStoreAccess(workerHome, storePath, ids, {
				isMounted: () => true,
			}),
		).toBeNull();
	});

	test("a dangling link naming the trusted store checks the trusted dir only", () => {
		// The db link dangles (the flat db is gone) but names the trusted
		// store: the check verifies the trusted chain, never the uid-owned
		// copy's dirs — root must not chmod a dir the turn can rewrite.
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		const copyAgentDir = dirname(storePath);
		chmodSync(copyAgentDir, 0o755);
		rmSync(dbTarget);
		chmodSync(join(workerHome, ".omp", "agent"), 0o700);
		const ids = projectTurnUid("store-dangling-proj");
		expect(ensureTurnStoreAccess(workerHome, storePath, ids)).toBe(
			`turn-uid: shared store modes drifted for uid ${ids.uid}; restored .omp/agent 700->1777`,
		);
		expect(statSync(join(workerHome, ".omp", "agent")).mode & 0o7777).toBe(
			0o1777,
		);
		// The copy's own agent dir keeps its uid-owned mode.
		expect(statSync(copyAgentDir).mode & 0o7777).toBe(0o755);
		expect(existsSync(dbTarget)).toBe(false);

		// A missing store dir chain fails closed: boot creates `.omp/agent`
		// before any turn, so a missing dir at turn time is a plant, not a
		// fresh deployment.
		const emptyHome = freshDir("store-empty");
		expect(() =>
			ensureTurnStoreAccess(
				emptyHome,
				join(emptyHome, ".omp", "agent", "agent.db"),
				ids,
			),
		).toThrow(/refusing planted store dir/);
	});

	test("a retargeted store link refuses the run and leaves every mode", () => {
		// The copy's agent.db link is uid-owned content: a turn can point it
		// anywhere. The check resolves it and refuses before any chmod, so
		// root's chmod never lands on the foreign target.
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		const foreign = join(freshDir("store-foreign"), "shadow");
		writeFileSync(foreign, "secret");
		chmodSync(foreign, 0o640);
		rmSync(storePath);
		symlinkSync(foreign, storePath);
		const ids = projectTurnUid("store-retarget-proj");
		expect(() => ensureTurnStoreAccess(workerHome, storePath, ids)).toThrow(
			/refusing planted store link .* -> .*shadow/,
		);
		expect(statSync(foreign).mode & 0o777).toBe(0o640);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
	});

	test("a dangling link to a foreign target refuses the run", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		rmSync(storePath);
		symlinkSync(join(freshDir("store-gone"), "gone"), storePath);
		const ids = projectTurnUid("store-dangling-foreign");
		expect(() => ensureTurnStoreAccess(workerHome, storePath, ids)).toThrow(
			/refusing planted store link/,
		);
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
	});

	test("a planted journal symlink refuses the run and keeps the target's mode", () => {
		// The store dir is sticky-writable for every uid: a turn can plant its
		// own agent.db-wal entry as a symlink. The check refuses the entry, so
		// root's chmod never reaches the link's target.
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		const foreign = join(freshDir("store-wal-foreign"), "victim");
		writeFileSync(foreign, "secret");
		chmodSync(foreign, 0o600);
		symlinkSync(foreign, `${dbTarget}-wal`);
		const ids = projectTurnUid("store-wal-proj");
		expect(() => ensureTurnStoreAccess(workerHome, storePath, ids)).toThrow(
			/refusing planted store entry .*agent\.db-wal .*a symlink/,
		);
		expect(statSync(foreign).mode & 0o777).toBe(0o600);
		// The db itself was never reached: the refusal threw before any chmod.
		expect(statSync(dbTarget).mode & 0o777).toBe(0o666);
	});

	test("a planted non-plain store entry refuses the run", () => {
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		rmSync(dbTarget);
		mkdirSync(dbTarget); // A directory where the store file belongs.
		const ids = projectTurnUid("store-dir-proj");
		expect(() => ensureTurnStoreAccess(workerHome, storePath, ids)).toThrow(
			/refusing planted store entry .*not a plain file/,
		);
	});

	test("a journal swapped to a FIFO in the race window refuses without blocking", () => {
		// The stat-to-open race: the swap fires before the first chmod, so the
		// pinned open meets a FIFO where lstat saw a plain file. O_NONBLOCK
		// keeps the open from hanging and the descriptor check refuses it.
		const { workerHome, storePath, dbTarget } = freshStore();
		healthy(workerHome, dbTarget);
		chmodSync(dbTarget, 0o600); // Only the db drifts, so only its chmod fires.
		const ids = projectTurnUid("store-fifo-proj");
		let swaps = 0;
		expect(() =>
			ensureTurnStoreAccess(workerHome, storePath, ids, {
				beforeChmod: () => {
					swaps += 1;
					rmSync(dbTarget);
					Bun.spawnSync(["mkfifo", dbTarget]);
				},
			}),
		).toThrow(/refusing store chmod .*not a plain file/);
		expect(swaps).toBe(1);
		expect(statSync(dbTarget).isFIFO()).toBe(true);
	});
});

rootTest("a cwd naming another project fails the run", () => {
	const ws = freshDir("mismatch-ws");
	const ids = projectTurnUid("mismatch-proj");
	const main = join(ws, "main");
	mkdirSync(join(main, ".git"), { recursive: true });
	mkdirSync(join(main, ".worktrees", "card-1"), { recursive: true });
	expect(() =>
		prepareRunWorkspace(
			join(main, ".worktrees", "card-1"),
			ids,
			ws,
			"other-project",
		),
	).toThrow(/does not belong to project/);
});

// ---------------------------------------------------------------------------
// Project identity provisioning (OTTR-1184)
// ---------------------------------------------------------------------------

// The container's real /etc/passwd at authoring time; the fixture starts every
// provisioning test from real-world data instead of a toy file.
const PASSWD_SNAPSHOT = `root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
bin:x:2:2:bin:/bin:/usr/sbin/nologin
sys:x:3:3:sys:/usr/sbin:/usr/sbin/nologin
sync:x:4:65534:sync:/bin:/bin/sync
games:x:5:60:games:/usr/games:/usr/sbin/nologin
man:x:6:12:man:/var/cache/man:/usr/sbin/nologin
lp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin
mail:x:8:8:mail:/var/mail:/usr/sbin/nologin
news:x:9:9:news:/var/spool/news:/usr/sbin/nologin
uucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin
proxy:x:13:13:proxy:/bin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
backup:x:34:34:backup:/var/backups:/usr/sbin/nologin
list:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin
irc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
bun:x:1000:1000::/home/bun:/bin/sh
`;

const GROUP_SNAPSHOT = `root:x:0:
daemon:x:1:
bin:x:2:
sys:x:3:
adm:x:4:
tty:x:5:
disk:x:6:
lp:x:7:
mail:x:8:
news:x:9:
uucp:x:10:
man:x:12:
proxy:x:13:
kmem:x:15:
dialout:x:20:
fax:x:21:
voice:x:22:
cdrom:x:24:
floppy:x:25:
tape:x:26:
sudo:x:27:
audio:x:29:
dip:x:30:
www-data:x:33:
backup:x:34:
operator:x:37:
list:x:38:
irc:x:39:
src:x:40:
shadow:x:42:
utmp:x:43:
video:x:44:
sasl:x:45:
plugdev:x:46:
staff:x:50:
games:x:60:
users:x:100:
nogroup:x:65534:
bun:x:1000:
_ssh:x:101:
`;

/** A turn home layout without the root-only chown: plain temp dirs. */
function fakeTurnHome(project: string): TurnHome {
	const root = freshDir(`fake-home-${project}`);
	const home = join(root, "home");
	const provision = join(root, "ottr");
	mkdirSync(home, { recursive: true });
	mkdirSync(provision, { recursive: true });
	return { root, home, layers: join(root, "layers"), provision };
}

/** A temp passwd/group pair seeded from the real snapshots. */
function freshIdentityFiles(): { passwd: string; group: string } {
	const dir = freshDir("identity");
	const passwd = join(dir, "passwd");
	const group = join(dir, "group");
	writeFileSync(passwd, PASSWD_SNAPSHOT);
	writeFileSync(group, GROUP_SNAPSHOT);
	return { passwd, group };
}

describe("ensureProjectIdentity", () => {
	test("refuses uid 0 when the records hold it for root", () => {
		// The daemon-test identity selector must never pick uid 0 against the
		// standard root fixture record: ensureProjectIdentity fails closed on
		// an id an unrelated account holds (OTTR-1193), and the run would 500
		// before spawn. This pins the exact collision the selector avoids.
		const paths = freshIdentityFiles();
		const project = "provision-root0";
		const turnHome = fakeTurnHome(project);
		writeFileSync(paths.passwd, "root:x:0:0:root:/root:/bin/bash\n");
		writeFileSync(paths.group, "root:x:0:\n");
		expect(() =>
			ensureProjectIdentity(project, { uid: 0, gid: 0 }, turnHome, paths),
		).toThrow(/id 0 is held by an unrelated account "root"/);
		// Nothing was provisioned for the refused identity.
		expect(readFileSync(paths.passwd, "utf8")).toBe(
			"root:x:0:0:root:/root:/bin/bash\n",
		);
	});

	test("adds one passwd and one group line over the real snapshot", () => {
		const paths = freshIdentityFiles();
		const project = "provision-proj";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		ensureProjectIdentity(project, ids, turnHome, paths);

		const passwd = readFileSync(paths.passwd, "utf8");
		const group = readFileSync(paths.group, "utf8");
		const addedPasswd = passwd
			.slice(PASSWD_SNAPSHOT.length)
			.split("\n")
			.filter((line) => line !== "");
		const addedGroup = group
			.slice(GROUP_SNAPSHOT.length)
			.split("\n")
			.filter((line) => line !== "");
		expect(addedPasswd).toHaveLength(1);
		expect(addedGroup).toHaveLength(1);
		const name = `ottr-${ids.uid}`;
		expect(addedPasswd[0]).toBe(
			`${name}:x:${ids.uid}:${ids.gid}:Ottr turn uid for ${project}:${turnHome.home}:/bin/false`,
		);
		expect(addedGroup[0]).toBe(`${name}:x:${ids.gid}:`);

		const before = [passwd, group];
		ensureProjectIdentity(project, ids, turnHome, paths);
		expect([
			readFileSync(paths.passwd, "utf8"),
			readFileSync(paths.group, "utf8"),
		]).toEqual(before);
	});

	test("a name bound to another uid falls back to -r2", () => {
		const paths = freshIdentityFiles();
		const project = "provision-conflict";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		writeFileSync(
			paths.passwd,
			`${PASSWD_SNAPSHOT}ottr-${ids.uid}:x:1:1::/:/bin/false\n`,
		);
		ensureProjectIdentity(project, ids, turnHome, paths);
		const line = readFileSync(paths.passwd, "utf8")
			.split("\n")
			.find((l) => l.startsWith(`ottr-${ids.uid}-r2:`));
		expect(line).toBeDefined();
		expect(line?.split(":")[2]).toBe(String(ids.uid));
	});

	test("an unrelated account at the hashed uid fails the run", () => {
		const paths = freshIdentityFiles();
		const project = "provision-id-collision";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		writeFileSync(
			paths.passwd,
			`${PASSWD_SNAPSHOT}svc-ldap:x:${ids.uid}:${ids.gid}::/srv/ldap:/bin/false\n`,
		);
		const before = readFileSync(paths.passwd, "utf8");
		expect(() => ensureProjectIdentity(project, ids, turnHome, paths)).toThrow(
			/unrelated/,
		);
		expect(readFileSync(paths.passwd, "utf8")).toBe(before);
	});

	test("an unrelated group at the hashed gid fails the run", () => {
		const paths = freshIdentityFiles();
		const project = "provision-gid-collision";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		writeFileSync(paths.group, `${GROUP_SNAPSHOT}svc-ldap:x:${ids.gid}:\n`);
		const beforeGroup = readFileSync(paths.group, "utf8");
		expect(() => ensureProjectIdentity(project, ids, turnHome, paths)).toThrow(
			/unrelated/,
		);
		// The group check runs first: neither file gains an entry.
		expect(readFileSync(paths.group, "utf8")).toBe(beforeGroup);
		expect(readFileSync(paths.passwd, "utf8")).toBe(PASSWD_SNAPSHOT);
	});

	test("our name and id over a foreign home fails the run", () => {
		const paths = freshIdentityFiles();
		const project = "provision-home-collision";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		writeFileSync(
			paths.passwd,
			`${PASSWD_SNAPSHOT}ottr-${ids.uid}:x:${ids.uid}:${ids.gid}::/elsewhere:/bin/false\n`,
		);
		expect(() => ensureProjectIdentity(project, ids, turnHome, paths)).toThrow(
			/unrelated/,
		);
	});

	test("an unwritable passwd file fails the run", () => {
		const paths = freshIdentityFiles();
		const project = "provision-readonly";
		const ids = projectTurnUid(project);
		const turnHome = fakeTurnHome(project);
		// A directory in place of the file fails the append for root and
		// non-root alike (root overrides plain file modes): the run fails
		// closed either way.
		paths.passwd = join(dirname(paths.passwd), "passwd-dir");
		mkdirSync(paths.passwd);
		expect(() =>
			ensureProjectIdentity(project, ids, turnHome, paths),
		).toThrow();
	});

	test("property: one line per file, ids match, repeat is a no-op", async () => {
		const nameArb = fc
			.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-._ "), {
				minLength: 1,
				maxLength: 40,
			})
			.map((chars) => chars.join("").replace(/^[.\- ]+/, "") || "p");
		await fc.assert(
			fc.property(nameArb, (project) => {
				const dir = mkdtempSync(join(tmpdir(), "ottr-turnuid-prop-"));
				try {
					const paths = { passwd: join(dir, "p"), group: join(dir, "g") };
					writeFileSync(paths.passwd, "");
					writeFileSync(paths.group, "");
					const ids = projectTurnUid(project);
					const turnHome = fakeTurnHome(project);
					ensureProjectIdentity(project, ids, turnHome, paths);
					const passwdLines = readFileSync(paths.passwd, "utf8")
						.split("\n")
						.filter((l) => l !== "");
					const groupLines = readFileSync(paths.group, "utf8")
						.split("\n")
						.filter((l) => l !== "");
					if (passwdLines.length !== 1 || groupLines.length !== 1) return false;
					const passwdFields = passwdLines[0]?.split(":");
					const groupFields = groupLines[0]?.split(":");
					if (passwdFields?.[2] !== String(ids.uid)) return false;
					if (passwdFields?.[3] !== String(ids.gid)) return false;
					if (groupFields?.[2] !== String(ids.gid)) return false;
					const before = [
						readFileSync(paths.passwd, "utf8"),
						readFileSync(paths.group, "utf8"),
					];
					ensureProjectIdentity(project, ids, turnHome, paths);
					return (
						readFileSync(paths.passwd, "utf8") === before[0] &&
						readFileSync(paths.group, "utf8") === before[1]
					);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			}),
			{ numRuns: 100 },
		);
	});
});

describe("applyTurnGitEnv", () => {
	test("strips ident vars and pins the project identity", () => {
		const project = "project with spaces";
		const turnHome = fakeTurnHome(project);
		const env: Record<string, string | undefined> = {
			HOME: "/env-home",
			GIT_AUTHOR_NAME: "junk",
			GIT_AUTHOR_EMAIL: "junk@junk",
			GIT_COMMITTER_NAME: "junk",
			GIT_COMMITTER_EMAIL: "junk@junk",
			GIT_CONFIG_SYSTEM: "/keep-me",
		};
		applyTurnGitEnv(env, project, turnHome);
		expect(env.GIT_AUTHOR_NAME).toBeUndefined();
		expect(env.GIT_AUTHOR_EMAIL).toBeUndefined();
		expect(env.GIT_COMMITTER_NAME).toBeUndefined();
		expect(env.GIT_COMMITTER_EMAIL).toBeUndefined();
		expect(env.GIT_CONFIG_SYSTEM).toBe("/keep-me");
		const gitconfig = join(turnHome.provision, "gitconfig");
		expect(env.GIT_CONFIG_GLOBAL).toBe(gitconfig);
		const content = readFileSync(gitconfig, "utf8");
		expect(content).toContain("[include]");
		expect(content).toContain("path = /env-home/.gitconfig");
		expect(content).toContain("[user]");
		expect(content).toContain("name = project with spaces turn");
		expect(content).toContain("email = ottr+project-with-spaces@localhost");
		// OTTR-693: the include sits after [user], so a configured turn-home
		// identity keeps winning over the project fallback.
		expect(content.indexOf("[user]")).toBeLessThan(
			content.indexOf("[include]"),
		);
	});

	test("without env.HOME the include points at the turn home", () => {
		const project = "no-home-proj";
		const turnHome = fakeTurnHome(project);
		const env: Record<string, string | undefined> = {
			HOME: undefined,
			GIT_AUTHOR_NAME: "junk",
			GIT_AUTHOR_EMAIL: "junk@junk",
			GIT_COMMITTER_NAME: "junk",
			GIT_COMMITTER_EMAIL: "junk@junk",
		};
		applyTurnGitEnv(env, project, turnHome);
		const content = readFileSync(env.GIT_CONFIG_GLOBAL!, "utf8");
		expect(content).toContain("[include]");
		expect(content).toContain(`path = ${turnHome.home}/.gitconfig`);
	});
});

describe("ensureForkCapacity", () => {
	function limits(soft: string, hard: string): string {
		return `Max cpu time            unlimited            unlimited   seconds
Max processes            ${soft}            ${hard}   processes
Max open files            1024              524288   files
`;
	}

	test("unlimited soft needs no raise", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, limits("unlimited", "unlimited"));
		expect(ensureForkCapacity({ limitsPath: p })).toBeNull();
	});

	test("soft below the floor raises to the floor, hard passes through", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, limits("128", "unlimited"));
		let called: [bigint, bigint] | undefined;
		const note = ensureForkCapacity({
			limitsPath: p,
			setLimit: (soft, hard) => {
				called = [soft, hard];
			},
		});
		expect(called ?? null).toEqual([4096n, 18446744073709551615n]);
		expect(note).toBe("fork capacity: max processes soft 128 -> 4096");
	});

	test("soft at the floor needs no raise", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, limits("5000", "5000"));
		expect(ensureForkCapacity({ limitsPath: p })).toBeNull();
	});

	test("a hard cap below the floor caps the target", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, limits("128", "1024"));
		let called: [bigint, bigint] | undefined;
		ensureForkCapacity({
			limitsPath: p,
			floor: 4096,
			setLimit: (soft, hard) => {
				called = [soft, hard];
			},
		});
		expect(called ?? null).toEqual([1024n, 1024n]);
	});

	test("a missing Max processes line returns the non-fatal note", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, "Max open files            1024   files\n");
		expect(ensureForkCapacity({ limitsPath: p })).toBe(
			`fork capacity: could not read max processes from ${p}`,
		);
	});

	test("a throwing setter becomes the raise-failed note", () => {
		const dir = freshDir("forkcap");
		const p = join(dir, "limits");
		writeFileSync(p, limits("128", "unlimited"));
		const note = ensureForkCapacity({
			limitsPath: p,
			setLimit: () => {
				throw new Error("EPERM");
			},
		});
		expect(note?.startsWith("fork capacity: raise failed:")).toBe(true);
	});
});

rootTest("ensureProjectIdentity appends a parseable passwd entry", () => {
	const project = "provision-root";
	const ids = projectTurnUid(project);
	const turnHome = fakeTurnHome(project);
	const paths = freshIdentityFiles();
	ensureProjectIdentity(project, ids, turnHome, paths);
	const fields = readFileSync(paths.passwd, "utf8")
		.split("\n")
		.find((l) => l.split(":")[2] === String(ids.uid))
		?.split(":");
	expect(fields).toBeDefined();
	expect(fields![0]).toBe(`ottr-${ids.uid}`);
	expect(fields![1]).toBe("x");
	expect(fields![2]).toBe(String(ids.uid));
	expect(fields![3]).toBe(String(ids.gid));
	expect(fields![4]).toBe(`Ottr turn uid for ${project}`);
	expect(fields![5]).toBe(turnHome.home);
	expect(fields![6]).toBe("/bin/false");
});

rootTest(
	"a turn's git identity comes from the project config, not inherited env [requires uid 0]",
	() => {
		const project = "git-identity-regression";
		const ids = projectTurnUid(project);
		// The dropped uid reads the pinned gitconfig and its include through
		// this chain: mkdtemp dirs are root-0700, so the homes root opens up,
		// and prepareTurnHome gives the uid its own 0700 home (the production
		// shape its HOME points at).
		const homesRoot = freshDir("gitid-homes", true);
		chmodSync(homesRoot, 0o755);
		const turnHome = prepareTurnHome(homesRoot, project, ids);
		const base = freshDir("gitid-repos", true);
		chmodSync(base, 0o755);
		// The caller can pin user.name/email through command-scope Git config.
		// This fixture checks file precedence, not the caller's config.
		const rootEnv = fixtureGitEnv();
		for (const key of Object.keys(rootEnv))
			if (key.startsWith("GIT_CONFIG")) delete rootEnv[key];
		rootEnv.GIT_CONFIG_GLOBAL = "/dev/null";
		rootEnv.GIT_CONFIG_NOSYSTEM = "1";
		const gitAsRoot = (repo: string, ...argv: string[]): void => {
			const r = Bun.spawnSync(["git", "-C", repo, ...argv], {
				stdout: "pipe",
				stderr: "pipe",
				env: rootEnv,
			});
			if (r.exitCode !== 0)
				throw new Error(`git ${argv.join(" ")} failed: ${r.stderr.toString()}`);
		};
		const configless = join(base, "configless");
		mkdirSync(configless, { recursive: true });
		gitAsRoot(configless, "init", "-b", "main");
		chownTree(configless, ids);
		const fixture = join(base, "fixture");
		mkdirSync(fixture, { recursive: true });
		gitAsRoot(fixture, "init", "-b", "main");
		gitAsRoot(fixture, "config", "user.name", "fixture-user");
		gitAsRoot(fixture, "config", "user.email", "fixture@localhost");
		chownTree(fixture, ids);

		const childEnv: Record<string, string | undefined> = {
			...rootEnv,
			HOME: turnHome.home,
			GIT_AUTHOR_NAME: "junk",
			GIT_AUTHOR_EMAIL: "junk@junk",
			GIT_COMMITTER_NAME: "junk",
			GIT_COMMITTER_EMAIL: "junk@junk",
		};
		applyTurnGitEnv(childEnv, project, turnHome);
		expect(childEnv.GIT_AUTHOR_NAME).toBeUndefined();
		expect(childEnv.GIT_AUTHOR_EMAIL).toBeUndefined();
		expect(childEnv.GIT_COMMITTER_NAME).toBeUndefined();
		expect(childEnv.GIT_COMMITTER_EMAIL).toBeUndefined();

		const expectedName = "git-identity-regression turn";
		const expectedEmail = `ottr+${project}@localhost`;
		const drop = (repo: string, cmd: string): string => {
			const r = Bun.spawnSync(
				[
					"setpriv",
					"--reuid",
					String(ids.uid),
					"--regid",
					String(ids.gid),
					"--clear-groups",
					"sh",
					"-c",
					cmd,
				],
				{
					cwd: repo,
					stdout: "pipe",
					stderr: "pipe",
					env: childEnv as Record<string, string>,
				},
			);
			expect(r.exitCode).toBe(0);
			return r.stdout.toString();
		};

		// A configless repo picks up the project identity from the pinned
		// config file, and no inherited env var reaches the ident.
		const ident = drop(configless, "git var GIT_AUTHOR_IDENT");
		expect(ident).toContain(expectedName);
		expect(ident).toContain(expectedEmail);
		expect(ident).not.toContain("junk");

		// A repo-local fixture identity still wins: git precedence puts local
		// config above GIT_CONFIG_GLOBAL, and no env override rides the turn
		// env any more.
		expect(drop(fixture, "git var GIT_AUTHOR_IDENT")).toContain("fixture-user");
		expect(drop(fixture, "git config user.name").trim()).toBe("fixture-user");

		// OTTR-693: a configured turn-home gitconfig keeps winning over the
		// project fallback — the pinned file's include sits after its [user].
		const homeConfig = join(turnHome.home, ".gitconfig");
		writeFileSync(
			homeConfig,
			"[user]\n\tname = home-user\n\temail = home@localhost\n",
		);
		chownSync(homeConfig, ids.uid, ids.gid);
		const homeIdent = drop(configless, "git var GIT_AUTHOR_IDENT");
		expect(homeIdent).toContain("home-user");
		expect(homeIdent).not.toContain(expectedName);
	},
);

rootTest("a turn uid can fork twelve parallel children", () => {
	ensureForkCapacity();
	const ids = projectTurnUid("fork-capacity-probe");
	const probe = Bun.spawnSync(
		[
			"setpriv",
			"--reuid",
			String(ids.uid),
			"--regid",
			String(ids.gid),
			"--clear-groups",
			"sh",
			"-c",
			"i=0; while [ $i -lt 12 ]; do sleep 0.2 & i=$((i+1)); done; wait",
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		},
	);
	expect(probe.stderr.toString()).not.toContain("Cannot fork");
	expect(probe.exitCode).toBe(0);
});

describe("OTTR-1339: non-blocking runtime recovery", () => {
	test("two legacy cache versions preserve all bytes and permit later starts", () => {
		const fixture = runtimeFixture();
		const ids = isRoot ? projectTurnUid("cache-recovery") : selfIds();
		const turnHome = prepareTurnHome(fixture.homesRoot, "cache-recovery", ids);
		const layers = ["cache-a", "cache-b", "cache-c", "cache-d"].map((id) =>
			join(fixture.workerHome, ".alate/layers", id),
		);
		for (const layer of layers) seedRuntimeLayer(layer, fixture.workerHome);
		const old = ["cache-a", "cache-b"].map((id) =>
			seedLegacyRuntimeCopy(turnHome, id, fixture.workerHome, ids),
		);
		applyTurnHomeEnv(
			{ HOME: fixture.workerHome },
			{ ...fixture, turnHome, ids },
		);
		const paths = [
			".omp/puppeteer/package.json",
			".omp/puppeteer/node_modules/module/package.json",
			".omp/natives/native-index.json",
			".omp/cache/native-diff.cache",
			".omp/webcache/index.json",
			".omp/logs/omp.log",
			".omp/run/daemon-info.json",
			".omp/sessions/session.json",
			".omp/agent/blobs/blob",
			".omp/agent/hindsight-outbox/pending",
		];
		const versions = ["old-a", "old-b", "current"];
		const bases = [...old, turnHome.home];
		runRuntimeChild(
			ids,
			`
			const fs = require("node:fs");
			const path = require("node:path");
			const [bases, versions, paths] = process.argv.slice(1).map(JSON.parse);
			for (let index = 0; index < bases.length; index++)
				for (const rel of paths) {
					const file = path.join(bases[index], rel);
					fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
					fs.writeFileSync(file, JSON.stringify({ version: versions[index], rel }), { mode: 0o600 });
				}
			`,
			[JSON.stringify(bases), JSON.stringify(versions), JSON.stringify(paths)],
		);
		const original = old.map((home) =>
			paths.map((rel) => lstatSync(join(home, rel), { bigint: true })),
		);
		const before = sharedRuntimeSnapshot(fixture.workerHome);
		const current = ensureLayerCopy(
			layers[2]!,
			turnHome,
			fixture.workerHome,
			ids,
		);
		for (const home of old) expect(existsSync(home)).toBe(false);
		const recovered = runtimeRecoveryEntries(turnHome.home, ids);
		for (const [index, rel] of paths.entries()) {
			expect(readFileSync(join(turnHome.home, rel), "utf8")).toBe(
				JSON.stringify({ version: "current", rel }),
			);
			for (const [version, id] of ["cache-a", "cache-b"].entries()) {
				const entries = recovered.filter(
					(entry) =>
						entry.path.startsWith(`${id}/`) && entry.path.endsWith(`/${rel}`),
				);
				expect(entries).toHaveLength(1);
				expect(entries[0]).toMatchObject({
					kind: "file",
					content: JSON.stringify({ version: versions[version], rel }),
					dev: String(original[version]?.[index]?.dev),
					ino: String(original[version]?.[index]?.ino),
				});
			}
		}
		expect(ensureLayerCopy(layers[2]!, turnHome, fixture.workerHome, ids)).toBe(
			current,
		);
		const next = ensureLayerCopy(layers[3]!, turnHome, fixture.workerHome, ids);
		runRuntimeChild(
			ids,
			`require("node:fs").mkdirSync(process.argv[1], { recursive: true, mode: 0o700 });`,
			[join(next, ".omp/run/daemons/recovered/clients")],
		);
		expect(statSync(join(next, ".omp/run/daemons/recovered/clients")).uid).toBe(
			ids.uid,
		);
		expect(runtimeRecoveryEntries(turnHome.home, ids)).toEqual(recovered);
		expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
	});

	for (const [sourceKind, targetKind] of [
		["directory", "file"],
		["file", "directory"],
		["symlink", "file"],
		["file", "symlink"],
	] as const) {
		test(`${sourceKind}/${targetKind} collisions preserve both entries and permit prune`, () => {
			const fixture = runtimeFixture();
			const project = `recovery-${sourceKind}-${targetKind}`;
			const ids = isRoot ? projectTurnUid(project) : selfIds();
			const turnHome = prepareTurnHome(fixture.homesRoot, project, ids);
			const layerA = join(fixture.workerHome, ".alate/layers/shape-a");
			const layerB = join(fixture.workerHome, ".alate/layers/shape-b");
			seedRuntimeLayer(layerA, fixture.workerHome);
			seedRuntimeLayer(layerB, fixture.workerHome);
			const old = seedLegacyRuntimeCopy(
				turnHome,
				"shape-a",
				fixture.workerHome,
				ids,
			);
			applyTurnHomeEnv(
				{ HOME: fixture.workerHome },
				{ ...fixture, turnHome, ids },
			);
			const rel = ".omp/cache/collision";
			runRuntimeChild(
				ids,
				`
				const fs = require("node:fs");
				const path = require("node:path");
				const [source, target, sourceKind, targetKind] = process.argv.slice(1);
				for (const [entry, kind, content] of [
					[source, sourceKind, "legacy bytes"], [target, targetKind, "current bytes"],
				]) {
					if (kind === "directory") {
						fs.mkdirSync(entry, { mode: 0o700 });
						fs.writeFileSync(path.join(entry, "payload"), content, { mode: 0o600 });
					} else if (kind === "symlink") fs.symlinkSync(content, entry);
					else fs.writeFileSync(entry, content, { mode: 0o600 });
				}
				`,
				[join(old, rel), join(turnHome.home, rel), sourceKind, targetKind],
			);
			const sourceRel = sourceKind === "directory" ? `${rel}/payload` : rel;
			const original = lstatSync(join(old, sourceRel), { bigint: true });
			const before = sharedRuntimeSnapshot(fixture.workerHome);
			ensureLayerCopy(layerB, turnHome, fixture.workerHome, ids);
			expect(existsSync(old)).toBe(false);
			const entries = runtimeRecoveryEntries(turnHome.home, ids).filter(
				(entry) => entry.path.endsWith(`/${sourceRel}`),
			);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				kind: sourceKind === "symlink" ? "symlink" : "file",
				content: "legacy bytes",
				dev: String(original.dev),
				ino: String(original.ino),
			});
			const canonical = join(turnHome.home, rel);
			if (targetKind === "symlink")
				expect(readlinkSync(canonical)).toBe("current bytes");
			else
				expect(
					readFileSync(
						targetKind === "directory" ? join(canonical, "payload") : canonical,
						"utf8",
					),
				).toBe("current bytes");
			expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
		});
	}

	test("legacy node_modules symlinks retain their private package targets", () => {
		const fixture = runtimeFixture();
		const ids = isRoot ? projectTurnUid("runtime-package-links") : selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"runtime-package-links",
			ids,
		);
		const layer = join(fixture.workerHome, ".alate/layers/package-links");
		seedRuntimeLayer(layer, fixture.workerHome);
		const old = seedLegacyRuntimeCopy(
			turnHome,
			"package-links",
			fixture.workerHome,
			ids,
		);
		runRuntimeChild(
			ids,
			`
			const fs = require("node:fs");
			const path = require("node:path");
			const base = path.join(process.argv[1], ".omp/puppeteer/node_modules");
			for (const name of [".bin", "pkg"]) fs.mkdirSync(path.join(base, name), { recursive: true, mode: 0o700 });
			fs.writeFileSync(path.join(base, "pkg/tool.js"), "private package", { mode: 0o600 });
			fs.symlinkSync("../pkg/tool.js", path.join(base, ".bin/tool"));
			`,
			[old],
		);
		const current = ensureLayerCopy(layer, turnHome, fixture.workerHome, ids);
		const link = join(current, ".omp/puppeteer/node_modules/.bin/tool");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readlinkSync(link)).toBe("../pkg/tool.js");
		expect(readFileSync(link, "utf8")).toBe("private package");
		expect(runtimeRecoveryEntries(turnHome.home, ids)).toEqual([]);
	});

	test("a peer archive after readdir does not block the original setup", () => {
		const fixture = runtimeFixture();
		const ids = selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"archive-interleave",
			ids,
		);
		const old = seedLegacyRuntimeCopy(
			turnHome,
			"archive-interleave",
			fixture.workerHome,
			ids,
		);
		const rel = ".omp/cache/peer-link";
		symlinkSync("/outside-runtime/peer", join(old, rel));
		const marker = join(turnHome.home, ".peer-finished");
		const cache = realpathSync(join(old, ".omp/cache"));
		const hook = `
			const io = require("node:fs");
			const read = io.readdirSync;
			let fired = false;
			io.readdirSync = (entry, ...rest) => {
				const entries = read(entry, ...rest);
				if (!fired && io.realpathSync(entry) === ${JSON.stringify(cache)}) {
					fired = true;
					const peer = require("node:child_process").spawnSync(process.execPath,
						["--eval", peerProgram],
						{ cwd: "/", env: { HOME: ${JSON.stringify(old)} }, encoding: "utf8", timeout: 10000 });
					if (peer.error) throw peer.error;
					if (peer.status !== 0) throw new Error("peer migration failed: " + peer.stderr);
					io.writeFileSync(${JSON.stringify(marker)}, "peer finished", { flag: "wx", mode: 0o600 });
				}
				return entries;
			};
		`;
		const before = sharedRuntimeSnapshot(fixture.workerHome);
		runRuntimeChild(
			ids,
			`
			const child = require("node:child_process");
			const spawn = child.spawnSync;
			child.spawnSync = (command, args, options) => {
				const wrapper = "const peerProgram = " + JSON.stringify(args[1]) + ";\\n"
					+ ${JSON.stringify(hook)}
					+ "\\nawait import('data:text/javascript;base64,' + Buffer.from(peerProgram).toString('base64'));";
				return spawn(command, [args[0], wrapper, ...args.slice(2)], options);
			};
			// Import after the spawn hook. A static import bypasses this test boundary.
			const { setupTurnHome } = await import(${JSON.stringify(new URL("./turnHomeSetup.ts", import.meta.url).href)});
			setupTurnHome(${JSON.stringify(old)}, ${JSON.stringify(fixture.workerHome)}, ${JSON.stringify(ids)}, false, ${JSON.stringify(turnHome.home)});
			require("node:fs").mkdirSync(${JSON.stringify(join(old, ".omp/run/daemons/interleaved/clients"))}, { recursive: true });
			`,
			[],
		);
		expect(readFileSync(marker, "utf8")).toBe("peer finished");
		const entries = runtimeRecoveryEntries(turnHome.home, ids).filter((entry) =>
			entry.path.endsWith(`/${rel}`),
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			kind: "symlink",
			content: "/outside-runtime/peer",
		});
		expect(readdirSync(join(turnHome.home, ".omp/cache"))).not.toContain(
			"peer-link",
		);
		expect(
			statSync(join(old, ".omp/run/daemons/interleaved/clients")).uid,
		).toBe(ids.uid);
		expect(sharedRuntimeSnapshot(fixture.workerHome)).toEqual(before);
	});

	test("property: runtime recovery preserves filenames and confines symlinks", async () => {
		const fixture = runtimeFixture();
		const ids = selfIds();
		const turnHome = prepareTurnHome(
			fixture.homesRoot,
			"recovery-property",
			ids,
		);
		applyTurnHomeEnv(
			{ HOME: fixture.workerHome },
			{ ...fixture, turnHome, ids },
		);
		let sequence = 0;
		const names = fc
			.array(
				fc.constantFrom(
					"a",
					"Z",
					"0",
					"-",
					"_",
					".",
					" ",
					"'",
					"[",
					"]",
					"κ",
					"\\",
				),
				{
					minLength: 1,
					maxLength: 12,
				},
			)
			.map((chars) => `file-${chars.join("")}.cache`);
		await fc.assert(
			fc.property(
				names,
				fc.constantFrom("internal", "absolute", "escape"),
				(name, kind) => {
					const id = `property-${sequence++}`;
					const layer = join(fixture.workerHome, ".alate/layers", id);
					const old = join(turnHome.layers, id);
					const rel = `.omp/cache/${name}`;
					const linkRel = `.omp/cache/${id}-${name}.link`;
					const target =
						kind === "internal"
							? `./${name}`
							: kind === "absolute"
								? join(old, rel)
								: `../../${name}`;
					mkdirSync(layer, { recursive: true });
					mkdirSync(join(old, ".omp/cache"), { recursive: true, mode: 0o700 });
					const legacy = `legacy:${id}`;
					writeFileSync(join(old, rel), legacy, { mode: 0o600 });
					writeFileSync(join(turnHome.home, rel), "canonical", { mode: 0o600 });
					const original = lstatSync(join(old, rel), { bigint: true });
					symlinkSync(target, join(old, linkRel));
					const originalLink = lstatSync(join(old, linkRel), { bigint: true });
					ensureLayerCopy(layer, turnHome, fixture.workerHome, ids);
					expect(readFileSync(join(turnHome.home, rel), "utf8")).toBe(
						"canonical",
					);
					const recovered = runtimeRecoveryEntries(turnHome.home, ids);
					const entries = recovered.filter(
						(entry) =>
							entry.dev === String(original.dev) &&
							entry.ino === String(original.ino),
					);
					expect(entries).toHaveLength(1);
					expect(entries[0]?.content).toBe(legacy);
					expect(entries[0]?.path.endsWith(`/${rel}`)).toBe(true);
					const root = realpathSync(
						join(turnHome.home, ".omp/runtime-conflicts"),
					);
					expect(
						realpathSync(join(root, entries[0]!.path)).startsWith(`${root}/`),
					).toBe(true);
					const links = recovered.filter(
						(entry) =>
							entry.dev === String(originalLink.dev) &&
							entry.ino === String(originalLink.ino),
					);
					if (kind === "internal") {
						expect(readlinkSync(join(turnHome.home, linkRel))).toBe(target);
						expect(readFileSync(join(turnHome.home, linkRel), "utf8")).toBe(
							"canonical",
						);
						expect(links).toHaveLength(0);
					} else {
						expect(
							readdirSync(join(turnHome.home, ".omp/cache")),
						).not.toContain(`${id}-${name}.link`);
						expect(links).toHaveLength(1);
						expect(links[0]).toMatchObject({
							kind: "symlink",
							content: target,
						});
					}
				},
			),
			{ seed: 1339, numRuns: 100 },
		);
	}, 60_000);
});

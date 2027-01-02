import { execFile, spawn } from "node:child_process";
import { chmodSync, chownSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	cacheSeedRoot,
	seedGradleCache,
	seedMergeCache,
} from "./cacheSeeds.ts";
import { prepareTurnCache } from "./cachesweep.ts";
import { errmsg } from "./errmsg.ts";
import { boardOmpHome } from "./login.ts";
import {
	mergeGradleHome,
	prepareMergeHome,
	trustedMergeSource,
} from "./mergeHome.ts";
import {
	applyMirrorWiring,
	bootMirrorCaSnapshot,
	bootTrustsMirrorCa,
	mirrorCaPath,
	stripHostsPin,
} from "./mirror.ts";
import { selectorError } from "./modelRoles.ts";
import { modelList, parseModelOptions } from "./models.ts";
import { formatBytes, runMarkerPath, touchRunMarker } from "./tmpsweep.ts";
import {
	ensureProjectIdentity,
	isolationEnabled,
	ownDir,
	type ProvisionPaths,
	prepareLocalRunOwnership,
	prepareTurnHome,
	projectTurnUid,
	type TurnIdentity,
	turnHomesRoot,
} from "./turnUid.ts";

/** The merge dispatcher, the checks and the retro request a local project identity. */
export interface LocalMergeIdentity {
	workspaceRoot: string;
	/** A check or a retro (docs/specs/read-guard.md): it reads the worktree that earlier turns
	 *  of the project own and builds nothing, so it gets the home and the scratch alone. */
	readOnly?: true;
	/** The card's model selector when one is set: the merge home's model preflight
	 *  (OTTR-1470) refuses a selector the prepared home cannot resolve, before the
	 *  run spawns. */
	model?: string | null;
	/** Test fixtures replace shared roots and account files, never the uid. */
	homesRoot?: string;
	provisionPaths?: ProvisionPaths;
	/** Fixture seam for the system CA bundle the npm wiring appends to. */
	systemCaPath?: string;
}

/**
 * Test-only write target for the production gate's pin: when set, a gate
 * pass pins this file instead of `/etc/hosts`, so tests exercise the real
 * gate (env name plus boot-CA bytes) without touching the container's
 * hosts file. The gate itself is never bypassed by this seam.
 */
let mergeNpmHostsPathOverride: string | null = null;

export function setMergeNpmHostsPathForTests(path: string | null): void {
	mergeNpmHostsPathOverride = path;
}

/** The selectors the merge home's omp resolves, read as `omp models --json` output.
 *  Production spawns omp in the prepared merge home env as the turn uid; tests
 *  replace it with setMergeModelProbeForTests. */
export type MergeModelProbe = (
	env: Record<string, string | undefined>,
	ids: TurnIdentity,
) => Promise<string[]>;

/** Test seam for the merge home's model probe: null runs the real omp. */
let mergeModelProbe: MergeModelProbe | null = null;

export function setMergeModelProbeForTests(
	probe: MergeModelProbe | null,
): void {
	mergeModelProbe = probe;
}

/** The board's own model selectors, the model route's catalog read
 *  (`omp models --json` in the board env). Tests replace it with
 *  setMergeBoardModelListForTests; production runs modelList. */
export type MergeBoardModelList = () => Promise<string[]>;

/** Test seam for the board's model list fallback: null runs the production read. */
let mergeBoardModelList: MergeBoardModelList | null = null;

export function setMergeBoardModelListForTests(
	list: MergeBoardModelList | null,
): void {
	mergeBoardModelList = list;
}

const productionBoardModelList: MergeBoardModelList = async () =>
	(await modelList()).map((m) => m.selector);

function probeMergeHomeModels(
	env: Record<string, string | undefined>,
	ids: TurnIdentity,
): Promise<string[]> {
	const { promise, resolve, reject } = Promise.withResolvers<string[]>();
	const child = spawn("omp", ["models", "--json"], {
		stdio: ["ignore", "pipe", "pipe"],
		env,
		windowsHide: true,
		uid: ids.uid,
		gid: ids.gid,
	});
	let out = "";
	let err = "";
	child.stdout?.on("data", (c: Buffer) => (out += c));
	child.stderr?.on("data", (c: Buffer) => (err += c));
	// A hung probe must end the wait, or the merge turn never starts.
	const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
	child.on("error", (error) => {
		clearTimeout(timer);
		reject(
			new Error(
				`the merge home's model catalog probe failed to start: ${errmsg(error)}`,
			),
		);
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		try {
			resolve(parseModelOptions(out).map((m) => m.selector));
		} catch {
			reject(
				new Error(
					`the merge home's model catalog probe failed (exit ${code ?? "signal"}): ${err.trim() || "junk output"}`,
				),
			);
		}
	});
	return promise;
}

/** The merge-turn model preflight (OTTR-1470): the prepared merge home's omp must
 *  resolve the card's model, or the run dies at omp startup with "Model ... not
 *  found" and the card parks without naming the model. The probe env carries the
 *  auth broker connection, the provider access the run itself gets. The home's
 *  catalog lists only what its env configures and what the registry snapshot
 *  carries: the broker's providers need not appear in it (OTTR-1531), so a
 *  missing entry proves nothing and falls to the board's own model list, the
 *  model route's catalog read. A model neither list shows is refused with its
 *  name (selectorError, `:level` suffixes included). Throws before the child
 *  spawns, so the card parks with the model named. */
export async function assertMergeHomeModel(
	env: Record<string, string | undefined>,
	ids: TurnIdentity,
	model: string,
	probe: MergeModelProbe = mergeModelProbe ?? probeMergeHomeModels,
	boardList: MergeBoardModelList = mergeBoardModelList ??
		productionBoardModelList,
): Promise<void> {
	const catalog = new Set(await probe(env, ids));
	if (selectorError(model, catalog) === null) return;
	const why = selectorError(model, new Set(await boardList()));
	if (why !== null)
		throw new Error(
			`the merge turn cannot start on model ${model}: ${why}. Switch the card's model to one the board's model list shows, or reset it to the board default.`,
		);
}

export function mergeTurnIsolationEnabled(): boolean {
	return process.platform === "linux" && isolationEnabled();
}

/** Package preparation stays privileged and writes outside the private board home. */
export function mergeTurnProvisionHome(project: string): string {
	return prepareTurnHome(turnHomesRoot(), project, projectTurnUid(project))
		.provision;
}

export interface PreparedLocalMerge {
	ids: TurnIdentity;
	env: Record<string, string | undefined>;
	runtimeDir: string;
	scratch: string;
	release: () => void;
}

const git = promisify(execFile);

/**
 * Hosts pins held by live local merge turns on this container (per-process
 * refcount): the pin is container-wide, so concurrent merges share it and the
 * last release strips it again. A server crash cannot leave a stale pin:
 * Docker regenerates /etc/hosts at container start.
 */
const pinnedMergeHosts: string[] = [];

/** Carry only identity values across the boundary, not a private config or its credentials. */
async function captureGitIdentity(
	cwd: string,
	env: Record<string, string | undefined>,
): Promise<void> {
	for (const field of ["NAME", "EMAIL"] as const) {
		if (
			env[`GIT_AUTHOR_${field}`] !== undefined &&
			env[`GIT_COMMITTER_${field}`] !== undefined
		)
			continue;
		let value: string;
		try {
			const result = await git(
				"git",
				[
					"-c",
					`safe.directory=${cwd}`,
					"config",
					"--get",
					`user.${field.toLowerCase()}`,
				],
				{ cwd, env },
			);
			value = result.stdout.trim();
		} catch (error) {
			// git config uses exit 1 only for an absent key.
			if (
				error !== null &&
				typeof error === "object" &&
				"code" in error &&
				error.code === 1
			)
				continue;
			throw new Error(
				`merge turn Git identity preparation failed: ${errmsg(error)}`,
				{ cause: error },
			);
		}
		if (value !== "") {
			env[`GIT_AUTHOR_${field}`] ??= value;
			env[`GIT_COMMITTER_${field}`] ??= value;
		}
	}
	env.GIT_CONFIG_GLOBAL = undefined;
}

/**
 * OTTR-1530 (docs/specs/cache-seeds.md): the board's Gradle module store
 * becomes the merge's GRADLE_RO_DEP_CACHE. The copy stays daemon-owned inside
 * runtimeDir (daemon 0750, project gid), so the uid can read it but not change
 * it. The release deletes it with runtimeDir.
 */
function seedGradleReadOnlyCache(
	seedRoot: string,
	project: string,
	runtimeDir: string,
	env: Record<string, string | undefined>,
): void {
	const target = join(runtimeDir, "gradle-ro");
	const seeded = seedGradleCache(seedRoot, project, target);
	if (seeded.files === 0) return;
	env.GRADLE_RO_DEP_CACHE = target;
	console.log(
		`cache seeds: ${project}: gradle ${seeded.files} files (${formatBytes(seeded.bytes)}) from ${seedRoot}`,
	);
}

/** All root filesystem work precedes spawn; every failure keeps the child absent. */
export async function prepareLocalMerge(
	request: LocalMergeIdentity,
	project: string,
	cwd: string,
	sessionDir: string,
	env: Record<string, string | undefined>,
	authBroker: { url: string; token: string } | null,
): Promise<PreparedLocalMerge> {
	const boardHome = boardOmpHome();
	const sourceHome = env.HOME ?? boardHome;
	trustedMergeSource(boardHome, sourceHome);
	const ids = projectTurnUid(project);
	const homesRoot = request.homesRoot ?? turnHomesRoot();
	const turnHome = prepareTurnHome(homesRoot, project, ids);
	let runtimeDir: string | null = null;
	let scratch: string | null = null;
	let pinnedPath: string | null = null;
	let heartbeat: NodeJS.Timeout | undefined;
	const keepAlive = (
		scratch: string,
		runtimeDir: string,
	): PreparedLocalMerge => {
		const refresh = (): void => {
			for (const path of [scratch, runtimeDir]) touchRunMarker(path);
		};
		refresh();
		heartbeat = setInterval(refresh, 60_000);
		heartbeat.unref();
		return { ids, env, runtimeDir, scratch, release };
	};
	const release = (): void => {
		clearInterval(heartbeat);
		if (pinnedPath !== null) {
			const held = pinnedPath;
			pinnedPath = null;
			const index = pinnedMergeHosts.lastIndexOf(held);
			if (index !== -1) pinnedMergeHosts.splice(index, 1);
			if (!pinnedMergeHosts.includes(held)) {
				try {
					stripHostsPin(held);
				} catch {
					// The pin's gate guarantees the daemon trusts the mirror CA,
					// so a pin that outlives this release still serves it; the
					// next merge wiring strips or rewrites the block.
				}
			}
		}
		try {
			if (runtimeDir !== null) {
				rmSync(runtimeDir, { recursive: true, force: true });
				rmSync(runMarkerPath(runtimeDir), { force: true });
			}
		} finally {
			if (scratch !== null) {
				rmSync(scratch, { recursive: true, force: true });
				rmSync(runMarkerPath(scratch), { force: true });
			}
		}
	};
	try {
		if (request.readOnly) {
			ownDir(sessionDir, ids);
			env.GIT_CONFIG_GLOBAL = undefined;
		} else {
			await prepareLocalRunOwnership(
				sessionDir,
				request.workspaceRoot,
				cwd,
				ids,
				project,
			);
			env.GIT_CONFIG_SYSTEM = "/etc/gitconfig";
			env.XDG_CONFIG_HOME = join(sourceHome, ".config");
			if (env.GIT_CONFIG_GLOBAL !== undefined)
				trustedMergeSource(
					env.GIT_CONFIG_GLOBAL === "/etc/ottr/gitconfig"
						? "/etc/ottr"
						: boardHome,
					env.GIT_CONFIG_GLOBAL,
				);
			await captureGitIdentity(cwd, env);
		}
		ensureProjectIdentity(project, ids, turnHome, request.provisionPaths);
		if (!request.readOnly) {
			const cache = prepareTurnCache(homesRoot, project, ids);
			if (cache === null)
				throw new Error(
					`merge turn cache preparation failed: ${join(homesRoot, project, "cache")}`,
				);
			Object.assign(env, cache.cacheEnv);
		}
		// Workers mount the turn-home roots. Private board state must stay server-local.
		scratch = mkdtempSync("/tmp/ottr-merge-state-");
		env.TMPDIR = scratch;
		// Linux's host-global temp root stays reachable even with a private board TMPDIR.
		env.OTTR_TMP_ROOT = "/tmp";
		runtimeDir = mkdtempSync("/tmp/ottr-run-merge-config-");
		chownSync(runtimeDir, process.geteuid?.() ?? 0, ids.gid);
		chmodSync(runtimeDir, 0o750);
		await prepareMergeHome(
			boardHome,
			sourceHome,
			join(runtimeDir, "home"),
			join(scratch, "omp-state"),
			ids,
			env,
		);
		if (!request.readOnly) {
			// OTTR-1528 (docs/specs/cache-seeds.md): board seeds fill the fresh
			// xdg-cache before any child runs, so the merge skips registry fetches.
			// The copy must run before the scratch hand-over below: root's
			// path-based chown and chmod are link-safe only while the uid cannot
			// enter the root-owned 0700 scratch.
			const seedRoot = cacheSeedRoot(boardHome);
			const seeded = seedMergeCache(
				seedRoot,
				project,
				env.XDG_CACHE_HOME as string,
				ids,
			);
			if (seeded.files > 0)
				console.log(
					`cache seeds: ${project}: ${seeded.files} files (${formatBytes(seeded.bytes)}) from ${seedRoot}`,
				);
			seedGradleReadOnlyCache(seedRoot, project, runtimeDir, env);
		}
		// OTTR-1509: hand the merge state to the turn uid before the model
		// preflight. The probe runs omp as the uid, and every state database it
		// opens sits behind this directory (the home's .omp/agent/agent.db link
		// targets scratch/omp-state). A daemon-owned scratch hides them from the
		// uid — SQLiteError "unable to open database file" — so every merge of a
		// card with its own model failed the probe before the wiring reached the
		// hand-over. The wiring below still writes the gradle state as the
		// daemon; the daemon's writes do not depend on the parent's owner.
		chownSync(scratch, ids.uid, ids.gid);
		// OTTR-1470: the model preflight runs on the prepared home, before the
		// slower mirror wiring: a model the merge home cannot resolve fails the
		// turn here, so the card parks with the model named instead of omp's
		// bare exit at startup.
		if (typeof request.model === "string" && request.model.trim() !== "") {
			// OTTR-1532: the probe must see the provider access the run itself
			// gets. The broker env rides the run env only later (startPinnedRun
			// sets it on the child env), so without it here the probe's omp
			// resolves no provider — and the merge home's catalog comes up
			// empty for a model the turn can run (OTTR-1531).
			if (authBroker?.url && authBroker.token) {
				env.OMP_AUTH_BROKER_URL = authBroker.url;
				env.OMP_AUTH_BROKER_TOKEN = authBroker.token;
			}
			await assertMergeHomeModel(env, ids, request.model.trim());
		}
		if (request.readOnly) return keepAlive(scratch, runtimeDir);
		// Mirror wiring runs only after prepareMergeHome: it replaces HOME and
		// points GRADLE_USER_HOME at the runtime merge home, and that effective
		// HOME is the only place the merge turn's Gradle and Maven read
		// (docs/specs/package-mirror.md). A write failure fails the merge turn.
		// The npm pin is container-wide, and bun loads its trust store once at
		// boot (measured on 1.4.5), so the server pins only when its daemon
		// booted with the mirror CA: the env must name the CA path AND the boot
		// snapshot (src/server.ts) must still match the live file bytes, so a
		// rotation that skipped the server restart keeps today's direct npm
		// path instead of pointing the pinned name at an untrusted certificate.
		// While the pin stands, the daemon's own registry fetches (the omp
		// watch) go through verdaccio with the CA it booted trusting; Gradle
		// and Maven still wire either way.
		const npmHostsPath =
			env.NODE_EXTRA_CA_CERTS === mirrorCaPath() && bootTrustsMirrorCa()
				? (mergeNpmHostsPathOverride ?? "/etc/hosts")
				: false;
		// The pin is shared by every concurrent local merge on this container.
		// The reservation registers BEFORE the wiring writes: applyMirrorWiring
		// writes the pin before it awaits the Maven probe, so a release from a
		// finishing merge during that await must see this reservation, or it
		// strips the pin this preparation just wrote. It also guarantees the
		// release below strips the pin when the wiring throws after the npm
		// write (a failed Gradle or Maven preparation cannot strand it).
		// Residual: a probe that wrongly answers down mid-way strips the live
		// pin for every holder (wireNpm's down path); a dead mirror fails the
		// turn's installs anyway, and a flapped one degrades to today's direct
		// path. A server crash cannot leave a stale pin: Docker regenerates
		// /etc/hosts at container start.
		if (typeof npmHostsPath === "string") {
			pinnedPath = npmHostsPath;
			pinnedMergeHosts.push(pinnedPath);
		}
		await applyMirrorWiring({
			home: env.HOME ?? join(runtimeDir, "home"),
			env,
			ids,
			hostsPath: npmHostsPath,
			systemCaPath: request.systemCaPath,
			// The gate above checked the boot snapshot against the live file
			// before the probe; the wiring re-checks the same bytes at the
			// hosts write, so a rotation landing inside the probe await
			// refuses the pin there (bootMirrorCaSnapshot is non-null when
			// the gate passed).
			trustedCaBytes: bootMirrorCaSnapshot() ?? undefined,
			// The runtime home's `.gradle` is a daemon link to this state dir
			// (src/mergeHome.ts stateDir("gradle")): the wiring writes there
			// directly and never follows the link.
			gradleHome: mergeGradleHome(join(scratch, "omp-state")),
		});
		return keepAlive(scratch, runtimeDir);
	} catch (error) {
		release();
		throw error;
	}
}

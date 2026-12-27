import { createHash } from "node:crypto";
import {
	lstatSync,
	readdirSync,
	readFileSync,
	type Stats,
	statSync,
} from "node:fs";
import { homedir, hostname, uptime } from "node:os";
import { join, relative, sep } from "node:path";
import { type DevNullResult, devNullGuard } from "./devNullGuard.ts";
import { resolveAgentLayer } from "./layers.ts";
import { redirectProxyHint } from "./proxyHint.ts";
import { killCgroup as killRunCgroup } from "./runLimits.ts";
import {
	type SweptTmpEntry,
	type TmpDiskSpace,
	tmpDiskSpace,
} from "./tmpsweep.ts";

/*
 * OTTR-1366 worker-side host-fault checks (docs/specs/turn-resource-limits.md,
 * Part 2). Each call runs every check and its safe repair: a /tmp sweep above
 * TMP_USED_LIMIT, cgroup.kill of cgroups of ended runs, the /dev/null guard.
 * A hung `sync` gets a notice only: a D-state process cannot be killed. The
 * run cgroup is the only ownership proof, so the check kills cgroups, never
 * single processes that a /proc scan guessed at.
 */

export const TMP_USED_LIMIT = 0.9;
export const STUCK_SYNC_MS = 10 * 60_000;

export interface HostFaultReport {
	host: string;
	runLimits: { enabled: boolean; reason: string | null };
	tmp: {
		freeBytes: number;
		totalBytes: number;
		/** After the sweep when one ran. */
		usedRatio: number;
		usedRatioBefore: number;
		swept: { name: string; bytes: number }[];
	} | null;
	leftovers: {
		pid: number;
		command: string;
		cgroup: string;
		killed: boolean;
	}[];
	stuckSync: { pid: number; ageS: number; command: string; mounts: string[] }[];
	devNull: { broken: boolean; repaired: boolean; notice: string | null };
	/** OTTR-1466: the live-layer integrity of the homes this process checks. */
	layers: LayerIntegrity[];
}

/** One bad entry of a live agent layer (OTTR-1466, docs/specs/turn-layer-integrity.md). */
export interface LayerEntryFault {
	path: string;
	uid: number;
	mode: number;
	issue: "owner" | "writable" | "extra" | "content";
}

/** The integrity of one home's live layer; `layer` is null when the home pins none. */
export interface LayerIntegrity {
	home: string;
	layer: string | null;
	faults: LayerEntryFault[];
	capped: boolean;
	recordError: string | null;
}

/** OTTR-1466: the layer walk stops here, so a planted tree cannot hang a tick. */
export const LAYER_FAULT_CAP = 50;

type Leftover = HostFaultReport["leftovers"][number];

const COMMAND_MAX = 200;

function readText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function readCommand(procRoot: string, pid: number): string {
	const raw = readText(join(procRoot, String(pid), "cmdline"));
	if (raw === null) return "";
	return raw.replace(/\0+$/, "").replaceAll("\0", " ").slice(0, COMMAND_MAX);
}

function pidDirs(procRoot: string): number[] {
	let names: string[];
	try {
		names = readdirSync(procRoot);
	} catch {
		return [];
	}
	return names.filter((n) => /^\d+$/.test(n)).map(Number);
}

/** comm, state and starttime of one /proc/<pid>/stat line; null when unreadable.
 * comm sits between the first '(' and the last ')' and may hold spaces or ')'. */
function parseStat(
	text: string,
): { comm: string; state: string; startTicks: number } | null {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	if (open < 0 || close < open) return null;
	const rest = text
		.slice(close + 1)
		.trim()
		.split(/\s+/);
	// rest[0] is field 3 (state); starttime is field 22.
	const startTicks = Number(rest[19]);
	if (rest[0] === undefined || !Number.isFinite(startTicks)) return null;
	return { comm: text.slice(open + 1, close), state: rest[0], startTicks };
}

/** True when the pid is gone or only a zombie is left of it. */
function pidGone(procRoot: string, pid: number): boolean {
	const text = readText(join(procRoot, String(pid), "stat"));
	if (text === null) return true;
	const st = parseStat(text);
	return st !== null && (st.state === "Z" || st.state === "X");
}

function bootTimeS(procRoot: string, now: number): number {
	const m = /^btime\s+(\d+)$/m.exec(readText(join(procRoot, "stat")) ?? "");
	return m?.[1] !== undefined
		? Number(m[1])
		: Math.floor(now / 1000 - uptime());
}

/** mountinfo escapes space, tab, newline and backslash as \ooo octal. */
function unescapeMount(s: string): string {
	return s.replace(/\\([0-7]{3})/g, (_, oct: string) =>
		String.fromCharCode(Number.parseInt(oct, 8)),
	);
}

/** Mount points of every fuse* filesystem in one mountinfo file. */
function fuseMounts(mountinfoPath: string): string[] {
	const mounts: string[] = [];
	for (const line of (readText(mountinfoPath) ?? "").split("\n")) {
		const sep = line.indexOf(" - ");
		if (sep < 0) continue;
		const mountPoint = line.slice(0, sep).split(" ")[4];
		const fstype = line.slice(sep + 3).split(" ")[0] ?? "";
		if (mountPoint !== undefined && fstype.startsWith("fuse"))
			mounts.push(unescapeMount(mountPoint));
	}
	return mounts;
}

/** `sync` processes in state D for longer than STUCK_SYNC_MS. Never kills. */
export function stuckSyncProcesses(opts?: {
	procRoot?: string;
	mountinfoPath?: string;
	now?: number;
	btimeS?: number;
	clockTicks?: number;
}): HostFaultReport["stuckSync"] {
	const procRoot = opts?.procRoot ?? "/proc";
	const now = opts?.now ?? Date.now();
	const ticks = opts?.clockTicks ?? 100;
	let btimeS = opts?.btimeS;
	let mounts: string[] | null = null;
	const stuck: HostFaultReport["stuckSync"] = [];
	for (const pid of pidDirs(procRoot)) {
		const text = readText(join(procRoot, String(pid), "stat"));
		const st = text === null ? null : parseStat(text);
		if (st === null || st.comm !== "sync" || st.state !== "D") continue;
		btimeS ??= bootTimeS(procRoot, now);
		const ageMs = now - (btimeS * 1000 + (st.startTicks / ticks) * 1000);
		if (ageMs <= STUCK_SYNC_MS) continue;
		mounts ??= fuseMounts(
			opts?.mountinfoPath ?? join(procRoot, "self", "mountinfo"),
		);
		stuck.push({
			pid,
			ageS: Math.round(ageMs / 1000),
			command: readCommand(procRoot, pid),
			mounts,
		});
	}
	return stuck;
}

export interface CollectHostFaultsOpts {
	procRoot?: string;
	tmpRoot?: string;
	statfs?: (path: string) => TmpDiskSpace | null;
	/** The /tmp repair: removes the scratch dirs the worker daemon itself recorded
	 * as ended runs' scratch and proved free of live processes (the run cgroup
	 * empty). The check never picks a path to delete by itself: a path's name,
	 * age or marker cannot prove that no live process uses it (a listening socket
	 * shows in no fd link). */
	removeEndedScratch: () => SweptTmpEntry[];
	runLimits: { enabled: boolean; reason: string | null };
	runsCgroupDir: string | null;
	/** Cgroup dirs (full paths) of live runs under runsCgroupDir. */
	liveCgroups: ReadonlySet<string>;
	killCgroup?: (dir: string) => Promise<number[]>;
	devNull?: { check(): DevNullResult };
	now?: number;
	mountinfoPath?: string;
	host?: string;
	/** OTTR-1466: homes whose live layer the check walks; the worker's own home
	 * (homedir()) when unset. */
	layerHomes?: readonly string[];
}

function usedRatio(s: TmpDiskSpace): number {
	return s.totalBytes > 0 ? 1 - s.freeBytes / s.totalBytes : 0;
}

function checkTmp(opts: CollectHostFaultsOpts): HostFaultReport["tmp"] {
	const root = opts.tmpRoot ?? "/tmp";
	const statfs = opts.statfs ?? tmpDiskSpace;
	const before = statfs(root);
	if (before === null) return null;
	const usedRatioBefore = usedRatio(before);
	if (usedRatioBefore <= TMP_USED_LIMIT)
		return {
			freeBytes: before.freeBytes,
			totalBytes: before.totalBytes,
			usedRatio: usedRatioBefore,
			usedRatioBefore,
			swept: [],
		};
	const swept = opts.removeEndedScratch();
	const after = statfs(root) ?? before;
	return {
		freeBytes: after.freeBytes,
		totalBytes: after.totalBytes,
		usedRatio: usedRatio(after),
		usedRatioBefore,
		swept,
	};
}

function leftoverCgroups(opts: CollectHostFaultsOpts): string[] {
	const root = opts.runsCgroupDir;
	if (root === null) return [];
	let entries: { name: string; isDirectory(): boolean }[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	// A bare name in liveCgroups also guards its dir: a live run is never a target.
	return entries
		.filter((e) => e.isDirectory() && !opts.liveCgroups.has(e.name))
		.map((e) => join(root, e.name))
		.filter((dir) => !opts.liveCgroups.has(dir));
}

/** Depth-first lstat walk: symlinks are entries, never followed; an unreadable
 * entry is skipped, never a throw. `visit` returns true to descend. */
function walkLayer(
	dir: string,
	visit: (path: string, st: Stats) => boolean,
): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(dir, name);
		let st: Stats;
		try {
			st = lstatSync(path);
		} catch {
			continue;
		}
		if (visit(path, st) && st.isDirectory()) walkLayer(path, visit);
	}
}

/** alate's installed-record read: a null record with a null error means the layer
 * carries no record (normal); a null record with an error means it exists but is
 * unreadable or not a JSON object. Values are alate-internal (sha256 strings the
 * ottr side never checks). */
function readInstalledRecord(layer: string): {
	record: Record<string, unknown> | null;
	error: string | null;
} {
	let raw: string;
	try {
		raw = readFileSync(join(layer, ".alate", "installed.json"), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT")
			return { record: null, error: null };
		return {
			record: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		return isObj(parsed)
			? { record: parsed, error: null }
			: { record: null, error: "not a JSON object" };
	} catch (err) {
		return {
			record: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/** OTTR-1466 (docs/specs/turn-layer-integrity.md): the integrity of `home`'s live
 * layer. Every entry below it must be owned by `daemonUid` and must not be group-
 * or other-writable; a symbolic link's mode is exempt, because Linux reports
 * mode 0777 for every link, so only its owner is checked (OTTR-1632). When the
 * layer carries alate's installed record, every file
 * under `.agents` must appear in it. Reads are best-effort; findings cap at
 * LAYER_FAULT_CAP. */
export function checkLayerIntegrity(
	home: string,
	daemonUid: number,
): LayerIntegrity {
	const layer = resolveAgentLayer(home);
	if (layer === null)
		return { home, layer: null, faults: [], capped: false, recordError: null };
	const out: LayerIntegrity = {
		home,
		layer: layer.dir,
		faults: [],
		capped: false,
		recordError: null,
	};
	const add = (fault: LayerEntryFault): void => {
		if (out.faults.length >= LAYER_FAULT_CAP) {
			out.capped = true;
			return;
		}
		out.faults.push(fault);
	};
	walkLayer(layer.dir, (path, st) => {
		if (st.uid !== daemonUid)
			add({ path, uid: st.uid, mode: st.mode, issue: "owner" });
		// A symbolic link's mode carries no signal: Linux reports 0777 for every
		// link (OTTR-1632), so only its owner is checked.
		if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0)
			add({ path, uid: st.uid, mode: st.mode, issue: "writable" });
		return !out.capped;
	});
	const { record, error } = readInstalledRecord(layer.dir);
	out.recordError = error;
	// No record (normal), an unreadable one, or a capped walk: skip the extras check.
	if (record === null || out.capped) return out;
	// The record keys relative to the layer with the first component's leading dot
	// stripped: "agents/skills/x" on disk is ".agents/skills/x".
	const recordKey = (path: string): string =>
		relative(layer.dir, path)
			.split(sep)
			.map((part, i) => (i === 0 ? part.replace(/^\./, "") : part))
			.join("/");
	walkLayer(join(layer.dir, ".agents"), (path, st) => {
		if (st.isFile() && !(recordKey(path) in record))
			add({ path, uid: st.uid, mode: st.mode, issue: "extra" });
		return !out.capped;
	});
	// In-place content changes (OTTR-1466, AGEN-146): a recorded entry whose mtime
	// postdates the record was written after the install. The record's own hashes
	// cannot anchor this — measured on the reference stack, a deterministic third
	// of the recorded entries (baselines, plugin-refreshed files) never matches the
	// record's plain file bytes, because alate hashes the install source — so the
	// hash only silences those expected divergences; the mtime decides.
	let recordEpochMs: number | null = null;
	try {
		recordEpochMs = statSync(
			join(layer.dir, ".alate", "installed.json"),
		).mtimeMs;
	} catch {
		recordEpochMs = null;
	}
	if (recordEpochMs === null) return out;
	for (const [key, value] of Object.entries(record)) {
		if (typeof value !== "string") continue;
		const slash = key.indexOf("/");
		if (slash <= 0) continue;
		const path = join(
			layer.dir,
			`.${key.slice(0, slash)}`,
			key.slice(slash + 1),
		);
		let st: Stats;
		let bytes: Buffer;
		try {
			st = lstatSync(path);
			if (!st.isFile() || st.isSymbolicLink()) continue;
			bytes = readFileSync(path);
		} catch {
			continue;
		}
		if (st.mtimeMs <= recordEpochMs) continue;
		if (createHash("sha256").update(bytes).digest("hex") === value) continue;
		add({ path, uid: st.uid, mode: st.mode, issue: "content" });
		if (out.capped) break;
	}
	return out;
}

/** OTTR-1476: the server's reach of the Alate service; error is null when /health answered ok. */
export interface AlateReach {
	url: string;
	error: string | null;
	/** The Docker network of the alate service (env ALATE_NETWORK), else null. */
	network: string | null;
}

/** OTTR-1476: one change of a shared store entry's mode between two ticks. */
export interface StoreModeDrift {
	path: string;
	/** Permission bits (& 0o7777); null when the entry is absent or unreadable. */
	from: number | null;
	to: number | null;
	/** The mode the interim shared store needs. */
	want: number;
	/** The tick that last saw `from`, and the tick that saw `to`; epoch ms. */
	since: number;
	at: number;
}

export const STORE_DRIFT_KEEP_MS = 24 * 60 * 60_000;
const STORE_DRIFT_CAP = 50;

function modeOf(path: string): number | null {
	try {
		return lstatSync(path).mode & 0o7777;
	} catch {
		return null;
	}
}

/** OTTR-1476: records the modes of `entries` at each check and returns every drift
 * of the last STORE_DRIFT_KEEP_MS (at most STORE_DRIFT_CAP, newest kept). Reports
 * only: the interim modes have an operator repair, and a repair here would hide
 * the evidence of what resets them. */
export function createStoreModeWatch(
	entries: { path: string; want: number }[],
): { check(now: number): StoreModeDrift[] } {
	const last = new Map<string, { mode: number | null; at: number }>();
	let drifts: StoreModeDrift[] = [];
	return {
		check(now) {
			for (const { path, want } of entries) {
				const mode = modeOf(path);
				const prev = last.get(path);
				if (prev !== undefined && prev.mode !== mode)
					drifts.push({
						path,
						from: prev.mode,
						to: mode,
						want,
						since: prev.at,
						at: now,
					});
				last.set(path, { mode, at: now });
			}
			drifts = drifts
				.filter((d) => now - d.at < STORE_DRIFT_KEEP_MS)
				.slice(-STORE_DRIFT_CAP);
			return [...drifts];
		},
	};
}

/** Runs every host-fault check and its safe repair once. */
export async function collectHostFaults(
	opts: CollectHostFaultsOpts,
): Promise<HostFaultReport> {
	const procRoot = opts.procRoot ?? "/proc";
	const tmp = checkTmp(opts);
	// Listed before the first await, so a run cgroup created later is never a target.
	const cgroups = leftoverCgroups(opts);
	const killCgroup = opts.killCgroup ?? killRunCgroup;
	const leftovers: Leftover[] = [];
	for (const dir of cgroups) {
		// Commands are read before the kill: a killed pid has no cmdline.
		const commands = new Map<number, string>();
		for (const line of (readText(join(dir, "cgroup.procs")) ?? "").split(
			"\n",
		)) {
			const pid = Number(line);
			if (line !== "" && Number.isInteger(pid))
				commands.set(pid, readCommand(procRoot, pid));
		}
		for (const pid of await killCgroup(dir)) {
			leftovers.push({
				pid,
				command: commands.get(pid) ?? readCommand(procRoot, pid),
				cgroup: dir,
				killed: pidGone(procRoot, pid),
			});
		}
	}
	const stuckSync = stuckSyncProcesses({
		procRoot,
		mountinfoPath: opts.mountinfoPath,
		now: opts.now,
	});
	const d = (opts.devNull ?? devNullGuard).check();
	// OTTR-1466: the daemon's own home, so the worker's report carries the check
	// for the home whose layer its local runs would share.
	const layers = (opts.layerHomes ?? [homedir()]).map((home) =>
		checkLayerIntegrity(home, process.geteuid?.() ?? 0),
	);
	return {
		host: opts.host ?? hostname(),
		runLimits: {
			enabled: opts.runLimits.enabled,
			reason: opts.runLimits.reason,
		},
		tmp,
		leftovers,
		stuckSync,
		devNull: { broken: d.broken, repaired: d.repaired, notice: d.notice },
		layers,
	};
}

function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isNum = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);
const isStrOrNull = (v: unknown): boolean =>
	v === null || typeof v === "string";

function isTmp(v: unknown): boolean {
	if (v === null) return true;
	return (
		isObj(v) &&
		isNum(v.freeBytes) &&
		isNum(v.totalBytes) &&
		isNum(v.usedRatio) &&
		isNum(v.usedRatioBefore) &&
		Array.isArray(v.swept) &&
		v.swept.every(
			(e) => isObj(e) && typeof e.name === "string" && isNum(e.bytes),
		)
	);
}

function isLeftover(v: unknown): boolean {
	return (
		isObj(v) &&
		isNum(v.pid) &&
		typeof v.command === "string" &&
		typeof v.cgroup === "string" &&
		typeof v.killed === "boolean"
	);
}

function isStuckSync(v: unknown): boolean {
	return (
		isObj(v) &&
		isNum(v.pid) &&
		isNum(v.ageS) &&
		typeof v.command === "string" &&
		Array.isArray(v.mounts) &&
		v.mounts.every((m) => typeof m === "string")
	);
}

function isLayerIntegrity(v: unknown): boolean {
	return (
		isObj(v) &&
		typeof v.home === "string" &&
		isStrOrNull(v.layer) &&
		Array.isArray(v.faults) &&
		v.faults.every(
			(f) =>
				isObj(f) &&
				typeof f.path === "string" &&
				isNum(f.uid) &&
				isNum(f.mode) &&
				(f.issue === "owner" ||
					f.issue === "writable" ||
					f.issue === "extra" ||
					f.issue === "content"),
		) &&
		typeof v.capped === "boolean" &&
		isStrOrNull(v.recordError)
	);
}

/** Shape check of an untrusted /hostfaults answer. */
export function isHostFaultReport(v: unknown): v is HostFaultReport {
	if (!isObj(v) || typeof v.host !== "string") return false;
	const { runLimits, devNull } = v;
	return (
		isObj(runLimits) &&
		typeof runLimits.enabled === "boolean" &&
		isStrOrNull(runLimits.reason) &&
		isTmp(v.tmp) &&
		Array.isArray(v.leftovers) &&
		v.leftovers.every(isLeftover) &&
		Array.isArray(v.stuckSync) &&
		v.stuckSync.every(isStuckSync) &&
		isObj(devNull) &&
		typeof devNull.broken === "boolean" &&
		typeof devNull.repaired === "boolean" &&
		isStrOrNull(devNull.notice) &&
		Array.isArray(v.layers) &&
		v.layers.every(isLayerIntegrity)
	);
}

/** POST /hostfaults on one worker: runs its checks and repairs, returns the report. */
export async function fetchHostFaults(
	url: string,
	token: string | undefined,
): Promise<HostFaultReport> {
	const res = await fetch(`${url}/hostfaults`, {
		method: "POST",
		headers: { ...(token ? { "x-otwr-token": token } : {}) },
		// redirect: "manual": the worker token must never follow a redirect off-host.
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	});
	if (res.status !== 200) {
		const redirected = res.status >= 300 && res.status < 400;
		const body = (await res.text()).trim().slice(0, 300);
		throw new Error(
			`worker ${url}/hostfaults responded ${res.status}${redirected ? ` (redirect not followed${redirectProxyHint(url, res)})` : ""}${body ? `: ${body}` : ""}`,
		);
	}
	const report = (await res.json()) as unknown;
	if (!isHostFaultReport(report))
		throw new Error(`worker ${url}/hostfaults sent a malformed report`);
	return report;
}

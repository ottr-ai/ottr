import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join, relative } from "node:path";
import type { TurnIdentity } from "./turnUid.ts";

const SHARED_OMP = ["oauth", "plugins", "tools"];
const SHARED_AGENT = [
	"agent.db",
	"config.yml",
	"mcp.json",
	"optimizer.json",
	"skills",
	"managed-skills",
	"rules",
	"tools",
	"extensions",
	"prompts",
	"commands",
	"AGENTS.md",
	"SYSTEM.md",
];

/** A layer supplies configuration, never another uid's generated omp state. */
export function copyTurnHomeEntry(source: string, layerDir: string): boolean {
	const parts = relative(layerDir, source).split("/");
	if (parts[0] !== ".omp" || parts.length === 1) return true;
	if (parts[1] !== "agent") {
		if (SHARED_OMP.includes(parts[1] ?? "")) return true;
		return parts.length === 2 && lstatSync(source).isSymbolicLink();
	}
	if (parts.length === 2 || SHARED_AGENT.includes(parts[2] ?? "")) return true;
	return parts.length === 3 && lstatSync(source).isSymbolicLink();
}

/** Fixed child source avoids daemon imports and mutation-instrumentation globals. */
const PRIVATE_HOME_SETUP = `
import * as fs from "node:fs";
import * as path from "node:path";

const uid = BigInt(process.getuid());
const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const fds = [];
let recoveryRoot;
let recovered = false;
const at = (fd, name) => "/proc/self/fd/" + fd + "/" + name;
const stat = (entry) => {
	try {
		return fs.lstatSync(entry, { bigint: true });
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return null;
	}
};
const pin = (entry) => {
	const fd = fs.openSync(entry, flags);
	fds.push(fd);
	if (fs.fstatSync(fd, { bigint: true }).uid !== uid)
		throw new Error("turn-uid: refusing foreign directory " + entry);
	fs.fchmodSync(fd, 0o700);
	return fd;
};
const removeRuntimeLink = (entry, rel, home, canonical = null) => {
	while (stat(entry)?.isSymbolicLink()) {
		let target;
		try {
			target = fs.readlinkSync(entry);
		} catch (error) {
			// Another setup can replace the trusted link with its directory.
			if (error.code === "ENOENT" || error.code === "EINVAL") continue;
			throw error;
		}
		const resolved = path.resolve(path.dirname(path.join(home, rel)), target);
		if (resolved === canonical) return;
		if (resolved !== path.join(options.workerHome, rel))
			throw new Error("turn-uid: refusing foreign runtime link " + rel);
		try {
			fs.unlinkSync(entry);
		} catch (error) {
			if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
		}
	}
};
const ownedDirectory = (entry) => {
	try {
		fs.mkdirSync(entry, { mode: 0o700 });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
	}
	return pin(entry);
};
const directory = (parent, name, rel, home) => {
	const entry = at(parent, name);
	removeRuntimeLink(entry, rel, home);
	return ownedDirectory(entry);
};
const link = (parent, name, rel, always = false) => {
	const entry = at(parent, name);
	if (stat(entry) !== null) return;
	if (!always && !options.sources.includes(rel)) return;
	try {
		fs.symlinkSync(path.join(options.workerHome, rel), entry);
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
	}
};
const closeFrom = (start) => {
	while (fds.length > start) fs.closeSync(fds.pop());
};
const sameInode = (a, b) => a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
const conflict = (rel) => new Error("turn-uid: runtime migration conflict " + rel);
const recoveryTarget = (before, rel) => {
	const kind = before.isDirectory() ? "dir" : "entry";
	const parts = [path.basename(options.home), kind + "-" + before.dev + "-" + before.ino, ...rel.split("/")];
	let parent = recoveryRoot;
	let prefix = ".omp/runtime-conflicts";
	for (const name of parts.slice(0, -1)) {
		prefix += "/" + name;
		parent = directory(parent, name, prefix, options.runtimeHome);
	}
	recovered = true;
	const name = parts[parts.length - 1];
	return { parent, name, rel: prefix + "/" + name };
};
const linkFile = (from, to, before) => {
	try {
		fs.linkSync(from, to);
	} catch (error) {
		if ((error.code !== "EEXIST" && error.code !== "ENOENT") || !sameInode(before, stat(to)))
			throw error;
	}
};
const mergeRuntime = (source, target, rel) => {
	let entries;
	try {
		entries = fs.readdirSync("/proc/self/fd/" + source, { withFileTypes: true });
	} catch (error) {
		// A completed migration can remove the empty source before this read.
		if (error.code !== "ENOENT" || fs.fstatSync(source).nlink !== 0 || fs.fstatSync(target).nlink === 0)
			throw error;
		return;
	}
	for (const entry of entries) {
		const name = entry.name;
		const from = at(source, name);
		const to = at(target, name);
		const childRel = rel + "/" + name;
		const before = stat(from);
		if (before === null) {
			// An archived symlink intentionally has no canonical entry.
			if (stat(to) === null && !entry.isSymbolicLink()) throw conflict(childRel);
			continue;
		}
		if (before.uid !== uid) throw new Error("turn-uid: refusing foreign runtime entry " + childRel);
		if (before.isDirectory()) {
			const start = fds.length;
			try {
				let child;
				try {
					child = pin(from);
				} catch (error) {
					// A concurrent migration can remove the now-empty source directory.
					if (error.code === "ENOENT" && stat(to) !== null) continue;
					throw error;
				}
				let destination;
				try {
					destination = ownedDirectory(to);
				} catch (error) {
					if (error.code !== "ENOTDIR" && error.code !== "ELOOP") throw error;
					const recovery = recoveryTarget(before, childRel);
					destination = directory(recovery.parent, recovery.name, recovery.rel, options.runtimeHome);
				}
				mergeRuntime(child, destination, childRel);
				try {
					fs.rmdirSync(from);
				} catch (error) {
					// Only a completed concurrent migration can remove this directory.
					if (error.code !== "ENOENT") throw error;
				}
			} finally {
				closeFrom(start);
			}
		} else {
			if (!before.isFile() && !before.isSymbolicLink() && !before.isSocket() && !before.isFIFO())
				throw conflict(childRel);
			const start = fds.length;
			try {
				let destination = to;
				if (before.isSymbolicLink()) {
					let linkTarget;
					try {
						linkTarget = fs.readlinkSync(from);
					} catch (error) {
						if (error.code !== "ENOENT") throw error;
						if (sameInode(before, stat(to))) continue;
					}
					const parts = childRel.split("/");
					const root = path.join(options.home, ...parts.slice(0, parts[1] === "agent" ? 3 : 2));
					const resolved = linkTarget === undefined ? null
						: path.resolve(path.dirname(path.join(options.home, childRel)), linkTarget);
					if (linkTarget === undefined || path.isAbsolute(linkTarget)
						|| (resolved !== root && !resolved.startsWith(root + path.sep))) {
						const recovery = recoveryTarget(before, childRel);
						destination = at(recovery.parent, recovery.name);
					}
				}
				try {
					linkFile(from, destination, before);
				} catch (error) {
					if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
					const recovery = recoveryTarget(before, childRel);
					destination = at(recovery.parent, recovery.name);
					linkFile(from, destination, before);
				}
				const current = stat(from);
				if (!sameInode(before, stat(destination)) || (current !== null && !sameInode(before, current)))
					throw conflict(childRel);
				try {
					fs.unlinkSync(from);
				} catch (error) {
					// The preserved inode proves another setup already moved this entry.
					if (error.code !== "ENOENT") throw error;
				}
			} finally {
				closeFrom(start);
			}
		}
	}
};
const runtimeLink = (parent, name, rel, target) => {
	const entry = at(parent, name);
	const destination = path.join(options.runtimeHome, rel);
	for (;;) {
		const current = stat(entry);
		if (current?.isSymbolicLink()) {
			let linkTarget;
			try {
				linkTarget = fs.readlinkSync(entry);
			} catch (error) {
				// Another setup can remove the trusted link or install its directory.
				if (error.code === "ENOENT" || error.code === "EINVAL") continue;
				throw error;
			}
			if (path.resolve(path.dirname(path.join(options.home, rel)), linkTarget) === destination)
				return;
			removeRuntimeLink(entry, rel, options.home, destination);
			continue;
		}
		if (current !== null) {
			if (!current.isDirectory()) throw conflict(rel);
			const start = fds.length;
			try {
				let source;
				try {
					source = pin(entry);
				} catch (error) {
					// A concurrent setup can replace this directory with the canonical link.
					if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") continue;
					throw error;
				}
				mergeRuntime(source, target, rel);
				try {
					fs.rmdirSync(entry);
				} catch (error) {
					// Re-read the entry: another setup can already have installed the link.
					if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
				}
			} finally {
				closeFrom(start);
			}
		}
		try {
			fs.symlinkSync(destination, entry);
			return;
		} catch (error) {
			// A concurrent setup won creation; the next iteration checks its target.
			if (error.code !== "EEXIST") throw error;
		}
	}
};
const ompRuntime = ["logs", "sessions", "cache", "puppeteer", "webcache", "natives", "browser-profiles", "run"];
const agentRuntime = ["sessions", "cache", "blobs", "memories", "custom-session-files", "hindsight-outbox"];
const prepare = (homePath, flat) => {
	const home = pin(homePath);
	const sharedOmp = stat(at(home, ".omp"))?.isSymbolicLink() === true;
	const omp = directory(home, ".omp", ".omp", homePath);
	const sharedAgent = stat(at(omp, "agent"))?.isSymbolicLink() === true;
	const agent = directory(omp, "agent", ".omp/agent", homePath);
	if (flat || sharedOmp) {
		for (const name of options.sharedOmp) link(omp, name, ".omp/" + name);
	}
	if (flat || sharedOmp || sharedAgent) {
		for (const name of options.sharedAgent)
			link(agent, name, ".omp/agent/" + name, name === "agent.db");
	} else {
		link(agent, "agent.db", ".omp/agent/agent.db", true);
	}
	if (flat) {
		for (const name of [".gitconfig", ".config", ".ssh", ".claude"])
			link(home, name, name);
	}
	// Generated files must not retain links into the shared runtime either.
	const rejectRuntimeLinks = (fd, prefix, shared) => {
		for (const name of fs.readdirSync("/proc/self/fd/" + fd)) {
			if (shared.includes(name)) continue;
			removeRuntimeLink(at(fd, name), prefix + "/" + name, homePath);
		}
	};
	rejectRuntimeLinks(omp, ".omp", ["agent", ...options.sharedOmp, ...ompRuntime]);
	rejectRuntimeLinks(agent, ".omp/agent", [...options.sharedAgent, ...agentRuntime]);
	return { omp, agent };
};
try {
	const canonical = prepare(options.runtimeHome, true);
	recoveryRoot = directory(canonical.omp, "runtime-conflicts", ".omp/runtime-conflicts", options.runtimeHome);
	const destinations = new Map();
	for (const [parent, prefix, names] of [
		[canonical.omp, ".omp", ompRuntime],
		[canonical.agent, ".omp/agent", agentRuntime],
	]) {
		for (const name of names) {
			const rel = prefix + "/" + name;
			destinations.set(rel, directory(parent, name, rel, options.runtimeHome));
		}
	}
	const run = destinations.get(".omp/run");
	for (const name of ["daemons", "daemon", "session-owners", "provider-inflight"])
		directory(run, name, ".omp/run/" + name, options.runtimeHome);
	if (options.home !== options.runtimeHome) {
		const pinned = prepare(options.home, options.flat);
		for (const [parent, prefix, names] of [
			[pinned.omp, ".omp", ompRuntime],
			[pinned.agent, ".omp/agent", agentRuntime],
		]) {
			for (const name of names) {
				const rel = prefix + "/" + name;
				runtimeLink(parent, name, rel, destinations.get(rel));
			}
		}
	}
	if (recovered)
		console.warn("turn-uid: runtime conflicts preserved at " + JSON.stringify(path.join(options.runtimeHome, ".omp/runtime-conflicts")));
} finally {
	closeFrom(0);
}
`;

/** All writes below HOME run without the daemon's root privilege. */
export function setupTurnHome(
	home: string,
	workerHome: string,
	ids: TurnIdentity,
	flat: boolean,
	runtimeHome: string,
): void {
	// Store access repairs run after this setup. Root can inspect the trusted
	// inputs even when root omp has restored owner-only shared-agent modes.
	const sources = [
		...SHARED_OMP.map((name) => `.omp/${name}`),
		...SHARED_AGENT.map((name) => `.omp/agent/${name}`),
		".gitconfig",
		".config",
		".ssh",
		".claude",
	].filter((rel) => {
		if (rel === ".omp/agent/agent.db") return true;
		try {
			lstatSync(join(workerHome, rel));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return false;
		}
	});
	const options = {
		home,
		workerHome,
		flat,
		runtimeHome,
		sharedOmp: SHARED_OMP,
		sharedAgent: SHARED_AGENT,
		sources,
	};
	const result = spawnSync(
		process.execPath,
		[
			"--eval",
			`const options = ${JSON.stringify(options)};\n${PRIVATE_HOME_SETUP}`,
		],
		{
			uid: ids.uid,
			gid: ids.gid,
			cwd: "/",
			env: { HOME: home },
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`turn-uid: private HOME setup failed: ${result.stderr.trim() || `exit ${result.status}, signal ${result.signal}`}`,
		);
	const warnings = result.stderr.trim();
	if (warnings) console.warn(warnings);
}

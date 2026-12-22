import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createRunSink } from "./runner.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { projectTurnUid, type TurnIdentity } from "./turnUid.ts";
import { runWorker, serveWorker, type WorkerRequest } from "./workers.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

function turnIdentity(project: string): TurnIdentity {
	return isRoot
		? projectTurnUid(project)
		: {
				uid: process.getuid?.() ?? 0,
				gid: process.getgid?.() ?? 0,
			};
}

describe("worker turn-home probe", () => {
	let ambientGit: Record<string, string>;
	const roots: string[] = [];
	const servers: Bun.Server<never>[] = [];

	beforeEach(() => {
		ambientGit = {};
		// The worker inherits its daemon environment, not only the request env.
		for (const [key, value] of Object.entries(process.env)) {
			if (!key.startsWith("GIT_")) continue;
			if (value !== undefined) ambientGit[key] = value;
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
		for (const root of roots.splice(0))
			rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env))
			if (key.startsWith("GIT_")) delete process.env[key];
		Object.assign(process.env, ambientGit);
	});

	function fixture(pinned: boolean, faulty: boolean) {
		const root = uidFixtureDir("ottr-home-probe-worker-");
		roots.push(root);
		// The probe entry (probe-omp.js) lives at this root and the dropped
		// uid's bun reads it — open the root fully to the uid, sticky so the
		// trusted-ancestor walks still accept it: 0711/0755 hid the directory
		// listing from bun's resolver and red the probes on the OTTR-1420
		// root-runner host runs.
		if (isRoot) chmodSync(root, 0o1777);
		const project = "home-probe-worker";
		const ids = turnIdentity(project);
		const workerHome = join(root, "worker-home");
		const homesRoot = join(root, "turn-homes");
		const workspaceRoot = join(root, "workspace");
		const projectDir = join(workspaceRoot, project);
		// The run cwd is a worktree, like a real turn's run: as root the worker
		// keeps a main-checkout cwd root-owned (protected layout, OTTR-1375),
		// so the uid probe could not write its marker there, and git ignores
		// the root-owned repo's config for the turn uid (dubious ownership),
		// so the probe would never see core.excludesFile.
		const cwd = join(projectDir, ".worktrees", "probe");
		for (const directory of [workerHome, homesRoot, workspaceRoot, projectDir])
			mkdirSync(directory, { recursive: true, mode: 0o755 });
		// The run's cgroup parent: a plain dir stands for `ottr-runs/`.
		mkdirSync(join(root, "ottr-runs"), { recursive: true, mode: 0o755 });
		// Root-gated: as root the worker drops the run to the project turn uid
		// (ids from projectTurnUid), and that dropped uid must traverse these
		// fixture dirs and create its turn home, the layer copy and the run
		// scratch inside the subtree they root. Under a root runner the dirs
		// sit root-owned 0755, so the uid child's first creation dies with
		// EACCES — the layer-copy fixture class of src/turnUid.test.ts (the
		// commit 1ec2b856 branch-on-uid pattern). 0777 on exactly these
		// fixture dirs opens them for the uid; the product's own chowns still
		// close the uid-owned home and copy to 0700 afterwards. The turn-uid
		// run's fixture stays unchanged.
		if (isRoot)
			for (const directory of [
				workerHome,
				homesRoot,
				workspaceRoot,
				projectDir,
			])
				chmodSync(directory, 0o777);
		const passwd = join(root, "passwd");
		const group = join(root, "group");
		writeFileSync(passwd, "root:x:0:0:root:/root:/bin/bash\n");
		writeFileSync(group, "root:x:0:\n");

		const gitEnv = {
			...process.env,
			HOME: workerHome,
			XDG_CONFIG_HOME: join(workerHome, ".config"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_SYSTEM: "/dev/null",
		};
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: projectDir,
				env: gitEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0)
				throw new Error(
					`fixture git ${args[0]} failed: ${result.stderr.toString()}`,
				);
		};
		git("init", "-b", "main");
		git(
			"-c",
			"user.name=probe",
			"-c",
			"user.email=probe@example.invalid",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"base",
		);
		git("worktree", "add", "-q", "--detach", cwd, "HEAD");

		const ignorePath = join(
			cwd,
			"ignore-path-".repeat(10),
			"nested-path-".repeat(10),
			"explicit-ignore",
		);
		mkdirSync(dirname(ignorePath), { recursive: true });
		// A dangling symlink reports ENOENT even when the gate runs as root.
		if (faulty) symlinkSync(join(cwd, "absent-ignore"), ignorePath);
		else writeFileSync(ignorePath, "*.tmp\n");
		appendFileSync(
			// Common config: git reads it from the worktree too.
			join(projectDir, ".git", "config"),
			`\n[user]\n\tname = Probe fixture\n\temail = probe@example.test\n[core]\n\texcludesFile = ${JSON.stringify(ignorePath)}\n`,
		);

		const agent = join(workerHome, ".omp", "agent");
		mkdirSync(agent, { recursive: true });
		chmodSync(agent, 0o1777);
		const store = join(agent, "agent.db");
		writeFileSync(store, "fixture store");
		chmodSync(store, 0o666);
		const layer = join(workerHome, ".alate", "layers", "probe-layer");
		mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
		symlinkSync(store, join(layer, ".omp", "agent", "agent.db"));
		const marker = join(cwd, "omp-marker.json");
		const ompPath = join(root, "probe-omp.js");
		writeFileSync(
			ompPath,
			`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(process.argv[2], JSON.stringify({ uid: process.getuid(), gid: process.getgid(), home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR }));
process.stdout.write("probe omp started\\n");
`,
		);
		chmodSync(ompPath, 0o755);
		const copyMarker = join(homesRoot, project, "layers", "probe-layer.inuse");
		const foreignLine = "cafe0102 2026-11-22T00:00:00.000Z\n";
		if (pinned) {
			mkdirSync(dirname(copyMarker), { recursive: true });
			writeFileSync(copyMarker, foreignLine);
		}
		const server = serveWorker({
			port: 0,
			token: "tok",
			ompPath,
			home: workerHome,
			// The run ends with a full cgroup-backed cleanup, so the stderr tail
			// holds only what omp wrote.
			runCgroups: {
				enabled: true,
				reason: null,
				runsDir: join(root, "ottr-runs"),
			},
			turnUid: {
				homesRoot,
				workerHome,
				dataRoots: [],
				workspaceRoot,
				provisionPaths: { passwd, group },
				ids,
			},
		});
		servers.push(server);
		const request: WorkerRequest = {
			id: "home-probe-worker",
			project,
			argv: [marker],
			cwd,
			stdin: "",
			env: {
				HOME: pinned ? layer : workerHome,
				XDG_CONFIG_HOME: join(workerHome, ".config"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_SYSTEM: "/dev/null",
			},
		};
		const logPath = join(root, "run.log");
		const sink = createRunSink({ dataRoot: root, logPath });
		const expectedHome = pinned
			? join(homesRoot, project, "layers", "probe-layer")
			: join(homesRoot, project, "home");
		return {
			root,
			ids,
			ignorePath,
			marker,
			copyMarker,
			foreignLine,
			logPath,
			expectedHome,
			request,
			sink,
			target: { urls: [server.url.origin], token: "tok" },
		};
	}

	for (const pinned of [true, false]) {
		const label = pinned ? "pinned" : "flat";
		test(`${label} HOME refuses a faulty ignore before omp and preserves its full diagnostic`, async () => {
			const f = fixture(pinned, true);
			expect(f.ignorePath.length).toBeGreaterThan(300);
			const handle = runWorker(f.request, f.target, f.sink);
			const result = await handle.done;
			// HTTP 200 carries the explicit failure sentinel, not a capped HTTP error.
			expect(await handle.accepted).toBe(true);
			expect(result.exitCode).toBe(1);
			expect(result.workerLost).not.toBe(true);
			// The stderr dump rides the failure message: if the probe entry still
			// fails to load, the next run's log carries the dropped uid's view.
			expect(
				result.stderrTail,
				`worker stderr: ${result.stderrTail}`,
			).toContain(JSON.stringify(f.ignorePath));
			expect(result.stderrTail).toContain("ENOENT");
			expect(result.stderrTail).toMatch(/git/i);
			expect(existsSync(f.marker)).toBe(false);
			const log = readFileSync(f.logPath, "utf8");
			expect(log).toContain(JSON.stringify(f.ignorePath));
			expect(log).toContain("ENOENT");
			expect(log).not.toContain("probe omp started");
			if (pinned)
				expect(readFileSync(f.copyMarker, "utf8")).toBe(f.foreignLine);
			else
				expect(
					readdirSync(dirname(f.copyMarker)).filter((name) =>
						name.endsWith(".inuse"),
					),
				).toEqual([]);
		}, 30_000);

		test(`${label} HOME starts healthy omp as the final turn uid`, async () => {
			const f = fixture(pinned, false);
			const handle = runWorker(f.request, f.target, f.sink);
			const result = await handle.done;
			expect(await handle.accepted).toBe(true);
			expect(result.exitCode).toBe(0);
			expect(result.stderrTail).toBe("");
			expect(JSON.parse(readFileSync(f.marker, "utf8"))).toEqual({
				uid: f.ids.uid,
				gid: f.ids.gid,
				home: f.expectedHome,
				agent: join(f.expectedHome, ".omp", "agent"),
			});
			expect(readFileSync(f.logPath, "utf8")).toContain("probe omp started");
			expect(
				readdirSync(join(f.expectedHome, ".omp", "agent", "blobs")),
			).toEqual([]);
			if (pinned)
				expect(readFileSync(f.copyMarker, "utf8")).toBe(f.foreignLine);
		}, 30_000);
	}
});

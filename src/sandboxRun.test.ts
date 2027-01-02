import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import {
	chownSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	longWaitFetchInit,
	newJobId,
	type ProcSpawn,
	removeStagedTar,
	runSandboxJob,
	runSandboxViaBoard,
	type SandboxJobResult,
	sandboxRequestError,
} from "./sandboxRun.ts";
import { readTar } from "./vmRunner.ts";
import { type ValidateResponse, VM_VALIDATE } from "./vmValidateShared.ts";

const TAR = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);
const TOKEN = "worker-token";

// Belt against /data: merge and review turns run bun test inside the server
// container, where OTTR_DATA_DIR is the board's live data root. Every staging
// call here passes its own dataRoot, but a refactor or a review's mutation run
// that defeats `o.dataRoot ?? env.OTTR_DATA_DIR ?? "/data"` (Stryker drops one
// operand at a time) must still land in a disposable dir, never /data. jobEnv
// carries the belt for calls with an explicit env, the beforeAll below for
// calls that resolve through process.env. The two env-missing refusal tests
// carry the belt in their own literals: their minimal env objects bypass jobEnv,
// and a mutant that disables the refusal check would otherwise stage into /data
// before the assertions fail. The sandbox data guard
// (src/sandboxRunDataGuard.test.ts) provides OTTR_TEST_DATA_ROOT: the belt then
// IS the guard's watched dir, so a staging call that consults the ambient env
// lands there and both this file's afterAll and the guard's emptiness check fail.
const providedRoot = process.env.OTTR_TEST_DATA_ROOT;
const ambientDataRoot =
	providedRoot ?? mkdtempSync(join(tmpdir(), "ottr-sbx-ambient-"));
// Only remove and restore what this file created; the guard owns its own dir.
const ownsRoot = providedRoot === undefined;

// The sandbox staging signature: <project>/validate-jobs/<id>. The belt root may
// legally carry other OTTR_DATA_DIR consumers — ProjectStore adopts
// <dataRoot>/<store name> per board entry — so only this signature names a leak.
function sandboxStageDirs(root: string): string[] {
	const out: string[] = [];
	for (const project of readdirSync(root, { withFileTypes: true })) {
		if (!project.isDirectory()) continue;
		for (const leaf of readdirSync(join(root, project.name), {
			withFileTypes: true,
		}))
			if (leaf.isDirectory() && leaf.name === "validate-jobs")
				out.push(join(project.name, leaf.name));
	}
	return out;
}

const jobEnv = (url = "http://vm-runner:8080///"): NodeJS.ProcessEnv => ({
	OTTR_VM_RUNNER_URL: url,
	OTTR_WORKER_TOKEN: TOKEN,
	OTTR_DATA_DIR: ambientDataRoot,
});

const spawnOk: ProcSpawn = async () => ({ code: 0, stdout: TAR, stderr: "" });

const guestResponse: ValidateResponse = {
	id: "val-1763000000-cafebabe",
	selfCheck: {
		ok: true,
		checks: [{ name: "interfaces", ok: true, detail: "lo only" }],
	},
	missingControl: null,
	job: {
		argv: ["bun", "test", "src/parse.ts"],
		cwd: "/target",
		exitCode: 0,
		signal: null,
		timedOut: false,
		stdoutTail: "1 pass",
		stderrTail: "",
	},
	artifacts: [],
	limits: { ...VM_VALIDATE },
	bootMs: 812,
	totalMs: 9400,
	logTail: "",
	resultSource: "guest",
};

interface FetchCapture {
	url: string;
	init: RequestInit;
}

// One fake fetch: records every call, answers with the given status and body.
function fakeFetch(
	status: number,
	body: string,
): { fetchImpl: typeof fetch; seen: FetchCapture[] } {
	const seen: FetchCapture[] = [];
	const fetchImpl = (async (url: string | URL, init: RequestInit) => {
		seen.push({ url: String(url), init });
		return new Response(body, { status });
	}) as unknown as typeof fetch;
	return { fetchImpl, seen };
}
// The same fake, replaying the runner's read timeline: it reads the staged
// tar's bytes while the "job" runs, before it answers. The real runner reads
// the tar only until its VM exits, and the answer deletes the tar
// (OTTR-1693), so a post-answer read would test a file that no longer exists.
function fakeRunnerFetch(
	status: number,
	body: string,
): {
	fetchImpl: typeof fetch;
	seen: FetchCapture[];
	tarAtJobTime: Uint8Array[];
} {
	const inner = fakeFetch(status, body);
	const tarAtJobTime: Uint8Array[] = [];
	const fetchImpl = (async (url: string | URL, init: RequestInit) => {
		const answer = await inner.fetchImpl(url, init);
		// The staged tar's path rides the request body the caller built.
		const body = JSON.parse(String(init.body)) as { targetTar?: string };
		if (typeof body.targetTar === "string")
			tarAtJobTime.push(new Uint8Array(readFileSync(body.targetTar)));
		return answer;
	}) as unknown as typeof fetch;
	return { fetchImpl, seen: inner.seen, tarAtJobTime };
}

// Tmp data roots, each removed after its test even when an assertion fails.
const tmpRoots: string[] = [];
afterEach(() => {
	for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
	tmpRoots.length = 0;
});
function tmpRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "ottr-sandboxrun-"));
	tmpRoots.push(root);
	return root;
}

// A stand-in for `git archive` of the checkout's package.json: git archive
// writes ustar headers owned by 0/0, and tar --append keeps the archive's
// format, so an appended member must fit ustar's 7-digit uid and gid.
function gitArchiveLike(checkout: string): Uint8Array {
	const archive = Bun.spawnSync([
		"tar",
		"--create",
		"--format=ustar",
		"--numeric-owner",
		"--owner=0",
		"--group=0",
		"--directory",
		checkout,
		"package.json",
	]);
	if (archive.exitCode !== 0)
		throw new Error(`fixture archive failed: ${archive.stderr.toString()}`);
	return new Uint8Array(archive.stdout);
}

const savedDataDir = process.env.OTTR_DATA_DIR;
beforeAll(() => {
	// Both modes: in guard mode this re-establishes the value after
	// tracker.test.ts's afterEach deletes it, so ambient staging still lands in
	// the belt root instead of the "/data" fallback.
	process.env.OTTR_DATA_DIR = ambientDataRoot;
});
afterAll(() => {
	// Read, restore, remove, then assert: a failure here must not orphan the dir.
	const staged = sandboxStageDirs(ambientDataRoot);
	if (savedDataDir === undefined) delete process.env.OTTR_DATA_DIR;
	else process.env.OTTR_DATA_DIR = savedDataDir;
	// The guard owns its watched dir; this file removes only what it created.
	if (ownsRoot)
		rmSync(ambientDataRoot, { recursive: true, force: true, maxRetries: 5 });
	// Nothing may stage through the ambient env; every call here owns its root.
	expect(staged).toEqual([]);
});

describe("runSandboxJob", () => {
	test("packs the checkout, posts the job, and returns the runner's answer", async () => {
		const root = tmpRoot();
		const { fetchImpl, seen, tarAtJobTime } = fakeRunnerFetch(
			200,
			JSON.stringify(guestResponse),
		);
		const spawned: string[][] = [];
		const spawnImpl: ProcSpawn = async (argv) => {
			spawned.push(argv);
			return { code: 0, stdout: TAR, stderr: "" };
		};
		// A checkout without an installed node_modules, on every machine: the
		// packing below appends the tree only when the checkout has one, so the
		// spawn sequence here must not depend on the host's own installs.
		const checkout = join(root, "checkout");
		mkdirSync(checkout, { recursive: true });
		const res = await runSandboxJob({
			project: "ottr",
			ref: "main",
			argv: ["bun", "test", "src/parse.ts"],
			cwd: "/target/src",
			collect: ["tmp/poc.txt"],
			checkout,
			fetchImpl,
			spawnImpl,
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-cafebabe",
		});
		expect(res.ok).toBe(true);
		expect(spawned).toEqual([["git", "-C", checkout, "archive", "--", "main"]]);
		expect(seen.length).toBe(1);
		const call = seen[0]!;
		// Trailing slashes come off the runner URL.
		expect(call.url).toBe("http://vm-runner:8080/validate");
		expect(call.init.method).toBe("POST");
		// The answer comes with the job's end, past Bun's own 300 s cut.
		expect(call.init).toMatchObject({ timeout: false });
		// The token rides the wire only.
		expect(call.init.headers).toEqual({
			"x-otwr-token": TOKEN,
			"content-type": "application/json",
		});
		const body = JSON.parse(String(call.init.body)) as {
			id: string;
			project: string;
			targetTar: string;
			job: { argv: string[]; cwd: string; collect: string[] };
		};
		expect(body.id).toBe("val-1763000000-cafebabe");
		expect(body.project).toBe("ottr");
		expect(body.targetTar).toBe(
			join(
				root,
				"ottr",
				"validate-jobs",
				"val-1763000000-cafebabe",
				"target.tar",
			),
		);
		expect(body.job).toEqual({
			argv: ["bun", "test", "src/parse.ts"],
			cwd: "/target/src",
			collect: ["tmp/poc.txt"],
		});
		// The packed tar reached the run dir byte for byte, and the fake runner
		// read exactly those bytes while the job ran.
		expect(tarAtJobTime[0]).toEqual(TAR);
		if (!res.ok) throw new Error("expected the runner's answer");
		expect(res.result.resultSource).toBe("guest");
		// OTTR-1693: the answer ends the job. The staged copy goes; the run dir
		// stays, keeping what the runner wrote beside the tar (result.json).
		expect(existsSync(body.targetTar)).toBe(false);
		expect(
			existsSync(
				join(root, "ottr", "validate-jobs", "val-1763000000-cafebabe"),
			),
		).toBe(true);
	});

	test("the answer deletes target.tar and keeps the runner's result.json", async () => {
		const root = tmpRoot();
		const jobDir = join(root, "ottr", "validate-jobs", "val-1763000000-result");
		const fetchImpl = (async () => {
			// The real runner writes result.json beside the staged tar while its
			// VM runs, then answers; the fake replays that order.
			writeFileSync(join(jobDir, "result.json"), '{"selfCheck":{"ok":true}}');
			return new Response(JSON.stringify(guestResponse), { status: 200 });
		}) as unknown as typeof fetch;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-result",
		});
		expect(res.ok).toBe(true);
		expect(existsSync(join(jobDir, "target.tar"))).toBe(false);
		expect(readFileSync(join(jobDir, "result.json"), "utf8")).toBe(
			'{"selfCheck":{"ok":true}}',
		);
	});

	test("an error answer deletes target.tar too", async () => {
		const root = tmpRoot();
		const jobDir = join(root, "ottr", "validate-jobs", "val-1763000000-err");
		const fetchImpl = (async () => {
			writeFileSync(join(jobDir, "result.json"), '{"error":"job failed"}');
			return new Response("500: internal", { status: 500 });
		}) as unknown as typeof fetch;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-err",
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("500");
		expect(existsSync(join(jobDir, "target.tar"))).toBe(false);
		expect(existsSync(join(jobDir, "result.json"))).toBe(true);
	});

	test("an unreachable runner deletes target.tar too", async () => {
		const root = tmpRoot();
		const jobDir = join(root, "ottr", "validate-jobs", "val-1763000000-dead");
		const fetchImpl = (async () => {
			throw new Error("connect ECONNREFUSED 10.0.0.1:8080");
		}) as unknown as typeof fetch;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-dead",
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("unreachable");
		expect(existsSync(join(jobDir, "target.tar"))).toBe(false);
	});

	test("a failed staged-tar removal costs one warning, never the runner's answer", async () => {
		const root = tmpRoot();
		const jobDir = join(root, "ottr", "validate-jobs", "val-1763000000-keep");
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...line: unknown[]) => {
			warnings.push(line.join(" "));
		};
		let res: SandboxJobResult | undefined;
		try {
			res = await runSandboxJob({
				project: "ottr",
				argv: ["true"],
				fetchImpl: fakeFetch(200, JSON.stringify(guestResponse)).fetchImpl,
				spawnImpl: spawnOk,
				env: jobEnv(),
				dataRoot: root,
				idFactory: () => "val-1763000000-keep",
				// The volume went read-only under the answer: the removal fails.
				unlinkTar: () => {
					throw Object.assign(new Error("read-only file system"), {
						code: "EROFS",
					});
				},
			});
		} finally {
			console.warn = originalWarn;
		}
		// The runner's answer stands; the failed cleanup never replaces it.
		expect(res).toBeDefined();
		if (!res) throw new Error("runSandboxJob threw");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.result.resultSource).toBe("guest");
		// The staged tar stays, and the one warning names the path and the cause.
		expect(existsSync(join(jobDir, "target.tar"))).toBe(true);
		expect(warnings.length).toBe(1);
		expect(warnings[0]).toContain(join(jobDir, "target.tar"));
		expect(warnings[0]).toContain("read-only file system");
	});

	test("removeStagedTar: a missing file stays silent; a real failure warns and never throws", () => {
		const root = tmpRoot();
		const tar = join(root, "ottr", "validate-jobs", "nojob", "target.tar");
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...line: unknown[]) => {
			warnings.push(line.join(" "));
		};
		try {
			// Missing parents and file: ENOENT is fine, nothing is logged.
			expect(() => removeStagedTar(root, tar)).not.toThrow();
			expect(warnings).toEqual([]);
			// Any other failure: one warning with the path, still no throw.
			expect(() =>
				removeStagedTar(root, tar, () => {
					throw Object.assign(new Error("disk gone"), { code: "EIO" });
				}),
			).not.toThrow();
		} finally {
			console.warn = originalWarn;
		}
		expect(warnings.length).toBe(1);
		expect(warnings[0]).toContain(tar);
		expect(warnings[0]).toContain("disk gone");
	});

	test("packs the checkout's installed node_modules after the tree (OTTR-1167)", async () => {
		const root = tmpRoot();
		const checkout = join(root, "checkout");
		mkdirSync(join(checkout, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(checkout, "package.json"), '{"name":"p"}\n');
		// A plain file, a symlink (bun's .bin layout), and two hard links (bun
		// installs hard-link files from its cache).
		writeFileSync(join(checkout, "node_modules", "pkg", "native.node"), "BIN");
		symlinkSync(
			"pkg/native.node",
			join(checkout, "node_modules", "pkg", "link"),
		);
		const hardFirst = join(checkout, "node_modules", "pkg", "a.bin");
		writeFileSync(hardFirst, "AAA");
		linkSync(hardFirst, join(checkout, "node_modules", "pkg", "b.bin"));

		const packed = join(
			root,
			"ottr",
			"validate-jobs",
			"val-1763000000-nmpack",
			"target.tar",
		);
		const members = new Map<
			string,
			{ type: string; bytes?: Uint8Array; linkname?: string }
		>();
		const seen: FetchCapture[] = [];
		const spawned: string[][] = [];
		// The fake archive stands in for git; the real tar binary does the append,
		// so the assertions below prove the packed bytes with the runner's own
		// reader, not a call shape alone.
		const archiveBytes = gitArchiveLike(checkout);
		const spawnImpl: ProcSpawn = async (argv) => {
			spawned.push(argv);
			if (argv[0] === "git")
				return { code: 0, stdout: archiveBytes, stderr: "" };
			const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
			const stderr = await new Response(proc.stderr).text();
			return { code: await proc.exited, stdout: new Uint8Array(), stderr };
		};
		// The runner unpacks the staged tar while its VM runs; the answer comes
		// after, and the answer deletes the tar (OTTR-1693). The packed bytes are
		// read here, on the runner's own timeline, with the runner's own reader.
		const fetchImpl = (async (url: string | URL, init: RequestInit) => {
			seen.push({ url: String(url), init });
			await readTar(Bun.file(packed).stream(), async (m, data) => {
				if (m.type === "0") {
					const chunks: Uint8Array[] = [];
					for await (const c of data) chunks.push(c);
					const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
					let off = 0;
					for (const c of chunks) {
						all.set(c, off);
						off += c.length;
					}
					members.set(m.name, { type: m.type, bytes: all });
				} else {
					members.set(m.name, { type: m.type, linkname: m.linkname });
				}
			});
			return new Response(JSON.stringify(guestResponse), { status: 200 });
		}) as unknown as typeof fetch;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			checkout,
			fetchImpl,
			spawnImpl,
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-nmpack",
		});
		if (!res.ok) throw new Error(res.error);
		expect(spawned).toEqual([
			["git", "-C", checkout, "archive", "--", "HEAD"],
			[
				"tar",
				"--append",
				"--file",
				join(
					root,
					"ottr",
					"validate-jobs",
					"val-1763000000-nmpack",
					"target.tar",
				),
				"--hard-dereference",
				"--numeric-owner",
				"--owner=0",
				"--group=0",
				"--directory",
				checkout,
				"node_modules",
			],
		]);
		// The tracked tree stays first, the dependency tree follows it.
		expect(members.get("package.json")?.type).toBe("0");
		const text = (name: string): string =>
			Buffer.from(members.get(name)!.bytes!).toString("utf8");
		expect(text("node_modules/pkg/native.node")).toBe("BIN");
		// Hard links arrived as dereferenced regular files: the runner's reader
		// skips hard-link members, so a stored link would lose the file.
		expect(members.get("node_modules/pkg/a.bin")?.type).toBe("0");
		expect(members.get("node_modules/pkg/b.bin")?.type).toBe("0");
		expect(text("node_modules/pkg/a.bin")).toBe("AAA");
		expect(text("node_modules/pkg/b.bin")).toBe("AAA");
		// A symlink stays a link, stored un-followed like the runner unpacks it.
		expect(members.get("node_modules/pkg/link")).toEqual({
			type: "2",
			linkname: "pkg/native.node",
		});
		expect(seen.length).toBe(1);
		// The answer deleted the staged copy (OTTR-1693).
		expect(existsSync(packed)).toBe(false);
	});

	// VELV-421 (OTTR-1504): every per-project turn gid is above 2097151, the
	// largest gid a ustar header holds, and git archive writes ustar. Only root
	// can give the fixture a foreign gid, so the root test gate runs this test.
	test.skipIf(process.getuid?.() !== 0)(
		"packs a node_modules whose files have a gid above the ustar limit [requires uid 0]",
		async () => {
			const bigGid = 6137931;
			const root = tmpRoot();
			const checkout = join(root, "checkout");
			const pkg = join(checkout, "node_modules", "pkg");
			mkdirSync(pkg, { recursive: true });
			writeFileSync(join(checkout, "package.json"), '{"name":"p"}\n');
			writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
			for (const p of [
				join(checkout, "node_modules"),
				pkg,
				join(pkg, "index.js"),
			])
				chownSync(p, 0, bigGid);
			expect(statSync(join(pkg, "index.js")).gid).toBe(bigGid);
			const archiveBytes = gitArchiveLike(checkout);
			const packed = join(
				root,
				"ottr",
				"validate-jobs",
				"val-1763000000-biggid",
				"target.tar",
			);
			const out = join(root, "unpacked");
			let list: string[] = [];
			// The runner unpacks and inspects the staged tar while its VM runs;
			// the answer deletes the tar (OTTR-1693), so the checks ride the
			// runner's own timeline.
			const fetchImpl = (async () => {
				mkdirSync(out);
				const unpack = Bun.spawnSync(["tar", "-xf", packed, "-C", out]);
				expect(unpack.exitCode).toBe(0);
				expect(readFileSync(join(out, "package.json"), "utf8")).toBe(
					'{"name":"p"}\n',
				);
				expect(
					readFileSync(join(out, "node_modules", "pkg", "index.js"), "utf8"),
				).toBe("module.exports = 1;\n");
				// Every appended member carries the owner a ustar header can store.
				list = Bun.spawnSync(["tar", "-tv", "--numeric-owner", "-f", packed])
					.stdout.toString()
					.split("\n")
					.filter((l) => l.includes("node_modules"));
				return new Response(JSON.stringify(guestResponse), { status: 200 });
			}) as unknown as typeof fetch;
			const res = await runSandboxJob({
				project: "ottr",
				argv: ["true"],
				checkout,
				fetchImpl,
				spawnImpl: async (argv) => {
					if (argv[0] === "git")
						return { code: 0, stdout: archiveBytes, stderr: "" };
					const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
					const stderr = await new Response(proc.stderr).text();
					return { code: await proc.exited, stdout: new Uint8Array(), stderr };
				},
				env: jobEnv(),
				dataRoot: root,
				idFactory: () => "val-1763000000-biggid",
			});
			if (!res.ok) throw new Error(res.error);
			expect(list.length).toBe(3);
			for (const line of list) expect(line).toContain(" 0/0 ");
			// The answer deleted the staged copy (OTTR-1693).
			expect(existsSync(packed)).toBe(false);
		},
	);

	test("a checkout without node_modules packs the bare tree and spawns no tar", async () => {
		const root = tmpRoot();
		const checkout = join(root, "checkout");
		mkdirSync(checkout, { recursive: true });
		const { fetchImpl, seen, tarAtJobTime } = fakeRunnerFetch(
			200,
			JSON.stringify(guestResponse),
		);
		const spawned: string[][] = [];
		const archiveBytes = new Uint8Array([1, 2, 3, 4]);
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			checkout,
			fetchImpl,
			spawnImpl: async (argv) => {
				spawned.push(argv);
				return { code: 0, stdout: archiveBytes, stderr: "" };
			},
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-nonm",
		});
		expect(res.ok).toBe(true);
		expect(spawned).toEqual([["git", "-C", checkout, "archive", "--", "HEAD"]]);
		// No runner call, and the packed tar is the archive alone, byte for byte.
		expect(seen.length).toBe(1);
		expect(tarAtJobTime[0]).toEqual(archiveBytes);
		// The answer deleted the staged copy (OTTR-1693).
		expect(
			existsSync(
				join(
					root,
					"ottr",
					"validate-jobs",
					"val-1763000000-nonm",
					"target.tar",
				),
			),
		).toBe(false);
	});

	test("a failed tar append fails the job before any runner call", async () => {
		const root = tmpRoot();
		const checkout = join(root, "checkout");
		mkdirSync(join(checkout, "node_modules"), { recursive: true });
		const { fetchImpl, seen } = fakeFetch(200, JSON.stringify(guestResponse));
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			checkout,
			fetchImpl,
			spawnImpl: async (argv) =>
				argv[0] === "tar"
					? {
							code: 2,
							stdout: new Uint8Array(),
							stderr: "tar: node_modules: Cannot open\n",
						}
					: { code: 0, stdout: TAR, stderr: "" },
			env: jobEnv(),
			dataRoot: root,
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("tar append of node_modules failed");
		expect(res.error).toContain("exit 2");
		expect(res.error).toContain("Cannot open");
		// A job whose dependencies could not pack must not run half-packed.
		expect(seen.length).toBe(0);
		// OTTR-1693: the half-packed staged tar goes with the failure.
		const jobsDir = join(root, "ottr", "validate-jobs");
		const job = readdirSync(jobsDir)[0]!;
		expect(existsSync(join(jobsDir, job, "target.tar"))).toBe(false);
	});

	test("defaults cwd to /target and omits an empty collect", async () => {
		const { fetchImpl, seen } = fakeFetch(200, JSON.stringify(guestResponse));
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		expect(res.ok).toBe(true);
		const body = JSON.parse(String(seen[0]!.init.body)) as {
			job: Record<string, unknown>;
		};
		expect(body.job).toEqual({ argv: ["true"], cwd: "/target" });
	});

	test("the default job id fits the ValidateRequest id shape", () => {
		for (let i = 0; i < 100; i++) {
			const id = newJobId();
			expect(id).toMatch(/^val-[0-9]+-[0-9a-f]{8}$/);
			expect(id.length).toBeLessThanOrEqual(64);
		}
	});

	test("a failed git archive refuses with the stderr tail and posts nothing", async () => {
		const { fetchImpl, seen } = fakeFetch(200, JSON.stringify(guestResponse));
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: async () => ({
				code: 128,
				stdout: new Uint8Array(),
				stderr:
					"fatal: not a git repository (or any of the parent directories): .git\n",
			}),
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("exit 128");
		expect(res.error).toContain("not a git repository");
		expect(seen.length).toBe(0);
	});

	test("an empty archive refuses even at exit 0", async () => {
		const { fetchImpl, seen } = fakeFetch(200, JSON.stringify(guestResponse));
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: async () => ({
				code: 0,
				stdout: new Uint8Array(),
				stderr: "",
			}),
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("empty archive");
		expect(seen.length).toBe(0);
	});

	test("a missing OTTR_VM_RUNNER_URL names the setting and the vm profile", async () => {
		let spawned = 0;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			spawnImpl: async () => {
				spawned += 1;
				return { code: 0, stdout: TAR, stderr: "" };
			},
			env: { OTTR_WORKER_TOKEN: TOKEN, OTTR_DATA_DIR: ambientDataRoot },
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("OTTR_VM_RUNNER_URL");
		expect(res.error).toContain("--profile vm");
		// A misconfigured host packs nothing.
		expect(spawned).toBe(0);
	});

	test("a missing OTTR_WORKER_TOKEN names the token setting", async () => {
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			spawnImpl: spawnOk,
			env: {
				OTTR_VM_RUNNER_URL: "http://vm-runner:8080",
				OTTR_DATA_DIR: ambientDataRoot,
			},
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("OTTR_WORKER_TOKEN");
	});

	test("a non-200 answer becomes the blocker text, with an echoed token redacted", async () => {
		const { fetchImpl } = fakeFetch(
			503,
			`runner unhealthy: no /dev/kvm (${TOKEN})`,
		);
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toBe("503: runner unhealthy: no /dev/kvm ([REDACTED])");
	});

	test("a busy runner is the error at once, unless the caller waits", async () => {
		const run = async (busyWaitMs?: number) => {
			let posts = 0;
			const res = await runSandboxJob({
				project: "ottr",
				argv: ["true"],
				busyWaitMs,
				fetchImpl: (async () => {
					posts += 1;
					return new Response("all 1 microVMs are taken", {
						status: 503,
						headers: { "x-ottr-busy": "1" },
					});
				}) as unknown as typeof fetch,
				spawnImpl: spawnOk,
				env: jobEnv(),
				dataRoot: tmpRoot(),
			});
			return { posts, error: res.ok ? null : res.error };
		};
		const error = "503: all 1 microVMs are taken";
		expect(await run()).toEqual({ posts: 1, error });
		// A try after the limit could still take a VM: one more fits into 1.5 s.
		expect(await run(1_500)).toEqual({ posts: 2, error });
	});

	test("a long non-200 body is cut at 500 characters", async () => {
		const { fetchImpl } = fakeFetch(500, "x".repeat(600));
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toBe(`500: ${"x".repeat(500)}`);
	});

	test("a 200 with invalid JSON refuses", async () => {
		const { fetchImpl } = fakeFetch(200, "<html>booting</html>");
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			fetchImpl,
			spawnImpl: spawnOk,
			env: jobEnv(),
			dataRoot: tmpRoot(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("invalid JSON");
	});

	test("cwd must be absolute, normalized and under /target", async () => {
		const { fetchImpl, seen } = fakeFetch(200, JSON.stringify(guestResponse));
		for (const cwd of [
			"src",
			"",
			"/target/../etc",
			"/target//x",
			"/target/x/",
			"/other/x",
			"/target/../..",
		]) {
			const res = await runSandboxJob({
				project: "ottr",
				argv: ["true"],
				cwd,
				fetchImpl,
				spawnImpl: spawnOk,
				env: jobEnv(),
			});
			if (res.ok) throw new Error(`expected a refusal for cwd "${cwd}"`);
			expect(res.error).toContain("job.cwd");
		}
		// Every refusal ran before any effect.
		expect(seen.length).toBe(0);
	});

	test("collect names are capped, relative and free of dot parts", async () => {
		const { fetchImpl } = fakeFetch(200, JSON.stringify(guestResponse));
		const cases: string[][] = [
			Array.from({ length: 17 }, (_, i) => `tmp/f${i}.txt`),
			["/etc/passwd"],
			["tmp/../poc.txt"],
			["tmp/./poc.txt"],
			[""],
			["tmp/a//b"],
		];
		for (const collect of cases) {
			const res = await runSandboxJob({
				project: "ottr",
				argv: ["true"],
				collect,
				fetchImpl,
				spawnImpl: spawnOk,
				env: jobEnv(),
			});
			if (res.ok)
				throw new Error(
					`expected a refusal for collect ${JSON.stringify(collect)}`,
				);
			expect(res.error).toContain("job.collect");
		}
	});

	test("argv must be a non-empty string list", async () => {
		const { fetchImpl } = fakeFetch(200, JSON.stringify(guestResponse));
		const cases: unknown[] = [[], ["sh", 3]];
		for (const argv of cases) {
			const res = await runSandboxJob({
				project: "ottr",
				argv: argv as string[],
				fetchImpl,
				spawnImpl: spawnOk,
				env: jobEnv(),
			});
			if (res.ok) throw new Error("expected a refusal");
			expect(res.error).toContain("job.argv");
		}
	});

	test("a bad project name refuses before any spawn", async () => {
		let spawned = 0;
		const res = await runSandboxJob({
			project: "../evil",
			argv: ["true"],
			spawnImpl: async () => {
				spawned += 1;
				return { code: 0, stdout: TAR, stderr: "" };
			},
			env: jobEnv(),
		});
		if (res.ok) throw new Error("expected a refusal");
		expect(res.error).toContain("PROJECT_NAME");
		expect(spawned).toBe(0);
	});
});

test("a dashed ref cannot reach git as an option: the spawn puts -- before it", async () => {
	const root = mkdtempSync(join(tmpdir(), "ottr-sbx-dashref-"));
	try {
		const { fetchImpl } = fakeFetch(200, JSON.stringify(guestResponse));
		const spawned: string[][] = [];
		const res = await runSandboxJob({
			project: "ottr",
			ref: "--output=/data/stats.db",
			argv: ["true"],
			checkout: "/workspace/ottr",
			fetchImpl,
			spawnImpl: async (argv) => {
				spawned.push(argv);
				return { code: 0, stdout: TAR, stderr: "" };
			},
			env: jobEnv(),
			dataRoot: root,
			idFactory: () => "val-1763000000-dashref",
		});
		// The separator keeps git from reading the caller's value as a flag: even a
		// value crafted for --output or --remote travels only as a tree-ish name.
		expect(res.ok).toBe(true);
		expect(spawned[0]).toEqual([
			"git",
			"-C",
			"/workspace/ottr",
			"archive",
			"--",
			"--output=/data/stats.db",
		]);
		expect(existsSync(join(root, "ottr", "validate-jobs"))).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}
});

test("OTTR_DATA_DIR moves the target tar out of /data", async () => {
	const dataRoot = mkdtempSync(join(tmpdir(), "ottr-sbx-dataroot-"));
	try {
		const jobDir = join(
			dataRoot,
			"ottr",
			"validate-jobs",
			"val-1763000000-dataroot",
		);
		let stagedBytes = 0;
		// The runner reads the staged tar while the job runs, before the answer;
		// the read here proves the tar landed under OTTR_DATA_DIR.
		const fetchImpl = (async (_url: string | URL, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as { targetTar: string };
			expect(body.targetTar).toBe(join(jobDir, "target.tar"));
			stagedBytes = readFileSync(body.targetTar).length;
			return new Response(JSON.stringify(guestResponse), { status: 200 });
		}) as unknown as typeof fetch;
		const res = await runSandboxJob({
			project: "ottr",
			argv: ["true"],
			checkout: "/workspace/ottr",
			fetchImpl,
			spawnImpl: async () => ({ code: 0, stdout: TAR, stderr: "" }),
			env: {
				OTTR_VM_RUNNER_URL: "http://r:1",
				OTTR_WORKER_TOKEN: "tok",
				OTTR_DATA_DIR: dataRoot,
			},
			idFactory: () => "val-1763000000-dataroot",
		});
		expect(res.ok).toBe(true);
		expect(stagedBytes).toBeGreaterThan(0);
		// The answer deleted the staged copy (OTTR-1693).
		expect(existsSync(join(jobDir, "target.tar"))).toBe(false);
	} finally {
		rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5 });
	}
});

const boardEnv = {
	base: "http://ottr:8080",
	project: "ottr",
	taskId: "OTTR-1",
	token: "boot-token",
	runToken: "run-token",
};

const validReq = { project: "ottr", argv: ["true"] };

describe("sandboxRequestError", () => {
	test("accepts the tool's arg shape and names each rule it breaks", () => {
		expect(
			sandboxRequestError({ taskId: "T-1", project: "ottr", argv: ["x"] }),
		).toBeNull();
		expect(
			sandboxRequestError({
				taskId: "T-1",
				project: "ottr",
				argv: ["x"],
				ref: "main",
				cwd: "/target/sub",
				collect: ["scratch/poc.txt"],
			}),
		).toBeNull();
		expect(sandboxRequestError(null)).toContain("JSON object");
		expect(sandboxRequestError({ project: "ottr", argv: ["x"] })).toContain(
			"taskId",
		);
		expect(
			sandboxRequestError({ taskId: "T-1", project: "../evil", argv: ["x"] }),
		).toContain("project must be a project name");
		expect(
			sandboxRequestError({ taskId: "T-1", project: "ottr", argv: [] }),
		).toContain("non-empty list of strings");
		expect(
			sandboxRequestError({
				taskId: "T-1",
				project: "ottr",
				argv: ["x"],
				cwd: "rel",
			}),
		).toContain("cwd must be an absolute");
		expect(
			sandboxRequestError({
				taskId: "T-1",
				project: "ottr",
				argv: ["x"],
				collect: ["../x"],
			}),
		).toContain("relative paths");
	});
});

describe("runSandboxViaBoard", () => {
	test("longWaitFetchInit sets no client idle cut", () => {
		// Bun cuts a fetch socket after 300 s without bytes (OTTR-1432); the
		// board legs that wait on a job or a long poll set no cut at all.
		expect(longWaitFetchInit()).toEqual({ timeout: false } as RequestInit);
	});

	test("posts the run's args and credential to the project's sandbox route", async () => {
		const { fetchImpl, seen } = fakeFetch(
			200,
			JSON.stringify({ ok: true, result: guestResponse }),
		);
		const res = await runSandboxViaBoard(
			boardEnv,
			{
				...validReq,
				ref: "main",
				cwd: "/target",
				collect: ["scratch/poc.txt"],
			},
			fetchImpl,
		);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.result.id).toBe(guestResponse.id);
		expect(seen[0]?.url).toBe("http://ottr:8080/api/projects/ottr/sandbox");
		expect(seen[0]?.init.method).toBe("POST");
		expect(seen[0]?.init.headers).toMatchObject({
			"x-board-token": "boot-token",
			"x-run-token": "run-token",
			origin: boardEnv.base,
			"content-type": "application/json",
		});
		// OTTR-1432: the board holds the request for the whole job; the client
		// sets no idle cut, since Bun cuts an idle socket at 300 s by default.
		expect(seen[0]?.init).toMatchObject({ timeout: false });
		expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
			taskId: "OTTR-1",
			project: "ottr",
			ref: "main",
			argv: ["true"],
			cwd: "/target",
			collect: ["scratch/poc.txt"],
		});
	});

	test("omits the token headers on loopback, where the wall needs none", async () => {
		const { fetchImpl, seen } = fakeFetch(
			200,
			JSON.stringify({ ok: true, result: guestResponse }),
		);
		await runSandboxViaBoard(
			{ ...boardEnv, token: "", runToken: "" },
			validReq,
			fetchImpl,
		);
		expect(seen[0]?.init.headers).not.toHaveProperty("x-board-token");
		expect(seen[0]?.init.headers).not.toHaveProperty("x-run-token");
	});

	test("relays the board's error text as the exact blocker", async () => {
		const { fetchImpl } = fakeFetch(
			403,
			JSON.stringify({
				error:
					"sandbox_run runs only in review, validation, or trending scout runs",
			}),
		);
		const res = await runSandboxViaBoard(boardEnv, validReq, fetchImpl);
		expect(res).toEqual({
			ok: false,
			error:
				"sandbox_run runs only in review, validation, or trending scout runs",
		});
	});

	test("an error-less failure keeps the status and a body slice", async () => {
		const { fetchImpl } = fakeFetch(502, "bad gateway");
		const res = await runSandboxViaBoard(boardEnv, validReq, fetchImpl);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toStartWith("502: bad gateway");
	});

	test("an unreachable board names the board, not a token", async () => {
		const fetchImpl = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const res = await runSandboxViaBoard(boardEnv, validReq, fetchImpl);
		expect(res.ok).toBe(false);
		if (!res.ok)
			expect(res.error).toContain(
				"the board at http://ottr:8080 is unreachable",
			);
	});

	test("invalid args stop before the round trip", async () => {
		let called = false;
		const fetchImpl = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const res = await runSandboxViaBoard(
			boardEnv,
			{ project: "ottr", argv: [] },
			fetchImpl,
		);
		expect(res.ok).toBe(false);
		expect(called).toBe(false);
	});
});

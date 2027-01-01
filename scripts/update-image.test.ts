import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	test,
} from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as worktree from "../src/worktree.ts";

// Snapshots before any mock.module: a live namespace's bindings follow the mock, a plain
// object spread does not.
const realGit = worktree.git;
const realWorktree = { ...worktree };
const { gitExe } = worktree;

import {
	classifySeedResults,
	type Deps,
	detachedStillRuns,
	dockerDep,
	dropBunDotenv,
	envFileValues,
	runningServices,
	seedOnlyUpdate,
	seedPartialRecord,
	updateImage,
	updateLockPath,
} from "./update-image.ts";

const root = mkdtempSync(join(tmpdir(), "ottr-update-image-"));

// File-level restore for the src/worktree.ts mocks below: the per-test finallys cover
// normal exits, but a timed-out test can die before its finally, and this file sorts
// before src/, so a leaked broken git stub reached src/worktree.test.ts once and made
// its resetBranchTo fail (OTTR-1399). This afterAll re-registers the real module
// however the tests ended.
afterAll(() => {
	mock.module("../src/worktree.ts", () => ({ ...realWorktree }));
});
afterAll(
	() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
	60_000,
);

// The runs under test stamp OTTR_VERSION in this process's env for their compose
// builds; restore it after every test, because bun test shares one process across
// files and a leftover stamp would change describeVersion's answers downstream.
const savedStamp = { value: process.env.OTTR_VERSION };
beforeEach(() => {
	savedStamp.value = process.env.OTTR_VERSION;
});
afterEach(() => {
	if (savedStamp.value === undefined) delete process.env.OTTR_VERSION;
	else process.env.OTTR_VERSION = savedStamp.value;
});

/** git for fixtures with a throwaway identity — never the git() under test. */
function must(cwd: string, ...args: string[]): string {
	const id = ["-c", "user.name=ott", "-c", "user.email=ott@example.invalid"];
	const r = Bun.spawnSync(
		[gitExe(), ...id, "-c", "commit.gpgsign=false", ...args],
		{ cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true },
	);
	if (r.exitCode !== 0)
		throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

const dockerfile = (omp: string) =>
	`FROM x\r\nARG OMP_VERSION=${omp}\r\nRUN true\r\n`; // CRLF, as on Windows

let fixtures = 0;
/** A bare origin, the host's main checkout, and a second clone that plays CI. */
function checkout(): { origin: string; main: string; ci: string } {
	const dir = join(root, String(fixtures++));
	const origin = join(dir, "origin.git");
	const main = join(dir, "main");
	const ci = join(dir, "ci");
	must(root, "init", "-q", "--bare", "-b", "main", origin);
	must(root, "init", "-q", "-b", "main", main);
	writeFileSync(join(main, "Dockerfile.worker"), dockerfile("1.0.0"));
	must(main, "add", ".");
	must(main, "commit", "-q", "-m", "a");
	must(main, "remote", "add", "origin", origin);
	must(main, "push", "-q", "-u", "origin", "main");
	must(root, "clone", "-q", origin, ci);
	return { origin, main, ci };
}

/** CI's bump: a commit on origin that the host does not have yet. */
function bump(ci: string, omp: string): void {
	writeFileSync(join(ci, "Dockerfile.worker"), dockerfile(omp));
	must(ci, "commit", "-q", "-am", `chore: bump omp to ${omp}`);
	must(ci, "push", "-q", "origin", "HEAD:main");
}

/** The scriptable answers `fakes` offers (the fake harness's knobs). */
interface FakeOptions {
	build?: number;
	/** Turn counts the board answers, in order; the last one repeats. */
	turns?: string | string[];
	/** Services `ps --services --status running` lists, "\n"-separated. */
	running?: string;
	/** Exit code of the ps (an error like a dead daemon). */
	psCode?: number;
	/** The build gave the server a new image. */
	newImage?: boolean;
	/** A host-only override service built from another local git checkout. */
	sidecar?: { name: string; dir: string };
	/** The sidecar's build gives it a new image. */
	sidecarNewImage?: boolean;
	/** Exit code of the sidecar's build. */
	sidecarBuild?: number;
	/** Exit code of the sidecar's own restart (`up --no-deps`). */
	sidecarUp?: number;
	/** Exit code of the vm-runner's own build (`build vm-runner`). */
	vmBuild?: number;
	/** Exit code of `compose images` (the image comparison's first step). */
	imagesCode?: number;
	/** The seed commit the server volume records (the `cat` exec's output). */
	seedRecord?: string;
	/** The seed-failed record the server volume already holds (the `cat` exec's answer; "" = none). */
	seedFailRecord?: string;
	/** Exit code of the seed-failed record write. */
	seedFailWriteCode?: number;
	/** Exit code of the rm that clears the seed-failed (and seed-partial) records. */
	seedFailRmCode?: number;
	/** Exit code of the board-seed run. */
	seedCode?: number;
	/** The results file install-user wrote (the board-seed one-off `cat` reads it);
	 *  unset = no file in the volume, the read fails. Answers the main results read
	 *  for every per-run path. */
	seedResults?: string;
	/** The rules sync's own `<results>.rules.json` file (the entrypoint's flat rules
	 *  sync writes it); unset = no file, the read fails. */
	seedRulesResults?: string;
	/** When set, it answers BOTH per-run results reads by exact path; a path it
	 *  leaves undefined reads as no file. The stale-result sequence uses it. */
	seedResultsFor?: (path: string) => string | undefined;
	/** Records the per-run results paths raw instead of normalizing them to
	 *  `<results>`, so the stale-result sequence can tell two runs apart. */
	rawSeedPaths?: boolean;
	/** A simulated volume for the per-run results files: path → text. The reads and
	 *  rms mutate it, so a test can prove the exec order — the main read's exec
	 *  deletes both files, and the rules read must precede it. Keys are the paths as
	 *  the exec line names them (normalized tests use `<results>`). */
	seedVolume?: Map<string, string>;
	/** The seed-partial record the volume already holds ("" = none; a write replaces it). */
	seedPartialRecord?: string;
	/** Exit code of the seed-partial record write (the board-seed printf exec). */
	seedPartialWriteCode?: number;
	/** Output of `compose ps -q alate` (a container id when the project's alate runs). */
	alatePs?: string;
	/** The image the project's alate container runs (`inspect .Config.Image`). */
	alateInspect?: string;
	/** Running containers that `docker ps --filter name=<regex>` filters like docker does. */
	containers?: { name: string; image: string }[];
	/** The containerd store's platform manifests: the one the server runs, the build's. */
	manifest?: {
		runs: string;
		built: string;
		platform?: { os: string; architecture: string; variant?: string };
	};
	/** Exit codes of the holds in call order, the last one repeating (an older board lacks
	 *  POST /api/drain). */
	hold?: number | number[];
	/** Exit code of the hold's early end (a board older than DELETE /api/drain). */
	free?: number | number[];
	up?: number;
	/** Output of a failing `up` (its error text). */
	upOut?: string;
	/** Exit code and output of `up -d --no-deps --wait <service>`, per service; a code
	 *  list answers the service's recreates in call order, the last one repeating. */
	upBy?: Record<string, { code?: number | number[]; out?: string }>;
	/** Exit code and output of `compose restart server` (a failed seed-only restart). */
	restart?: number;
	restartOut?: string;
	/** The deployed commit the server volume records (the `cat` exec's output). */
	deployedRecord?: string;
	/** The restart-wait start the server volume records (the `cat` exec's output; "" = none). */
	waitSince?: string;
	/** The card ids the board answers for the running turns ("!fail" makes the exec exit 1). */
	waitTurns?: string;
	/** The board's answers to GET /api/drain, in order; the last one repeats. Without
	 *  them the board answers 404 (one version older) and the run keeps the legacy
	 *  whole-board flow. */
	gets?: string[];
	/** Exit codes of the healthz probes in call order, the last one repeating. */
	health?: number | number[];
	/** Exit codes of the worker /detach execs in call order, the last one repeating. */
	detach?: number | number[];
	/** The worker's GET /detached answers, in order; the last one repeats. Without
	 *  them the worker answers [] (an old worker without the route). A body of
	 *  "!fail" makes the exec exit 1; "!bad" prints a body that is no JSON. */
	detachedList?: string[];
	/** The board's answer to the canary POST: "pass" and "fail" answer 202 and end
	 *  with a passed or failed report, a number is the HTTP status the POST prints,
	 *  and "!fail" makes the exec exit 1. Unset = "pass". */
	canary?: "pass" | "fail" | "!fail" | number;
	/** The runId the fake POST answer carries (`{"started":true,"runId":...}`);
	 *  unset = "run-1". */
	canaryRunId?: string;
	/** The runId the fake GET report carries; unset = `canaryRunId`. A value
	 *  other than `canaryRunId` models a board that restarted during the canary:
	 *  the GET serves the previous run's report from canary-last. */
	canaryReportRunId?: string;
	/** The board's GET /api/canary answers, in order; the last one repeats. Without
	 *  them the poll reads the finished report `canary` names. "!fail" makes the
	 *  exec exit 1. */
	canaryGets?: string[];
	/** Exit code of `inspect -f {{.Image}}` (the rollback target read). */
	imageIdCode?: number;
	/** Exit code of that read for the named services only; it wins over `imageIdCode`. */
	imageIdCodeBy?: Record<string, number>;
	/** Exit code of `image tag` (the rollback's tag). */
	tagCode?: number;
	/** Exit code of the shield tag (`image tag <id> ottr-previous:<svc>` before a
	 *  worker recreates). */
	prevTagCode?: number;
	/** A prune removed the unshielded previous images during the canary window: a
	 *  rollback tag answers No such image unless the shield tag kept that image
	 *  alive (the 2026-12-03 incident). */
	prevPruned?: boolean;
	/** Exit code of the canary-rollback record write (`printf %s '<json>' >
	 *  /etc/ottr/canary-rollback`). Unset = 0. */
	canaryRollbackWriteCode?: number;
	/** Exit code of a passed canary's record removal (`rm -f
	 *  /etc/ottr/canary-rollback`). Unset = 0. */
	canaryRollbackRmCode?: number;
	/** The runner whose hold renewal the board refuses: every POST /api/drain for it
	 *  after its first one exits 1. */
	refuseRenew?: string;
	/** Runs after each poll wait: work that lands in the checkout mid-hold. */
	onWait?: () => void;
	/** The GET /api/drain body the ciRed gate's first read answers (scripts/
	 *  update-image.ts ciRedGate). Unset = a body without the ciRed field. The
	 *  literal "!fail" fails the read with exit 1. */
	ciRedGet?: string;
	/** Full image ids the daemon already lost: their keep tag fails with
	 *  "No such image" and the roll goes on. */
	lostImages?: string[];
	/** The daemon's containers: container id -> the image id it runs (`docker ps
	 *  -a` feeds the keep pass's inspects). Default: none. */
	daemonContainers?: Record<string, string>;
	/** What `docker images ottr-keep --format ...` answers. Default: none. */
	keepListed?: string;
	/** Where the keep pass fails: the prune skips this run. */
	keepFail?: "ps" | "inspect" | "tag" | "images";
	/** Exit code of an unused keep tag's removal. Unset = 0. */
	keepRmiCode?: number;
}

/** One fake exec answer. */
interface ExecResult {
	code: number;
	out: string;
}

/** Which exec script one composed docker line runs; several stay false together. */
interface DockerFlags {
	drain: boolean;
	free: boolean;
	get: boolean;
	health: boolean;
	detach: boolean;
	dlist: boolean;
	wt: boolean;
	canary: boolean;
	canaryGet: boolean;
}

function dockerFlags(line: string): DockerFlags {
	const drain = line.includes("/api/drain");
	const free = drain && line.includes("'DELETE'");
	const get = drain && !free && !line.includes("'POST'");
	const health = line.includes("/healthz");
	const detach = !drain && !health && line.includes("'/detach'");
	const dlist = !drain && !health && !detach && line.includes('"/detached"');
	// The wait-turns read fetches /api/state like the count, but maps the
	// card ids out instead of counting.
	const wt =
		!drain &&
		!health &&
		!detach &&
		!dlist &&
		line.includes("/api/state") &&
		line.includes(".map((t) => t.id)");
	const canaryGet = line.includes("/api/canary") && !line.includes("'POST'");
	const canary = line.includes("/api/canary") && !canaryGet;
	return { drain, free, get, health, detach, dlist, wt, canary, canaryGet };
}

/** The redacted exec tag a logged line's script shortens to. */
function execTag(f: DockerFlags): string {
	if (f.free) return " -e <free>";
	if (f.get) return " -e <get>";
	if (f.drain) return " -e <hold>";
	if (f.health) return " -e <health>";
	if (f.detach) return " -e <detach>";
	if (f.dlist) return " -e <detached>";
	if (f.canary) return " -e <canary>";
	if (f.canaryGet) return " -e <canary-get>";
	if (f.wt) return " -e <wait>";
	return " -e <count>";
}

/** Per-run call counters for the repeating answer lists (the last entry repeats). */
interface PollCounters {
	counted: number;
	hold: number;
	get: number;
	health: number;
	free: number;
	detach: number;
	dlist: number;
	canaryGet: number;
	ciRedDone: boolean;
	/** The runners that got a hold POST already (a later POST for one is a renewal). */
	held: Set<string>;
	/** The recreates (`up --wait <service>`) so far, per service. */
	ups: Map<string, number>;
}

/** The scripted answer lists (the last entry repeats; an absent list answers its fallback). */
interface PollAnswers {
	turns: string[];
	holds: number[];
	healths: number[];
	frees: number[];
	detaches: number[];
	dlists: string[] | undefined;
	gets: string[] | undefined;
}

/** The fake run's recorded calls (the arrays the tests assert on). */
interface FakeRecord {
	calls: string[];
	seedRuns: string[];
	seedImages: (string | undefined)[];
	seedWrites: string[];
	restartWaits: string[];
	/** The seed-failed record writes (`printf %s '<json>' > /etc/ottr/seed-failed`), in order. */
	seedFailRecords: string[];
	/** The stored seed-failed record: the `cat` answers it, the write sets it, the rm clears it. */
	seedFailState: { value: string };
	/** The seed-partial record writes (`printf %s '<json>' > /etc/ottr/seed-partial`), in order. */
	seedPartialRecords: string[];
	/** The stored seed-partial record: a write sets it, the rm clears it. */
	seedPartialState: { value: string };
	/** The OTTR_VERSION each compose build ran with, in order. */
	buildStamps: (string | undefined)[];
	built: FakeRun["built"];
	/** The shield tags recorded (`image tag <id> ottr-previous:<svc>`), by image id:
	 *  a rollback tag of a recorded id survives a modeled prune. */
	prevTags: Set<string>;
	/** The keep pass's tags (`image tag sha256:<id> ottr-keep:<id>`), in order. */
	keepTags: string[];
	/** The unused keep tags' removals (`image rmi ottr-keep:<id>`), in order. */
	keepRmis: string[];
	/** The ciRed gate's drain reads (bun -e GET /api/drain), in order. */
	ciRedReads: string[];
}

/** The board-seed run: recorded, answered with the scripted exit. */
function boardSeedExec(
	line: string,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult {
	rec.seedRuns.push(line);
	rec.seedImages.push(process.env.ALATE_IMAGE);
	rec.calls.push(line);
	return {
		code: o.seedCode ?? 0,
		out: o.seedCode ? "the seed step failed\n" : "",
	};
}

/** The seed's other board-seed one-offs (`--entrypoint sh`): the per-run results
 *  reads answer the scripted file texts (unset = no file, the read fails; the main
 *  read's exec also removes both files), the rm-only exec is the success-path
 *  cleanup, and the seed-partial printf write sets the stored record. */
function seedOneOffExec(
	line: string,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult {
	rec.calls.push(line);
	// The read exec carries its own rm suffix, so the cat branch matches first.
	if (line.includes("-c cat ")) {
		const clear = /-c cat (\S+?); rc=\$\?; rm -f ([^;]+); exit \$rc/.exec(line);
		const plain = clear === null ? /-c cat (\S+?); exit \$rc/.exec(line) : null;
		const path = (clear?.[1] ?? plain?.[1]) as string;
		if (o.seedVolume !== undefined) {
			const text = o.seedVolume.get(path);
			if (clear !== null) {
				const cleared = (clear[2] ?? "")
					.split(" ")
					.filter((p): p is string => p !== "");
				for (const p of cleared) o.seedVolume.delete(p);
			}
			return text === undefined
				? { code: 1, out: `cat: can't open ${path}: No such file\n` }
				: { code: 0, out: text };
		}
		const scripted =
			o.seedResultsFor !== undefined
				? o.seedResultsFor(path)
				: path.endsWith(".external-rules.json")
					? o.seedRulesResults
					: o.seedResults;
		if (scripted === undefined)
			return {
				code: 1,
				out: `cat: can't open ${path}: No such file\n`,
			};
		return { code: 0, out: scripted };
	}
	// The rm-only exec: the success-path cleanup (exit 0 never reads).
	if (line.includes("-c rm -f ")) {
		const paths = line.split("-c rm -f ")[1]?.split(";")[0]?.trim() ?? "";
		if (o.seedVolume)
			for (const p of paths.split(" ").filter(Boolean)) o.seedVolume.delete(p);
		return { code: 0, out: "" };
	}
	rec.seedPartialRecords.push(line);
	const code = o.seedPartialWriteCode ?? 0;
	if (code === 0) {
		const m = /printf %s '(.*)' > \/etc\/ottr\/seed-partial$/.exec(line);
		rec.seedPartialState.value = m?.[1] ?? "";
	}
	return { code, out: "" };
}

/** The record `cat` execs: the wait start, the deployed commit, or the seed commit. */
function recordCat(line: string, o: FakeOptions): ExecResult {
	if (line.includes("restart-waiting-since"))
		return { code: 0, out: `${o.waitSince ?? ""}\n` };
	if (line.includes("build-commit"))
		return { code: 0, out: `${o.deployedRecord ?? ""}\n` };
	return { code: 0, out: `${o.seedRecord ?? ""}\n` };
}

/** The seed/record `cat` read and `printf` write execs; null for any other line. */
function recordExec(
	line: string,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult | null {
	// The canary-rollback record write: checked first, as its stop text is free text.
	if (line.endsWith("> /etc/ottr/canary-rollback")) {
		rec.calls.push(line);
		return { code: o.canaryRollbackWriteCode ?? 0, out: "" };
	}
	if (line.endsWith("-c rm -f /etc/ottr/canary-rollback")) {
		rec.calls.push(line);
		return { code: o.canaryRollbackRmCode ?? 0, out: "" };
	}
	if (line.includes("seed-failed")) {
		rec.calls.push(line);
		if (line.includes("cat "))
			return {
				code: rec.seedFailState.value === "" ? 1 : 0,
				out: `${rec.seedFailState.value}\n`,
			};
		if (line.includes("rm -f")) {
			rec.seedFailState.value = "";
			if (line.includes("seed-partial")) rec.seedPartialState.value = "";
			return { code: o.seedFailRmCode ?? 0, out: "" };
		}
		rec.seedFailRecords.push(line);
		const m = /printf %s '(.*)' > \/etc\/ottr\/seed-failed$/.exec(line);
		rec.seedFailState.value = m?.[1] ?? "";
		return { code: o.seedFailWriteCode ?? 0, out: "" };
	}
	if (
		line.includes("seed-commit") ||
		line.includes("seed-token-expires") ||
		line.includes("build-commit") ||
		line.includes("restart-waiting-since") ||
		line.includes("restart-wait")
	) {
		// The read is the `cat` exec, the write is the `printf` exec.
		rec.calls.push(line);
		if (line.includes("cat ")) return recordCat(line, o);
		const waitRecord = line.endsWith("> /etc/ottr/restart-wait");
		if (!waitRecord) rec.seedWrites.push(line);
		// The restart-wait record write ends at `> /etc/ottr/restart-wait`; the
		// wait clock's own write ends at `restart-waiting-since`, so the longer
		// path keeps it out of this capture.
		if (waitRecord) rec.restartWaits.push(line);
		return { code: 0, out: "" };
	}
	return null;
}

/** `ps --filter name=<regex>`: Docker's name filter, an unanchored regex against the name, with or without "/". */
function psFilterExec(
	line: string,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult {
	rec.calls.push(line);
	const re = new RegExp(line.split(" ")[2]?.slice(5) ?? "");
	const out = (o.containers ?? [])
		.filter((c) => re.test(c.name) || re.test(`/${c.name}`))
		.map((c) => `${c.image}\n`)
		.join("");
	return { code: 0, out };
}

/** `build <service>`: the scripted build exit; a sidecar build records its context tree. */
function buildExec(
	args: string[],
	extra: string | undefined,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult | null {
	if (!args.includes("build")) return null;
	// What the build ran with: the stamp the run left in this process env.
	rec.buildStamps.push(process.env.OTTR_VERSION);
	// What the sidecar's build context holds while the build runs.
	if (extra !== undefined) {
		const m = /context: (".*")/.exec(readFileSync(extra, "utf8"));
		const tree = JSON.parse(m?.[1] ?? '""') as string;
		rec.built.push({
			tree,
			files: readdirSync(tree)
				.filter((n) => n !== ".git")
				.sort(),
			dockerfile: readFileSync(join(tree, "Dockerfile.worker"), "utf8"),
		});
	}
	return {
		code:
			args.at(-1) === o.sidecar?.name
				? (o.sidecarBuild ?? 0)
				: args.at(-1) === "vm-runner"
					? (o.vmBuild ?? 0)
					: (o.build ?? 0),
		out: args.at(-1) === "vm-runner" && o.vmBuild ? "kvm build failed\n" : "",
	};
}

/** The dispatch of the comparison/descriptor queries; null when the line is none of them. */
function queryExec(
	args: string[],
	line: string,
	o: FakeOptions,
	rec: FakeRecord,
): ExecResult | null {
	if (args.includes("ps")) return psExec(args, o);
	if (args.includes("images")) return imagesExec(o);
	if (args.includes("--format")) return formatExec(o);
	if (args.includes("config")) return configExec(args, o);
	if (line.includes("ImageManifestDescriptor")) return manifestExec(o);
	if (args.includes("--platform"))
		return { code: 0, out: `${o.manifest?.built ?? ""}\n` };
	if (line.includes("Config.Image"))
		return { code: 0, out: `${o.alateInspect ?? ""}\n` };
	// The rollback target read: the image id the container (named like its service) runs.
	if (line.includes("{{.Image}}")) {
		const code = o.imageIdCodeBy?.[args.at(-1)!] ?? o.imageIdCode;
		return code
			? { code, out: "Error: No such object" }
			: { code: 0, out: `sha256:0ld-${args.at(-1)}\n` };
	}
	if (args[0] === "image" && args[1] === "tag") {
		// The shield tag: the recorded id keeps its image whole through a modeled
		// prune, so the rollback's later tag call finds it.
		if (args[3]?.startsWith("ottr-previous:")) {
			rec.prevTags.add(args[2]!);
			return o.prevTagCode
				? { code: o.prevTagCode, out: "Error: No such image" }
				: { code: 0, out: "" };
		}
		// The rollback's tag: a pruned image is gone unless the shield tag kept it.
		if (o.prevPruned && !rec.prevTags.has(args[2]!))
			return { code: 1, out: `Error: No such image: ${args[2]}` };
		return o.tagCode
			? { code: o.tagCode, out: "Error: No such image" }
			: { code: 0, out: "" };
	}
	if (args.includes("inspect")) return inspectExec(args, o);
	return null;
}

/** `compose ps`: the scripted daemon error, or the running services / a container id. */
function psExec(args: string[], o: FakeOptions): ExecResult {
	return o.psCode
		? { code: o.psCode, out: "Cannot connect to the Docker daemon" }
		: {
				code: 0,
				out: args.includes("--services")
					? `${o.running ?? "server"}\n`
					: args.at(-1) === "alate"
						? `${o.alatePs ?? ""}\n`
						: `${args.at(-1)}\n`,
			};
}

/** `compose images -q`: the comparison step's old image, or the scripted error. */
function imagesExec(o: FakeOptions): ExecResult {
	return o.imagesCode
		? { code: o.imagesCode, out: "no such service" }
		: { code: 0, out: "0ld\n" };
}

/** `config --format json`: the compose descriptor, with the sidecar service when scripted. */
function formatExec(o: FakeOptions): ExecResult {
	return {
		code: 0,
		out: JSON.stringify({
			services: {
				server: { build: { context: "." } },
				...(o.sidecar
					? {
							[o.sidecar.name]: {
								build: { context: o.sidecar.dir },
							},
						}
					: {}),
			},
		}),
	};
}

/** `config --images`: the local tag the compose file resolves the service to. */
function configExec(args: string[], o: FakeOptions): ExecResult {
	return {
		code: 0,
		out: `${args.at(-1) === o.sidecar?.name ? `${o.sidecar?.name}:local` : "ottr-worker:local"}\n`,
	};
}

/** The manifest descriptor of the running server image: the scripted one, or the classic store's null. */
function manifestExec(o: FakeOptions): ExecResult {
	return {
		code: 0,
		out: o.manifest
			? `${JSON.stringify({
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					digest: o.manifest.runs,
					platform: o.manifest.platform ?? {
						architecture: "amd64",
						os: "linux",
					},
				})}\n`
			: "null\n",
	};
}

/** `image inspect`: the id differs from the running one only when a build produced a new image. */
function inspectExec(args: string[], o: FakeOptions): ExecResult {
	const fresh = o.newImage ? "sha256:new\n" : "sha256:0ld\n";
	return {
		code: 0,
		out:
			args.at(-1) === `${o.sidecar?.name}:local` && o.sidecarNewImage
				? "sha256:new\n"
				: fresh,
	};
}

/** The healthz probe: the scripted exit codes in call order, or the board's ok. */
function healthExec(a: PollAnswers, n: PollCounters): ExecResult {
	const code = a.healths[Math.min(n.health++, a.healths.length - 1)] ?? 0;
	return code ? { code, out: "HTTP 500\n" } : { code: 0, out: '{"ok":true}\n' };
}

/** The wait-turns read: the card ids, or the board's HTTP status on a scripted failure. */
function waitTurnsExec(o: FakeOptions): ExecResult {
	// A failed read prints the board's HTTP status and exits 1, like the other scripts.
	if (o.waitTurns === "!fail") return { code: 1, out: "HTTP 500\n" };
	return { code: 0, out: `${o.waitTurns ?? ""}\n` };
}

/** GET /api/drain: the scripted answers in call order; no script at all is the 404 fallback. */
function getsExec(a: PollAnswers, n: PollCounters): ExecResult {
	// No answer at all is the mixed-version fallback: a board one version
	// older has no GET /api/drain, and the run keeps the whole-board flow.
	if (a.gets === undefined) return { code: 1, out: "HTTP 404\n" };
	const g = a.gets[Math.min(n.get++, a.gets.length - 1)] ?? "{}";
	// A deliberate failed read: the exec exits non-zero with HTTP text,
	// like a board whose GET /api/drain answered 500.
	if (g === "!fail") return { code: 1, out: "HTTP 500\n" };
	return { code: 0, out: `${g}\n` };
}

/** The hold's early end (DELETE /api/drain): the scripted exit codes in call order. */
function freesExec(a: PollAnswers, n: PollCounters): ExecResult {
	const code = a.frees[Math.min(n.free++, a.frees.length - 1)] ?? 0;
	return code ? { code, out: "HTTP 404\n" } : { code: 0, out: "" };
}

/** The hold itself (POST /api/drain): the scripted exit codes in call order; a renewal
 *  of `refuseRenew` (its hold POST after the first) exits 1. */
function holdsExec(
	line: string,
	o: FakeOptions,
	a: PollAnswers,
	n: PollCounters,
): ExecResult {
	const code = a.holds[Math.min(n.hold++, a.holds.length - 1)] ?? 0;
	const runner = /\\"runner\\":\\"([^\\"]*)\\"/.exec(line)?.[1];
	if (runner !== undefined) {
		const renewal = n.held.has(runner);
		n.held.add(runner);
		if (renewal && runner === o.refuseRenew)
			return { code: 1, out: "HTTP 409\n" };
	}
	return code ? { code, out: "HTTP 404\n" } : { code: 0, out: "" };
}

/** The worker /detach exec: the scripted exit codes in call order. */
function detachExec(a: PollAnswers, n: PollCounters): ExecResult {
	const code = a.detaches[Math.min(n.detach++, a.detaches.length - 1)] ?? 0;
	// A failed detach prints the worker's HTTP status, like the other scripts.
	return code ? { code, out: "HTTP 404\n" } : { code: 0, out: "" };
}

/** The worker GET /detached answers in call order; "!fail" is a scripted failure. */
function dlistExec(a: PollAnswers, n: PollCounters): ExecResult {
	const b = a.dlists?.[Math.min(n.dlist++, a.dlists.length - 1)] ?? "[]";
	// A failed read prints the worker's HTTP status and exits 1, like
	// the other scripts; "!bad" is an answer no JSON parser takes.
	if (b === "!fail") return { code: 1, out: "HTTP 500\n" };
	return { code: 0, out: `${b}\n` };
}

/** A finished canary report as GET /api/canary serves it: a pass, or a `store` fault on
 *  worker-a. Since OTTR-1411 each report names its run; the default here is the run the
 *  fake POST starts. */
function canaryDone(ok: boolean, runId = "run-1"): string {
	return JSON.stringify({
		running: false,
		last: {
			runId,
			source: "roll",
			startedAt: 1,
			finishedAt: 2,
			ok,
			results: [
				ok
					? {
							project: "ottr",
							worker: "worker-a",
							ok,
							step: null,
							error: null,
							ms: 1,
						}
					: {
							project: "ottr",
							worker: "worker-a",
							ok,
							step: "store",
							error: "unable to open database file",
							ms: 1,
						},
			],
		},
	});
}

/** The canary POST (its printed HTTP status) and the GET /api/canary poll answers. */
function canaryExec(
	f: DockerFlags,
	o: FakeOptions,
	n: PollCounters,
): ExecResult | null {
	const outcome = o.canary ?? "pass";
	if (f.canary) {
		if (outcome === "!fail")
			return { code: 1, out: "TypeError: fetch failed\n" };
		// The real POST answer prints the status and the JSON body on one line;
		// a scripted failure status prints bare, like the old boards did.
		const status = typeof outcome === "number" ? outcome : 202;
		const body =
			status === 202
				? JSON.stringify({ started: true, runId: o.canaryRunId ?? "run-1" })
				: "";
		return { code: 0, out: `${status}${body === "" ? "" : ` ${body}`}\n` };
	}
	if (!f.canaryGet) return null;
	const gets = o.canaryGets ?? [
		canaryDone(
			outcome !== "fail",
			o.canaryReportRunId ?? o.canaryRunId ?? "run-1",
		),
	];
	const b = gets[Math.min(n.canaryGet++, gets.length - 1)]!;
	return b === "!fail"
		? { code: 1, out: "HTTP 500\n" }
		: { code: 0, out: `${b}\n` };
}

/** The poll-style exec answers, in the drain flow's order; null when the line is none of them. */
function pollExec(
	line: string,
	f: DockerFlags,
	a: PollAnswers,
	o: FakeOptions,
	n: PollCounters,
	rec: FakeRecord,
): ExecResult | null {
	if (f.health) return healthExec(a, n);
	if (f.wt) return waitTurnsExec(o);
	// The updater's first drain read is the ciRed gate (scripts/update-image.ts
	// ciRedGate): it answers from its own knob and leaves the roll's gets sequence
	// alone. Default: a board without the ciRed field. A scripted "!fail" and a
	// fixture without a running server both answer nonzero, like the real compose
	// exec (findings 40 and 41).
	if (f.get && !n.ciRedDone) {
		n.ciRedDone = true;
		rec.ciRedReads.push(line);
		if (o.ciRedGet === "!fail") return { code: 1, out: "HTTP 500\n" };
		if (!(o.running ?? "server").includes("server"))
			return { code: 1, out: "no such service\n" };
		return { code: 0, out: `${o.ciRedGet ?? "{}"}\n` };
	}
	if (f.get) return getsExec(a, n);
	if (f.free) return freesExec(a, n);
	if (f.drain) return holdsExec(line, o, a, n);
	if (f.detach) return detachExec(a, n);
	if (f.dlist) return dlistExec(a, n);
	return canaryExec(f, o, n);
}

/** `compose restart server`: the scripted seed-only restart failure. */
function restartExec(o: FakeOptions): ExecResult {
	return o.restart
		? { code: o.restart, out: o.restartOut ?? "" }
		: { code: 0, out: "" };
}

/** `up -d --no-deps --wait <service>`: the per-service script, or the generic/sidecar exit. */
function upExec(args: string[], o: FakeOptions, n: PollCounters): ExecResult {
	const svc = args.at(-1)!;
	const by = o.upBy?.[svc];
	if (by) {
		const nth = n.ups.get(svc) ?? 0;
		n.ups.set(svc, nth + 1);
		const codes = typeof by.code === "number" ? [by.code] : (by.code ?? [0]);
		const code = codes[Math.min(nth, codes.length - 1)] ?? 0;
		return {
			code,
			out: by.out ?? (code ? `container ${svc} is unhealthy` : ""),
		};
	}
	return args.at(-1) === o.sidecar?.name
		? {
				code: o.sidecarUp ?? 0,
				out: o.sidecarUp ? "container sidecar exited (1)" : "",
			}
		: { code: o.up ?? 0, out: o.upOut ?? "" };
}

/** The answers after the line is recorded: build, queries, polls, restart, exec, up. */
function postExec(
	args: string[],
	line: string,
	extra: string | undefined,
	o: FakeOptions,
	a: PollAnswers,
	n: PollCounters,
	rec: FakeRecord,
): ExecResult {
	const built = buildExec(args, extra, o, rec);
	if (built !== null) return built;
	const query = queryExec(args, line, o, rec);
	if (query !== null) return query;
	const poll = pollExec(line, dockerFlags(line), a, o, n, rec);
	if (poll !== null) return poll;
	if (args.includes("restart")) return restartExec(o);
	if (args.includes("exec"))
		return {
			code: 0,
			out: a.turns[Math.min(n.counted++, a.turns.length - 1)] ?? "0",
		};
	if (args.includes("up")) return upExec(args, o, n);
	return { code: 0, out: "" };
}

/** The fake clock's start. */
const CLOCK0 = Date.UTC(2026, 9, 16);

/** Fake docker; `calls` records each call with the exec'd script shortened to <count>, <hold> or <free>. */
function fakes(o: FakeOptions = {}): FakeRun {
	const calls: string[] = [];
	const drains: string[] = [];
	const seedRuns: string[] = [];
	const seedImages: (string | undefined)[] = [];
	const seedWrites: string[] = [];
	/** The restart-wait record writes (`printf %s '<json>' > /etc/ottr/restart-wait`), in order. */
	const restartWaits: string[] = [];
	const seedFailRecords: string[] = [];
	const seedFailState = { value: o.seedFailRecord ?? "" };
	const seedPartialRecords: string[] = [];
	const seedPartialState = { value: o.seedPartialRecord ?? "" };
	const buildStamps: (string | undefined)[] = [];
	const prevTags = new Set<string>();
	const logs: string[] = [];
	const waits: number[] = [];
	const built: FakeRun["built"] = [];
	const turns = typeof o.turns === "string" ? [o.turns] : (o.turns ?? ["0"]);
	const holds = typeof o.hold === "number" ? [o.hold] : (o.hold ?? [0]);
	const healths = typeof o.health === "number" ? [o.health] : (o.health ?? [0]);
	const frees = typeof o.free === "number" ? [o.free] : (o.free ?? [0]);
	const detaches =
		typeof o.detach === "number" ? [o.detach] : (o.detach ?? [0]);
	const answers: PollAnswers = {
		turns,
		holds,
		healths,
		frees,
		detaches,
		dlists: o.detachedList,
		gets: o.gets,
	};
	const rec: FakeRecord = {
		calls,
		seedRuns,
		seedImages,
		seedWrites,
		restartWaits,
		seedFailRecords,
		seedFailState,
		seedPartialRecords,
		seedPartialState,
		buildStamps,
		built,
		prevTags,
		keepTags: [],
		keepRmis: [],
		ciRedReads: [],
	};
	const n: PollCounters = {
		counted: 0,
		hold: 0,
		get: 0,
		health: 0,
		free: 0,
		detach: 0,
		dlist: 0,
		canaryGet: 0,
		ciRedDone: false,
		held: new Set(),
		ups: new Map(),
	};
	// A real epoch, not 0: the hold limit must measure the time since the hold, not the clock.
	let clock = CLOCK0;
	const deps: Deps = {
		docker: async (...raw) => {
			// The sidecar build's extra compose file gets a fresh temp name each run,
			// and the per-run results file a fresh name per seed; both normalize to a
			// stable token, so the exact-string assertions survive. The stale-result
			// sequence opts out: it must tell the two runs' paths apart.
			const extra = raw.find((a) => /ottr-deploy-.*\.yml$/.test(a));
			const args = raw.map((a) =>
				a === extra
					? "<tree>.yml"
					: o.rawSeedPaths === true
						? a
						: a.replaceAll(
								/\/etc\/ottr\/seed-results-\d+-\d+\.json/g,
								"<results>",
							),
			);
			const line = args.join(" ");
			const flags = dockerFlags(line);
			if (flags.drain) drains.push(line);
			if (args.includes("board-seed")) {
				// The install run itself has no --entrypoint; the results read and
				// the partial-record write ride the one-off sh.
				if (args.includes("--entrypoint")) return seedOneOffExec(line, o, rec);
				return boardSeedExec(line, o, rec);
			}
			const record = recordExec(line, o, rec);
			if (record !== null) return record;
			if (line.startsWith("ps --filter name="))
				return psFilterExec(line, o, rec);
			// The CI gate's gh ask: the scripted answers, in ask order (the last one
			// repeats); a failing ask answers with `ciError`.
			// The daemon-wide keep pass before the prune.
			if (line === PS_DAEMON) {
				calls.push(line);
				if (o.keepFail === "ps")
					return { code: 1, out: "Cannot connect to the Docker daemon" };
				return {
					code: 0,
					out: Object.keys(o.daemonContainers ?? {})
						.map((c) => `${c}\n`)
						.join(""),
				};
			}
			// The keep pass's per-container image read. The roll's own `inspect -f
			// {{.Image}} <service>` (the shield tag's read) must pass through, so this
			// branch answers only containers the daemonContainers knob names.
			if (
				line.startsWith("inspect -f {{.Image}} ") &&
				line.slice("inspect -f {{.Image}} ".length).trim() in
					(o.daemonContainers ?? {})
			) {
				calls.push(line);
				const container = line.slice("inspect -f {{.Image}} ".length).trim();
				if (o.keepFail === "inspect")
					return { code: 1, out: "No such object: container" };
				return { code: 0, out: `${o.daemonContainers?.[container] ?? ""}\n` };
			}
			if (
				line.startsWith("image tag sha256:") &&
				line.includes(" ottr-keep:")
			) {
				calls.push(line);
				const id = line
					.replace(/^image tag sha256:/, "")
					.replace(/ ottr-keep:.*$/s, "");
				// The host case: the daemon already lost the image; its keep tag
				// fails with No such image and the roll goes on.
				if (o.lostImages?.includes(id))
					return {
						code: 1,
						out: `Error response from daemon: No such image: sha256:${id}`,
					};
				if (o.keepFail === "tag")
					return { code: 1, out: "Error response from daemon: tag failed" };
				// Only a successful tag counts as kept.
				rec.keepTags.push(line);
				return { code: 0, out: "" };
			}
			if (line.startsWith("images ottr-keep ")) {
				calls.push(line);
				if (o.keepFail === "images")
					return { code: 1, out: "Cannot connect to the Docker daemon" };
				return { code: 0, out: o.keepListed ?? "" };
			}
			if (line.startsWith("image rmi ottr-keep:")) {
				calls.push(line);
				rec.keepRmis.push(line);
				return {
					code: o.keepRmiCode ?? 0,
					out: o.keepRmiCode ? "cannot remove" : `Untagged: ${line.slice(10)}`,
				};
			}
			calls.push(line.replace(/ -e .*/s, execTag(flags)));
			return postExec(args, line, extra, o, answers, n, rec);
		},
		log: (line) => logs.push(line),
		// The harness default never reaches the network: an injected githubApi replaces it.
		githubApi: async () => {
			throw new Error("githubApi not faked");
		},
		wait: async (ms) => {
			clock += ms;
			waits.push(ms);
			o.onWait?.();
		},
		now: () => clock,
	};
	return {
		deps,
		calls,
		drains,
		logs,
		waits,
		built,
		buildStamps,
		seedRuns,
		seedImages,
		seedWrites,
		restartWaits,
		seedFailRecords,
		seedFailState,
		seedPartialRecords,
		seedPartialState,
		keepTags: rec.keepTags,
		keepRmis: rec.keepRmis,
		ciRedReads: rec.ciRedReads,
	};
}

const BUILD = "compose -f c.yml build server";
const COUNT = "compose -f c.yml exec -T server bun -e <count>";
const WAIT = "compose -f c.yml exec -T server bun -e <wait>";
const HOLD = "compose -f c.yml exec -T server bun -e <hold>";
const FREE = "compose -f c.yml exec -T server bun -e <free>";
const PS = "compose -f c.yml ps --services --status running";
const SERVER = "compose -f c.yml ps -q server";
const MANIFEST = "inspect -f {{json .ImageManifestDescriptor}} server";
const CONFIG = "compose -f c.yml config --images server";
const COMPARE = [
	SERVER,
	MANIFEST,
	"compose -f c.yml images -q server",
	CONFIG,
	"image inspect -f {{.Id}} ottr-worker:local",
];
const CFGJSON = "compose -f c.yml config --format json";
const CAT_SEEDFAIL =
	"compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-failed";
const RM_SEEDFAIL =
	"compose -f c.yml exec -T server sh -c rm -f /etc/ottr/seed-failed /etc/ottr/seed-partial";
/** The env flag with the per-run results path; the fake normalizes every run's
 *  `/etc/ottr/seed-results-<now>-<n>.json` to `<results>`, so the exact-string
 *  assertions survive the fresh path. */
const SEED_RESULTS_ENV = "-e ALATE_PROVISION_RESULTS=<results>";
/** The success-path cleanup one-off (no read happened, exit 0). */
const RESULTS_RM =
	"compose -f c.yml run --rm --no-deps --entrypoint sh board-seed -c rm -f <results> <results>.rules.json <results>.external-rules.json";
/** The main results read; its exec also removes all three files after the cat. */
const RESULTS_READ =
	"compose -f c.yml run --rm --no-deps --entrypoint sh board-seed -c cat <results>; rc=$?; rm -f <results> <results>.rules.json <results>.external-rules.json; exit $rc";
/** The external rules sync's own results read (the entrypoint's flat rules sync wrote it). */
const RESULTS_RULES_READ =
	"compose -f c.yml run --rm --no-deps --entrypoint sh board-seed -c cat <results>.external-rules.json; exit $rc";
/** The board-seed entrypoint's compound command as the compose file holds it: the
 *  single-quoted YAML scalar stripped (outer quotes off, '' back to '), compose's
 *  $$ escaping left in place for the text assertions. */
function entrypointRaw(): string {
	const compose = readFileSync(
		join(import.meta.dir, "..", "docker-compose.yml"),
		"utf8",
	);
	const block = compose.slice(
		compose.indexOf("board-seed:"),
		compose.indexOf("home-repair:"),
	);
	const line = /^\s+- ('?node install-user\.mjs .+)$/m.exec(block)?.[1] ?? "";
	return line.startsWith("'") && line.endsWith("'")
		? line.slice(1, -1).replaceAll("''", "'")
		: line;
}
const SEEDFAIL_WRITE = (record: {
	since: number;
	commit: string;
	text: string;
}) =>
	`compose -f c.yml exec -T server sh -c printf %s '${JSON.stringify(record)}' > /etc/ottr/seed-failed`;
/** The JSON payload of the n-th seed-failed record write, parsed. */
function seedFailRecordOf(
	f: FakeRun,
	n = 0,
): { since: number; commit: string; text: string } {
	const m = /printf %s '(.*)' > \/etc\/ottr\/seed-failed$/.exec(
		f.seedFailRecords[n] ?? "",
	);
	expect(m).toBeTruthy();
	return JSON.parse(m![1]!);
}
/** The JSON payload of the n-th seed-partial record write, parsed. */
function seedPartialRecordOf(
	f: FakeRun,
	n = 0,
): {
	commit: string;
	since: number;
	count: number;
	items: { name: string; rule: string }[];
} {
	const m = /printf %s '(.*)' > \/etc\/ottr\/seed-partial$/.exec(
		f.seedPartialRecords[n] ?? "",
	);
	expect(m).toBeTruthy();
	return JSON.parse(m![1]!);
}
const SIDE_BUILD = "compose -f c.yml -f <tree>.yml build sidecar";
const SIDE_UP = "compose -f c.yml up -d --no-deps --wait sidecar";
/** Exactly one sidecar build, from origin/main after the 2.0.0 bump. */
const BUILT_BUMP = [
	expect.objectContaining({
		dockerfile: expect.stringContaining("ARG OMP_VERSION=2.0.0"),
	}),
];
const SIDE_COMPARE = [
	"compose -f c.yml ps -q sidecar",
	"inspect -f {{json .ImageManifestDescriptor}} sidecar",
	"compose -f c.yml images -q sidecar",
	"compose -f c.yml config --images sidecar",
	"image inspect -f {{.Id}} sidecar:local",
];
const UP = "compose -f c.yml up -d --wait";
const PRUNE = "image prune --force --filter label=ottr.image=worker";
/** The daemon-wide keep pass before the prune (docs/specs/image-proof-roll.md):
 *  every container's image gets a keep tag, unused keep tags go, then the prune. */
const PS_DAEMON = "ps -a --format {{.ID}}";
const LS_KEEP =
	"images ottr-keep --no-trunc --format {{.ID}} {{.Repository}}:{{.Tag}}";
const KEEP_PASS = [PS_DAEMON, LS_KEEP];
const TAG_KEEP = (id: string) => `image tag sha256:${id} ottr-keep:${id}`;
const RMI_KEEP = (id: string) => `image rmi ottr-keep:${id}`;
/** GET /api/drain bodies the ciRed gate's first read answers. */
const CI_RED_BODY = (text: string) =>
	JSON.stringify({ ciRed: text, preparing: 0, runners: [] });
/** The deploy record a settled run writes before the prune: the server's commit, and the wait clock reset. */
const DEPLOYED = (main: string) =>
	`compose -f c.yml exec -T server sh -c printf %s '${must(main, "log", "-1", "--format=%h")}' > /etc/ottr/build-commit && rm -f /etc/ottr/restart-waiting-since /etc/ottr/restart-wait`;
/** The wait report's execs, as the fake records them. */
const CAT_BUILD =
	"compose -f c.yml exec -T server sh -c cat /etc/ottr/build-commit";
const CAT_WAIT =
	"compose -f c.yml exec -T server sh -c cat /etc/ottr/restart-waiting-since";
const WAIT_WRITE = (at: number) =>
	`compose -f c.yml exec -T server sh -c printf %s '${at}' > /etc/ottr/restart-waiting-since`;
/** Any restart-wait record write, whatever its JSON payload. */
const WAIT_RECORD_ANY = expect.stringMatching(
	/printf %s '[^']*' > \/etc\/ottr\/restart-wait$/,
);
/** The JSON payload of the restart-wait record write, parsed. */
function waitRecord(
	f: FakeRun,
	n = 0,
): {
	commit: string;
	since: number;
	commits: number;
	turns: string[];
	command?: string;
} {
	const m = /printf %s '(.*)' > \/etc\/ottr\/restart-wait$/.exec(
		f.restartWaits[n] ?? "",
	);
	expect(m).toBeTruthy();
	return JSON.parse(m![1]!);
}
const GET = "compose -f c.yml exec -T server bun -e <get>";
const HEALTH = "compose -f c.yml exec -T server bun -e <health>";
const RUNNING3 = "server\nworker-a\nworker-b";
const UP_SVC = (s: string) => `compose -f c.yml up -d --no-deps --wait ${s}`;
const RESTART = "compose -f c.yml restart server";
const DETACH_SVC = (s: string) =>
	`compose -f c.yml exec -T ${s} bun -e <detach>`;
const DETACHED_SVC = (s: string) =>
	`compose -f c.yml exec -T ${s} bun -e <detached>`;
/** A GET /api/drain answer like st(), but with a `local` turn count. */
const stl = (a: number, b: number, local: number) =>
	JSON.stringify({
		drainUntil: null,
		drainCommits: null,
		preparing: 0,
		runners: [
			{ id: "worker-a", url: "http://worker-a:8787", until: null, turns: a },
			{ id: "worker-b", url: "http://worker-b:8787", until: null, turns: b },
			{ id: "local", url: null, until: null, turns: local },
		],
	});
const COMPARE_SVC = (s: string) => [
	`compose -f c.yml ps -q ${s}`,
	`inspect -f {{json .ImageManifestDescriptor}} ${s}`,
	`compose -f c.yml images -q ${s}`,
	`compose -f c.yml config --images ${s}`,
	`image inspect -f {{.Id}} ottr-worker:local`,
];
/** The rollback target read before a worker recreates: its container, then that container's image id. */
const IMAGE_ID_SVC = (s: string) => [
	`compose -f c.yml ps -q ${s}`,
	`inspect -f {{.Image}} ${s}`,
];
/** The shield tag right after that read: it keeps the previous image alive through the
 *  canary window (docs/specs/post-roll-canary.md). */
const TAG_PREVIOUS_SVC = (s: string) =>
	`image tag sha256:0ld-${s} ottr-previous:${s}`;
/** The release of that tag once the canary ended (pass, skip, or a completed rollback). */
const RMI_PREVIOUS_SVC = (s: string) => `image rmi --force ottr-previous:${s}`;
/** The canary POST and one GET /api/canary poll, both inside the server. */
const CANARY = "compose -f c.yml exec -T server bun -e <canary>";
const CANARY_GET = "compose -f c.yml exec -T server bun -e <canary-get>";
/** A failed canary's rollback of one worker: its image name, the tag of its saved id, the recreate. */
const ROLLBACK_SVC = (s: string): [string, string, string] => [
	`compose -f c.yml config --images ${s}`,
	`image tag sha256:0ld-${s} ottr-worker:local`,
	UP_SVC(s),
];
/** The canary-rollback record write: the rollback's state and why, stamped with the fake
 *  clock at the write (`since`). */
const ROLLBACK_RECORD = (
	since: number,
	state: "running" | "done" | "failed",
	why: string,
	text = "",
) =>
	`compose -f c.yml exec -T server sh -c printf %s '${JSON.stringify({ since, state, why, text })}' > /etc/ottr/canary-rollback`;
/** A passed canary's removal of an earlier rollback record. */
const RM_ROLLBACK =
	"compose -f c.yml exec -T server sh -c rm -f /etc/ottr/canary-rollback";
/** The fake clock after the run: its start plus every wait. A rollback with no waits of
 *  its own stamps its records with it. */
const clockAfter = (f: FakeRun) =>
	f.waits.reduce((sum, ms) => sum + ms, CLOCK0);
/** A GET /api/drain answer: worker-a and worker-b turn counts, `preparing` total. */
const st = (a: number, b: number, preparing = 0) =>
	JSON.stringify({
		drainUntil: null,
		drainCommits: null,
		preparing,
		runners: [
			{ id: "worker-a", url: "http://worker-a:8787", until: null, turns: a },
			{ id: "worker-b", url: "http://worker-b:8787", until: null, turns: b },
			{ id: "local", url: null, until: null, turns: 0 },
		],
	});
/** A runner list that names only worker-b (worker-a is no runner on the board). */
function onlyB(): string {
	return JSON.stringify({
		drainUntil: null,
		drainCommits: null,
		preparing: 0,
		runners: [
			{ id: "worker-b", url: "http://worker-b:8787", until: null, turns: 0 },
		],
	});
}

/** The JSON body of the n-th POST to /api/drain, parsed out of the bun -e code. */
function postBody(f: FakeRun, n: number): unknown {
	const posts = f.drains.filter((l) => l.includes("'POST'"));
	const m = /body: (".*?") \}\);/.exec(posts[n] ?? "");
	expect(m).toBeTruthy();
	return JSON.parse(JSON.parse(m![1]!));
}

/** What fakes hands back: the fake docker dep plus everything the tests assert on. */
interface FakeRun {
	deps: Deps;
	calls: string[];
	drains: string[];
	logs: string[];
	waits: number[];
	/** The sidecar build contexts: the tree, its files (no .git), its Dockerfile.worker. */
	built: { tree: string; files: string[]; dockerfile: string }[];
	/** The OTTR_VERSION each compose build ran with, in order. */
	buildStamps: (string | undefined)[];
	/** The board-seed run call lines, in order. */
	seedRuns: string[];
	/** The ALATE_IMAGE each board-seed run saw, in order. */
	seedImages: (string | undefined)[];
	/** The record writes (`printf %s <sha> > /etc/ottr/seed-commit`), in order. */
	seedWrites: string[];
	/** The seed-failed record writes (`printf %s '<json>' > /etc/ottr/seed-failed`), in order. */
	seedFailRecords: string[];
	/** The stored seed-failed record: the `cat` answers it, a write sets it, the rm clears it. */
	seedFailState: { value: string };
	/** The seed-partial record writes (`printf %s '<json>' > /etc/ottr/seed-partial`), in order. */
	seedPartialRecords: string[];
	/** The stored seed-partial record: a write sets it, the rm clears it. */
	seedPartialState: { value: string };
	/** The restart-wait record writes (`printf %s '<json>' > /etc/ottr/restart-wait`), in order. */
	restartWaits: string[];
	/** The keep pass's tags (`image tag sha256:<id> ottr-keep:<id>`), in order. */
	keepTags: string[];
	/** The unused keep tags' removals (`image rmi ottr-keep:<id>`), in order. */
	keepRmis: string[];
	/** The ciRed gate's drain reads (bun -e GET /api/drain), in order. */
	ciRedReads: string[];
}

/** The JSON body of the first hold's POST, parsed out of the embedded bun -e code. */
function drainBody(f: FakeRun): unknown {
	const hold = f.drains.find((l) => l.includes("body: "));
	const m = /body: (".*?") \}\);/.exec(hold ?? "");
	expect(m).toBeTruthy();
	return JSON.parse(JSON.parse(m![1]!));
}

describe("updateImage", () => {
	test("CI's bump holds new turns, reaches the stack once the running ones finish, and the host pushes nothing", async () => {
		const { origin, main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["2", "1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(must(main, "rev-parse", "HEAD")).toBe(
			must(origin, "rev-parse", "main"),
		);
		// The hold comes before the first count, so no turn starts between the last count and up;
		// each poll renews it.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.at(-1)).toEndWith("with omp 1.1.0");
		expect(must(origin, "log", "--format=%s", "main")).toBe(
			"chore: bump omp to 1.1.0\na",
		);
	}, 60_000);

	test("a commit that lands in the checkout during the hold does not rename the success line", async () => {
		const { main } = checkout();
		let built = "";
		const f = fakes({
			newImage: true,
			turns: ["1", "0"],
			// The hold can last an hour, and main can move in the host checkout meanwhile:
			// the success line must still name the commit and pin the image was built from.
			onWait: () => {
				built = must(main, "rev-parse", "HEAD");
				writeFileSync(join(main, "Dockerfile.worker"), dockerfile("2.0.0"));
				must(main, "commit", "-q", "-am", "chore: bump omp to 2.0.0");
			},
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const short = must(main, "log", "-1", "--format=%h", built);
		expect(f.logs.at(-1)).toEndWith(
			`the stack runs main at ${short} with omp 1.0.0`,
		);
	}, 60_000);

	test("a current image holds no turns, and its restart waits for an idle hour", async () => {
		const { main } = checkout();
		const f = fakes({ turns: "2" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16)),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain(
			"2 turns run: the restart waits for a later run",
		);
	}, 60_000);

	test("a rebuild that keeps the server's platform manifest holds no turns, though its image id is new", async () => {
		const { main } = checkout();
		const f = fakes({
			newImage: true,
			manifest: { runs: "sha256:m1", built: "sha256:m1" },
			turns: "2",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			SERVER,
			MANIFEST,
			CONFIG,
			"image inspect --platform linux/amd64 -f {{.Id}} ottr-worker:local",
			COUNT,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16)),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain(
			"2 turns run: the restart waits for a later run",
		);
	}, 60_000);

	test("a new platform manifest holds new turns until the restart", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			manifest: {
				runs: "sha256:m1",
				built: "sha256:m2",
				platform: { os: "linux", architecture: "arm64", variant: "v8" },
			},
			turns: ["1", "0"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			SERVER,
			MANIFEST,
			CONFIG,
			"image inspect --platform linux/arm64/v8 -f {{.Id}} ottr-worker:local",
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a hold waits past the old 40-minute window and restarts once the last turn ends", async () => {
		const { main } = checkout();
		// 81 counts was the old cap: that run ended with the hold still on an idle board.
		const f = fakes({
			newImage: true,
			turns: [...Array<string>(81).fill("1"), "0"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.waits).toHaveLength(81);
		expect(f.calls.slice(-4)).toEqual([DEPLOYED(main), ...KEEP_PASS, PRUNE]);
		expect(f.logs.join("\n")).not.toContain("waits for a later run");
	}, 60_000);

	test("a hold that reaches 1 h ends, so the queue moves, and the restart waits for a later run", async () => {
		const { main } = checkout();
		const f = fakes({ newImage: true, turns: "2" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// 120 polls of 30 s fill the hour; one more would end past it.
		expect(f.waits).toHaveLength(120);
		// The deferred restart ends the run with its wait report.
		expect(f.calls.slice(-5)).toEqual([
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 60 * 60_000),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.calls).not.toContain(UP);
		expect(f.logs.join("\n")).toContain(
			"2 turns run after 60 min of hold: the hold ends, and the restart waits for a later run",
		);
	}, 60_000);

	test("a board that cannot end the hold early leaves it to lapse", async () => {
		const { main } = checkout();
		const f = fakes({ newImage: true, turns: "1", free: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls.slice(-6)).toEqual([
			FREE,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 60 * 60_000),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain(
			"1 turns run after 60 min of hold, and the board cannot end the hold (HTTP 404): it lapses 30 min after the last renewal",
		);
	}, 60_000);

	test("a renewal the board refuses ends the wait, and the restart waits for a later run", async () => {
		const { main } = checkout();
		const f = fakes({ newImage: true, hold: [0, 1], turns: "1" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 30_000),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		const log = f.logs.join("\n");
		expect(log).toContain("the board cannot hold new turns: HTTP 404");
		expect(log).toContain("1 turns run: the restart waits for a later run");
	}, 60_000);

	test("a board older than the hold keeps the restart for an idle hour", async () => {
		const { main } = checkout();
		const f = fakes({ newImage: true, hold: 1, turns: "2" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16)),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		const log = f.logs.join("\n");
		expect(log).toContain("the board cannot hold new turns: HTTP 404");
		expect(log).toContain("2 turns run: the restart waits for a later run");
	}, 60_000);

	test("an image comparison that fails stops before any hold or restart", async () => {
		const { main } = checkout();
		const f = fakes({ imagesCode: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// The runner probe runs first; no board answers it (404), so the legacy flow
		// compares the server and stops before any hold or restart.
		expect(f.calls).toEqual([PS, BUILD, GET, CFGJSON, GET, ...COMPARE]);
		expect(f.logs.join("\n")).toContain("cannot be compared with the build");
	}, 60_000);

	test("a failed build keeps the running containers", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ build: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([PS, BUILD]);
	}, 60_000);

	test("work someone left in the checkout stops the run before any build", async () => {
		const { origin, main, ci } = checkout();
		bump(ci, "1.1.0");
		const run = async () => {
			const f = fakes();
			expect(await updateImage(main, [], f.deps)).toBe(1);
			expect(f.calls).toEqual([]);
			return f.logs.join("\n");
		};
		writeFileSync(join(main, "notes.txt"), "draft");
		expect(await run()).toContain("uncommitted changes");
		rmSync(join(main, "notes.txt"));
		must(main, "commit", "-q", "--allow-empty", "-m", "unpushed");
		expect(await run()).toContain("commits that origin/main lacks");
		must(main, "switch", "-q", "-c", "feature");
		expect(await run()).toContain("not on main");
		expect(readFileSync(join(main, "Dockerfile.worker"), "utf8")).toContain(
			"OMP_VERSION=1.0.0",
		);
		expect(must(origin, "log", "--format=%s", "main")).toBe(
			"chore: bump omp to 1.1.0\na",
		);
	}, 60_000);

	test("a turn count it cannot read never restarts the stack", async () => {
		const { main } = checkout();
		const f = fakes({ turns: "" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([PS, BUILD, GET, CFGJSON, GET, ...COMPARE, COUNT]);
	}, 60_000);

	test("a compose warning ahead of a two-digit count still holds the restart", async () => {
		const { main } = checkout();
		// The real docker dep puts stderr first: compose warnings, then the count and its newline.
		const f = fakes({
			turns:
				"WARN[0000] Found orphan containers ([ottr-old-1]) for this project.\n10\n",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16)),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain("10 turns run");
	}, 60_000);

	test("no running board deploys without counting turns", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ running: "" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain("no running board");
	}, 60_000);

	test("a failed up --wait never logs success", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ up: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
		]);
		expect(f.logs.join("\n")).toContain("up --wait failed");
		expect(f.logs.join("\n")).not.toContain("the stack runs main");
	}, 60_000);

	test("a failed ps stops the run instead of reading its error as a running board", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ psCode: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([PS]);
		expect(f.logs.join("\n")).toContain("docker compose ps failed");
	}, 60_000);

	test("the hold carries the new commits' subjects, sent once and reused per renewal", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(drainBody(f)).toEqual({ commits: ["chore: bump omp to 1.1.0"] });
		// The list is computed once: both renewals embed the same body.
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts[1]).toBe(posts[0]);
	}, 60_000);

	test("no new commits sends an empty list, and the hold still works", async () => {
		const { main } = checkout();
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(drainBody(f)).toEqual({ commits: [] });
		expect(f.calls).toContain(HOLD);
	}, 60_000);

	test("a huge commit list is capped at 50 subjects", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		for (let i = 0; i < 55; i++) {
			writeFileSync(join(ci, `f${i}.txt`), `${i}`);
			must(ci, "add", ".");
			must(ci, "commit", "-q", "-m", `c${i}`);
		}
		must(ci, "push", "-q", "origin", "HEAD:main");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const body = drainBody(f) as { commits: string[] };
		expect(body.commits).toHaveLength(50);
		expect(body.commits[0]).toBe("c54");
		// The cap keeps the 50 newest: c5 is the last kept subject, the bump commit below it is not.
		expect(body.commits.at(-1)).toBe("c5");
		expect(body.commits).not.toContain("chore: bump omp to 1.1.0");
	}, 60_000);

	test("a failed pre-merge rev-parse still deploys, with no commits sent", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// stdout carries a valid sha (the pre-merge HEAD): a failed read must ignore it.
		const stale = must(main, "rev-parse", "HEAD");
		const broken = {
			...realWorktree,
			git: (args: string[], cwd: string, timeoutMs?: number) =>
				args[0] === "rev-parse" && args[1] === "HEAD"
					? Promise.resolve({ code: 1, stdout: `${stale}\n`, stderr: "fatal" })
					: realGit(args, cwd, timeoutMs),
		};
		mock.module("../src/worktree.ts", () => broken);
		try {
			const f = fakes({ newImage: true, turns: ["1", "0"] });
			expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
			expect(drainBody(f)).toEqual({ commits: [] });
			expect(f.calls.slice(-4)).toEqual([DEPLOYED(main), ...KEEP_PASS, PRUNE]);
		} finally {
			mock.module("../src/worktree.ts", () => ({ ...realWorktree }));
		}
	}, 60_000);

	test("the hold script targets the board over loopback and fails closed", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const hold = f.drains.find((l) => l.includes("'POST'")) ?? "";
		// The board is reached on its own container port only, and a refused hold must
		// end the wait instead of idling the board until the hold lapses.
		expect(hold).toContain("'http://127.0.0.1:' + process.env.PORT");
		expect(hold).toContain("process.exit(1)");
		expect(hold).toContain("'content-type': 'application/json'");
	}, 60_000);

	test("a subject longer than 200 characters is capped", async () => {
		const { main, ci } = checkout();
		const long = `c: ${"x".repeat(250)}`;
		writeFileSync(join(ci, "long.txt"), "long");
		must(ci, "add", ".");
		must(ci, "commit", "-q", "-m", long);
		must(ci, "push", "-q", "origin", "HEAD:main");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const body = drainBody(f) as { commits: string[] };
		expect(body.commits).toEqual([long.slice(0, 200)]);
	}, 60_000);

	test("a new commit in another checkout builds there from origin/main and restarts its service", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const head = must(side.origin, "rev-parse", "main");
		expect(must(side.main, "rev-parse", "HEAD")).toBe(head);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			SIDE_UP,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.built).toEqual(BUILT_BUMP);
		const log = f.logs.join("\n");
		expect(log).toContain("sidecar: the build changes the running image");
		expect(log).toContain(
			`sidecar: the stack runs origin/main at ${head.slice(0, 12)}`,
		);
		// The worktree is gone again, from the disk and from the checkout's list.
		expect(f.built.map((b) => existsSync(b.tree))).toEqual([false]);
		expect(must(side.main, "worktree", "list").split("\n")).toHaveLength(1);
	}, 60_000);

	test("every compose build carries the deployed commit's version stamp", async () => {
		delete process.env.OTTR_VERSION;
		const { main } = checkout();
		// The tag sits on main's HEAD, which is origin/main: the commit it deploys.
		must(main, "tag", "-a", "v2.3.4", "-m", "v2.3.4");
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The server build carries the main repo's describe output; the sidecar
		// build carries its own repo's short sha (that repo has no release tag).
		expect(f.buildStamps).toEqual([
			"v2.3.4",
			must(
				side.main,
				"rev-parse",
				"--short",
				must(side.origin, "rev-parse", "main"),
			),
		]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			SIDE_UP,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a running service the plain config omits (its profile is not active) warns", async () => {
		const { main } = checkout();
		// docker compose ps lists every project container, so an alate that runs
		// behind an inactive profile is in the ps listing; the plain config omits it.
		const f = fakes({ turns: "0", running: "server\nalate" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs).toContain(
			"alate runs but its compose profile is not active; set COMPOSE_PROFILES so updates reach it",
		);
	}, 60_000);

	test("a commit made in the checkout itself deploys, though no fast-forward moves its HEAD", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.main, "2.0.0"); // committed and pushed there: HEAD is origin/main already
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.built).toEqual(BUILT_BUMP);
		expect(f.calls).toContain(SIDE_UP);
	}, 60_000);

	test("an unchanged checkout rebuilds from the cache and restarts nothing", async () => {
		const { main } = checkout();
		const side = checkout();
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a dirty checkout stays as it is, and none of its files reach the build", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const side = checkout();
		const start = must(side.main, "rev-parse", "HEAD");
		bump(side.ci, "2.0.0");
		writeFileSync(join(side.main, "notes.txt"), "draft");
		writeFileSync(join(side.main, "Dockerfile.worker"), "FROM local-edit\n");
		const f = fakes({
			newImage: true,
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"has uncommitted changes, so it stays as it is",
		);
		expect(must(side.main, "rev-parse", "HEAD")).toBe(start);
		expect(readFileSync(join(side.main, "notes.txt"), "utf8")).toBe("draft");
		expect(readFileSync(join(side.main, "Dockerfile.worker"), "utf8")).toBe(
			"FROM local-edit\n",
		);
		expect(f.built).toEqual([
			expect.objectContaining({
				files: ["Dockerfile.worker"],
				dockerfile: expect.stringContaining("ARG OMP_VERSION=2.0.0"),
			}),
		]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			SIDE_UP,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a checkout whose origin cannot be fetched skips its service", async () => {
		const { main } = checkout();
		const side = checkout();
		rmSync(side.origin, { recursive: true, force: true });
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"skipping sidecar: git fetch origin main failed in",
		);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a failed restart of the service logs docker's text, and the server deploy goes on", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
			sidecarUp: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"sidecar: docker compose up --wait failed: container sidecar exited (1)",
		);
		expect(log).not.toContain("sidecar: the stack runs");
		expect(f.calls.slice(-4)).toEqual([DEPLOYED(main), ...KEEP_PASS, PRUNE]);
	}, 60_000);

	test("a compose config without another checkout deploys exactly the server", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: "0" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const log = f.logs.join("\n");
		expect(log).not.toContain("skipping");
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a build context in this repo or outside a git checkout is no sidecar", async () => {
		const { main } = checkout();
		const f1 = fakes({
			turns: "0",
			sidecar: { name: "self", dir: main }, // the repo's own context
		});
		expect(await updateImage(main, ["-f", "c.yml"], f1.deps)).toBe(0);
		expect(f1.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		const f2 = fakes({
			turns: "0",
			sidecar: { name: "plain", dir: join(root, "no-git") }, // no .git
		});
		expect(await updateImage(main, ["-f", "c.yml"], f2.deps)).toBe(0);
		expect(f2.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f2.logs.join("\n")).not.toContain("skipping");
	}, 60_000);

	test("a checkout that cannot fast-forward keeps its commit, and the build uses origin/main", async () => {
		const { main } = checkout();
		const side = checkout();
		must(side.main, "commit", "-q", "--allow-empty", "-m", "local work");
		const local = must(side.main, "rev-parse", "HEAD");
		bump(side.ci, "2.0.0"); // the checkout and its origin diverge
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"does not fast-forward to origin/main, so it stays as it is",
		);
		expect(must(side.main, "rev-parse", "HEAD")).toBe(local);
		expect(f.built).toEqual(BUILT_BUMP);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a checkout off main stays on its branch, and the build uses origin/main", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		must(side.main, "switch", "-q", "-c", "feature");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain("is not on main, so it stays as it is");
		expect(must(side.main, "branch", "--show-current")).toBe("feature");
		expect(f.built).toEqual(BUILT_BUMP);
	}, 60_000);

	test("a build that fails there removes its worktree and keeps the server deploy going", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarBuild: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"skipping sidecar: the image does not build; the stack keeps the old one",
		);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.built.map((b) => existsSync(b.tree))).toEqual([false]);
		expect(must(side.main, "worktree", "list").split("\n")).toHaveLength(1);
	}, 60_000);

	test("a comparison that fails there skips the service and still stops like the server does", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			imagesCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"skipping sidecar: its image cannot be compared with the build: no such service",
		);
		expect(log).toContain(
			"the server's image cannot be compared with the build: no such service",
		);
	}, 60_000);

	test("a rebuild there that keeps the image logs no change", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"sidecar: the rebuild matches the running image",
		);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			SIDE_BUILD,
			...SIDE_COMPARE,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	// Survivors left in the commit-list code, each unable to change observable behavior:
	// - `deployed === ""` -> false and -> "Stryker was here!": every unusable deployed sha
	//   makes `git log <deployed>..HEAD` fail, and a failed log yields the same empty list
	//   the real code produces.
	// - the "" fallback -> "Stryker was here!": the fallback only applies on failure, and
	//   the sentinel is never a valid revision, so the range fails either way.
	// - `.trim()` dropped: git strips a subject's outer whitespace itself, so %s never
	//   prints a padded line for the trim to matter; the /api/drain route re-trims anyway.
});

describe("rolling restart", () => {
	/** Runs a bun -e script with PORT on a local fake board: its exit code and stdout. */
	async function runOnBoard(
		script: string,
		board: (req: Request) => Response | Promise<Response>,
	): Promise<{ code: number; out: string }> {
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: board });
		try {
			// A healthz probe names the worker's own url; point it at the fake board.
			const src = script.replace(
				"http://worker-a:8787",
				`http://127.0.0.1:${server.port}`,
			);
			const p = Bun.spawn([process.execPath, "-e", src], {
				// WORKER_PORT serves the detach script, which reads it like the
				// worker's own container env; the other scripts never read it.
				env: {
					...process.env,
					PORT: String(server.port),
					WORKER_PORT: String(server.port),
					OTTR_WORKER_TOKEN: "t",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, code] = await Promise.all([
				new Response(p.stdout).text(),
				p.exited,
			]);
			return { code, out: out.trim() };
		} finally {
			server.stop(true);
		}
	}

	test("the roll drains, recreates and probes one worker at a time, the canary releases them, and the server rolls last", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-a runs one turn at probe time; it drains over one poll. The wait
		// clock names a restart pending for 7 h, so the hold phase runs: the run
		// holds new turns again, the rule from before the idle-first change.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		const code = await updateImage(main, ["-f", "c.yml"], f.deps);
		expect(code).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			// The run reads the wait clock once, before the roll, to pick its phase.
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			HOLD,
			GET,
			// The wait renews the runner hold: one POST holds 30 min, the wait may
			// reach 1 h, and a lapsed hold would take turns again before the recreate.
			HOLD,
			// The idle check asks the worker for detached runs before the recreate.
			DETACHED_SVC("worker-a"),
			// The rollback target: the image id worker-a runs before its recreate.
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			UP_SVC("worker-a"),
			HEALTH,
			// worker-a keeps its hold until the canary ends.
			...COMPARE_SVC("worker-b"),
			HOLD,
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			UP_SVC("worker-b"),
			HEALTH,
			// The canary runs on both rolled workers and passes; then both holds end.
			CANARY,
			// The canary poll's 5 s pause renews the hold of each rolled worker.
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// The server step holds local, reads the runners fresh (its first
			// turns poll), and holds both workers per runner; the workers are
			// idle, so no detach runs, and the recreate takes the new image.
			HOLD,
			GET,
			HOLD,
			HOLD,
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		// Each hold names only its own runner, and the renewal re-holds worker-a;
		// the canary poll renews both rolled workers; the server step holds local
		// first, then the workers. No board-wide hold with commit subjects exists
		// any more, and COUNT_TURNS never runs.
		expect(postBody(f, 0)).toEqual({ runner: "worker-a" });
		expect(postBody(f, 1)).toEqual({ runner: "worker-a" });
		expect(postBody(f, 2)).toEqual({ runner: "worker-b" });
		expect(postBody(f, 3)).toEqual({ runner: "worker-a" });
		expect(postBody(f, 4)).toEqual({ runner: "worker-b" });
		expect(postBody(f, 5)).toEqual({ runner: "local" });
		expect(postBody(f, 6)).toEqual({ runner: "worker-a" });
		expect(postBody(f, 7)).toEqual({ runner: "worker-b" });
		expect(f.calls).not.toContain(COUNT);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
	}, 60_000);

	test("an idle board rolls every runner and the server in one run", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// No wait clock: the pending restart has waited nothing, so the run is
		// idle-first — no hold waits any turns out; each idle worker is held from
		// its recreate to the canary's end, and the server step holds the workers
		// for the seconds of the restart window.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			// The idle worker saves its image id, then the hold goes on just
			// before the recreate.
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			HOLD,
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// The server step holds local for the restart window, reads the
			// runners fresh, and holds both workers; the workers are idle, so no
			// detach runs, and the recreate takes the new image.
			HOLD,
			GET,
			HOLD,
			HOLD,
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		// The roll holds each worker until the canary (its poll renews both), then
		// the restart window holds local first, then the workers.
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual([
			{ runner: "worker-a" },
			{ runner: "worker-b" },
			{ runner: "worker-a" },
			{ runner: "worker-b" },
			{ runner: "local" },
			{ runner: "worker-a" },
			{ runner: "worker-b" },
		]);
		// The passed canary ends the roll holds; the recreate clears the window holds.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes).toHaveLength(2);
		expect(deletes[0]).toContain("worker-a");
		expect(deletes[1]).toContain("worker-b");
		expect(f.logs.join("\n")).toContain("the stack runs main at");
	}, 60_000);

	test("a busy runner sets no hold, and the next run rolls it idle", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-a runs a turn at the check; the run skips it and rolls worker-b.
		// The daemon lists the busy worker's container on its old image, and its
		// keep tag is set before the prune.
		const oldImage = "d".repeat(64);
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0)],
			daemonContainers: { "worker-a-c": oldImage },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The busy runner is never held; the idle one is held only from its
		// recreate to the canary's end, and the canary poll renews it.
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual([
			{ runner: "worker-b" },
			{ runner: "worker-b" },
		]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			// The busy check reads the board and skips before the worker's own
			// detached-runs probe: no probe ran for worker-a.
			...COMPARE_SVC("worker-b"),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			HOLD,
			UP_SVC("worker-b"),
			HEALTH,
			// The canary checks the rolled worker-b even though worker-a keeps
			// the server step waiting.
			CANARY,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			RMI_PREVIOUS_SVC("worker-b"),
			// The run still prunes, then the skipped runner's turn streams through
			// the server, so the server step waits for a later run, and the run
			// ends with the wait report; the clock starts after the 5 s canary poll.
			PS_DAEMON,
			`inspect -f {{.Image}} worker-a-c`,
			TAG_KEEP(oldImage),
			LS_KEEP,
			PRUNE,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.keepTags).toContain(TAG_KEEP(oldImage));
		expect(f.logs.join("\n")).toContain(
			"worker-a runs turns: the restart waits for an idle run",
		);
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000)]);
		// The next run: worker-a is idle now, and the kept clock is younger than
		// 6 h, so the run is idle-first again and rolls worker-a with no turns wait.
		const f2 = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16)),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f2.deps)).toBe(0);
		expect(f2.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			HOLD,
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			HOLD,
			GET,
			HOLD,
			HOLD,
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f2.logs.join("\n")).toContain("the stack runs main at");
	}, 60_000);

	test("the hold phase starts only after the wait passes 6 h", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// Exactly 6 h: the hold phase has not started, so the busy runner is
		// skipped with no hold (only the idle worker-b is held for its roll, and
		// the canary poll renews that hold).
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 6 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual([
			{ runner: "worker-b" },
			{ runner: "worker-b" },
		]);
		expect(f.logs.join("\n")).toContain(
			"worker-a runs turns: the restart waits for an idle run",
		);
		// One millisecond past 6 h: the hold phase runs, and the run holds the
		// busy runner's new turns.
		const f2 = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 6 * 60 * 60_000 - 1),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f2.deps)).toBe(0);
		expect(
			f2.drains.filter((l) => l.includes("'POST'")).length,
		).toBeGreaterThan(0);
		expect(f2.logs.join("\n")).toContain(
			"worker-a still runs its turns: the roll follows when they finish",
		);
	}, 60_000);

	test("a detached run the board cannot see holds the roll until the worker reports it finished", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-a's board count reaches 0 after one poll, but its /detached still
		// lists a running entry: an earlier server step detached the run, and the
		// new server re-binds its row, so the board cannot count it. The wait
		// clock is 7 h old, so the hold phase runs and the hold waits the probe out.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0), st(0, 0), st(0, 0), st(0, 0)],
			detachedList: [
				'[{"id":"r1","running":true}]',
				'[{"id":"r1","running":false}]',
			],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			HOLD,
			GET,
			HOLD,
			// The idle board is not enough: the probe finds the run still running,
			// and the wait goes on (each poll renews the hold) until the probe
			// reads it finished. The recreate happens only after that read.
			DETACHED_SVC("worker-a"),
			GET,
			HOLD,
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			HOLD,
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			HOLD,
			GET,
			HOLD,
			HOLD,
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		// The probe skips the busy polls: the exec runs only when the board says idle.
		expect(f.calls.indexOf(DETACHED_SVC("worker-a"))).toBeGreaterThan(
			f.calls.indexOf(GET, f.calls.indexOf(GET) + 1),
		);
		expect(
			f.logs.filter((l) => l.includes("still runs its turns")),
		).toHaveLength(1);
	}, 60_000);

	test("a detached run the board cannot see skips an idle-first runner", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The board counts no turn, but the worker's own /detached still runs one:
		// the idle-first check asks the worker, and the runner is skipped like a
		// busy one. worker-a is never held; only the idle worker-b is held for
		// its roll, and the canary poll renews that hold.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			// worker-a's probe answers a running detached entry; the next answer
			// (the last one repeats) leaves worker-b idle.
			detachedList: ['[{"id":"r1","running":true}]', "[]"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual([
			{ runner: "worker-b" },
			{ runner: "worker-b" },
		]);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.calls).toContain(UP_SVC("worker-b"));
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.logs.join("\n")).toContain(
			"worker-a runs turns: the restart waits for an idle run",
		);
	}, 60_000);

	test("a detached run that outlasts the hold leaves the runner stuck, and nothing recreates", async () => {
		const { main } = checkout();
		const data = checkout();
		const unrecorded = "0".repeat(40);
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			// The probe answers "running" at every poll, for both workers. The
			// wait clock is 7 h old, so the hold phase runs and the holds wait.
			detachedList: ['[{"id":"r1","running":true}]'],
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// 120 polls of 30 s fill each worker's hour while its detached run keeps going.
		expect(f.waits).toHaveLength(240);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.calls).not.toContain(UP_SVC("worker-b"));
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		// The stuck roll ends with the wait report: both workers kept their hour,
		// and the kept clock stays (the report read it, but wrote nothing).
		expect(f.calls.slice(-4)).toEqual([
			CAT_WAIT,
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain(
			"worker-a keeps a turn after 60 min: its hold ends, and its restart waits for a later run",
		);
		expect(f.logs.join("\n")).toContain(
			"worker-b keeps a turn after 60 min: its hold ends, and its restart waits for a later run",
		);
		expect(f.logs.join("\n")).toContain(
			"the server restart waits for a later run",
		);
		// The clock was already kept, so the report wrote nothing.
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed detached-list read stops the roll", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			detachedList: ["!fail"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// Fail closed: the idle-first check probes the worker before any hold,
		// the read fails, and the roll ends at once with no container recreated.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
		]);
		expect(f.logs.join("\n")).toContain(
			"stopped: worker-a cannot read its detached runs: HTTP 500",
		);
	}, 60_000);

	test("a detached-list answer that is no JSON stops the roll", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			detachedList: ["!bad"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.logs.join("\n")).toContain(
			"stopped: worker-a cannot read its detached runs: !bad",
		);
	}, 60_000);

	test("an old worker without the detached route reads as idle and recreates at once", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The snippet prints [] on the route's 404: the fake answers [] like the
		// snippet does, and the roll recreates without a single poll wait; the
		// only wait is the canary poll's.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			detachedList: ["[]"],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.waits).toEqual([5_000]);
		expect(f.calls).toContain(UP_SVC("worker-a"));
		expect(f.calls).toContain(UP_SVC("worker-b"));
		expect(f.calls).toContain(UP_SVC("server"));
	}, 60_000);

	test("a stuck runner is released, the roll goes on, and the server step waits for a later run", async () => {
		const { main } = checkout();
		const data = checkout();
		const unrecorded = "0".repeat(40);
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
			// The restart has waited 7 h, so the hold phase runs: the run holds
			// the busy runner's new turns and waits them out for at most 1 h.
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// 120 polls of 30 s fill worker-a's hour; then the runner is released. The
		// canary poll of the rolled worker-b waits 5 s once.
		expect(f.waits).toEqual([...Array(120).fill(30_000), 5_000]);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(RESTART);
		// The roll still finishes the idle worker. The whole-stack up must not run: it
		// would recreate the stuck worker and the server, and that kills the stuck turn.
		expect(f.calls).toContain(UP_SVC("worker-b"));
		expect(f.calls).not.toContain(UP);
		// The stuck roll ends with the wait report; the kept clock stays.
		expect(f.calls.slice(-4)).toEqual([
			CAT_WAIT,
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.logs.join("\n")).toContain(
			"worker-a keeps a turn after 60 min: its hold ends, and its restart waits for a later run",
		);
		expect(f.logs.join("\n")).toContain(
			"the server restart waits for a later run",
		);
		// The stuck runner is undrained, and the seed record waits for the restart.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a refused renewal ends the wait: the runner is released and the roll stops", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0)], // worker-a keeps its turn at every read
			hold: [0, 1], // the initial hold is accepted, the renewal is refused
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// The refused renewal ends worker-a's wait at the first poll, not at the hour;
		// a lapsed hold would let the worker take turns again before its recreate.
		expect(f.waits).toHaveLength(1);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.logs.join("\n")).toContain(
			"worker-a keeps a turn after 60 min: its hold ends, and its restart waits for a later run",
		);
	}, 60_000);

	test("a deferred restart names the commits the image and the server hold", async () => {
		const { main } = checkout();
		const short = must(main, "log", "-1", "--format=%h");
		const old = `1f51101${"0".repeat(33)}`;
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)], // worker-a is busy at the check, so the run skips it
			deployedRecord: old,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The busy runner is skipped with no hold and no wait (the one 5 s wait is
		// the canary poll of the rolled worker-b), and the deferral's
		// last line names both commits: what the image holds and what the running
		// server still has.
		expect(f.waits).toEqual([5_000]);
		expect(f.logs.at(-1)).toBe(
			`the image holds main at ${short} with omp 1.0.0; the server still runs ${old} until a later run restarts it`,
		);
		expect(f.logs.join("\n")).not.toContain("the stack runs main at");
		expect(f.logs.join("\n")).toContain("the server restart has waited 0 min");
		// The first deferral starts the wait clock next to the seed record, after
		// the 5 s canary poll.
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000)]);
	}, 60_000);

	test("a deferred server restart records the commit, the start time and the holding ids", async () => {
		const { main, ci } = checkout();
		// Give the record an ancestor to count: origin/main becomes a→base, local
		// main stays fast-forwardable.
		must(main, "commit", "-q", "--allow-empty", "-m", "base");
		must(main, "push", "-q", "origin", "main");
		must(ci, "pull", "-q", "origin", "main");
		bump(ci, "1.1.0"); // origin/main = a→base→bump
		// The server volume names the base commit: the record can count the bump.
		const older = must(main, "rev-parse", "HEAD");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)], // worker-a keeps its turn at every read
			deployedRecord: older,
			waitSince: "",
			waitTurns: "OTTR-9 ALAT-87",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.restartWaits).toHaveLength(1);
		// The record names what the image holds (the run's own head, read after
		// the preflight fast-forward), when the wait began (the skipped runner
		// deferred right after the 5 s canary poll of worker-b, so the clock got
		// that epoch), how far the server lags, and the ids.
		expect(waitRecord(f)).toEqual({
			commit: must(main, "log", "-1", "--format=%h"),
			since: Date.UTC(2026, 9, 16) + 5_000,
			commits: 1,
			turns: ["OTTR-9", "ALAT-87"],
			// The exact recreate the server step runs, with the run's own compose
			// arguments — not the deferring script invocation.
			command: "docker compose -f c.yml up -d --no-deps --wait server",
		});
		// The wait clock write still happened.
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000)]);
	}, 60_000);

	test("a failed turns read still records the wait, with no turns", async () => {
		const { main } = checkout();
		const short = must(main, "log", "-1", "--format=%h");
		const since = Date.UTC(2026, 9, 16) - 7 * 60 * 60_000;
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			// 7 h before the fake clock's start; the run's own hour of polls makes 8 h.
			waitSince: String(since),
			waitTurns: "!fail", // the board's /api/state answers 500
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The record keeps the kept clock and drops the unreadable ids.
		expect(waitRecord(f)).toEqual({
			commit: short,
			since,
			commits: 0,
			turns: [],
			command: "docker compose -f c.yml up -d --no-deps --wait server",
		});
		expect(f.logs.join("\n")).toContain(
			"warning: the server restart still waits, and its turns cannot be read",
		);
	}, 60_000);

	test("a settled deploy clears the restart-wait record", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The deploy record's own exec removes the wait clock and the wait record.
		expect(f.calls).toContain(DEPLOYED(main));
	}, 60_000);

	test("a restart wait past 6 h warns and names the turns that hold it", async () => {
		const { main } = checkout();
		const short = must(main, "log", "-1", "--format=%h");
		const old = `1f51101${"0".repeat(33)}`;
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			deployedRecord: old,
			// 7 h before the fake clock's start; the run's own hour of polls makes 8 h.
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
			waitTurns: "OTTR-517 OTTR-402",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain("the server restart has waited 8 h");
		expect(f.calls).toContain(WAIT);
		expect(f.logs.join("\n")).toContain(
			"warning: the server restart still waits; these turns hold it: OTTR-517 OTTR-402",
		);
		expect(f.logs.at(-1)).toBe(
			`the image holds main at ${short} with omp 1.0.0; the server still runs ${old} until a later run restarts it`,
		);
		// The first deferral time stays: the clock keeps counting from it.
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a wait whose turns cannot be read warns without naming them", async () => {
		const { main } = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			// 7 h before the fake clock's start; the run's own hour of polls makes 8 h.
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
			waitTurns: "!fail", // the board's /api/state answers 500
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"warning: the server restart still waits, and its turns cannot be read",
		);
	}, 60_000);

	test("a failed recreate of a worker stops the roll, runs the worker's previous image again, and no other container gets a call", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The roll's recreate fails; the rollback's recreate works.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			upBy: {
				"worker-a": { code: [1, 0], out: "container worker-a exited (1)" },
			},
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const why =
			"the roll stopped before the canary: docker compose up --wait worker-a failed: container worker-a exited (1)";
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			// A failed health check may leave the new image running: worker-a
			// gets its saved image back before its hold ends.
			ROLLBACK_RECORD(CLOCK0, "running", why),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			ROLLBACK_RECORD(CLOCK0, "done", why),
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
		]);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait worker-a failed: container worker-a exited (1)",
		);
	}, 60_000);

	test("a worker that never answers its healthz stops the roll like a failed health check, and runs its previous image again", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// 11 failed probes stop the roll; the rollback's probe answers.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			health: [...Array<number>(11).fill(1), 0],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// 10 waits of 30 s fill the 5 min connected limit; the 11th probe stops the run.
		expect(f.waits).toEqual(Array(10).fill(30_000));
		const why =
			"the roll stopped before the canary: worker-a never answers http://worker-a:8787/healthz: HTTP 500";
		expect(f.calls.slice(-20)).toEqual([
			UP_SVC("worker-a"),
			...Array(11).fill(HEALTH),
			ROLLBACK_RECORD(clockAfter(f), "running", why),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			ROLLBACK_RECORD(clockAfter(f), "done", why),
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
		]);
		expect(f.calls).not.toContain(UP);
		expect(f.calls).not.toContain(UP_SVC("worker-b"));
		expect(f.calls).not.toContain(CANARY);
		expect(f.logs.join("\n")).toContain(
			"stopped: worker-a never answers http://worker-a:8787/healthz: HTTP 500",
		);
	}, 60_000);

	test("a board one version older keeps the whole-board flow", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["1", "0"] }); // GET /api/drain answers 404
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The probe ran, but no runner hold: the whole-board flow holds and restarts all.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(postBody(f, 0)).toEqual({ commits: ["chore: bump omp to 1.1.0"] });
	}, 60_000);

	test("a worker hostname no runner lists recreates without a hold", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const onlyA = JSON.stringify({
			drainUntil: null,
			drainCommits: null,
			preparing: 0,
			runners: [
				{
					id: "worker-a",
					url: "http://worker-a:8787",
					until: null,
					turns: 0,
				},
			],
		});
		const f = fakes({ newImage: true, running: RUNNING3, gets: [onlyA] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			HEALTH,
			// No runner lists worker-b: no hold, no image read, no canary for it.
			...COMPARE_SVC("worker-b"),
			UP_SVC("worker-b"),
			CANARY,
			// Only the held worker-a gets its hold renewed in the canary poll.
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			...COMPARE_SVC("server"),
			// The server step holds local for the restart window, reads the
			// runners fresh, and holds the idle worker-a; no runner lists local,
			// so the fresh read answers no local runner, and no detach runs.
			HOLD,
			GET,
			HOLD,
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain(
			"worker-b is no runner on the board: it recreates without a hold",
		);
		expect(f.drains.join("\n")).not.toContain("worker-b");
	}, 60_000);

	test("unchanged worker images roll nothing", async () => {
		const { main } = checkout();
		const f = fakes({ running: RUNNING3, gets: [st(0, 0)] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			...COMPARE_SVC("worker-b"),
			...COMPARE_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.drains.filter((l) => l.includes("'POST'"))).toEqual([]);
	}, 60_000);

	test("a fresh seed with unchanged images restarts only the server after the workers", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const unrecorded = "0".repeat(40);
		const seedRun = `compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`;
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0)],
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			`compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit`,
			"compose -f c.yml ps -q alate",
			"inspect -f {{.Config.Image}} alate123",
			seedRun,
			RESULTS_RM,
			RM_SEEDFAIL,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			...COMPARE_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// Seed only, so the server restarts instead of recreating. The
			// server step holds local for the restart window, reads the runners
			// fresh, and holds both workers; they are idle, so no detach runs.
			HOLD,
			GET,
			HOLD,
			HOLD,
			RESTART,
			UP,
			write,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(postBody(f, 0)).toEqual({ runner: "local" });
		expect(f.calls).not.toContain(COUNT);
		expect(f.seedWrites).toEqual([write, DEPLOYED(main)]);
	}, 60_000);

	test("a busy worker detaches before the server restarts, and the idle one skips", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const seedRun = `compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`;
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		// The images are unchanged, so the workers do not roll and worker-a stays
		// busy into the server step; the seed alone moves the server.
		const f = fakes({
			running: RUNNING3,
			gets: [st(1, 0)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The busy worker detaches in its own container; the idle worker-b gets no
		// detach call, and no board-wide count ever runs.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			`compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit`,
			"compose -f c.yml ps -q alate",
			"inspect -f {{.Config.Image}} alate123",
			seedRun,
			RESULTS_RM,
			RM_SEEDFAIL,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			...COMPARE_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// The server step holds local for the restart window, reads the
			// runners fresh, holds both workers, and detaches the busy worker-a
			// before the restart.
			HOLD,
			GET,
			HOLD,
			HOLD,
			DETACH_SVC("worker-a"),
			RESTART,
			UP,
			write,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.calls).not.toContain(COUNT);
		// No board-wide hold: every POST names one runner, and none carries commits.
		for (const body of f.drains
			.filter((l) => l.includes("'POST'"))
			.map((_, i) => postBody(f, i)))
			expect(body).toHaveProperty("runner");
		// The holds are the restart window's: local first, then the workers. No
		// detach exec ever targets the server container or the idle local runner.
		expect(
			f.drains
				.filter((l) => l.includes("'POST'"))
				.map((_, i) => postBody(f, i)),
		).toEqual([
			{ runner: "local" },
			{ runner: "worker-a" },
			{ runner: "worker-b" },
		]);
		expect(f.calls.join("\n")).not.toMatch(
			/exec -T (server|local) bun -e <detach>/,
		);
	}, 60_000);

	test("a busy worker detaches before the server recreates with a new image", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-b's image changed and it is idle; the first read is idle, so
		// worker-b rolls at once, and only the server step's fresh read sees
		// worker-a busy (it keeps its image, so it never rolls).
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [stl(0, 0, 0), stl(2, 0, 0)],
		});
		expect(await updateImage(main, ["-f c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			HOLD,
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// The server step holds local for the restart window; its fresh read
			// sees worker-a busy, so it holds both workers and detaches worker-a,
			// and the recreate takes the new image.
			HOLD,
			GET,
			HOLD,
			HOLD,
			DETACH_SVC("worker-a"),
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a worker that cannot detach defers the server step, and every hold releases", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(1, 0)],
			detach: 1, // an old worker image answers 404 on /detach
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The turn stays alive: no server recreate or restart, and the whole-stack
		// up waits for a later run like the run itself.
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		// Every hold released: local and both workers, so queued cards start again.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
		expect(f.logs.join("\n")).toContain(
			"worker-a cannot detach its turn (HTTP 404): the holds end, and the server step waits for a later run",
		);
		// The seed record waits for the run that actually rolls the server; the
		// first deferral starts the wait clock.
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16))]);
	}, 60_000);

	test("a preparing turn holds every runner idle until it starts", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// preparing is not attributable to one runner: the hold phase waits one
		// poll for it (the wait clock is 7 h old, so holds run).
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0, 1), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toContain(GET);
		expect(f.waits).toEqual([30_000, 5_000]); // one preparing poll, one canary poll
		expect(f.calls).toContain(UP_SVC("worker-a"));
	}, 60_000);

	test("a refused runner hold stops the roll before that worker rolls, and the worker that rolled before runs its previous image again", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			hold: [0, 1], // worker-a's hold is accepted, worker-b's is refused
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			HOLD,
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			HOLD,
			// The stop rolls back the already rolled worker-a, which got no
			// canary; its hold ends only after the rollback.
			ROLLBACK_RECORD(
				CLOCK0,
				"running",
				"the roll stopped before the canary: the board cannot hold worker-b: HTTP 404",
			),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			ROLLBACK_RECORD(
				CLOCK0,
				"done",
				"the roll stopped before the canary: the board cannot hold worker-b: HTTP 404",
			),
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
		]);
		expect(f.drains.filter((l) => l.includes("'DELETE'"))[0]).toContain(
			"worker-a",
		);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board cannot hold worker-b: HTTP 404",
		);
	}, 60_000);

	test("a failed undrain after a successful roll logs and the run goes on", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			free: [0, 1], // worker-a releases, worker-b's undrain fails
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"the board cannot end worker-b's hold (HTTP 404): it lapses 30 min after the last renewal",
		);
		// The failed undrain does not stop the roll: the server still rolls last.
		expect(f.calls).toContain(UP_SVC("server"));
	}, 60_000);

	test("a runner state that cannot be read mid-hold stops the roll", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		let gets = 0;
		const docker: Deps["docker"] = async (...a) => {
			const line = a.join(" ");
			if (line.includes("'/api/drain'") && !line.includes("method")) {
				if (++gets === 3) return { code: 1, out: "HTTP 500\n" };
			}
			return f.deps.docker(...a);
		};
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board's runners cannot be read: the hold on worker-a lapses 30 min after the last renewal",
		);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
	}, 60_000);

	test("a stuck runner the board cannot release leaves the hold to lapse", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(2, 0)],
			free: 1,
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"worker-a keeps a turn after 60 min, and the board cannot end its hold (HTTP 404): it lapses 30 min after the last renewal",
		);
		expect(f.calls).not.toContain(UP_SVC("server"));
	}, 60_000);

	test("the runner scripts read, hold, probe and release from the server, with its own origin", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		const scripts = new Set<string>();
		const docker: Deps["docker"] = (...a) => {
			if (a.at(-2) === "-e") scripts.add(a.at(-1)!);
			return f.deps.docker(...a);
		};
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(0);
		const byKind = (kind: (s: string) => boolean): string[] =>
			[...scripts].filter(kind);
		const get = byKind(
			(s) => s.includes("'/api/drain'") && !s.includes("method"),
		)[0]!;
		const hold = byKind(
			(s) => s.includes("worker-a") && s.includes("'POST'"),
		)[0]!;
		const free = byKind((s) => s.includes("'DELETE'"))[0]!;
		const health = byKind((s) => s.includes("/healthz"))[0]!;
		const detached = byKind((s) => s.includes('"/detached"'))[0]!;
		const seen: string[] = [];
		const probe = await runOnBoard(health, (req) => {
			seen.push(req.url);
			return new Response("ok"); // the real worker answers /healthz with plain ok
		});
		expect(seen[0]).toEndWith("/healthz");
		// The probe prints nothing on success; a non-ok answer prints the HTTP status.
		expect(probe).toEqual({ code: 0, out: "" });
		const read = await runOnBoard(
			get,
			() => new Response(JSON.stringify({ preparing: 0, runners: [] })),
		);
		expect(read).toEqual({
			code: 0,
			out: JSON.stringify({ preparing: 0, runners: [] }),
		});
		expect(
			await runOnBoard(get, () => new Response("", { status: 404 })),
		).toEqual({ code: 1, out: "HTTP 404" });
		const held: string[] = [];
		const holdRes = await runOnBoard(hold, (req) => {
			held.push(
				`${req.method} ${new URL(req.url).pathname} ${req.headers.get("origin")}`,
			);
			return Response.json({ until: 1 });
		});
		// The hold and free scripts print nothing on success; a non-ok answer prints
		// the HTTP status, and the run fails closed on it.
		expect(holdRes).toEqual({ code: 0, out: "" });
		expect(held[0]).toMatch(/^POST \/api\/drain http:\/\/127\.0\.0\.1:\d+$/);
		expect(hold).toContain("worker-a");
		const freed: string[] = [];
		const freeRes = await runOnBoard(free, (req) => {
			const u = new URL(req.url);
			freed.push(
				`${req.method} ${u.pathname}${u.search} ${req.headers.get("origin")}`,
			);
			return Response.json({ until: null });
		});
		expect(freed[0]).toMatch(
			/^DELETE \/api\/drain\?runner=worker-a http:\/\/127\.0\.0\.1:\d+$/,
		);
		expect(freeRes).toEqual({ code: 0, out: "" });
		// The failure handlers name the HTTP status and exit 1: the run logs that
		// text and fails closed on it.
		expect(
			await runOnBoard(hold, () => new Response("", { status: 404 })),
		).toEqual({ code: 1, out: "HTTP 404" });
		expect(
			await runOnBoard(free, () => new Response("", { status: 404 })),
		).toEqual({ code: 1, out: "HTTP 404" });
		expect(
			await runOnBoard(health, () => new Response("", { status: 500 })),
		).toEqual({ code: 1, out: "HTTP 500" });
		// The detached-list script names the worker's own /detached with its token,
		// prints the JSON body, and an old worker's 404 reads as no detached runs.
		const seenDet: string[] = [];
		const detRes = await runOnBoard(detached, (req) => {
			seenDet.push(
				`${req.method} ${new URL(req.url).pathname} ${req.headers.get("x-otwr-token")}`,
			);
			return Response.json([{ id: "r1", running: true }]);
		});
		expect(seenDet[0]).toMatch(/^GET \/detached t$/);
		expect(detRes).toEqual({
			code: 0,
			out: JSON.stringify([{ id: "r1", running: true }]),
		});
		expect(
			await runOnBoard(detached, () => new Response("", { status: 404 })),
		).toEqual({ code: 0, out: "[]" });
		expect(
			await runOnBoard(detached, () => new Response("", { status: 500 })),
		).toEqual({ code: 1, out: "HTTP 500" });
	}, 60_000);

	/** An idle-first roll of worker-a and worker-b up to the canary: each saves its
	 *  image id, is held, recreates and answers its healthz. */
	const IDLE_ROLL = [
		PS,
		BUILD,
		GET,
		CFGJSON,
		GET,
		CAT_WAIT,
		...COMPARE_SVC("worker-a"),
		DETACHED_SVC("worker-a"),
		...IMAGE_ID_SVC("worker-a"),
		TAG_PREVIOUS_SVC("worker-a"),
		HOLD,
		UP_SVC("worker-a"),
		HEALTH,
		...COMPARE_SVC("worker-b"),
		DETACHED_SVC("worker-b"),
		...IMAGE_ID_SVC("worker-b"),
		TAG_PREVIOUS_SVC("worker-b"),
		HOLD,
		UP_SVC("worker-b"),
		HEALTH,
	];
	/** The server step of an idle board after the workers: window holds, recreate, record. */
	const SERVER_STEP = (main: string) => [
		...COMPARE_SVC("server"),
		HOLD,
		GET,
		HOLD,
		HOLD,
		UP_SVC("server"),
		UP,
		DEPLOYED(main),
		...KEEP_PASS,
		PRUNE,
	];

	test("a failed canary rolls each rolled worker back to its saved image, frees the holds, and the server does not roll", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "fail",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			// The board learns that the rollback runs before its first step.
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
			// Each worker gets its own saved image id back under the compose
			// image name, recreates, and answers its healthz again.
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			// The board learns that every rollback succeeded.
			ROLLBACK_RECORD(clockAfter(f), "done", "the canary failed"),
			// Then the holds end; no server step, no deploy record, no prune.
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes[0]).toContain("worker-a");
		expect(deletes[1]).toContain("worker-b");
		const log = f.logs.join("\n");
		expect(log).toContain(
			"canary turn failed for ottr on worker-a at step store: unable to open database file",
		);
		expect(log).toContain(
			"stopped: the canary failed: the rolled workers run their previous image again, and the server does not roll",
		);
		expect(log).not.toContain("the stack runs main at");
	}, 60_000);

	test("a report from another run cannot pass the canary", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The board restarted during the canary: the POST started run-1, but the
		// GET serves the previous run's passing report (runId run-0) from
		// canary-last with running false. The stale pass must roll back like a
		// failed report (docs/specs/post-roll-canary.md).
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "pass",
			canaryReportRunId: "run-0",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			ROLLBACK_RECORD(clockAfter(f), "done", "the canary failed"),
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"the canary report names run run-0, not this roll's run run-1: the board restarted during the canary",
		);
		expect(log).toContain(
			"stopped: the canary failed: the rolled workers run their previous image again, and the server does not roll",
		);
	}, 60_000);

	test("a passed canary ends the holds after its last poll, and then the server step runs", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The first poll still sees the canary running; the second reads the report.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canaryGets: [
				JSON.stringify({ running: true, last: null }),
				canaryDone(true),
			],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			// Each 5 s canary poll pause renews both rolled workers' holds.
			HOLD,
			HOLD,
			CANARY_GET,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...SERVER_STEP(main),
		]);
		expect(f.waits).toEqual([5_000, 5_000]);
		expect(f.logs.join("\n")).toContain(
			`canary report: ${JSON.stringify(JSON.parse(canaryDone(true)).last)}`,
		);
		expect(f.logs.join("\n")).toContain("the stack runs main at");
	}, 60_000);

	test("a board without the canary route skips the canary, frees the holds, and the server step runs", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: 404,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...SERVER_STEP(main),
		]);
		expect(f.waits).toEqual([]);
		expect(f.logs).toContain(
			"the board has no canary route: the canary is skipped",
		);
		expect(f.logs.join("\n")).toContain("the stack runs main at");
	}, 60_000);

	test("a canary that cannot start, or still runs after 20 min, counts as failed", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// An answer other than 202 and 404 (here 500), and a failed exec.
		for (const canary of [500, "!fail"] as const) {
			const f = fakes({
				newImage: true,
				running: RUNNING3,
				gets: [st(0, 0)],
				canary,
			});
			expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
			expect(f.calls).not.toContain(CANARY_GET);
			expect(f.calls).toContain(ROLLBACK_SVC("worker-a")[1]);
			expect(f.calls).not.toContain(UP_SVC("server"));
		}
		// A canary that never ends: 240 polls of 5 s fill the 20 min.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canaryGets: [JSON.stringify({ running: true, last: null })],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.waits).toEqual(Array(240).fill(5_000));
		expect(f.logs).toContain("the canary still runs after 20 min");
		expect(f.calls).toContain(ROLLBACK_SVC("worker-b")[1]);
		expect(f.calls).not.toContain(UP_SVC("server"));
	}, 60_000);

	test("a failed rollback tag stops with the docker output, and the holds lapse", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "fail",
			tagCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
			...ROLLBACK_SVC("worker-a").slice(0, 2),
			// The board learns that the rollback failed, with the stop text.
			ROLLBACK_RECORD(
				clockAfter(f),
				"failed",
				"the canary failed",
				"the rollback of worker-a to sha256:0ld-worker-a failed: Error: No such image",
			),
		]);
		expect(f.logs.join("\n")).toContain(
			"stopped: the rollback of worker-a to sha256:0ld-worker-a failed: Error: No such image",
		);
		expect(f.drains.some((l) => l.includes("'DELETE'"))).toBe(false);
	}, 60_000);

	test("an image pruned during the canary window cannot take the rollback target", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The 2026-12-03 incident: the build made the previous images dangling, and
		// a prune removed them while the canary ran, so the rollback died with
		// No such image. The pre-recreate shield tag keeps each previous image
		// whole, so the rollback still restores both workers.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "fail",
			prevPruned: true,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			// IDLE_ROLL carries each worker's shield tag before its recreate.
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
			// The rollback's tag of each shielded id still answers: the prune
			// took only the unshielded dangling images.
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			ROLLBACK_RECORD(clockAfter(f), "done", "the canary failed"),
			FREE,
			FREE,
			// The rollback completed, so both shield tags go.
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		expect(f.logs.join("\n")).not.toContain("No such image");
		expect(f.calls).not.toContain(UP_SVC("server"));
	}, 60_000);

	test("a failed image-tag stop names the kept-image failure", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// A shield tag that fails leaves no safe rollback target, like a failed
		// image-id read: the roll stops before the hold and the recreate.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			prevTagCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls.slice(-4)).toEqual([
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
		]);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.calls).not.toContain(CANARY);
		expect(f.drains.filter((l) => l.includes("method"))).toEqual([]);
		expect(f.logs.join("\n")).toContain(
			"stopped: the previous image sha256:0ld-worker-a cannot be kept for the rollback: Error: No such image",
		);
	}, 60_000);

	test("an image id that cannot be read stops the roll before the worker is held or recreates", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			imageIdCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls.slice(-3)).toEqual([
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
		]);
		expect(f.drains.filter((l) => l.includes("method"))).toEqual([]); // no hold, no free
		expect(f.logs.join("\n")).toContain(
			"stopped: the image worker-a runs cannot be read, so it has no rollback target: Error: No such object",
		);
	}, 60_000);

	test("the canary scripts start and read the canary from the server, with its own origin", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, running: RUNNING3, gets: [st(0, 0)] });
		const scripts = new Set<string>();
		const docker: Deps["docker"] = (...a) => {
			if (a.at(-2) === "-e") scripts.add(a.at(-1)!);
			return f.deps.docker(...a);
		};
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(0);
		const canary = [...scripts].filter((s) => s.includes("/api/canary"));
		const start = canary.find((s) => s.includes("'POST'"))!;
		const read = canary.find((s) => !s.includes("'POST'"))!;
		const seen: { line: string; type: string | null; body: unknown }[] = [];
		const started = await runOnBoard(start, async (req) => {
			seen.push({
				line: `${req.method} ${new URL(req.url).pathname} ${req.headers.get("origin")}`,
				type: req.headers.get("content-type"),
				body: await req.json(),
			});
			return Response.json({ started: true }, { status: 202 });
		});
		// The POST prints the status and the body on one line and exits 0, so the
		// run reads the status token and (on 202) the run's runId.
		expect(started).toEqual({ code: 0, out: '202 {"started":true}' });
		expect(seen[0]!.line).toMatch(
			/^POST \/api\/canary http:\/\/127\.0\.0\.1:\d+$/,
		);
		expect(seen[0]!.type).toBe("application/json");
		expect(seen[0]!.body).toEqual({
			workers: ["worker-a", "worker-b"],
			source: "roll",
		});
		expect(
			await runOnBoard(start, () => new Response("", { status: 404 })),
		).toEqual({ code: 0, out: "404" });
		const view = { running: false, last: null };
		const reads: string[] = [];
		expect(
			await runOnBoard(read, (req) => {
				reads.push(`${req.method} ${new URL(req.url).pathname}`);
				return Response.json(view);
			}),
		).toEqual({ code: 0, out: JSON.stringify(view) });
		expect(reads).toEqual(["GET /api/canary"]);
		expect(
			await runOnBoard(read, () => new Response("", { status: 500 })),
		).toEqual({ code: 1, out: "HTTP 500" });
	}, 60_000);

	test("the first busy poll logs once, and each poll renews the hold", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-a runs its turn over three polls, then the roll proceeds. The
		// wait clock is 7 h old, so the hold phase runs.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0), st(1, 0), st(1, 0), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The busy note names the runner once, and a clean roll never logs a hold
		// the board could not end.
		expect(
			f.logs.filter((l) => l.includes("still runs its turns")),
		).toHaveLength(1);
		expect(f.logs.join("\n")).toContain(
			"worker-a still runs its turns: the roll follows when they finish",
		);
		expect(f.logs.join("\n")).not.toContain("cannot end");
		// One POST holds 30 min: worker-a's initial hold, three renewals, worker-b's
		// initial hold, the canary poll's renewal of both rolled workers, and the
		// server step's holds for local and both workers.
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts).toHaveLength(10);
	}, 60_000);

	test("every wait after a worker rolls renews its hold until the canary, past the 30 min one POST holds", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The hold phase: worker-a is idle and rolls at once; worker-b keeps a turn
		// for 70 polls of 30 s (35 min, longer than one POST holds), then idles.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [...Array<string>(70).fill(st(0, 1)), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		const poll = [HOLD, GET, HOLD];
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			HOLD,
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			HOLD,
			// Each of worker-b's polls: the pause renews worker-a, then the read,
			// then worker-b's own renewal.
			...Array<string[]>(70).fill(poll).flat(),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			// worker-a's hold ends only after the canary.
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...SERVER_STEP(main),
		]);
		expect(f.waits).toEqual([...Array<number>(70).fill(30_000), 5_000]);
		// worker-a's hold POSTs: its first hold, one after each of worker-b's 70
		// poll waits, one after the canary poll, and the server step's window hold.
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual(
			[
				"worker-a",
				"worker-b",
				...Array<string[]>(70).fill(["worker-a", "worker-b"]).flat(),
				"worker-a",
				"worker-b",
				"local",
				"worker-a",
				"worker-b",
			].map((runner) => ({ runner })),
		);
		expect(posts.filter((l) => l.includes("worker-a"))).toHaveLength(73);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes[0]).toContain("worker-a");
	}, 60_000);

	test("a refused hold renewal of a rolled worker fails a passed canary: both workers roll back, and the server does not roll", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The hold phase: worker-a rolls at once; worker-b waits two polls, and
		// the board refuses each renewal of worker-a's hold in those pauses.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 1), st(0, 1), st(0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
			refuseRenew: "worker-a",
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			HOLD,
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			HOLD,
			HOLD,
			GET,
			HOLD,
			HOLD,
			GET,
			HOLD,
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			UP_SVC("worker-b"),
			HEALTH,
			// The canary passes, but worker-a was free to take turns on the
			// untested image: both rolled workers run their previous image again.
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			ROLLBACK_RECORD(
				clockAfter(f),
				"running",
				"the board refused to renew the hold of worker-a: it may have taken turns on the untested image",
			),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			ROLLBACK_RECORD(
				clockAfter(f),
				"done",
				"the board refused to renew the hold of worker-a: it may have taken turns on the untested image",
			),
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"the board refused to renew the hold of worker-a: it may have taken turns on the untested image",
		);
		expect(log).toContain(
			"stopped: the canary failed: the rolled workers run their previous image again, and the server does not roll",
		);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(log).not.toContain("the stack runs main at");
	}, 60_000);

	test("a failed rollback recreate writes its stop text to the canary-rollback record, cleaned and cut to 500 characters", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "fail",
		});
		// worker-a's first recreate (the roll) works; its second (the rollback)
		// fails with output that holds a single quote, control characters (a run
		// of two becomes one space), and more than 500 characters.
		const out = `it's\tbroken\r\n${"x".repeat(600)}`;
		let ups = 0;
		const docker: Deps["docker"] = (...a) => {
			if (a.at(-1) === "worker-a" && a.includes("up") && ++ups === 2) {
				// The fake records the failed recreate like any other call.
				f.calls.push(UP_SVC("worker-a"));
				return Promise.resolve({ code: 1, out });
			}
			return f.deps.docker(...a);
		};
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(1);
		const text = `docker compose up --wait worker-a failed: its broken ${"x".repeat(600)}`;
		expect(f.calls).toEqual([
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
			...ROLLBACK_SVC("worker-a"),
			// The record names the failed step; worker-b never rolls back, and the
			// holds lapse.
			ROLLBACK_RECORD(
				clockAfter(f),
				"failed",
				"the canary failed",
				text.slice(0, 500),
			),
		]);
		expect(f.logs.join("\n")).toContain(
			`stopped: docker compose up --wait worker-a failed: ${out}`,
		);
		expect(f.drains.some((l) => l.includes("'DELETE'"))).toBe(false);
	}, 60_000);

	test("a failed canary writes the running rollback record before the first rollback and the done one after the last, before the holds end; a failed write only logs", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: "fail",
			canaryRollbackWriteCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// The running record comes right after the last canary poll, before
		// worker-a's rollback starts.
		const running = f.calls.indexOf(
			ROLLBACK_RECORD(clockAfter(f), "running", "the canary failed"),
		);
		expect(running).toBe(f.calls.lastIndexOf(CANARY_GET) + 1);
		expect(f.calls[running + 1]).toBe(ROLLBACK_SVC("worker-a")[0]);
		// The done record follows worker-b's rollback (its healthz probe is the
		// last one) and comes before both holds end.
		const record = f.calls.indexOf(
			ROLLBACK_RECORD(clockAfter(f), "done", "the canary failed"),
		);
		expect(record).toBeGreaterThan(
			f.calls.lastIndexOf(ROLLBACK_SVC("worker-b")[2]),
		);
		expect(record).toBe(f.calls.lastIndexOf(HEALTH) + 1);
		expect(f.calls.slice(record + 1)).toEqual([
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		// Both failed writes only log, and the rollback goes on.
		expect(
			f.logs.filter(
				(l) =>
					l ===
					"the canary-rollback record write failed: the board cannot show the rollback",
			),
		).toHaveLength(2);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"stopped: the canary failed: the rolled workers run their previous image again, and the server does not roll",
		);
	}, 60_000);

	test("each canary failure writes the running and then the done rollback record with its own why, and the holds end after them", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const idle = { newImage: true, running: RUNNING3, gets: [st(0, 0)] };
		const cases: { options: FakeOptions; why: string }[] = [
			{ options: { ...idle, canary: "fail" }, why: "the canary failed" },
			{
				options: { ...idle, canary: 500 },
				why: "the board cannot start the canary: 500",
			},
			{
				options: { ...idle, canary: "!fail" },
				why: "the board cannot start the canary: TypeError: fetch failed",
			},
			{
				options: { ...idle, canaryGets: ["!fail"] },
				why: "the canary state cannot be read: HTTP 500",
			},
			{
				options: {
					...idle,
					canaryGets: [JSON.stringify({ running: true, last: null })],
				},
				why: "the canary still runs after 20 min",
			},
			{
				// The hold phase: the board refuses worker-a's renewals while
				// worker-b waits two polls; the canary itself passes.
				options: {
					newImage: true,
					running: RUNNING3,
					gets: [st(0, 1), st(0, 1), st(0, 0)],
					waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
					refuseRenew: "worker-a",
				},
				why: "the board refused to renew the hold of worker-a: it may have taken turns on the untested image",
			},
		];
		for (const { options, why } of cases) {
			const f = fakes(options);
			expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
			// The only record calls are the two writes (no rm): running before
			// worker-a's rollback, done after worker-b's, then the holds end.
			const records = f.calls.filter((l) =>
				l.endsWith("/etc/ottr/canary-rollback"),
			);
			const running = ROLLBACK_RECORD(clockAfter(f), "running", why);
			const done = ROLLBACK_RECORD(clockAfter(f), "done", why);
			expect(records).toEqual([running, done]);
			const at = f.calls.indexOf(running);
			expect(f.calls.slice(at + 1, at + 2)).toEqual([
				ROLLBACK_SVC("worker-a")[0],
			]);
			expect(f.calls.slice(-9)).toEqual([
				...ROLLBACK_SVC("worker-b"),
				HEALTH,
				done,
				FREE,
				FREE,
				RMI_PREVIOUS_SVC("worker-a"),
				RMI_PREVIOUS_SVC("worker-b"),
			]);
			expect(f.calls).not.toContain(UP_SVC("server"));
		}
	}, 60_000);

	test("a passed canary removes the rollback record before the holds end, a failed removal only logs, and a skipped canary removes nothing", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canaryRollbackRmCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls.slice(0, IDLE_ROLL.length + 9)).toEqual([
			...IDLE_ROLL,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		expect(f.logs).toContain(
			"the canary-rollback record cannot be removed: its notice stays",
		);
		expect(f.logs.join("\n")).toContain("the stack runs main at");
		// No canary route: nothing was tested, so an earlier notice stays.
		const skip = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			canary: 404,
		});
		expect(await updateImage(main, ["-f", "c.yml"], skip.deps)).toBe(0);
		expect(
			skip.calls.filter((l) => l.endsWith("/etc/ottr/canary-rollback")),
		).toEqual([]);
	}, 60_000);

	test("a failed recreate of a later worker rolls back every rolled worker and the failed one, then ends the holds, with no canary", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-b's roll recreate fails; its rollback recreate works.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			upBy: { "worker-b": { code: [1, 0] } },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const why =
			"the roll stopped before the canary: docker compose up --wait worker-b failed: container worker-b is unhealthy";
		expect(f.calls).toEqual([
			...IDLE_ROLL.slice(0, -1),
			ROLLBACK_RECORD(CLOCK0, "running", why),
			// Each worker gets its own saved image id back: worker-a first, the
			// stopped worker-b last.
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			ROLLBACK_RECORD(CLOCK0, "done", why),
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes).toHaveLength(2);
		expect(deletes[0]).toContain("worker-a");
		expect(deletes[1]).toContain("worker-b");
		expect(f.calls).not.toContain(CANARY);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait worker-b failed: container worker-b is unhealthy",
		);
	}, 60_000);

	test("a later worker that never answers its healthz rolls back with every rolled worker, then the holds end, with no canary", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-a answers its first probe; worker-b fails its 11; the rollback
		// probes answer.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			health: [0, ...Array<number>(11).fill(1), 0],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const why =
			"the roll stopped before the canary: worker-b never answers http://worker-b:8787/healthz: HTTP 500";
		expect(f.calls).toEqual([
			...IDLE_ROLL.slice(0, -1),
			// worker-b's 11 failed probes; each 30 s pause renews worker-a's hold.
			...Array.from({ length: 10 }, () => [HEALTH, HOLD]).flat(),
			HEALTH,
			ROLLBACK_RECORD(clockAfter(f), "running", why),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			...ROLLBACK_SVC("worker-b"),
			HEALTH,
			ROLLBACK_RECORD(clockAfter(f), "done", why),
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
		]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes).toHaveLength(2);
		expect(deletes[0]).toContain("worker-a");
		expect(deletes[1]).toContain("worker-b");
		expect(f.calls).not.toContain(CANARY);
		expect(f.calls).not.toContain(UP_SVC("server"));
	}, 60_000);

	test("an image id read that fails for a later worker rolls back only the worker that rolled before", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			imageIdCodeBy: { "worker-b": 1 },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const why =
			"the roll stopped before the canary: the image worker-b runs cannot be read, so it has no rollback target: Error: No such object";
		expect(f.calls).toEqual([
			...IDLE_ROLL.slice(0, -4),
			// worker-b never got its hold or its recreate: only worker-a rolls back.
			ROLLBACK_RECORD(CLOCK0, "running", why),
			...ROLLBACK_SVC("worker-a"),
			HEALTH,
			ROLLBACK_RECORD(CLOCK0, "done", why),
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
		]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes).toHaveLength(1);
		expect(deletes[0]).toContain("worker-a");
	}, 60_000);

	test("a failed rollback after a stopped roll writes the failed record with the stop text, a cleaned why cut to 500 characters, and ends no hold", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// worker-b's failed recreate prints a single quote, control characters (a
		// run of two becomes one space), and more than 500 characters.
		const out = `it's\tbroken\r\n${"x".repeat(600)}`;
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			upBy: { "worker-b": { code: 1, out } },
			tagCode: 1,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		const stopLine = `the roll stopped before the canary: docker compose up --wait worker-b failed: its broken ${"x".repeat(600)}`;
		const why = stopLine.slice(0, 500);
		expect(f.calls).toEqual([
			...IDLE_ROLL.slice(0, -1),
			ROLLBACK_RECORD(CLOCK0, "running", why),
			...ROLLBACK_SVC("worker-a").slice(0, 2),
			// worker-a's tag fails: worker-b never rolls back, and the holds lapse.
			ROLLBACK_RECORD(
				CLOCK0,
				"failed",
				why,
				"the rollback of worker-a to sha256:0ld-worker-a failed: Error: No such image",
			),
		]);
		expect(f.drains.some((l) => l.includes("'DELETE'"))).toBe(false);
		expect(f.logs.join("\n")).toContain(
			"stopped: the rollback of worker-a to sha256:0ld-worker-a failed: Error: No such image",
		);
	}, 60_000);

	test("a passed canary ends the roll holds: the server step's polls renew only local", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The hold phase: both workers roll at once and the canary passes; then
		// local keeps a turn over two server-step polls.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 1), stl(0, 0, 1), stl(0, 0, 0)],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.waits).toEqual([5_000, 30_000, 30_000]);
		const posts = f.drains.filter((l) => l.includes("'POST'"));
		expect(posts.map((_, i) => postBody(f, i))).toEqual(
			[
				"worker-a",
				"worker-b",
				// The canary poll renews both rolled workers.
				"worker-a",
				"worker-b",
				// The server step: local's hold and its two renewals, then the
				// restart window's worker holds. No pause renews a rolled worker.
				"local",
				"local",
				"local",
				"worker-a",
				"worker-b",
			].map((runner) => ({ runner })),
		);
		expect(f.calls).toContain(UP_SVC("server"));
	}, 60_000);

	test("a runner body that is no JSON keeps the whole-board flow", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, running: RUNNING3, gets: ["not json"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The probe failed to answer runners, so the legacy whole-board hold ran.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a runner body without a runner list keeps the whole-board flow", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: ['{"preparing":1}'],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a worker whose image cannot be compared skips, and the server's compare stops", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			imagesCode: 1,
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		const log = f.logs.join("\n");
		expect(log).toContain(
			"skipping worker-a: its image cannot be compared with the build",
		);
		expect(log).toContain(
			"stopped: the server's image cannot be compared with the build",
		);
		// The roll stopped before any recreate, and the seed record waits for a run
		// whose server actually rolled.
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed recreate of an unlisted worker stops before the next rolls", async () => {
		const { main } = checkout();
		const data = checkout();
		// Only worker-b is a runner on the board; worker-a recreates holdless and its
		// recreate fails: the roll stops before worker-b.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [onlyB()],
			upBy: { "worker-a": { code: 1, out: "boom" } },
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait worker-a failed: boom",
		);
		expect(f.calls).not.toContain(UP_SVC("worker-b"));
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed recreate leaves the seed record unwritten", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			upBy: { "worker-a": { code: 1, out: "container worker-a exited (1)" } },
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed start with no board leaves the seed record unwritten", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: "",
			up: 1,
			upOut: "boom",
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait failed: boom",
		);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a start with no board records the seed", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: "",
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The start records the seed, and the deploy record rides the settle.
		expect(f.seedWrites).toHaveLength(2);
		expect(f.seedWrites.at(-1)).toBe(DEPLOYED(main));
	}, 60_000);

	test("a legacy stop leaves the seed record unwritten", async () => {
		const { main } = checkout();
		const data = checkout();
		// No runner API: the legacy whole-board flow, and its compare fails.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			imagesCode: 1,
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a seed-failed run whose server hold expires exits 1 without a recreate", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [stl(0, 0, 1)], // the local hold never reaches zero turns
			seedCode: 1,
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		// The expired local hold waits for a later run: no server recreate, no seed
		// record, and every hold released so queued cards start again. The waits
		// are the canary poll, then 120 local polls.
		expect(f.waits).toEqual([5_000, ...Array(120).fill(30_000)]);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		expect(f.seedWrites).toEqual([]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
		expect(f.logs.join("\n")).toContain(
			"local keeps a turn after 60 min: the holds end, and the server step waits for a later run",
		);
	}, 60_000);

	test("a server hold that expires waits for a later run without a recreate", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [stl(0, 0, 1)], // the local hold never reaches zero turns
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f c.yml"], f.deps)).toBe(0);
		// The local hold expired, so the server step and the whole-stack up wait for
		// a later run: the success line does not print. The waits are the canary
		// poll, then 120 local polls.
		expect(f.waits).toEqual([5_000, ...Array(120).fill(30_000)]);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		expect(f.calls).not.toContain(COUNT);
		expect(f.logs.join("\n")).not.toContain("the stack runs main at");
		expect(f.logs.join("\n")).toContain(
			"the server step waits for a later run",
		);
	}, 60_000);

	test("a failed whole-stack up stops the run and leaves the seed unwritten", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			// The per-service recreates succeed; only the whole-stack up fails.
			upBy: {
				"worker-a": { code: 0 },
				"worker-b": { code: 0 },
				server: { code: 0 },
			},
			up: 1,
			upOut: "boom",
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait failed: boom",
		);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a worker that vanishes from the runner list mid-hold keeps polling", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// The probe lists worker-a with a running turn (it holds); every later read
		// drops worker-a entirely (the board restarted and lost its hold). The roll
		// keeps polling instead of treating the vanished runner as idle, and waits
		// for a later run. The wait clock is 7 h old, so the hold phase runs.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(1, 0), onlyB(), onlyB()],
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"worker-a keeps a turn after 60 min: its hold ends, and its restart waits for a later run",
		);
		expect(f.calls).not.toContain(UP_SVC("worker-a"));
	}, 60_000);

	test("a worker with no url in the runner list rolls without a health probe", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const noUrl = JSON.stringify({
			drainUntil: null,
			drainCommits: null,
			preparing: 0,
			runners: [
				{ id: "worker-a", url: null, until: null, turns: 0 },
				{ id: "local", url: null, until: null, turns: 0 },
			],
		});
		const f = fakes({ newImage: true, running: RUNNING3, gets: [noUrl] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// Nothing can answer a health probe for a runner without a url, so the roll
		// skips the wait instead of stopping on a probe that cannot succeed.
		expect(f.calls).not.toContain(HEALTH);
		expect(f.calls).toContain(UP_SVC("worker-a"));
	}, 60_000);

	/** A GET /api/drain answer with the microVM runner and its turn count. */
	const vmBoard = (turns: number) =>
		JSON.stringify({
			drainUntil: null,
			drainCommits: null,
			preparing: 0,
			runners: [
				{ id: "vm-runner", url: "http://vm-runner:8787", until: null, turns },
				{ id: "local", url: null, until: null, turns: 0 },
			],
		});
	const VM_BUILD = "compose -f c.yml build vm-runner";

	test("a running vm-runner builds its own target before the compare, rolls like a worker, and detaches in its own container", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// Idle when it rolls; a VM turn starts before the server step's fresh read.
		const f = fakes({
			newImage: true,
			running: "server\nvm-runner",
			gets: [vmBoard(0), vmBoard(1)],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			// The server build leaves the vm-runner image untouched: without its own
			// build the compare below reads its old image and it never rolls.
			VM_BUILD,
			GET,
			CFGJSON,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("vm-runner"),
			// Idle at the check, so the vm-runner rolls with no hold; a VM turn
			// starts before the server step's fresh read and detaches instead.
			DETACHED_SVC("vm-runner"),
			UP_SVC("vm-runner"),
			HEALTH,
			...COMPARE_SVC("server"),
			// The server step holds local for the restart window; its fresh read
			// sees the vm-runner busy, so holdWorkers holds it (local skips) and
			// the detach in its own container keeps the turn alive across the
			// recreate.
			HOLD,
			GET,
			HOLD,
			DETACH_SVC("vm-runner"),
			UP_SVC("server"),
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		// No canary on microVM targets: the vm-runner gets no image read, no
		// roll hold and no canary (the sequence above has none of them).
		expect(f.calls).not.toContain(CANARY);
		expect(f.calls).not.toContain("inspect -f {{.Image}} vm-runner");
		// The holds are the restart window's: local first, then the vm-runner.
		expect(f.drains.filter((l) => l.includes("'POST'"))).toHaveLength(2);
		expect(postBody(f, 0)).toEqual({ runner: "local" });
		expect(postBody(f, 1)).toEqual({ runner: "vm-runner" });
	}, 60_000);

	test("a vm-runner image that does not build stops the run before any hold or recreate", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const side = checkout();
		bump(side.ci, "2.0.0");
		delete process.env.OTTR_VERSION;
		// The tag must sit on the commit the run deploys: bump moved origin/main,
		// so tag the fetched ref, not main's own (still behind) HEAD.
		must(main, "fetch", "-q", "origin", "main");
		must(main, "tag", "v2.3.4", "origin/main");
		const f = fakes({
			newImage: true,
			running: "server\nvm-runner",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
			vmBuild: 1,
			gets: [vmBoard(0)],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// The vm build runs after the server build and before the CI gate, so a
		// failed vm build stops before the gate's container changes: no sidecar
		// deploy, no seed, no roll. Both main builds carried main's version stamp.
		expect(f.calls).toEqual([PS, BUILD, VM_BUILD]);
		expect(f.buildStamps).toEqual(["v2.3.4", "v2.3.4"]);
		expect(f.calls).not.toContain(SIDE_BUILD);
		expect(f.logs).toContain("kvm build failed");
		expect(f.logs).toContain(
			"stopped: the vm-runner image does not build; the stack keeps the old one",
		);
	}, 60_000);

	test("a failed seed-only restart stops the run", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			newImage: false,
			running: RUNNING3,
			gets: [st(0, 0)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			restart: 1,
			restartOut: "restart failed",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.calls).toContain(RESTART);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose restart server failed: restart failed",
		);
	}, 60_000);

	test("the detach script fails closed on a 404 with the HTTP status", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(1, 0)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		const scripts = new Set<string>();
		const docker: Deps["docker"] = (...a) => {
			if (a.at(-2) === "-e") scripts.add(a.at(-1)!);
			return f.deps.docker(...a);
		};
		await updateImage(
			main,
			["-f c.yml"],
			{ ...f.deps, docker },
			{
				ALATE_DATA: data.main,
			},
		);
		const detach = [...scripts].find((s) => s.includes("'/detach'"))!;
		// An old worker image answers 404: the script prints the status and exits 1,
		// so the run's deferred log can name the reason.
		expect(
			await runOnBoard(detach, () => new Response("", { status: 404 })),
		).toEqual({ code: 1, out: "HTTP 404" });
		// A ok answer prints nothing and exits 0.
		expect(await runOnBoard(detach, () => new Response("ok"))).toEqual({
			code: 0,
			out: "",
		});
	}, 60_000);

	test("a refused local hold stops the server step before any worker hold", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0)],
			// The hold phase's first hold is local's, and it is refused. The wait
			// clock is 7 h old, so the hold phase runs.
			hold: [1],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board cannot hold local: HTTP 404",
		);
		// The run stops at once: the workers keep no hold, and no restart runs.
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		expect(f.calls).not.toContain(DETACH_SVC("worker-a"));
		expect(postBody(f, 0)).toEqual({ runner: "local" });
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed fresh read after the local hold stops the server step", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0), "!fail"], // the probe answers, the hold phase's fresh read fails
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board's runners cannot be read: the hold on local lapses 30 min after the last renewal",
		);
		// The local hold released, and the run stopped before the worker holds.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a busy local logs its note once, and the restart follows on the next poll", async () => {
		const { main } = checkout();
		const data = checkout();
		// local stays busy across one renewal, then drains: the note prints once,
		// and the renewal names local again. The wait clock is 7 h old, so the
		// hold phase runs and local drains under its hold.
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 1), stl(0, 0, 1), stl(0, 0, 0)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.logs.filter((l) => l.includes("still runs its turns"))).toEqual([
			"local still runs its turns: the server restart follows when they finish",
		]);
		expect(f.waits).toEqual([30_000, 30_000]);
		// Posts: the local hold, its two renewals, then one hold per worker. The
		// local runner never takes a worker hold or a detach: it is the server's
		// own child.
		expect(postBody(f, 1)).toEqual({ runner: "local" });
		expect(f.drains.filter((l) => l.includes("'POST'"))).toHaveLength(5);
		expect(f.calls).not.toContain(DETACH_SVC("local"));
		expect(f.calls).toContain(RESTART);
	}, 60_000);

	test("a failed read mid-wait stops the server step and releases local", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 1), "!fail"], // the first wait poll's read fails
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board's runners cannot be read: the hold on local lapses 30 min after the last renewal",
		);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a refused local renewal defers the server step, and every hold releases", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 1), stl(0, 0, 1)], // local keeps its turn
			hold: [0, 1], // the initial hold is accepted, the renewal is refused
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"the board cannot hold local any more: the holds end, and the server step waits for a later run",
		);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		// The kept clock stays: the deferral's report read it and wrote nothing.
		expect(f.seedWrites).toEqual([]);
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
	}, 60_000);

	test("a busy local defers the idle-first server step, and every hold releases", async () => {
		const { main } = checkout();
		const data = checkout();
		// Idle-first: each worker is held only from its recreate to the canary's
		// end, and the server step holds local for the restart window; the fresh
		// read under that hold finds local busy — the step releases every hold
		// and defers to a later run.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 1)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).toContain(UP_SVC("worker-a"));
		expect(f.calls).toContain(UP_SVC("worker-b"));
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		// The roll holds worker-a and worker-b until the canary, and the canary
		// poll renews both; then the local hold is the server step's first act,
		// before the fresh read.
		expect(postBody(f, 4)).toEqual({ runner: "local" });
		expect(f.drains.filter((l) => l.includes("'POST'"))).toHaveLength(5);
		expect(f.logs.join("\n")).toContain(
			"local runs turns: the restart waits for an idle run",
		);
		// The deferral released the local hold and both worker holds, so the
		// queued cards start again.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
		// The wait clock starts after the 5 s canary poll.
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000)]);
	}, 60_000);

	test("a local turn that appears after the hold defers the step and releases every hold", async () => {
		const { main } = checkout();
		const data = checkout();
		// The check-then-act gap: the first read says local is idle, but a merge
		// turn starts in the seconds before the server step. The step holds
		// local first, so the turn cannot start under the hold — the fresh read
		// under the hold sees it, and the step defers instead of killing it.
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [stl(0, 0, 0), stl(0, 0, 1)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			`compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit`,
			"compose -f c.yml ps -q alate",
			"inspect -f {{.Config.Image}} alate123",
			`compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`,
			RESULTS_RM,
			RM_SEEDFAIL,
			GET,
			CAT_WAIT,
			...COMPARE_SVC("worker-a"),
			DETACHED_SVC("worker-a"),
			...IMAGE_ID_SVC("worker-a"),
			TAG_PREVIOUS_SVC("worker-a"),
			HOLD,
			UP_SVC("worker-a"),
			HEALTH,
			...COMPARE_SVC("worker-b"),
			DETACHED_SVC("worker-b"),
			...IMAGE_ID_SVC("worker-b"),
			TAG_PREVIOUS_SVC("worker-b"),
			HOLD,
			UP_SVC("worker-b"),
			HEALTH,
			CANARY,
			HOLD,
			HOLD,
			CANARY_GET,
			RM_ROLLBACK,
			FREE,
			FREE,
			RMI_PREVIOUS_SVC("worker-a"),
			RMI_PREVIOUS_SVC("worker-b"),
			...COMPARE_SVC("server"),
			// The local hold lands before the fresh read; the read finds the
			// turn, and the deferral releases every hold (the three DELETEs).
			// No prune: the deferred run ends with the wait report.
			HOLD,
			GET,
			FREE,
			FREE,
			FREE,
			CAT_WAIT,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000),
			WAIT,
			CAT_BUILD,
			WAIT_RECORD_ANY,
		]);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		// The canary's roll holds and their renewal in the canary poll come first;
		// the local hold was the server step's first act, before the fresh read.
		expect(postBody(f, 4)).toEqual({ runner: "local" });
		expect(f.drains.filter((l) => l.includes("'POST'"))).toHaveLength(5);
		expect(f.logs.join("\n")).toContain(
			"local runs turns: the restart waits for an idle run",
		);
		// Every hold released: local's own, and the workers the step never held.
		const deletes = f.drains.filter((l) => l.includes("'DELETE'"));
		expect(deletes.some((l) => l.includes("local"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-a"))).toBe(true);
		expect(deletes.some((l) => l.includes("worker-b"))).toBe(true);
		expect(f.seedWrites).toEqual([WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000)]);
	}, 60_000);

	test("a deferred restart still records a partial seed's commit in the seed phase", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [stl(0, 0, 0), stl(0, 0, 1)],
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			seedCode: 1,
			seedResults: JSON.stringify({
				fatal: false,
				items: [
					{
						item: "user/omp/agent/skills/slow",
						status: "rejected",
						rule: "SC2",
					},
					{
						item: "user/omp/agent/skills/rest",
						status: "unchanged",
						rule: null,
					},
				],
			}),
			seedRulesResults: JSON.stringify({
				fatal: false,
				items: [{ item: "a.md", status: "unchanged", rule: null }],
			}),
		});
		expect(
			await updateImage(main, ["-f c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The deferral stands: no restart, the wait report written (its clock
		// after the 5 s canary poll).
		expect(f.calls).not.toContain(RESTART);
		expect(f.seedWrites).toEqual([
			write,
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 5_000),
		]);
		// The commit recorded in the seed phase: the next run will not re-seed.
		const next = fakes({ seedRecord: head });
		expect(
			await updateImage(main, ["-f c.yml"], next.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(next.seedRuns).toEqual([]);
	}, 60_000);

	test("a refused worker hold in the server step stops the run", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			running: RUNNING3,
			gets: [st(0, 0), stl(0, 0, 0)], // local is idle, so the wait ends at once
			hold: [0, 1], // local holds, worker-a's hold is refused
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			waitSince: String(Date.UTC(2026, 9, 16) - 7 * 60 * 60_000),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"stopped: the board cannot hold worker-a: HTTP 404",
		);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).not.toContain(UP);
		expect(f.calls).not.toContain(DETACH_SVC("worker-a"));
		expect(f.seedWrites).toEqual([]);
	}, 60_000);

	test("a failed server recreate stops the run and leaves the seed unwritten", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const data = checkout();
		const f = fakes({
			newImage: true,
			running: RUNNING3,
			gets: [st(0, 0)],
			upBy: {
				"worker-a": { code: 0 },
				"worker-b": { code: 0 },
				server: { code: 1, out: "boom" },
			},
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.calls).toContain(UP_SVC("server"));
		expect(f.calls).not.toContain(UP);
		expect(f.logs.join("\n")).toContain(
			"stopped: docker compose up --wait server failed: boom",
		);
		expect(f.seedWrites).toEqual([]);
	}, 60_000);
});

describe("arch-review survivor kills", () => {
	test("a failed ps reports docker's own error text", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ psCode: 1 });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"docker compose ps failed: Cannot connect to the Docker daemon",
		);
	}, 60_000);

	test("a listed server is counted before the restart", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ running: "worker\nserver" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			SERVER,
			MANIFEST,
			"compose -f c.yml images -q server",
			"compose -f c.yml config --images server",
			"image inspect -f {{.Id}} ottr-worker:local",
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).not.toContain("no running board");
	}, 60_000);

	test("a failed up --wait reports docker's own error text", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ up: 1, upOut: "dependency failed to start" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"docker compose up --wait failed: dependency failed to start",
		);
	}, 60_000);
});

describe("board seed", () => {
	const DATA_READ =
		"compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit";
	const ALATE_PS = "compose -f c.yml ps -q alate";
	const ALATE_INSPECT = "inspect -f {{.Config.Image}} alate123";
	const DOCKER_PS = "ps --filter name=^/?alate$ --format {{.Image}}";
	const RESTART = "compose -f c.yml restart server";
	const unrecorded = "0".repeat(40);

	test("an unrecorded data-repo head seeds the agent layer once and records the commit", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		const seedRun = `compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`;
		expect(f.seedRuns).toEqual([seedRun]);
		expect(f.seedWrites).toEqual([write, DEPLOYED(main)]);
		// A seeded layer joins the image change as a restart reason: the hold happens, and
		// a server that keeps its image restarts after up.
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			DATA_READ,
			ALATE_PS,
			ALATE_INSPECT,
			seedRun,
			RESULTS_RM,
			RM_SEEDFAIL,
			GET,
			...COMPARE,
			HOLD,
			COUNT,
			UP,
			RESTART,
			// The record lands after the restart: a run that ends early leaves it
			// unwritten, so the next run seeds again and retries.
			write,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain(
			`board agent layer seeded at ${head.slice(0, 12)}`,
		);
		expect(drainBody(f)).toEqual({
			commits: [`board agent layer seed ${head.slice(0, 12)}`],
		});
		// The discovered image reached only the compose child, not the run's environment.
		expect(process.env.ALATE_IMAGE).toBeUndefined();
	}, 60_000);

	test("a recorded head the data repo already has seeds nothing", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ seedRecord: head });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.seedRuns).toEqual([]);
		expect(f.seedWrites).toEqual([DEPLOYED(main)]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			DATA_READ,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain(
			`board agent layer current at ${head.slice(0, 12)}`,
		);
	}, 60_000);

	test("a failed seed run writes no record, but the deploy itself still completes", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
			seedCode: 1,
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.seedWrites).toEqual([DEPLOYED(main)]);
		const log = f.logs.join("\n");
		expect(log).toContain("board seed failed: the seed step failed");
		expect(log).toContain("the stack runs main at");
		expect(f.calls.slice(-4)).toEqual([DEPLOYED(main), ...KEEP_PASS, PRUNE]);
	}, 60_000);

	test("a failed seed exits 1 even when running turns hold the restart", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
			seedCode: 1,
			turns: "2",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		const log = f.logs.join("\n");
		expect(log).toContain("board seed failed: the seed step failed");
		expect(log).toContain("2 turns run: the restart waits for a later run");
		expect(f.calls).not.toContain(UP);
	}, 60_000);

	test("a seed with no alate image anywhere fails and names the env file", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ seedRecord: unrecorded });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.seedRuns).toEqual([]);
		expect(f.seedWrites).toEqual([DEPLOYED(main)]);
		expect(f.logs.join("\n")).toContain("set ALATE_IMAGE in the env file");
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			DATA_READ,
			ALATE_PS,
			DOCKER_PS,
			CAT_SEEDFAIL,
			SEEDFAIL_WRITE({
				since: Date.UTC(2026, 9, 16),
				commit: head,
				text: "no alate image found; set ALATE_IMAGE in the env file",
			}),
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("the docker ps fallback takes only the container named exactly alate", async () => {
		const { main } = checkout();
		const data = checkout();
		// Docker lists newer containers first: the substring matches come before alate.
		const others = [
			{ name: "translate-api", image: "evil:1" },
			{ name: "my-alate-test", image: "evil:2" },
		];
		const f = fakes({
			seedRecord: unrecorded,
			containers: [...others, { name: "alate", image: "alate:good" }],
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.seedImages).toEqual(["alate:good"]);

		// Only substring matches: no image, and the seed never runs.
		const none = fakes({ seedRecord: unrecorded, containers: others });
		expect(
			await updateImage(main, ["-f", "c.yml"], none.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(none.seedRuns).toEqual([]);
		expect(none.logs.join("\n")).toContain("set ALATE_IMAGE in the env file");
	}, 60_000);

	test("a seed with a changed server image holds, and the recreate restarts it without another restart call", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({
			newImage: true,
			turns: ["1", "0"],
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).not.toContain(RESTART);
		expect(f.calls).toContain(HOLD);
		// The recreate counts as the board taking the seed, so the record follows up,
		// and the deploy record rides the settle.
		expect(f.calls.slice(-5)).toEqual([
			`compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a seed whose restart waits for a later run seeds and restarts on the next run", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		// Run 1: the board never goes idle, so the hold lapses and the restart waits.
		const busy = fakes({
			turns: ["1"],
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], busy.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(busy.seedRuns).toHaveLength(1);
		// The record stays unwritten: the next run must seed again and restart then.
		// The deferral starts the wait clock after the run's own hour of polls.
		expect(busy.seedWrites).toEqual([
			WAIT_WRITE(Date.UTC(2026, 9, 16) + 60 * 60_000),
		]);
		expect(busy.calls).not.toContain(UP);
		expect(busy.calls).not.toContain(RESTART);
		// Run 2: an idle board — the retry seeds, restarts, and records the commit.
		const idle = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], idle.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(idle.seedRuns).toHaveLength(1);
		expect(idle.seedWrites).toEqual([
			`compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`,
			DEPLOYED(main),
		]);
		expect(idle.calls).toContain(RESTART);
	}, 60_000);

	test("an environment without a data source skips the seed entirely", async () => {
		const { main } = checkout();
		const f = fakes();
		expect(await updateImage(main, ["-f", "c.yml"], f.deps, {})).toBe(0);
		expect(f.seedRuns).toEqual([]);
		expect(f.seedWrites).toEqual([DEPLOYED(main)]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain(
			"no ALATE_DATA or ALATE_DATA_REPO in the environment",
		);
	}, 60_000);

	test("ALATE_DATA wins over ALATE_DATA_REPO, and the repo is never read", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ seedRecord: head });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
				ALATE_DATA_REPO: "example/repo",
			}),
		).toBe(0);
		expect(f.seedRuns).toEqual([]);
		expect(f.seedWrites).toEqual([DEPLOYED(main)]);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			DATA_READ,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
		expect(f.logs.join("\n")).toContain("ALATE_DATA wins over ALATE_DATA_REPO");
	}, 60_000);

	/** Runs `run` with GitHub served from `dir`: real git, with each `https://github.com/<name>`
	 *  rewritten to `<dir>/<name>` (url.insteadOf). Returns the argv of each ls-remote. */
	async function fromLocalGitHub(
		dir: string,
		run: () => Promise<void>,
	): Promise<string[][]> {
		const remotes: string[][] = [];
		mock.module("../src/worktree.ts", () => ({
			...realWorktree,
			git: (args: string[], cwd: string, timeoutMs?: number) => {
				if (args.includes("ls-remote")) remotes.push(args);
				return realGit(
					["-c", `url.${dir}/.insteadOf=https://github.com/`, ...args],
					cwd,
					timeoutMs,
				);
			},
		}));
		try {
			await run();
		} finally {
			mock.module("../src/worktree.ts", () => ({ ...realWorktree }));
		}
		return remotes;
	}

	test("ALATE_DATA_REPO seeds the head of its GitHub branch, with the token only in the env", async () => {
		const { main } = checkout();
		const data = checkout();
		const github = join(root, String(fixtures++));
		must(
			root,
			"clone",
			"-q",
			"--bare",
			data.origin,
			join(github, "example", "data"),
		);
		const head = must(data.main, "rev-parse", "HEAD");
		// A second branch whose head differs from main's: the @ref picks it.
		must(data.main, "commit", "-q", "--allow-empty", "-m", "b");
		const other = must(data.main, "rev-parse", "HEAD");
		must(
			data.main,
			"push",
			"-q",
			join(github, "example", "data"),
			"HEAD:refs/heads/seed",
		);
		const token = "tok-never-in-argv";
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		const g = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		const remotes = await fromLocalGitHub(github, async () => {
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA_REPO: "example/data",
					GH_TOKEN: token,
				}),
			).toBe(0);
			expect(
				await updateImage(main, ["-f", "c.yml"], g.deps, {
					ALATE_DATA_REPO: "example/data@seed",
				}),
			).toBe(0);
		});
		expect(remotes).toEqual([
			[
				"-c",
				"credential.helper=!f(){ echo username=x-access-token; echo password=$GH_TOKEN; };f",
				"ls-remote",
				"https://github.com/example/data",
				"refs/heads/main",
			],
			["ls-remote", "https://github.com/example/data", "refs/heads/seed"],
		]);
		expect(remotes.flat().join(" ")).not.toContain(token);
		// No ref means main; the board-seed gets the repo value as written.
		expect(f.seedRuns).toEqual([
			`compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} board-seed --repo example/data`,
		]);
		expect(f.seedWrites).toEqual([
			`compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`,
			DEPLOYED(main),
		]);
		expect(g.seedRuns).toEqual([
			`compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} board-seed --repo example/data@seed`,
		]);
		expect(g.seedWrites).toEqual([
			`compose -f c.yml exec -T server sh -c printf %s '${other}' > /etc/ottr/seed-commit`,
			DEPLOYED(main),
		]);
	}, 60_000);

	test("an ALATE_DATA_REPO that ls-remote cannot read fails the seed, but the deploy completes", async () => {
		const { main } = checkout();
		const data = checkout();
		const github = join(root, String(fixtures++));
		must(
			root,
			"clone",
			"-q",
			"--bare",
			data.origin,
			join(github, "example", "data"),
		);
		// A missing branch: ls-remote exits 0 with no line. A missing repo: ls-remote exits non-zero.
		const runs = ["example/data@nope", "example/gone"].map((repo) => ({
			repo,
			f: fakes({ seedRecord: unrecorded, alatePs: "alate123" }),
		}));
		await fromLocalGitHub(github, async () => {
			for (const { repo, f } of runs)
				expect(
					await updateImage(main, ["-f", "c.yml"], f.deps, {
						ALATE_DATA_REPO: repo,
					}),
				).toBe(1);
		});
		for (const { repo, f } of runs) {
			expect(f.seedRuns).toEqual([]);
			expect(f.seedWrites).toEqual([DEPLOYED(main)]);
			expect(f.calls).toEqual([
				PS,
				BUILD,
				GET,
				CFGJSON,
				CAT_SEEDFAIL,
				SEEDFAIL_WRITE({
					since: Date.UTC(2026, 9, 16),
					commit: "",
					text: `git ls-remote ${repo.split("@")[0]} failed`,
				}),
				GET,
				...COMPARE,
				COUNT,
				UP,
				DEPLOYED(main),
				...KEEP_PASS,
				PRUNE,
			]);
			expect(f.logs.join("\n")).toContain(
				`board seed failed: git ls-remote ${repo.split("@")[0]} failed`,
			);
		}
	}, 60_000);

	test("the seed token probe writes the expiry (or none) to seed-token-expires, and never logs the token", async () => {
		const { main } = checkout();
		const data = checkout();
		const github = join(root, String(fixtures++));
		must(
			root,
			"clone",
			"-q",
			"--bare",
			data.origin,
			join(github, "example", "data"),
		);
		const token = "tok-never-in-argv";
		const head = must(data.main, "rev-parse", "HEAD");
		const iso = "2027-10-30T00:00:00.000Z";
		const expiryRun = (
			githubApi: Deps["githubApi"],
			o?: Parameters<typeof fakes>[0],
		) => {
			const f = fakes({
				seedRecord: unrecorded,
				alatePs: "alate123",
				alateInspect: "alate:current",
				...o,
			});
			f.deps.githubApi = githubApi;
			return f;
		};
		const header = (h: string) => async () =>
			new Response("{}", {
				status: 200,
				headers: { "github-authentication-token-expiration": h },
			});
		const dated = expiryRun(header("2027-10-30 00:00:00 UTC"));
		const undated = expiryRun(async () => new Response("{}", { status: 200 }));
		const badDate = expiryRun(header("not a date"));
		const refused = expiryRun(async () => new Response("{}", { status: 403 }));
		const thrown = expiryRun(async () => {
			throw new Error("offline");
		});
		await fromLocalGitHub(github, async () => {
			for (const f of [dated, undated, badDate, refused, thrown])
				expect(
					await updateImage(main, ["-f", "c.yml"], f.deps, {
						ALATE_DATA_REPO: "example/data",
						GH_TOKEN: token,
					}),
				).toBe(0);
		});
		expect(dated.seedWrites).toEqual([
			`compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`,
			`compose -f c.yml exec -T server sh -c printf %s '${iso}' > /etc/ottr/seed-token-expires`,
			DEPLOYED(main),
		]);
		expect(dated.logs.join("\n")).toContain(`board seed token expires ${iso}`);
		expect(undated.seedWrites.at(-2)).toBe(
			"compose -f c.yml exec -T server sh -c printf %s 'none' > /etc/ottr/seed-token-expires",
		);
		expect(undated.logs.join("\n")).toContain("board seed token expires none");
		for (const f of [badDate, refused, thrown]) {
			expect(f.seedWrites.some((l) => l.includes("seed-token-expires"))).toBe(
				false,
			);
			expect(f.logs.join("\n")).toContain(
				"board seed token expiry check failed",
			);
		}
		for (const f of [dated, undated, badDate, refused, thrown])
			expect(f.logs.join("\n")).not.toContain(token);
	}, 60_000);

	const SEED_BASE = {
		seedRecord: unrecorded,
		alatePs: "alate123",
		alateInspect: "alate:current",
	};

	test("a partial seed records the commit, writes the left-out items, and seeds nothing again", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const results = JSON.stringify({
			fatal: false,
			error: null,
			items: [
				{ item: "user/omp/agent/skills/demo", status: "updated", rule: null },
				{
					item: "user/omp/agent/skills/ghost-editor",
					status: "unchanged",
					rule: null,
				},
				{
					item: "user/omp/agent/skills/tiktok",
					status: "unchanged",
					rule: null,
				},
				{
					item: "user/agents/skills/ffmpeg-skill",
					status: "rejected",
					rule: "hidden character U+200D",
					at: "SKILL.md:7",
				},
				{
					item: "user/agents/skills/shorts",
					status: "rejected",
					rule: "incomplete dependency coverage",
				},
				{
					item: "user/omp/agent/skills/slow",
					status: "inconclusive",
					rule: null,
				},
			],
		});
		const partial = {
			commit: head,
			since: Date.UTC(2026, 9, 16),
			count: 3,
			items: [
				{
					name: "user/agents/skills/ffmpeg-skill",
					rule: "hidden character U+200D",
				},
				{
					name: "user/agents/skills/shorts",
					rule: "incomplete dependency coverage",
				},
				{ name: "user/omp/agent/skills/slow", rule: "inconclusive" },
			],
		};
		const f = fakes({
			...SEED_BASE,
			seedCode: 1,
			seedResults: results,
			seedRulesResults: JSON.stringify({
				fatal: false,
				items: [{ item: "a.md", status: "unchanged", rule: null }],
			}),
			seedFailRecord: JSON.stringify({
				since: 1,
				commit: "a".repeat(40),
				text: "old failure",
			}),
			seedPartialRecord: JSON.stringify({
				commit: "b".repeat(40),
				since: 5,
				count: 1,
				items: [{ name: "old", rule: "old rule" }],
			}),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.seedRuns).toEqual([
			`compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`,
		]);
		// The write replaced the earlier partial record; the failure record cleared.
		expect(f.seedPartialRecords).toEqual([
			`compose -f c.yml run --rm --no-deps --entrypoint sh board-seed -c printf %s '${JSON.stringify(partial)}' > /etc/ottr/seed-partial`,
		]);
		expect(seedPartialRecordOf(f)).toEqual(partial);
		expect(f.seedPartialState.value).toBe(JSON.stringify(partial));
		expect(f.seedFailState.value).toBe("");
		// The partial seed counts as done: the deploy settles and records the commit.
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		// The seed phase wrote the commit already; recordSeed rewrites it after the
		// restart settles.
		expect(f.seedWrites).toEqual([write, write, DEPLOYED(main)]);
		const log = f.logs.join("\n");
		expect(log).toContain(
			`board seed partial at ${head.slice(0, 12)}: 3 items left out: user/agents/skills/ffmpeg-skill, user/agents/skills/shorts, user/omp/agent/skills/slow`,
		);
		expect(log).not.toContain("board seed failed");
		// The next run reads the recorded commit and runs no board-seed again.
		const next = fakes({ seedRecord: head });
		expect(
			await updateImage(main, ["-f", "c.yml"], next.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(next.seedRuns).toEqual([]);
	}, 60_000);

	test("a stale results file from an earlier run cannot classify a later failed seed", async () => {
		const { main } = checkout();
		const data = checkout();
		// Run 1: a partial seed leaves its per-run results file in the volume.
		const first = fakes({
			...SEED_BASE,
			seedCode: 1,
			seedResults: JSON.stringify({
				fatal: false,
				items: [{ item: "user/old", status: "rejected", rule: "old" }],
			}),
			seedRulesResults: JSON.stringify({
				fatal: false,
				items: [{ item: "a.md", status: "unchanged", rule: null }],
			}),
			rawSeedPaths: true,
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], first.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		const stalePath =
			/ALATE_PROVISION_RESULTS=(\/etc\/ottr\/seed-results-[^ ]+\.json)/.exec(
				first.seedRuns[0] ?? "",
			)?.[1] ?? "";
		expect(stalePath).toMatch(/^\/etc\/ottr\/seed-results-\d+-\d+\.json$/);
		// Run 2 at a new commit: install-user crashes before it writes (a clone
		// failure), so the read for run 2's own path finds no file. The stale
		// answers are a VALID partial pair from run 1's path: if the two runs
		// shared one path, run 2 would classify partial and record the commit,
		// and the assertions below would fail. Isolation is what the test proves.
		const staleMain = JSON.stringify({
			fatal: false,
			items: [{ item: "user/old", status: "rejected", rule: "old" }],
		});
		const staleRules = JSON.stringify({
			fatal: false,
			items: [{ item: "a.md", status: "unchanged", rule: null }],
		});
		const data2 = checkout();
		const head2 = must(data2.main, "rev-parse", "HEAD");
		const second = fakes({
			...SEED_BASE,
			seedCode: 1,
			rawSeedPaths: true,
			seedResultsFor: (path) =>
				path === stalePath
					? staleMain
					: path === `${stalePath}.rules.json`
						? staleRules
						: undefined,
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], second.deps, {
				ALATE_DATA: data2.main,
			}),
		).toBe(1);
		// Run 2 never read run 1's paths: every board-seed cat named run 2's own files.
		const reads = second.calls.filter((l) =>
			l.includes("--entrypoint sh board-seed -c cat "),
		);
		expect(reads.length).toBe(2);
		expect(reads.every((l) => !l.includes(stalePath))).toBe(true);
		// The stale file stayed stale: the red path, no commit record, no record write.
		expect(second.seedFailRecords).toHaveLength(1);
		expect(seedFailRecordOf(second)).toEqual({
			since: Date.UTC(2026, 9, 16),
			commit: head2,
			text: "the seed step failed",
		});
		expect(second.seedPartialRecords).toEqual([]);
		expect(second.seedWrites.filter((l) => l.includes("seed-commit"))).toEqual(
			[],
		);
	}, 60_000);

	test("the sync read precedes the clearing main read, so a real partial classifies", async () => {
		const { main } = checkout();
		const data = checkout();
		// The volume models the real files: the main read's exec deletes all three,
		// so a main-first order would leave the external read empty and fail the
		// seed. The external file is the proof the classifier reads; the nested
		// rules file rides along, written by install-user itself.
		const volume = new Map<string, string>([
			[
				"<results>",
				JSON.stringify({
					fatal: false,
					items: [{ item: "user/x", status: "rejected", rule: "r" }],
				}),
			],
			[
				"<results>.rules.json",
				JSON.stringify({
					fatal: false,
					items: [{ item: "a.md", status: "installed", rule: null }],
				}),
			],
			[
				"<results>.external-rules.json",
				JSON.stringify({
					fatal: false,
					items: [{ item: "a.md", status: "installed", rule: null }],
				}),
			],
		]);
		const f = fakes({ ...SEED_BASE, seedCode: 1, seedVolume: volume });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The partial verdict had its external proof, and the cleanup emptied the
		// volume.
		expect(f.seedPartialRecords).toHaveLength(1);
		expect(volume.size).toBe(0);
	}, 60_000);

	test("the compose seed entrypoint runs the rules sync for every non-fatal install-user outcome", () => {
		const command = entrypointRaw();
		// The seed runs in layer mode: without --layer (or ALATE_LAYER=1) install-user
		// does a flat install, and the partial outcome's required switch never happens.
		expect(command).toContain(
			"node install-user.mjs --home /etc/ottr/home --layer --force",
		);
		// The flat rules sync no longer rides install-user's exit alone: it runs
		// whenever install-user's results file says fatal false, so a partial seed's
		// commit is never recorded with the rules half missing. The guard is
		// whitespace-tolerant: writeProvisionResults pretty-prints the JSON.
		expect(command).toContain('grep -q \'"fatal": *true\' "$$R"');
		expect(command).not.toContain('"fatal":true');
		// The flat sync writes its own results file — distinct from install-user's
		// nested <results>.rules.json — which the classification reads as the proof
		// that the pipeline completed.
		expect(command).toContain(
			'ALATE_PROVISION_RESULTS="$$R.external-rules.json"',
		);
		// Both exit codes fold into one non-zero exit.
		expect(command).toContain("exit $$rc");
		expect(command.match(/\|\| rc=\$\$s/g)?.length).toBe(2);
		// Two sync invocations, both conditional: the fatal refusal skips the sync,
		// and without the results env the old success-only sequence holds.
		expect((command.match(/node sync\.mjs/g) ?? []).length).toBe(2);
		expect(command).toContain('elif [ "$$rc" -eq 0 ]');
	});

	test("the entrypoint's fatal guard reads Alate's pretty-printed results file", () => {
		const command = entrypointRaw().replaceAll("$$", "$");
		const pattern = /grep -q '([^']+)' "\$R"/.exec(command)?.[1] ?? "";
		const dir = mkdtempSync(join(tmpdir(), "ottr-1260-guard-"));
		try {
			// Alate's own serialization: JSON.stringify(payload, null, 2) plus a newline.
			const refusal = join(dir, "refused.json");
			writeFileSync(
				refusal,
				`${JSON.stringify({ fatal: true, error: "the run refused", items: [] }, null, 2)}\n`,
			);
			expect(Bun.spawnSync(["grep", "-q", pattern, refusal]).exitCode).toBe(0);
			// The compact spelling stays caught too.
			const compact = join(dir, "compact.json");
			writeFileSync(
				compact,
				JSON.stringify({ fatal: true, error: "the run refused", items: [] }),
			);
			expect(Bun.spawnSync(["grep", "-q", pattern, compact]).exitCode).toBe(0);
			// A clean run (fatal false) must not trip the guard.
			const clean = join(dir, "clean.json");
			writeFileSync(
				clean,
				`${JSON.stringify({ fatal: false, error: null, items: [] }, null, 2)}\n`,
			);
			expect(Bun.spawnSync(["grep", "-q", pattern, clean]).exitCode).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the compound seed command executes end to end", () => {
		// Un-double compose's dollars too, so the stub sees the shell command
		// exactly as the entry script runs it.
		const command = entrypointRaw().replaceAll("$$", "$");
		const dir = mkdtempSync(join(tmpdir(), "ottr-1260-exec-"));
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		// A stub node dispatches on the script name; the scenarios script its
		// behavior through env, so the real compound command runs end to end —
		// layer flag, fatal skip, per-item sync, external result path, exit fold —
		// without Docker.
		writeFileSync(
			join(bin, "node"),
			[
				"#!/bin/sh",
				'script="$1"; shift',
				'case "$script" in',
				"  install-user.mjs)",
				'    printf "%s\\n" "$*" > "$SEED_SANDBOX/install-args"',
				'    if [ -n "${INSTALL_RESULTS:-}" ]; then printf "%s\\n" "$INSTALL_RESULTS" > "${ALATE_PROVISION_RESULTS:?}"; fi',
				'    exit "${INSTALL_EXIT:-0}"',
				"    ;;",
				"  sync.mjs)",
				'    printf "%s\\n" "$*" > "$SEED_SANDBOX/sync-args"',
				'    if [ -n "${SYNC_RESULTS:-}" ]; then printf "%s\\n" "$SYNC_RESULTS" > "${ALATE_PROVISION_RESULTS:?}"; fi',
				'    exit "${SYNC_EXIT:-0}"',
				"    ;;",
				"esac",
				"exit 97",
			].join("\n"),
			{ mode: 0o755 },
		);
		const partial = JSON.stringify(
			{
				fatal: false,
				error: null,
				items: [
					{
						item: "user/omp/agent/skills/slow",
						status: "rejected",
						rule: "SC2",
					},
					{ item: "user/omp/plugins", status: "installed", rule: null },
				],
			},
			null,
			2,
		);
		const external = JSON.stringify(
			{
				fatal: false,
				error: null,
				items: [{ item: "a.md", status: "installed", rule: null }],
			},
			null,
			2,
		);
		const run = (scenario: {
			installExit: number;
			installResults?: string;
			syncExit?: number;
			syncResults?: string;
			withEnv?: boolean;
		}) => {
			const env: Record<string, string> = {
				PATH: `${bin}:${process.env.PATH}`,
				SEED_SANDBOX: dir,
			};
			if (scenario.withEnv !== false)
				env.ALATE_PROVISION_RESULTS = join(dir, "results.json");
			env.INSTALL_EXIT = String(scenario.installExit);
			if (scenario.installResults !== undefined)
				env.INSTALL_RESULTS = scenario.installResults;
			if (scenario.syncExit !== undefined) {
				env.SYNC_EXIT = String(scenario.syncExit);
				env.SYNC_RESULTS = scenario.syncResults ?? "";
			}
			return Bun.spawnSync(["sh", "-c", command], { env, cwd: dir });
		};
		try {
			// Fresh state per scenario: the stubs overwrite their arg files, but the
			// sync-args marker and the external result file must not leak between runs.
			const reset = () => {
				for (const f of [
					"install-args",
					"sync-args",
					"results.json.external-rules.json",
				])
					rmSync(join(dir, f), { force: true });
			};
			// Per-item failure: the sync runs and writes its own file; the exit folds
			// to non-zero, which is the classification trigger.
			reset();
			const perItem = run({
				installExit: 1,
				installResults: partial,
				syncExit: 0,
				syncResults: external,
			});
			expect(perItem.exitCode).toBe(1);
			// The layer flag reached install-user: the switch the outcome needs.
			expect(readFileSync(join(dir, "install-args"), "utf8")).toContain(
				"--layer",
			);
			expect(existsSync(join(dir, "sync-args"))).toBe(true);
			expect(
				readFileSync(join(dir, "results.json.external-rules.json"), "utf8"),
			).toContain('"fatal": false');
			// A fatal refusal skips the sync entirely: no args, no result file.
			reset();
			const fatal = run({
				installExit: 1,
				installResults: `${JSON.stringify({ fatal: true, error: "the run refused", items: [] }, null, 2)}\n`,
				syncExit: 0,
				syncResults: JSON.stringify({ fatal: false, items: [] }, null, 2),
			});
			expect(fatal.exitCode).toBe(1);
			expect(existsSync(join(dir, "sync-args"))).toBe(false);
			expect(existsSync(join(dir, "results.json.external-rules.json"))).toBe(
				false,
			);
			// A clean run folds to zero and still runs the sync.
			reset();
			const clean = run({
				installExit: 0,
				installResults: `${JSON.stringify({ fatal: false, error: null, items: [] }, null, 2)}\n`,
				syncExit: 0,
				syncResults: JSON.stringify({ fatal: false, items: [] }, null, 2),
			});
			expect(clean.exitCode).toBe(0);
			expect(existsSync(join(dir, "sync-args"))).toBe(true);
			// Manual run without the results env: the old success-only sequence.
			reset();
			const manualOk = run({ installExit: 0, withEnv: false });
			expect(manualOk.exitCode).toBe(0);
			expect(existsSync(join(dir, "sync-args"))).toBe(true);
			reset();
			const manualFail = run({ installExit: 1, withEnv: false });
			expect(manualFail.exitCode).toBe(1);
			expect(existsSync(join(dir, "sync-args"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	/** Runs a failing seed with the scripted results file and asserts today's red path. */
	async function expectFailedSeed(
		seedResults: string | undefined,
	): Promise<void> {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ ...SEED_BASE, seedCode: 1, seedResults });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		// The reads ran and could not answer: the red path stays today's path.
		expect(f.calls).toContain(RESULTS_READ);
		expect(f.calls).toContain(RESULTS_RULES_READ);
		expect(f.seedFailRecords).toHaveLength(1);
		expect(seedFailRecordOf(f)).toEqual({
			since: Date.UTC(2026, 9, 16),
			commit: head,
			text: "the seed step failed",
		});
		expect(f.seedWrites.filter((l) => l.includes("seed-commit"))).toEqual([]);
		expect(f.seedPartialRecords).toEqual([]);
		expect(f.logs.join("\n")).toContain(
			"board seed failed: the seed step failed",
		);
	}

	test("a seed run that leaves no results file fails like before", async () => {
		await expectFailedSeed(undefined);
	}, 60_000);

	test("a results file no JSON parser takes fails the seed", async () => {
		await expectFailedSeed("{not json");
	}, 60_000);

	test("a fatal flag, an unknown status, or a lone no-origin item fails", async () => {
		const fatalRun = async (seedResults: string): Promise<FakeRun> => {
			const { main } = checkout();
			const data = checkout();
			const f = fakes({ ...SEED_BASE, seedCode: 1, seedResults });
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(1);
			return f;
		};
		const fatal = await fatalRun(
			JSON.stringify({
				fatal: true,
				error: "install blew up",
				items: [{ item: "user/x", status: "rejected", rule: "r" }],
			}),
		);
		expect(fatal.seedFailRecords).toHaveLength(1);
		expect(fatal.seedPartialRecords).toEqual([]);
		const unknown = await fatalRun(
			JSON.stringify({
				fatal: false,
				items: [{ item: "user/x", status: "skipped" }],
			}),
		);
		expect(unknown.seedFailRecords).toHaveLength(1);
		expect(unknown.seedPartialRecords).toEqual([]);
		// A no-origin item is outside the card's partial scope: the seed fails.
		const { main: main2 } = checkout();
		const data2 = checkout();
		const head2 = must(data2.main, "rev-parse", "HEAD");
		const noOrigin = fakes({
			...SEED_BASE,
			seedCode: 1,
			seedResults: JSON.stringify({
				fatal: false,
				items: [
					{ item: "user/a", status: "unchanged" },
					{ item: "user/b", status: "no-origin" },
				],
			}),
		});
		expect(
			await updateImage(main2, ["-f", "c.yml"], noOrigin.deps, {
				ALATE_DATA: data2.main,
			}),
		).toBe(1);
		expect(seedFailRecordOf(noOrigin)).toEqual({
			since: Date.UTC(2026, 9, 16),
			commit: head2,
			text: "the seed step failed",
		});
		expect(noOrigin.seedPartialRecords).toEqual([]);
		expect(
			noOrigin.seedWrites.filter((l) => l.includes("seed-commit")),
		).toEqual([]);
	}, 60_000);

	test("a successful seed removes the failure and the stale partial record in one exec", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			...SEED_BASE,
			seedFailRecord: JSON.stringify({
				since: 1,
				commit: "a".repeat(40),
				text: "old failure",
			}),
			seedPartialRecord: JSON.stringify({
				commit: "b".repeat(40),
				since: 2,
				count: 1,
				items: [{ name: "old", rule: "old rule" }],
			}),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// One rm took both records; the deploy's own restart-wait rm is not the seed's.
		expect(f.calls.filter((l) => l.includes("rm -f /etc/ottr/seed"))).toEqual([
			RM_SEEDFAIL,
		]);
		expect(f.seedFailState.value).toBe("");
		expect(f.seedPartialState.value).toBe("");
		expect(f.seedFailRecords).toEqual([]);
		expect(f.seedPartialRecords).toEqual([]);
	}, 60_000);

	test("an old Alate that writes no results file seeds ok on exit 0", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes(SEED_BASE);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.seedRuns).toHaveLength(1);
		// Exit 0 decides ok on its own: the run never reads the results file.
		expect(
			f.calls.some((l) => l.includes("-c cat ") && l.includes("--entrypoint")),
		).toBe(false);
		// No record writes, and the clear now takes both records.
		expect(f.seedFailRecords).toEqual([]);
		expect(f.seedPartialRecords).toEqual([]);
		expect(f.calls).toContain(RM_SEEDFAIL);
	}, 60_000);

	test("a failed seed-partial write stays advisory and keeps the outcome", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = fakes({
			...SEED_BASE,
			seedCode: 1,
			seedResults: JSON.stringify({
				fatal: false,
				items: [{ item: "user/x", status: "rejected", rule: "r" }],
			}),
			seedRulesResults: JSON.stringify({
				fatal: false,
				items: [{ item: "a.md", status: "unchanged", rule: null }],
			}),
			seedPartialWriteCode: 1,
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.logs.join("\n")).toContain(
			"the seed-partial record write failed: the board cannot show the notice",
		);
		expect(f.seedPartialRecords).toHaveLength(1);
		expect(f.seedPartialState.value).toBe("");
		// The partial outcome stands: the commit record landed, and the red notice cleared.
		expect(f.seedWrites.some((l) => l.includes("seed-commit"))).toBe(true);
		expect(f.seedFailState.value).toBe("");
	}, 60_000);

	test("the partial record redacts secrets, control bytes and quotes, caps at 20 items, and drops a garbage commit", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const secret = "ghp_supersecretvalue99";
		const long = "x".repeat(250);
		const items = Array.from({ length: 25 }, (_, i) => ({
			item: `user/agents/skills/skill-${i}`,
			status: "rejected",
			rule:
				i === 0
					? `token ${secret} and\ncontrol\x00byte and it's quoted and ${long}`
					: `rule ${i}`,
		}));
		const f = fakes({
			...SEED_BASE,
			seedCode: 1,
			seedResults: JSON.stringify({ fatal: false, items }),
			seedRulesResults: JSON.stringify({
				fatal: false,
				items: [{ item: "a.md", status: "unchanged", rule: null }],
			}),
		});
		// The recipe's redaction model: secret-shaped env values never reach the record.
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
				GH_TOKEN: secret,
			}),
		).toBe(0);
		expect(f.seedPartialRecords).toHaveLength(1);
		const record = seedPartialRecordOf(f);
		expect(record.count).toBe(25);
		expect(record.items).toHaveLength(20);
		expect(record.commit).toBe(head);
		const text = f.seedPartialRecords[0]!;
		expect(text).not.toContain(secret);
		// The argv line's shell quotes are not payload; the record itself holds no quote.
		expect(JSON.stringify(record)).not.toContain("'");
		// No control byte, not even in its JSON escape, reaches the shell string.
		expect(text).not.toContain("\\n");
		expect(text).not.toContain("\\u0000");
		expect(text).not.toMatch(/\p{Cc}/u);
		for (const item of record.items) {
			expect(item.name.length).toBeLessThanOrEqual(200);
			expect(item.rule.length).toBeLessThanOrEqual(200);
		}
		expect(record.items[0]!.rule).toContain("and control byte and its quoted");
		// The log names the first 20 items only.
		const log = f.logs.join("\n");
		expect(log).toContain("user/agents/skills/skill-19");
		expect(log).not.toContain("user/agents/skills/skill-20");
		// A garbage sha records an empty commit: the record builder alone takes it.
		const g = fakes();
		await seedPartialRecord(
			g.deps,
			["-f", "c.yml"],
			"garbage",
			[{ name: "user/x", rule: "rejected" }],
			{},
		);
		expect(seedPartialRecordOf(g)).toEqual({
			commit: "",
			since: Date.UTC(2026, 9, 16),
			count: 1,
			items: [{ name: "user/x", rule: "rejected" }],
		});
	}, 60_000);
});

describe("classifySeedResults", () => {
	/** A clean rules-sync result: the pipeline completed with every rule installed. */
	const rulesOk = JSON.stringify({
		fatal: false,
		items: [{ item: "a.md", status: "unchanged", rule: null }],
	});
	test("exit 0 is ok whatever the results texts hold", () => {
		expect(classifySeedResults(0, null, null)).toEqual({ kind: "ok" });
		expect(classifySeedResults(0, "garbage", "garbage")).toEqual({
			kind: "ok",
		});
	});

	test("a missing, unparseable, or shapeless file on a non-zero exit is failed", () => {
		expect(classifySeedResults(1, null, rulesOk)).toEqual({ kind: "failed" });
		expect(classifySeedResults(1, "{not json", rulesOk)).toEqual({
			kind: "failed",
		});
		expect(classifySeedResults(1, "42", rulesOk)).toEqual({ kind: "failed" });
	});

	test("a missing or fatal rules result fails: the pipeline never completed", () => {
		const main = JSON.stringify({
			fatal: false,
			items: [{ item: "user/a", status: "rejected", rule: "SC2" }],
		});
		// The flat rules sync never ran (an old guard, a hidden refusal, a crash).
		expect(classifySeedResults(1, main, null)).toEqual({ kind: "failed" });
		expect(classifySeedResults(1, main, "{not json")).toEqual({
			kind: "failed",
		});
		expect(
			classifySeedResults(
				1,
				main,
				JSON.stringify({
					fatal: true,
					error: "the rules sync refused",
					items: [],
				}),
			),
		).toEqual({ kind: "failed" });
	});

	test("fatal false with left-out items across both files is partial, and the rule falls back to the status word", () => {
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [{ item: "user/a", status: "unchanged" }],
				}),
				rulesOk,
			),
		).toEqual({ kind: "failed" }); // no left-out item at all
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [
						{ item: "user/a", status: "updated" },
						{ item: "user/b", status: "rejected", rule: "bad rule" },
						{ item: "user/d", status: "inconclusive", rule: "" },
					],
				}),
				JSON.stringify({
					fatal: false,
					items: [{ item: "e.md", status: "inconclusive", rule: null }],
				}),
			),
		).toEqual({
			kind: "partial",
			leftOut: [
				{ name: "user/b", rule: "bad rule" },
				{ name: "user/d", rule: "inconclusive" },
				{ name: "e.md", rule: "inconclusive" },
			],
		});
	});

	test("an installed write on a user item proves a flat run and fails, but plugins and rule items stay legitimate", () => {
		const flat = JSON.stringify({
			fatal: false,
			items: [
				{ item: "user/omp/agent/skills/demo", status: "installed" },
				{ item: "user/b", status: "rejected", rule: "SC2" },
			],
		});
		expect(classifySeedResults(1, flat, rulesOk)).toEqual({ kind: "failed" });
		// Layer mode installs plugins with bun install in both modes: legitimate.
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [
						{ item: "user/omp/plugins", status: "installed", rule: null },
						{ item: "user/b", status: "rejected", rule: "SC2" },
					],
				}),
				rulesOk,
			),
		).toEqual({
			kind: "partial",
			leftOut: [{ name: "user/b", rule: "SC2" }],
		});
		// A bare rule name holds no user prefix: the first layer's nested sync and
		// the external sync both label changes installed without --compare.
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [{ item: "user/b", status: "rejected", rule: "SC2" }],
				}),
				JSON.stringify({
					fatal: false,
					items: [{ item: "a.md", status: "installed", rule: null }],
				}),
			),
		).toEqual({
			kind: "partial",
			leftOut: [{ name: "user/b", rule: "SC2" }],
		});
	});

	test("a rejected item plus a no-origin item fails, and so does a lone one", () => {
		const withNoOrigin = JSON.stringify({
			fatal: false,
			items: [
				{ item: "user/a", status: "rejected", rule: "SC2" },
				{ item: "user/b", status: "no-origin", rule: null },
			],
		});
		expect(classifySeedResults(1, withNoOrigin, rulesOk)).toEqual({
			kind: "failed",
		});
		// The same failure from the rules file's own items.
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [{ item: "user/a", status: "rejected", rule: "SC2" }],
				}),
				JSON.stringify({
					fatal: false,
					items: [{ item: "b.md", status: "no-origin", rule: null }],
				}),
			),
		).toEqual({ kind: "failed" });
	});

	test("an external file with no rules leaves the main verdict standing", () => {
		// A data repository with no rules writes fatal false with an empty list.
		const main = JSON.stringify({
			fatal: false,
			items: [{ item: "user/x", status: "rejected", rule: "SC2" }],
		});
		expect(
			classifySeedResults(1, main, JSON.stringify({ fatal: false, items: [] })),
		).toEqual({
			kind: "partial",
			leftOut: [{ name: "user/x", rule: "SC2" }],
		});
		// The main file keeps its strictness: an empty main list is a broken write.
		expect(
			classifySeedResults(
				1,
				JSON.stringify({ fatal: false, items: [] }),
				JSON.stringify({ fatal: false, items: [] }),
			),
		).toEqual({ kind: "failed" });
	});

	test("a rule failing in both files counts once", () => {
		// install-user merges the nested sync's items into the main file, and the
		// external sync reports the same rule again: one left-out entry per key.
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [
						{ item: "rule.md", status: "rejected", rule: "SC2" },
						{ item: "user/a", status: "unchanged", rule: null },
					],
				}),
				JSON.stringify({
					fatal: false,
					items: [{ item: "rule.md", status: "rejected", rule: "SC2" }],
				}),
			),
		).toEqual({
			kind: "partial",
			leftOut: [{ name: "rule.md", rule: "SC2" }],
		});
	});

	test("a lone no-origin item is failed: the card scopes partial to rejected and inconclusive", () => {
		expect(
			classifySeedResults(
				1,
				JSON.stringify({
					fatal: false,
					items: [
						{ item: "user/a", status: "unchanged" },
						{ item: "user/b", status: "no-origin", rule: null },
					],
				}),
				rulesOk,
			),
		).toEqual({ kind: "failed" });
	});

	test("fatal true, missing or empty or non-array items, unknown statuses, and shapeless items are failed", () => {
		const fail = (results: string) =>
			expect(classifySeedResults(1, results, rulesOk)).toEqual({
				kind: "failed",
			});
		fail(
			JSON.stringify({
				fatal: true,
				items: [{ item: "x", status: "rejected" }],
			}),
		);
		// fatal missing is not false.
		fail(JSON.stringify({ items: [{ item: "x", status: "rejected" }] }));
		fail(JSON.stringify({ fatal: false }));
		fail(JSON.stringify({ fatal: false, items: [] }));
		fail(JSON.stringify({ fatal: false, items: "x" }));
		fail(
			JSON.stringify({
				fatal: false,
				items: [{ item: "x", status: "skipped" }],
			}),
		);
		fail(JSON.stringify({ fatal: false, items: ["rejected"] }));
		fail(JSON.stringify({ fatal: false, items: [{ status: "rejected" }] }));
	});
});

describe("seed-only", () => {
	const DATA_READ =
		"compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit";
	const ALATE_PS = "compose -f c.yml ps -q alate";
	const ALATE_INSPECT = "inspect -f {{.Config.Image}} alate123";
	const unrecorded = "0".repeat(40);

	/** Runs `run` with GitHub served from `dir`: real git, with each `https://github.com/<name>`
	 *  rewritten to `<dir>/<name>` (url.insteadOf). Returns the argv of each ls-remote. */
	async function fromLocalGitHub(
		dir: string,
		run: () => Promise<void>,
	): Promise<string[][]> {
		const remotes: string[][] = [];
		mock.module("../src/worktree.ts", () => ({
			...realWorktree,
			git: (args: string[], cwd: string, timeoutMs?: number) => {
				if (args.includes("ls-remote")) remotes.push(args);
				return realGit(
					["-c", `url.${dir}/.insteadOf=https://github.com/`, ...args],
					cwd,
					timeoutMs,
				);
			},
		}));
		try {
			await run();
		} finally {
			mock.module("../src/worktree.ts", () => ({ ...realWorktree }));
		}
		return remotes;
	}

	test("an equal commit seeds nothing and runs no other docker call", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ seedRecord: head });
		expect(
			await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		// The record read is the compare itself: no build, pull, up, restart,
		// prune, and no alate ps.
		expect(f.calls).toEqual([DATA_READ]);
		expect(f.seedRuns).toEqual([]);
		expect(f.logs.join("\n")).toContain(
			`board agent layer current at ${head.slice(0, 12)}`,
		);
	}, 60_000);

	test("a new head runs exactly the board-seed command and no build, pull or restart", async () => {
		const { main } = checkout();
		const data = checkout();
		const github = join(root, String(fixtures++));
		must(
			root,
			"clone",
			"-q",
			"--bare",
			data.origin,
			join(github, "example", "data"),
		);
		const head = must(data.main, "rev-parse", "HEAD");
		const seedRun = `compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} board-seed --repo example/data`;
		const write = `compose -f c.yml exec -T server sh -c printf %s '${head}' > /etc/ottr/seed-commit`;
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		await fromLocalGitHub(github, async () => {
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA_REPO: "example/data",
				}),
			).toBe(0);
		});
		expect(f.seedRuns).toEqual([seedRun]);
		// This exact list is what proves "no build, pull or restart": the whole
		// job is the seed run, the failure-record clear, and the record write.
		expect(f.calls).toEqual([
			DATA_READ,
			ALATE_PS,
			ALATE_INSPECT,
			seedRun,
			RESULTS_RM,
			RM_SEEDFAIL,
			write,
		]);
		expect(f.logs.join("\n")).toContain(
			`board agent layer seeded at ${head.slice(0, 12)}`,
		);
	}, 60_000);

	test("a seed-only run that another run holds the lock for exits 0 without a docker call", async () => {
		const { main } = checkout();
		const data = checkout();
		const lock = updateLockPath(main);
		writeFileSync(lock, JSON.stringify({ pid: process.pid }));
		try {
			const f = fakes({ seedRecord: unrecorded });
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.calls).toEqual([]);
			expect(f.seedRuns).toEqual([]);
			// The skipped run leaves the holder's lock untouched.
			expect(existsSync(lock)).toBe(true);
			expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual({
				pid: process.pid,
			});
			expect(f.logs.join("\n")).toContain("holds the lock");
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("the full run waits for the lock, takes it once the holder dies, and runs", async () => {
		const { main } = checkout();
		const lock = updateLockPath(main);
		const dead = Bun.spawnSync(["bun", "-e", ""], { stdout: "ignore" });
		// The holder pid is this test process (always live); after the first poll
		// it "dies", and the waiting run takes the dead holder's lock over.
		writeFileSync(lock, JSON.stringify({ pid: process.pid }));
		try {
			const f = fakes({
				onWait: () => writeFileSync(lock, JSON.stringify({ pid: dead.pid })),
			});
			expect(await updateImage(main, ["-f", "c.yml"], f.deps, {})).toBe(0);
			expect(f.waits).toEqual([5000]);
			expect(f.logs.join("\n")).toContain("this run waits up to 10 min");
			// The run went past the lock: its first docker call happened.
			expect(f.calls[0]).toBe(PS);
			// The taken-over lock is ours again, so the release removes it.
			expect(existsSync(lock)).toBe(false);
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("the full run that waits 10 min in vain stops with an error and leaves the lock", async () => {
		const { main } = checkout();
		const lock = updateLockPath(main);
		// This test process stays alive, so the holder stays live for every poll.
		writeFileSync(lock, JSON.stringify({ pid: process.pid }));
		try {
			const f = fakes();
			expect(await updateImage(main, ["-f", "c.yml"], f.deps, {})).toBe(1);
			// 10 min at a 5 s poll: 120 waits, then the deadline give-up.
			expect(f.waits).toHaveLength(120);
			expect(f.waits.every((ms) => ms === 5000)).toBe(true);
			expect(f.logs.join("\n")).toContain(
				"another update-image run still holds the lock after 10 min; this run stops",
			);
			expect(f.calls).toEqual([]);
			// The run never owned the lock, so the release spares the holder's file.
			expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual({
				pid: process.pid,
			});
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("a dead holder's lock is taken over and released again", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const lock = updateLockPath(main);
		const dead = Bun.spawnSync(["bun", "-e", ""], { stdout: "ignore" });
		writeFileSync(lock, JSON.stringify({ pid: dead.pid }));
		try {
			const f = fakes({ seedRecord: head });
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			// The run went past the dead holder's lock and did the compare.
			expect(f.calls).toEqual([DATA_READ]);
			// The takeover made the lock ours, so the release removed it.
			expect(existsSync(lock)).toBe(false);
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("an unparseable lock file counts as dead and is taken over", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const lock = updateLockPath(main);
		writeFileSync(lock, "not json at all");
		try {
			const f = fakes({ seedRecord: head });
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.calls).toEqual([DATA_READ]);
			expect(existsSync(lock)).toBe(false);
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("a holder this run cannot signal (EPERM) keeps the lock", async () => {
		const { main } = checkout();
		const data = checkout();
		const lock = updateLockPath(main);
		const foreignLive = 15728640; // above every Linux pid_max: live only through the mock
		writeFileSync(lock, JSON.stringify({ pid: foreignLive }));
		const realKill = process.kill;
		process.kill = ((pid: number, signal?: number | string) => {
			if (pid === foreignLive) {
				const e = new Error("Operation not permitted") as NodeJS.ErrnoException;
				e.code = "EPERM";
				throw e;
			}
			return realKill(pid, signal as never);
		}) as typeof process.kill;
		try {
			const f = fakes({ seedRecord: unrecorded });
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.calls).toEqual([]);
			expect(f.logs.join("\n")).toContain("holds the lock");
			// The live holder's lock survives untouched.
			expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual({
				pid: foreignLive,
			});
		} finally {
			process.kill = realKill;
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("the release spares a lock it no longer owns", async () => {
		const { main } = checkout();
		const data = checkout();
		const lock = updateLockPath(main);
		const dead = Bun.spawnSync(["bun", "-e", ""], { stdout: "ignore" });
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
		});
		// After the first docker call (the record read), a takeover rewrites the
		// lock to a foreign pid: this run's release must leave that file alone.
		const inner = f.deps.docker;
		f.deps.docker = async (...args) => {
			const r = await inner(...args);
			writeFileSync(lock, JSON.stringify({ pid: dead.pid }));
			return r;
		};
		try {
			expect(
				await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.seedRuns).toHaveLength(1);
			// The foreign lock survives the release...
			expect(existsSync(lock)).toBe(true);
			expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual({
				pid: dead.pid,
			});
		} finally {
			rmSync(lock, { force: true });
		}
	}, 60_000);

	test("a failed seed keeps the record and shows the failure", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({
			seedRecord: unrecorded,
			alatePs: "alate123",
			alateInspect: "alate:current",
			seedCode: 1,
		});
		expect(
			await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs.join("\n")).toContain(
			"board seed failed: the seed step failed",
		);
		// No seed-commit record write: the recorded commit stays.
		expect(f.seedWrites).toEqual([]);
		// The notice landed, naming the wanted head and the failure text.
		expect(f.seedFailRecords).toHaveLength(1);
		expect(seedFailRecordOf(f)).toEqual({
			since: Date.UTC(2026, 9, 16),
			commit: head,
			text: "the seed step failed",
		});
	}, 60_000);

	test("an environment without a data source skips the seed", async () => {
		const { main } = checkout();
		const f = fakes();
		expect(await seedOnlyUpdate(main, ["-f", "c.yml"], f.deps, {})).toBe(0);
		expect(f.calls).toEqual([]);
		expect(f.seedRuns).toEqual([]);
		expect(f.logs.join("\n")).toContain("no ALATE_DATA or ALATE_DATA_REPO");
	}, 60_000);
});

describe("envFileValues", () => {
	const inDir = (files: Record<string, string>, run: (dir: string) => void) => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-env-"));
		for (const [name, text] of Object.entries(files))
			writeFileSync(join(dir, name), text);
		const prev = process.cwd();
		process.chdir(dir);
		try {
			run(dir);
		} finally {
			process.chdir(prev);
			rmSync(dir, { recursive: true, force: true });
		}
	};

	test("reads the script's keys from --env-file flags, later files win, .env is ignored", () => {
		inDir(
			{
				"a.env":
					"# comment\n\nALATE_IMAGE=a\nGH_TOKEN=t=1\nOTTR_PORT=8080\nBAD\n=none\n",
				"b.env": "ALATE_IMAGE=b\n",
				".env": "ALATE_DATA=/root\n",
			},
			(dir) =>
				expect(
					envFileValues([
						"--env-file",
						join(dir, "a.env"),
						`--env-file=${join(dir, "b.env")}`,
					]),
				).toEqual({ ALATE_IMAGE: "b", GH_TOKEN: "t=1" }),
		);
	});

	test("reads the root .env without --env-file", () => {
		inDir({ ".env": "ALATE_DATA=/root\n" }, () =>
			expect(envFileValues([])).toEqual({ ALATE_DATA: "/root" }),
		);
	});

	test("strips quotes and inline comments like compose", () => {
		inDir(
			{
				"s.env": [
					'ALATE_DATA="/home/u/agent data" # the checkout',
					"ALATE_DATA_REPO='o/r@main'",
					"ALATE_IMAGE=alate:1 # pinned",
					"GH_TOKEN=a#b",
				].join("\n"),
			},
			(dir) =>
				expect(envFileValues(["--env-file", join(dir, "s.env")])).toEqual({
					ALATE_DATA: "/home/u/agent data",
					ALATE_DATA_REPO: "o/r@main",
					ALATE_IMAGE: "alate:1",
					GH_TOKEN: "a#b",
				}),
		);
	});

	test("with --env-file, the values Bun loads from .env go, a shell value stays", () => {
		const script = join(import.meta.dir, "update-image.ts");
		inDir(
			{
				".env": "ALATE_IMAGE=root-image\nOTTR_PORT=9000\n",
				"probe.ts": `import { dropBunDotenv } from ${JSON.stringify(script)};\ndropBunDotenv(process.argv.slice(2));\nconsole.log(JSON.stringify({ i: process.env.ALATE_IMAGE ?? null, p: process.env.OTTR_PORT ?? null }));\n`,
			},
			(dir) => {
				const probe = (...args: string[]) => {
					const env: Record<string, string> = { OTTR_PORT: "1" };
					for (const k of ["PATH", "SYSTEMROOT"])
						if (process.env[k] !== undefined) env[k] = process.env[k];
					const r = Bun.spawnSync(
						[process.execPath, join(dir, "probe.ts"), ...args],
						{ cwd: dir, env, stdout: "pipe", stderr: "pipe" },
					);
					expect(r.stderr.toString()).toBe("");
					return JSON.parse(r.stdout.toString());
				};
				expect(probe("--env-file", "stack.env")).toEqual({ i: null, p: "1" });
				// Without --env-file compose reads .env itself, so Bun's copy may stay.
				expect(probe()).toEqual({ i: "root-image", p: "1" });
			},
		);
	});

	test("dropBunDotenv does nothing without --env-file", () => {
		const env = { ALATE_IMAGE: "x" };
		dropBunDotenv(["-f", "docker-compose.yml"], env);
		expect(env).toEqual({ ALATE_IMAGE: "x" });
	});

	test("dropBunDotenv keeps the OS variables a bare child gets (Windows USERPROFILE, PATH)", () => {
		// A Windows child holds the OS user variables even with an empty env, so the fix
		// asks a second child in tmpdir, which has them without .env. The mock fakes the
		// two children: cwd child with the .env key, tmpdir child without it.
		const real = Bun.spawnSync;
		try {
			Bun.spawnSync = ((_cmd: string[], opts?: { cwd?: string }) => ({
				exitCode: 0,
				stdout: Buffer.from(
					JSON.stringify(
						opts?.cwd === undefined
							? { PATH: "/win", USERPROFILE: "C:\\u", ALATE_IMAGE: "img" }
							: { PATH: "/win", USERPROFILE: "C:\\u" },
					),
				),
				stderr: Buffer.from(""),
			})) as typeof Bun.spawnSync;
			const env: Record<string, string> = {
				PATH: "/win",
				USERPROFILE: "C:\\u",
				ALATE_IMAGE: "img",
			};
			dropBunDotenv(["--env-file", "stack.env"], env);
			expect(env).toEqual({ PATH: "/win", USERPROFILE: "C:\\u" });
		} finally {
			Bun.spawnSync = real;
		}
	});

	test("the bare probe runs a planted tmpdir bunfig preload nowhere", () => {
		// The default tmpdir is world-writable: any local user can plant a
		// bunfig.toml whose preload would then run with the deploy operator's
		// identity. The bare probe must use a fresh private directory, so the
		// marker file the planted preload writes never appears.
		const shared = mkdtempSync(join(tmpdir(), "ottr-planted-tmp-"));
		const marker = join(shared, "marker");
		writeFileSync(
			join(shared, "bunfig.toml"),
			`preload = [${JSON.stringify(join(shared, "p.js"))}]\n`,
		);
		writeFileSync(
			join(shared, "p.js"),
			`require("fs").writeFileSync(${JSON.stringify(marker)}, "planted");\n`,
		);
		const prevTmp = process.env.TMPDIR;
		process.env.TMPDIR = shared;
		try {
			dropBunDotenv(["--env-file", "stack.env"], { ALATE_IMAGE: "x" });
			expect(existsSync(marker)).toBe(false);
		} finally {
			if (prevTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmp;
			rmSync(shared, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

describe("helpers survivor kills", () => {
	/** The bun -e scripts a legacy run (probe, hold, count, free) runs in the server. */
	async function boardScripts(): Promise<string[]> {
		const { main } = checkout();
		const f = fakes({ newImage: true, turns: "1" });
		const scripts = new Set<string>();
		const docker: Deps["docker"] = (...a) => {
			if (a.at(-2) === "-e") scripts.add(a.at(-1)!);
			return f.deps.docker(...a);
		};
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(0);
		return [...scripts];
	}

	/** Runs a board script with PORT on a local fake board: its exit code and stdout. */
	async function runOnBoard(
		script: string,
		board: (req: Request) => Response,
	): Promise<{ code: number; out: string }> {
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: board });
		try {
			const p = Bun.spawn([process.execPath, "-e", script], {
				env: { ...process.env, PORT: String(server.port) },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, code] = await Promise.all([
				new Response(p.stdout).text(),
				p.exited,
			]);
			return { code, out: out.trim() };
		} finally {
			server.stop(true);
		}
	}

	test("the board scripts count running turns and end the hold from the board's own origin", async () => {
		const scripts = await boardScripts();
		// The fifth script is the restart-wait record's turns read.
		expect(scripts).toHaveLength(5);
		const [, , count, free] = scripts as [
			string,
			string,
			string,
			string,
			string,
		];
		const state = {
			tasks: ["running", "preparing", "done", "queued"].map((state) => ({
				state,
			})),
		};
		expect(
			await runOnBoard(count, (req) =>
				new URL(req.url).pathname === "/api/state"
					? Response.json(state)
					: new Response("", { status: 404 }),
			),
		).toEqual({ code: 0, out: "2" });
		const seen: string[] = [];
		const freed = await runOnBoard(free, (req) => {
			seen.push(
				`${req.method} ${new URL(req.url).pathname} ${req.headers.get("origin")}`,
			);
			return new Response("");
		});
		expect(freed).toEqual({ code: 0, out: "" });
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatch(/^DELETE \/api\/drain http:\/\/127\.0\.0\.1:\d+$/);
		// A board older than DELETE /api/drain refuses: the script fails closed with the status.
		expect(
			await runOnBoard(free, () => new Response("", { status: 404 })),
		).toEqual({ code: 1, out: "HTTP 404" });
	}, 60_000);

	test("envFileValues trims keys, values and indented comments, and reads only named files", () => {
		const dir = mkdtempSync(join(root, "env-"));
		writeFileSync(join(dir, "a.env"), "  # ALATE_IMAGE=x\nALATE_DATA = v \n");
		writeFileSync(join(dir, "x.env"), "ALATE_DATA_REPO=read\n");
		const prev = process.cwd();
		process.chdir(dir);
		try {
			expect(
				envFileValues([
					"--env-file",
					"a.env",
					"--env-file",
					"gone.env",
					"--env_file=x.env",
				]),
			).toEqual({ ALATE_DATA: "v" });
		} finally {
			process.chdir(prev);
		}
	});

	test("an indented count after a compose warning still reads as the count", async () => {
		const { main } = checkout();
		const f = fakes({ turns: "WARN[0000] a warning\n 0\n" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a manifest descriptor without a digest compares the image ids", async () => {
		const { main } = checkout();
		const f = fakes({ manifest: { runs: "", built: "sha256:m" } });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE,
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a server ps -q that fails reads no manifest and compares the image ids", async () => {
		const { main } = checkout();
		const f = fakes({ manifest: { runs: "sha256:m", built: "sha256:m" } });
		const docker: Deps["docker"] = async (...a) =>
			a.join(" ") === SERVER
				? { code: 1, out: "no such service" }
				: f.deps.docker(...a);
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(0);
		expect(f.calls).toEqual([
			PS,
			BUILD,
			GET,
			CFGJSON,
			GET,
			...COMPARE.slice(2),
			COUNT,
			UP,
			DEPLOYED(main),
			...KEEP_PASS,
			PRUNE,
		]);
	}, 60_000);

	test("a failed image comparison logs docker's error text trimmed", async () => {
		const { main } = checkout();
		const f = fakes();
		const docker: Deps["docker"] = async (...a) =>
			a.join(" ") === COMPARE[2]
				? { code: 1, out: "\nno such service\n" }
				: f.deps.docker(...a);
		expect(
			await updateImage(main, ["-f", "c.yml"], { ...f.deps, docker }),
		).toBe(1);
		expect(f.logs).toContain(
			"stopped: the server's image cannot be compared with the build: no such service",
		);
	}, 60_000);
});

describe("deploy flow survivor kills", () => {
	/** Answers the docker calls that `pick` matches; the rest reach the fake. */
	const overriding = (
		f: FakeRun,
		pick: (line: string) => { code: number; out: string } | undefined,
	): FakeRun => {
		const inner = f.deps.docker;
		f.deps.docker = (...a) => {
			const r = pick(a.join(" "));
			return r ? Promise.resolve(r) : inner(...a);
		};
		return f;
	};
	const seedFakes = (o: Parameters<typeof fakes>[0] = {}) =>
		fakes({
			seedRecord: "0".repeat(40),
			alatePs: "alate123",
			alateInspect: "alate:current",
			...o,
		});
	const DATA_READ =
		"compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit";
	/** Runs `body` with the shell's ALATE_IMAGE set to `value`, then restores it. */
	const withShellImage = async (
		value: string | undefined,
		body: () => Promise<void>,
	) => {
		const prev = process.env.ALATE_IMAGE;
		if (value === undefined) delete process.env.ALATE_IMAGE;
		else process.env.ALATE_IMAGE = value;
		try {
			await body();
		} finally {
			if (prev === undefined) delete process.env.ALATE_IMAGE;
			else process.env.ALATE_IMAGE = prev;
		}
	};
	const push = (ci: string, content: string, ...msg: string[]) => {
		writeFileSync(join(ci, "Dockerfile.worker"), content);
		must(ci, "commit", "-q", "-a", ...msg);
		must(ci, "push", "-q", "origin", "HEAD:main");
	};

	test("a hold logs the running turns once, and an accepted hold logs no refusal", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		const f = fakes({ newImage: true, turns: ["2", "1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.filter((l) => l.includes("holds new turns"))).toEqual([
			"2 turns run: the board holds new turns, and the restart follows when they finish",
		]);
		expect(f.logs.join("\n")).not.toContain("cannot hold new turns");
	}, 60_000);

	test("a count whose exec fails stops, though its output ends in a number", async () => {
		const { main } = checkout();
		const f = overriding(fakes(), (line) =>
			line.startsWith("compose -f c.yml exec -T server bun -e") &&
			!line.includes("/api/drain")
				? { code: 137, out: "3\n" }
				: undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).not.toContain(UP);
	}, 60_000);

	test("a count with text after the number stops and logs docker's trimmed output", async () => {
		const { main } = checkout();
		const f = fakes({ turns: "10a\n" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs).toContain(
			"stopped: the board's turns cannot be counted: 10a",
		);
		expect(f.calls).not.toContain(UP);
	}, 60_000);

	test("a count with text before the number stops", async () => {
		const { main } = checkout();
		const f = fakes({ turns: "a10" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).not.toContain(UP);
	}, 60_000);

	test("a main that cannot fast-forward stops before the build and says so", async () => {
		const { main, ci } = checkout();
		bump(ci, "1.1.0");
		// A held index lock: the checkout is clean and behind, but the merge cannot run.
		writeFileSync(join(main, ".git", "index.lock"), "");
		const f = fakes();
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.calls).toEqual([]);
		expect(f.logs).toContain(
			"stopped: main does not fast-forward to origin/main",
		);
	}, 60_000);

	test("the success line takes the OMP_VERSION pin at a line start, not one in a comment", async () => {
		const { main, ci } = checkout();
		push(
			ci,
			"FROM x\n# was ARG OMP_VERSION=0.9.0\nARG OMP_VERSION=1.2.0\n",
			"-m",
			"pin",
		);
		const f = fakes();
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.at(-1)).toEndWith("with omp 1.2.0");
	}, 60_000);

	test("a Dockerfile without an OMP_VERSION pin deploys with omp unknown", async () => {
		const { main, ci } = checkout();
		push(ci, "FROM x\n", "-m", "unpin");
		const f = fakes();
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.logs.at(-1)).toEndWith("with omp unknown");
	}, 60_000);

	test("the hold sends commit subjects without their leading spaces", async () => {
		const { main, ci } = checkout();
		push(ci, dockerfile("1.1.0"), "--cleanup=verbatim", "-m", "  padded");
		const f = fakes({ newImage: true, turns: ["1", "0"] });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(drainBody(f)).toEqual({ commits: ["padded"] });
	}, 60_000);

	test("a failed build logs the last 10 lines of docker's trimmed output", async () => {
		const { main } = checkout();
		const lines = Array.from({ length: 12 }, (_, i) => `step ${i + 1}`);
		const f = overriding(fakes(), (line) =>
			line === BUILD ? { code: 1, out: `\n${lines.join("\n")}\n` } : undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs).toEqual([
			lines.slice(-10).join("\n"),
			"stopped: the image does not build; the stack keeps the old one",
		]);
	}, 60_000);

	test("a failed ps logs docker's trimmed error", async () => {
		const { main } = checkout();
		const f = overriding(fakes(), (line) =>
			line === PS ? { code: 1, out: "daemon down\n" } : undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs).toContain("stopped: docker compose ps failed: daemon down");
	}, 60_000);

	test("a CRLF ps listing still counts the server as running", async () => {
		const { main } = checkout();
		const f = fakes({ running: "worker\r\nserver\r", turns: "2" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toContain(COUNT);
		expect(f.calls).not.toContain(UP);
	}, 60_000);

	test("a failed up --wait logs docker's trimmed error", async () => {
		const { main } = checkout();
		const f = fakes({ up: 1, upOut: "dependency failed to start\n" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs).toContain(
			"stopped: docker compose up --wait failed: dependency failed to start",
		);
	}, 60_000);

	test("a board that is down seeds without reading the record", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = seedFakes({ running: "", seedRecord: head });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).not.toContain(DATA_READ);
		expect(f.seedRuns).toHaveLength(1);
		expect(f.logs).toContain(
			`board agent layer seeded at ${head.slice(0, 12)}`,
		);
	}, 60_000);

	test("a record read that fails seeds again, whatever the exec printed", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = overriding(seedFakes(), (line) =>
			line === DATA_READ ? { code: 1, out: head } : undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.seedRuns).toHaveLength(1);
	}, 60_000);

	test("a current agent layer logs the short commit", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = fakes({ seedRecord: head });
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.logs).toContain(
			`board agent layer current at ${head.slice(0, 12)}`,
		);
	}, 60_000);

	test("an ALATE_IMAGE the caller passes is never copied into the process env", async () => {
		const { main } = checkout();
		const data = checkout();
		await withShellImage(undefined, async () => {
			const f = seedFakes();
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
					ALATE_IMAGE: "alate:env",
				}),
			).toBe(0);
			expect(f.seedImages).toEqual([undefined]);
			expect(process.env.ALATE_IMAGE).toBeUndefined();
		});
	}, 60_000);

	test("a discovered image reaches the seed, and the shell's own ALATE_IMAGE comes back after", async () => {
		const { main } = checkout();
		const data = checkout();
		await withShellImage("alate:shell", async () => {
			const f = seedFakes();
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.seedImages).toEqual(["alate:current"]);
			expect(process.env.ALATE_IMAGE).toBe("alate:shell");
		});
	}, 60_000);

	test("a failed seed run logs the last 3 lines of docker's trimmed output", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = overriding(seedFakes(), (line) =>
			line.includes("board-seed")
				? { code: 1, out: "l1\nl2\nl3\nl4\n" }
				: undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs).toContain("board seed failed: l2\nl3\nl4");
	}, 60_000);

	const SEED_FAIL_OUT =
		"installing agent layer\n" +
		"SkillSpector rejected /tmp/alate-data-9f34/user/omp/agent/skills/egm-review-loop (exit 1); nothing was installed; the skill won't seed\n";

	test("a failed seed writes the seed-failed record with the redacted failure text", async () => {
		const { main } = checkout();
		const data = checkout();
		const head = must(data.main, "rev-parse", "HEAD");
		const f = overriding(seedFakes(), (line) =>
			line.includes("board-seed") ? { code: 1, out: SEED_FAIL_OUT } : undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
				GH_TOKEN: "ghp_secrettokenvalue123",
			}),
		).toBe(1);
		expect(f.seedFailRecords).toHaveLength(1);
		const record = seedFailRecordOf(f);
		expect(record.since).toBe(Date.UTC(2026, 9, 16));
		expect(record.commit).toBe(head);
		expect(record.text).toContain("SkillSpector rejected");
		expect(record.text).toContain("skills/egm-review-loop");
		expect(record.text).not.toContain("ghp_secrettokenvalue123");
		expect(record.text).not.toContain("'");
		// The read and the write rode the server exec path, and the write succeeded.
		expect(f.calls).toContain(CAT_SEEDFAIL);
		expect(f.calls).toContain(SEEDFAIL_WRITE(record));
		expect(f.seedFailState.value).toBe(JSON.stringify(record));
		expect(f.logs.join("\n")).not.toContain(
			"the seed-failed record write failed",
		);
	}, 60_000);

	test("a second failed seed keeps the first failure time and updates the text", async () => {
		const { main } = checkout();
		const data = checkout();
		let failOut = "first failure\n";
		const f = overriding(seedFakes(), (line) =>
			line.includes("board-seed") ? { code: 1, out: failOut } : undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		const first = seedFailRecordOf(f);
		await f.deps.wait(3 * 60 * 60_000); // the clock moves 3 h between the runs
		failOut = "second failure\n";
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.seedFailRecords).toHaveLength(2);
		const second = seedFailRecordOf(f, 1);
		expect(second.since).toBe(first.since); // the first failure's time is kept
		expect(second.text).toBe("second failure");
		expect(second.commit).toBe(first.commit);
		expect(second.since).toBe(Date.UTC(2026, 9, 16)); // not the advanced clock
	}, 60_000);

	test("a successful seed removes the record", async () => {
		const { main } = checkout();
		const data = checkout();
		const stale = {
			since: 5,
			commit: "a".repeat(40),
			text: "old failure",
		};
		const f = seedFakes({
			seedFailRecord: JSON.stringify(stale),
		});
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f.calls).toContain(RM_SEEDFAIL);
		expect(f.seedFailState.value).toBe("");
		expect(f.seedFailRecords).toEqual([]); // the success never writes the record
		expect(f.logs.join("\n")).not.toContain(
			"the seed-failed record removal failed",
		);
	}, 60_000);

	test("a failed record write or removal never changes the exit code", async () => {
		const { main } = checkout();
		const data = checkout();
		// A failed seed whose own record write fails still exits 1 (the seed's own code).
		const f1 = overriding(seedFakes({ seedFailWriteCode: 1 }), (line) =>
			line.includes("board-seed") ? { code: 1, out: "boom\n" } : undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f1.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f1.logs.join("\n")).toContain(
			"the seed-failed record write failed: the board cannot show a notice",
		);
		// A successful seed whose record removal fails still exits 0.
		const f2 = seedFakes({ seedFailRmCode: 1 });
		expect(
			await updateImage(main, ["-f", "c.yml"], f2.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(0);
		expect(f2.logs.join("\n")).toContain(
			"the seed-failed record removal failed: the board keeps the notice",
		);
	}, 60_000);

	test("a failed restart after a seed stops with docker's trimmed error and records nothing", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = overriding(seedFakes(), (line) =>
			line === "compose -f c.yml restart server"
				? { code: 1, out: "restart boom\n" }
				: undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs).toContain(
			"stopped: docker compose restart server failed: restart boom",
		);
		expect(f.seedWrites).toEqual([]);
		expect(f.calls).not.toContain(PRUNE);
	}, 60_000);

	test("a seed record that cannot be written exits 1 after the deploy completes", async () => {
		const { main } = checkout();
		const data = checkout();
		const f = overriding(seedFakes(), (line) =>
			line.includes("printf %s")
				? { code: 1, out: "read-only file system\n" }
				: undefined,
		);
		expect(
			await updateImage(main, ["-f", "c.yml"], f.deps, {
				ALATE_DATA: data.main,
			}),
		).toBe(1);
		expect(f.logs).toContain(
			"board seed failed: the seed commit cannot be recorded; the next run seeds again",
		);
		// The deploy completed: its success line and its own advisory record failure.
		expect(f.logs.join("\n")).toContain("the stack runs main at");
		expect(f.logs.join("\n")).toContain("the deploy record failed");
	}, 60_000);
});

describe("sidecar and seed survivor kills", () => {
	type Out = { code: number; out: string };
	/** f's fake docker, with `pick` answering a call first when it returns a result. */
	const over = (f: FakeRun, pick: (line: string) => Out | undefined): Deps => ({
		...f.deps,
		docker: async (...a) => pick(a.join(" ")) ?? f.deps.docker(...a),
	});
	/** Runs `run` with `fake` answering a git call first when it returns a result; real git
	 *  answers the rest. Returns the args of every git call. */
	async function withGit(
		fake: (
			args: string[],
			cwd: string,
		) => Promise<worktree.GitResult> | undefined,
		run: () => Promise<void>,
	): Promise<string[][]> {
		const seen: string[][] = [];
		mock.module("../src/worktree.ts", () => ({
			...realWorktree,
			git: (args: string[], cwd: string, timeoutMs?: number) => {
				seen.push(args);
				return fake(args, cwd) ?? realGit(args, cwd, timeoutMs);
			},
		}));
		try {
			await run();
		} finally {
			mock.module("../src/worktree.ts", () => ({ ...realWorktree }));
		}
		return seen;
	}
	const NO_SIDECAR = (main: string) => [
		PS,
		BUILD,
		GET,
		CFGJSON,
		GET,
		...COMPARE,
		COUNT,
		UP,
		DEPLOYED(main),
		...KEEP_PASS,
		PRUNE,
	];
	const WITH_SIDECAR = (main: string) => [
		PS,
		BUILD,
		GET,
		CFGJSON,
		SIDE_BUILD,
		...SIDE_COMPARE,
		GET,
		...COMPARE,
		COUNT,
		UP,
		DEPLOYED(main),
		...KEEP_PASS,
		PRUNE,
	];
	const services = (s: Record<string, unknown>) =>
		JSON.stringify({ services: s });

	test("compose warnings ahead of the config JSON still find the sidecar", async () => {
		const { main } = checkout();
		const side = checkout();
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		const json = services({ sidecar: { build: { context: side.main } } });
		const deps = over(f, (l) =>
			l === CFGJSON
				? {
						code: 0,
						out: `WARN the attribute \`version\` is obsolete\n${json}`,
					}
				: undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
		expect(f.calls).toEqual(WITH_SIDECAR(main).filter((c) => c !== CFGJSON));
		expect(f.logs.join("\n")).not.toContain("stays as it is");
	}, 60_000);

	test("a failed or JSON-less compose config logs docker's text and deploys no sidecar", async () => {
		const { main } = checkout();
		const side = checkout();
		for (const [cfg, line] of [
			[
				{
					code: 1,
					out: `services.sidecar Additional property {bad} is not allowed\n`,
				},
				"compose config failed: services.sidecar Additional property {bad} is not allowed",
			],
			// Valid JSON on a failed exit is still a failure.
			[
				{
					code: 1,
					out: services({ sidecar: { build: { context: side.main } } }),
				},
				"compose config failed: ",
			],
			[
				{ code: 0, out: "no configuration file provided: not found\n" },
				"compose config failed: no configuration file provided: not found",
			],
		] as const) {
			const f = fakes({ turns: "0" });
			const deps = over(f, (l) => (l === CFGJSON ? cfg : undefined));
			expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
			expect(f.calls).toEqual(NO_SIDECAR(main).filter((c) => c !== CFGJSON));
			expect(f.logs.some((l) => l.startsWith(line))).toBe(true);
			expect(f.logs.join("\n")).not.toContain("not JSON");
			expect(f.logs.join("\n")).not.toContain("skipping");
		}
	}, 60_000);

	test("a compose config without a services map deploys no sidecar and says so", async () => {
		const { main } = checkout();
		for (const out of ["{not json\n", "{}\n", '{"services": 5}\n']) {
			const f = fakes({ turns: "0" });
			const deps = over(f, (l) =>
				l === CFGJSON ? { code: 0, out } : undefined,
			);
			expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
			expect(f.calls).toEqual(NO_SIDECAR(main).filter((c) => c !== CFGJSON));
			expect(f.logs).toContain(
				"compose config is not JSON: deploying no foreign checkouts",
			);
			expect(f.logs.join("\n")).not.toContain("skipping");
		}
	}, 60_000);

	test("services without a build context, or with a plain directory, are no sidecar", async () => {
		const { main } = checkout();
		const side = checkout();
		const plain = mkdtempSync(join(root, "plain-")); // exists, but no .git
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		const json = services({
			server: { build: { context: "." } },
			redis: { image: "redis:7" },
			cache: { build: {} },
			plain: { build: { context: plain } },
			sidecar: { build: { context: side.main } },
		});
		const deps = over(f, (l) =>
			l === CFGJSON ? { code: 0, out: json } : undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
		expect(f.calls).toEqual(WITH_SIDECAR(main).filter((c) => c !== CFGJSON));
		const log = f.logs.join("\n");
		expect(log).not.toContain("skipping");
		// A clean checkout on main fast-forwards: nothing to report about it.
		expect(log).not.toContain("stays as it is");
	}, 60_000);

	test("a sidecar build that fails logs the last 10 lines of docker's output", async () => {
		const { main } = checkout();
		const side = checkout();
		const lines = Array.from({ length: 12 }, (_, i) => `#${i} step ${i}`);
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		const deps = over(f, (l) =>
			l.endsWith(" build sidecar")
				? { code: 1, out: `\n${lines.join("\n")}\n` }
				: undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
		expect(f.logs).toContain(lines.slice(-10).join("\n"));
	}, 60_000);

	test("a failed restart of the sidecar logs docker's text without its padding", async () => {
		const { main } = checkout();
		const side = checkout();
		bump(side.ci, "2.0.0");
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
			sidecarNewImage: true,
		});
		const deps = over(f, (l) =>
			l === SIDE_UP
				? { code: 1, out: "\ncontainer sidecar is unhealthy\n" }
				: undefined,
		);
		expect(await updateImage(main, ["-f", "c.yml"], deps)).toBe(0);
		expect(f.logs).toContain(
			"sidecar: docker compose up --wait failed: container sidecar is unhealthy",
		);
	}, 60_000);

	test("a sidecar worktree that cannot be made skips the service and leaves no temp files", async () => {
		const { main } = checkout();
		const side = checkout();
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		const trees: string[] = [];
		await withGit(
			(args, cwd) => {
				if (args[0] !== "worktree" || args[1] !== "add") return undefined;
				trees.push(args[4]!);
				return realGit([...args.slice(0, -1), "refs/heads/no-such"], cwd);
			},
			async () => {
				expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
			},
		);
		expect(f.logs).toContain(
			`skipping sidecar: no worktree of origin/main from ${side.main}`,
		);
		expect(f.calls).toEqual(NO_SIDECAR(main));
		expect(trees).toHaveLength(1);
		expect(existsSync(trees[0]!)).toBe(false);
		expect(existsSync(`${trees[0]}.yml`)).toBe(false);
	}, 60_000);

	test("an origin/main that cannot be read there makes no worktree", async () => {
		const { main } = checkout();
		const side = checkout();
		const f = fakes({
			turns: "0",
			sidecar: { name: "sidecar", dir: side.main },
		});
		const seen = await withGit(
			(args) =>
				args[0] === "rev-parse" && args.includes("origin/main")
					? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: bad rev" })
					: undefined,
			async () => {
				expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
			},
		);
		expect(f.logs).toContain(
			`skipping sidecar: no worktree of origin/main from ${side.main}`,
		);
		expect(seen.filter((a) => a[0] === "worktree")).toEqual([]);
		expect(f.calls).toEqual(NO_SIDECAR(main));
	}, 60_000);

	test("an origin that cannot be fetched stops the run before any build", async () => {
		const { origin, main } = checkout();
		rmSync(origin, { recursive: true, force: true });
		const f = fakes();
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		expect(f.logs).toEqual(["stopped: git fetch origin main failed"]);
		expect(f.calls).toEqual([]);
	}, 60_000);

	describe("seed source and alate image", () => {
		const DATA_READ =
			"compose -f c.yml exec -T server sh -c cat /etc/ottr/seed-commit";
		const ALATE_PS = "compose -f c.yml ps -q alate";
		const ALATE_INSPECT = "inspect -f {{.Config.Image}} alate123";
		const DOCKER_PS = "ps --filter name=^/?alate$ --format {{.Image}}";
		const RESTART = "compose -f c.yml restart server";
		const unrecorded = "0".repeat(40);

		test("ALATE_DATA alone logs no precedence over ALATE_DATA_REPO", async () => {
			const { main } = checkout();
			const data = checkout();
			const f = fakes({ seedRecord: must(data.main, "rev-parse", "HEAD") });
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
				}),
			).toBe(0);
			expect(f.logs.join("\n")).not.toContain("wins over");
		}, 60_000);

		test("an ALATE_DATA without a commit fails the seed, but the deploy completes", async () => {
			const { main } = checkout();
			const empty = join(root, String(fixtures++));
			must(root, "init", "-q", empty); // rev-parse HEAD prints "HEAD" and exits 128
			const f = fakes({ seedRecord: unrecorded, alatePs: "alate123" });
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, { ALATE_DATA: empty }),
			).toBe(1);
			expect(f.seedRuns).toEqual([]);
			expect(f.calls).toEqual([
				PS,
				BUILD,
				GET,
				CFGJSON,
				CAT_SEEDFAIL,
				SEEDFAIL_WRITE({
					since: Date.UTC(2026, 9, 16),
					commit: "",
					text: `git rev-parse HEAD failed in ${empty}`,
				}),
				...NO_SIDECAR(main).slice(4),
			]);
			expect(f.logs).toContain(
				`board seed failed: git rev-parse HEAD failed in ${empty}`,
			);
		}, 60_000);

		test("an ls-remote that fails after it printed a head fails the seed", async () => {
			const { main } = checkout();
			const f = fakes({ seedRecord: unrecorded, alatePs: "alate123" });
			await withGit(
				(args) =>
					args.includes("ls-remote")
						? Promise.resolve({
								code: 128,
								stdout: `${"a".repeat(40)}\trefs/heads/main\n`,
								stderr: "fatal: the remote end hung up unexpectedly",
							})
						: undefined,
				async () => {
					expect(
						await updateImage(main, ["-f", "c.yml"], f.deps, {
							ALATE_DATA_REPO: "example/data",
						}),
					).toBe(1);
				},
			);
			expect(f.seedRuns).toEqual([]);
			expect(f.calls).toEqual([
				PS,
				BUILD,
				GET,
				CFGJSON,
				CAT_SEEDFAIL,
				SEEDFAIL_WRITE({
					since: Date.UTC(2026, 9, 16),
					commit: "",
					text: "git ls-remote example/data failed",
				}),
				...NO_SIDECAR(main).slice(4),
			]);
			expect(f.logs).toContain(
				"board seed failed: git ls-remote example/data failed",
			);
		}, 60_000);

		test("an ALATE_IMAGE in the environment seeds without discovery or an env change", async () => {
			const { main } = checkout();
			const data = checkout();
			const f = fakes({ seedRecord: unrecorded });
			expect(
				await updateImage(main, ["-f", "c.yml"], f.deps, {
					ALATE_DATA: data.main,
					ALATE_IMAGE: "alate:pinned",
				}),
			).toBe(0);
			expect(f.calls).not.toContain(ALATE_PS);
			expect(f.calls).not.toContain(DOCKER_PS);
			expect(f.seedRuns).toHaveLength(1);
			// The env file already gives the compose child ALATE_IMAGE: the run sets nothing.
			expect(f.seedImages).toEqual([process.env.ALATE_IMAGE]);
		}, 60_000);

		test("the seed runs in the image its discovery reads", async () => {
			const { main } = checkout();
			const data = checkout();
			const seedRun = `compose -f c.yml run --rm --no-deps ${SEED_RESULTS_ENV} -v ${data.main}:/data:ro board-seed --data /data`;
			const write = `compose -f c.yml exec -T server sh -c printf %s '${must(data.main, "rev-parse", "HEAD")}' > /etc/ottr/seed-commit`;
			const alate = [{ name: "alate", image: "alate:ps" }];
			const cases: {
				o: Parameters<typeof fakes>[0];
				pick?: (l: string) => Out | undefined;
				image: string;
				calls?: string[];
			}[] = [
				// The project's alate runs: its image.
				{
					o: { alatePs: "alate123", alateInspect: "alate:current" },
					image: "alate:current",
				},
				// No project alate: no inspect, the docker ps fallback.
				{
					o: { containers: alate },
					image: "alate:ps",
					calls: [
						PS,
						BUILD,
						GET,
						CFGJSON,
						DATA_READ,
						ALATE_PS,
						DOCKER_PS,
						seedRun,
						RESULTS_RM,
						RM_SEEDFAIL,
						GET,
						...COMPARE,
						HOLD,
						COUNT,
						UP,
						RESTART,
						write,
						DEPLOYED(main),
						...KEEP_PASS,
						PRUNE,
					],
				},
				// An inspect with no image, or one that fails: the fallback.
				{ o: { alatePs: "alate123", containers: alate }, image: "alate:ps" },
				{
					o: { alatePs: "alate123", containers: alate },
					pick: (l) =>
						l === ALATE_INSPECT
							? { code: 1, out: "Error: No such object: alate123\n" }
							: undefined,
					image: "alate:ps",
				},
				// docker on Windows ends its lines with CRLF.
				{
					o: {},
					pick: (l) =>
						l === DOCKER_PS ? { code: 0, out: "alate:win\r\n" } : undefined,
					image: "alate:win",
				},
			];
			for (const c of cases) {
				const f = fakes({ seedRecord: unrecorded, ...c.o });
				const deps = c.pick ? over(f, c.pick) : f.deps;
				expect(
					await updateImage(main, ["-f", "c.yml"], deps, {
						ALATE_DATA: data.main,
					}),
				).toBe(0);
				expect(f.seedImages).toEqual([c.image]);
				if (c.calls) expect(f.calls).toEqual(c.calls);
			}
		}, 60_000);
	});
});

describe("the real docker dep reads data only from stdout", () => {
	const WARN =
		'time="2026-12-21T20:13:00Z" level=warning msg="The \\"MIRROR_GID\\" variable is not set. Defaulting to a blank string."';
	/** A fake docker binary: the compose warning on stderr, then `stdout` on stdout. */
	function fakeDocker(stdout: string, code = 0): { exe: string; dir: string } {
		const dir = mkdtempSync(join(tmpdir(), "ottr-fake-docker-"));
		const exe = join(dir, "docker");
		writeFileSync(
			exe,
			`#!/bin/sh\nprintf '%s\\n' '${WARN.replaceAll("'", "'\\''")}' >&2\nprintf '%s\\n' '${stdout}'\nexit ${code}\n`,
			{ mode: 0o755 },
		);
		return { exe, dir };
	}
	function deps(exe: string, dir: string, logs: string[]): Deps {
		const log = (line: string) => logs.push(line);
		return {
			docker: dockerDep(dir, log, exe),
			log,
			wait: async () => {},
			now: () => 0,
		};
	}
	const stop = (why: string) => {
		throw new Error(`stopped: ${why}`);
	};

	test("a compose warning on stderr leaves the detached-runs answer idle", async () => {
		const { exe, dir } = fakeDocker("[]");
		try {
			const logs: string[] = [];
			const r = await detachedStillRuns(
				deps(exe, dir, logs),
				["-f", "c.yml"],
				"vm-runner",
				stop,
			);
			expect(r).toEqual({ kind: "idle" });
			expect(logs).toEqual([`note: docker wrote on stderr: ${WARN}`]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the service list ignores warning lines on stderr, and notes them once", async () => {
		const { exe, dir } = fakeDocker("server\nworker-a");
		try {
			const logs: string[] = [];
			const d = deps(exe, dir, logs);
			expect(await runningServices(d, ["-f", "c.yml"], stop)).toEqual([
				"server",
				"worker-a",
			]);
			expect(await runningServices(d, ["-f", "c.yml"], stop)).toEqual([
				"server",
				"worker-a",
			]);
			expect(logs).toEqual([`note: docker wrote on stderr: ${WARN}`]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed call keeps docker's stderr text for the stop reason", async () => {
		const { exe, dir } = fakeDocker("", 1);
		try {
			const logs: string[] = [];
			const r = await dockerDep(dir, (l) => logs.push(l), exe)("ps");
			expect(r.code).toBe(1);
			expect(r.out).toContain("MIRROR_GID");
			expect(logs).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("progress output of a build is no note", async () => {
		const { exe, dir } = fakeDocker("");
		try {
			const logs: string[] = [];
			const r = await dockerDep(dir, (l) => logs.push(l), exe)(
				"compose",
				"build",
				"server",
			);
			expect(r).toEqual({ code: 0, out: "\n" });
			expect(logs).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the CI gate and the daemon-wide keep tags", () => {
	const A = "a".repeat(64);
	const B = "b".repeat(64);
	const C = "c".repeat(64);
	const SHORT_A = "aaaaaaaaaaaa";
	const RED_TEXT =
		"ottr: the target branch's newest finished ci.yml run is red";

	test("a red ciRed finding stops the run before any container change", async () => {
		const { main } = checkout();
		const f = fakes({ ciRedGet: CI_RED_BODY(RED_TEXT) });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(1);
		// Nothing moved: the builds and the drain read, then the stop. No sidecar,
		// no seed, no recreate, no prune — and no rollback record: the board shows
		// the red CI itself as a warning.
		expect(f.ciRedReads).toHaveLength(1);
		expect(f.calls).toEqual([PS, BUILD, GET]);
		expect(f.seedRuns).toEqual([]);
		expect(f.calls).not.toContain(SIDE_BUILD);
		expect(f.calls).not.toContain(PRUNE);
		const line = f.logs.join("\n");
		expect(line).toContain(RED_TEXT);
		expect(line).toContain("the stack keeps the old version");
	}, 60_000);

	test("a board without the ciRed field changes nothing", async () => {
		const { main } = checkout();
		const f = fakes({});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.ciRedReads).toHaveLength(1);
		expect(f.calls).toContain(DEPLOYED(main));
	}, 60_000);

	test("a failed drain read changes nothing", async () => {
		const { main } = checkout();
		const f = fakes({ ciRedGet: "!fail" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).toContain(DEPLOYED(main));
	}, 60_000);

	test("the keep pass tags every image a container uses and drops unused keep tags", async () => {
		const { main } = checkout();
		const f = fakes({
			daemonContainers: { c1: A, c2: B },
			// --no-trunc prints the id with its sha256: prefix (the host's real line).
			keepListed: `sha256:${A} ottr-keep:${A}\nsha256:${C} ottr-keep:${C}`,
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// Both used images get their keep tag; the unused keep tag goes, so the
		// next prune reclaims it.
		expect(f.keepTags).toEqual([TAG_KEEP(A), TAG_KEEP(B)]);
		expect(f.keepRmis).toEqual([RMI_KEEP(C)]);
		// A used image's keep tag stays.
		expect(f.keepRmis).not.toContain(RMI_KEEP(A));
		expect(f.keepRmis).not.toContain(RMI_KEEP(B));
		expect(f.calls).toContain(PRUNE);
	}, 60_000);

	test("a container whose image the daemon lost only logs, and the roll goes on", async () => {
		const { main } = checkout();
		const f = fakes({
			daemonContainers: { c1: A, c2: B },
			lostImages: [A],
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		// The lost image names its container and the prune still runs; the used
		// image that still exists keeps its tag.
		expect(f.keepTags).toEqual([TAG_KEEP(B)]);
		expect(f.calls).toContain(PRUNE);
		expect(f.logs.join("\n")).toContain(
			"the image of container c1 is gone from the daemon: nothing can keep it, and the roll goes on",
		);
	}, 60_000);

	test("two used images that share a 12-character prefix each get their tag", async () => {
		const { main } = checkout();
		const f = fakes({
			daemonContainers: { c1: A, c2: `${A.slice(0, 12)}${B.slice(12)}` },
		});
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.keepTags).toHaveLength(2);
		expect(new Set(f.keepTags).size).toBe(2);
	}, 60_000);

	test("an inspect without a full image id stops the pass, and the prune skips", async () => {
		const { main } = checkout();
		const f = fakes({ daemonContainers: { c1: SHORT_A } });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).not.toContain(PRUNE);
		expect(f.logs.join("\n")).toContain(
			"the keep pass read no image id for container c1: the prune skips this run",
		);
	}, 60_000);

	test("a failed keep tag skips the prune for this run", async () => {
		const { main } = checkout();
		const f = fakes({ daemonContainers: { c1: A }, keepFail: "tag" });
		expect(await updateImage(main, ["-f", "c.yml"], f.deps)).toBe(0);
		expect(f.calls).not.toContain(PRUNE);
		expect(f.logs.join("\n")).toContain(
			`the keep tag for ${SHORT_A} failed: the prune skips this run`,
		);
	}, 60_000);
});

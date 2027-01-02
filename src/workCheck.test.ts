// Tests for the extracted work-check flow (src/workCheck.ts): the flow runs against a
// real git repo and a real ProjectStore; only the provider boundary (the WorkCheckEnv
// members) is faked. Git-backed ops members bind to the real worktree.ts exports, so
// every diff assertion below reads real `git diff` output of real commits.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	WORK_CHECK_SENDBACK_OPENING,
	workCheckFormatRetryFeedback,
} from "./prompts.ts";
import { openWorkBlockers, type WorkCheckVerdict } from "./scheduler.ts";
import { ProjectStore } from "./store.ts";
import type { TurnOps } from "./turn.ts";
import type { Next, RunResult, Task, WorkCheckRun } from "./types.ts";
import {
	appendWorkCheckRun,
	attemptWorkCheck,
	type WorkCheckEnv,
	type WorkCheckSettle,
} from "./workCheck.ts";
import {
	diffText,
	diffTextFrom,
	gitExe,
	showFile,
	sinceDiffOwnWork,
} from "./worktree.ts";

// ---- fixture helpers -------------------------------------------------------

const DIRS: string[] = [];
const STORES: ProjectStore[] = [];
afterAll(async () => {
	// Close before removing: an open SQLite file makes rmSync EBUSY on Windows.
	for (const store of STORES.splice(0)) await store.close();
	for (const dir of DIRS.splice(0))
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

/** The ambient env without every GIT_* variable: the fixture's spawns always act on
 * their explicit cwd, never on a repo-relocating or identity-relocating session env. */
function gitEnv(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env))
		if (v !== undefined && !k.startsWith("GIT_")) out[k] = v;
	return out;
}

/** The real git binary for fixtures, with a throwaway identity; throws on failure.
 * Deliberately not the git() under test: a lost cwd would otherwise run these
 * commits in whatever repo holds the process's working directory. */
function must(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync([gitExe(), ...args], {
		cwd,
		env: gitEnv(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (r.exitCode !== 0)
		throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

const BRANCH = "ott/workcheck";
const SESSION = "sess-wchk-fixture";
const ALPHA_LINE = 'export const ALPHA_MARKER = "sentinel-alpha-line";';
const BETA_LINE = 'export const BETA_MARKER = "sentinel-beta-line";';

/** One fixture: a real git repo (identity set in the repo config itself, never the
 * host's), a card branch whose commits carry unique marker lines, and a real
 * ProjectStore whose task row matches the settle's run result. */
async function fixture(o: { beta?: boolean } = {}): Promise<{
	dir: string;
	wt: string;
	store: ProjectStore;
	cur: Task;
	head: string;
	st: WorkCheckSettle;
	plannedNext: Next;
	logLines: string[];
}> {
	const dir = mkdtempSync(join(tmpdir(), "ott-wchk-"));
	DIRS.push(dir);
	const wt = join(dir, "wt");
	mkdirSync(wt, { recursive: true });
	must(wt, "init", "-q", "-b", "main");
	// The fixture supplies its own Git identity: repo-local config, never the host's.
	must(wt, "config", "user.email", "ott@example.invalid");
	must(wt, "config", "user.name", "ott");
	must(wt, "config", "commit.gpgsign", "false");
	writeFileSync(join(wt, "base.txt"), "base\n");
	must(wt, "add", ".");
	must(wt, "commit", "-q", "-m", "init");
	const mainTip = must(wt, "rev-parse", "HEAD");
	must(wt, "checkout", "-q", "-b", BRANCH);
	// The two work commits touch different files: the since-diff of the second
	// commit then holds no context line of the first, so the markers below can
	// assert exactly which commits an input carries.
	writeFileSync(join(wt, "work.ts"), `${ALPHA_LINE}\n`);
	must(wt, "add", ".");
	must(wt, "commit", "-q", "-m", "work: alpha");
	if (o.beta === true) {
		writeFileSync(join(wt, "beta.ts"), `${BETA_LINE}\n`);
		must(wt, "add", ".");
		must(wt, "commit", "-q", "-m", "work: beta");
	}
	const head = must(wt, "rev-parse", "HEAD");

	const store = await ProjectStore.open(join(dir, "proj"));
	STORES.push(store);
	const created = await store.createTask("Work check fixture card");
	await store.updateTask(created.id, {
		stage: "in_progress",
		state: "running",
		branch: BRANCH,
		base: "main",
		worktree: wt,
		sessionId: SESSION,
	});
	const cur = (await store.getTask(created.id))!;
	const settings = await store.getSettings();

	const idn: WorkCheckSettle["idn"] = {
		releaseCard: false,
		reviewCard: false,
		retroCard: false,
		boardCheck: false,
		interview: false,
		grill: false,
		scout: false,
		validation: false,
		sweep: false,
		supervisor: false,
		supervisorActs: false,
		sessionName: null,
	};
	const mx: WorkCheckSettle["mx"] = {
		entry: null,
		turn: null,
		checkTakenOver: false,
		guardBefore: null,
		mainBefore: null,
		mainStartUnderHold: false,
		vmClaimed: false,
		vmStarted: false,
	};
	const e: WorkCheckSettle["e"] = {
		store,
		name: store.name,
		path: store.path,
		target: "main",
		gitless: false,
		github: null,
		protectedTarget: false,
		remote: null,
		dirty: false,
		mainUnpushed: false,
		mainBranch: "main",
		latestRelease: null,
		latestImage: null,
		archReview: null,
	};
	const plannedNext: Next = {
		stage: "merging",
		state: "queued",
		needsReason: null,
	};
	const logLines: string[] = [];
	const st: WorkCheckSettle = {
		name: store.name,
		id: cur.id,
		key: `${store.name}/${cur.id}`,
		kind: "work",
		e,
		store,
		task: cur,
		header: {
			settings,
			target: "main",
			sha: mainTip,
			base: "main",
			turnLogOffset: 0,
		},
		idn,
		loc: { special: false, wt, branch: BRANCH },
		mx,
		openMeter: () => null,
		creditBlocked: async () => false,
		log: async (line) => {
			logLines.push(line);
		},
		result: {
			exitCode: 0,
			sessionId: SESSION,
			model: "prov/work-model",
			outcome: { status: "ready", summary: "the ready report" },
			asked: null,
			proposed: null,
			recorded: [],
			approvalRefused: false,
			sawTerminalEnd: true,
			finalText: "",
			killed: false,
			stderrTail: "",
		},
		now: Date.now(),
		holdHead: null,
		holdReason: null,
		holdPark: null,
		resumeWait: { resumeAfter: null, resumeWhenDone: null },
		workCard: true,
		checkWillRun: true,
		plannedNext,
	};
	return { dir, wt, store, cur, head, st, plannedNext, logLines };
}

// ---- the faked provider boundary -------------------------------------------

/** The git-backed ops members the module reads, bound to the real worktree.ts
 * exports; modelRoles is provided (never the host's board config) so the run
 * record's model/role fields are deterministic. */
function workCheckOps(): TurnOps {
	const ops: Partial<TurnOps> = {
		diffText,
		diffTextFrom,
		sinceDiffOwnWork,
		showFile,
		modelRoles: () => ({ default: "prov/check-model" }),
	};
	return ops as TurnOps;
}

/** The canned run result the fake awaitCheckAttempt hands back; the scripted
 * workAttemptOutcome below classifies it, so its content never reaches the flow. */
const CHECK_RESULT: RunResult = {
	exitCode: 0,
	sessionId: null,
	model: "prov/check-model",
	outcome: null,
	asked: null,
	proposed: null,
	recorded: [],
	approvalRefused: false,
	sawTerminalEnd: true,
	finalText: "",
	killed: false,
	stderrTail: "",
};

/** One scripted attempt outcome: a valid verdict the real validators must accept,
 * or a format rejection whose message becomes the retry feedback. */
type CheckScript =
	| { kind: "verdict"; verdict: WorkCheckVerdict }
	| { kind: "formatError"; message: string };

const PASS_VERDICT: WorkCheckVerdict = {
	blockers: [],
	notes: [],
	fixed: [],
	stillOpen: [],
};

const USAGE_HOLD: {
	holdUntil: number;
	needsReason: string;
	pendingPrompt: string;
	provider: string | null;
	window: string | null;
	rate: boolean;
	role: string | null;
} = {
	holdUntil: 0,
	needsReason: "",
	pendingPrompt: "",
	provider: null,
	window: null,
	rate: false,
	role: null,
};

/** The env fake: every attempt pushes its input (and routing args) into `attempts`
 * and reports the next scripted outcome; every writePostCheckState call lands in
 * `postChecks`. The unreached hold/quota members return inert values. */
function scriptedEnv(script: CheckScript[]): {
	env: WorkCheckEnv;
	attempts: {
		input: string;
		selector: string | undefined;
		checkRole: string;
		checkKey: string;
	}[];
	postChecks: Next[];
} {
	const attempts: {
		input: string;
		selector: string | undefined;
		checkRole: string;
		checkKey: string;
	}[] = [];
	const postChecks: Next[] = [];
	let call = 0;
	const env: WorkCheckEnv = {
		ops: workCheckOps(),
		awaitCheckAttempt: async (_st, input, selector, checkRole, checkKey) => {
			attempts.push({ input, selector, checkRole, checkKey });
			return { result: CHECK_RESULT, checkMs: 5 };
		},
		usageHold: async () => USAGE_HOLD,
		checkQuotaPick: async () => null,
		checkFallbackSelector: async () => null,
		rateLimitHold: () => USAGE_HOLD,
		holdPatch: async () => null,
		workAttemptOutcome: () => {
			const spec = script[call] ?? {
				kind: "formatError" as const,
				message: "no scripted outcome left for this attempt",
			};
			call++;
			return spec.kind === "verdict"
				? {
						verdict: spec.verdict,
						failed: "",
						limitHit: false,
						formatError: null,
					}
				: {
						verdict: null,
						failed: spec.message,
						limitHit: false,
						formatError: spec.message,
					};
		},
		writePostCheckState: async (_st, next) => {
			postChecks.push(next);
		},
		usageProbeWaitMs: () => 0,
	};
	return { env, attempts, postChecks };
}

// ---- tests -----------------------------------------------------------------

describe("workCheck", () => {
	test("first check: the full branch diff rides, a passing verdict stamps the head", async () => {
		const f = await fixture();
		const { env, attempts, postChecks } = scriptedEnv([
			{ kind: "verdict", verdict: PASS_VERDICT },
		]);
		const stopped = await attemptWorkCheck(
			env,
			f.st,
			f.cur,
			f.head,
			f.cur.workCheckLog,
			openWorkBlockers(f.cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		expect(attempts).toHaveLength(1);
		const input = attempts[0]!.input;
		// The card branch's own diff (merge-base(main, HEAD)..HEAD) carries the marker.
		expect(input).toContain(ALPHA_LINE);
		// The prompt names the diff range base..head the flow judged.
		expect(input).toContain(`branch main..${f.head}`);
		// A first check reads the full branch diff, not a since copy.
		expect(input).toContain("Diff of the branch");
		expect(input).not.toContain("only the new commits");
		// The check key names the card's settle key.
		expect(attempts[0]!.checkKey).toBe(`${f.st.key}:workcheck`);
		const after = (await f.store.getTask(f.cur.id))!;
		const last = after.workCheckLog.at(-1);
		expect(last?.outcome).toBe("pass");
		expect(last?.model).toBe("prov/check-model");
		expect(last?.role).toBe("default");
		expect(after.workCheckHead).toBe(f.head);
		expect(after.holdAttempts).toBe(0);
		expect(after.checkRetries).toBeNull();
		expect(postChecks).toHaveLength(1);
		expect(postChecks[0]).toBe(f.plannedNext);
	}, 60_000);

	test("re-check after new commits: only the commits since the last checked head ride", async () => {
		const f = await fixture({ beta: true });
		const oldHead = must(f.wt, "rev-parse", "HEAD~1");
		await f.store.updateTask(f.cur.id, { workCheckHead: oldHead });
		const cur = (await f.store.getTask(f.cur.id))!;
		const st = { ...f.st, task: cur };
		const { env, attempts } = scriptedEnv([
			{ kind: "verdict", verdict: PASS_VERDICT },
		]);
		const stopped = await attemptWorkCheck(
			env,
			st,
			cur,
			f.head,
			cur.workCheckLog,
			openWorkBlockers(cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		expect(attempts).toHaveLength(1);
		const input = attempts[0]!.input;
		// The since-diff holds only the new commit: beta rides, alpha was checked before.
		expect(input).toContain(BETA_LINE);
		expect(input).not.toContain(ALPHA_LINE);
		expect(input).toContain("only the new commits");
		const after = (await f.store.getTask(cur.id))!;
		expect(after.workCheckHead).toBe(f.head);
		expect(after.workCheckLog.at(-1)?.outcome).toBe("pass");
	}, 60_000);

	test("re-check after a rebase: the stored head is off the branch line, the full diff rides", async () => {
		const f = await fixture();
		const oldHead = f.head;
		// Rewrite the branch line: the amend moves the head, the old sha stays a commit
		// git can resolve but one that is no longer an ancestor of HEAD. The amend also
		// changes the content (and so the sha) even when it lands in the same second.
		writeFileSync(join(f.wt, "rebased.txt"), "moved\n");
		must(f.wt, "add", ".");
		must(f.wt, "commit", "-q", "--amend", "--no-edit");
		const head = must(f.wt, "rev-parse", "HEAD");
		expect(head).not.toBe(oldHead);
		await f.store.updateTask(f.cur.id, { workCheckHead: oldHead });
		const cur = (await f.store.getTask(f.cur.id))!;
		const st = { ...f.st, task: cur };
		const { env, attempts } = scriptedEnv([
			{ kind: "verdict", verdict: PASS_VERDICT },
		]);
		const stopped = await attemptWorkCheck(
			env,
			st,
			cur,
			head,
			cur.workCheckLog,
			openWorkBlockers(cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		expect(attempts).toHaveLength(1);
		// The full branch diff again, not a since copy of an off-line head.
		expect(attempts[0]!.input).toContain(ALPHA_LINE);
		expect(attempts[0]!.input).toContain("Diff of the branch");
		expect(f.logLines.some((l) => l.includes("off the branch line"))).toBe(
			true,
		);
		const after = (await f.store.getTask(cur.id))!;
		expect(after.workCheckHead).toBe(head);
		expect(after.workCheckLog.at(-1)?.outcome).toBe("pass");
	}, 60_000);

	test("unreadable branch diff: the flow parks needs_you with the diff-fault error run", async () => {
		const f = await fixture();
		// Both diff range ends stop resolving: merge-base fails on the target, the
		// base fallback fails too, so the real diffText reads null.
		await f.store.updateTask(f.cur.id, { base: "no-such-base" });
		const cur = (await f.store.getTask(f.cur.id))!;
		const st = {
			...f.st,
			task: cur,
			header: { ...f.st.header, target: "no-such-target" },
		};
		const { env, attempts, postChecks } = scriptedEnv([
			{ kind: "verdict", verdict: PASS_VERDICT },
		]);
		const stopped = await attemptWorkCheck(
			env,
			st,
			cur,
			f.head,
			cur.workCheckLog,
			openWorkBlockers(cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		// No diff, no check run.
		expect(attempts).toHaveLength(0);
		expect(postChecks).toHaveLength(0);
		const after = (await f.store.getTask(cur.id))!;
		expect(after.state).toBe("needs_you");
		expect(after.needsReason).toContain("could not read the branch diff");
		expect(after.workCheckLog).toHaveLength(1);
		const run = after.workCheckLog[0];
		expect(run?.outcome).toBe("error");
		expect(run?.error).toBe("git diff failed");
	}, 60_000);

	test("blockers verdict: the card goes back to the work agent with a stable blocker id", async () => {
		const f = await fixture();
		const verdict: WorkCheckVerdict = {
			blockers: [
				{
					finding: "alpha sentinel is wrong",
					// The quote cites a line the real diff adds: demoteUnquoted keeps it.
					quote: `+${ALPHA_LINE}`,
					severity: "important",
					bugClass: "sentinel-bug",
					consequence: "missing-behavior",
				},
			],
			notes: ["a small note"],
			fixed: [],
			stillOpen: [],
		};
		const { env, attempts } = scriptedEnv([{ kind: "verdict", verdict }]);
		const stopped = await attemptWorkCheck(
			env,
			f.st,
			f.cur,
			f.head,
			f.cur.workCheckLog,
			openWorkBlockers(f.cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		expect(attempts).toHaveLength(1);
		const after = (await f.store.getTask(f.cur.id))!;
		expect(after.state).toBe("queued");
		expect(after.pendingBy).toBe("supervisor");
		expect(after.pendingPrompt?.startsWith(WORK_CHECK_SENDBACK_OPENING)).toBe(
			true,
		);
		expect(after.pendingPrompt).toContain("alpha sentinel is wrong");
		expect(after.pendingPrompt).toContain(`+${ALPHA_LINE}`);
		expect(after.workCheckSendbacks).toBe(1);
		expect(after.workCheckHead).toBe(f.head);
		// The first completed check stamps the ready report it judged.
		expect(after.workCheckReport).toBe("the ready report");
		const last = after.workCheckLog.at(-1);
		expect(last?.outcome).toBe("blockers");
		expect(last?.blockers[0]?.id).toBe(1);
		expect(last?.blockers[0]?.finding).toBe("alpha sentinel is wrong");
		expect(last?.stoppedMerge).toBe(1);
		expect(last?.notes).toEqual(["a small note"]);
	}, 60_000);

	test("format retry: the validator message rides the second input, its verdict applies", async () => {
		const f = await fixture();
		const message = "the work check verdict was not valid JSON";
		const { env, attempts, postChecks } = scriptedEnv([
			{ kind: "formatError", message },
			{ kind: "verdict", verdict: PASS_VERDICT },
		]);
		const stopped = await attemptWorkCheck(
			env,
			f.st,
			f.cur,
			f.head,
			f.cur.workCheckLog,
			openWorkBlockers(f.cur.workCheckLog),
			[],
		);
		expect(stopped).toBe(false);
		expect(attempts).toHaveLength(2);
		// The first input is the plain prompt; the retry re-sends it with the
		// board validator's feedback appended (workCheckFormatRetryFeedback).
		expect(attempts[0]!.input.endsWith(message)).toBe(false);
		expect(attempts[1]!.input.startsWith(attempts[0]!.input)).toBe(true);
		expect(
			attempts[1]!.input.endsWith(
				workCheckFormatRetryFeedback({
					message,
				}),
			),
		).toBe(true);
		expect(f.logLines.some((l) => l.includes("format retry 1/2"))).toBe(true);
		const after = (await f.store.getTask(f.cur.id))!;
		expect(after.workCheckHead).toBe(f.head);
		expect(after.workCheckLog.at(-1)?.outcome).toBe("pass");
		expect(postChecks).toHaveLength(1);
		expect(postChecks[0]).toBe(f.plannedNext);
	}, 60_000);

	describe("appendWorkCheckRun", () => {
		const run = (
			at: number,
			outcome: WorkCheckRun["outcome"],
			blockerId?: number,
		): WorkCheckRun => ({
			at,
			model: null,
			outcome,
			blockers:
				blockerId === undefined
					? []
					: [
							{
								id: blockerId,
								finding: `finding ${blockerId}`,
								quote: "quoted line",
							},
						],
			notes: [],
			durationMs: 1,
		});

		test("stamps the blocker-id high-water mark and caps the log at 20 runs", () => {
			let log: WorkCheckRun[] = [];
			for (let i = 1; i <= 19; i++)
				log = appendWorkCheckRun(log, run(i, "blockers", i));
			expect(log).toHaveLength(19);
			expect(log.at(-1)?.lastBlockerId).toBe(19);
			// At the cap: the 20th run still lands.
			log = appendWorkCheckRun(log, run(20, "blockers", 20));
			expect(log).toHaveLength(20);
			expect(log[0]?.blockers[0]?.id).toBe(1);
			expect(log.at(-1)?.lastBlockerId).toBe(20);
			// The 21st run evicts the oldest; the newest blockers run survives.
			log = appendWorkCheckRun(log, run(21, "blockers", 21));
			expect(log).toHaveLength(20);
			expect(log[0]?.blockers[0]?.id).toBe(2);
			expect(log.at(-1)?.blockers[0]?.id).toBe(21);
			expect(log.at(-1)?.lastBlockerId).toBe(21);
		});

		test("an evicted newest blockers run is kept in place of the next oldest", () => {
			let log: WorkCheckRun[] = [];
			log = appendWorkCheckRun(log, run(1, "blockers", 1));
			for (let i = 2; i <= 20; i++)
				log = appendWorkCheckRun(log, run(i, "error"));
			expect(log).toHaveLength(20);
			// A pass run pushes the log past the cap while the card's only unresolved
			// blockers run sits oldest: the cap keeps it over a middle error run.
			log = appendWorkCheckRun(log, run(21, "pass"));
			expect(log).toHaveLength(20);
			expect(log[0]?.outcome).toBe("blockers");
			expect(log[0]?.blockers[0]?.id).toBe(1);
			expect(log.at(-1)?.outcome).toBe("pass");
			expect(log.at(-1)?.lastBlockerId).toBe(1);
		});
	});
});

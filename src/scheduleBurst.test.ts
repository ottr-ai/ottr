// OTTR-1354: a burst of usage-hold resumes (POST .../model {resume: true}) and replies must
// cost each call a bounded amount of scheduler work. The real createTurnLoop and createApp
// are wired as src/server.ts wires them (deps.schedule = loop.schedule); only the git and
// omp seams are fakes. A start gate holds the board's local runner, so every resumed or
// replied card stays queued and runnable while nothing starts, as on the jammed board.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, createApp, type Entry } from "./app.ts";
import { GlobalStore } from "./globalStore.ts";
import { ProjectStore } from "./store.ts";
import { createTurnLoop, type TurnOps } from "./turn.ts";
import { VmTokens } from "./vmTokens.ts";

const root = mkdtempSync(join(tmpdir(), "schedule-burst-"));
const apps: App[] = [];
const closers: { close(): Promise<void> }[] = [];

afterAll(async () => {
	for (const app of apps) {
		app.serverRef.current?.stop(true);
		await app.close();
	}
	for (const c of closers.reverse()) await c.close();
	rmSync(root, { recursive: true, force: true });
});

const never = async (): Promise<never> => {
	throw new Error("no turn may start in this test");
};
const noop = async () => {};

/** The turn seams: every git read answers at once, nothing may start a run, and `gate`
 * holds the local runner's start gate. */
function burstOps(
	board: { url: string; token: string },
	publishSoon: () => void,
	gate: Pick<TurnOps, "drainedRunner" | "tmpFullLine">,
): TurnOps {
	return {
		extensionPath: "ext.ts",
		board,
		loadMergeLfs: async () => {},
		maxTotalRuns: () => 10,
		drained: () => false,
		// The data-volume gate never holds in this fixture (OTTR-1676).
		dataFullLine: () => null,
		// OTTR-1665: the turn start's stale-lock clear, never wired to real git here.
		clearStaleWorktreeLock: async () => null,
		...gate,
		modelRoles: () => ({ default: "fake/default-model" }),
		modelFallbacks: () => ({}),
		modelList: async () => [],
		skillCatalog: () => [],
		publishSoon,
		notifyLog: () => {},
		refreshRelease: noop,
		refreshArchReview: noop,
		targetTracksRules: async () => true,
		resolveTarget: never,
		createWorktree: never,
		removeWorktree: noop,
		commitsAhead: async () => 0,
		changedFiles: async () => [],
		diffStat: async () => [],
		diffText: async () => null,
		diffTextFrom: async () => null,
		showFile: async () => null,
		revListCount: async () => null,
		cleanMergeTree: async () => null,
		isClean: async () => true,
		isIntegrated: async () => true,
		checkoutState: async () => ({ head: "head0", status: "" }),
		unsavedWork: async () => null,
		scratchOnlyFiles: async () => null,
		statusFiles: async () => [],
		quarantineUntracked: async () => ({ moved: [], refused: [] }),
		saveDoneFiles: async () => ({
			moved: [],
			copied: [],
			tooLarge: [],
			failed: [],
		}),
		worktreeHusk: async () => false,
		trackedFiles: async () => [],
		worktreeLinked: async () => true,
		ignoreInMain: noop,
		branchMergedOrGone: async () => true,
		hasRules: () => true,
		targetCommits: async () => 0,
		targetSha: async () => null,
		targetContains: async () => false,
		patchesOnTarget: async () => false,
		mergeCompanionBase: async () => null,
		batchCarried: async () => false,
		serverMergePush: async () => ({ status: "skipped" as const }),
		githubAuthHint: async () => null,
		fetchOriginBranch: async () => null,
		branchUnpushed: async () => false,
		checkedOutBranch: async () => null,
		rebaseTargetBranch: never,
		runMergeGates: never,
		mergeHoldMismatch: async () => ({
			mismatch: false,
			pushDiff: null,
			auditedTip: null,
		}),
		mergeHoldLanded: async () => false,
		resetBranchTo: async () => true,
		pidAlive: () => true,
		startRun: never,
		ensurePackages: async () => [],
		genTitle: async () => null,
		publishRelease: never,
		runReleaseCommand: never,
		runPostReleaseCommand: never,
		landPostReleaseCommand: never,
		archReviewDelta: async () => ({ delta: 0, reviewed: true, anchor: "a" }),
		commitSubjects: async () => [],
		http400Dir: join(root, "no-http400"),
	};
}

function entry(store: ProjectStore, path: string): Entry {
	return {
		path,
		name: store.name,
		store,
		target: null,
		gitless: false,
		github: null,
		protectedTarget: false,
		remote: null,
		dirty: false,
		mainUnpushed: false,
		mainBranch: null,
		latestRelease: null,
		latestImage: null,
		archReview: null,
	};
}

/** Mounts a board of three projects with about 100 open cards, sends 30 model-plus-resume
 * calls in a row, and returns each call's time, the store claims the burst made, and the
 * first project's store. */
async function burst(
	label: string,
	gate: Pick<TurnOps, "drainedRunner" | "tmpFullLine">,
): Promise<{ times: number[]; claims: number; main: ProjectStore }> {
	const projects = new Map<string, Entry>();
	const stores: ProjectStore[] = [];
	for (const name of ["alpha", "beta", "gamma"]) {
		const dir = join(root, label, name);
		mkdirSync(dir, { recursive: true });
		const store = await ProjectStore.open(dir);
		closers.push(store);
		stores.push(store);
		projects.set(store.name, entry(store, dir));
	}
	const main = stores[0];
	if (main === undefined) throw new Error("no project store");
	const now = Date.now();
	const held: string[] = [];
	// 100 open cards: 40 queued cards with a live usage-limit hold and 30 parked
	// needs_you cards in the first project, 15 parked cards in each other project.
	for (let i = 0; i < 40; i++) {
		const t = await main.createTask(`held card ${i}`);
		await main.updateTask(t.id, {
			holdUntil: now + 3_600_000,
			holdProvider: "openai-codex",
			holdWindow: "7d",
			holdSetAt: now,
			needsReason: "The openai-codex usage limit is reached.",
		});
		held.push(t.id);
	}
	for (const [n, store] of stores.entries()) {
		for (let i = 0; i < (n === 0 ? 30 : 15); i++) {
			const t = await store.createTask(`parked card ${n}-${i}`);
			await store.updateTask(t.id, { state: "needs_you", needsReason: "?" });
		}
	}

	const g = await GlobalStore.open(join(root, label, "global"));
	closers.push(g);
	const board = { url: "http://127.0.0.1:4747", token: "burst-token" };
	const loop = createTurnLoop(
		projects,
		burstOps(board, () => app.publishSoon(), gate),
	);
	const serverRef: App["serverRef"] = { current: undefined };
	const app: App = await createApp({
		gstore: g,
		defaultDir: root,
		projects,
		// OTTR-1470: the model switch route validates the selector against the
		// catalog; stubbed, so the burst never reads the machine's real omp.
		models: async () =>
			["anthropic/claude-sonnet-5-5"].map((selector) => ({
				id: selector,
				selector,
				name: selector,
				contextWindow: null,
			})),
		cancel: loop.cancel,
		stopTurn: loop.stopTurn,
		creditStop: loop.creditStop,
		creditRelease: loop.creditRelease,
		finishKept: loop.finishKept,
		claimedPids: () => new Set<number>(),
		schedule: loop.schedule,
		slotsUsed: () => loop.slotsUsed(),
		quotaSnapshot: () => null,
		tmpSpace: () => null,
		memoryProbe: async () => null,
		serverVersion: "test",
		port: 0,
		publicHosts: [],
		shared: {
			maxTotalRuns: 10,
			reviewCheck: true,
			workCheck: true,
			idleReviews: true,
			trendingScan: true,
			commitIdentity: null,
			checkRouting: null,
			removedPaths: [],
			envValues: {},
			envPlain: {},
			projectPaths: [],
			projectOrder: [],
		},
		serverRef,
		board,
		vmTokens: new VmTokens({ file: null }),
	});
	apps.push(app);
	const srv = Bun.serve({ port: 0, ...app.serveOptions });
	serverRef.current = srv;
	await loop.schedule();

	// Every claim the scheduler tries goes through the project store's claimTurn.
	let claims = 0;
	for (const store of stores) {
		const claimTurn = store.claimTurn.bind(store);
		store.claimTurn = (...args) => {
			claims += 1;
			return claimTurn(...args);
		};
	}

	const post = async (path: string, body: unknown): Promise<number> => {
		const started = performance.now();
		const res = await fetch(new URL(path, srv.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				Host: "127.0.0.1:0",
				Origin: "http://127.0.0.1:0",
			},
			body: JSON.stringify(body),
		});
		const ms = performance.now() - started;
		expect(res.status).toBe(200);
		await res.arrayBuffer();
		return ms;
	};

	const base = `/api/projects/${main.name}/tasks`;
	const resume = async (id: string | undefined): Promise<number> =>
		await post(`${base}/${id}/model`, {
			model: "anthropic/claude-sonnet-5-5",
			resume: true,
		});
	// One unmeasured warm-up call pays the process's first-request costs (route and
	// JIT warm-up), so the first measured call is a normal call. It resumes the 31st card.
	await resume(held[30]);
	// The first state frame build is a one-time cost too (about 1.7 s here): finish it
	// before the burst, or it lands on whichever measured call overlaps it.
	const state = await fetch(new URL("/api/state", srv.url), {
		headers: { Host: "127.0.0.1:0" },
	});
	expect(state.status).toBe(200);
	await state.arrayBuffer();
	const warmClaims = claims;
	claims = 0;
	const times: number[] = [];
	// 30 model-plus-resume calls in a row, each on its own held card.
	for (let i = 0; i < 30; i++) times.push(await resume(held[i]));
	// Nothing started: every resumed card waits behind the start gate.
	expect(loop.slotsUsed()).toBe(0);
	console.log(
		`${label}: warm-up claims ${warmClaims}, claims ${claims}, call ms ${times.map((t) => t.toFixed(0)).join(" ")}`,
	);
	return { times, claims, main };
}

/** The median of a number list: the mean of the two middle values of the sorted list. */
function median(values: number[]): number {
	const s = [...values].sort((a, b) => a - b);
	const mid = s.length >> 1;
	const lower = s[mid - 1] ?? 0;
	const upper = s[mid] ?? lower;
	return (lower + upper) / 2;
}

/** The burst stays even: the median of the last ten calls takes at most twice the
 * median of the first ten. One slow moment of a busy computer cannot make it red;
 * a per-call cost that grows through the burst still does. */
function expectBounded(times: number[]): void {
	expect(median(times.slice(-10))).toBeLessThanOrEqual(
		2 * median(times.slice(0, 10)),
	);
}

test("expectBounded finds a growing per-call cost and forgives single slow calls", () => {
	// 30 calls whose time grows by one unit per call: the burst leaks per-call work.
	expect(() =>
		expectBounded(Array.from({ length: 30 }, (_, i) => 2 + i)),
	).toThrow();
	// The median of ten values is the mean of its two middle values: five slow calls
	// in the last window lift it to 10.5, past the bound of 10.
	expect(() =>
		expectBounded([
			...Array.from({ length: 25 }, () => 5),
			...Array.from({ length: 5 }, () => 16),
		]),
	).toThrow();
	// Equal calls with single slow moments, one early and one as the last call: a
	// busy computer, no leak. The old first-versus-last rule failed here; the
	// medians hold.
	expect(() =>
		expectBounded(
			Array.from({ length: 30 }, (_, i) => (i === 5 || i === 29 ? 100 : 5)),
		),
	).not.toThrow();
});

test("a drained runner: a burst of resumes costs each call bounded work", async () => {
	const { times, claims } = await burst("drained", {
		drainedRunner: (id) => id === "local",
		tmpFullLine: () => null,
	});
	expectBounded(times);
	// The held gate refuses every claim, so the dispatch tries none: 2+3+...+31 before.
	expect(claims).toBe(0);
}, 20_000);

test("a full /tmp: each waiting card claims once to get the reason, then waits for free", async () => {
	const line = "local /tmp has 100 MB free";
	const { times, claims, main } = await burst("tmpfull", {
		drainedRunner: () => false,
		tmpFullLine: (runner) => (runner === "local" ? line : null),
	});
	expectBounded(times);
	// One refused claim per card writes the gate's reason on it; later passes skip it.
	expect(claims).toBe(30);
	const waiting = (await main.listTasks()).filter(
		(t) => t.state === "queued" && t.holdUntil === null,
	);
	// The 30 measured cards and the warm-up card.
	expect(waiting.length).toBe(31);
	for (const t of waiting) expect(t.needsReason).toBe(line);
}, 20_000);

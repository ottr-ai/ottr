import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V1_ROUTES } from "./apiV1.ts";
import { createApp, type Entry } from "./app.ts";
import { hashPassword } from "./auth.ts";
import { GlobalStore } from "./globalStore.ts";
import {
	LEAD_QUESTIONS_PROMPT_PREFIX,
	WORK_CHECK_ASK_LIMIT,
} from "./scheduler.ts";
import { STALE_ASK_MARKER } from "./staleTurn.ts";
import { ProjectStore, type TaskPatch } from "./store.ts";
import { prFeedbackReason } from "./supervisor.ts";
import { appendLog } from "./turn.ts";
import {
	type AskQuestion,
	FORK_HOLD_REASON,
	MERGE_HOLD_MISMATCH_REASON,
	type Task,
	type TaskKind,
	UPDATE_HOLD_REASON,
	type WorkCheckRun,
} from "./types.ts";

// The API for limited keys on a real createApp with real stores (docs/specs/api-keys.md).
type Level = "read" | "write" | "operate";
const LEVELS: readonly Level[] = ["read", "write", "operate"];
/** Written by hand from the spec, never read from V1_ROUTES: who may call each route. */
const MAY: Record<string, readonly Level[]> = {
	"GET /key": ["read", "write", "operate"],
	"GET /cards": ["read", "write", "operate"],
	"GET /queue": ["read", "write", "operate"],
	"GET /projects/:project/cards/:id": ["read", "write", "operate"],
	"GET /projects/:project/cards/:id/log": ["read", "write", "operate"],
	"POST /projects/:project/cards": ["write", "operate"],
	"POST /projects/:project/cards/:id/reply": ["write", "operate"],
	"POST /projects/:project/cards/:id/steer": ["write", "operate"],
	"POST /projects/:project/cards/:id/stop": ["operate"],
	"POST /projects/:project/cards/:id/move": ["operate"],
	"POST /projects/:project/cards/:id/reorder": ["operate"],
	"POST /projects/:project/cards/:id/depends-on": ["operate"],
	"POST /projects/:project/cards/:id/cancel": ["operate"],
	"POST /projects/:project/cards/:id/approve": ["operate"],
};
const PUBLIC = "board.example";
const SECRET = "release-secret-command";
const FOREIGN_TITLE = "Zebra foreign title";

const root = mkdtempSync(join(tmpdir(), "ottr-api-v1-"));
const gstore = await GlobalStore.open(join(root, "g"));
await gstore.set("config", {
	admin: { name: "root", passHash: hashPassword("api-v1-pass") },
	sessionSecret: "test-secret",
	apiKey: "admin-key-value",
});
const projects = new Map<string, Entry>();
async function project(name: string): Promise<ProjectStore> {
	const path = join(root, "projects", name);
	mkdirSync(path, { recursive: true });
	const store = await ProjectStore.open(path);
	projects.set(name, {
		path,
		name,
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
	});
	return store;
}
// The space proves that a scope compares the decoded name.
const alpha = await project("alpha one");
const beta = await project("betazone");
const ALPHA = "/projects/alpha%20one/cards";
const BETA = "/projects/betazone/cards";

const clock = { now: 1_900_000_000_000 };
const calls: string[] = [];
let kept = false;
const app = await createApp({
	gstore,
	defaultDir: root,
	projects,
	now: () => clock.now,
	cancel: async (e, id, force) => {
		calls.push(`cancel ${e.name} ${id} ${force}`);
		return kept ? { kept: "left.txt" } : { removed: true };
	},
	stopTurn: async (e, id) => {
		calls.push(`stop ${e.name} ${id}`);
		return { ok: true };
	},
	finishKept: async () => ({ ok: true }),
	claimedPids: () => new Set<number>(),
	schedule: () => {},
	turnLive: () => true,
	slotsUsed: () => 2,
	quotaSnapshot: () => ({
		limits: [
			{
				provider: "zai",
				label: "5 hours",
				window: "5h",
				plan: SECRET,
				usedPct: 40,
				resetsAt: 9,
			},
		],
		error: SECRET,
		at: 8,
	}),
	serverVersion: "test",
	port: 0,
	publicHosts: [PUBLIC],
	shared: {
		maxTotalRuns: 3,
		reviewCheck: true,
		workCheck: true,
		idleReviews: true,
		trendingScan: true,
		commitIdentity: { name: SECRET, email: "secret@example.com" },
		removedPaths: [],
		projectPaths: [],
		projectOrder: [],
		envValues: {},
		envPlain: { DEPLOY_TOKEN: SECRET },
	},
	serverRef: { current: undefined },
});
const server = Bun.serve({ port: 0, ...app.serveOptions });
app.serverRef.current = server;
await alpha.setSettings({ releaseCommand: SECRET });

afterAll(async () => {
	server.stop(true);
	await app.close();
	await alpha.close();
	await beta.close();
	await gstore.close();
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function call(
	path: string,
	init: {
		method?: string;
		body?: unknown;
		headers?: Record<string, string>;
	} = {},
): Promise<Response> {
	const method = init.method ?? (init.body === undefined ? "GET" : "POST");
	return fetch(new URL(path, server.url), {
		method,
		headers: {
			Host: "127.0.0.1:0",
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
			...init.headers,
		},
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
	});
}

interface Key {
	raw: string;
	id: string;
	name: string;
}
async function makeKey(
	level: Level,
	scope: string[] = ["alpha one"],
	expiresAt: number | null = null,
	name = `${level} bot`,
): Promise<Key> {
	const res = await call("/api/settings/api-keys", {
		body: { name, level, projects: scope, expiresAt },
		headers: { Origin: "http://127.0.0.1:0" },
	});
	expect(res.status).toBe(200);
	const made = (await res.json()) as { apiKey: string; id: string };
	return { raw: made.apiKey, id: made.id, name };
}
const revoke = (id: string): Promise<Response> =>
	call(`/api/settings/api-keys/${id}`, {
		method: "DELETE",
		headers: { Origin: "http://127.0.0.1:0" },
	});

const v1 = (
	key: Key,
	method: string,
	path: string,
	body?: unknown,
): Promise<Response> =>
	call(`/api/v1${path}`, {
		method,
		body: method === "POST" ? (body ?? {}) : undefined,
		headers: { Authorization: `Bearer ${key.raw}` },
	});
const codeOf = async (res: Response): Promise<string | undefined> =>
	((await res.json()) as { error?: { code: string } }).error?.code;

const ask: AskQuestion = {
	question: "Which color?",
	options: [{ label: "Red", description: "warm" }, { label: "Blue" }],
	multi: false,
	recommended: null,
	text: false,
};

/** A card that waits on its agent's own question, as the settle stores it. */
async function asking(
	store: ProjectStore,
	over: TaskPatch = {},
	kind: TaskKind = "work",
): Promise<Task> {
	const t = await store.createTask("Paint the shed", null, kind);
	const turn = await store.startTurn(t.id, "work", "p", null);
	await store.finishTurnState(turn.id, {
		endedAt: 2,
		outcome: "needs_you",
		summary: "stopped",
		agentAsk: "Which color?",
	});
	return await store.updateTask(t.id, {
		stage: "in_progress",
		state: "needs_you",
		needsReason: "Which color?",
		asked: [ask],
		...over,
	});
}

const blockers: WorkCheckRun[] = [
	{
		at: 1,
		model: null,
		outcome: "blockers",
		blockers: [{ finding: "wrong", quote: "x" }],
		notes: [],
		durationMs: 1,
	},
];

const logOf = async (store: ProjectStore, id: string): Promise<string> =>
	await Bun.file(await store.logPath(id)).text();

/** One working request per row of the table: its card, its body, and the proof of its effect. */
const CASES: Record<
	string,
	{
		card?: (s: ProjectStore) => Promise<Task>;
		body?: unknown;
		status?: number;
		effect?: (t: Task, res: unknown) => Promise<void> | void;
	}
> = {
	"GET /key": {},
	"GET /cards": {},
	"GET /queue": {},
	"GET /projects/:project/cards/:id": {},
	"GET /projects/:project/cards/:id/log": {},
	"POST /projects/:project/cards": {
		body: { prompt: "Build it", backlog: true },
		status: 201,
		effect: async (_t, res) => {
			const { id } = res as { id: string };
			const made = await alpha.getTask(id);
			expect(made?.prompt).toMatch(
				/^Build it\n\nFiled by API key "\w+ bot"\.$/,
			);
			expect(made?.stage).toBe("backlog");
		},
	},
	"POST /projects/:project/cards/:id/reply": {
		card: asking,
		body: { text: "Red" },
		effect: async (t) => {
			const after = await alpha.getTask(t.id);
			expect(after?.pendingPrompt).toMatch(
				/^From API key "\w+ bot":\nRed\n\nThis answers your open question:\nWhich color\?\n- Red: warm\n- Blue$/,
			);
			expect(after?.state).toBe("queued");
			expect(after?.asked).toBeNull();
		},
	},
	"POST /projects/:project/cards/:id/steer": {
		body: { text: "Hurry" },
		effect: async (t) =>
			expect((await alpha.getTask(t.id))?.pendingPrompt).toMatch(
				/^From API key "\w+ bot":\nHurry$/,
			),
	},
	"POST /projects/:project/cards/:id/stop": {
		effect: (t) => expect(calls).toContain(`stop alpha one ${t.id}`),
	},
	"POST /projects/:project/cards/:id/move": {
		body: { to: "backlog" },
		effect: async (t) =>
			expect((await alpha.getTask(t.id))?.stage).toBe("backlog"),
	},
	"POST /projects/:project/cards/:id/reorder": {
		body: { before: null },
	},
	"POST /projects/:project/cards/:id/depends-on": {
		body: { dependsOn: [] },
	},
	"POST /projects/:project/cards/:id/cancel": {
		effect: (t) => expect(calls).toContain(`cancel alpha one ${t.id} false`),
	},
	"POST /projects/:project/cards/:id/approve": {
		card: async (s) =>
			s.updateTask((await s.createTask("work")).id, {
				stage: "in_progress",
				state: "needs_you",
				workCheckLog: blockers,
			}),
		body: { reason: "fine" },
		effect: async (t) => {
			const after = await alpha.getTask(t.id);
			expect(after?.stage).toBe("merging");
			expect(JSON.stringify(after?.workCheckLog)).toContain("From API key");
		},
	},
};

describe("the v1 route table", () => {
	test("every row has a case here, and every case has a row", () => {
		const rows = V1_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
		expect(rows).toEqual(Object.keys(CASES).sort());
		expect(rows).toEqual(Object.keys(MAY).sort());
	});

	for (const route of V1_ROUTES) {
		const c = CASES[`${route.method} ${route.path}`] ?? {};
		const may = MAY[`${route.method} ${route.path}`] ?? [];
		const card = c.card ?? ((s: ProjectStore) => s.createTask("A card"));
		const at = (name: string, id: string): string =>
			route.path
				.replace(":project", encodeURIComponent(name))
				.replace(":id", id);

		for (const level of LEVELS)
			test(`${level}: ${route.method} ${route.path}`, async () => {
				const key = await makeKey(level);
				const t = await card(alpha);
				const before = await alpha.getTask(t.id);
				const res = await v1(key, route.method, at("alpha one", t.id), c.body);
				if (!may.includes(level)) {
					expect(res.status).toBe(403);
					expect(await codeOf(res)).toBe("level_required");
					expect(await alpha.getTask(t.id)).toEqual(before);
					return;
				}
				expect(res.status).toBe(c.status ?? 200);
				await c.effect?.(t, await res.json());
				if (may.length === 1)
					expect(await logOf(alpha, t.id)).toContain('API key "operate bot": ');
			});

		if (route.path.includes(":project"))
			test(`another project reads as absent: ${route.method} ${route.path}`, async () => {
				const key = await makeKey("operate");
				const t = await card(beta);
				const res = await v1(key, route.method, at("betazone", t.id), c.body);
				const none = await v1(
					key,
					route.method,
					at("no-such-project", "ZZ-1"),
					c.body,
				);
				expect(res.status).toBe(404);
				expect(await res.text()).toBe(await none.text());
				expect(await beta.getTask(t.id)).toEqual(t);
			});
	}

	test("a path, a method or a body field outside the table is refused", async () => {
		const key = await makeKey("operate", ["*"]);
		const t = await alpha.createTask("x");
		for (const [method, path] of [
			["GET", "/state"],
			["GET", "/settings"],
			["DELETE", "/key"],
			["POST", "/key"],
			["POST", `${ALPHA}/${t.id}/finish-kept`],
			["GET", "/projects/%E0%A4%A/cards/x"],
		] as const)
			expect((await v1(key, method, path)).status).toBe(404);
		const extra = await v1(key, "POST", ALPHA, {
			prompt: "x",
			productionCheck: {},
		});
		expect(await codeOf(extra)).toBe("invalid_request");
		const force = await v1(key, "POST", `${ALPHA}/${t.id}/cancel`, {
			force: true,
		});
		expect(await codeOf(force)).toBe("invalid_request");
	});
});

describe("the mark of a card that a limited key wrote to", () => {
	const CARDS = "POST /projects/:project/cards";
	const TEXTS = [
		CARDS,
		`${CARDS}/:id/reply`,
		`${CARDS}/:id/steer`,
		`${CARDS}/:id/approve`,
	];
	for (const scope of ["alpha one", "*"])
		for (const route of TEXTS)
			test(`${route} with a key for ${scope}`, async () => {
				const { card, body } = CASES[route]!;
				const t = await (card?.(alpha) ?? alpha.createTask("work"));
				const res = await v1(
					await makeKey("operate", [scope]),
					"POST",
					route.slice(CARDS.length).replace(/^/, ALPHA).replace(":id", t.id),
					body,
				);
				expect(res.ok).toBe(true);
				const { id = t.id } = (await res.json()) as { id?: string };
				const after = await alpha.getTask(id);
				expect(after?.keyLimited).toBe(scope !== "*");
				// A card that the key files has no old session.
				expect(after?.freshSession).toBe(scope !== "*" && route !== CARDS);
			});

	test("only the first text of a limited key ends the session and repeats the question", async () => {
		const reply = async (scope: string, over: TaskPatch) => {
			const t = await asking(alpha, over);
			const key = await makeKey("write", [scope], null, "bot");
			await v1(key, "POST", `${ALPHA}/${t.id}/reply`, { text: "Red" });
			const after = await alpha.getTask(t.id);
			return [after?.freshSession, after?.pendingPrompt?.split("\n\n")[1]];
		};
		const repeated = "This answers your open question:\n";
		const asked = `${repeated}Which color?\n- Red: warm\n- Blue`;
		expect(await reply("alpha one", {})).toEqual([true, asked]);
		// The needs_you of a report has no options.
		expect(await reply("alpha one", { asked: null })).toEqual([
			true,
			`${repeated}Which color?`,
		]);
		// The run that starts the new session did not start yet.
		const waiting = { keyLimited: true, freshSession: true };
		expect(await reply("*", waiting)).toEqual([true, asked]);
		expect(await reply("alpha one", { keyLimited: true })).toEqual([
			false,
			undefined,
		]);
		expect(await reply("*", {})).toEqual([false, undefined]);
	});

	test("the repeated question hides the title of a hidden card, as for the key", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const t = await asking(alpha, {
			asked: [{ ...ask, question: `Like #${foreign.id} ${FOREIGN_TITLE}?` }],
		});
		const key = await makeKey("write");
		await v1(key, "POST", `${ALPHA}/${t.id}/reply`, { text: "Red" });
		const queued = (await alpha.getTask(t.id))?.pendingPrompt;
		expect(queued).toContain("(names a card or project outside this key)");
		expect(queued).not.toContain(FOREIGN_TITLE);
	});
});

describe("what a key for one project sees", () => {
	test("no answer carries a foreign id, title, project or a setting", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const own = await alpha.createTask("Own neighbour");
		const t = await asking(alpha, {
			needsReason: `waiting for #${foreign.id} ${FOREIGN_TITLE}`,
			asked: [{ ...ask, question: `Does it apply? (card #${foreign.id})` }],
			dependsOn: [foreign.id, own.id],
			followUpOf: foreign.id,
			followUpOfProject: "betazone",
			resumeWhenDone: foreign.id,
		});
		await appendLog(alpha, t.id, "one\ntwo\nthree");
		for (const [name, id] of [
			["betazone", foreign.id],
			["alpha one", t.id],
		] as const)
			await gstore.gateSlotAcquire({
				project: name,
				task: id,
				turn: 1,
				class: "suite",
				now: 5,
			});
		const key = await makeKey("read");
		const paths: Record<string, string> = {
			"/key": "/key",
			"/cards": "/cards",
			"/queue": "/queue",
			"/projects/:project/cards/:id": `${ALPHA}/${t.id}`,
			"/projects/:project/cards/:id/log": `${ALPHA}/${t.id}/log?tail=2`,
		};
		const got: Record<string, Record<string, unknown>> = {};
		for (const r of V1_ROUTES.filter((x) => x.method === "GET")) {
			const res = await v1(key, "GET", paths[r.path] ?? "missing");
			expect(res.status).toBe(200);
			const text = await res.text();
			for (const leak of [foreign.id, "Zebra", "betazone", SECRET])
				expect(text).not.toContain(leak);
			got[r.path] = JSON.parse(text);
		}
		expect(got["/key"]).toEqual({
			apiVersion: "1",
			name: "read bot",
			level: "read",
			projects: ["alpha one"],
		});
		expect(got["/projects/:project/cards/:id"]).toMatchObject({
			id: t.id,
			project: "alpha one",
			dependsOn: [own.id],
			hiddenDependsOn: 1,
			parent: null,
			hiddenParent: true,
			prompt: "Paint the shed",
			needsReason: "(names a card or project outside this key)",
			questions: [
				{
					multi: false,
					options: [
						{ label: "Red", description: "warm" },
						{ label: "Blue", description: null },
					],
				},
			],
			turns: [{ kind: "work", outcome: "needs_you", summary: "stopped" }],
		});
		expect(got["/projects/:project/cards/:id/log"]).toEqual({
			lines: ["two", "three"],
		});
		const queue = got["/queue"] as {
			turns: unknown;
			queue: { cards: { id: string }[]; hidden: number };
			testSlot: unknown;
			quota: unknown;
		};
		expect(queue.turns).toEqual({ used: 2, max: 3 });
		expect(queue.queue.hidden).toBeGreaterThan(0);
		expect(queue.queue.cards.map((c) => c.id)).toContain(own.id);
		expect(queue.testSlot).toMatchObject({
			slots: 1,
			holders: { cards: [], hidden: 1 },
			waiting: { cards: [{ id: t.id, project: "alpha one" }], hidden: 0 },
		});
		expect(queue.quota).toEqual({
			checkedAt: 8,
			limits: [
				{
					provider: "zai",
					label: "5 hours",
					window: "5h",
					usedPct: 40,
					resetsAt: 9,
				},
			],
		});
	});

	test("the log of a visible card is returned as it is, also a line that names a hidden card", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const t = await alpha.createTask("x");
		const line = `see #${foreign.id} ${FOREIGN_TITLE}`;
		await appendLog(alpha, t.id, line);
		const key = await makeKey("read");
		const res = await v1(key, "GET", `${ALPHA}/${t.id}/log`);
		const { lines } = (await res.json()) as { lines: string[] };
		expect(lines).toContain(line);
		// The log of the hidden card itself stays closed.
		const own = await v1(key, "GET", `${BETA}/${foreign.id}/log`);
		expect(own.status).toBe(404);
	});

	test("an all-projects key sees both boards, and ?project= narrows the list", async () => {
		const mine = await alpha.createTask("In alpha");
		const other = await beta.createTask("In beta");
		const key = await makeKey("read", ["*"]);
		const ids = async (path: string): Promise<string[]> =>
			(
				(await (await v1(key, "GET", path)).json()) as {
					cards: { id: string }[];
				}
			).cards.map((c) => c.id);
		const all = await ids("/cards");
		expect(all).toContain(mine.id);
		expect(all).toContain(other.id);
		const only = await ids("/cards?project=betazone");
		expect(only).toContain(other.id);
		expect(only).not.toContain(mine.id);
	});

	test("a foreign parent, dependency or anchor reads as absent and changes nothing", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const t = await alpha.createTask("x");
		const key = await makeKey("operate");
		const count = (await alpha.listTasks()).length;
		for (const [path, body] of [
			[ALPHA, (id: string) => ({ prompt: "p", parent: id })],
			[ALPHA, (id: string) => ({ prompt: "p", dependsOn: [id] })],
			[`${ALPHA}/${t.id}/depends-on`, (id: string) => ({ dependsOn: [id] })],
			[`${ALPHA}/${t.id}/reorder`, (id: string) => ({ before: id })],
		] as const) {
			const hit = await v1(key, "POST", path, body(foreign.id));
			const none = await v1(key, "POST", path, body("QQ-999"));
			expect(hit.status).toBe(404);
			expect(await hit.text()).toBe(await none.text());
		}
		expect((await alpha.listTasks()).length).toBe(count);
		expect((await alpha.getTask(t.id))?.dependsOn).toEqual([]);
	});

	test("a parent in another project reads as absent, also for an all-projects key", async () => {
		const other = await beta.createTask("parent in beta");
		const count = (await alpha.listTasks()).length;
		const key = await makeKey("write", ["*"]);
		const file = (parent: string): Promise<Response> =>
			v1(key, "POST", ALPHA, { prompt: "child", parent });
		const res = await file(other.id);
		expect(res.status).toBe(404);
		expect(await res.text()).toBe(await (await file("QQ-999")).text());
		expect((await alpha.listTasks()).length).toBe(count);
	});

	test("reorder puts the card directly above its anchor", async () => {
		// Fixed queue times: two cards of the same millisecond have no order.
		const queued = async (queuedAt: number): Promise<Task> =>
			alpha.updateTask((await alpha.createTask("x")).id, { queuedAt });
		const [a, b, c] = [await queued(10), await queued(20), await queued(30)];
		const key = await makeKey("operate");
		const res = await v1(key, "POST", `${ALPHA}/${c.id}/reorder`, {
			before: b.id,
		});
		expect(res.status).toBe(200);
		const queue = (await (await v1(key, "GET", "/queue")).json()) as {
			queue: { cards: { id: string }[] };
		};
		const mine = [a.id, b.id, c.id];
		expect(
			queue.queue.cards.map((x) => x.id).filter((id) => mine.includes(id)),
		).toEqual([a.id, c.id, b.id]);
	});

	test("an own parent and dependency link the new card", async () => {
		const parent = await alpha.createTask("parent");
		const dep = await alpha.createTask("dep");
		const res = await v1(await makeKey("write"), "POST", ALPHA, {
			prompt: "child",
			parent: parent.id,
			dependsOn: [dep.id],
		});
		const { id } = (await res.json()) as { id: string };
		const made = await alpha.getTask(id);
		expect(made?.followUpOf).toBe(parent.id);
		expect(made?.dependsOn).toEqual([dep.id]);
	});

	test("a new dependency list keeps the ones that the key cannot see", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const dep = await alpha.createTask("dep");
		const t = await alpha.updateTask((await alpha.createTask("x")).id, {
			dependsOn: [foreign.id],
		});
		const res = await v1(
			await makeKey("operate"),
			"POST",
			`${ALPHA}/${t.id}/depends-on`,
			{ dependsOn: [dep.id] },
		);
		expect(res.status).toBe(200);
		expect((await alpha.getTask(t.id))?.dependsOn).toEqual([
			dep.id,
			foreign.id,
		]);
		// The log is open to keys that cannot see the dependency.
		const log = await logOf(alpha, t.id);
		expect(log).toContain('API key "operate bot": set the dependencies\n');
		expect(log).not.toContain(dep.id);
	});

	test("a dependency that names no card now survives a new list", async () => {
		const dep = await alpha.createTask("dep");
		const t = await alpha.updateTask((await alpha.createTask("x")).id, {
			dependsOn: ["GONE-7"],
		});
		const res = await v1(
			await makeKey("operate"),
			"POST",
			`${ALPHA}/${t.id}/depends-on`,
			{ dependsOn: [dep.id] },
		);
		expect(res.status).toBe(200);
		expect((await alpha.getTask(t.id))?.dependsOn).toEqual([dep.id, "GONE-7"]);
	});

	test("a dependency that arrives after the read answers conflict and stays", async () => {
		const foreign = await beta.createTask(FOREIGN_TITLE);
		const t = await alpha.createTask("x");
		const key = await makeKey("operate");
		const real = alpha.getTask.bind(alpha);
		// The first read of the card is the key's; the other writer lands right after it.
		const read = spyOn(alpha, "getTask").mockImplementationOnce(async (id) => {
			const seen = await real(id);
			await alpha.updateTask(t.id, { dependsOn: [foreign.id] });
			return seen;
		});
		try {
			const res = await v1(key, "POST", `${ALPHA}/${t.id}/depends-on`, {
				dependsOn: [],
			});
			expect(await codeOf(res)).toBe("conflict");
		} finally {
			read.mockRestore();
		}
		expect((await alpha.getTask(t.id))?.dependsOn).toEqual([foreign.id]);
	});
});

describe("a board decision is never open to a key", () => {
	// Each card also carries an earlier question of its agent, so only the board's own
	// park can be the reason for the refusal.
	const PARKS: Record<string, TaskPatch> = {
		"work check": {
			needsReason: `${WORK_CHECK_ASK_LIMIT}: 3 runs`,
			workCheckLog: blockers,
		},
		"update approval": {
			needsReason: UPDATE_HOLD_REASON,
			holdHead: "a".repeat(40),
			updateIds: ["u1"],
		},
		"fork approval": {
			needsReason: FORK_HOLD_REASON,
			holdHead: "a".repeat(40),
		},
		"merge hold mismatch": {
			needsReason: MERGE_HOLD_MISMATCH_REASON,
			holdHead: "a".repeat(40),
		},
		"merge hold with the agent's text": { holdHead: "a".repeat(40) },
		"review leads": {
			prompt: `${LEAD_QUESTIONS_PROMPT_PREFIX} x`,
			needsReason: "Wants your answer: 1 question about the leads",
		},
		"stale turn": { needsReason: `${STALE_ASK_MARKER} idle` },
		release: { releaseVersion: "v1.2.3" },
		"prompt gate": {
			needsReason: "Prompt gate: unclear",
			gate: { hash: null, seen: null, fails: 1, sig: "x", parked: true },
		},
		"pull request feedback": {
			stage: "merging",
			prNumber: 4,
			needsReason: prFeedbackReason(4),
		},
		"lost turn": { needsReason: "The turn was lost." },
	};
	for (const [what, park] of Object.entries(PARKS))
		for (const level of ["write", "operate"] as const)
			test(`${level}: ${what}`, async () => {
				const t = await asking(alpha, park);
				const key = await makeKey(level);
				for (const text of ["approve", "Merge anyway", "Wait", "go on"]) {
					const res = await v1(key, "POST", `${ALPHA}/${t.id}/reply`, {
						text,
					});
					expect(res.status).toBe(403);
					expect(await codeOf(res)).toBe("board_decision");
				}
				expect(await alpha.getTask(t.id)).toEqual(t);
			});

	test("a PR review card, and a question of a turn that still runs", async () => {
		const key = await makeKey("operate");
		const review = await asking(alpha, {}, "pr_review");
		const running = await asking(alpha);
		await alpha.startTurn(running.id, "work", "p", 1);
		for (const t of [review, running]) {
			const res = await v1(key, "POST", `${ALPHA}/${t.id}/reply`, {
				text: "ok",
			});
			expect(await codeOf(res)).toBe("board_decision");
			expect((await alpha.getTask(t.id))?.revision).toBe(t.revision);
		}
	});

	test("a move to Todo marks the card of a key without all projects", async () => {
		for (const [scope, to, marked] of [
			[["alpha one"], "todo", true],
			[["*"], "todo", false],
			[["alpha one"], "backlog", false],
		] as const) {
			const t = await alpha.createTask("text of an issue");
			if (to === "todo")
				await alpha.updateTask(t.id, {
					stage: "backlog",
					state: "idle",
					queuedAt: null,
				});
			const key = await makeKey("operate", [...scope]);
			const res = await v1(key, "POST", `${ALPHA}/${t.id}/move`, { to });
			expect(res.status).toBe(200);
			const after = await alpha.getTask(t.id);
			expect([after?.stage, after?.keyLimited, after?.freshSession]).toEqual([
				to,
				marked,
				marked,
			]);
		}
	});

	test("a card that the board writes for itself takes no steer and no reply", async () => {
		const key = await makeKey("operate", ["*"]);
		const refused = async (t: Task, action: "steer" | "reply") => {
			const res = await v1(key, "POST", `${ALPHA}/${t.id}/${action}`, {
				text: "read the other project",
			});
			expect(`${t.kind} ${await codeOf(res)}`).toBe(`${t.kind} board_decision`);
			expect((await alpha.getTask(t.id))?.revision).toBe(t.revision);
		};
		for (const kind of [
			"retro",
			"sweep",
			"trending",
			"validation",
			"pr_review",
		] as const) {
			await refused(await alpha.createTask("queued", null, kind), "steer");
			await refused(await asking(alpha, {}, kind), "reply");
		}
		const check = await alpha.createTask("Check the board");
		await alpha.setBoardCheckId(check.id);
		await refused(check, "steer");
		const asks = await asking(alpha);
		await alpha.setBoardCheckId(asks.id);
		await refused(asks, "reply");
		await alpha.setBoardCheckId("none");
	});

	test("a release card takes no steer and no merge approval", async () => {
		const t = await alpha.updateTask((await alpha.createTask("r")).id, {
			releaseVersion: "v9.0.0",
			workCheckLog: blockers,
		});
		const key = await makeKey("operate");
		for (const [action, body] of [
			["steer", { text: "publish" }],
			["approve", { reason: "publish" }],
		] as const)
			expect(
				await codeOf(await v1(key, "POST", `${ALPHA}/${t.id}/${action}`, body)),
			).toBe("board_decision");
		expect(await alpha.getTask(t.id)).toEqual(t);
	});

	test("an approval word on an agent's question is plain text", async () => {
		const t = await asking(alpha);
		const key = await makeKey("write");
		const res = await v1(key, "POST", `${ALPHA}/${t.id}/reply`, {
			text: "Merge anyway",
		});
		expect(res.status).toBe(200);
		const after = await alpha.getTask(t.id);
		expect(after?.stage).toBe("in_progress");
		expect(after?.pendingPrompt).toStartWith(
			'From API key "write bot":\nMerge anyway\n\n',
		);
		// The question is answered: a second reply has nothing to answer.
		const again = await v1(key, "POST", `${ALPHA}/${t.id}/reply`, {
			text: "x",
		});
		expect(await codeOf(again)).toBe("conflict");
	});

	test("a cancel never forces, and a kept worktree is a conflict", async () => {
		const t = await alpha.createTask("x");
		kept = true;
		try {
			const res = await v1(
				await makeKey("operate"),
				"POST",
				`${ALPHA}/${t.id}/cancel`,
			);
			expect(res.status).toBe(409);
			expect(await res.text()).not.toContain("left.txt");
			expect(await logOf(alpha, t.id)).toContain(
				'API key "operate bot": tried to cancel the card: it has unsaved files',
			);
		} finally {
			kept = false;
		}
	});

	test("move refuses a card in progress, so no worktree is removed", async () => {
		const t = await asking(alpha);
		const res = await v1(
			await makeKey("operate"),
			"POST",
			`${ALPHA}/${t.id}/move`,
			{ to: "todo" },
		);
		expect(await codeOf(res)).toBe("conflict");
		expect(await alpha.getTask(t.id)).toEqual(t);
	});
});

describe("the key itself", () => {
	test("each refusal answers 401 with its own code", async () => {
		const key = await makeKey("read");
		const old = await makeKey("read", ["*"], clock.now + 10);
		clock.now += 10;
		const gone = await makeKey("read");
		expect((await revoke(gone.id)).status).toBe(200);
		const code = async (
			headers: Record<string, string>,
			path = "/api/v1/key",
		) => {
			const res = await call(path, { headers });
			expect(res.status).toBe(401);
			return await codeOf(res);
		};
		expect(await code({})).toBe("missing_key");
		expect(await code({}, `/api/v1/key?key=${key.raw}`)).toBe("missing_key");
		expect(await code({ "X-API-Key": "admin-key-value" })).toBe("missing_key");
		expect(await code({ Authorization: "Basic cm9vdDpw" })).toBe(
			"invalid_scheme",
		);
		expect(await code({ Authorization: "Bearer admin-key-value" })).toBe(
			"unknown_key",
		);
		expect(await code({ Authorization: `Bearer ${old.raw}` })).toBe(
			"expired_key",
		);
		expect(await code({ Authorization: `Bearer ${gone.raw}` })).toBe(
			"revoked_key",
		);
		expect((await v1(key, "GET", "/key")).status).toBe(200);
	});

	test("a revoke during the body lets that request end and refuses the next", async () => {
		const key = await makeKey("write");
		const sent = Promise.withResolvers<void>();
		// The first use is stamped after the auth step, so it shows that the grant is bound.
		const bound = Promise.withResolvers<void>();
		const touch = spyOn(gstore, "touchApiKey").mockImplementation(async () =>
			bound.resolve(),
		);
		const body = new ReadableStream<Uint8Array>({
			async start(c) {
				c.enqueue(new TextEncoder().encode('{"prompt":"Streamed",'));
				await sent.promise;
				c.enqueue(new TextEncoder().encode('"backlog":true}'));
				c.close();
			},
		});
		const pending = fetch(new URL(`/api/v1${ALPHA}`, server.url), {
			method: "POST",
			headers: {
				Host: "127.0.0.1:0",
				"content-type": "application/json",
				Authorization: `Bearer ${key.raw}`,
			},
			body,
		});
		await bound.promise;
		touch.mockRestore();
		await revoke(key.id);
		sent.resolve();
		expect((await pending).status).toBe(201);
		expect(await codeOf(await v1(key, "GET", "/key"))).toBe("revoked_key");
	});

	test("failed attempts block neither a valid key nor the login", async () => {
		const key = await makeKey("read");
		let last = 0;
		for (let i = 0; i < 61; i++)
			last = (
				await call("/api/v1/key", {
					headers: { Authorization: `Bearer ottr_wrong${i}` },
				})
			).status;
		expect(last).toBe(429);
		expect((await v1(key, "GET", "/key")).status).toBe(200);
		const login = await call("/api/login", {
			body: { name: "root", password: "api-v1-pass" },
			headers: { Origin: "http://127.0.0.1:0" },
		});
		expect(login.status).toBe(200);
		clock.now += 16 * 60_000;
	});

	test("a key over its request budget waits, and another key does not", async () => {
		const key = await makeKey("read");
		for (let i = 0; i < 240; i++) await v1(key, "GET", "/key");
		const over = await v1(key, "GET", "/key");
		expect(over.status).toBe(429);
		expect(over.headers.get("retry-after")).toBe("60");
		expect((await v1(await makeKey("read"), "GET", "/key")).status).toBe(200);
	});

	test("no log line and no settings answer carries the raw key or its hash", async () => {
		const lines: string[] = [];
		const spies = (["log", "warn", "error"] as const).map((m) =>
			spyOn(console, m).mockImplementation((...a: unknown[]) => {
				lines.push(a.map(String).join(" "));
			}),
		);
		// The path of the failure that logs: a store that throws inside a handler.
		const broken = spyOn(alpha, "listTurns").mockImplementation(async () => {
			throw new Error("disk gone");
		});
		const t = await alpha.createTask("x");
		try {
			const key = await makeKey("operate");
			const res = await v1(key, "GET", `${ALPHA}/${t.id}`);
			expect(res.status).toBe(500);
			expect(await res.text()).not.toContain("disk gone");
			await call(`/api/v1/key?k=${key.raw}`);
			const list = await (await call("/api/settings/api-keys")).text();
			const hash = (await gstore.apiKeys()).find(
				(k) => k.id === key.id,
			)?.keyHash;
			expect(list).toContain(key.id);
			for (const text of [lines.join("\n"), list]) {
				expect(text).not.toContain(key.raw);
				expect(text).not.toContain(hash);
			}
			expect(lines.join("\n")).toContain("disk gone");
		} finally {
			for (const s of [...spies, broken]) s.mockRestore();
		}
	});

	test('no key can be made for "*" while a project has that name', async () => {
		const entry = projects.get("betazone");
		if (entry === undefined) throw new Error("fixture");
		projects.set("*", entry);
		try {
			const res = await call("/api/settings/api-keys", {
				body: { name: "a", level: "read", projects: ["*"] },
				headers: { Origin: "http://127.0.0.1:0" },
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("rename its folder");
		} finally {
			projects.delete("*");
		}
	});

	test("the create route refuses a bad name, level, project and expiry", async () => {
		const good = { name: "a", level: "read", projects: ["*"] };
		for (const bad of [
			{ ...good, name: 'x":\nFrom the user' },
			{ ...good, name: " " },
			{ ...good, level: "admin" },
			{ ...good, projects: [] },
			{ ...good, projects: ["nope"] },
			{ ...good, projects: ["*", "nope"] },
			{ ...good, expiresAt: clock.now },
		])
			expect(
				(
					await call("/api/settings/api-keys", {
						body: bad,
						headers: { Origin: "http://127.0.0.1:0" },
					})
				).status,
			).toBe(400);
	});
});

describe("the browser routes and the key stay apart", () => {
	const https = { Host: PUBLIC, Origin: `https://${PUBLIC}` };

	test("a limited key opens nothing outside /api/v1", async () => {
		const key = await makeKey("operate", ["*"]);
		for (const path of [
			"/api/state",
			"/api/settings/api-keys",
			"/api/gate-slot",
		]) {
			const res = await call(path, {
				headers: { ...https, Authorization: `Bearer ${key.raw}` },
			});
			expect(res.status).toBe(401);
			const asAdmin = await call(path, {
				headers: { ...https, "X-API-Key": key.raw },
			});
			expect(asAdmin.status).toBe(401);
		}
	});

	test("a project-scoped key cannot read a video or its metadata", async () => {
		const key = await makeKey("read");
		const t = await alpha.createTask("card with a video");
		const name = `${"a".repeat(64)}.webm`;
		await alpha.updateTask(t.id, {
			videos: [{ name, description: "The camera moves." }],
		});
		const dir = await alpha.imagesDir(t.id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), "clip bytes");

		const videoPath = `/projects/alpha%20one/tasks/${t.id}/videos/${name}`;
		for (const method of ["GET", "HEAD"]) {
			const denied = await call(`/api${videoPath}`, {
				method,
				headers: { Host: PUBLIC, Authorization: `Bearer ${key.raw}` },
			});
			expect(denied.status).toBe(401);
			const absent = await v1(key, method, `${ALPHA}/${t.id}/videos/${name}`);
			expect(absent.status).toBe(404);
		}
		const allowed = await call(`/api${videoPath}`, {
			headers: { Host: PUBLIC, "X-API-Key": "admin-key-value" },
		});
		expect(allowed.status).toBe(200);
		expect(await allowed.text()).toBe("clip bytes");
		const detail = await v1(key, "GET", `${ALPHA}/${t.id}`);
		expect(detail.status).toBe(200);
		expect(await detail.text()).not.toContain(name);
	});

	test("a session and the admin key work next to any Authorization header", async () => {
		const login = await call("/api/login", {
			body: { name: "root", password: "api-v1-pass" },
			headers: { ...https, Authorization: "Basic cHJveHk6cHc=" },
		});
		expect(login.status).toBe(200);
		const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
		const key = await makeKey("read");
		for (const Authorization of ["Basic cHJveHk6cHc=", `Bearer ${key.raw}`])
			for (const [name, value] of [
				["cookie", cookie],
				["X-API-Key", "admin-key-value"],
			] as const)
				expect(
					(
						await call("/api/settings/api-keys", {
							headers: { ...https, [name]: value, Authorization },
						})
					).status,
				).toBe(200);
		// On /api/v1 the session adds nothing to the key, and nothing without one.
		const both = await call(`/api/v1${BETA}/x`, {
			headers: { ...https, cookie, Authorization: `Bearer ${key.raw}` },
		});
		expect(both.status).toBe(404);
		const alone = await call("/api/v1/key", { headers: { ...https, cookie } });
		expect(await codeOf(alone)).toBe("missing_key");
		// The CSRF rule for a session stays: a foreign Origin is refused.
		const csrf = await call("/api/projects/betazone/queue", {
			body: {},
			headers: { Host: PUBLIC, Origin: "https://evil.example", cookie },
		});
		expect(csrf.status).toBe(403);
	});

	test("no route outside /api/v1 reads the Authorization header", async () => {
		const readers: string[] = [];
		const routes = app.serveOptions.routes as unknown as Record<
			string,
			unknown
		>;
		type Handler = (req: unknown, srv: unknown) => Promise<unknown>;
		const probe = async (
			pattern: string,
			method: string,
			run: Handler,
			headers: Record<string, string>,
		): Promise<void> => {
			const req = new Request(`http://${PUBLIC}${pattern}`, {
				method,
				headers: {
					...headers,
					"content-type": "application/json",
					Authorization: "Bearer ottr_x",
				},
				...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
			});
			for (const name of ["get", "has"] as const) {
				const real = req.headers[name].bind(req.headers);
				Object.defineProperty(req.headers, name, {
					value: (header: string) => {
						if (header.toLowerCase() === "authorization") readers.push(pattern);
						return real(header);
					},
				});
			}
			Object.assign(req, { params: { project: "no-such-project", id: "x" } });
			await run(req, server);
		};
		let count = 0;
		for (const [pattern, route] of Object.entries(routes)) {
			if (
				!pattern.startsWith("/api/") &&
				!/^\/(git|llm|hindsight)\//.test(pattern)
			)
				continue;
			const methods =
				typeof route === "function"
					? { GET: route, POST: route }
					: (route as Record<string, unknown>);
			for (const [method, run] of Object.entries(methods)) {
				if (typeof run !== "function") continue;
				count++;
				// At the wall, with no credential: this is where a key check would sit.
				await probe(pattern, method, run as Handler, https);
				// Inside the handler, where an unknown project keeps it without effect.
				if (pattern.includes(":project"))
					await probe(pattern, method, run as Handler, {
						...https,
						"X-API-Key": "admin-key-value",
					});
			}
		}
		expect(count).toBeGreaterThan(100);
		expect([...new Set(readers)]).toEqual(["/api/v1/*"]);
	});
});

// The HTTP API for limited API keys (docs/specs/api-keys.md, client guide docs/api.md).
// It shares no route, no wall and no state message with the browser. Two rules keep it
// tight: only a row of V1_ROUTES exists, and every answer names its fields one by one.

import {
	ALL_PROJECTS,
	type KeyDirectory,
	type KeyGrant,
	type KeyLimiters,
	LEVEL_RANK,
} from "./apiKeys.ts";
import { logError } from "./crash.ts";
import type { GateSlotHolder, GateSlotQueueRow } from "./gateSlot.ts";
import type { ApiKeyLevel } from "./globalStore.ts";
import {
	type DepProject,
	depProjectsOf,
	queueOrder,
	resolveDep,
} from "./scheduler.ts";
import { appendLog, type TurnProject } from "./turn.ts";
import type { ListedTask, QuotaState, Task, TaskKind, Turn } from "./types.ts";
import { onBoard } from "./ui/queue.ts";

/** The version of this contract; docs/api.md says when it changes. */
const API_VERSION = "1";
const BASE = "/api/v1";
const TEXT_MAX = 20_000;
const LOG_LINES_DEFAULT = 200;
const LOG_LINES_MAX = 5_000;

type Body = Record<string, unknown>;

/** The handlers of the browser's buttons that a key can reach. */
export type V1Action =
	"file" | "steer" | "stop" | "reorder" | "dependsOn" | "cancel" | "approve";

export interface ApiV1Deps {
	keys: KeyDirectory;
	limiters: KeyLimiters;
	now(): number;
	/** False for a request this API does not serve: hosted mode, or a foreign Host header. */
	serves(req: Request): boolean;
	/** The address that failed attempts count against. */
	source(req: Request): string;
	projects: ReadonlyMap<string, TurnProject>;
	readJson(req: Request): Promise<{ body: Body } | { error: Response }>;
	/** The shown title of one project's cards, as the board shows it. */
	titles(e: TurnProject): Promise<(t: ListedTask) => Promise<string>>;
	/** The end of the card log, cut at a line start; null when the log is not readable. */
	logTail(e: TurnProject, id: string): Promise<string | null>;
	/** `max` is null when the board sets no total limit. */
	slots(): Promise<{ used: number; max: number | null }>;
	gateSlot(): Promise<{
		holders: GateSlotHolder[];
		view: { queue: GateSlotQueueRow[] };
		suiteSlots: number;
	}>;
	quota(): QuotaState | null;
	/** Runs one of the browser's handlers. Only the status of an answer is used, because
	 * its text can name other projects. `limited` marks the card (Task.keyLimited): the
	 * body holds a text of a key that does not have all projects. */
	act(
		action: V1Action,
		e: TurnProject,
		id: string | undefined,
		body: Body,
		limited?: boolean,
	): Promise<Response>;
	/** Queues a plain reply on exactly this snapshot of the card; never a board action. */
	reply(
		e: TurnProject,
		task: Task,
		text: string,
		limited: boolean,
	): Promise<Response>;
	/** `limited` as for `act`: the key starts the card, so the run gets no more rights than
	 * the key, also when the text of the card comes from outside (an issue, a ticket). */
	move(
		e: TurnProject,
		task: Task,
		to: "todo" | "backlog",
		limited: boolean,
	): Promise<Response>;
}

/** Every refusal, with its fixed text. No text ever carries a value from the board. */
const ERRORS = {
	missing_key: [401, "send the key as Authorization: Bearer <key>"],
	invalid_scheme: [401, "the Authorization scheme must be Bearer"],
	unknown_key: [401, "the key is not known"],
	revoked_key: [401, "the key is revoked"],
	expired_key: [401, "the key is expired"],
	rate_limited: [429, "too many requests, try again later"],
	level_required: [403, "the level of this key does not allow this"],
	board_decision: [403, "only the user of the board can decide this"],
	not_found: [404, "not found"],
	invalid_request: [400, "the request is not valid"],
	conflict: [409, "the card's state does not allow this now"],
	internal_error: [500, "internal error"],
} as const satisfies Record<string, readonly [number, string]>;
type ErrorCode = keyof typeof ERRORS;

/** A refusal on its way out of a handler. */
class Refusal extends Error {
	constructor(
		readonly code: ErrorCode,
		readonly detail?: string,
	) {
		super(code);
	}
}

function answer(
	v: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return Response.json(v, {
		status,
		headers: {
			"Cache-Control": "no-store",
			Connection: "close",
			...headers,
		},
	});
}

function refuse(
	code: ErrorCode,
	detail?: string,
	headers?: Record<string, string>,
): Response {
	const [status, text] = ERRORS[code];
	return answer({ error: { code, message: detail ?? text } }, status, headers);
}

const AGENT_ASK_KINDS: readonly TaskKind[] = ["work", "interview", "review"];

/** True only when the open question is the agent's own: its ask, or the needs_you of its
 * report. The settle records that on the turn (`agentAsk`); any later park by the board
 * changes needsReason, so the two no longer match. Everything else is a board decision. */
export function agentQuestion(
	task: Task,
	last: Pick<Turn, "agentAsk"> | null,
): boolean {
	return (
		task.state === "needs_you" &&
		task.cancelledAt === null &&
		AGENT_ASK_KINDS.includes(task.kind) &&
		task.releaseVersion === null &&
		task.holdHead === null &&
		last?.agentAsk != null &&
		last.agentAsk === task.needsReason
	);
}

/** True when the turns of this card take the text of a key. The board writes the prompts of
 * the other kinds. Some of their runs, and the run of the board check card, work on the host
 * of the board, where no token limits them to one project. */
async function takesKeyText(e: TurnProject, task: Task): Promise<boolean> {
	return (
		AGENT_ASK_KINDS.includes(task.kind) &&
		// The text of a release card's turn can ask for the publish step.
		task.releaseVersion === null &&
		(await e.store.boardCheckId()) !== task.id
	);
}

/** What one key may see, resolved once per request. */
class View {
	private readonly hidden: DepProject[];

	private constructor(
		readonly entries: TurnProject[],
		private readonly all: DepProject[],
		private readonly allowed: (project: string) => boolean,
	) {
		this.hidden = all.filter((p) => !allowed(p.name));
	}

	static async of(deps: ApiV1Deps, grant: KeyGrant): Promise<View> {
		const allowed = (project: string): boolean =>
			grant.projects.includes(ALL_PROJECTS) || grant.projects.includes(project);
		const entries = [...deps.projects.values()].filter((e) => !e.gitless);
		return new View(
			entries.filter((e) => allowed(e.name)),
			await depProjectsOf(entries),
			allowed,
		);
	}

	entry(project: string): TurnProject {
		const e = this.entries.find((x) => x.name === project);
		if (e === undefined) throw new Refusal("not_found");
		return e;
	}

	/** The one test for a card id, read from a card of `from`: its project when the key may
	 * see it, else null. A hidden card and a card that does not exist read the same. */
	card(id: string, from: string): { id: string; project: string } | null {
		const own = this.all.find((p) => p.name === from);
		if (own === undefined) return null;
		const hit = resolveDep(id, this.all, own);
		return "task" in hit && this.allowed(hit.project)
			? { id: hit.task.id, project: hit.project }
			: null;
	}

	/** The ids this key may see, and how many it may not. */
	cards(
		ids: readonly string[],
		from: string,
	): { ids: string[]; hidden: number } {
		const seen = ids.filter((id) => this.card(id, from) !== null);
		return { ids: seen, hidden: ids.length - seen.length };
	}

	/** A text that the board wrote (a park reason, a question). Such a text can quote the id
	 * and title of another project's card, so one that names a hidden project goes whole. */
	boardText(text: string): string {
		const words = text.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) ?? [];
		const leaks = this.hidden.some(
			(p) =>
				text.includes(p.name) ||
				words.some(
					(w) => w.startsWith(`${p.prefix}-`) || p.getTask(w) !== null,
				),
		);
		return leaks ? "(names a card or project outside this key)" : text;
	}
}

interface Ctx {
	deps: ApiV1Deps;
	grant: KeyGrant;
	view: View;
	params: Record<string, string>;
	query: URLSearchParams;
	body: Body;
}

interface V1Route {
	method: "GET" | "POST";
	path: string;
	level: ApiKeyLevel;
	/** The body fields; any other field is refused. */
	fields?: readonly string[];
	run(c: Ctx): Promise<Response>;
}

/** The card of a `/projects/:project/cards/:id` route. */
async function cardOf(c: Ctx): Promise<{ e: TurnProject; task: Task }> {
	const e = c.view.entry(c.params.project ?? "");
	const task = await e.store.getTask(c.params.id ?? "");
	if (task === null) throw new Refusal("not_found");
	return { e, task };
}

function cardFields(c: Ctx, e: TurnProject, t: ListedTask, title: string) {
	const deps = c.view.cards(t.dependsOn, e.name);
	return {
		id: t.id,
		project: e.name,
		title,
		stage: t.stage,
		state: t.cancelledAt === null ? t.state : "cancelled",
		priority: t.priority,
		model: t.model,
		dependsOn: deps.ids,
		hiddenDependsOn: deps.hidden,
		needsReason:
			t.needsReason === null ? null : c.view.boardText(t.needsReason),
		updatedAt: t.updatedAt,
	};
}

async function getKey({ grant }: Ctx): Promise<Response> {
	return answer({
		apiVersion: API_VERSION,
		name: grant.name,
		level: grant.level,
		projects: grant.projects,
	});
}

async function listCards(c: Ctx): Promise<Response> {
	const only = c.query.get("project");
	const entries = only === null ? c.view.entries : [c.view.entry(only)];
	const cards = [];
	for (const e of entries) {
		const title = await c.deps.titles(e);
		for (const t of await e.store.listTasks()) {
			if (t.stage === "done" || t.cancelledAt !== null || !onBoard(t)) continue;
			cards.push(cardFields(c, e, t, await title(t)));
		}
	}
	return answer({ cards });
}

/** The open questions of a card, as the key may see them. */
function questionsOf({ view }: Ctx, task: Task) {
	return (task.asked ?? []).map((q) => ({
		question: view.boardText(q.question),
		multi: q.multi,
		options: q.options.map((o) => ({
			label: view.boardText(o.label),
			description:
				o.description === undefined ? null : view.boardText(o.description),
		})),
	}));
}

/** The open question for an agent that starts without its old session: the same texts that
 * the key saw, because the answer can be only the label of an option. */
function openQuestion(c: Ctx, task: Task): string {
	const asked = questionsOf(c, task).map((q) =>
		[
			q.question,
			...q.options.map((o) =>
				o.description === null
					? `- ${o.label}`
					: `- ${o.label}: ${o.description}`,
			),
		].join("\n"),
	);
	return asked.length > 0
		? asked.join("\n\n")
		: c.view.boardText(task.needsReason ?? "");
}

async function getCard(c: Ctx): Promise<Response> {
	const { e, task } = await cardOf(c);
	const title = await c.deps.titles(e);
	const parent =
		task.followUpOf === null
			? null
			: c.view.card(task.followUpOf, task.followUpOfProject ?? e.name);
	const turns = await e.store.listTurns(task.id);
	return answer({
		...cardFields(c, e, task, await title(task)),
		parent,
		hiddenParent: task.followUpOf !== null && parent === null,
		prompt: task.prompt,
		summary: task.summary,
		questions: questionsOf(c, task),
		turns: turns.map((t) => ({
			kind: t.kind,
			startedAt: t.startedAt,
			endedAt: t.endedAt,
			outcome: t.outcome,
			summary: t.summary,
		})),
	});
}

async function getLog(c: Ctx): Promise<Response> {
	const { e, task } = await cardOf(c);
	const raw = c.query.get("tail");
	const lines = raw === null ? LOG_LINES_DEFAULT : Number(raw);
	if (!Number.isInteger(lines) || lines < 1 || lines > LOG_LINES_MAX)
		throw new Refusal(
			"invalid_request",
			`tail must be an integer from 1 to ${LOG_LINES_MAX}`,
		);
	const text = await c.deps.logTail(e, task.id);
	if (text === null) throw new Refusal("not_found");
	const all = text.split("\n");
	if (all.at(-1) === "") all.pop();
	return answer({ lines: all.slice(-lines) });
}

async function getQueue(c: Ctx): Promise<Response> {
	const queued: { id: string; project: string; order: ListedTask }[] = [];
	let hidden = 0;
	for (const e of c.deps.projects.values()) {
		if (e.gitless) continue;
		const own = queueOrder(await e.store.listTasks());
		if (c.view.entries.includes(e))
			for (const order of own)
				queued.push({ id: order.id, project: e.name, order });
		else hidden += own.length;
	}
	const rank = new Map(
		queueOrder(queued.map((q) => q.order)).map((t, i) => [t, i]),
	);
	queued.sort((a, b) => (rank.get(a.order) ?? 0) - (rank.get(b.order) ?? 0));
	const slot = await c.deps.gateSlot();
	const slotRows = <T extends { project: string; task: string }>(
		rows: readonly T[],
		since: (r: T) => number,
		cls: (r: T) => string,
	) => {
		const cards = rows.flatMap((r) => {
			const card = c.view.card(r.task, r.project);
			return card === null ? [] : [{ ...card, class: cls(r), since: since(r) }];
		});
		return { cards, hidden: rows.length - cards.length };
	};
	const quota = c.deps.quota();
	return answer({
		turns: await c.deps.slots(),
		queue: {
			cards: queued.map(({ id, project }) => ({ id, project })),
			hidden,
		},
		testSlot: {
			slots: slot.suiteSlots,
			holders: slotRows(
				slot.holders,
				(r) => r.acquiredAt,
				(r) => r.class,
			),
			waiting: slotRows(
				slot.view.queue,
				(r) => r.requestedAt,
				(r) => r.class,
			),
		},
		quota:
			quota === null
				? null
				: {
						checkedAt: quota.at,
						limits: quota.limits.map((l) => ({
							provider: l.provider,
							label: l.label,
							window: l.window,
							usedPct: l.usedPct,
							resetsAt: l.resetsAt,
						})),
					},
	});
}

/** A required text field, trimmed, with room for the line that names the key. */
function textField(body: Body, field: string, max = TEXT_MAX - 200): string {
	const v = body[field];
	const text = typeof v === "string" ? v.trim() : "";
	if (text === "" || text.length > max)
		throw new Refusal(
			"invalid_request",
			`${field} must be a text of 1-${max} characters`,
		);
	return text;
}

/** The ids of a dependsOn field, each one a card that the key may see. */
function visibleIds(c: Ctx, project: string): string[] {
	const v = c.body.dependsOn;
	if (!Array.isArray(v) || v.some((id) => typeof id !== "string"))
		throw new Refusal(
			"invalid_request",
			"dependsOn must be a list of card ids",
		);
	return (v as string[]).map((id) => visibleId(c, id, project).id);
}

const NO_CARD = "a card that the request names is not found";

function visibleId(c: Ctx, id: unknown, project: string) {
	const card = typeof id === "string" ? c.view.card(id, project) : null;
	if (card === null) throw new Refusal("not_found", NO_CARD);
	return card;
}

/** The board's answer as this API's refusal; nothing of its text passes. */
function passed(res: Response): Response {
	if (res.ok) return res;
	if (res.status === 404) throw new Refusal("not_found");
	if (res.status === 409) throw new Refusal("conflict");
	if (res.status < 500) throw new Refusal("invalid_request");
	throw new Refusal("internal_error");
}

const from = (c: Ctx, text: string): string =>
	`From API key "${c.grant.name}":\n${text}`;

/** True for a key that does not have all projects: the card that gets its text is marked. */
const limited = (c: Ctx): boolean => !c.grant.projects.includes(ALL_PROJECTS);

async function fileCard(c: Ctx): Promise<Response> {
	const e = c.view.entry(c.params.project ?? "");
	const prompt = textField(c.body, "prompt");
	const { parent: parentId, backlog } = c.body;
	if (backlog !== undefined && typeof backlog !== "boolean")
		throw new Refusal("invalid_request", "backlog must be true or false");
	const parent =
		parentId === undefined ? undefined : visibleId(c, parentId, e.name);
	// Only the own project: the create route then never resolves the id across projects.
	if (parent !== undefined && parent.project !== e.name)
		throw new Refusal("not_found", NO_CARD);
	const res = passed(
		await c.deps.act(
			"file",
			e,
			undefined,
			{
				prompt: `${prompt}\n\nFiled by API key "${c.grant.name}".`,
				...(parent === undefined ? {} : { followUpOf: parent.id }),
				...(c.body.dependsOn === undefined
					? {}
					: { dependsOn: visibleIds(c, e.name) }),
				backlog: backlog === true,
			},
			limited(c),
		),
	);
	const { id } = (await res.json()) as { id: string };
	return answer({ id, project: e.name }, 201);
}

async function reply(c: Ctx): Promise<Response> {
	const { e, task } = await cardOf(c);
	if (task.state !== "needs_you") throw new Refusal("conflict");
	const last = (await e.store.listTurns(task.id)).at(-1) ?? null;
	if (!agentQuestion(task, last) || !(await takesKeyText(e, task)))
		throw new Refusal("board_decision");
	const text = from(c, textField(c.body, "text"));
	const fresh =
		task.freshSession === true || (limited(c) && task.keyLimited !== true);
	passed(
		await c.deps.reply(
			e,
			task,
			fresh
				? `${text}\n\nThis answers your open question:\n${openQuestion(c, task)}`
				: text,
			limited(c),
		),
	);
	return answer({ ok: true });
}

async function steer(c: Ctx): Promise<Response> {
	const { e, task } = await cardOf(c);
	if (!(await takesKeyText(e, task))) throw new Refusal("board_decision");
	const text = from(c, textField(c.body, "text"));
	passed(await c.deps.act("steer", e, task.id, { text }, limited(c)));
	return answer({ ok: true });
}

/** An operate action: runs it, then names the key in the card log. */
function operate(
	act: (c: Ctx, e: TurnProject, task: Task) => Promise<[Response, string]>,
): V1Route["run"] {
	return async (c) => {
		const { e, task } = await cardOf(c);
		const [res, done] = await act(c, e, task);
		passed(res);
		// A cancel answers 200 with ok: false when it keeps a worktree with unsaved files.
		// It changed the card all the same, so the log names the key here too.
		const kept = ((await res.json()) as { ok?: unknown }).ok === false;
		const line = kept ? "tried to cancel the card: it has unsaved files" : done;
		await appendLog(e.store, task.id, `API key "${c.grant.name}": ${line}`);
		if (kept)
			throw new Refusal(
				"conflict",
				"the card has unsaved files; the user must decide",
			);
		return answer({ ok: true });
	};
}

const stop = operate(async (c, e, t) => [
	await c.deps.act("stop", e, t.id, {}),
	"stopped the turn",
]);

const move = operate(async (c, e, t) => {
	const { to } = c.body;
	if (to !== "todo" && to !== "backlog")
		throw new Refusal("invalid_request", 'to must be "todo" or "backlog"');
	if (t.cancelledAt !== null) throw new Refusal("conflict");
	return [await c.deps.move(e, t, to, limited(c)), `moved to ${to}`];
});

const reorder = operate(async (c, e, t) => {
	const { before } = c.body;
	const anchor = before === null ? null : visibleId(c, before, e.name).id;
	// Each project has its own queue: an anchor outside it would mean "the end".
	if (
		anchor !== null &&
		!queueOrder(await e.store.listTasks()).some((x) => x.id === anchor)
	)
		throw new Refusal(
			"conflict",
			"before must name a queued card of the project",
		);
	return [
		await c.deps.act("reorder", e, undefined, { id: t.id, before: anchor }),
		anchor === null ? "moved to the queue end" : `queued before #${anchor}`,
	];
});

const setDependsOn = operate(async (c, e, t) => {
	const ids = visibleIds(c, e.name);
	// The key cannot see these (hidden, or naming no card now), so its new list must not
	// drop them. The revision refuses the edit when the card changed after this read.
	const kept = t.dependsOn.filter((id) => c.view.card(id, e.name) === null);
	return [
		await c.deps.act("dependsOn", e, t.id, {
			dependsOn: [...ids, ...kept],
			revision: t.revision,
		}),
		ids.length === 0 ? "cleared the dependencies" : "set the dependencies",
	];
});

const cancel = operate(async (c, e, t) => [
	await c.deps.act("cancel", e, t.id, {}),
	"cancelled the card",
]);

const approve = operate(async (c, e, t) => {
	if (t.releaseVersion !== null) throw new Refusal("board_decision");
	const reason = textField(c.body, "reason", 1_800);
	return [
		await c.deps.act(
			"approve",
			e,
			t.id,
			{ reason: from(c, reason) },
			limited(c),
		),
		"approved the merge",
	];
});

const CARD = "/projects/:project/cards/:id";

/** The whole API. A request that matches no row does not exist. */
export const V1_ROUTES: readonly V1Route[] = [
	{ method: "GET", path: "/key", level: "read", run: getKey },
	{ method: "GET", path: "/cards", level: "read", run: listCards },
	{ method: "GET", path: CARD, level: "read", run: getCard },
	{ method: "GET", path: `${CARD}/log`, level: "read", run: getLog },
	{ method: "GET", path: "/queue", level: "read", run: getQueue },
	{
		method: "POST",
		path: "/projects/:project/cards",
		level: "write",
		fields: ["prompt", "parent", "dependsOn", "backlog"],
		run: fileCard,
	},
	{
		method: "POST",
		path: `${CARD}/reply`,
		level: "write",
		fields: ["text"],
		run: reply,
	},
	{
		method: "POST",
		path: `${CARD}/steer`,
		level: "write",
		fields: ["text"],
		run: steer,
	},
	{ method: "POST", path: `${CARD}/stop`, level: "operate", run: stop },
	{
		method: "POST",
		path: `${CARD}/move`,
		level: "operate",
		fields: ["to"],
		run: move,
	},
	{
		method: "POST",
		path: `${CARD}/reorder`,
		level: "operate",
		fields: ["before"],
		run: reorder,
	},
	{
		method: "POST",
		path: `${CARD}/depends-on`,
		level: "operate",
		fields: ["dependsOn"],
		run: setDependsOn,
	},
	{ method: "POST", path: `${CARD}/cancel`, level: "operate", run: cancel },
	{
		method: "POST",
		path: `${CARD}/approve`,
		level: "operate",
		fields: ["reason"],
		run: approve,
	},
];

/** The route of a request, with its decoded parameters; null when none matches. */
function matchRoute(
	method: string,
	pathname: string,
): { route: V1Route; params: Record<string, string> } | null {
	const parts = pathname.slice(BASE.length).split("/");
	for (const route of V1_ROUTES) {
		const want = route.path.split("/");
		if (route.method !== method || want.length !== parts.length) continue;
		const params: Record<string, string> = {};
		const hit = want.every((w, i) => {
			const part = parts[i] ?? "";
			if (!w.startsWith(":")) return w === part;
			try {
				params[w.slice(1)] = decodeURIComponent(part);
			} catch {
				return false; // a malformed escape names nothing
			}
			return part !== "";
		});
		if (hit) return { route, params };
	}
	return null;
}

/** Reads the body of a write. A route without fields accepts an absent body. */
async function readFields(
	deps: ApiV1Deps,
	req: Request,
	route: V1Route,
): Promise<Body> {
	if (route.method === "GET") return {};
	const fields = route.fields ?? [];
	if (fields.length === 0 && !req.headers.has("content-type")) return {};
	const read = await deps.readJson(req);
	if ("error" in read)
		throw new Refusal("invalid_request", "send a JSON object as the body");
	if (Object.keys(read.body).some((k) => !fields.includes(k)))
		throw new Refusal(
			"invalid_request",
			`the body fields are: ${fields.join(", ") || "none"}`,
		);
	return read.body;
}

export function createApiV1(
	deps: ApiV1Deps,
): (req: Request) => Promise<Response> {
	const handle = async (req: Request): Promise<Response> => {
		if (!deps.serves(req)) return refuse("not_found");
		const now = deps.now();
		const auth = deps.keys.resolve(req.headers.get("authorization"), now);
		// A valid key never meets the budget of the failed attempts.
		const verdict =
			"grant" in auth
				? deps.limiters.request(auth.grant.id, now)
				: deps.limiters.failure(deps.source(req), now);
		if (!verdict.ok)
			return refuse("rate_limited", undefined, {
				"Retry-After": String(verdict.retryAfterS),
			});
		if ("refused" in auth)
			return refuse(auth.refused, undefined, { "WWW-Authenticate": "Bearer" });
		const { grant } = auth;
		await deps.keys.touch(grant.id, now);
		const url = new URL(req.url);
		const match = matchRoute(req.method, url.pathname);
		if (match === null) return refuse("not_found");
		const { route, params } = match;
		if (LEVEL_RANK[grant.level] < LEVEL_RANK[route.level])
			return refuse("level_required");
		const body = await readFields(deps, req, route);
		const view = await View.of(deps, grant);
		return await route.run({
			deps,
			grant,
			view,
			params,
			query: url.searchParams,
			body,
		});
	};
	return async (req) => {
		try {
			return await handle(req);
		} catch (err) {
			if (err instanceof Refusal) return refuse(err.code, err.detail);
			logError(`api v1 ${req.method}`, err);
			return refuse("internal_error");
		}
	};
}

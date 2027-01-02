// What the project supervisor does in the mode "act" (docs/specs/project-supervisor.md,
// part 3): its acting tools, what each one refuses, and Undo. A text that it reads can try
// to steer it, so each limit is here on the board and never in the prompt. The rules of a
// card itself stay in the handlers behind the board's buttons (ActionDeps).
import type { V1Action } from "./apiV1.ts";
import {
	loadState,
	patchState,
	reasonLine,
	type SupervisedProject,
} from "./projectSupervisor.ts";
import { queueOrder } from "./scheduler.ts";
import { appendLog } from "./turn.ts";
import {
	type DependsWhyMap,
	type SupervisorView,
	type Task,
	validateDependsWhyParam,
} from "./types.ts";

type Body = Record<string, unknown>;
interface Waits {
	dependsOn: string[];
	dependsWhy: DependsWhyMap | null;
}
/** The queue place (queuedAt) of each card that a move changed: before and after it. */
type QueueMove = Record<string, [number | null, number | null]>;
export interface ActionRow {
	id: number;
	at: number;
	card: string | null;
	text: string;
	waits?: [Waits, Waits];
	order?: QueueMove;
	undone?: true;
}

/** The rows that the drawer shows. The log of the card keeps all. */
const ROWS_MAX = 50;

class ToolRefusal extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface ActionDeps<E> {
	/** Runs the handler of one of the board's buttons, as for a limited API key. */
	act(action: V1Action, e: E, id: string, body: Body): Promise<Response>;
	schedule(): void | Promise<void>;
	now(): number;
}

interface Call<E> {
	e: E;
	/** The supervisor's own card. */
	own: string;
	body: Body;
	why: string;
}

async function accepted(res: Response): Promise<void> {
	if (res.ok) return;
	const { error } = (await res.json()) as { error?: unknown };
	throw new ToolRefusal(res.status, String(error));
}

const waitsOf = (t: Task): Waits => ({
	dependsOn: t.dependsOn,
	dependsWhy: t.dependsWhy,
});

/** The rows for the drawer, newest first. */
export async function supervisorView(
	store: SupervisedProject["store"],
): Promise<SupervisorView> {
	const { actions = [] } = await loadState(store);
	return {
		actions: actions
			.map(({ id, at, text, waits, order, undone }) => ({
				id,
				at,
				text,
				undo: (waits !== undefined || order !== undefined) && !undone,
				undone: undone === true,
			}))
			.reverse(),
	};
}

export function createSupervisorActions<E extends SupervisedProject>(
	deps: ActionDeps<E>,
) {
	/** One line in the log of the card, and one row in the supervisor's card. */
	async function record(
		c: Call<E>,
		card: string | null,
		text: string,
		undo: Pick<ActionRow, "waits" | "order"> = {},
	): Promise<void> {
		const row = `${text}: ${c.why}`;
		await patchState(c.e.store, ({ actions = [] }) => ({
			actions: [
				...actions,
				{
					id: (actions.at(-1)?.id ?? 0) + 1,
					at: deps.now(),
					card,
					text: row,
					...undo,
				},
			].slice(-ROWS_MAX),
		}));
		await appendLog(c.e.store, c.own, `= action: ${row}`);
		if (card !== null)
			await appendLog(c.e.store, card, `+ project supervisor: ${row}`);
	}

	/** A card of this project that the supervisor can change: not its own one. */
	async function cardOf(e: E, id: unknown): Promise<Task> {
		const card = typeof id === "string" ? await e.store.getTask(id) : null;
		if (card === null)
			throw new ToolRefusal(404, "no card with this id in this project");
		if (card.kind === "supervisor")
			throw new ToolRefusal(403, "this is the card of the supervisor");
		return card;
	}

	async function wait(c: Call<E>): Promise<string> {
		const { e, body } = c;
		const card = await cardOf(e, body.card);
		if (!Array.isArray(body.waits))
			throw new ToolRefusal(400, "waits must be a list");
		const why: Record<string, unknown> = {};
		for (const w of body.waits as (Body | null)[]) {
			const { id } = await cardOf(e, w?.card);
			why[id] = { kind: w?.kind, text: w?.text };
		}
		// The supervisor sees only its own project, so its new list must not drop a wait for
		// a card of another one.
		const kept: string[] = [];
		for (const id of card.dependsOn)
			if ((await e.store.getTask(id)) === null) kept.push(id);
		const ids = Object.keys(why);
		const dependsOn = [...ids, ...kept];
		// What the handler stores on exactly this revision. A read after it could already
		// hold a change of the user, and Undo would then drop that change.
		const stored = validateDependsWhyParam(why, dependsOn, card.dependsWhy);
		if (!stored.ok) throw new ToolRefusal(400, stored.error);
		await accepted(
			await deps.act("dependsOn", e, card.id, {
				dependsOn,
				dependsWhy: why,
				revision: card.revision,
			}),
		);
		const text =
			ids.length === 0
				? `${card.id} waits for no card of this project`
				: `${card.id} waits for ${ids.join(", ")}`;
		await record(c, card.id, text, {
			waits: [waitsOf(card), { dependsOn, dependsWhy: stored.why }],
		});
		return `${text}.`;
	}

	async function order(c: Call<E>): Promise<string> {
		const card = await cardOf(c.e, c.body.card);
		if (card.stage === "backlog")
			throw new ToolRefusal(403, "only the user starts a card of the backlog");
		const { store } = c.e;
		const queue = async () =>
			queueOrder(await store.listTasks()).map(
				(t) => [t.id, t.queuedAt] as const,
			);
		const moved: QueueMove = {};
		await store.transaction(async () => {
			const old = new Map(await queue());
			const first = [...old.keys()].find((id) => id !== card.id) ?? null;
			if (!(await store.moveInQueue(card.id, first)))
				throw new ToolRefusal(409, "the card is not queued");
			for (const [id, at] of await queue())
				if (old.get(id) !== at) moved[id] = [old.get(id) ?? null, at];
		});
		await deps.schedule();
		const text = `${card.id} is first in the queue`;
		await record(c, card.id, text, { order: moved });
		return `${text}.`;
	}

	const tools: Record<string, (c: Call<E>) => Promise<string>> = {
		card_wait: wait,
		card_order: order,
	};

	/** The exact earlier waits, or the reason why they cannot come back. */
	async function undoWaits(e: E, id: string, [before, after]: [Waits, Waits]) {
		const card = await cardOf(e, id);
		if (!Bun.deepEquals(waitsOf(card), after))
			throw new ToolRefusal(
				409,
				`${id} got other waits after this step, so Undo would drop them`,
			);
		await accepted(
			await deps.act("dependsOn", e, id, {
				dependsOn: before.dependsOn,
				dependsWhy: Object.fromEntries(
					before.dependsOn.map((d) => [d, before.dependsWhy?.[d] ?? null]),
				),
				revision: card.revision,
			}),
		);
	}

	async function undoOrder(e: E, moved: QueueMove): Promise<void> {
		await e.store.transaction(async () => {
			for (const [id, [, is]] of Object.entries(moved)) {
				const t = await e.store.getTask(id);
				if (
					t?.state !== "queued" ||
					t.cancelledAt !== null ||
					t.queuedAt !== is
				)
					throw new ToolRefusal(
						409,
						`${id} started or got another place after this step`,
					);
			}
			for (const [id, [was]] of Object.entries(moved))
				await e.store.updateTask(id, { queuedAt: was });
		});
		await deps.schedule();
	}

	async function answered(work: () => Promise<object>): Promise<Response> {
		try {
			return Response.json(await work());
		} catch (err) {
			if (!(err instanceof ToolRefusal)) throw err;
			return Response.json({ error: err.message }, { status: err.status });
		}
	}

	return {
		has: (tool: unknown): tool is string =>
			typeof tool === "string" && Object.hasOwn(tools, tool),
		run: (e: E, own: string, tool: string, body: Body): Promise<Response> =>
			answered(async () => {
				if ((await e.store.getSettings()).projectSupervisor !== "act")
					throw new ToolRefusal(
						409,
						"the supervisor only writes its decisions down",
					);
				const why = reasonLine(body.reason);
				if (why === null)
					throw new ToolRefusal(
						400,
						"reason must be a text of 1-500 characters",
					);
				return { text: await tools[tool]!({ e, own, body, why }) };
			}),
		undo: (e: E, own: string, id: unknown): Promise<Response> =>
			answered(async () => {
				const row = (await loadState(e.store)).actions?.find(
					(a) => a.id === id,
				);
				if (row === undefined) throw new ToolRefusal(404, "no such step");
				if (row.undone) throw new ToolRefusal(409, "this step is undone");
				if (row.waits !== undefined && row.card !== null)
					await undoWaits(e, row.card, row.waits);
				else if (row.order !== undefined) await undoOrder(e, row.order);
				else throw new ToolRefusal(409, "this step has no Undo");
				await patchState(e.store, ({ actions = [] }) => ({
					actions: actions.map((a) =>
						a.id === row.id ? { ...a, undone: true as const } : a,
					),
				}));
				const line = `the user undid this step: ${row.text}`;
				await appendLog(e.store, own, `= ${line}`);
				if (row.card !== null) await appendLog(e.store, row.card, `+ ${line}`);
				return { ok: true };
			}),
	};
}

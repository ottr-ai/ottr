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
import { queueOrder, releaseFirst } from "./scheduler.ts";
import { appendLog } from "./turn.ts";
import type {
	DependsWhyMap,
	ListedTask,
	SupervisorView,
	Task,
} from "./types.ts";

type Body = Record<string, unknown>;
type Store = SupervisedProject["store"];
interface Waits {
	dependsOn: string[];
	dependsWhy: DependsWhyMap | null;
}
/** What Undo needs: the state before the step, and the state after it, which must still be there. */
interface UndoData {
	/** The last turn of the card at the step: a later one means that the card started. */
	turn: number | null;
	waits?: [Waits, Waits];
	/** The old place (queuedAt) of each card that moved, and the complete queue after the step. */
	order?: { was: Record<string, number | null>; queue: Place[] };
}
type Place = [id: string, queuedAt: number | null, stage: Task["stage"]];
export interface ActionRow {
	id: number;
	at: number;
	card: string;
	text: string;
	undo: UndoData;
	undone?: true;
}
interface Step {
	text: string;
	undo: Omit<UndoData, "turn">;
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

/** Runs the one write of a handler inside a transaction; false when it changed nothing. */
export type WriteWithin = (write: () => Promise<boolean>) => Promise<boolean>;

export interface ActionDeps<E> {
	/** Runs the handler of one of the board's buttons, as for a limited API key. The handler
	 * asks for a dispatch after `within` ends. */
	act(
		action: V1Action,
		e: E,
		id: string | undefined,
		body: Body,
		within: WriteWithin,
	): Promise<Response>;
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

const lastTurn = async (store: Store, id: string): Promise<number | null> =>
	(await store.listTurns(id)).at(-1)?.id ?? null;

/** The queued cards without the supervisor's own one, which takes no place of the project. */
const queueOf = (tasks: readonly ListedTask[]): ListedTask[] =>
	queueOrder(tasks).filter((t) => t.kind !== "supervisor");

const placesOf = async (store: Store): Promise<Place[]> =>
	queueOf(await store.listTasks()).map((t) => [t.id, t.queuedAt, t.stage]);

/** The place where the scheduler really starts the card. */
function placeText(tasks: readonly ListedTask[], id: string): string {
	const live = tasks.filter((t) => t.cancelledAt === null);
	const order = releaseFirst(live, queueOf(tasks));
	const ahead = order.slice(
		0,
		order.findIndex((t) => t.id === id),
	);
	const n = ahead.length;
	if (n === 0) return `${id} is first in the queue`;
	const started = ahead.every((t) => t.stage !== "todo") ? "started " : "";
	return `${id} is number ${n + 1}: ${n} ${started}${n === 1 ? "card goes" : "cards go"} first`;
}

/** What changed in the queue since a step; null when nothing did. */
function queueChange(then: Place[], now: Place[]): string | null {
	const left = new Map(now.map((p) => [p[0], p]));
	for (const p of then) {
		const is = left.get(p[0]);
		if (is === undefined) return `${p[0]} left the queue after this step`;
		if (!Bun.deepEquals(is, p))
			return `${p[0]} got another place after this step`;
		left.delete(p[0]);
	}
	const [added] = left.keys();
	return added === undefined
		? null
		: `${added} came into the queue after this step`;
}

/** The rows for the drawer, newest first. */
export async function supervisorView(store: Store): Promise<SupervisorView> {
	const { actions = [] } = await loadState(store);
	return {
		actions: actions
			.map(({ id, at, text, undone }) => ({
				id,
				at,
				text,
				undone: undone === true,
			}))
			.reverse(),
	};
}

export function createSupervisorActions<E extends SupervisedProject>(
	deps: ActionDeps<E>,
) {
	/** Stores the rows in the transaction of their step. The write on the supervisor's card
	 * tells an open drawer that the rows changed. */
	async function saveRows(
		e: E,
		own: string,
		change: (rows: ActionRow[]) => ActionRow[],
	): Promise<void> {
		await patchState(e.store, ({ actions = [] }) => ({
			actions: change(actions),
		}));
		await e.store.updateTask(own, {});
	}

	/** The change, its row and its Undo data in one transaction, then the log lines.
	 * `plan` reads the state before the change, and what it returns reads the one after. */
	function recorded(
		c: Call<E>,
		card: string,
		plan: () => Promise<() => Promise<Step>>,
	): { within: WriteWithin; text(): string } {
		let text = "";
		const { store } = c.e;
		const within: WriteWithin = async (write) => {
			const wrote = await store.transaction(async () => {
				const after = await plan();
				if (!(await write())) return false;
				const step = await after();
				text = step.text;
				const undo = { ...step.undo, turn: await lastTurn(store, card) };
				await saveRows(c.e, c.own, (rows) =>
					[
						...rows,
						{
							id: (rows.at(-1)?.id ?? 0) + 1,
							at: deps.now(),
							card,
							text: `${text}. ${c.why}`,
							undo,
						},
					].slice(-ROWS_MAX),
				);
				return true;
			});
			if (wrote) {
				await appendLog(store, c.own, `= action: ${text}. ${c.why}`);
				await appendLog(store, card, `+ project supervisor: ${text}. ${c.why}`);
			}
			return wrote;
		};
		return { within, text: () => `${text}.` };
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
			if (Object.hasOwn(why, id))
				throw new ToolRefusal(400, `waits names ${id} two times`);
			why[id] = { kind: w?.kind, text: w?.text };
		}
		// The supervisor sees only its own project, so its new list must not drop a wait for
		// a card of another one.
		const kept: string[] = [];
		for (const id of card.dependsOn)
			if ((await e.store.getTask(id)) === null) kept.push(id);
		const ids = Object.keys(why);
		const text =
			ids.length === 0
				? `${card.id} waits for no card of this project`
				: `${card.id} waits for ${ids.join(", ")}`;
		const step = recorded(c, card.id, async () => {
			const before = waitsOf(await cardOf(e, card.id));
			return async () => ({
				text,
				undo: { waits: [before, waitsOf(await cardOf(e, card.id))] },
			});
		});
		await accepted(
			await deps.act(
				"dependsOn",
				e,
				card.id,
				{
					dependsOn: [...ids, ...kept],
					dependsWhy: why,
					revision: card.revision,
				},
				step.within,
			),
		);
		return step.text();
	}

	async function order(c: Call<E>): Promise<string> {
		const { store } = c.e;
		const card = await cardOf(c.e, c.body.card);
		if (card.stage === "backlog")
			throw new ToolRefusal(403, "only the user starts a card of the backlog");
		const step = recorded(c, card.id, async () => {
			const old = new Map((await placesOf(store)).map(([id, at]) => [id, at]));
			return async () => {
				const queue = await placesOf(store);
				const was: Record<string, number | null> = {};
				for (const [id, at] of queue)
					if (old.get(id) !== at) was[id] = old.get(id) ?? null;
				return {
					text: placeText(await store.listTasks(), card.id),
					undo: { order: { was, queue } },
				};
			};
		});
		// Above all queued cards is also above all that the scheduler ranks with this one.
		const before =
			(await placesOf(store)).find(([id]) => id !== card.id)?.[0] ?? null;
		await accepted(
			await deps.act(
				"reorder",
				c.e,
				undefined,
				{ id: card.id, before },
				step.within,
			),
		);
		return step.text();
	}

	const tools: Record<string, (c: Call<E>) => Promise<string>> = {
		card_wait: wait,
		card_order: order,
	};

	/** Brings back the state before a step, or refuses and says what changed since then. The
	 * mark "undone" is in the transaction of the change. */
	async function undoStep(e: E, own: string, row: ActionRow): Promise<void> {
		const { store } = e;
		const { waits, order, turn } = row.undo;
		const card = await cardOf(e, row.card);
		if ((await lastTurn(store, card.id)) !== turn)
			throw new ToolRefusal(409, `${card.id} started after this step`);
		const within: WriteWithin = async (write) => {
			const wrote = await store.transaction(async () => {
				if (!(await write())) return false;
				await saveRows(e, own, (rows) =>
					rows.map((a) => (a.id === row.id ? { ...a, undone: true } : a)),
				);
				return true;
			});
			if (wrote) {
				const line = `the user undid this step: ${row.text}`;
				await appendLog(store, own, `= ${line}`);
				await appendLog(store, card.id, `+ ${line}`);
			}
			return wrote;
		};
		if (waits !== undefined) {
			const [before, after] = waits;
			if (!Bun.deepEquals(waitsOf(card), after))
				throw new ToolRefusal(
					409,
					`${card.id} got other waits after this step`,
				);
			// The revision refuses the edit when the card changed after the checks above.
			await accepted(
				await deps.act(
					"dependsOn",
					e,
					card.id,
					{
						dependsOn: before.dependsOn,
						dependsWhy: Object.fromEntries(
							before.dependsOn.map((d) => [d, before.dependsWhy?.[d] ?? null]),
						),
						revision: card.revision,
					},
					within,
				),
			);
		} else if (order !== undefined) {
			await within(async () => {
				const change = queueChange(order.queue, await placesOf(store));
				if (change !== null) throw new ToolRefusal(409, change);
				for (const [id, queuedAt] of Object.entries(order.was))
					await store.updateTask(id, { queuedAt });
				return true;
			});
			await deps.schedule();
		}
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
				await undoStep(e, own, row);
				return { ok: true };
			}),
	};
}

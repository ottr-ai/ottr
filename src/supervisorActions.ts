// What the project supervisor does in the mode "act" (docs/specs/project-supervisor.md,
// part 3): its acting tools, what each one refuses, and Undo. A text that it reads can try
// to steer it, so each limit is here on the board and never in the prompt. The rules of a
// card itself stay in the handlers behind the board's buttons (ActionDeps).
import type { V1Action } from "./apiV1.ts";
import { errmsg } from "./errmsg.ts";
import {
	loadState,
	patchState,
	reasonLine,
	type SupervisedProject,
} from "./projectSupervisor.ts";
import { queueOrder } from "./scheduler.ts";
import { appendLog } from "./turn.ts";
import type { DependsWhyMap, SupervisorView, Task } from "./types.ts";

type Body = Record<string, unknown>;
type Store = SupervisedProject["store"];
interface Waits {
	dependsOn: string[];
	dependsWhy: DependsWhyMap | null;
}
/** What Undo needs: the state before the step, and what must still be there after it. */
interface UndoData {
	/** The waits before the step, and the revision of the card after it. */
	waits?: { was: Waits; revision: number };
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

/** The one write of a handler; `before` replaces the card that a queue move goes above. */
type Write = (before?: string | null) => Promise<boolean>;
/** Runs that write inside a transaction; false when it changed nothing. */
export type WriteWithin = (write: Write) => Promise<boolean>;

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

const waitsOf = (t: Task): Waits => ({
	dependsOn: t.dependsOn,
	dependsWhy: t.dependsWhy,
});

/** The queue without the supervisor's own card, which takes no place of the project. */
const placesOf = async (store: Store): Promise<Place[]> =>
	queueOrder(await store.listTasks())
		.filter((t) => t.kind !== "supervisor")
		.map((t) => [t.id, t.queuedAt, t.stage]);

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

	/** The step is stored when this runs, so a log that fails must not look like a refusal. */
	async function logLine(store: Store, id: string, line: string) {
		try {
			await appendLog(store, id, line);
		} catch (err) {
			console.error(`[${id}] no log line "${line}": ${errmsg(err)}`);
		}
	}

	/** Runs `work` around the write of a handler in one transaction, then logs the line that it
	 * returns on both cards. `work` reads all that it decides on, and its refusal undoes all. */
	async function commit(
		e: E,
		own: string,
		card: string,
		act: (within: WriteWithin) => Promise<Response>,
		work: (write: Write) => Promise<{ own: string; card: string } | null>,
	): Promise<void> {
		let refusal: ToolRefusal | null = null;
		const res = await act(async (write) => {
			try {
				const lines = await e.store.transaction(() => work(write));
				if (lines === null) return false;
				await logLine(e.store, own, `= ${lines.own}`);
				await logLine(e.store, card, `+ ${lines.card}`);
				return true;
			} catch (err) {
				// The handler would answer 500 for it.
				if (!(err instanceof ToolRefusal)) throw err;
				refusal = err;
				return false;
			}
		});
		if (refusal !== null) throw refusal;
		if (res.ok) return;
		const { error } = (await res.json()) as { error?: unknown };
		throw new ToolRefusal(res.status, String(error));
	}

	/** One step with its row. `work` does the write and returns the Undo data. */
	async function step(
		c: Call<E>,
		card: string,
		said: string,
		act: (within: WriteWithin) => Promise<Response>,
		work: (write: Write) => Promise<UndoData | null>,
	): Promise<string> {
		await commit(c.e, c.own, card, act, async (write) => {
			const undo = await work(write);
			if (undo === null) return null;
			const text = `${said} ${c.why}`;
			await saveRows(c.e, c.own, (rows) =>
				[
					...rows,
					{ id: (rows.at(-1)?.id ?? 0) + 1, at: deps.now(), card, text, undo },
				].slice(-ROWS_MAX),
			);
			return { own: `action: ${text}`, card: `project supervisor: ${text}` };
		});
		return said;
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
		const list = {
			dependsOn: [...ids, ...kept],
			dependsWhy: why,
			// The write refuses a card that changed since the read above.
			revision: card.revision,
		};
		return step(
			c,
			card.id,
			`${card.id} waits for ${ids.join(", ") || "no card of this project"}.`,
			(within) => deps.act("dependsOn", e, card.id, list, within),
			async (write) => {
				await write();
				const { revision } = await cardOf(e, card.id);
				return { waits: { was: waitsOf(card), revision } };
			},
		);
	}

	async function order(c: Call<E>): Promise<string> {
		const { e } = c;
		const { id } = await cardOf(e, c.body.card);
		return step(
			c,
			id,
			`${id} now goes before the other waiting cards of its stage. Merges and started cards still go first.`,
			(within) =>
				deps.act("reorder", e, undefined, { id, before: null }, within),
			async (write) => {
				if ((await cardOf(e, id)).stage === "backlog")
					throw new ToolRefusal(
						403,
						"only the user starts a card of the backlog",
					);
				const old = await placesOf(e.store);
				if (!(await write(old.find(([other]) => other !== id)?.[0] ?? null)))
					return null;
				const queue = await placesOf(e.store);
				const at = new Map(queue.map(([card, place]) => [card, place]));
				const moved = old.filter(([card, place]) => at.get(card) !== place);
				const was = Object.fromEntries(
					moved.map(([card, place]) => [card, place]),
				);
				return { order: { was, queue } };
			},
		);
	}

	const tools: Record<string, (c: Call<E>) => Promise<string>> = {
		card_wait: wait,
		card_order: order,
	};

	/** Brings back the state before a step, or refuses and says what changed since then. */
	async function undoStep(e: E, own: string, row: ActionRow): Promise<void> {
		const { store } = e;
		const { waits, order } = row.undo;
		const card = await cardOf(e, row.card);
		const back = async (within: WriteWithin): Promise<Response> => {
			if (waits !== undefined) {
				const { dependsOn, dependsWhy } = waits.was;
				const body = {
					dependsOn,
					dependsWhy: Object.fromEntries(
						dependsOn.map((d) => [d, dependsWhy?.[d] ?? null]),
					),
					revision: card.revision,
				};
				return deps.act("dependsOn", e, card.id, body, within);
			}
			const moved = await within(async () => {
				for (const [id, queuedAt] of Object.entries(order?.was ?? {}))
					await store.updateTask(id, { queuedAt });
				return true;
			});
			if (moved) await deps.schedule();
			return Response.json({});
		};
		await commit(e, own, card.id, back, async (write) => {
			const { actions = [] } = await loadState(store);
			if (actions.some((a) => a.id === row.id && a.undone))
				throw new ToolRefusal(409, "this step is undone");
			if (waits !== undefined && card.revision !== waits.revision)
				throw new ToolRefusal(409, "the card changed after this step");
			const change = order && queueChange(order.queue, await placesOf(store));
			if (change) throw new ToolRefusal(409, change);
			await write();
			await saveRows(e, own, (rows) =>
				rows.map((a) => (a.id === row.id ? { ...a, undone: true } : a)),
			);
			const line = `the user undid this step: ${row.text}`;
			return { own: line, card: line };
		});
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
				await undoStep(e, own, row);
				return { ok: true };
			}),
	};
}

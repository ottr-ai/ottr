import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectStore, type TaskPatch } from "./store.ts";
import fc from "./test/properties.ts";
import type { Priority, RunState, Stage } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "ottr-list-cache-"));
afterAll(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

// The store keeps its driver private; the wrong-cache drill rewinds its write counter
// to simulate a bump a write path missed (docs/specs/task-list-cache.md, acceptance 3).
const writeCounterOf = (store: ProjectStore): { dataRev: number } =>
	(store as unknown as { db: { dataRev: number } }).db;

type Op =
	| { op: "create"; prompt: string }
	| { op: "update"; index: number; patch: TaskPatch }
	| { op: "transition"; index: number; stage: Stage; state: RunState }
	| { op: "failed-transaction"; index: number; stage: Stage; state: RunState };

/** Field writes the store applies verbatim (the plain TASK_COLUMNS set); the property
 * compares the cached list against the uncached read after every one of them. */
const patchArb = fc.record({
	title: fc.option(fc.string({ minLength: 1, maxLength: 40 }), {
		nil: undefined,
	}),
	summary: fc.option(fc.string({ maxLength: 60 }), { nil: null }),
	starred: fc.boolean(),
	priority: fc.option(fc.constantFrom<Priority>("P0", "P1", "P2", "P3"), {
		nil: null,
	}),
	model: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
	topic: fc.option(fc.constantFrom("cache", "scheduler", "store"), {
		nil: null,
	}),
	queuedAt: fc.option(fc.integer({ min: 1, max: 2 ** 40 }), { nil: null }),
	cancelledAt: fc.option(fc.integer({ min: 1, max: 2 ** 40 }), { nil: null }),
});

const TRANSITIONS: Array<{ stage: Stage; state: RunState }> = [
	{ stage: "todo", state: "queued" },
	{ stage: "todo", state: "idle" },
	{ stage: "in_progress", state: "running" },
	{ stage: "merging", state: "running" },
	{ stage: "done", state: "idle" },
	{ stage: "backlog", state: "idle" },
];

const opArb: fc.Arbitrary<Op> = fc.oneof(
	fc.record({
		op: fc.constant("create" as const),
		prompt: fc.string({ minLength: 1, maxLength: 60 }),
	}),
	fc.record({
		op: fc.constant("update" as const),
		index: fc.nat({ max: 23 }),
		patch: patchArb,
	}),
	fc.record({
		op: fc.constant("transition" as const),
		index: fc.nat({ max: 23 }),
		stage: fc.constantFrom(...TRANSITIONS.map((t) => t.stage)),
		state: fc.constantFrom(...TRANSITIONS.map((t) => t.state)),
	}),
	// A transaction that writes, reads the list inside itself, then rolls back: the
	// cache must not survive the rollback with uncommitted rows (OTTR-1438 send-back 1).
	fc.record({
		op: fc.constant("failed-transaction" as const),
		index: fc.nat({ max: 23 }),
		stage: fc.constantFrom(...TRANSITIONS.map((t) => t.stage)),
		state: fc.constantFrom(...TRANSITIONS.map((t) => t.state)),
	}),
);

describe("ProjectStore.listTasks cache (OTTR-1438)", () => {
	test("cached list equals the uncached read over generated write sequences", async () => {
		const store = await ProjectStore.init(join(root, "property"));
		const ids: string[] = [];
		const apply = async (op: Op): Promise<void> => {
			if (op.op === "create") {
				ids.push((await store.createTask(op.prompt)).id);
				return;
			}
			if (ids.length === 0) return;
			const id = ids[op.index % ids.length]!;
			if (op.op === "update") {
				await store.updateTask(id, op.patch);
				return;
			}
			if (op.op === "failed-transaction") {
				// A planned throw is this op's contract: the transaction must roll back.
				await store
					.transaction(async () => {
						await store.updateTask(id, {
							stage: op.stage,
							state: op.state,
							starred: true,
						});
						await store.listTasks();
						throw new Error("planned rollback");
					})
					.catch((error: unknown) => {
						if ((error as Error).message !== "planned rollback") throw error;
					});
				return;
			}
			await store.updateTask(id, { stage: op.stage, state: op.state });
		};
		await fc.assert(
			fc.asyncProperty(fc.array(opArb, { maxLength: 30 }), async (ops) => {
				for (const op of ops) {
					await apply(op);
					expect(await store.listTasks()).toEqual(
						await store.listTasksUncached(),
					);
				}
				// Cache-hit equality too: two reads with no write in between.
				expect(await store.listTasks()).toEqual(
					await store.listTasksUncached(),
				);
				expect(await store.listTasks()).toEqual(
					await store.listTasksUncached(),
				);
			}),
			{
				seed: 20261210,
				numRuns: 100,
				// The shrunk counterexample the first run shipped (starred is NOT NULL, so
				// its patch value is a boolean, never null): kept as an explicit example.
				examples: [
					[
						[
							{
								op: "update",
								index: 0,
								patch: {
									title: undefined,
									summary: null,
									starred: true,
									priority: null,
									model: null,
									topic: null,
									queuedAt: null,
									cancelledAt: null,
								},
							},
						],
					],
				],
			},
		);
		await store.close();
	});

	test("a missed write bump makes the cached read stale and a real bump re-syncs", async () => {
		const store = await ProjectStore.init(join(root, "wrong-cache"));
		const task = await store.createTask("wrong-cache drill prompt");
		expect(await store.listTasks()).toEqual(await store.listTasksUncached());

		const counter = writeCounterOf(store);
		const before = counter.dataRev;
		await store.updateTask(task.id, { title: "renamed by the drill" });

		// The deliberately wrong cache: the write landed but the counter did not move.
		counter.dataRev = before;
		const cached = await store.listTasks();
		const reference = await store.listTasksUncached();
		expect(cached).not.toEqual(reference);
		expect(reference[0]!.title).toBe("renamed by the drill");
		expect(cached[0]!.title).not.toBe("renamed by the drill");

		counter.dataRev = before + 1;
		expect(await store.listTasks()).toEqual(reference);
		await store.close();
	});

	test("a rolled-back transaction never leaves stale list rows", async () => {
		const store = await ProjectStore.init(join(root, "rollback"));
		const task = await store.createTask("rollback repro prompt");
		expect(await store.listTasks()).toEqual(await store.listTasksUncached());
		await expect(
			store.transaction(async () => {
				await store.updateTask(task.id, {
					title: "renamed inside tx",
					starred: true,
				});
				// The read inside the transaction rebuilds the cache from uncommitted rows.
				expect((await store.listTasks())[0]!.title).toBe("renamed inside tx");
				throw new Error("planned rollback");
			}),
		).rejects.toThrow("planned rollback");
		expect(await store.listTasks()).toEqual(await store.listTasksUncached());
		const after = await store.listTasksUncached();
		expect(after[0]!.title).toBe("rollback repro prompt");
		expect(await store.getTask(task.id)).toEqual(
			expect.objectContaining({
				title: "rollback repro prompt",
				starred: false,
			}),
		);
		await store.close();
	});
});

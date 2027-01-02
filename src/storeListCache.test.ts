import { afterAll, describe, expect, spyOn, test } from "bun:test";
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

/** The store keeps its driver private; raw statements reach it here. */
const driverOf = (store: ProjectStore) =>
	(
		store as unknown as {
			db: {
				exec: (text: string) => Promise<void>;
				query: (text: string) => { all: () => Promise<{ id: string }[]> };
			};
		}
	).db;

/** The ids in the order of the database: an oracle that does not use the sort of the store. */
const idsInOrder = async (store: ProjectStore): Promise<string[]> =>
	(
		await driverOf(store)
			.query(
				"SELECT id FROM tasks ORDER BY created_at DESC, insertion_ordinal DESC",
			)
			.all()
	).map((row) => row.id);

/** Raw writes that no store method makes. Each one must reach the cached list. */
const RAW_WRITES = [
	"UPDATE tasks SET starred = 1 - starred",
	"UPDATE tasks SET title = title || 'x' WHERE insertion_ordinal % 2 = 0",
	"UPDATE tasks SET created_at = 5",
	"UPDATE tasks SET created_at = 9007199254740993 WHERE insertion_ordinal % 2 = 0",
	"UPDATE tasks SET created_at = insertion_ordinal * 7 % 5",
	"UPDATE tasks SET id = id || 'r' WHERE insertion_ordinal % 3 = 0",
	"UPDATE tasks SET title = 'none' WHERE id = 'none'",
	"DELETE FROM tasks WHERE insertion_ordinal % 4 = 0",
	"DELETE FROM tasks WHERE id IN (SELECT id FROM tasks LIMIT 1); INSERT INTO events (at, kind) VALUES (1, 'state')",
];

type Op =
	| { op: "create"; prompt: string }
	| { op: "update"; index: number; patch: TaskPatch }
	| { op: "transition"; index: number; stage: Stage; state: RunState }
	| { op: "failed-transaction"; index: number; stage: Stage; state: RunState }
	| { op: "raw"; sql: string; inFailedTransaction: boolean };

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
	fc.record({
		op: fc.constant("raw" as const),
		sql: fc.constantFrom(...RAW_WRITES),
		inFailedTransaction: fc.boolean(),
	}),
);

/** Records each list query of the store: "all rows", or "changed rows". */
function recordListReads(store: ProjectStore): string[] {
	const reads: string[] = [];
	const driver = driverOf(store);
	const query = driver.query.bind(driver);
	driver.query = (text) => {
		if (text.startsWith("SELECT id, created_at, updated_at, done_at"))
			reads.push(text.includes("json_each") ? "changed rows" : "all rows");
		return query(text);
	};
	return reads;
}

/** Runs `work` in a transaction that then fails on purpose. */
async function rolledBack(
	store: ProjectStore,
	work: () => Promise<unknown>,
): Promise<void> {
	await expect(
		store.transaction(async () => {
			await work();
			throw new Error("planned rollback");
		}),
	).rejects.toThrow("planned rollback");
}

describe("ProjectStore.listTasks cache (OTTR-1438)", () => {
	test("cached list equals the uncached read over generated write sequences", async () => {
		const store = await ProjectStore.init(join(root, "property"));
		const apply = async (op: Op): Promise<void> => {
			if (op.op === "create") {
				await store.createTask(op.prompt);
				return;
			}
			if (op.op === "raw") {
				const write = () => driverOf(store).exec(op.sql);
				if (op.inFailedTransaction)
					await rolledBack(store, async () => {
						await write();
						await store.listTasks();
						await write();
					});
				else await write();
				return;
			}
			const ids = (await store.listTasksUncached()).map((task) => task.id);
			if (ids.length === 0) return;
			const id = ids[op.index % ids.length]!;
			if (op.op === "update") {
				await store.updateTask(id, op.patch);
				return;
			}
			if (op.op === "failed-transaction") {
				await rolledBack(store, async () => {
					await store.updateTask(id, {
						stage: op.stage,
						state: op.state,
						starred: true,
					});
					await store.listTasks();
				});
				return;
			}
			await store.updateTask(id, { stage: op.stage, state: op.state });
		};
		await fc.assert(
			fc.asyncProperty(fc.array(opArb, { maxLength: 30 }), async (ops) => {
				for (const op of ops) {
					const before = await store.listTasksUncached();
					const mark = store.writeMark;
					await apply(op);
					// OTTR-1584: a changed list moved the write mark, and a list read (with its
					// temp journal cleanup) never moves it.
					const written = store.writeMark;
					const listed = await store.listTasks();
					expect(store.writeMark).toBe(written);
					if (!Bun.deepEquals(before, await store.listTasksUncached()))
						expect(written).toBeGreaterThan(mark);
					expect(listed).toEqual(await store.listTasksUncached());
					expect(listed.map((task) => task.id)).toEqual(
						await idsInOrder(store),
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

	test("a missed note makes the cached read stale, and the next change of the row repairs it", async () => {
		const store = await ProjectStore.init(join(root, "wrong-cache"));
		const task = await store.createTask("wrong-cache drill prompt");
		await store.listTasks();

		await store.updateTask(task.id, { title: "renamed by the drill" });
		// The deliberately wrong cache: the write landed, but its note is lost.
		await driverOf(store).exec("DELETE FROM temp.task_list_changes");
		expect((await store.listTasks())[0]!.title).not.toBe(
			"renamed by the drill",
		);

		await store.updateTask(task.id, { starred: true });
		expect(await store.listTasks()).toEqual(await store.listTasksUncached());
		await store.close();
	});

	test("reads only the rows that changed, and nothing when no row changed", async () => {
		const store = await ProjectStore.init(join(root, "reads"));
		const first = await store.createTask("first prompt");
		await store.createTask("second prompt");
		const reads = recordListReads(store);
		const readsAfter = async (work: () => Promise<unknown>) => {
			await store.listTasks();
			reads.length = 0;
			await work();
			const listed = await store.listTasks();
			const seen = [...reads];
			expect(listed).toEqual(await store.listTasksUncached());
			return seen;
		};
		const sql = (text: string) => () => driverOf(store).exec(text);

		expect(await readsAfter(async () => {})).toEqual([]);
		expect(
			await readsAfter(sql("UPDATE tasks SET title = 'x' WHERE id = 'none'")),
		).toEqual([]);
		expect(
			await readsAfter(
				sql("INSERT INTO events (at, kind) VALUES (1, 'state')"),
			),
		).toEqual([]);
		expect(
			await readsAfter(() => rolledBack(store, () => store.listTasks())),
		).toEqual([]);
		// The rollback takes back the note too, and no read saw the change.
		expect(
			await readsAfter(() =>
				rolledBack(store, () => store.updateTask(first.id, { title: "x" })),
			),
		).toEqual([]);

		expect(
			await readsAfter(() => store.updateTask(first.id, { title: "x" })),
		).toEqual(["changed rows"]);
		expect(await readsAfter(() => store.createTask("third prompt"))).toEqual([
			"changed rows",
		]);
		expect(
			await readsAfter(
				sql("UPDATE tasks SET id = 'renamed' WHERE insertion_ordinal = 2"),
			),
		).toEqual(["changed rows"]);
		expect(
			await readsAfter(sql("DELETE FROM tasks WHERE id = 'renamed'")),
		).toEqual(["changed rows"]);

		// A read inside the failed transaction cached a change that no longer exists.
		expect(
			await readsAfter(() =>
				rolledBack(store, async () => {
					await store.updateTask(first.id, { title: "y" });
					await store.listTasks();
				}),
			),
		).toEqual(["changed rows", "all rows"]);
		await store.close();
	});

	test("many changed rows cause one read of the whole table", async () => {
		const store = await ProjectStore.init(join(root, "many"));
		await store.listTasks();
		await driverOf(store).exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
			INSERT INTO tasks (id, title, prompt, stage, state, created_at, updated_at)
			SELECT 'many-' || i, 'title ' || i, 'prompt', 'todo', 'idle', i % 7, i FROM n`);
		const reads = recordListReads(store);
		const listed = await store.listTasks();
		expect(reads).toEqual(["all rows"]);
		expect(listed).toHaveLength(600);
		expect(listed).toEqual(await store.listTasksUncached());
		// The newest first, and for the same time the later insert first.
		expect(listed.slice(0, 2).map((task) => task.id)).toEqual([
			"many-594",
			"many-587",
		]);
		await store.close();
	});

	test("a failure while the notes are cleared makes the next call read everything", async () => {
		const store = await ProjectStore.init(join(root, "clear-fails"));
		const task = await store.createTask("clear fails prompt");
		await store.listTasks();
		await store.updateTask(task.id, { title: "after the failure" });
		const driver = driverOf(store);
		const exec = driver.exec.bind(driver);
		driver.exec = async () => {
			// The worst case: the notes are gone, and the read number did not move.
			await exec("DELETE FROM temp.task_list_changes");
			driver.exec = exec;
			throw new Error("planned failure");
		};
		await expect(store.listTasks()).rejects.toThrow("planned failure");
		expect((await store.listTasks())[0]!.title).toBe("after the failure");
		await store.close();
	});

	test("a list row parses its gate and its logs at the first read, as its own copy", async () => {
		const store = await ProjectStore.init(join(root, "lazy-columns"));
		const columns: TaskPatch = {
			gate: { hash: "h", seen: "s", fails: 1, sig: null, parked: true },
			workCheckLog: [
				{
					at: 1,
					model: null,
					outcome: "blockers",
					blockers: [{ finding: "lazy finding", quote: "q" }],
					notes: [],
					durationMs: 2,
				},
			],
			syncGateLog: [
				{
					at: 3,
					code: 0,
					output: "lazy output",
					truncated: false,
					files: [],
					durationMs: 4,
				},
			],
		};
		const task = await store.createTask("lazy columns prompt");
		await store.updateTask(task.id, columns);
		const parse = spyOn(JSON, "parse");
		const parsedText = (text: string) =>
			parse.mock.calls.filter(([raw]) => raw.includes(text)).length;
		try {
			const row = (await store.listTasks())[0]!;
			const other = (await store.listTasks())[0]!;
			expect([parsedText("lazy finding"), parsedText("lazy output")]).toEqual([
				0, 0,
			]);
			// One parse for each row, and a caller that changes its copy changes no other.
			row.workCheckLog.length = 0;
			expect(row.workCheckLog).toEqual([]);
			expect(parsedText("lazy finding")).toBe(1);
			// A copy of a row holds the columns, before and after their first read.
			expect({ ...other }).toMatchObject(columns);
			expect({ ...other }).toMatchObject(columns);
		} finally {
			parse.mockRestore();
		}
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

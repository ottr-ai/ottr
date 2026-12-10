#!/usr/bin/env bun
/**
 * OTTR-1438 benchmark: how many bytes one task-list read pulls through read syscalls.
 *
 * Builds (or reuses) a fixture tasks.db under <dir> with the real store schema and 2518
 * rows whose per-column byte totals match the 2026-12-10 real ottr store copy
 * (docs/specs/task-list-cache.md), then measures per-call rchar deltas from /proc/self/io
 * for: the uncached list read (today's path, the baseline), the cached list read steady
 * state, a write+read cycle, and a bare id read for context. Linux only: /proc/self/io.
 *
 * Usage: bun scripts/bench-list-reads.ts <dir> [--samples N]
 */
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ProjectStore, tasksDirFor } from "../src/store.ts";

if (!isAbsolute(process.argv[2] ?? "") || process.argv[2] === undefined) {
	console.error(
		"usage: bun scripts/bench-list-reads.ts <absolute-dir> [--samples N]",
	);
	process.exit(2);
}
const dir = resolve(process.argv[2]);
const samples = Number(process.argv[4] ?? 20) || 20;
mkdirSync(dir, { recursive: true });

const ROWS = 2518;
const TARGETS: Record<string, number> = {
	prompt: 25.8e6,
	diff_text: 28.3e6,
	details: 6.6e6,
	work_check_log: 4.0e6,
	report: 2.0e6,
	work_check_report: 1.1e6,
};

function mulberry32(seed: number): () => number {
	let a = seed;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const POOL_BYTES = 1 << 20;
const pool = (() => {
	const rng = mulberry32(1438);
	const chars = "abcdefghijklmnopqrstuvwxyz \n";
	let s = "";
	while (s.length < POOL_BYTES)
		s += chars[Math.floor(rng() * chars.length)] + (rng() < 0.04 ? "\n" : "");
	return s;
})();
const filler = (rng: () => number, bytes: number): string => {
	const at = Math.floor(rng() * (POOL_BYTES - bytes));
	return pool.slice(at, at + bytes);
};

function rchar(): number {
	const match = /^rchar: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"));
	return Number(match?.[1] ?? "0");
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function measure(
	label: string,
	fn: () => Promise<unknown>,
	count: number,
): Promise<void> {
	const bytes: number[] = [];
	const ms: number[] = [];
	for (let i = 0; i < count; i++) {
		const before = rchar();
		const start = performance.now();
		await fn();
		ms.push(performance.now() - start);
		bytes.push(rchar() - before);
	}
	console.log(
		`${label}: median ${median(bytes).toLocaleString("en-US")} B/call, ` +
			`${median(ms).toFixed(1)} ms/call over ${count} samples ` +
			`(bytes min ${Math.min(...bytes).toLocaleString("en-US")}, ` +
			`max ${Math.max(...bytes).toLocaleString("en-US")})`,
	);
}

const store = await ProjectStore.init(dir);

// The store keeps its driver private; the benchmark exercises it directly for raw
// fixture inserts, the checkpoint, and the id-read baseline.
interface BenchDb {
	query(text: string): {
		all(...params: unknown[]): Promise<Record<string, unknown>[]>;
	};
	run(text: string, params?: unknown[]): Promise<unknown>;
	exec(text: string): Promise<void>;
}
const db: BenchDb = (store as unknown as { db: BenchDb }).db;

const existing = new Set(
	(await db.query("PRAGMA table_info(tasks)").all()).map((c) => String(c.name)),
);
const rows = await db.query("SELECT COUNT(*) AS n FROM tasks").all();
if (Number(rows[0]?.n) !== ROWS) {
	const rng = mulberry32(1438);
	// Weight per row: most rows small, a tail of huge rows, like real prompts and diffs.
	const weights: number[] = [];
	let weightSum = 0;
	for (let i = 0; i < ROWS; i++) {
		const r = rng();
		const w = r < 0.5 ? 0.15 : r < 0.8 ? 0.6 : r < 0.95 ? 2.5 : 12;
		weights.push(w);
		weightSum += w;
	}
	const columns = Object.keys(TARGETS).filter((c) => existing.has(c));
	const placeholders = columns.map(() => "?").join(", ");
	const now = Date.now();
	for (let i = 0; i < ROWS; i++) {
		const values = columns.map((c) => {
			const bytes = Math.max(
				32,
				Math.round(((TARGETS[c] ?? 0) * (weights[i] ?? 0)) / weightSum),
			);
			return filler(rng, bytes);
		});
		const stage = ["todo", "in_progress", "done", "backlog"][i % 4] ?? "todo";
		await db.run(
			`INSERT INTO tasks (id, title, stage, state, created_at, updated_at, done_at, cancelled_at, insertion_ordinal, revision, ${columns.join(", ")})
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${placeholders})`,
			[
				`bench-${String(i).padStart(5, "0")}`,
				`bench row ${i}`,
				stage,
				stage === "done" ? "idle" : stage === "todo" ? "queued" : "running",
				now - i * 47_000,
				now - i * 47_000,
				stage === "done" ? now - i * 47_000 + 1000 : null,
				null,
				i + 1,
				1,
				...values,
			],
		);
	}
	await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

console.log(
	`fixture: ${tasksDirFor(dir)} (columns set: ${[...Object.keys(TARGETS).filter((c) => existing.has(c))].join(", ")})`,
);
// Pre-cache builds the uncached read is the list method itself; the cache patch adds
// listTasksUncached as the same query without the cache (the benchmark baseline).
const storeAny = store as unknown as {
	listTasksUncached?: () => Promise<unknown[]>;
};
const uncached =
	storeAny.listTasksUncached?.bind(store) ?? store.listTasks.bind(store);
const sanity = (await uncached()) as { id: string; prompt: string }[];
console.log(
	`sanity: ${sanity.length} rows, first id ${sanity[0]?.id}, prompt bytes ${sanity[0]?.prompt.length}`,
);

await measure(
	"uncached list read (baseline, today's path)",
	uncached,
	Math.min(samples, 5),
);
await measure(
	"bare id read (SELECT id FROM tasks)",
	() => db.query("SELECT id FROM tasks").all(),
	Math.min(samples, 5),
);
await store.listTasks(); // build the cache once; this call pays the full read
await measure(
	"cached list read, steady state (idle tick)",
	() => store.listTasks(),
	samples,
);

let toggled = 0;
await measure(
	"write + cached list read (tick after a landed write)",
	async () => {
		const target = sanity[toggled++ % sanity.length] ?? sanity[0];
		if (target === undefined) return;
		await store.updateTask(target.id, { starred: toggled % 2 === 0 });
		await store.listTasks();
	},
	Math.min(samples, 20),
);
await measure(
	"cached list read, steady state again",
	() => store.listTasks(),
	samples,
);
await store.close();

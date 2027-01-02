// Pure Overview performance metrics: windows, buckets, and the
// metric table over plain facts. No store or I/O here — the store shapes the facts
// (ProjectStore.perfFacts) and the route aligns the fleet and per-project layouts.
import type { PerfMetrics, PerfRange, PerfStat } from "./types.ts";

/** One task, flattened to what the metric table needs. `doneAt` is the latest
 * stage→done event time; `workTurns` counts every work turn ever; `hadNeedsYou` is
 * any state→needs_you event (the first-pass penalty). */
export interface PerfFacts {
	tasks: {
		/** The task's board id; names the task that holds the largest context reading. */
		id: string;
		/** The owning project; lets the fleet's facts union name the right project. */
		project: string;
		createdAt: number;
		doneAt: number | null;
		cancelled: boolean;
		workTurns: number;
		hadNeedsYou: boolean;
		/** Final context-window size in prompt tokens (tasks.context_tokens); null when
		 *  the task has no captured reading. */
		contextTokens: number | null;
	}[];
	/** Finished turns only (ended_at not null), each with its SQL-semantics failure flag. */
	turns: { endedAt: number; failed: boolean; cost: number | null }[];
}

const WEEK = 604_800_000;
const MONTH = 2_592_000_000;

/** Bucket layout per fixed range (spec table); the span is buckets × bucketMs, so the
 * 90d window is 13 × 7 d = 91 d — the buckets, not the label, are the source of truth. */
const RANGE_SHAPE: Record<
	Exclude<PerfRange, "all">,
	{ buckets: number; bucketMs: number }
> = {
	"1h": { buckets: 12, bucketMs: 300_000 },
	"24h": { buckets: 24, bucketMs: 3_600_000 },
	"7d": { buckets: 7, bucketMs: 86_400_000 },
	"30d": { buckets: 30, bucketMs: 86_400_000 },
	"90d": { buckets: 13, bucketMs: WEEK },
};

/** One window's raw inputs: the done cards (for lead time and first pass) and the
 * finished turns (for failure rate and spend) whose timestamps fall in [w0, w1). */
interface Slice {
	done: {
		id: string;
		project: string;
		leadMs: number;
		firstPass: boolean;
		ctx: number | null;
	}[];
	turns: { failed: boolean; cost: number | null }[];
}

function slice(facts: PerfFacts, w0: number, w1: number): Slice {
	return {
		done: facts.tasks.flatMap((t) =>
			t.cancelled || t.doneAt === null || t.doneAt < w0 || t.doneAt >= w1
				? []
				: [
						{
							id: t.id,
							project: t.project,
							leadMs: t.doneAt - t.createdAt,
							firstPass: t.workTurns === 1 && !t.hadNeedsYou,
							ctx: t.contextTokens,
						},
					],
		),
		turns: facts.turns.filter((t) => t.endedAt >= w0 && t.endedAt < w1),
	};
}

/** Median of the list; null only when empty (turnMedians never passes an empty list). */
/** OTTR-1759 merge: restored for projectHealth.ts, which imports it — the unexport
 * sweep's "used only in its own file" premise no longer holds for this symbol. */
export function median(xs: number[]): number | null {
	if (xs.length === 0) return null;
	const s = [...xs].sort((a, b) => a - b);
	const mid = s.length >> 1;
	// mid sits inside the list; the even case also has a left neighbor (mid >= 1).
	const upper = s[mid];
	if (upper === undefined) return null;
	if (s.length % 2 === 1) return upper;
	const lower = s[mid - 1];
	if (lower === undefined) return upper;
	return (lower + upper) / 2;
}

/** Nearest-rank percentile: ceil(p·n)-th smallest, 1-indexed. */
function nearestRank(xs: number[], p: number): number | null {
	if (xs.length === 0) return null;
	const s = [...xs].sort((a, b) => a - b);
	const rank = s[Math.ceil(p * s.length) - 1];
	return rank === undefined ? null : rank;
}

/** Minimum completed turns backing one ETA estimate; thinner history ships elapsed only. */
const ETA_MIN_HISTORY = 3;

/** Group key of a turn's duration sample: kind plus model, where null model = the board default. */
export function turnMedianKey(kind: string, model: string | null): string {
	return `${kind}|${model ?? ""}`;
}

/** Per kind|model median wall length of completed turns; groups thinner than ETA_MIN_HISTORY are dropped. */
export function turnMedians(
	rows: Iterable<{ kind: string; model: string | null; ms: number }>,
): Map<string, number> {
	const groups = new Map<string, number[]>();
	for (const r of rows) {
		const key = turnMedianKey(r.kind, r.model);
		const list = groups.get(key);
		if (list === undefined) groups.set(key, [r.ms]);
		else list.push(r.ms);
	}
	const medians = new Map<string, number>();
	for (const [key, list] of groups) {
		if (list.length < ETA_MIN_HISTORY) continue;
		const m = median(list);
		if (m === null) continue;
		medians.set(key, m);
	}
	return medians;
}

/**
 * Metrics for `range` over `facts`, with the sparkline buckets ending at `now`.
 * Windows are [since, now) and the previous equal range [since − span, since); `prev`
 * is null for "all". For "all" the series starts at the earliest task passed in, or at
 * the caller's `start` — the route passes the fleet's start so every project series
 * aligns with the fleet series. Buckets switch from 7 d to 30 d past 52 buckets, and
 * collapse to one bucket when there are no tasks at all.
 */
export function perfMetrics(
	facts: PerfFacts,
	range: PerfRange,
	now: number,
	start?: number,
): { bucketMs: number; seriesStart: number; metrics: PerfMetrics } {
	let bucketMs: number;
	let seriesStart: number;
	let buckets: number;
	if (range === "all") {
		seriesStart = start ?? minCreatedAt(facts) ?? now - WEEK;
		// Derived from (seriesStart, now) only, so a project call with the fleet's start
		// lands on the same bucketMs as the fleet call.
		bucketMs = Math.ceil((now - seriesStart) / WEEK) > 52 ? MONTH : WEEK;
		buckets = Math.max(1, Math.ceil((now - seriesStart) / bucketMs));
	} else {
		const shape = RANGE_SHAPE[range];
		bucketMs = shape.bucketMs;
		buckets = shape.buckets;
		seriesStart = now - buckets * bucketMs;
	}
	const since = seriesStart;
	const cur = slice(facts, since, now);
	// The previous window only exists for a fixed range; the slice is computed once and
	// reused by every metric's prev.
	const prevWindow =
		range === "all" ? null : slice(facts, since - (now - since), since);
	const stat = (derive: (s: Slice) => number | null): PerfStat => ({
		value: derive(cur),
		prev: prevWindow === null ? null : derive(prevWindow),
		series: Array.from({ length: buckets }, (_, i) =>
			derive(
				slice(
					facts,
					seriesStart + i * bucketMs,
					Math.min(seriesStart + (i + 1) * bucketMs, now),
				),
			),
		),
	});
	const firstPassCount = cur.done.filter((d) => d.firstPass).length;
	// Largest context reading in one pass, value and task together so a non-null task
	// always matches the value. Strict > keeps the first-seen reading on ties.
	const ctxMax = (
		s: Slice,
	): {
		v: number | null;
		task: { project: string; id: string } | null;
	} => {
		let v: number | null = null;
		let task: { project: string; id: string } | null = null;
		for (const d of s.done)
			if (d.ctx !== null && (v === null || d.ctx > v)) {
				v = d.ctx;
				task = { project: d.project, id: d.id };
			}
		return { v, task };
	};
	const curMax = ctxMax(cur);
	return {
		bucketMs,
		seriesStart,
		metrics: {
			throughput: stat((s) => s.done.length),
			leadMedianMs: stat((s) => median(s.done.map((d) => d.leadMs))),
			leadP90Ms: stat((s) =>
				nearestRank(
					s.done.map((d) => d.leadMs),
					0.9,
				),
			),
			firstPass: stat((s) =>
				s.done.length === 0
					? null
					: s.done.filter((d) => d.firstPass).length / s.done.length,
			),
			failure: stat((s) =>
				s.turns.length === 0
					? null
					: s.turns.filter((t) => t.failed).length / s.turns.length,
			),
			spend: stat((s) => s.turns.reduce((sum, t) => sum + (t.cost ?? 0), 0)),
			contextAvgTokens: stat((s) => {
				const known = s.done
					.map((d) => d.ctx)
					.filter((v): v is number => v !== null);
				return known.length === 0
					? null
					: known.reduce((sum, v) => sum + v, 0) / known.length;
			}),
			// Built explicitly rather than through stat: stat derives only numbers, and
			// ctxMax must run on the current window once so value and task come from one
			// pass. The series mirrors stat's bucket bounds.
			contextMaxTokens: {
				value: curMax.v,
				prev: prevWindow === null ? null : ctxMax(prevWindow).v,
				series: Array.from(
					{ length: buckets },
					(_, i) =>
						ctxMax(
							slice(
								facts,
								seriesStart + i * bucketMs,
								Math.min(seriesStart + (i + 1) * bucketMs, now),
							),
						).v,
				),
			},
			// Identity only for the current window; prev and series carry no task name.
			contextMaxTask: curMax.task,
			done: cur.done.length,
			firstPassDone: firstPassCount,
			turns: cur.turns.length,
			failedTurns: cur.turns.filter((t) => t.failed).length,
			costMissing: cur.turns.filter((t) => t.cost === null).length,
			contextMissing: cur.done.filter((d) => d.ctx === null).length,
		},
	};
}

function minCreatedAt(facts: PerfFacts): number | null {
	let min: number | null = null;
	for (const t of facts.tasks)
		if (min === null || t.createdAt < min) min = t.createdAt;
	return min;
}

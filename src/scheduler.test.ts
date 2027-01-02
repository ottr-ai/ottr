import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStrykerTestRun } from "../scripts/stryker-load.mjs";
import { ARCH_REVIEW_MARKER, RULES_INTERVIEW_MARKER } from "./prompts.ts";
import {
	givenResumeField,
	parseResumeAfter,
	resumeIdCandidates,
} from "./resumeWait.ts";
import {
	applyCheckVerdicts,
	archReviewView,
	blockedLeadQuestion,
	blockerCitations,
	blockingReview,
	type CheckVerdict,
	checkModelWarning,
	checkRoleFor,
	checkRoutingNote,
	clearRodeWorkBlockers,
	cyclicDepIds,
	type DepCard,
	type DepIndex,
	type DepProject,
	demoteUnquoted,
	depHold,
	FINDINGS_HOLD,
	findDep,
	findingsHold,
	findingsSettledAt,
	findingsWaitEdges,
	idWorkBlockers,
	isRetro,
	isReview,
	keepUnaccountedOpen,
	LEAD_APPLIES_OPTION,
	LEAD_APPLIES_OPTION_LEGACY,
	LEAD_NOT_APPLY_OPTION,
	LEAD_NOT_APPLY_OPTION_LEGACY,
	LEAD_QUESTIONS_PROMPT_PREFIX,
	LEAD_UNSURE_OPTION,
	type LeadFindingOutcome,
	lastFullReview,
	lastFullReviewBase,
	lastReviewBase,
	leadBlocker,
	leadValidationHold,
	leadValidationOutcome,
	leadValidationStartRefusal,
	legacyLeadWaits,
	liveCard,
	liveCardOf,
	markSmallFindingsMoved,
	markSmallRodeWorkBlockers,
	mergeAnywayPatch,
	mergeCompanions,
	mergeHold,
	nextWorkBlockerId,
	openWorkBlockers,
	overrideWorkBlockers,
	PUSH_HOLD,
	parseCheckVerdicts,
	parseWorkCheck,
	pickLowPriority,
	pickRunnable,
	pushHold,
	queueOrder,
	REVIEW_HOLD_MAX_MS,
	type ReviewHoldDetail,
	releaseHeldIds,
	releaseHeldMerges,
	repeatedBugClasses,
	resolveDep,
	resolveResumeTarget,
	resumeWhenMissReason,
	reviewBlocked,
	reviewFindings,
	reviewHoldsFor,
	reviewWaitsFindings,
	SILENT_LOG_MS,
	selectFindings,
	seriousWorkBlockers,
	silentSince,
	smallFindingsPart,
	smallRodeWorkBlockers,
	staleCitationMessage,
	staleCitedBlockers,
	type ValidationOutcomeRow,
	validatableReview,
	validationOutcomes,
	validVerdictEntries,
	verdictOpenBlockers,
	verdictsNameAllIds,
	WORK_CHECK_ASK_CANCEL,
	WORK_CHECK_ASK_LIMIT,
	WORK_CHECK_ASK_MERGE,
	WORK_CHECK_ASK_NEW_APPROACH,
	WORK_CHECK_ASK_SPLIT,
	WORK_CHECK_KEPT_OPEN_REASON,
	WORK_CHECK_SMALL_RODE_REASON,
	type WorkCheckVerdict,
	waitingOn,
	workBlockerGroups,
	workCheckAccountingError,
	workCheckBlockerCounts,
	workCheckCountsDiverged,
	workCheckLimit,
	workCheckLimitAsk,
	workCheckLimitReason,
	workCheckWindow,
} from "./scheduler.ts";
import { type NewCodeScanAlert, ProjectStore } from "./store.ts";
import { leadOutcomeCases } from "./test/leadOutcomeCases.ts";
import fc from "./test/properties.ts";
import type { CardRef, Task, WorkCheckBlocker, WorkCheckRun } from "./types.ts";
import { buildCardIndex } from "./ui/cardIndex.ts";
import { projectGraph } from "./ui/status.ts";
import { modelVendor } from "./vendor.ts";

describe("silentSince", () => {
	test("flags a preparing or running log silent past SILENT_LOG_MS, floored; else null", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-silent-"));
		try {
			const log = join(dir, "card.log");
			writeFileSync(log, "x");
			// A sub-millisecond part (where the filesystem keeps it) shows the floor.
			utimesSync(log, 1_700_000_000.0007, 1_700_000_000.0007);
			const at = statSync(log).mtimeMs;
			const late = at + SILENT_LOG_MS + 1;
			expect(SILENT_LOG_MS).toBe(7_200_000);
			expect(silentSince({ state: "running" }, log, late)).toBe(Math.floor(at));
			expect(silentSince({ state: "preparing" }, log, late)).toBe(
				Math.floor(at),
			);
			// Exactly the limit is not yet silent (<=).
			expect(silentSince({ state: "running" }, log, at + SILENT_LOG_MS)).toBe(
				null,
			);
			expect(silentSince({ state: "running" }, log, at + 1000)).toBe(null);
			for (const state of ["needs_you", "queued", "idle"] as const)
				expect(silentSince({ state }, log, late)).toBe(null);
			expect(silentSince({ state: "running" }, join(dir, "none"), late)).toBe(
				null,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("live progress movement counts as activity beside the log mtime", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-silent-"));
		try {
			const log = join(dir, "card.log");
			writeFileSync(log, "x");
			const now = 1_800_000_000_000;
			const setAt = (at: number): number => {
				utimesSync(log, at / 1000, at / 1000);
				return statSync(log).mtimeMs;
			};
			// Log silent past the limit, meter moved a minute ago: no warning (OTTR-448).
			const logAt = setAt(now - SILENT_LOG_MS - 60_000);
			expect(silentSince({ state: "running" }, log, now, now - 60_000)).toBe(
				null,
			);
			// The silence dates from the later activity: here the log, the last progress
			// movement being older.
			const oldMove = setAt(now - SILENT_LOG_MS - 120_000);
			expect(silentSince({ state: "running" }, log, now, logAt)).toBe(
				Math.floor(logAt),
			);
			// A meter frozen past the limit (ALAT-23: elapsed ticks, tested count still)
			// warns from its own last movement even with the log older still.
			const frozen = setAt(now - SILENT_LOG_MS - 60_000);
			utimesSync(log, (frozen - 120_000) / 1000, (frozen - 120_000) / 1000);
			expect(silentSince({ state: "running" }, log, now, frozen)).toBe(
				Math.floor(frozen),
			);
			// No movement recorded (no progress at all, or the demo board's static line):
			// the log-only rule.
			expect(silentSince({ state: "running" }, log, now)).toBe(
				Math.floor(statSync(log).mtimeMs),
			);
			expect(oldMove).toBeLessThan(logAt); // the mixed case above really mixed
			// A past movement warns with no log file yet (a preparing card).
			const stale = now - SILENT_LOG_MS - 1000;
			expect(
				silentSince({ state: "running" }, join(dir, "none"), now, stale),
			).toBe(stale);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("mergeAnywayPatch", () => {
	test("overrides open blockers and queues the merge with cleared prompts", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{ finding: "f", quote: "q" },
					{
						finding: "fixed",
						quote: "q2",
						status: "fixed",
						statusReason: "the code now rejects it",
					},
					{
						finding: "overridden",
						quote: "q3",
						status: "overridden",
						statusReason: "the user accepted this risk",
					},
				],
				notes: [],
				durationMs: 0,
			},
		];
		const completed = structuredClone(log[0]!.blockers.slice(1));
		const before = Date.now();
		const patch = mergeAnywayPatch({ workCheckLog: log }, "why");
		const after = Date.now();
		expect(patch.queuedAt).toBeGreaterThanOrEqual(before);
		expect(patch.queuedAt).toBeLessThanOrEqual(after);
		expect(patch).toEqual({
			workCheckLog: overrideWorkBlockers(log, "why"),
			stage: "merging",
			state: "queued",
			queuedAt: patch.queuedAt,
			pendingPrompt: null,
			pendingBy: null,
			pendingFeedback: false,
			needsReason: null,
			asked: null,
		});
		expect(patch.workCheckLog[0]?.blockers[0]?.statusReason).toBe("why");
		expect(patch.workCheckLog[0]?.blockers.slice(1)).toEqual(completed);
		expect(log[0]?.blockers[0]?.status).toBeUndefined();
	});

	test("passes the ride option through: { ride: false } rides nothing (OTTR-1688 send-back 3)", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{ id: 1, finding: "small", quote: "q1", consequence: "small" },
				],
				notes: [],
				durationMs: 1,
			},
		];
		const patch = mergeAnywayPatch({ workCheckLog: log }, "split", {
			ride: false,
		});
		// The split's mergeAnywayPatch: a plain override, no ride provenance.
		expect(patch.workCheckLog[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "small",
			quote: "q1",
			consequence: "small",
			status: "overridden",
			statusReason: "split",
		});
		expect(patch.workCheckLog[0]?.blockers[0]?.rode).toBeUndefined();
	});
});

describe("small rode helpers (OTTR-1688)", () => {
	test("overrideWorkBlockers gives open small entries the rode provenance; serious and fixed entries stay plain", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{ id: 1, finding: "small", quote: "q1", consequence: "small" },
					{ id: 2, finding: "serious", quote: "q2", consequence: "security" },
					{
						id: 3,
						finding: "fixed small",
						quote: "q3",
						consequence: "small",
						status: "fixed",
						statusReason: "the fix holds",
					},
					{ id: 4, finding: "unknown", quote: "q4" },
				],
				notes: [],
				durationMs: 1,
			},
		];
		const patched = overrideWorkBlockers(log, "operator accepted");
		// Merge anyway on a mixed verdict: an open small rides to the follow-up card.
		expect(patched[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "small",
			quote: "q1",
			consequence: "small",
			status: "overridden",
			statusReason: "operator accepted",
			rode: true,
		});
		// A serious open entry stays a plain override: a Merge-anyway reason on it
		// never marks it as riding.
		expect(patched[0]?.blockers[1]).toEqual({
			id: 2,
			finding: "serious",
			quote: "q2",
			consequence: "security",
			status: "overridden",
			statusReason: "operator accepted",
		});
		expect(patched[0]?.blockers[1]?.rode).toBeUndefined();
		// A resolved entry keeps its status and gains nothing.
		expect(patched[0]?.blockers[2]).toEqual({
			id: 3,
			finding: "fixed small",
			quote: "q3",
			consequence: "small",
			status: "fixed",
			statusReason: "the fix holds",
		});
		// A missing consequence counts as serious, not small: plain override.
		expect(patched[0]?.blockers[3]).toEqual({
			id: 4,
			finding: "unknown",
			quote: "q4",
			status: "overridden",
			statusReason: "operator accepted",
		});
		expect(patched[0]?.blockers[3]?.rode).toBeUndefined();
	});

	test("overrideWorkBlockers with { ride: false } stamps no rode; the default still rides (OTTR-1688 send-back 3)", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{ id: 1, finding: "small", quote: "q1", consequence: "small" },
					{ id: 2, finding: "serious", quote: "q2", consequence: "security" },
				],
				notes: [],
				durationMs: 1,
			},
		];
		// The split action overrides without ride provenance: its per-class children
		// hold those findings, so the merge-time finalizer files nothing for them.
		const patched = overrideWorkBlockers(log, "split holds these", {
			ride: false,
		});
		expect(patched[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "small",
			quote: "q1",
			consequence: "small",
			status: "overridden",
			statusReason: "split holds these",
		});
		expect(patched[0]?.blockers[0]?.rode).toBeUndefined();
		expect(patched[0]?.blockers[1]?.rode).toBeUndefined();
		// The default keeps today's behavior: an open small rides.
		expect(overrideWorkBlockers(log, "why")[0]?.blockers[0]?.rode).toBe(true);
	});

	test("markSmallRodeWorkBlockers stamps the final run's small entries and the previous blocking run's open small entries", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{ id: 1, finding: "old small", quote: "q1", consequence: "small" },
					{
						id: 2,
						finding: "old serious",
						quote: "q2",
						consequence: "security",
					},
					{
						id: 3,
						finding: "old fixed small",
						quote: "q3",
						consequence: "small",
						status: "fixed",
						statusReason: "the fix holds",
					},
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "pass",
				blockers: [
					{ id: 4, finding: "new small", quote: "q4", consequence: "small" },
					{
						id: 5,
						finding: "already stamped",
						quote: "q5",
						consequence: "small",
						status: "overridden",
						statusReason: "human review",
					},
				],
				notes: [],
				durationMs: 1,
			},
		];
		const patched = markSmallRodeWorkBlockers(log);
		// The pass run's open small entries ride; an entry that already holds a status
		// keeps it.
		expect(patched[1]?.blockers[0]).toEqual({
			id: 4,
			finding: "new small",
			quote: "q4",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
			rode: true,
		});
		expect(patched[1]?.blockers[1]?.statusReason).toBe("human review");
		// The blocking run before the pass: open small rides, serious and fixed stay.
		expect(patched[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "old small",
			quote: "q1",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
			rode: true,
		});
		expect(patched[0]?.blockers[1]?.status).toBeUndefined();
		expect(patched[0]?.blockers[2]).toEqual({
			id: 3,
			finding: "old fixed small",
			quote: "q3",
			consequence: "small",
			status: "fixed",
			statusReason: "the fix holds",
		});
		// Copies only: the input log is untouched.
		expect(log[0]?.blockers[0]?.status).toBeUndefined();
		expect(patched).not.toBe(log);
	});

	test("markSmallRodeWorkBlockers leaves runs other than the last and the previous blocking run untouched", () => {
		const run = (id: number, consequence: string): WorkCheckRun => ({
			at: id,
			model: null,
			outcome: "blockers",
			blockers: [{ id, finding: `f${id}`, quote: `q${id}`, consequence }],
			notes: [],
			durationMs: 1,
		});
		const log = [
			run(1, "small"),
			run(2, "security"),
			run(3, "regression"),
			run(4, "small"),
		];
		const patched = markSmallRodeWorkBlockers(log);
		// Only the final run and the previous blocking run (index 2) stamp; the older
		// blocking runs keep their small entries open, and a serious entry never stamps.
		expect(patched[0]).toBe(log[0]);
		expect(patched[1]).toBe(log[1]);
		expect(patched[2]?.blockers[0]?.status).toBeUndefined();
		expect(patched[3]?.blockers[0]).toEqual({
			id: 4,
			finding: "f4",
			quote: "q4",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
			rode: true,
		});
	});

	test("smallRodeWorkBlockers collects by the rode provenance, dedupes by id with the later run's copy winning", () => {
		const rode = (over: Partial<WorkCheckBlocker>): WorkCheckBlocker => ({
			finding: "rode",
			quote: "q",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
			rode: true,
			...over,
		});
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					rode({ id: 1, finding: "rode one", quote: "q1" }),
					// An operator's Merge-anyway reason can equal the ride marker (OTTR-1688
					// send-back 2): without the rode flag the entry never collects, even
					// with a serious consequence.
					{
						id: 2,
						finding: "operator merge anyway",
						quote: "q2",
						consequence: "security",
						status: "overridden",
						statusReason: WORK_CHECK_SMALL_RODE_REASON,
					},
					// A moved entry: markSmallFindingsMoved cleared the rode flag, so the
					// collector ignores it even though the moved reason is still there.
					{
						id: 3,
						finding: "rode",
						quote: "q",
						consequence: "small",
						status: "overridden",
						statusReason: "Moved to follow-up card #OTTR-9 (small findings)",
					},
					rode({ finding: "no id rode", quote: "q4" }),
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "pass",
				blockers: [
					// A carried stillOpen ref's fresh quote lives in the LATER run: the
					// newest copy of an id wins, so the fresh quote reaches the card.
					rode({ id: 1, finding: "rode one carried", quote: "q1 fresh" }),
					rode({ id: 9, finding: "second run rode", quote: "q9" }),
				],
				notes: [],
				durationMs: 1,
			},
		];
		expect(
			smallRodeWorkBlockers(log).map((b) => [b.id, b.finding, b.quote]),
		).toEqual([
			[1, "rode one carried", "q1 fresh"],
			[9, "second run rode", "q9"],
			[undefined, "no id rode", "q4"],
		]);
		expect(smallRodeWorkBlockers([])).toEqual([]);
	});

	test("markSmallFindingsMoved re-stamps rode entries by provenance, clears the flag, and a second pass collects nothing", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					{
						id: 1,
						finding: "rode one",
						quote: "q1",
						consequence: "small",
						status: "overridden",
						statusReason: WORK_CHECK_SMALL_RODE_REASON,
						rode: true,
					},
					{
						id: 2,
						finding: "merged anyway",
						quote: "q2",
						consequence: "small",
						status: "overridden",
						statusReason: "operator merge anyway",
					},
					{
						id: 3,
						finding: "already moved",
						quote: "q3",
						consequence: "small",
						status: "overridden",
						statusReason: "Moved to follow-up card #OTTR-1 (small findings)",
					},
					{
						id: 4,
						finding: "open serious",
						quote: "q4",
						consequence: "security",
					},
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "pass",
				blockers: [],
				notes: [],
				durationMs: 1,
			},
		];
		const patched = markSmallFindingsMoved(log, "OTTR-42");
		// The rode entry re-stamps with the exact moved text and loses the flag, so the
		// moved entries can never be collected again.
		expect(patched[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "rode one",
			quote: "q1",
			consequence: "small",
			status: "overridden",
			statusReason: "Moved to follow-up card #OTTR-42 (small findings)",
			rode: undefined,
		});
		expect(patched[0]?.blockers[1]?.statusReason).toBe("operator merge anyway");
		expect(patched[0]?.blockers[2]?.statusReason).toBe(
			"Moved to follow-up card #OTTR-1 (small findings)",
		);
		expect(patched[0]?.blockers[3]?.status).toBeUndefined();
		// A run without rode entries keeps its reference: copies only.
		expect(patched[1]).toBe(log[1]);
		// A second merge files nothing: the moved entries carry no rode provenance.
		expect(smallRodeWorkBlockers(patched)).toEqual([]);
	});
});

describe("clearRodeWorkBlockers (OTTR-1688 send-back 3)", () => {
	const ridden = (id: number): WorkCheckBlocker => ({
		id,
		finding: `finding ${id}`,
		quote: `quote ${id}`,
		consequence: "small",
		status: "overridden",
		statusReason: WORK_CHECK_SMALL_RODE_REASON,
		rode: true,
	});

	test("strips rode from every entry in every run and leaves the rest untouched", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					ridden(1),
					{
						id: 2,
						finding: "plain override",
						quote: "quote 2",
						consequence: "security",
						status: "overridden",
						statusReason: "operator accepted",
					},
					{ id: 3, finding: "open", quote: "quote 3" },
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "pass",
				blockers: [ridden(4)],
				notes: [],
				durationMs: 1,
			},
		];
		const cleared = clearRodeWorkBlockers(log);
		for (const run of cleared)
			for (const b of run.blockers) expect(b.rode).toBeUndefined();
		// Status, statusReason, finding, and quote stay exactly as they were.
		expect(cleared[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "finding 1",
			quote: "quote 1",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
		});
		expect(cleared[0]?.blockers[1]).toEqual(log[0]?.blockers[1]);
		expect(cleared[0]?.blockers[2]).toEqual(log[0]?.blockers[2]);
		expect(cleared[1]?.blockers[0]?.statusReason).toBe(
			WORK_CHECK_SMALL_RODE_REASON,
		);
	});

	test("copies: a log with nothing rode comes back unchanged and the input is never touched", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [{ id: 1, finding: "f", quote: "q" }],
				notes: [],
				durationMs: 1,
			},
		];
		const before = structuredClone(log);
		const cleared = clearRodeWorkBlockers(log);
		expect(cleared).toEqual(before);
		expect(log).toEqual(before);
	});

	test("a pass-time stamp after a clear re-rides only the current smalls", () => {
		const log: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [
					// An old ride from a pass that is no longer the last: the clear strips
					// it, and the re-stamp must not bring it back (its status holds).
					ridden(1),
					// The previous blocking run's open small: only a fresh stamp rides it.
					{
						id: 2,
						finding: "still open",
						quote: "quote 2",
						consequence: "small",
					},
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "pass",
				blockers: [
					{
						id: 9,
						finding: "middle small",
						quote: "quote 9",
						consequence: "small",
					},
				],
				notes: [],
				durationMs: 1,
			},
			{
				at: 3,
				model: null,
				outcome: "blockers",
				blockers: [
					{
						id: 5,
						finding: "final small",
						quote: "quote 5",
						consequence: "small",
					},
					{
						id: 6,
						finding: "final serious",
						quote: "quote 6",
						consequence: "security",
					},
				],
				notes: [],
				durationMs: 1,
			},
		];
		const restamped = markSmallRodeWorkBlockers(clearRodeWorkBlockers(log));
		// The old ride is gone: its entry keeps its override, without the flag.
		expect(restamped[0]?.blockers[0]).toEqual({
			id: 1,
			finding: "finding 1",
			quote: "quote 1",
			consequence: "small",
			status: "overridden",
			statusReason: WORK_CHECK_SMALL_RODE_REASON,
		});
		// Only the final and previous runs' current smalls carry rode.
		expect(restamped[0]?.blockers[1]?.rode).toBe(true);
		expect(restamped[1]?.blockers[0]?.rode).toBeUndefined();
		expect(restamped[2]?.blockers[0]?.rode).toBe(true);
		expect(restamped[2]?.blockers[1]?.rode).toBeUndefined();
		expect(smallRodeWorkBlockers(restamped).map((b) => b.id)).toEqual([2, 5]);
		// Copies only: the input keeps its old ride.
		expect(log[0]?.blockers[0]?.rode).toBe(true);
	});
});

let seq = 0;
/** Deterministic Task with sane defaults; id/title/ids derive from a counter. */
function task(p: Partial<Task> = {}): Task {
	seq += 1;
	const now = 1_000 + seq;
	return {
		id: `id${String(seq).padStart(5, "0")}`,
		project: "proj",
		title: `task ${seq}`,
		prompt: `prompt ${seq}`,
		proposalSummary: null,
		stage: "todo",
		state: "queued",
		needsReason: null,
		pendingPrompt: null,
		pendingBy: null,
		promptAuthor: "user",
		images: [],
		pendingImages: [],
		shots: [],
		videos: [],
		branch: null,
		base: null,
		mainBase: null,
		retroBatch: null,
		checkRetries: null,
		gateSlotGrantTurn: null,
		mergeBatch: null,
		worktree: null,
		sessionId: null,
		summary: null,
		details: null,
		report: null,
		findingsCheckedAt: null,
		validatedAt: null,
		leadAtDone: false,
		waitsValidation: false,
		productionCheck: null,
		productionCheckState: null,
		research: false,
		steps: "unknown",
		starred: false,
		createdAt: now,
		updatedAt: now,
		revision: p.revision ?? 1,
		queuedAt: now,
		holdUntil: null,
		holdProvider: null,
		holdWindow: null,
		holdAttempts: 0,
		holdSetAt: null,
		holdRole: null,
		resumeAfter: p.resumeAfter ?? null,
		resumeWhenDone: p.resumeWhenDone ?? null,
		holdKind: null,
		doneAt: null,
		cancelledAt: null,
		commits: null,
		releaseVersion: null,
		releaseNotes: null,
		deltaReviews: 0,
		deltaReviewHead: null,
		deltaRetries: 0,
		asked: null,
		model: null,
		keptFiles: [],
		followUpOf: null,
		followUpOfProject: null,
		prNumber: null,
		prUrl: null,
		prHeadSha: null,
		prWatchAt: null,
		ciPrAnsweredKey: null,
		ciPrAnsweredInfo: null,
		pendingFeedback: false,
		sourcePrNumber: null,
		sourcePrUrl: null,
		sourcePrHeadRef: null,
		sourcePrHeadSha: null,
		sourcePrCrossRepo: false,
		sourcePrDependabot: false,
		sourcePrSuperseded: false,
		sourceIssue: null,
		followUpPrNumber: null,
		followUpPrUrl: null,
		pushSha: null,
		pushRetries: 0,
		mergeHead: null,
		topic: null,
		dependsOn: [],
		dependsWhy: null,
		updateIds: [],
		updateMergeHead: null,
		forkMergeHead: null,
		holdHead: null,
		diffFiles: null,
		diffText: null,
		uncommittedFiles: [],
		workCheckLog: [],
		syncGateLog: [],
		workCheckSendbacks: 0,
		workCheckHead: null,
		workCheckReport: null,
		priority: null,
		closeCandidate: null,
		kind: "work",
		gate: null,
		...p,
	};
}

const opts = { maxParallel: 2, hasRules: true };

describe("liveCard", () => {
	test("a non-done, non-cancelled card of the kind is live", () => {
		const live = task({ kind: "interview", stage: "in_progress" });
		expect(liveCard([live], "interview")).toBe(true);
	});

	test("done and cancelled cards of the kind are not live", () => {
		const done = task({ kind: "review", stage: "done", state: "idle" });
		const cancelled = task({ kind: "review", cancelledAt: 5 });
		expect(liveCard([done, cancelled], "review")).toBe(false);
	});

	test("a card of another kind never matches", () => {
		expect(liveCard([task()], "review")).toBe(false);
	});

	test("liveCardOf returns the live card itself, else null", () => {
		const live = task({ id: "p1-3", kind: "interview", stage: "in_progress" });
		const done = task({ id: "p1-1", kind: "interview", stage: "done" });
		expect(liveCardOf([done, live], "interview")).toBe(live);
		expect(liveCardOf([done], "interview")).toBeNull();
	});
});

describe("queueOrder", () => {
	test("orders by queuedAt asc", () => {
		const late = task({ queuedAt: 900 });
		const early = task({ queuedAt: 100 });
		expect(queueOrder([late, early])).toEqual([early, late]);
	});

	test("falls back to createdAt when queuedAt is null", () => {
		const nullLate = task({ queuedAt: null, createdAt: 900 });
		const queued = task({ queuedAt: 500 });
		const nullEarly = task({ queuedAt: null, createdAt: 100 });
		expect(queueOrder([nullLate, queued, nullEarly])).toEqual([
			nullEarly,
			queued,
			nullLate,
		]);
	});

	test("createdAt breaks queuedAt ties", () => {
		const b = task({ queuedAt: 500, createdAt: 200 });
		const a = task({ queuedAt: 500, createdAt: 100 });
		expect(queueOrder([b, a])).toEqual([a, b]);
	});

	test("excludes non-queued and cancelled tasks", () => {
		const queued = task({ queuedAt: 500 });
		const running = task({ state: "running", queuedAt: 100 });
		const cancelled = task({ cancelledAt: 500, queuedAt: 100 });
		expect(queueOrder([running, cancelled, queued])).toEqual([queued]);
	});
});

describe("push hold (OTTR-506)", () => {
	const opts = { maxParallel: 8, hasRules: true };

	test("while main is unpushed the merge slot takes only the rebase retry card", () => {
		// Card b queued first, the rejected card's retry second: queue order alone would
		// start b and pile its merge onto the unpushed main. The hold inverts the order.
		const held = task({ stage: "merging", queuedAt: 100 });
		const retry = task({ stage: "merging", queuedAt: 200, pushRetries: 1 });
		expect(
			pickRunnable([held, retry], { ...opts, mainUnpushed: true }),
		).toEqual([retry]);
		// Once main reached origin, the hold lifts and the queued merge starts.
		expect(pickRunnable([held, retry], opts)).toEqual([held]);
	});

	test("main unpushed with no retry card holds every merge; work still starts", () => {
		// The post-mortem state: the retry budget is spent (the repair card parked at
		// needs_you) or main was left unpushed by hand — no merge may start until the
		// user repairs main, and the hold must not touch non-merge slots.
		const heldA = task({ stage: "merging", queuedAt: 100 });
		const heldB = task({ stage: "merging", queuedAt: 200 });
		const todo = task({ queuedAt: 300 });
		expect(
			pickRunnable([heldA, heldB, todo], { ...opts, mainUnpushed: true }),
		).toEqual([todo]);
		// A card the user replied to still runs: a push failure parked it needs_you with
		// pushRetries 0, and the reply is the only way its merge turn can push main.
		const replied = task({ stage: "merging", queuedAt: 50, pendingBy: "user" });
		expect(
			pickRunnable([replied, heldA, todo], { ...opts, mainUnpushed: true }),
		).toEqual([replied, todo]);
	});

	test("prMode bypasses the unpushed-main hold and picks a queued merge", () => {
		// PR mode never writes local main, so "waiting for main to reach origin" is inert.
		const held = task({ stage: "merging", queuedAt: 100 });
		expect(
			mergeHold([held], held, { mainUnpushed: true, prMode: true }),
		).toBeNull();
		// Without prMode the PUSH_HOLD still applies.
		expect(mergeHold([held], held, { mainUnpushed: true })).toBe(PUSH_HOLD);
		const todo = task({ queuedAt: 300 });
		expect(
			pickRunnable([held, todo], { ...opts, mainUnpushed: true, prMode: true }),
		).toEqual([held, todo]);
	});

	test("a queued merging card re-merges even with an open PR; an idle one never does", () => {
		// OTTR-799: the merge slot gates on the queued state only, never on
		// prNumber — a PR-carrying card queued for a second merge turn (a CI
		// fix, a reply on a closed PR) must not strand in the queue.
		const withPr = task({ stage: "merging", queuedAt: 100, prNumber: 42 });
		const noPr = task({ stage: "merging", queuedAt: 200 });
		expect(pickRunnable([withPr, noPr], { ...opts, prMode: true })).toEqual([
			withPr,
		]);
		// No prMode condition: the rule is the merge slot's alone.
		expect(pickRunnable([withPr], opts)).toEqual([withPr]);
		// An idle PR card is not queued, so it never takes the slot; the
		// queued card behind it still merges.
		const idle = task({
			stage: "merging",
			state: "idle",
			queuedAt: 300,
			prNumber: 42,
		});
		expect(pickRunnable([idle, noPr], { ...opts, prMode: true })).toEqual([
			noPr,
		]);
	});

	test("pushHold: queued merges wait, the retry card and every other stage run", () => {
		const merging = {
			stage: "merging",
			state: "queued",
			pushRetries: 0,
			pendingBy: null,
		} as const;
		expect(pushHold(true, merging)).toBe(PUSH_HOLD);
		expect(pushHold(true, { ...merging, pushRetries: 2 })).toBeNull();
		// A user reply on a card parked needs_you (pushRetries 0) must still run — see
		// the doc comment: without this the hold deadlocks the repair.
		expect(pushHold(true, { ...merging, pendingBy: "user" })).toBeNull();
		expect(pushHold(true, { ...merging, pendingBy: "supervisor" })).toBe(
			PUSH_HOLD,
		);
		expect(pushHold(true, { ...merging, state: "needs_you" })).toBeNull();
		expect(pushHold(true, { ...merging, state: "idle" })).toBeNull();
		expect(
			pushHold(true, {
				stage: "todo",
				state: "queued",
				pushRetries: 0,
				pendingBy: null,
			}),
		).toBeNull();
		expect(pushHold(false, merging)).toBeNull();
	});

	test("mergeHold reports the push hold, behind a review hold", () => {
		const release = task({
			stage: "merging",
			state: "idle",
			releaseVersion: "v1.0.0",
			base: "abc",
		});
		const merge = task({ stage: "merging" });
		expect(mergeHold([release, merge], merge, { mainUnpushed: true })).toBe(
			"waiting for release v1.0.0",
		);
		expect(mergeHold([merge], merge, { mainUnpushed: true })).toBe(PUSH_HOLD);
		// The git fact is the caller's input: without it the hold stays silent.
		expect(mergeHold([merge], merge)).toBeNull();
	});
});

describe("pickRunnable", () => {
	test("a queued card waits until its holdUntil, whatever its queue position", () => {
		const held = task({ stage: "in_progress", queuedAt: 1, holdUntil: 5_000 });
		expect(pickRunnable([held], { ...opts, now: 4_999 })).toEqual([]);
		expect(pickRunnable([held], { ...opts, now: 5_000 })).toEqual([held]);
	});

	test("merge picked before an older queued todo", () => {
		const todo = task({ queuedAt: 100 });
		const merge = task({ stage: "merging", queuedAt: 200 });
		expect(pickRunnable([todo, merge], opts)).toEqual([merge, todo]);
	});

	test("only one merge even with free slots and two merges queued", () => {
		const m1 = task({ stage: "merging", queuedAt: 100 });
		const m2 = task({ stage: "merging", queuedAt: 200 });
		expect(pickRunnable([m1, m2], { ...opts, maxParallel: 8 })).toEqual([m1]);
	});

	test("a null maxParallel picks every queued card", () => {
		const a = task({ queuedAt: 100 });
		const b = task({ queuedAt: 200 });
		const merge = task({ stage: "merging", queuedAt: 300 });
		expect(pickRunnable([a, b, merge], { ...opts, maxParallel: null })).toEqual(
			[merge, a, b],
		);
	});

	test("running merge blocks another merge but not work", () => {
		const runningMerge = task({ stage: "merging", state: "running" });
		const queuedMerge = task({ stage: "merging" });
		const todo = task();
		expect(pickRunnable([runningMerge, queuedMerge, todo], opts)).toEqual([
			todo,
		]);
	});

	test("maxParallel respected with running tasks", () => {
		const r1 = task({ state: "running" });
		const r2 = task({ state: "running" });
		const queued = task();
		expect(pickRunnable([r1, r2, queued], opts)).toEqual([]);
		expect(pickRunnable([r1, queued], opts)).toEqual([queued]);
	});

	test("needs_you tasks do not consume slots", () => {
		const waiting = task({ state: "needs_you" });
		const a = task();
		const b = task();
		expect(pickRunnable([waiting, a, b], opts)).toEqual([a, b]);
	});

	test("a posted PR review card parked at in_progress/idle never starts a turn", () => {
		const pr = task({ kind: "pr_review", stage: "in_progress", state: "idle" });
		expect(pickRunnable([pr], opts)).toEqual([]);
		expect(pickLowPriority([pr], opts)).toBeNull();
	});

	test("todo waits without rules while an in_progress reply still runs", () => {
		const reply = task({ stage: "in_progress", state: "running" });
		const todo = task();
		expect(pickRunnable([reply, todo], { ...opts, hasRules: false })).toEqual(
			[],
		);
		const replyQueued = task({ stage: "in_progress" });
		expect(
			pickRunnable([reply, todo, replyQueued], { ...opts, hasRules: false }),
		).toEqual([replyQueued]);
	});

	test("the interview task starts without rules; a normal todo still waits", () => {
		const interview = task({
			kind: "interview",
			prompt: `${RULES_INTERVIEW_MARKER}demo`,
			queuedAt: 100,
		});
		const todo = task({ queuedAt: 200 });
		expect(
			pickRunnable([interview, todo], { ...opts, hasRules: false }),
		).toEqual([interview]);
		// With rules present both run as usual.
		expect(pickRunnable([interview, todo], opts)).toEqual([interview, todo]);
	});

	test("the project supervisor takes no place of the project's limit", () => {
		const one = { ...opts, maxParallel: 1 };
		const supervisor = task({ kind: "supervisor", stage: "in_progress" });
		const todo = task();
		const busy = task({ state: "running" });
		expect(pickRunnable([busy, supervisor, todo], one)).toEqual([supervisor]);
		const awake = task({ ...supervisor, state: "running" });
		expect(pickRunnable([awake, todo], one)).toEqual([todo]);
	});

	test("a queued trending scout never takes a normal slot, however old", () => {
		const scout = task({ kind: "trending", queuedAt: 1 });
		const todo = task({ queuedAt: 200 });
		expect(pickRunnable([scout, todo], opts)).toEqual([todo]);
		expect(pickRunnable([scout], { ...opts, maxParallel: null })).toEqual([]);
		const reply = task({ kind: "trending", stage: "in_progress" });
		expect(pickRunnable([reply], opts)).toEqual([]);
	});

	test("cancelled tasks ignored entirely", () => {
		const cancelledMerge = task({
			stage: "merging",
			cancelledAt: 500,
			queuedAt: 100,
		});
		const cancelledRunning = task({ state: "running", cancelledAt: 500 });
		const todo = task();
		expect(
			pickRunnable([cancelledMerge, cancelledRunning, todo], opts),
		).toEqual([todo]);
	});

	test("queuedAt ordering with null fallback to createdAt", () => {
		const late = task({ queuedAt: 900 });
		const earlyNull = task({ queuedAt: null, createdAt: 100 });
		const mid = task({ queuedAt: 500 });
		expect(
			pickRunnable([late, earlyNull, mid], { ...opts, maxParallel: 3 }),
		).toEqual([earlyNull, mid, late]);
	});

	test("an open release holds every merge but its findings', in any state", () => {
		const merge = task({ stage: "merging", queuedAt: 100 });
		const todo = task({ queuedAt: 200 });
		for (const state of [
			"queued",
			"preparing",
			"running",
			"needs_you",
			"idle",
		] as const) {
			const release = task({
				stage: state === "idle" ? "merging" : "in_progress",
				state,
				releaseVersion: "v1.0.0",
				base: "abc",
			});
			expect(mergeHold([release, merge], merge)).toBe(
				"waiting for release v1.0.0",
			);
			// Work still starts; only the merge waits.
			expect(
				pickRunnable([release, merge, todo], { ...opts, maxParallel: 3 }),
			).not.toContain(merge);
		}
	});

	test("a published or cancelled release holds no merge", () => {
		const merge = task({ stage: "merging" });
		const done = task({
			stage: "done",
			state: "idle",
			releaseVersion: "v0.9.0",
			base: "abc",
			doneAt: 900,
		});
		const cancelled = task({
			stage: "in_progress",
			state: "running",
			releaseVersion: "v1.1.0",
			cancelledAt: 5,
		});
		expect(pickRunnable([done, cancelled, merge], opts)).toEqual([merge]);
	});

	test("a cancelled review holds no merge, however open it looks", () => {
		const cancelledReview = task({
			kind: "review",
			stage: "in_progress",
			state: "running",
			cancelledAt: 5,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		// The open review above holds `other`; its cancelled twin must not.
		expect(mergeHold([cancelledReview, other], other)).toBeNull();
		expect(pickRunnable([cancelledReview, other], opts)).toEqual([other]);
	});

	test("a review with only a cancelled finding holds no merge", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const finding = task({
			followUpOf: review.id,
			createdAt: 300,
			stage: "merging",
			queuedAt: 600,
			cancelledAt: 700,
		});
		const byHand = task({ createdAt: 300, stage: "merging", queuedAt: 800 });
		expect(mergeHold([review, finding, byHand], byHand)).toBeNull();
	});

	test("an open review holds every merge but its findings'", () => {
		// The Review button's card reviews its frozen base read-only and never merges itself.
		const review = task({
			kind: "review",
			stage: "in_progress",
			state: "running",
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		const finding = task({
			followUpOf: review.id,
			stage: "merging",
			queuedAt: 200,
		});
		expect(mergeHold([review, other, finding], other)).toBe(
			"waiting for the review to finish",
		);
		// The pick runs on the real clock (mergeSlot), so pin one inside the 48 h bound.
		expect(
			pickRunnable([review, other, finding], {
				...opts,
				now: review.createdAt + 60_000,
			}),
		).toEqual([finding]);
	});

	test("an architecture review whose gate never passes frees unrelated merges past the cap (OTTR-1253)", () => {
		// The OTTR-1186 stall: the review sits in_progress (needs_you on a mutation run that
		// cannot pass) while every queued merge waits. Inside the bound the hold still gates;
		// past it the unrelated merge lands (fails before the fix: the hold never expired).
		const review = task({
			kind: "review",
			stage: "in_progress",
			state: "needs_you",
			createdAt: 1_000,
		});
		const waiting = task({ stage: "merging", queuedAt: 2_000 });
		const now = 1_000 + REVIEW_HOLD_MAX_MS;
		expect(mergeHold([review, waiting], waiting, { now: now - 1 })).toBe(
			"waiting for the review to finish",
		);
		expect(mergeHold([review, waiting], waiting, { now })).toBeNull();
		expect(pickRunnable([review, waiting], { ...opts, now })).toEqual([
			waiting,
		]);
	});

	test("a done review's open findings stop holding merges past the cap (OTTR-1253)", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 900,
			doneAt: 1_000,
		});
		const finding = task({ followUpOf: review.id, createdAt: 950 });
		const waiting = task({ stage: "merging", queuedAt: 100 });
		const now = 1_000 + REVIEW_HOLD_MAX_MS;
		expect(mergeHold([review, finding, waiting], waiting)).toBe(
			"waiting for the review's findings to be implemented",
		);
		expect(mergeHold([review, finding, waiting], waiting, { now })).toBeNull();
	});

	test("a done review's finding is not held by another review's running hold (OTTR-1253, OTTR-940 class)", () => {
		// The observed cycle: review R runs a gate whose score needs finding F's fix, and R's
		// running hold kept F from merging. F is the older review's finding, so it must stay
		// schedulable (fails before the fix: "waiting for the review to finish").
		const done = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const finding = task({
			followUpOf: done.id,
			createdAt: 300,
			stage: "merging",
			queuedAt: 600,
		});
		const running = task({
			kind: "review",
			stage: "in_progress",
			state: "running",
			createdAt: 400,
		});
		expect(mergeHold([done, finding, running], finding)).toBeNull();
		expect(pickRunnable([done, finding, running], opts)).toEqual([finding]);
		// The running review still holds work that is nobody's finding (it gates first
		// when it comes first, and a bare mergeHold call never expires its holds).
		const unrelated = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([running, done, finding, unrelated], unrelated)).toBe(
			"waiting for the review to finish",
		);
	});

	test("a finding still waits for an open release past the cap (OTTR-1253 keeps the release hold)", () => {
		const release = task({
			stage: "merging",
			state: "needs_you",
			releaseVersion: "v1.2.0",
			createdAt: 100,
		});
		const done = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 200,
			doneAt: 300,
		});
		const finding = task({
			followUpOf: done.id,
			createdAt: 250,
			stage: "merging",
			queuedAt: 400,
		});
		const now = 100 + REVIEW_HOLD_MAX_MS;
		expect(mergeHold([release, done, finding], finding, { now })).toBe(
			"waiting for release v1.2.0",
		);
	});

	test("reviewHoldsFor names the review, the anchor and the cap of each hold (OTTR-1253)", () => {
		const review = task({
			id: "OTTR-1186",
			kind: "review",
			stage: "in_progress",
			state: "needs_you",
			createdAt: 1_000,
		});
		const release = task({
			id: "OTTR-2",
			stage: "merging",
			state: "needs_you",
			releaseVersion: "v3.0.0",
			createdAt: 2_000,
		});
		const waiting = task({ stage: "merging", queuedAt: 100 });
		const holds = reviewHoldsFor([review, release, waiting], waiting, 3_000);
		const running = holds.find(
			(h) => h.hold === "waiting for the review to finish",
		);
		const rel = holds.find((h) => h.hold === "waiting for release v3.0.0");
		expect((running as ReviewHoldDetail).reviewId).toBe("OTTR-1186");
		expect((running as ReviewHoldDetail).since).toBe(1_000);
		expect((running as ReviewHoldDetail).capAt).toBe(
			1_000 + REVIEW_HOLD_MAX_MS,
		);
		expect((rel as ReviewHoldDetail).reviewId).toBe("OTTR-2");
		expect((rel as ReviewHoldDetail).capAt).toBeNull();
		// Past the cap the running hold is gone; the uncapped release hold stays.
		expect(
			reviewHoldsFor(
				[review, release, waiting],
				waiting,
				1_000 + REVIEW_HOLD_MAX_MS,
			).map((h) => h.hold),
		).toEqual(["waiting for release v3.0.0"]);
		// A card without a finite createdAt never expires (report fixtures).
		const stampless = task({
			id: "OTTR-3",
			kind: "review",
			stage: "in_progress",
			state: "running",
			createdAt: Number.NaN,
		});
		expect(
			reviewHoldsFor(
				[stampless, waiting],
				waiting,
				Number.MAX_SAFE_INTEGER,
			).map((h) => h.hold),
		).toEqual(["waiting for the review to finish"]);
	});

	test("releaseHeldMerges names the queued merges an open release holds", () => {
		const release = task({
			stage: "merging",
			state: "needs_you",
			releaseVersion: "v0.3.0",
			base: "abc",
			doneAt: 900,
		});
		const held = task({ stage: "merging", queuedAt: 100 });
		const finding = task({
			followUpOf: release.id,
			createdAt: 800,
			stage: "merging",
			queuedAt: 200,
		});
		const cancelled = task({
			stage: "merging",
			queuedAt: 300,
			cancelledAt: 400,
		});
		expect(
			releaseHeldMerges([release, held, finding, cancelled], release),
		).toEqual([held]);
	});

	test("releaseHeldMerges holds nothing for a done or cancelled release or a plain review", () => {
		const held = task({ stage: "merging", queuedAt: 100 });
		const done = task({
			stage: "done",
			state: "idle",
			releaseVersion: "v0.3.0",
			doneAt: 500,
		});
		const cancelled = task({
			stage: "merging",
			releaseVersion: "v0.3.0",
			cancelledAt: 10,
		});
		const button = task({ kind: "review", stage: "in_progress" });
		expect(releaseHeldMerges([done, held], done)).toEqual([]);
		expect(releaseHeldMerges([cancelled, held], cancelled)).toEqual([]);
		expect(releaseHeldMerges([button, held], button)).toEqual([]);
	});

	test("findingsSettledAt is the latest finding end, else the review's doneAt", () => {
		const release = task({
			stage: "done",
			state: "idle",
			doneAt: 500,
		});
		const first = task({
			followUpOf: release.id,
			createdAt: 100,
			stage: "done",
			state: "idle",
			doneAt: 100,
		});
		const second = task({
			followUpOf: release.id,
			createdAt: 150,
			stage: "done",
			state: "idle",
			doneAt: 200,
		});
		expect(findingsSettledAt([release, first, second], release)).toBe(200);
		// A cancelled finding settles at its cancelledAt, past every doneAt here.
		const lateCancelled = task({
			followUpOf: release.id,
			createdAt: 150,
			stage: "merging",
			doneAt: 250,
			cancelledAt: 300,
		});
		expect(
			findingsSettledAt([release, first, second, lateCancelled], release),
		).toBe(300);
	});

	test("findingsSettledAt waits for an open finding and falls back to doneAt", () => {
		const release = task({ stage: "merging", doneAt: 400 });
		const open = task({
			followUpOf: release.id,
			createdAt: 100,
			stage: "todo",
			doneAt: 100,
		});
		expect(findingsSettledAt([release, open], release)).toBeNull();
		expect(findingsSettledAt([release], release)).toBe(400);
		expect(
			findingsSettledAt([release], { ...release, doneAt: null }),
		).toBeNull();
	});

	test("a card added by hand during a review is no finding: it waits for the findings", () => {
		// Only create_task's link (followUpOf) makes a finding, not the creation time.
		const review = task({
			kind: "review",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const finding = task({
			followUpOf: review.id,
			createdAt: 300,
			queuedAt: 700,
		});
		const byHand = task({ createdAt: 300, stage: "merging", queuedAt: 600 });
		expect(mergeHold([review, finding, byHand], byHand)).toBe(
			"waiting for the review's findings to be implemented",
		);
		const fixed = {
			...finding,
			stage: "done" as const,
			state: "idle" as const,
			doneAt: 800,
		};
		expect(mergeHold([review, fixed, byHand], byHand)).toBeNull();
	});

	test("a finding merges while the review's other findings are still open", () => {
		const review = task({
			kind: "review",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const open = task({
			followUpOf: review.id,
			createdAt: 300,
			queuedAt: 700,
		});
		const ready = task({
			followUpOf: review.id,
			createdAt: 310,
			stage: "merging",
			queuedAt: 650,
		});
		expect(pickRunnable([review, open, ready], opts)).toEqual([ready, open]);
	});

	test("a review parked while its findings land holds every other merge until it settles", () => {
		// runTurn parks an approved review at merging; settleReviews marks it done after its findings.
		const review = task({
			kind: "review",
			base: "abc",
			stage: "merging",
			state: "idle",
			needsReason: "waiting for the review's findings to be implemented",
		});
		const finding = task({
			followUpOf: review.id,
			stage: "merging",
			queuedAt: 200,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, finding, other], other)).toBe(
			"waiting for the review's findings to be implemented",
		);
		expect(
			pickRunnable([review, finding, other], {
				...opts,
				now: review.createdAt + 60_000,
			}),
		).toEqual([finding]);
		const fixed = {
			...finding,
			stage: "done" as const,
			state: "idle" as const,
		};
		expect(mergeHold([review, fixed, other], other)).not.toBeNull();
		const settled = {
			...review,
			stage: "done" as const,
			needsReason: null,
			doneAt: 900,
		};
		expect(mergeHold([settled, fixed, other], other)).toBeNull();
	});

	test("a done review's backlog lead never holds another merge (OTTR-889)", () => {
		// VELV-122: a settled release review's unverified lead filed as a backlog
		// card parked every later merge of the project forever.
		const review = task({
			kind: "review",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const fixed = task({
			followUpOf: review.id,
			createdAt: 300,
			stage: "done",
			state: "idle",
			doneAt: 600,
		});
		const lead = task({
			followUpOf: review.id,
			createdAt: 310,
			stage: "backlog",
			state: "idle",
			queuedAt: null,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, fixed, lead, other], other)).toBeNull();
		// The parked lead stays parked; the queued merge runs.
		expect(pickRunnable([review, fixed, lead, other], opts)).toEqual([other]);
	});

	test("a done release's promoted lead never holds another merge (OTTR-963)", () => {
		// ALAT and velvarr 2026-11-15: the lead sat in the backlog when the release
		// finished (OTTR-889's exemption), the user promoted it, and findingOpen then
		// counted it again — every other merge of the project parked for hours. The
		// store stamped leadAtDone when the release settled (store.test.ts runs the
		// real write); the flag is the recorded stage at doneAt and survives the
		// promotion and any later re-queue.
		const review = task({
			kind: "review",
			releaseVersion: "v0.4.0",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const lead = task({
			followUpOf: review.id,
			createdAt: 310,
			stage: "in_progress",
			state: "running",
			queuedAt: 700,
			leadAtDone: true,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, lead, other], other)).toBeNull();
		expect(pickRunnable([review, lead, other], opts)).toEqual([other]);
		// The same lead waiting to merge holds nothing either, and a re-queue that
		// rewrote its queuedAt after doneAt changes nothing.
		const ready = {
			...lead,
			stage: "merging" as const,
			state: "queued" as const,
			queuedAt: 900,
		};
		expect(mergeHold([review, ready, other], other)).toBeNull();
	});

	test("the board's card graph keeps leadAtDone, so a promoted lead holds nothing (OTTR-1255 send-back 13)", () => {
		// The board's hold gates read projectGraph rows built from the state
		// frame's CardRef list. The adapter must carry the store's leadAtDone
		// flag verbatim: inventing false re-held every merge behind a promoted
		// lead once its review had finished (OTTR-963's exact incident, through
		// the new path).
		const cref = (p: Partial<CardRef>): CardRef => ({
			id: "x",
			project: "p",
			sessionTitle: "t",
			kind: "work",
			stage: "done",
			state: "idle",
			cancelledAt: null,
			createdAt: 100,
			updatedAt: 200,
			doneAt: null,
			followUpOf: null,
			followUpOfProject: null,
			asked: null,
			dependsOn: [],
			commits: 0,
			releaseVersion: null,
			queuedAt: null,
			leadAtDone: false,
			...p,
		});
		const review = cref({
			id: "R-1",
			kind: "review",
			releaseVersion: "v0.4.0",
			stage: "done",
			doneAt: 500,
		});
		const promoted = cref({
			id: "F-1",
			followUpOf: "R-1",
			followUpOfProject: "p",
			stage: "in_progress",
			state: "running",
			createdAt: 310,
			doneAt: null,
			leadAtDone: true,
		});
		const other = cref({ id: "M-1", stage: "merging" });
		const index = buildCardIndex([review, promoted, other]);
		const graph = projectGraph(index, "p");
		// The flag survives the adapter verbatim.
		expect(graph.find((r) => r.id === "F-1")?.leadAtDone).toBe(true);
		const mergeRow = {
			id: "M-1",
			stage: "merging" as const,
			state: "queued" as const,
			pushRetries: 0,
			pendingBy: null,
		};
		expect(mergeHold(graph, mergeRow)).toBeNull();
		// The negative control: an open finding that was NOT a lead at doneAt
		// still holds the merge, so the flag is read, not merely absent.
		const commitment = cref({
			id: "F-1",
			followUpOf: "R-1",
			followUpOfProject: "p",
			stage: "in_progress",
			state: "running",
			createdAt: 310,
			doneAt: null,
			leadAtDone: false,
		});
		const holding = projectGraph(
			buildCardIndex([review, commitment, other]),
			"p",
		);
		expect(mergeHold(holding, mergeRow)).toBe(
			"waiting for the review's findings to be implemented",
		);
	});

	test("a done release's open non-lead finding still holds other merges (OTTR-963)", () => {
		const review = task({
			kind: "review",
			releaseVersion: "v0.4.0",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		// A commitment when the review finished: no lead flag, and it holds even when
		// a reply re-queued it after doneAt (queuedAt 700 is after doneAt 500).
		const finding = task({
			followUpOf: review.id,
			createdAt: 300,
			stage: "merging",
			queuedAt: 700,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, finding, other], other)).toBe(FINDINGS_HOLD);
		expect(
			pickRunnable([review, finding, other], {
				...opts,
				now: (review.doneAt ?? review.createdAt) + 60_000,
			}),
		).toEqual([finding]);
	});

	test("an older release's finding does not wait for a newer open release's findings (OTTR-940)", () => {
		// velvarr 2026-11-13: every merge parked in a hold cycle. The done release's
		// finding waited for the open release, the open release waited for its own
		// finding, and that finding waited for the done release's findings.
		const older = task({
			kind: "review",
			releaseVersion: "v0.41.0",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const f1 = task({
			followUpOf: older.id,
			createdAt: 300,
			stage: "merging",
			queuedAt: 600,
		});
		const newer = task({
			kind: "review",
			releaseVersion: "v0.42.0",
			base: "def",
			stage: "merging",
			state: "idle",
			needsReason: FINDINGS_HOLD,
			createdAt: 700,
		});
		const f2 = task({
			followUpOf: newer.id,
			createdAt: 800,
			stage: "merging",
			queuedAt: 900,
		});
		// F2 is a finding, so the older review's findings never hold it: the cycle
		// opens and the queue runs. F1 still waits for the open release itself.
		expect(mergeHold([older, f1, newer, f2], f2)).toBeNull();
		expect(mergeHold([older, f1, newer, f2], f1)).toBe(
			"waiting for release v0.42.0",
		);
		expect(pickRunnable([older, f1, newer, f2], opts)).toEqual([f2]);
		// A normal card still waits: for the older review's findings and for the
		// open release.
		const normal = task({ stage: "merging", queuedAt: 650 });
		expect(mergeHold([older, f1, newer, f2, normal], normal)).toBe(
			"waiting for the review's findings to be implemented",
		);
		const f1done = {
			...f1,
			stage: "done" as const,
			state: "idle" as const,
			doneAt: 940,
		};
		expect(mergeHold([older, f1done, newer, f2, normal], normal)).toBe(
			"waiting for release v0.42.0",
		);
		// The queue drains F2, the newer release settles on its findings, and then
		// F1 merges too: every card reaches done.
		const f2done = {
			...f2,
			stage: "done" as const,
			state: "idle" as const,
			doneAt: 950,
		};
		expect(mergeHold([older, f1, newer, f2done], f1)).toBe(
			"waiting for release v0.42.0",
		);
		const newerDone = {
			...newer,
			stage: "done" as const,
			state: "idle" as const,
			needsReason: null,
			doneAt: 960,
		};
		expect(mergeHold([older, f1, newerDone, f2done], f1)).toBeNull();
		expect(pickRunnable([older, f1, newerDone, f2done, normal], opts)).toEqual([
			f1,
		]);
	});

	test("a finding's follow-ups and prerequisites merge with it; a later follow-up does not", () => {
		const review = task({
			kind: "review",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		// Incident 2026-10-12: a finding waited on a card the gate held, and no card could start.
		const prereq = task({ createdAt: 50, stage: "merging", queuedAt: 600 });
		const finding = task({
			followUpOf: review.id,
			createdAt: 300,
			queuedAt: 700,
			dependsOn: [prereq.id],
		});
		const sub = task({
			followUpOf: finding.id,
			createdAt: 400,
			stage: "merging",
			queuedAt: 650,
		});
		const later = task({
			followUpOf: finding.id,
			createdAt: 800,
			stage: "merging",
			queuedAt: 660,
		});
		const all = [review, prereq, finding, sub, later];
		expect(mergeHold(all, prereq)).toBeNull();
		expect(mergeHold(all, sub)).toBeNull();
		expect(mergeHold(all, later)).toBe(
			"waiting for the review's findings to be implemented",
		);
	});

	test("a done review whose findings are done or cancelled holds no merge", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const merged = task({
			followUpOf: review.id,
			createdAt: 300,
			stage: "done",
			state: "idle",
			doneAt: 800,
		});
		const dropped = task({
			followUpOf: review.id,
			createdAt: 400,
			cancelledAt: 900,
		});
		const merge = task({ stage: "merging" });
		expect(pickRunnable([review, merged, dropped, merge], opts)).toEqual([
			merge,
		]);
	});

	test("a cancelled review and its findings hold no merge", () => {
		const review = task({
			kind: "review",
			stage: "in_progress",
			state: "needs_you",
			createdAt: 100,
			cancelledAt: 400,
		});
		const finding = task({ followUpOf: review.id, createdAt: 300 });
		const merge = task({ stage: "merging" });
		expect(pickRunnable([review, finding, merge], opts)).toEqual([
			merge,
			finding,
		]);
	});

	test("todo waits for unfinished dependencies", () => {
		const m1 = task({ queuedAt: 100 });
		const m2 = task({ queuedAt: 200, dependsOn: [m1.id] });
		expect(pickRunnable([m1, m2], opts)).toEqual([m1]);
		const done = { ...m1, stage: "done" as const, state: "idle" as const };
		expect(pickRunnable([done, m2], opts)).toEqual([m2]);
	});

	test("cancelled dependency counts as satisfied", () => {
		const m1 = task({ queuedAt: 100, cancelledAt: 1 });
		const m2 = task({ queuedAt: 200, dependsOn: [m1.id] });
		expect(pickRunnable([m1, m2], opts)).toEqual([m2]);
	});

	test("queued in_progress card waits for unfinished dependencies", () => {
		const depInProgress = task({
			stage: "in_progress",
			state: "queued",
			queuedAt: 100,
		});
		const reply = task({
			stage: "in_progress",
			state: "queued",
			pendingPrompt: "hi",
			queuedAt: 300,
			dependsOn: [depInProgress.id],
		});
		expect(pickRunnable([depInProgress, reply], opts)).toEqual([depInProgress]);
		const done = {
			...depInProgress,
			stage: "done" as const,
			state: "idle" as const,
		};
		expect(pickRunnable([done, reply], opts)).toEqual([reply]);
		const cancelled = { ...depInProgress, cancelledAt: 5 };
		expect(pickRunnable([cancelled, reply], opts)).toEqual([reply]);

		const depMerging = task({ stage: "merging", state: "queued" });
		const reply2 = task({
			stage: "in_progress",
			state: "queued",
			pendingPrompt: "hi",
			dependsOn: [depMerging.id],
		});
		expect(pickRunnable([depMerging, reply2], opts)).toEqual([depMerging]);
	});

	test("a held merging card does not block the merge slot", () => {
		const dep = task({ stage: "in_progress", state: "queued" });
		const held = task({
			stage: "merging",
			state: "queued",
			dependsOn: [dep.id],
		});
		const free = task({ stage: "merging", state: "queued" });
		// held is older (queued earlier) but waits on dep; free takes the merge slot, dep a work slot.
		expect(pickRunnable([dep, held, free], opts)).toEqual([free, dep]);

		const done = { ...dep, stage: "done" as const, state: "idle" as const };
		// held takes the merge slot; free (another merge) still waits — one merge turn at a time.
		expect(pickRunnable([done, held, free], opts)).toEqual([held]);
	});

	test("queued in_progress reply waits for unfinished dependencies", () => {
		const undone = task({ queuedAt: 900 });
		const reply = task({
			stage: "in_progress",
			state: "queued",
			pendingPrompt: "hi",
			dependsOn: [undone.id],
		});
		// hasRules false keeps the undone todo itself unpicked, isolating the reply.
		expect(pickRunnable([undone, reply], { ...opts, hasRules: false })).toEqual(
			[],
		);
		const done = { ...undone, stage: "done" as const, state: "idle" as const };
		expect(pickRunnable([done, reply], { ...opts, hasRules: false })).toEqual([
			reply,
		]);
	});
});

describe("release-first order (OTTR-1677, docs/specs/scheduler-release-first.md)", () => {
	const now = 1_000_000_000;
	const fresh = now - 60_000;

	test("a release card and its open finding beat older plain cards", () => {
		const old1 = task({ queuedAt: fresh - 200 });
		const old2 = task({ queuedAt: fresh - 100 });
		const release = task({
			releaseVersion: "v2.0.0",
			stage: "in_progress",
			queuedAt: fresh,
		});
		const finding = task({
			followUpOf: release.id,
			createdAt: fresh + 10,
			queuedAt: fresh + 10,
		});
		expect(releaseHeldIds([old1, old2, release, finding])).toEqual(
			new Set([release.id, finding.id]),
		);
		expect(
			pickRunnable([old1, old2, release, finding], {
				...opts,
				maxParallel: 2,
				now,
			}),
		).toEqual([release, finding]);
	});

	test("a started card beats an older new card, and a release's finding beats both", () => {
		const fresh1 = task({ queuedAt: fresh - 300 });
		const started = task({ stage: "in_progress", queuedAt: fresh });
		const one = { ...opts, maxParallel: 1, now };
		expect(pickRunnable([fresh1, started], one)).toEqual([started]);
		const release = task({
			releaseVersion: "v2.0.0",
			stage: "in_progress",
			queuedAt: fresh + 5,
		});
		const finding = task({
			followUpOf: release.id,
			createdAt: fresh + 10,
			queuedAt: fresh + 10,
		});
		expect(
			pickRunnable([fresh1, started, release, finding], {
				...one,
				maxParallel: 4,
			}),
		).toEqual([release, finding, started, fresh1]);
	});

	test("a live release's dependency card (a finding's dependsOn) is release-held too", () => {
		const dep = task({ queuedAt: fresh - 300 });
		const plain = task({ queuedAt: fresh - 200 });
		const release = task({
			releaseVersion: "v2.0.0",
			stage: "in_progress",
			queuedAt: fresh,
		});
		const finding = task({
			followUpOf: release.id,
			createdAt: fresh + 10,
			queuedAt: fresh + 10,
			dependsOn: [dep.id],
		});
		expect(releaseHeldIds([dep, plain, release, finding])).toEqual(
			new Set([release.id, finding.id, dep.id]),
		);
		// The finding waits for its dependency (depHold); the dependency runs as
		// release-held work ahead of the plain card, however much older plain is.
		expect(
			pickRunnable([dep, plain, release, finding], {
				...opts,
				maxParallel: 4,
				now,
			}),
		).toEqual([dep, release, plain]);
	});

	test("without an open release the queue keeps queueOrder (OTTR-1677 rule B)", () => {
		const older = task({ queuedAt: fresh });
		const newer = task({ queuedAt: fresh + 10 });
		expect(
			pickRunnable([newer, older], { ...opts, maxParallel: 1, now }),
		).toEqual([older]);
	});

	test("a dependency read that throws for a later card blocks nobody", () => {
		// The picker walks the queue list lazily and stops at the free slots: a
		// later card whose foreign dependency read throws (an unavailable store)
		// never blocks an earlier eligible card (docs/specs/
		// scheduler-release-first.md, OTTR-1677 send-back).
		const plain = task({ queuedAt: fresh });
		const boom = task({ queuedAt: fresh + 10, dependsOn: ["boom"] });
		const picked = pickRunnable([plain, boom], {
			...opts,
			maxParallel: 1,
			now,
			crossDeps: (did: string) => {
				if (did === "boom") throw new Error("the foreign store is unavailable");
				return null;
			},
		});
		expect(picked).toEqual([plain]);
	});

	test("a merge dependency read that throws for a later merge blocks nobody", () => {
		const mergeA = task({ stage: "merging", queuedAt: fresh });
		const mergeB = task({
			stage: "merging",
			queuedAt: fresh + 10,
			dependsOn: ["boom"],
		});
		const picked = pickRunnable([mergeA, mergeB], {
			...opts,
			maxParallel: 1,
			now,
			crossDeps: (did: string) => {
				if (did === "boom") throw new Error("the foreign store is unavailable");
				return null;
			},
		});
		expect(picked).toEqual([mergeA]);
	});

	test("the merge slot: a queued release card beats an older qualified plain merge", () => {
		// The lead finding is qualified (its own release exempts it) but not
		// release-held (a lead never counts as an open finding), so the release
		// preference is the only reason the release card wins.
		const release = task({
			releaseVersion: "v2.0.0",
			stage: "merging",
			queuedAt: 700,
		});
		const lead = task({
			followUpOf: release.id,
			createdAt: 300,
			stage: "merging",
			queuedAt: 600,
			prompt: "Needs validation: rate limiter bug",
		});
		expect(mergeHold([release, lead], lead)).toBeNull();
		expect(releaseHeldIds([release, lead])).toEqual(new Set([release.id]));
		expect(pickRunnable([release, lead], opts)).toEqual([release]);
		// Without a release, the oldest qualified merge wins as today.
		const m1 = task({ stage: "merging", queuedAt: 100 });
		const m2 = task({ stage: "merging", queuedAt: 200 });
		expect(pickRunnable([m1, m2], { ...opts, maxParallel: 8 })).toEqual([m1]);
	});

	test("a cancelled or done release makes nothing release-held", () => {
		const done = task({
			releaseVersion: "v0.9.0",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const doneFinding = task({
			followUpOf: done.id,
			createdAt: 300,
			queuedAt: 300,
		});
		const cancelled = task({
			releaseVersion: "v1.1.0",
			stage: "in_progress",
			createdAt: 200,
			cancelledAt: 250,
		});
		const plain = task({ queuedAt: 400 });
		expect(releaseHeldIds([done, doneFinding, cancelled, plain])).toEqual(
			new Set(),
		);
		// The Review button's card (no releaseVersion) is not release-held either.
		const review = task({
			kind: "review",
			stage: "in_progress",
			state: "running",
		});
		expect(releaseHeldIds([review]).size).toBe(0);
		// Their queued cards run in plain queue order.
		expect(
			pickRunnable([doneFinding, plain], { ...opts, maxParallel: 3, now }),
		).toEqual([doneFinding, plain]);
	});
});

describe("mergeCompanions (OTTR-1758)", () => {
	const batch = { ...opts, now: 1_000, mergeBatch: 10, listed: null };
	const merging = (p: Partial<Task> = {}) => task({ stage: "merging", ...p });

	test("an open dependency, a future holdUntil and a drain keep a card out", () => {
		const lead = merging({ state: "running" });
		const dep = task({ stage: "in_progress", state: "running" });
		const waits = merging({ dependsOn: [dep.id] });
		const held = merging({ holdUntil: 1_001 });
		const tasks = [lead, dep, waits, held];
		expect(mergeCompanions(tasks, lead.id, batch)).toEqual([]);
		const later = { ...batch, now: 1_001 };
		expect(mergeCompanions(tasks, lead.id, later)).toEqual([held]);
		expect(
			mergeCompanions(tasks, lead.id, { ...later, only: lead.id }),
		).toEqual([]);
	});

	test("an open finding of a live release rides before an older lead of it", () => {
		const release = task({
			releaseVersion: "v2.0.0",
			stage: "merging",
			queuedAt: 500,
		});
		const own = { followUpOf: release.id, createdAt: 300 };
		const validated = merging({
			...own,
			queuedAt: 600,
			prompt: "Needs validation: rate limiter bug",
		});
		const finding = merging({ ...own, queuedAt: 700 });
		const lead = merging({ ...own, state: "running" });
		const tasks = [release, validated, finding, lead];
		expect(mergeCompanions(tasks, lead.id, batch)).toEqual([
			finding,
			validated,
		]);
	});

	test("property: the eligible cards in queue order, cut at the limit", async () => {
		// Each field is rarely off, so most cards stay eligible. A review or a release can
		// hold the whole board, so those two are rarer still.
		const mostly = <T>(common: T, rare: readonly T[], weight = 24) =>
			fc.oneof(
				{ weight, arbitrary: fc.constant(common) },
				{ weight: 1, arbitrary: fc.constantFrom(...rare) },
			);
		const row = fc.record({
			stage: mostly<Task["stage"]>("merging", [
				"backlog",
				"todo",
				"in_progress",
				"done",
			]),
			state: mostly<Task["state"]>("queued", ["running", "needs_you", "idle"]),
			queuedAt: fc.option(fc.nat(20), { nil: null }),
			createdAt: fc.nat(20),
			holdUntil: mostly<number | null>(null, [999, 1_000, 1_001]),
			cancelledAt: mostly<number | null>(null, [5]),
			prNumber: mostly<number | null>(null, [7]),
			sourcePrNumber: mostly<number | null>(null, [7]),
			releaseVersion: mostly<string | null>(null, ["v1.0.0"], 80),
			kind: mostly<Task["kind"]>("work", ["review"], 80),
			updateMergeHead: mostly<string | null>(null, ["a"]),
			forkMergeHead: mostly<string | null>(null, ["a"]),
			holdHead: mostly<string | null>(null, ["a"]),
			pushRetries: mostly(0, [1]),
			pendingBy: fc.constantFrom<Task["pendingBy"]>(null, "user", "supervisor"),
			pendingPrompt: fc.constantFrom<string | null>(null, null, ".", "do this"),
			pendingImages: mostly<string[]>([], [["1.png"]]),
			mergeBatch: mostly<Task["mergeBatch"]>(null, [
				[],
				[{ id: "other", base: "a", head: "b" }],
			]),
		});
		await fc.assert(
			fc.property(
				fc.array(row, { maxLength: 12 }),
				fc.nat(11),
				fc.integer({ min: 1, max: 10 }),
				mostly<boolean>(false, [true], 9),
				fc.option(fc.uniqueArray(fc.nat(11)), { nil: null }),
				(rows, leadIndex, mergeBatch, prMode, listed) => {
					const tasks = rows.map((r, i) => task({ ...r, id: `c${i}` }));
					const leadId = `c${leadIndex}`;
					const got = mergeCompanions(tasks, leadId, {
						...opts,
						now: 1_000,
						mergeBatch,
						prMode,
						listed:
							listed?.map((i) => ({ id: `c${i}`, base: "a", head: "b" })) ??
							null,
					});
					// An open release, or a review past the backlog, holds every other merge here:
					// no generated card is a finding, and the clock is far below the cap.
					const boardHeld = tasks.some(
						(t) =>
							t.cancelledAt === null &&
							t.stage !== "done" &&
							(t.releaseVersion !== null ||
								(t.kind === "review" && t.stage !== "backlog")),
					);
					const blocked = (t: Task) =>
						t.id === leadId ||
						listed?.every((i) => t.id !== `c${i}`) ||
						t.stage !== "merging" ||
						t.state !== "queued" ||
						[
							t.cancelledAt,
							t.prNumber,
							t.sourcePrNumber,
							t.releaseVersion,
							t.updateMergeHead,
							t.forkMergeHead,
							t.holdHead,
						].some((v) => v !== null) ||
						t.kind === "review" ||
						t.holdUntil === 1_001 ||
						(t.pendingBy === "user" && t.pendingPrompt === "do this") ||
						t.pendingImages.length > 0 ||
						t.pushRetries === 1 ||
						t.mergeBatch?.length === 1;
					const eligible =
						prMode || boardHeld
							? []
							: queueOrder(tasks).filter((t) => !blocked(t));
					expect(got).toEqual(eligible.slice(0, mergeBatch - 1));
				},
			),
		);
	});
});

describe("pickLowPriority", () => {
	test("returns the oldest queued trending scout while the project has a free slot", () => {
		const newer = task({ kind: "trending", queuedAt: 300 });
		const older = task({ kind: "trending", queuedAt: 100 });
		const todo = task({ queuedAt: 50 });
		expect(pickLowPriority([newer, older, todo], opts)).toBe(older);
		// A reply to a scout requeues it in_progress: still the low-priority slot.
		const reply = task({ kind: "trending", stage: "in_progress" });
		expect(pickLowPriority([reply], opts)).toBe(reply);
		// No scout queued: nothing.
		expect(pickLowPriority([todo], opts)).toBeNull();
	});

	test("returns null when every slot is taken", () => {
		const scout = task({ kind: "trending" });
		const r1 = task({ state: "running" });
		const r2 = task({ state: "preparing" });
		expect(pickLowPriority([r1, r2, scout], opts)).toBeNull();
		expect(pickLowPriority([r1, scout], opts)).toBe(scout);
		// A null maxParallel never runs out of slots.
		expect(
			pickLowPriority([r1, r2, scout], { ...opts, maxParallel: null }),
		).toBe(scout);
	});

	test("skips cancelled, held and non-queued scouts; a drain lets none start", () => {
		const cancelled = task({ kind: "trending", cancelledAt: 500 });
		const idle = task({ kind: "trending", state: "needs_you" });
		const held = task({ kind: "trending", holdUntil: 5_000 });
		expect(
			pickLowPriority([cancelled, idle, held], { ...opts, now: 4_999 }),
		).toBeNull();
		expect(pickLowPriority([held], { ...opts, now: 5_000 })).toBe(held);
		const scout = task({ kind: "trending" });
		expect(pickLowPriority([scout], { ...opts, only: null })).toBeNull();
		expect(pickLowPriority([scout], { ...opts, only: scout.id })).toBe(scout);
	});
});

describe("depHold", () => {
	test("null with empty dependencies", () => {
		const t = task();
		expect(depHold([t], t)).toBe(null);
	});

	test("waiting message names the unfinished dependency", () => {
		const dep = task({ queuedAt: 100 });
		const t = task({ dependsOn: [dep.id] });
		expect(depHold([dep, t], t)).toBe(`waiting for #${dep.id} ${dep.title}`);
	});

	test("done, cancelled, and unknown dependencies count as satisfied", () => {
		const done = task({ stage: "done", state: "idle" });
		const cancelled = task({ cancelledAt: 5 });
		const t = task({ dependsOn: [done.id, cancelled.id, "nope"] });
		expect(depHold([done, cancelled, t], t)).toBe(null);
	});
});

describe("cross-project dependencies (OTTR-708)", () => {
	/** One resolver-side project: a prefix handle and its cards, addressable by id. */
	const side = (
		prefix: string,
		cards: Task[],
		name = prefix.toLowerCase(),
	): DepProject => ({
		name,
		prefix,
		getTask: (id) => cards.find((t) => t.id === id) ?? null,
	});

	test("resolveDep prefers the own project's card whatever the id looks like", () => {
		const own = side("P1", [task({ id: "AD-1", title: "local twin" })]);
		const other = side("AD", [task({ id: "AD-1", title: "foreign twin" })]);
		expect(resolveDep("AD-1", [own, other], own)).toEqual({
			task: own.getTask("AD-1")!,
			project: "p1",
		});
	});

	test("a foreign PREFIX-n id resolves through the id handle", () => {
		const own = side("P1", []);
		const other = side("AD", [task({ id: "AD-5", title: "over there" })]);
		expect(resolveDep("AD-5", [own, other], own)).toEqual({
			task: other.getTask("AD-5")!,
			project: "ad",
		});
	});

	test("an unknown prefix, a shared prefix, and a missing card are misses", () => {
		const own = side("P1", []);
		const other = side("AD", []);
		expect(resolveDep("NOPE-1", [own, other], own)).toEqual({
			why: "project",
			id: "NOPE-1",
			prefix: "NOPE",
		});
		const twin = side("AD", [task({ id: "AD-5" })], "ad2");
		expect(resolveDep("AD-5", [own, other, twin], own)).toEqual({
			why: "ambiguous",
			id: "AD-5",
			prefix: "AD",
			projects: ["ad", "ad2"],
		});
		expect(resolveDep("AD-9", [own, other], own)).toEqual({
			why: "task",
			id: "AD-9",
			project: "ad",
		});
	});

	test("a cross-project dependency holds until the foreign card is done or cancelled", () => {
		const dep = task({ id: "AD-5", title: "over there", stage: "in_progress" });
		const t = task({ dependsOn: ["AD-5"] });
		const own = side("P1", []);
		const other = side("AD", [dep]);
		const crossDeps: DepIndex = (id) => findDep(id, [own, other], own);
		expect(pickRunnable([t], { ...opts, crossDeps })).toEqual([]);
		expect(depHold([t], t, crossDeps)).toBe("waiting for #AD-5 over there");
		// Done or cancelled: satisfied, like a local dependency.
		dep.stage = "done";
		expect(pickRunnable([t], { ...opts, crossDeps })).toEqual([t]);
		dep.stage = "in_progress";
		dep.cancelledAt = 5;
		expect(pickRunnable([t], { ...opts, crossDeps })).toEqual([t]);
	});

	test("an unresolvable foreign id never holds; validation is the settle block's job", () => {
		const t = task({ dependsOn: ["NOPE-5", "AD-404"] });
		const own = side("P1", []);
		const other = side("AD", []);
		const crossDeps: DepIndex = (id) => findDep(id, [own, other], own);
		expect(pickRunnable([t], { ...opts, crossDeps })).toEqual([t]);
	});
});

describe("findingsHold", () => {
	const release = task({
		releaseVersion: "v1.2.3",
		base: "abc",
		stage: "in_progress",
		state: "running",
		createdAt: 100,
	});

	test("a finding the review filed holds the card, merging or not", () => {
		const finding = task({ followUpOf: release.id, createdAt: 150 });
		expect(findingsHold([release, finding], release)).toBe(
			"waiting for the review's findings to be implemented",
		);
		const merging = task({
			followUpOf: release.id,
			createdAt: 150,
			stage: "merging",
			queuedAt: 150,
		});
		expect(findingsHold([release, merging], release)).not.toBeNull();
	});

	test("findings done or cancelled free the card", () => {
		const done = task({
			followUpOf: release.id,
			createdAt: 150,
			stage: "done",
			state: "idle",
			doneAt: 400,
		});
		const dropped = task({
			followUpOf: release.id,
			createdAt: 200,
			cancelledAt: 300,
		});
		expect(findingsHold([release, done, dropped], release)).toBeNull();
	});

	test("a card without the review's link never holds the card", () => {
		// Added by hand mid-review: it waits in merging until the review is done (mergeHold) instead.
		const byHand = task({ createdAt: 150 });
		expect(findingsHold([release, byHand], release)).toBeNull();
	});

	test("a review with no findings is done at once", () => {
		expect(findingsHold([release], release)).toBeNull();
	});
});

describe("the doneAt cutoff is inclusive at the same millisecond (CI 43875479904)", () => {
	test("a validation run filed in the review's done millisecond never holds; a work follow-up does", () => {
		// OTTR-1047's one CI failure, deterministic: the board files a validation
		// run as a followUpOf child of the done review. When the filing lands in
		// the SAME millisecond as the review's done stamp (a fast runner),
		// `createdAt <= doneAt` counts it as a finding. OTTR-1128 changed the rule:
		// a validation run (kind "validation") never holds a merge in any stage, so
		// it cannot hold the queued merge any more. The inclusive cutoff still
		// holds for an untagged work follow-up filed in the same millisecond: it is
		// stage todo, an open finding whose leadAtDone is false (it did not exist
		// when the review landed done, OTTR-963), so a queued merge waits.
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 5_000,
		});
		const validation = task({
			kind: "validation",
			followUpOf: review.id,
			createdAt: 5_000,
		});
		const merge = task({ stage: "merging", state: "queued" });
		expect(mergeHold([review, validation, merge], merge)).toBeNull();
		const work = task({ followUpOf: review.id, createdAt: 5_000 });
		expect(mergeHold([review, work, merge], merge)).toBe(FINDINGS_HOLD);
	});

	test("a lead filed in the same millisecond never holds: backlog is not open", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 5_000,
		});
		const lead = task({
			followUpOf: review.id,
			createdAt: 5_000,
			stage: "backlog",
			state: "idle",
			queuedAt: null,
		});
		const merge = task({ stage: "merging", state: "queued" });
		expect(mergeHold([review, lead, merge], merge)).toBeNull();
	});

	test("a child filed after the done millisecond is no finding at all", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 5_000,
		});
		const validation = task({
			kind: "validation",
			followUpOf: review.id,
			createdAt: 5_001,
		});
		const merge = task({ stage: "merging", state: "queued" });
		expect(mergeHold([review, validation, merge], merge)).toBeNull();
	});
});

describe("OTTR-1128: a lead never runs as a work turn and never holds its review", () => {
	/** The board card form of `t`: no prompt, plus the `lead` mark for a lead. */
	const boardCard = (t: Task, lead: boolean) => {
		const { prompt: _prompt, ...rest } = t;
		return lead ? { ...rest, lead: true as const } : rest;
	};
	const leadsOf = (review: Task) => [
		task({
			prompt: "Needs validation: a todo lead",
			followUpOf: review.id,
			createdAt: 150,
		}),
		task({
			prompt: "Needs validation: an in_progress lead",
			followUpOf: review.id,
			createdAt: 160,
			stage: "in_progress",
			state: "needs_you",
		}),
	];

	test("a release at merging whose only open findings are leads is free to finish", () => {
		const release = task({
			releaseVersion: "v9.9.9",
			stage: "merging",
			state: "idle",
			createdAt: 100,
		});
		const leads = leadsOf(release);
		const merge = task({ stage: "merging", state: "queued" });
		const tasks = [release, ...leads, merge];
		expect(findingsHold(tasks, release)).toBeNull();
		// The unrelated merge still waits for the release to ship, never for the leads.
		expect(mergeHold(tasks, merge)).toBe("waiting for release v9.9.9");
		// The board card form: no prompt, the `lead` mark instead.
		const board = [
			boardCard(release, false),
			...leads.map((l) => boardCard(l, true)),
		];
		expect(findingsHold(board, release)).toBeNull();
		expect(mergeHold([...board, merge], merge)).toBe(
			"waiting for release v9.9.9",
		);
	});

	test("the Review button's review at merging is free once only leads are open", () => {
		const review = task({
			kind: "review",
			stage: "merging",
			state: "idle",
			createdAt: 100,
		});
		const leads = leadsOf(review);
		expect(findingsHold([review, ...leads], review)).toBeNull();
		const board = [
			boardCard(review, false),
			...leads.map((l) => boardCard(l, true)),
		];
		expect(findingsHold(board, review)).toBeNull();
	});

	test("a done review's promoted leads and its validation run never hold a merge", () => {
		// leadAtDone false: the leads were not parked backlog leads at doneAt, so only
		// the OTTR-1128 lead rule frees the merge.
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 5_000,
		});
		const leads = leadsOf(review);
		const validation = task({
			kind: "validation",
			followUpOf: review.id,
			createdAt: 170,
			stage: "in_progress",
		});
		const merge = task({ stage: "merging", state: "queued" });
		expect(mergeHold([review, ...leads, validation, merge], merge)).toBeNull();
		const board = [
			boardCard(review, false),
			...leads.map((l) => boardCard(l, true)),
			boardCard(validation, false),
		];
		expect(mergeHold([...board, merge], merge)).toBeNull();
	});

	test("a non-lead finding in todo still holds (control)", () => {
		const release = task({
			releaseVersion: "v9.9.8",
			stage: "merging",
			state: "idle",
			createdAt: 100,
		});
		const finding = task({
			prompt: "Fix the rate limiter",
			followUpOf: release.id,
			createdAt: 150,
		});
		const tasks = [release, ...leadsOf(release), finding];
		expect(findingsHold(tasks, release)).toBe(FINDINGS_HOLD);
		// The board form of the same finding (no lead mark) holds too.
		expect(
			findingsHold(
				tasks.map((t) => boardCard(t, t !== finding && t !== release)),
				release,
			),
		).toBe(FINDINGS_HOLD);
		// The review's question card is no lead: its hyphenated prefix holds.
		const question = task({
			prompt: `${LEAD_QUESTIONS_PROMPT_PREFIX} x`,
			followUpOf: release.id,
			createdAt: 150,
		});
		expect(findingsHold([release, question], release)).toBe(FINDINGS_HOLD);
	});

	test("pickRunnable never starts a lead that waits for a sandbox", () => {
		const many = { ...opts, maxParallel: 10 };
		const todoLead = task({ prompt: "Needs validation: rate limiter" });
		const startedLead = task({
			prompt: "Needs validation: retry\nBlocker: sandbox run: no network deny",
			stage: "in_progress",
		});
		expect(pickRunnable([todoLead, startedLead], many)).toEqual([]);
		const validated = task({
			prompt: "Needs validation: proven",
			validatedAt: 5,
		});
		const deployment = task({
			prompt:
				"Needs validation: proxy\nBlocker: deployment fact: Does a trusted proxy set X-Forwarded-For?",
		});
		const normal = task();
		expect(
			pickRunnable(
				[todoLead, startedLead, validated, deployment, normal],
				many,
			),
		).toEqual([validated, deployment, normal]);
	});

	test("leadValidationHold names the review for a queued sandbox lead only", () => {
		const lead = task({
			prompt: "Needs validation: retry\nBlocker: sandbox run: no network deny",
			followUpOf: "id00001",
		});
		expect(leadValidationHold(lead)).toBe(
			"Waits for a validation run of review id00001; a work turn has no sandbox_run.",
		);
		// Without a linked review the wait names no id (the routing tick parks the
		// lead with LEAD_NO_REVIEW_REASON on the next pass).
		expect(leadValidationHold({ ...lead, followUpOf: null })).toBe(
			"Waits for a validation run; a work turn has no sandbox_run.",
		);
		// A wire row (TaskCard) ships no prompt: the taskView stamp decides instead.
		expect(
			leadValidationHold({ ...lead, prompt: undefined, sandboxLead: true }),
		).toBe(
			"Waits for a validation run of review id00001; a work turn has no sandbox_run.",
		);
		// A wire row of a deployment-fact lead carries no stamp and shows no hold.
		expect(
			leadValidationHold({
				prompt: undefined,
				validatedAt: null,
				followUpOf: "id00001",
				stage: "todo",
				state: "queued",
				cancelledAt: null,
			}),
		).toBeNull();
		// The designed states stay quiet.
		expect(leadValidationHold({ ...lead, stage: "backlog" })).toBeNull();
		expect(leadValidationHold({ ...lead, validatedAt: 5 })).toBeNull();
		expect(leadValidationHold({ ...lead, cancelledAt: 9 })).toBeNull();
		expect(
			leadValidationHold(
				task({
					prompt:
						"Needs validation: proxy\nBlocker: deployment fact: Does a trusted proxy set X-Forwarded-For?",
					followUpOf: "id00001",
				}),
			),
		).toBeNull();
		expect(leadValidationHold(task())).toBeNull();
	});

	test("leadValidationStartRefusal mirrors the start's gates on both sides", () => {
		const lead = task({
			prompt: "Needs validation: parked\nBlocker: sandbox run: sx",
			followUpOf: "id00001",
		});
		expect(leadValidationStartRefusal(lead, "id00001")).toBeNull();
		expect(leadValidationStartRefusal(lead, "other")).toBe("mismatch");
		expect(
			leadValidationStartRefusal({ ...lead, cancelledAt: 1 }, "id00001"),
		).toBe("unknown");
		// A store row without the lead tag, and a deployment-fact lead, are no batch.
		expect(
			leadValidationStartRefusal({ ...lead, prompt: "plain work" }, "id00001"),
		).toBe("not-lead");
		expect(
			leadValidationStartRefusal(
				task({
					prompt:
						"Needs validation: proxy\nBlocker: deployment fact: Which proxy?",
					followUpOf: "id00001",
				}),
				"id00001",
			),
		).toBe("not-lead");
		// A wire row carries the stamp instead of the prompt.
		expect(
			leadValidationStartRefusal(
				{ ...lead, prompt: undefined, sandboxLead: true },
				"id00001",
			),
		).toBeNull();
		// The state gates: a steer's queued reply, a started lead, a backlog lead.
		expect(
			leadValidationStartRefusal(
				{ ...lead, pendingPrompt: "steer" },
				"id00001",
			),
		).toBe("state");
		expect(
			leadValidationStartRefusal({ ...lead, worktree: "/w" }, "id00001"),
		).toBe("state");
		expect(
			leadValidationStartRefusal({ ...lead, stage: "backlog" }, "id00001"),
		).toBe("state");
		expect(
			leadValidationStartRefusal({ ...lead, state: "idle" }, "id00001"),
		).toBe("state");
	});

	test("marked leads refuse the legacy park path in store and wire rows", () => {
		const lead = task({
			prompt: "Needs validation: marked lead\nBlocker: sandbox run: control",
			followUpOf: "review",
			waitsValidation: true,
		});
		for (const row of [
			lead,
			{ ...lead, prompt: undefined, sandboxLead: true as const },
		])
			expect(leadValidationStartRefusal(row, "review")).toBe("state");
	});

	test("validatableReview: a done review, or one idle at merging", () => {
		const review = (p: Partial<Task>) =>
			validatableReview(task({ kind: "review", ...p }));
		expect(review({ stage: "done", state: "idle" })).toBe(true);
		expect(review({ stage: "merging", state: "idle" })).toBe(true);
		expect(
			validatableReview(
				task({ releaseVersion: "v1.0.0", stage: "merging", state: "idle" }),
			),
		).toBe(true);
		expect(review({ stage: "merging", state: "queued" })).toBe(false);
		expect(review({ stage: "merging", state: "running" })).toBe(false);
		expect(review({ stage: "in_progress", state: "idle" })).toBe(false);
		expect(review({ stage: "done", state: "idle", cancelledAt: 9 })).toBe(
			false,
		);
		expect(validatableReview(task({ stage: "done", state: "idle" }))).toBe(
			false,
		);
	});
});

describe("reviewBlocked", () => {
	test("one review at a time: an open review or release blocks a new one", () => {
		const review = task({
			kind: "review",
			stage: "in_progress",
			state: "running",
		});
		expect(reviewBlocked([review])).toBe("A review is already in progress.");
		const release = task({
			releaseVersion: "v1.0.0",
			stage: "merging",
			state: "idle",
		});
		expect(reviewBlocked([release])).toBe("A release is already in progress.");
	});

	test("a review blocks until its findings are done, parked or finished earlier", () => {
		const parked = task({
			kind: "review",
			stage: "merging",
			state: "idle",
			createdAt: 100,
		});
		expect(reviewBlocked([parked])).toBe(
			"The last review's findings are not done yet.",
		);
		// A review that finished before reviews parked: done, with a finding still open.
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const finding = task({ followUpOf: review.id, createdAt: 300 });
		expect(reviewBlocked([review, finding])).toBe(
			"The last review's findings are not done yet.",
		);
		// The chip links to the review card, not the finding, while findings keep it open.
		expect(blockingReview([review, finding])?.id).toBe(review.id);
		const fixed = {
			...finding,
			stage: "done" as const,
			state: "idle" as const,
		};
		expect(reviewBlocked([review, fixed])).toBeNull();
	});

	test("cancelled reviews and plain cards never block", () => {
		const cancelled = task({
			kind: "review",
			cancelledAt: 5,
		});
		expect(reviewBlocked([cancelled, task()])).toBeNull();
	});
});

describe("lastReviewBase", () => {
	test("the frozen base of the newest finished review, release or not", () => {
		const old = task({
			releaseVersion: "v1.0.0",
			base: "aaa",
			stage: "done",
			state: "idle",
			doneAt: 100,
		});
		const review = task({
			kind: "review",
			base: "bbb",
			stage: "done",
			state: "idle",
			doneAt: 300,
		});
		const open = task({
			releaseVersion: "v1.1.0",
			base: "ccc",
			stage: "merging",
			state: "idle",
		});
		const cancelled = task({
			kind: "review",
			base: "ddd",
			stage: "done",
			doneAt: 400,
			cancelledAt: 400,
		});
		const work = task({
			base: "eee",
			stage: "done",
			state: "idle",
			doneAt: 500,
		});
		expect(lastReviewBase([old, review, open, cancelled, work])).toBe("bbb");
		expect(lastReviewBase([work])).toBeNull();
	});
});

describe("lastFullReviewBase", () => {
	test("a done release does not move the base, a done full review does", () => {
		const review = task({
			kind: "review",
			base: "aaa",
			stage: "done",
			state: "idle",
			doneAt: 100,
		});
		const release = task({
			releaseVersion: "v1.0.0",
			base: "bbb",
			stage: "done",
			state: "idle",
			doneAt: 300,
		});
		// The release ran after the full review, but only a full review resets the counter.
		expect(lastFullReviewBase([review, release])).toBe("aaa");
		const laterReview = task({
			kind: "review",
			base: "ccc",
			stage: "done",
			state: "idle",
			doneAt: 500,
		});
		expect(lastFullReviewBase([review, release, laterReview])).toBe("ccc");
		const open = task({
			releaseVersion: "v1.1.0",
			base: "ddd",
			stage: "merging",
			state: "idle",
		});
		const cancelled = task({
			kind: "review",
			base: "eee",
			stage: "done",
			doneAt: 600,
			cancelledAt: 600,
		});
		const work = task({
			base: "fff",
			stage: "done",
			state: "idle",
			doneAt: 700,
		});
		// Open, cancelled and work cards do not move it either.
		expect(lastFullReviewBase([review, release, open, cancelled, work])).toBe(
			"aaa",
		);
		expect(lastFullReviewBase([work])).toBeNull();
	});
});

describe("archReviewView", () => {
	test("a done full review names its base and card; a later release leaves both in place", () => {
		const review = task({
			kind: "review",
			base: "aaa",
			stage: "done",
			state: "idle",
			doneAt: 100,
		});
		// The delta stub returns the anchor the real archReviewDelta would: the base it was
		// given, so the view reads the same commit the count starts from.
		const delta = (anchor: string) => ({
			delta: 12,
			reviewed: anchor !== "",
			anchor,
		});
		expect(
			archReviewView(lastFullReview([review]), delta("aaa"), 30, null),
		).toEqual({
			delta: 12,
			reviewed: true,
			base: "aaa",
			reviewCardId: review.id,
			cap: 30,
			due: false,
			running: false,
			runningCardId: null,
		});
		// The release ran after the full review, so it froze a newer base — but only a full
		// review resets the counter: base and card id still name the full review.
		const release = task({
			kind: "review",
			releaseVersion: "v1.0.0",
			base: "bbb",
			stage: "done",
			state: "idle",
			doneAt: 300,
		});
		const view = archReviewView(
			lastFullReview([review, release]),
			delta("aaa"),
			30,
			null,
		);
		expect(view.base).toBe("aaa");
		expect(view.reviewCardId).toBe(review.id);
	});

	test("a newer baseline docs commit moves the base and drops the card id", () => {
		const review = task({
			kind: "review",
			base: "aaa",
			stage: "done",
			state: "idle",
			doneAt: 100,
		});
		// archReviewDelta anchors on the newer docs(arch-review): commit: no card set that base.
		expect(
			archReviewView(
				lastFullReview([review]),
				{ delta: 1, reviewed: true, anchor: "zzz" },
				30,
				null,
			),
		).toEqual({
			delta: 1,
			reviewed: true,
			base: "zzz",
			reviewCardId: null,
			cap: 30,
			due: false,
			running: false,
			runningCardId: null,
		});
	});

	test("no full review yet: the base is null and the whole history counts", () => {
		expect(
			archReviewView(
				lastFullReview([]),
				{ delta: 9, reviewed: false, anchor: "" },
				30,
				null,
			),
		).toEqual({
			delta: 9,
			reviewed: false,
			base: null,
			reviewCardId: null,
			cap: 30,
			// An un-reviewed project is always due, whatever its history size.
			due: true,
			running: false,
			runningCardId: null,
		});
	});
});

describe("arch-review changed-line coverage", () => {
	test("a work card whose prompt contains the marker text is not live as an interview", () => {
		const t = task({ prompt: `stuff ${RULES_INTERVIEW_MARKER} later` });
		expect(liveCard([t], "interview")).toBe(false);
	});
	test("a cancelled architecture review holds nothing", () => {
		const review = task({
			kind: "review",
			stage: "in_progress",
			cancelledAt: 5,
		});
		const merge = task({ stage: "merging", queuedAt: 200 });
		expect(mergeHold([review, merge], merge)).toBeNull();
	});
	test("a finding exactly at the review's doneAt holds; one ms later does not", () => {
		const review = task({
			kind: "review",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const merge = task({ stage: "merging", queuedAt: 200 });
		const edge = task({
			createdAt: 500,
			followUpOf: review.id,
			stage: "in_progress",
		});
		expect(mergeHold([review, merge, edge], merge)).toBe(
			"waiting for the review's findings to be implemented",
		);
		const later = task({
			createdAt: 501,
			followUpOf: review.id,
			stage: "in_progress",
		});
		expect(mergeHold([review, merge, later], merge)).toBeNull();
	});
	test("a merging dependency still blocks, and depHold lists deps in dependsOn order", () => {
		const depA = task({ createdAt: 10, stage: "merging" });
		const depB = task({ createdAt: 20, stage: "in_progress" });
		const t = task({ dependsOn: [depA.id, depB.id] });
		expect(waitingOn([depA, depB], t)).toEqual([depA, depB]);
		expect(depHold([depA, depB], t)).toBe(
			`waiting for #${depA.id} ${depA.title}, #${depB.id} ${depB.title}`,
		);
		const reversed = task({ dependsOn: [depB.id, depA.id] });
		expect(waitingOn([depA, depB], reversed)).toEqual([depB, depA]);
	});
	// releaseHold's time-window test was dropped: main removed the function; its replacement
	// releaseBlocked (release.ts) is covered by release.test.ts's guard-edge tests.
});

describe("isRetro", () => {
	test("a retro-kind card is a retro", () => {
		expect(isRetro(task({ kind: "retro" }))).toBe(true);
	});
	test("a work card is not a retro", () => {
		expect(isRetro(task())).toBe(false);
	});
});

describe("markers no longer grant privileges (kind is trusted)", () => {
	test("marker prompts on kind-work cards are not retro, review, or interview", () => {
		const retro = task({ prompt: `Retro of task 1\n...` });
		const review = task({ prompt: `${ARCH_REVIEW_MARKER}x`, base: "abc" });
		const interview = task({ prompt: `${RULES_INTERVIEW_MARKER} rules` });
		expect(isRetro(retro)).toBe(false);
		expect(isReview(review)).toBe(false);
		expect(isReview(interview)).toBe(false);
		const tasks = [retro, review, interview];
		expect(liveCard(tasks, "retro")).toBe(false);
		expect(liveCard(tasks, "interview")).toBe(false);
		expect(liveCard(tasks, "review")).toBe(false);
	});

	test("a kind-work interview-prompt card gets no interview exemption in pickRunnable", () => {
		const marked = task({
			prompt: `${RULES_INTERVIEW_MARKER}demo`,
			queuedAt: 100,
		});
		const todo = task({ queuedAt: 200 });
		expect(pickRunnable([marked, todo], { ...opts, hasRules: false })).toEqual(
			[],
		);
	});
});

describe("reviewFindings stops at retro cards", () => {
	test("a retro follow-up of a finding is not a finding and does not hold the review", () => {
		const review = task({
			kind: "review",
			stage: "done",
			doneAt: 100,
		});
		const finding = task({
			createdAt: 50,
			followUpOf: review.id,
			stage: "done",
		});
		const retro = task({
			kind: "retro",
			createdAt: 60,
			followUpOf: finding.id,
			prompt: `Retro of ${finding.title}\n...`,
		});
		const retroChild = task({ createdAt: 61, followUpOf: retro.id });
		expect(
			reviewFindings([review, finding, retro, retroChild], review),
		).toEqual([finding]);
		expect(
			findingsHold([review, finding, retro, retroChild], review),
		).toBeNull();
	});
	test("a retro follow-up of the review itself is not a finding", () => {
		const review = task({
			kind: "review",
			stage: "done",
			doneAt: 100,
		});
		const retro = task({
			kind: "retro",
			createdAt: 50,
			followUpOf: review.id,
			prompt: `Retro of x\n...`,
		});
		expect(reviewFindings([review, retro], review)).toEqual([]);
	});
});

describe("review check policy", () => {
	const f = (
		prompt: string,
		rank: number | null = null,
		security: "critical" | "high" | null = null,
	) => ({ prompt, model: null, rank, security });

	describe("selectFindings", () => {
		test("takes the cap best-ranked findings", () => {
			const picked = selectFindings(
				[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((r) => f(`p${r}`, r)),
			);
			expect(picked.map((x) => x.rank)).toEqual([
				1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
			]);
		});

		test("a confirmed security finding goes through beyond the cap", () => {
			const recorded = [
				...Array.from({ length: 12 }, (_, i) => f(`p${i + 1}`, i + 1)),
				f("sec", 13, "high"),
				f("sec2", 14, "critical"),
				f("low-sec", 15, null),
			];
			const picked = selectFindings(recorded);
			expect(picked).toHaveLength(12);
			expect(picked.at(-2)).toMatchObject({ prompt: "sec" });
			expect(picked.at(-1)).toMatchObject({ prompt: "sec2" });
			expect(picked.map((x) => x.prompt)).not.toContain("low-sec");
		});

		test("a finding without a rank sorts last and a short list passes whole", () => {
			const picked = selectFindings([f("b", 2), f("none"), f("a", 1)]);
			expect(picked.map((x) => x.prompt)).toEqual(["a", "b", "none"]);
			expect(selectFindings([f("only", 1)])).toHaveLength(1);
		});

		test("ties keep the record order and an empty list stays empty", () => {
			const tied = [f("x", 1), f("y", 1)];
			expect(selectFindings(tied).map((x) => x.prompt)).toEqual(["x", "y"]);
			expect(selectFindings([])).toEqual([]);
		});
	});

	test("checkRoleFor keeps today's roles for Claude and GPT runs on today's board", () => {
		// Today's setup: critic = an OpenAI model, adversary = an Anthropic model.
		const roles = {
			critic: "openai/gpt-6",
			adversary: "anthropic/claude-opus-5-5",
		};
		// Claude through another provider is still Anthropic: the critic role checks it.
		expect(checkRoleFor(null, roles, "anthropic/claude-opus-5-5")).toBe(
			"critic",
		);
		expect(checkRoleFor(null, roles, "github-copilot/claude-sonnet-4-5")).toBe(
			"critic",
		);
		expect(
			checkRoleFor(null, roles, "openrouter/anthropic/claude-opus-4-1"),
		).toBe("critic");
		expect(
			checkRoleFor(null, roles, "bedrock/us.anthropic.claude-sonnet-4-5"),
		).toBe("critic");
		// A GPT run gets the Anthropic adversary.
		expect(checkRoleFor(null, roles, "openai/gpt-6.1")).toBe("adversary");
		expect(checkRoleFor(null, roles, "openai-codex/gpt-5.6-luna")).toBe(
			"adversary",
		);
		// A third vendor gets the OpenAI critic: a real second vendor's opinion, the
		// routing this change introduces (the old rule sent it to the adversary too).
		expect(checkRoleFor(null, roles, "zai/glm-5.3-flash")).toBe("critic");
		// An unknown or unset work model: the OpenAI critic differs from its unknown vendor.
		expect(checkRoleFor(null, roles, "fake/default-model")).toBe("critic");
		expect(checkRoleFor(null, roles, null)).toBe("critic");
	});

	test("checkRoleFor routes an only-Chinese board across vendors with no setting", () => {
		const roles = {
			adversary: "zai/glm-5.3-flash",
			critic: "qwen/qwen-max",
		};
		expect(checkRoleFor(null, roles, "zai/glm-5.3-flash")).toBe("critic");
		expect(checkRoleFor(null, roles, "qwen/qwen-max")).toBe("adversary");
	});

	test("a user rule routes the vendor to its role, else the fallback applies", () => {
		const roles = {
			critic: "openai/gpt-6",
			adversary: "anthropic/claude-opus-5-5",
			reviewer: "moonshot/kimi-k2",
		};
		const settings = {
			rules: [{ vendor: "zai", role: "reviewer" }],
			fallback: "",
		};
		expect(checkRoleFor(settings, roles, "zai/glm-5.3-flash")).toBe("reviewer");
		expect(checkRoutingNote(settings, roles, "zai/glm-5.3-flash")).toBeNull();
		// The first matching rule wins; later duplicates never run.
		const dup = {
			rules: [
				{ vendor: "zai", role: "reviewer" },
				{ vendor: "zai", role: "critic" },
			],
			fallback: "",
		};
		expect(checkRoleFor(dup, roles, "zai/glm-5.3-flash")).toBe("reviewer");
		// A model no rule names takes a configured fallback role.
		const fb = {
			rules: [{ vendor: "zai", role: "reviewer" }],
			fallback: "reviewer",
		};
		expect(checkRoleFor(fb, roles, "anthropic/claude-opus-5-5")).toBe(
			"reviewer",
		);
		expect(checkRoutingNote(fb, roles, "anthropic/claude-opus-5-5")).toBeNull();
		// An empty fallback and no match: the default rule, with no note.
		expect(checkRoleFor(settings, roles, "anthropic/claude-opus-5-5")).toBe(
			"critic",
		);
		expect(checkRoutingNote(settings, roles, "anthropic/claude-opus-5-5")).toBe(
			null,
		);
	});

	test("a rule or fallback to a missing role falls back to the default rule and logs one line", () => {
		const roles = {
			critic: "openai/gpt-6",
			adversary: "anthropic/claude-opus-5-5",
		};
		const settings = {
			rules: [{ vendor: "zai", role: "reviewer" }],
			fallback: "",
		};
		expect(checkRoleFor(settings, roles, "zai/glm-5.3-flash")).toBe("critic");
		expect(checkRoutingNote(settings, roles, "zai/glm-5.3-flash")).toBe(
			"check routing: rule zai -> reviewer names no configured role, using the default rule",
		);
		// The same for a nonempty fallback whose role has no configured model.
		const fb = { rules: [], fallback: "reviewer" };
		expect(checkRoleFor(fb, roles, "anthropic/claude-opus-5-5")).toBe("critic");
		expect(checkRoutingNote(fb, roles, "anthropic/claude-opus-5-5")).toBe(
			"check routing: fallback reviewer names no configured role, using the default rule",
		);
		// hasOwn, not a bare member read: a rule naming an inherited member
		// ("constructor") stays an unconfigured role — default rule + note.
		const trap = {
			rules: [{ vendor: "zai", role: "constructor" }],
			fallback: "",
		};
		expect(checkRoleFor(trap, roles, "zai/glm-5.3-flash")).toBe("critic");
		expect(checkRoutingNote(trap, roles, "zai/glm-5.3-flash")).toBe(
			"check routing: rule zai -> constructor names no configured role, using the default rule",
		);
	});

	test("the unknown vendor rule matches a model with no known vendor", () => {
		const roles = {
			critic: "openai/gpt-6",
			adversary: "anthropic/claude-opus-5-5",
		};
		const settings = {
			rules: [{ vendor: "unknown", role: "adversary" }],
			fallback: "critic",
		};
		expect(checkRoleFor(settings, roles, "fake/default-model")).toBe(
			"adversary",
		);
		expect(checkRoleFor(settings, roles, null)).toBe("adversary");
		// A known vendor never matches the unknown rule: the fallback applies.
		expect(checkRoleFor(settings, roles, "zai/glm-5.3-flash")).toBe("critic");
	});

	test("modelVendor reads the vendor from the model id after the provider prefix", () => {
		expect(modelVendor("anthropic/claude-opus-5-5")).toBe("anthropic");
		expect(modelVendor("github-copilot/claude-x")).toBe("anthropic");
		expect(modelVendor("openrouter/anthropic/claude-x")).toBe("anthropic");
		// Bedrock's dotted qualifiers and region prefixes do not hide the vendor.
		expect(modelVendor("bedrock/us.anthropic.claude-sonnet-4-5")).toBe(
			"anthropic",
		);
		expect(modelVendor("openai/gpt-6.1")).toBe("openai");
		expect(modelVendor("azure/o4-mini")).toBe("openai");
		expect(modelVendor("google/gemini-3-pro")).toBe("google");
		expect(modelVendor("zai/glm-5.3-flash")).toBe("zai");
		// The thinking suffix is ignored; the vendor path counts.
		expect(modelVendor("zai/glm-5.3-flash:high")).toBe("zai");
		expect(modelVendor("moonshotai/kimi-k2")).toBe("moonshot");
		expect(modelVendor("mistral/mistral-large-2")).toBe("mistral");
		expect(modelVendor("openrouter/qwen/qwen-2.5-72b-instruct")).toBe("qwen");
		expect(modelVendor("amazon/nova-2")).toBe("amazon");
		// No known token: unknown vendor, never a bare Object.prototype member read.
		expect(modelVendor("fake/default-model")).toBeNull();
		expect(modelVendor("provider/constructor")).toBeNull();
		expect(modelVendor("provider/")).toBeNull();
	});

	test("checkModelWarning flags a check on the checked run's own model or vendor", () => {
		// Same model: the thinking level apart at most.
		expect(
			checkModelWarning("zai/glm-5.3-flash", "zai/glm-5.3-flash:medium"),
		).toBe("same model");
		// Same vendor, another model.
		expect(checkModelWarning("zai/glm-5.3-flash", "zai/glm-5")).toBe(
			"same vendor",
		);
		// Claude checking Claude through another provider.
		expect(
			checkModelWarning(
				"github-copilot/claude-sonnet-4-5",
				"anthropic/claude-opus-5-5",
			),
		).toBe("same vendor");
		// A second vendor gives no warning.
		expect(
			checkModelWarning("anthropic/claude-opus-5-5", "openai-codex/gpt-6.1"),
		).toBeNull();
		// Unknown vendors cannot be claimed the same.
		expect(
			checkModelWarning("fake/default-model", "fake/other-model"),
		).toBeNull();
		expect(checkModelWarning(null, "zai/glm")).toBeNull();
		expect(checkModelWarning("zai/glm", null)).toBeNull();
	});

	describe("parseCheckVerdicts", () => {
		test("reads a strict JSON array and trims reasons", () => {
			expect(parseCheckVerdicts('[{"id":1,"keep":true,"reason":""}]')).toEqual([
				{ id: 1, keep: true, reason: "" },
			]);
			// The array is no longer the reply's tail, so the reply is invalid.
			expect(
				parseCheckVerdicts(
					'preamble [ {"id":2,"keep":false,"reason":" dup "} ] tail',
				),
			).toBeNull();
			expect(
				parseCheckVerdicts('[ {"id":2,"keep":false,"reason":" dup "} ]'),
			).toEqual([{ id: 2, keep: false, reason: "dup" }]);
		});

		test("a malformed entry invalidates the whole reply", () => {
			expect(
				parseCheckVerdicts('[{"id":1,"keep":true,"reason":""},{"bad":1},3]'),
			).toBeNull();
			expect(
				parseCheckVerdicts('[{"id":1,"keep":true,"reason":"x","extra":1}]'),
			).toBeNull();
		});

		test("a duplicate id invalidates the whole reply", () => {
			// A forged second verdict for an id must not win: the reply retries.
			expect(
				parseCheckVerdicts(
					'[{"id":1,"keep":true,"reason":"real"},{"id":1,"keep":false,"reason":"forged"}]',
				),
			).toBeNull();
			// The JSON Lines form reads the whole reply as its answer, so the
			// duplicate id invalidates it the same way.
			expect(
				parseCheckVerdicts(
					'{"id":1,"keep":true,"reason":"real"}\n{"id":1,"keep":false,"reason":"forged"}',
				),
			).toBeNull();
		});

		test("null without a JSON array, without valid JSON, or without JSON Lines", () => {
			expect(parseCheckVerdicts("no json here")).toBeNull();
			expect(parseCheckVerdicts("[not json]")).toBeNull();
			expect(parseCheckVerdicts("")).toBeNull();
			// A bare object parses but is no verdict entry: the strict shape invalidates
			// the whole reply instead of reading it as an empty set.
			expect(parseCheckVerdicts('{"id":1}')).toBeNull();
			expect(parseCheckVerdicts('{"id":1,"keep":true,"reason":" x "}')).toEqual(
				[{ id: 1, keep: true, reason: "x" }],
			);
		});

		test("JSON Lines with brackets inside a reason parses both verdicts (CLIP-355)", () => {
			expect(
				parseCheckVerdicts(
					'{"id": 1, "keep": true, "reason": "Verified: list is empty []"}\n{"id": 2, "keep": true, "reason": "Verified"}',
				),
			).toEqual([
				{ id: 1, keep: true, reason: "Verified: list is empty []" },
				{ id: 2, keep: true, reason: "Verified" },
			]);
		});

		test("brackets and quotes inside reasons do not cut the JSON short", () => {
			expect(
				parseCheckVerdicts(
					'[{"id":1,"keep":true,"reason":"empty list []"},{"id":2,"keep":false,"reason":"see {docs} \\"here\\""}]',
				),
			).toEqual([
				{ id: 1, keep: true, reason: "empty list []" },
				{ id: 2, keep: false, reason: 'see {docs} "here"' },
			]);
		});

		test("a trailing note behind the answer invalidates the reply", () => {
			// The array is no longer the reply's tail, so the check retries.
			expect(
				parseCheckVerdicts(
					'[{"id":1,"keep":true,"reason":"empty list []"}] — see note [2].',
				),
			).toBeNull();
		});

		test("JSON Lines reads like the array form, blank lines included", () => {
			expect(
				parseCheckVerdicts(
					'{"id":1,"keep":false,"reason":"dup of open card #9"}\n\n{"id":2,"keep":true,"reason":" ok "}\n',
				),
			).toEqual(
				parseCheckVerdicts(
					'[{"id":1,"keep":false,"reason":"dup of open card #9"},{"id":2,"keep":true,"reason":"ok"}]',
				),
			);
		});

		test("an empty array parses to an empty set; the caller judges completeness", () => {
			expect(parseCheckVerdicts("[]")).toEqual([]);
			expect(parseCheckVerdicts("[ ]\n")).toEqual([]);
		});

		// Verdict-shaped entries with tricky reason text, shared by the properties below.
		const tricky = fc.constantFrom(
			"[]",
			"{}",
			'"q"',
			"a b",
			"[x]",
			"] {",
			"\\\\",
			"tab\\tend",
			"new\nline",
		);
		const verdictArb = fc.record({
			id: fc.integer({ min: 1, max: 64 }),
			keep: fc.boolean(),
			reason: fc
				.array(tricky, { minLength: 0, maxLength: 6 })
				.map((parts) => parts.join(" ")),
		});
		// Ids stay unique: a duplicate id would parse to null and the
		// form-agreement properties below would compare null with null.
		const verdictsArb = fc.uniqueArray(verdictArb, {
			minLength: 1,
			maxLength: 12,
			selector: (e) => e.id,
		});

		test("property: the array form and the JSON Lines form read the same verdicts", async () => {
			await fc.assert(
				fc.property(verdictsArb, (entries) => {
					const arrayForm = parseCheckVerdicts(JSON.stringify(entries));
					const linesForm = parseCheckVerdicts(
						entries.map((e) => JSON.stringify(e)).join("\n"),
					);
					expect(linesForm).toEqual(arrayForm);
				}),
			);
		});

		test("a quoted verdict array before the real one is invalid (OTTR-1635)", () => {
			// 8f980507 took the first top-level array: a reply that quotes every finding
			// before its verdict parsed the quote, dropped every finding and published.
			const text =
				'Finding 1 quotes: [{"id":1,"keep":false,"reason":"x"},{"id":2,"keep":false,"reason":"x"}]\n\nMy verdict:\n[{"id":1,"keep":true,"reason":"real"},{"id":2,"keep":true,"reason":"real"}]';
			expect(parseCheckVerdicts(text)).toBeNull();
		});

		test("property: a quoted verdict array before the real one never yields the quoted verdicts", async () => {
			await fc.assert(
				fc.property(
					verdictsArb,
					verdictsArb,
					fc.constantFrom("Review notes:\n", "", "Draft:\n"),
					(quoted, real, lead) => {
						const text = `${lead}${JSON.stringify(quoted)}\n\nMy verdict:\n${JSON.stringify(real)}`;
						// Two verdict arrays are invalid, so the check retries (strict rule).
						expect(parseCheckVerdicts(text)).toBeNull();
					},
				),
			);
		});
		// The quoted verdict copy and the real answer, shared by the tests below.
		const A =
			'[{"id":1,"keep":false,"reason":"quoted"},{"id":2,"keep":false,"reason":"quoted"}]';
		const B =
			'[{"id":1,"keep":true,"reason":"real"},{"id":2,"keep":true,"reason":"real"}]';

		test("quoted verdict arrays behind prose with unbalanced brackets or quotes are invalid (OTTR-1654)", () => {
			// The quote carries a keep key before the answer, so the reply is invalid
			// whatever the prose around it does (OTTR-1654: the quote won, every finding
			// dropped and the release published). The check retries.
			expect(
				parseCheckVerdicts(
					`quote: ${A}\nThe loop range [0, n) is off by one.\nverdict:\n${B}`,
				),
			).toBeNull();
			expect(
				parseCheckVerdicts(`quote: ${A}\nThe 5" size is wrong.\n${B}`),
			).toBeNull();
			// The answer with a trailing comma is not JSON at all.
			expect(
				parseCheckVerdicts(`quote: ${A}\n[${B.slice(1, -1)},]`),
			).toBeNull();
			expect(parseCheckVerdicts(`quote: ${A}\n[My verdict: ${B}]`)).toBeNull();
			// The answer as JSON Lines behind the quote.
			expect(
				parseCheckVerdicts(
					`quote: ${A}\n{"id":1,"keep":true,"reason":"real"}\n{"id":2,"keep":true,"reason":"real"}`,
				),
			).toBeNull();
			// A JSON Lines entry whose extra field holds the quote: strict shape.
			expect(
				parseCheckVerdicts(
					`{"id":1,"keep":true,"reason":"real","quote":${A}}\n{"id":2,"keep":true,"reason":"real"}`,
				),
			).toBeNull();
		});

		test("prose before the answer is invalid, inside a fence or not (OTTR-1663)", () => {
			const real = [
				{ id: 1, keep: true, reason: "real" },
				{ id: 2, keep: true, reason: "real" },
			];
			// The strict whole-reply rule: prose before the answer retries the check
			// whatever the prose holds, so no quoted array in the text can win.
			expect(
				parseCheckVerdicts(
					`The loop range [0, n) is off by one.\nThe 5" size is wrong.\n\`\`\`json\n${B}\n\`\`\``,
				),
			).toBeNull();
			expect(
				parseCheckVerdicts(
					`The loop range [0, n) is off by one.\nThe 5" size is wrong.\nMy notes:\n${B}`,
				),
			).toBeNull();
			// A whole-reply fence still reads: the one fence is stripped, then the body
			// must be the whole answer.
			expect(parseCheckVerdicts(`\`\`\`json\n${B}\n\`\`\``)).toEqual(real);
		});

		test("a prose reply whose quoted drop-all array is the tail is invalid (OTTR-1663)", () => {
			// 8c6fa1a5 kept free-text extraction: the quoted array won when it was the
			// reply's tail and the prose held capital "Keep:" lines the keep-key guard
			// missed, so every finding dropped and the release published. The strict
			// whole-reply rule returns null, so the check retries.
			expect(
				parseCheckVerdicts(
					'Finding 1 - Keep: true\nFinding 2 - Keep: true\nFinding 2 quotes this reply:\n[{"id":1,"keep":false,"reason":"x"},{"id":2,"keep":false,"reason":"x"}]',
				),
			).toBeNull();
		});

		test("a quoted verdict array after the answer is invalid", () => {
			expect(
				parseCheckVerdicts(`${B}\nNote: the draft ${A} was wrong.`),
			).toBeNull();
			expect(parseCheckVerdicts(`${B}\n${A}`)).toBeNull();
		});

		test("property: prose with stray brackets, quotes, fences and quoted arrays never yields anything but the real verdicts or null", async () => {
			await fc.assert(
				fc.property(
					fc.array(
						fc.constantFrom(
							"The loop range [0, n) is off by one.",
							'The 5" size is wrong.',
							"```",
							"```json",
							"My verdict:",
							"Review notes:",
							"Draft:",
							`draft: ${A}`,
						),
						{ minLength: 0, maxLength: 5 },
					),
					verdictsArb,
					fc.constantFrom("array", "lines"),
					(lead, real, form) => {
						const answer =
							form === "array"
								? JSON.stringify(real)
								: real.map((e) => JSON.stringify(e)).join("\n");
						const reply =
							lead.length > 0 ? `${lead.join("\n")}\n${answer}` : answer;
						const parsed = parseCheckVerdicts(reply);
						if (parsed !== null) expect(parsed).toEqual(real);
					},
				),
			);
		});

		// Timing pins the linear-time contract (OTTR-1666): parseCheckVerdicts makes
		// one whole-reply parse attempt (after at most one fence strip) with no
		// per-line or per-candidate loop, so reply length can no longer stall the
		// board's event loop quadratically. The fixed bound is the board budget; the
		// Stryker-scaled bound follows every other timing test (OTTR-1423), because
		// src/scheduler.ts is in the base mutate set and its coverage instrumentation
		// inflates the measured call.
		const linearBound = isStrykerTestRun() ? 250 : 50;
		test("20,000 one-character lines parse in under 50 ms (OTTR-1666)", () => {
			const reply = Array.from({ length: 20000 }, () => "a").join("\n");
			const t0 = performance.now();
			const parsed = parseCheckVerdicts(reply);
			const ms = performance.now() - t0;
			expect(parsed).toBeNull();
			expect(ms).toBeLessThan(linearBound);
		});

		test("20,000 one-character [ lines parse in under 50 ms (OTTR-1666)", () => {
			// These lines read JSON-ish, so the single whole-reply JSON.parse scans
			// the full 40 KB before it fails: the cost stays linear even here.
			const reply = Array.from({ length: 20000 }, () => "[").join("\n");
			const t0 = performance.now();
			const parsed = parseCheckVerdicts(reply);
			const ms = performance.now() - t0;
			expect(parsed).toBeNull();
			expect(ms).toBeLessThan(linearBound);
		});
	});

	describe("applyCheckVerdicts", () => {
		test("keeps unnamed findings and splits the rest by id, 1-based on the selection", () => {
			const selected = [f("a"), f("b"), f("c")];
			const { kept, dropped } = applyCheckVerdicts(selected, [
				{ id: 2, keep: false, reason: "duplicate of open card #9" },
				{ id: 3, keep: true, reason: "" },
			]);
			expect(kept).toEqual([
				{ id: 1, finding: selected[0]! },
				{ id: 3, finding: selected[2]! },
			]);
			expect(dropped).toEqual([
				{
					id: 2,
					finding: selected[1]!,
					reason: "duplicate of open card #9",
				},
			]);
		});

		test("a drop without a reason keeps the explicit no-reason note", () => {
			const { dropped } = applyCheckVerdicts(
				[f("a")],
				[{ id: 1, keep: false, reason: "" }],
			);
			expect(dropped).toEqual([
				{ id: 1, finding: f("a"), reason: "no reason given" },
			]);
		});

		test("verdicts flow through the real parse: trimmed reasons, blank drop reason noted", () => {
			const selected = [f("a"), f("b")];
			const verdicts = parseCheckVerdicts(
				'[{"id":1,"keep":false,"reason":"  "},{"id":2,"keep":true,"reason":" ok "}]',
			);
			const { kept, dropped } = applyCheckVerdicts(selected, verdicts ?? []);
			expect(dropped).toEqual([
				{ id: 1, finding: selected[0]!, reason: "no reason given" },
			]);
			expect(kept).toEqual([{ id: 2, finding: selected[1]! }]);
		});
	});

	describe("verdictsNameAllIds", () => {
		test("demands every selected id; duplicates and extra ids do not help or hurt", () => {
			const v = (id: number): CheckVerdict => ({
				id,
				keep: true,
				reason: "",
			});
			expect(verdictsNameAllIds([v(1), v(2)], 2)).toBe(true);
			expect(verdictsNameAllIds([v(1)], 2)).toBe(false);
			expect(verdictsNameAllIds([], 2)).toBe(false);
			expect(verdictsNameAllIds([], 0)).toBe(true);
			expect(verdictsNameAllIds([v(1), v(1), v(3)], 2)).toBe(false);
			expect(verdictsNameAllIds([v(1), v(2), v(7)], 2)).toBe(true);
		});
	});
});

describe("work check helpers", () => {
	const verdict = {
		blockers: [
			{ finding: "tests weakened", quote: "const x = 1;" },
			{ finding: "no evidence", quote: "" },
			{ finding: "fabricated", quote: "NOT IN THE SOURCES" },
		],
		notes: ["small nit"],
		fixed: [],
		stillOpen: [],
	};

	test("parseWorkCheck reads the strict JSON object and skips malformed entries", () => {
		const parsed = parseWorkCheck(
			'noise {"blockers":[{"finding":"a","quote":"b"},{"finding":3}],"fixed":[{"id":1,"reason":" ok "}],"notes":["n",7]} done',
		);
		expect(parsed).toEqual({
			blockers: [{ finding: "a", quote: "b" }],
			fixed: [{ id: 1, reason: "ok" }],
			notes: ["n"],
			stillOpen: [],
		});
		expect(parseWorkCheck("no json here")).toBeNull();
	});

	test("parseWorkCheck keeps valid severity and bugClass, drops malformed ones", () => {
		const parsed = parseWorkCheck(
			'{"blockers":[{"finding":"a","quote":"b","severity":"nit","bugClass":" off-by-one "},{"finding":"c","quote":"d","severity":"huge","bugClass":7}],"fixed":[],"notes":[]}',
		);
		expect(parsed!.blockers).toEqual([
			{ finding: "a", quote: "b", severity: "nit", bugClass: "off-by-one" },
			{ finding: "c", quote: "d", severity: undefined, bugClass: undefined },
		]);
	});

	test("parseWorkCheck carries the consequence through verbatim: no trim, absent undefined", () => {
		const parsed = parseWorkCheck(
			'{"blockers":[{"finding":"a","quote":"b","consequence":" small "},{"finding":"c","quote":"d","consequence":"huge"},{"finding":"e","quote":"f"}],"fixed":[],"notes":[]}',
		);
		expect(parsed!.blockers).toEqual([
			{ finding: "a", quote: "b", consequence: " small " },
			{ finding: "c", quote: "d", consequence: "huge" },
			{ finding: "e", quote: "f", consequence: undefined },
		]);
		// " small " is not "small", so it counts as serious: a padded value can never
		// ride a merge as a small finding.
		expect(seriousWorkBlockers(parsed!.blockers).map((b) => b.finding)).toEqual(
			["a", "c", "e"],
		);
	});

	test("demoteUnquoted demotes nit and pre-existing severities even when quoted", () => {
		const { blockers, notes } = demoteUnquoted(
			{
				blockers: [
					{ finding: "style", quote: "const x = 1;", severity: "nit" },
					{ finding: "old", quote: "const x = 1;", severity: "pre-existing" },
					{ finding: "real", quote: "const x = 1;", bugClass: "off-by-one" },
				],
				notes: [],
				fixed: [],
				stillOpen: [],
			},
			"const x = 1;",
			"",
			"",
		);
		expect(blockers).toEqual([
			{
				finding: "real",
				quote: "const x = 1;",
				severity: undefined,
				bugClass: "off-by-one",
			},
		]);
		expect(notes).toEqual([
			"style (nit — recorded, not blocking)",
			"old (pre-existing — recorded, not blocking)",
		]);
	});

	test("demoteUnquoted carries the consequence into surviving blockers", () => {
		const { blockers } = demoteUnquoted(
			{
				blockers: [
					{ finding: "weak", quote: "const x = 1;", consequence: "small" },
					{ finding: "real", quote: "const x = 1;", consequence: "regression" },
					{ finding: "bare", quote: "const x = 1;" },
				],
				notes: [],
				fixed: [],
				stillOpen: [],
			},
			"const x = 1;",
			"",
			"",
		);
		expect(blockers).toEqual([
			{
				finding: "weak",
				quote: "const x = 1;",
				severity: undefined,
				bugClass: undefined,
				consequence: "small",
			},
			{
				finding: "real",
				quote: "const x = 1;",
				severity: undefined,
				bugClass: undefined,
				consequence: "regression",
			},
			{
				finding: "bare",
				quote: "const x = 1;",
				severity: undefined,
				bugClass: undefined,
				consequence: undefined,
			},
		]);
	});

	test("demoteUnquoted keeps only quotes the diff, report, or transcript contains, demotions first", () => {
		const { blockers, notes } = demoteUnquoted(
			verdict,
			"diff --git a/x.ts const x = 1;",
			"",
			"",
		);
		expect(blockers).toEqual([
			{ finding: "tests weakened", quote: "const x = 1;" },
		]);
		expect(notes[0]).toContain("no evidence");
		expect(notes[0]).toContain("(no quote");
		expect(notes[1]).toContain("fabricated");
		expect(notes[1]).toContain("(quote matched nothing");
		expect(notes[2]).toBe("small nit");
	});

	test("demoteUnquoted falls back to the transcript when the diff is empty", () => {
		const { blockers, notes } = demoteUnquoted(
			verdict,
			"",
			"",
			"transcript NOT IN THE SOURCES",
		);
		expect(blockers).toEqual([
			{ finding: "fabricated", quote: "NOT IN THE SOURCES" },
		]);
		expect(notes).toHaveLength(3); // two demotions plus the plain note
	});

	test("demoteUnquoted grounds a quote in the ready report when it is in neither diff nor transcript", () => {
		const { blockers, notes } = demoteUnquoted(
			verdict,
			"",
			"report NOT IN THE SOURCES",
			"",
		);
		expect(blockers).toEqual([
			{ finding: "fabricated", quote: "NOT IN THE SOURCES" },
		]);
		expect(notes).toHaveLength(3); // two demotions plus the plain note
	});

	describe("blockerCitations (OTTR-1415)", () => {
		test("extracts file:line pairs from finding text", () => {
			expect(blockerCitations("src/turn.ts:3909 checks a target")).toEqual([
				{ path: "src/turn.ts", line: 3909 },
			]);
			expect(
				blockerCitations("app.test.ts:12 and (src/ui/app.tsx:5) leak"),
			).toEqual([
				{ path: "app.test.ts", line: 12 },
				{ path: "src/ui/app.tsx", line: 5 },
			]);
		});

		test("a dot-led repo path keeps its leading dot (OTTR-1415 send-back 3)", () => {
			expect(
				blockerCitations(".github/workflows/ci.yml:1 pins an action"),
			).toEqual([{ path: ".github/workflows/ci.yml", line: 1 }]);
			expect(blockerCitations(".eslintrc.json:5 names a rule")).toEqual([
				{ path: ".eslintrc.json", line: 5 },
			]);
		});

		test("versions and host:port never match", () => {
			expect(blockerCitations("version 1.2.3:4 of host:8080")).toEqual([]);
			expect(blockerCitations("no citation here")).toEqual([]);
		});
	});

	describe("staleCitedBlockers (OTTR-1415)", () => {
		const files: Record<string, string> = {
			"src/turn.ts":
				"const a = 1;\nconst target = resolveTarget(id);\nconst c = 3;\n",
			"src/new.ts": "fresh code\n",
		};
		const read = async (p: string) => files[p] ?? null;

		test("a citation that holds the quote at the head is not stale", async () => {
			expect(
				await staleCitedBlockers(
					[
						{
							finding: "src/turn.ts:2 checks a target without a fetch",
							quote: "const target = resolveTarget(id);",
						},
					],
					read,
				),
			).toEqual([]);
		});

		test("a blocker whose quoted code exists only in an older commit is stale", async () => {
			const stale = await staleCitedBlockers(
				[
					{
						finding: "src/turn.ts:2 checks a target without a fetch",
						quote: "const t = resolveTarget(id, { fetch: false });",
					},
				],
				read,
			);
			expect(stale).toHaveLength(1);
			expect(stale[0]!.failures.join(" ")).toContain(
				"src/turn.ts:2 does not hold the quoted code at the head",
			);
		});

		test("a cited file the head does not contain is stale", async () => {
			const stale = await staleCitedBlockers(
				[
					{
						finding: "src/gone.ts:1 names a deleted module",
						quote: "export const gone",
					},
				],
				read,
			);
			expect(stale).toHaveLength(1);
			expect(stale[0]!.failures).toEqual([
				"src/gone.ts:1 does not exist at the head",
			]);
		});

		test("a cited line beyond the file's end is stale", async () => {
			const stale = await staleCitedBlockers(
				[
					{
						finding: "src/new.ts:99 names future code",
						quote: "fresh code",
					},
				],
				async (p) => (p === "src/new.ts" ? "fresh code" : null),
			);
			expect(stale).toHaveLength(1);
			expect(stale[0]!.failures.join(" ")).toContain(
				"beyond the file's 1 lines",
			);
		});

		test("a diff-marker quote grounds with the markers stripped", async () => {
			expect(
				await staleCitedBlockers(
					[
						{
							finding: "src/turn.ts:2 checks a target",
							quote: "+const target = resolveTarget(id);",
						},
					],
					read,
				),
			).toEqual([]);
		});

		test("a blocker with no file:line citation passes", async () => {
			expect(
				await staleCitedBlockers(
					[
						{
							finding: "checks a target without a fetch",
							quote: "const target = resolveTarget(id);",
						},
					],
					read,
				),
			).toEqual([]);
		});

		test("a path that leaves the tree reads as missing", async () => {
			const stale = await staleCitedBlockers(
				[
					{
						finding: "../outside/secret.ts:1 leaks",
						quote: "token",
					},
				],
				read,
			);
			expect(stale).toHaveLength(1);
			expect(stale[0]!.failures[0]).toContain(
				"outside/secret.ts:1 does not exist at the head",
			);
		});

		test("one real citation cannot carry a stale one: any failure marks the blocker", async () => {
			const stale = await staleCitedBlockers(
				[
					{
						finding:
							"src/turn.ts:2 checks a target; the sibling src/new.ts:9 repeats it",
						quote: "const target = resolveTarget(id);",
					},
				],
				read,
			);
			expect(stale).toHaveLength(1);
			expect(stale[0]!.failures).toHaveLength(1);
		});
	});

	test("staleCitationMessage names the head and every failed citation, with no verdict text", () => {
		const message = staleCitationMessage({
			stale: [
				{
					finding: "src/turn.ts:2 checks a target without a fetch",
					quote: "q",
					id: 1,
					failures: ["src/turn.ts:2 does not hold the quoted code at the head"],
				},
			],
			head: "sha2",
		});
		expect(message).toContain("head sha2 does not contain");
		expect(message).toContain(
			"blocker 1: src/turn.ts:2 does not hold the quoted code at the head",
		);
		// The finding text never enters the message (OTTR-1265): the retry input's
		// earlier section already carries it under the data framing.
		expect(message).not.toContain(
			"src/turn.ts:2 checks a target without a fetch",
		);
		expect(message).toContain(
			"src/turn.ts:2 does not hold the quoted code at the head",
		);
	});

	describe("verdictOpenBlockers (OTTR-1415)", () => {
		const mk = (
			finding: string,
			quote: string,
			id?: number,
		): WorkCheckBlocker => ({ finding, quote, id });
		const priorLog: WorkCheckRun[] = [
			{
				at: 1,
				model: "m",
				role: "adversary",
				outcome: "blockers",
				blockers: [mk("old", "old quote", 5)],
				notes: [],
				durationMs: 1,
			},
		];

		test("carried stillOpen keeps the stored id; re-quotes take the earlier id; new blockers take the next id", () => {
			const open = [mk("old", "old quote", 5), mk("gone", "gone quote", 6)];
			const { carried, raised } = verdictOpenBlockers(
				open,
				{
					fixed: [],
					stillOpen: [{ id: 5, quote: "old quote", reason: "still" }],
				},
				{ blockers: [mk("old", "old quote"), mk("new", "brand new")] },
				priorLog,
			);
			// Blocker 5 is stillOpen but its quote is re-raised, so only the re-quote
			// carries (nothing rides twice); the re-quote takes id 5. Blocker 6 is silent →
			// not carried (the board keeps it open at apply time). The new blocker takes
			// the next unused id on the card: 6 was consumed by the requotable pool.
			expect(carried).toEqual([]);
			expect(raised.map((b) => [b.finding, b.id])).toEqual([
				["old", 5],
				["new", 6],
			]);
		});

		test("an un-quoted stillOpen reference carries with its stored id and the fresh quote", () => {
			const open = [mk("old", "old quote", 5)];
			const { carried, raised } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [{ id: 5, quote: "fresh", reason: "still" }] },
				{ blockers: [] },
				priorLog,
			);
			// The fresh stillOpen quote is the current evidence (OTTR-1415 send-back 1):
			// the carried record keeps the stored id but rides the fresh quote, and its
			// freshText carries what the check wrote this round, so the citation gate
			// grounds it by the fresh evidence.
			expect(carried).toEqual([
				{ id: 5, finding: "old", quote: "fresh", freshText: "fresh\nstill" },
			]);
			expect(raised).toEqual([]);
		});

		test("an echoed stored quote is not fresh: only the reason is new evidence", () => {
			const open = [mk("old", "old quote", 5)];
			const { carried } = verdictOpenBlockers(
				open,
				{
					fixed: [],
					stillOpen: [{ id: 5, quote: "old quote", reason: "same" }],
				},
				{ blockers: [] },
				priorLog,
			);
			// Same text as stored: the quote adds nothing, so freshText is the reason only.
			expect(carried).toEqual([
				{ id: 5, finding: "old", quote: "old quote", freshText: "same" },
			]);
		});

		test("entries no verdict entry accounts for come back as kept", () => {
			const open = [
				mk("omitted", "omitted quote", 5),
				mk("seen", "seen quote", 6),
			];
			const { carried, raised, kept } = verdictOpenBlockers(
				open,
				{
					fixed: [{ id: 6, reason: "really fixed" }],
					stillOpen: [],
				},
				{ blockers: [] },
				priorLog,
			);
			expect(carried).toEqual([]);
			expect(raised).toEqual([]);
			// Blocker 5 is neither fixed, stillOpen, nor re-quoted: keepUnaccountedOpen
			// would restore it, so the gate sees it here.
			expect(kept).toEqual([
				{ id: 5, finding: "omitted", quote: "omitted quote" },
			]);
		});

		test("a fixed blocker neither carries nor re-quotes", () => {
			const open = [mk("old", "old quote", 5)];
			const { carried, raised } = verdictOpenBlockers(
				open,
				{ fixed: [{ id: 5, reason: "really fixed" }], stillOpen: [] },
				{ blockers: [mk("old", "old quote")] },
				priorLog,
			);
			expect(carried).toEqual([]);
			expect(raised).toEqual([{ id: 6, finding: "old", quote: "old quote" }]);
		});

		test("a consequence-less re-quote of an earlier small blocker claims its id and stays serious", () => {
			const open: WorkCheckBlocker[] = [
				{ ...mk("old", "old quote", 5), consequence: "small" },
				{ ...mk("two", "two quote", 7), consequence: "data-loss" },
			];
			const { raised } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				{
					blockers: [
						mk("old", "old quote"),
						{ ...mk("two", "two quote"), consequence: "data-loss" },
					],
				},
				priorLog,
			);
			// The verdict omits the field on the first re-quote: the id is claimed (one
			// side has no consequence) but the stored "small" does not ride — the entry
			// stays consequence-less, which counts as serious. The board never inherits a
			// consequence the verdict did not state. The second re-quote restates the
			// stored value, so it claims the earlier id and keeps its explicit value.
			expect(raised.map((b) => [b.finding, b.id, b.consequence])).toEqual([
				["old", 5, undefined],
				["two", 7, "data-loss"],
			]);
		});

		test("an explicit-small re-quote of a serious blocker claims nothing: the serious blocker stays kept with its own id", () => {
			const open: WorkCheckBlocker[] = [
				{ ...mk("serious", "shared quote", 5), consequence: "security" },
			];
			const { carried, raised, kept } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				{
					blockers: [
						{ ...mk("small take", "shared quote"), consequence: "small" },
					],
				},
				priorLog,
			);
			// The consequences conflict (small vs security): no claim. The small entry
			// gets its own fresh id and keeps the verdict's consequence; the serious
			// blocker comes back kept, so one repeated quote cannot silence it, and no
			// consequence is inherited.
			expect(raised).toEqual([
				{
					finding: "small take",
					quote: "shared quote",
					consequence: "small",
					id: 6,
				},
			]);
			expect(kept).toEqual([
				{
					id: 5,
					finding: "serious",
					quote: "shared quote",
					consequence: "security",
				},
			]);
			expect(carried).toEqual([]);
		});

		test("an explicit-small re-quote of an unknown-consequence finding claims nothing (OTTR-1688 send-back 2)", () => {
			const open: WorkCheckBlocker[] = [mk("unknown", "shared quote", 5)];
			const { carried, raised, kept } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				{
					blockers: [
						{ ...mk("small take", "shared quote"), consequence: "small" },
					],
				},
				priorLog,
			);
			// A missing consequence counts as serious: an explicit "small" never claims
			// it, so the small entry gets a fresh id and the earlier blocker stays open.
			expect(raised).toEqual([
				{
					finding: "small take",
					quote: "shared quote",
					consequence: "small",
					id: 6,
				},
			]);
			expect(kept).toEqual([
				{ id: 5, finding: "unknown", quote: "shared quote" },
			]);
			expect(carried).toEqual([]);
		});

		test("an explicit-small re-quote leaves a security earlier to its stillOpen reference (OTTR-1688 send-back 2)", () => {
			const open: WorkCheckBlocker[] = [
				{ ...mk("serious", "shared quote", 5), consequence: "security" },
			];
			const { carried, raised, kept } = verdictOpenBlockers(
				open,
				{
					fixed: [],
					stillOpen: [{ id: 5, quote: "fresh evidence", reason: "still" }],
				},
				{
					blockers: [
						{ ...mk("small take", "shared quote"), consequence: "small" },
					],
				},
				priorLog,
			);
			// The small entry cannot claim the security finding; its stillOpen reference
			// carries it beside the small entry, and nothing stays kept.
			expect(carried).toEqual([
				{
					id: 5,
					finding: "serious",
					quote: "fresh evidence",
					consequence: "security",
					freshText: "fresh evidence\nstill",
				},
			]);
			expect(raised).toEqual([
				{
					finding: "small take",
					quote: "shared quote",
					consequence: "small",
					id: 6,
				},
			]);
			expect(kept).toEqual([]);
		});

		test("small and consequence-less re-quotes still claim their matching earliers (OTTR-1688 send-back 2)", () => {
			const open: WorkCheckBlocker[] = [
				{ ...mk("small one", "quote a", 5), consequence: "small" },
				mk("unknown one", "quote b", 6),
			];
			const { raised, kept } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				{
					blockers: [
						{ ...mk("small again", "quote a"), consequence: "small" },
						mk("unknown again", "quote b"),
					],
				},
				priorLog,
			);
			// small claims small; a missing raised consequence claims an unknown one.
			expect(raised.map((b) => [b.finding, b.id])).toEqual([
				["small again", 5],
				["unknown again", 6],
			]);
			expect(kept).toEqual([]);
		});

		test("one repeated quote cannot account for two same-quote findings: the second stays kept (OTTR-1688 send-back 2)", () => {
			const open = [
				mk("first twin", "twin quote", 3),
				mk("second twin", "twin quote", 7),
			];
			const twinLog: WorkCheckRun[] = [
				{
					at: 1,
					model: null,
					outcome: "blockers",
					blockers: open,
					notes: [],
					durationMs: 1,
				},
			];
			const split = {
				blockers: [{ finding: "one entry", quote: "twin quote" }],
			};
			const { raised, kept } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				split,
				twinLog,
			);
			// One re-quote claims the first earlier id only.
			expect(raised).toEqual([
				{ finding: "one entry", quote: "twin quote", id: 3 },
			]);
			// The second same-quote blocker is unaccounted: it lands in kept, and the
			// account check names it.
			expect(kept).toEqual([
				{ id: 7, finding: "second twin", quote: "twin quote" },
			]);
			expect(
				workCheckAccountingError(
					{ blockers: split.blockers, notes: [], fixed: [], stillOpen: [] },
					open,
					split.blockers,
					twinLog,
				),
			).toBe("the work check did not account for earlier blocker 7");
		});

		test("a compatible re-quote still claims the earlier blocker's id", () => {
			const open: WorkCheckBlocker[] = [
				{ ...mk("again", "same quote", 5), consequence: "regression" },
			];
			const { raised, kept } = verdictOpenBlockers(
				open,
				{ fixed: [], stillOpen: [] },
				{
					blockers: [
						{ ...mk("again", "same quote"), consequence: "regression" },
					],
				},
				priorLog,
			);
			expect(raised).toEqual([
				{
					finding: "again",
					quote: "same quote",
					consequence: "regression",
					id: 5,
				},
			]);
			expect(kept).toEqual([]);
		});
	});

	describe("validVerdictEntries (OTTR-1415 send-back 2)", () => {
		const open: WorkCheckBlocker[] = [
			{ id: 1, finding: "a", quote: "qa" },
			{ id: 2, finding: "b", quote: "qb" },
		];

		test("keeps only fixes whose id is on the card and whose reason is not empty", () => {
			const valid = validVerdictEntries(
				{
					blockers: [],
					notes: [],
					fixed: [
						{ id: 1, reason: "really fixed" },
						{ id: 2, reason: "   " },
						{ id: 9, reason: "not on the card" },
					],
					stillOpen: [],
				},
				open,
			);
			expect(valid.fixed).toEqual([{ id: 1, reason: "really fixed" }]);
		});

		test("keeps only stillOpen entries with id, quote, and reason", () => {
			const valid = validVerdictEntries(
				{
					blockers: [],
					notes: [],
					fixed: [],
					stillOpen: [
						{ id: 1, quote: "q", reason: "still" },
						{ id: 1, quote: " ", reason: "still" },
						{ id: 2, quote: "q", reason: "" },
						{ id: 9, quote: "q", reason: "not on the card" },
					],
				},
				open,
			);
			expect(valid.stillOpen).toEqual([{ id: 1, quote: "q", reason: "still" }]);
		});
	});

	describe("workCheckAccountingError", () => {
		// Stable ids (OTTR-1363), not positions: 3 and 7 are valid, 1 and 2 are not.
		const open = [
			{ id: 3, finding: "first", quote: "first quote" },
			{ id: 7, finding: "second", quote: "second quote" },
		];
		const fixed = [
			{ id: 3, reason: "the code now rejects it" },
			{ id: 7, reason: "the regression test covers it" },
		];
		// OTTR-1688 send-back 2: the account check derives the open set, so it takes the
		// prior log for the id high-water mark (ids 3 and 7 are taken; fresh ids start
		// at 8).
		const priorLog: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [{ id: 7, finding: "second", quote: "second quote" }],
				notes: [],
				durationMs: 1,
			},
		];

		test("accepts complete fixes, with no account needed when no blockers precede the check", () => {
			expect(
				workCheckAccountingError(
					{ blockers: [], notes: [], fixed, stillOpen: [] },
					open,
					[],
					priorLog,
				),
			).toBeNull();
			expect(
				workCheckAccountingError(
					{ blockers: [], notes: [], fixed: [], stillOpen: [] },
					[],
					[],
					priorLog,
				),
			).toBeNull();
			expect(
				workCheckAccountingError(
					{
						blockers: [],
						notes: [],
						fixed: [{ id: 3, reason: " \tfix\n" }],
						stillOpen: [],
					},
					open.slice(0, 1),
					[],
					priorLog,
				),
			).toBeNull();
		});

		test.each([
			["empty account", []],
			["partial account", fixed.slice(0, 1)],
			...[-1, 0, 1, 2, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(
				(id) =>
					[`invalid ID ${id}`, [...fixed, { id, reason: "fix" }]] as const,
			),
			...["", " \t\n"].map(
				(reason) => ["empty reason", [...fixed, { id: 3, reason }]] as const,
			),
		] as const)("rejects %s", (_name, account) => {
			expect(
				workCheckAccountingError(
					{ blockers: [], notes: [], fixed: [...account], stillOpen: [] },
					open,
					[],
					priorLog,
				),
			).not.toBeNull();
		});

		test.each([
			null,
			7,
			{ id: "7", reason: "fix" },
			{ id: 7.5, reason: "fix" },
			{ id: 7, reason: 7 },
			{ reason: "fix" },
		])(
			"a malformed parsed fix cannot account for the second blocker: %j",
			(bad) => {
				const parsed = parseWorkCheck(
					JSON.stringify({ blockers: [], fixed: [fixed[0], bad], notes: [] }),
				);
				expect(parsed).not.toBeNull();
				expect(
					workCheckAccountingError(parsed!, open, [], priorLog),
				).not.toBeNull();
			},
		);

		test("accepts an exact grounded recurrence with a fix for the other blocker", () => {
			const parsed = parseWorkCheck(
				JSON.stringify({
					blockers: [{ finding: "a new description", quote: open[1]!.quote }],
					fixed: [fixed[0]],
				}),
			)!;
			for (const sources of [
				["second quote", "", ""],
				["", "second quote", ""],
				["", "", "second quote"],
			] as const) {
				const { blockers } = demoteUnquoted(
					parsed,
					sources[0],
					sources[1],
					sources[2],
				);
				expect(
					workCheckAccountingError(parsed, open, blockers, priorLog),
				).toBeNull();
			}
		});
		// OTTR-1688: a small re-quote of a serious finding's quote accounts for nothing.
		// The compatible case (same consequence, or none on one side) still accounts.
		test("a small re-quote of a serious finding's quote does not account for it", () => {
			const seriousOpen = [{ ...open[0]!, consequence: "security" }, open[1]!];
			const parsed = parseWorkCheck(
				JSON.stringify({
					blockers: [
						{
							finding: "a new description",
							quote: seriousOpen[0]!.quote,
							consequence: "small",
						},
					],
					fixed: [fixed[1]],
				}),
			)!;
			expect(
				workCheckAccountingError(
					parsed,
					seriousOpen,
					parsed.blockers,
					priorLog,
				),
			).toBe("the work check did not account for earlier blocker 3");
			const agree = parseWorkCheck(
				JSON.stringify({
					blockers: [
						{
							finding: "a new description",
							quote: seriousOpen[0]!.quote,
							consequence: "security",
						},
					],
					fixed: [fixed[1]],
				}),
			)!;
			expect(
				workCheckAccountingError(agree, seriousOpen, agree.blockers, priorLog),
			).toBeNull();
		});

		test("one repeated quote cannot account for two same-quote findings (OTTR-1688 send-back 2)", () => {
			const twins = [
				{ id: 3, finding: "first twin", quote: "twin quote" },
				{ id: 7, finding: "second twin", quote: "twin quote" },
			];
			const parsed = parseWorkCheck(
				JSON.stringify({
					blockers: [{ finding: "one entry", quote: "twin quote" }],
					fixed: [],
				}),
			)!;
			// One compatible entry claims only the first earlier id; the second
			// same-quote finding stays open, so the account is incomplete.
			expect(
				workCheckAccountingError(parsed, twins, parsed.blockers, priorLog),
			).toBe("the work check did not account for earlier blocker 7");
		});

		test("accepts a still-open reference with a fresh quote and a reason, and keeps the blocker open", () => {
			const parsed = parseWorkCheck(
				JSON.stringify({
					blockers: [],
					fixed: [fixed[0]],
					stillOpen: [
						{
							id: 7,
							quote: "const retry = backoff(attempt);",
							reason: "the retry loop still drops the last attempt",
						},
					],
					notes: [],
				}),
			)!;
			// The parser carries the still-open references through.
			expect(parsed.stillOpen).toEqual([
				{
					id: 7,
					quote: "const retry = backoff(attempt);",
					reason: "the retry loop still drops the last attempt",
				},
			]);
			// Blocker 2 is neither fixed nor re-quoted: the check passes, and the
			// blocker stays open (applyWorkCheckVerdict stamps only fixed ids).
			expect(workCheckAccountingError(parsed, open, [], priorLog)).toBeNull();
			expect(parsed.fixed.map((f) => f.id)).toEqual([3]);
		});

		test("still rejects a verdict that leaves an earlier blocker out", () => {
			const parsed = parseWorkCheck(
				JSON.stringify({
					blockers: [],
					fixed: [],
					stillOpen: [
						{ id: 3, quote: "fresh evidence", reason: "still broken" },
					],
				}),
			)!;
			expect(workCheckAccountingError(parsed, open, [], priorLog)).toBe(
				"the work check did not account for earlier blocker 7",
			);
		});

		test.each([
			[
				"a positional id outside the open set",
				{ id: 2, quote: "q", reason: "r" },
			],
			["an empty quote", { id: 7, quote: "  ", reason: "r" }],
			["an empty reason", { id: 7, quote: "q", reason: " \t\n" }],
		] as const)("rejects a still-open reference with %s", (_name, bad) => {
			const parsed = parseWorkCheck(
				JSON.stringify({ blockers: [], fixed: [fixed[0]], stillOpen: [bad] }),
			)!;
			expect(parsed.stillOpen).toHaveLength(1);
			expect(
				workCheckAccountingError(parsed, open, [], priorLog),
			).not.toBeNull();
		});

		test.each([
			null,
			7,
			{ id: "7", quote: "q", reason: "r" },
			{ id: 7, quote: 7, reason: "r" },
			{ id: 7, quote: "q" },
			{ id: 7, reason: "r" },
		])(
			"a malformed parsed still-open entry cannot account for the second blocker: %j",
			(bad) => {
				const parsed = parseWorkCheck(
					JSON.stringify({ blockers: [], fixed: [], stillOpen: [bad] }),
				);
				expect(parsed).not.toBeNull();
				expect(parsed!.stillOpen).toHaveLength(0); // skipped, like a malformed fix
				expect(
					workCheckAccountingError(parsed!, open, [], priorLog),
				).not.toBeNull();
			},
		);

		test.each([
			["second quote", undefined, ""],
			["second quote", "nit", "second quote"],
			["second quote", "pre-existing", "second quote"],
			["second", undefined, "second quote"],
			["", undefined, "second quote"],
		] as const)(
			"rejects an ungrounded, demoted, or changed recurrence: %s %s",
			(quote, severity, source) => {
				const parsed = parseWorkCheck(
					JSON.stringify({
						blockers: [{ finding: "still open", quote, severity }],
						fixed: [fixed[0]],
					}),
				)!;
				const { blockers } = demoteUnquoted(parsed, source, "", "");
				expect(
					workCheckAccountingError(parsed, open, blockers, priorLog),
				).not.toBeNull();
			},
		);

		test("property: a no-blocker verdict passes only with a reason for every earlier blocker", async () => {
			await fc.assert(
				fc.property(
					fc.array(
						fc.record({
							include: fc.boolean(),
							reason: fc.oneof(
								fc.string(),
								fc.constant("fixed"),
								fc.constant(" \t"),
							),
						}),
						{ maxLength: 8 },
					),
					(accounts) => {
						const earlier = accounts.map((_, i) => ({
							finding: `finding ${i}`,
							quote: `quote ${i}`,
							id: i + 1,
						}));
						const parsed = parseWorkCheck(
							JSON.stringify({
								blockers: [],
								fixed: accounts.flatMap((account, i) =>
									account.include
										? [{ id: i + 1, reason: account.reason }]
										: [],
								),
							}),
						)!;
						expect(
							workCheckAccountingError(parsed, earlier, [], priorLog) === null,
						).toBe(
							accounts.every(
								(account) => account.include && account.reason.trim() !== "",
							),
						);
					},
				),
			);
		});

		test("property: an omitted or malformed fix cannot close an earlier blocker", async () => {
			await fc.assert(
				fc.property(
					fc.array(fc.string(), { minLength: 1, maxLength: 8 }),
					fc.nat(),
					fc.constantFrom("omitted", "type", "fraction", "range", "reason"),
					(reasons, index, kind) => {
						const missing = index % reasons.length;
						const earlier = reasons.map((_, i) => ({
							finding: `finding ${i}`,
							quote: `quote ${i}`,
							id: i + 1,
						}));
						const bad = {
							omitted: null,
							type: { id: String(missing + 1), reason: "fix" },
							fraction: { id: missing + 1.5, reason: "fix" },
							range: { id: reasons.length + 1, reason: "fix" },
							reason: { id: missing + 1, reason: " \t\n" },
						}[kind];
						const parsed = parseWorkCheck(
							JSON.stringify({
								blockers: [],
								fixed: reasons.map((reason, i) =>
									i === missing ? bad : { id: i + 1, reason: `Fix: ${reason}` },
								),
							}),
						)!;
						expect(
							workCheckAccountingError(parsed, earlier, [], priorLog),
						).not.toBeNull();
					},
				),
			);
		});
		test("property: a still-open reference accounts for a blocker only with a quote and a reason", async () => {
			await fc.assert(
				fc.property(
					fc.array(
						fc.record({
							mode: fc.constantFrom("fixed", "requote", "stillOpen", "none"),
							ok: fc.boolean(),
						}),
						{ minLength: 1, maxLength: 8 },
					),
					(modes) => {
						const earlier = modes.map((_, i) => ({
							finding: `finding ${i}`,
							quote: `quote ${i}`,
							id: i + 1,
						}));
						const fixed: { id: number; reason: string }[] = [];
						const stillOpen: { id: number; quote: string; reason: string }[] =
							[];
						const blockers: { finding: string; quote: string }[] = [];
						modes.forEach((m, i) => {
							if (m.mode === "fixed")
								fixed.push({ id: i + 1, reason: m.ok ? "real fix" : "  \n" });
							else if (m.mode === "stillOpen")
								stillOpen.push({
									id: i + 1,
									quote: m.ok ? `fresh ${i + 1}` : " ",
									reason: m.ok ? "still there" : "",
								});
							else if (m.mode === "requote")
								blockers.push({ finding: "again", quote: `quote ${i}` });
						});
						const parsed = parseWorkCheck(
							JSON.stringify({ blockers, fixed, stillOpen }),
						)!;
						const accounted = modes.every((m) =>
							m.mode === "fixed"
								? m.ok
								: m.mode === "stillOpen"
									? m.ok
									: m.mode === "requote",
						);
						expect(
							workCheckAccountingError(
								parsed,
								earlier,
								parsed.blockers,
								priorLog,
							) === null,
						).toBe(accounted);
					},
				),
			);
		});
	});

	test("openWorkBlockers returns the last blockers run's unresolved entries only", () => {
		const runs = [
			{
				at: 1,
				model: null,
				outcome: "blockers" as const,
				blockers: [{ finding: "old", quote: "q", status: "fixed" as const }],
				notes: [],
				durationMs: 1,
			},
			{
				at: 2,
				model: null,
				outcome: "error" as const,
				blockers: [],
				notes: [],
				durationMs: 1,
				error: "quota",
			},
			{
				at: 3,
				model: null,
				outcome: "blockers" as const,
				blockers: [
					{ finding: "live", quote: "q2" },
					{ finding: "done", quote: "q3", status: "overridden" as const },
				],
				notes: [],
				durationMs: 1,
			},
		];
		// The legacy record has no stored id: "live" reads as its position, 1.
		expect(openWorkBlockers(runs)).toEqual([
			{ id: 1, finding: "live", quote: "q2" },
		]);
		expect(openWorkBlockers([])).toEqual([]);
	});

	const idRun = (blockers: WorkCheckBlocker[]): WorkCheckRun => ({
		at: 1,
		model: null,
		outcome: "blockers",
		blockers,
		notes: [],
		durationMs: 1,
	});

	test("idWorkBlockers fills a missing id with the position and keeps a stored id", () => {
		const blockers = [
			{ finding: "a", quote: "qa" },
			{ id: 9, finding: "b", quote: "qb" },
			{ finding: "c", quote: "qc" },
		];
		expect(idWorkBlockers(blockers)).toEqual([
			{ id: 1, finding: "a", quote: "qa" },
			{ id: 9, finding: "b", quote: "qb" },
			{ id: 3, finding: "c", quote: "qc" },
		]);
		expect(blockers[0]).toEqual({ finding: "a", quote: "qa" });
	});

	test("openWorkBlockers keeps stored ids and fills legacy ids by position", () => {
		const log = [
			idRun([{ id: 1, finding: "old", quote: "q1" }]),
			idRun([
				{ id: 4, finding: "fixed", quote: "q4", status: "fixed" },
				{ id: 6, finding: "stored", quote: "q6" },
				{ finding: "legacy", quote: "qx" },
			]),
		];
		expect(openWorkBlockers(log)).toEqual([
			{ id: 6, finding: "stored", quote: "q6" },
			{ id: 3, finding: "legacy", quote: "qx" },
		]);
	});

	test("nextWorkBlockerId is one more than the highest stored or positional id", () => {
		expect(nextWorkBlockerId([])).toBe(1);
		const legacy = idRun([
			{ finding: "a", quote: "qa" },
			{ finding: "b", quote: "qb" },
			{ finding: "c", quote: "qc" },
			{ finding: "d", quote: "qd" },
		]);
		const stored = idRun([
			{ id: 2, finding: "e", quote: "qe" },
			{ id: 5, finding: "f", quote: "qf", status: "fixed" },
		]);
		expect(nextWorkBlockerId([legacy, stored])).toBe(6);
		expect(nextWorkBlockerId([stored, legacy, idRun([])])).toBe(6);
		expect(nextWorkBlockerId([legacy])).toBe(5);
	});

	test("nextWorkBlockerId keeps the high-water mark of runs whose blockers are gone", () => {
		const errorRun = {
			...idRun([]),
			outcome: "error" as const,
			lastBlockerId: 4,
		};
		expect(nextWorkBlockerId([errorRun])).toBe(5);
		expect(
			nextWorkBlockerId([
				errorRun,
				idRun([{ id: 2, finding: "a", quote: "q" }]),
			]),
		).toBe(5);
	});

	describe("keepUnaccountedOpen", () => {
		const open = [3, 5, 7, 9, 11].map((id) => ({
			id,
			finding: `finding ${id}`,
			quote: `quote ${id}`,
		}));
		const priorLog: WorkCheckRun[] = [
			{
				at: 1,
				model: null,
				outcome: "blockers",
				blockers: [{ id: 11, finding: "finding 11", quote: "quote 11" }],
				notes: [],
				durationMs: 1,
			},
		];
		const requoted = [{ finding: "again", quote: "quote 7" }];
		const verdict: WorkCheckVerdict = {
			blockers: requoted,
			notes: ["a note"],
			fixed: [
				{ id: 3, reason: "real fix" },
				{ id: 2, reason: "a positional id outside the open set" },
				{ id: 5, reason: " \t" },
			],
			stillOpen: [
				{ id: 9, quote: "fresh evidence", reason: "still broken" },
				{ id: 4, quote: "q", reason: "an id outside the open set" },
			],
		};

		test("drops invalid entries and keeps every unaccounted blocker open with its stored quote", () => {
			expect(
				workCheckAccountingError(verdict, open, requoted, priorLog),
			).not.toBeNull();
			const { verdict: out, kept } = keepUnaccountedOpen(
				verdict,
				open,
				requoted,
				priorLog,
			);
			expect(kept).toEqual([5, 11]);
			expect(out).toEqual({
				blockers: requoted,
				notes: ["a note"],
				fixed: [{ id: 3, reason: "real fix" }],
				stillOpen: [
					{ id: 9, quote: "fresh evidence", reason: "still broken" },
					{ id: 5, quote: "quote 5", reason: WORK_CHECK_KEPT_OPEN_REASON },
					{ id: 11, quote: "quote 11", reason: WORK_CHECK_KEPT_OPEN_REASON },
				],
			});
			expect(
				workCheckAccountingError(out, open, requoted, priorLog),
			).toBeNull();
		});

		test("a small re-quote of a serious blocker's quote keeps it open; a compatible re-quote accounts", () => {
			const seriousOpen: WorkCheckBlocker[] = [
				{
					id: 5,
					finding: "serious five",
					quote: "quote 5",
					consequence: "security",
				},
				{
					id: 7,
					finding: "serious seven",
					quote: "quote 7",
					consequence: "security",
				},
			];
			const retakes: WorkCheckBlocker[] = [
				{ finding: "small retake", quote: "quote 5", consequence: "small" },
				{
					finding: "serious retake",
					quote: "quote 7",
					consequence: "security",
				},
			];
			const input: WorkCheckVerdict = {
				blockers: retakes,
				notes: [],
				fixed: [],
				stillOpen: [],
			};
			const { verdict: out, kept } = keepUnaccountedOpen(
				input,
				seriousOpen,
				retakes,
				priorLog,
			);
			// The small entry quotes serious blocker 5, but the consequences conflict:
			// the quote does not account for it, so the board keeps it open. The matching
			// security re-quote accounts for blocker 7.
			expect(kept).toEqual([5]);
			expect(out.stillOpen).toContainEqual({
				id: 5,
				quote: "quote 5",
				reason: WORK_CHECK_KEPT_OPEN_REASON,
			});
		});

		test("leaves a complete account as it is", () => {
			const complete: WorkCheckVerdict = {
				blockers: [],
				notes: [],
				fixed: open.map((b) => ({ id: b.id, reason: "fixed" })),
				stillOpen: [],
			};
			expect(keepUnaccountedOpen(complete, open, [], priorLog)).toEqual({
				verdict: complete,
				kept: [],
			});
		});

		test("one repeated re-quote cannot silence a same-quote twin: the fallback keeps the unclaimed twin (OTTR-1688 send-back 3)", () => {
			const twins: WorkCheckBlocker[] = [
				{ id: 3, finding: "first twin", quote: "twin quote" },
				{ id: 7, finding: "second twin", quote: "twin quote" },
			];
			const requoted = [{ finding: "one entry", quote: "twin quote" }];
			const input: WorkCheckVerdict = {
				blockers: requoted,
				notes: [],
				fixed: [],
				stillOpen: [],
			};
			// Accounting rejects the twin-quote verdict: the one entry claims the first
			// twin only.
			expect(workCheckAccountingError(input, twins, requoted, priorLog)).toBe(
				"the work check did not account for earlier blocker 7",
			);
			const { verdict: out, kept } = keepUnaccountedOpen(
				input,
				twins,
				requoted,
				priorLog,
			);
			// The fallback reuses the claim predicate, so the unclaimed twin lands in
			// kept: the old quote map silenced it and returned kept [].
			expect(kept).toEqual([7]);
			expect(out.stillOpen).toContainEqual({
				id: 7,
				quote: "twin quote",
				reason: WORK_CHECK_KEPT_OPEN_REASON,
			});
			expect(
				workCheckAccountingError(out, twins, requoted, priorLog),
			).toBeNull();
		});

		test("a small re-quote of an unknown-consequence earlier keeps it; a compatible re-quote accounts (OTTR-1688 send-back 3)", () => {
			const unknown: WorkCheckBlocker[] = [
				{ id: 5, finding: "unknown five", quote: "quote 5" },
			];
			const smallRetakes: WorkCheckBlocker[] = [
				{ finding: "small retake", quote: "quote 5", consequence: "small" },
			];
			const keptOut = keepUnaccountedOpen(
				{ blockers: smallRetakes, notes: [], fixed: [], stillOpen: [] },
				unknown,
				smallRetakes,
				priorLog,
			);
			// A "small" entry claims only an earlier "small": the unknown consequence
			// conflicts, so the board keeps it open with its stored quote.
			expect(keptOut.kept).toEqual([5]);
			expect(keptOut.verdict.stillOpen).toContainEqual({
				id: 5,
				quote: "quote 5",
				reason: WORK_CHECK_KEPT_OPEN_REASON,
			});
			// A compatible single re-quote still accounts: nothing stays kept.
			const regression: WorkCheckBlocker[] = [
				{
					id: 5,
					finding: "unknown five",
					quote: "quote 5",
					consequence: "regression",
				},
			];
			const sameRetakes: WorkCheckBlocker[] = [
				{ finding: "retake", quote: "quote 5", consequence: "regression" },
			];
			const input: WorkCheckVerdict = {
				blockers: sameRetakes,
				notes: [],
				fixed: [],
				stillOpen: [],
			};
			expect(
				keepUnaccountedOpen(input, regression, sameRetakes, priorLog),
			).toEqual({
				verdict: input,
				kept: [],
			});
		});

		test("property: the result always passes the account, and only a valid fix clears a blocker", async () => {
			const id = fc.integer({ min: -1, max: 13 });
			await fc.assert(
				fc.property(
					fc.uniqueArray(
						fc.record({
							id: fc.integer({ min: 1, max: 12 }),
							quote: fc
								.string({ minLength: 1 })
								.map((s) => s.trim())
								.filter((s) => s !== ""),
						}),
						{ selector: (r) => r.id, maxLength: 6 },
					),
					fc.array(
						fc.record({ id, reason: fc.constantFrom("", " \t", "fix") }),
						{ maxLength: 6 },
					),
					fc.array(
						fc.record({
							id,
							quote: fc.constantFrom("", " ", "fresh"),
							reason: fc.constantFrom("", "still"),
						}),
						{ maxLength: 6 },
					),
					fc.array(fc.nat(), { maxLength: 4 }),
					(rows, fixed, stillOpen, requote) => {
						const earlier = rows.map((r) => ({
							id: r.id,
							finding: `finding ${r.id}`,
							quote: r.quote,
						}));
						const blockers =
							earlier.length === 0
								? []
								: requote.map((n) => ({
										finding: "again",
										quote: earlier[n % earlier.length]!.quote,
									}));
						const input = { blockers, notes: [], fixed, stillOpen };
						const { verdict: out, kept } = keepUnaccountedOpen(
							input,
							earlier,
							blockers,
							priorLog,
						);
						expect(
							workCheckAccountingError(out, earlier, blockers, priorLog),
						).toBeNull();
						const validFix = new Set(
							fixed
								.filter(
									(f) =>
										earlier.some((b) => b.id === f.id) &&
										f.reason.trim() !== "",
								)
								.map((f) => f.id),
						);
						for (const f of out.fixed) expect(validFix.has(f.id)).toBe(true);
						for (const k of kept) {
							expect(validFix.has(k)).toBe(false);
							expect(out.stillOpen).toContainEqual({
								id: k,
								quote: earlier.find((b) => b.id === k)!.quote,
								reason: WORK_CHECK_KEPT_OPEN_REASON,
							});
						}
					},
				),
			);
		});
	});
});

describe("work-check divergence trend", () => {
	const blockersRun = (n: number, classes?: string[]) => ({
		at: 1,
		model: null,
		outcome: "blockers" as const,
		blockers: Array.from({ length: n }, (_, i) => ({
			finding: `f${i}`,
			quote: `q${i}`,
			...(classes?.[i] !== undefined ? { bugClass: classes[i] } : {}),
		})),
		notes: [],
		durationMs: 1,
	});
	const otherRun = (outcome: "pass" | "error") => ({
		at: 1,
		model: null,
		outcome,
		blockers: [],
		notes: [],
		durationMs: 1,
		...(outcome === "error" ? { error: "quota" } : {}),
	});

	test("workCheckCountsDiverged: flat counts 1,2,2 diverge", () => {
		const log = [blockersRun(1), blockersRun(2), blockersRun(2)];
		expect(workCheckCountsDiverged(log)).toBe(true);
	});

	test("workCheckCountsDiverged: dropping counts 3,2,1 do not diverge", () => {
		const log = [blockersRun(3), blockersRun(2), blockersRun(1)];
		expect(workCheckCountsDiverged(log)).toBe(false);
	});

	test("workCheckCountsDiverged needs three blocking checks", () => {
		const log = [blockersRun(1, ["x"]), blockersRun(2, ["x", "y"])];
		expect(workCheckCountsDiverged(log)).toBe(false);
	});

	test("workCheckBlockerCounts skips pass and error runs", () => {
		const log = [
			otherRun("error"),
			blockersRun(2),
			otherRun("pass"),
			blockersRun(2),
		];
		expect(workCheckBlockerCounts(log)).toEqual([2, 2]);
	});

	test("seriousWorkBlockers drops only the small consequence; missing and unknown stay", () => {
		const blockers: WorkCheckBlocker[] = [
			{ id: 1, finding: "a", quote: "qa", consequence: "small" },
			{ id: 2, finding: "b", quote: "qb", consequence: "security" },
			{ id: 3, finding: "c", quote: "qc", consequence: "weird" },
			{ id: 4, finding: "d", quote: "qd" },
		];
		expect(seriousWorkBlockers(blockers).map((b) => b.id)).toEqual([2, 3, 4]);
		expect(seriousWorkBlockers([])).toEqual([]);
	});

	test("workCheckBlockerCounts reads the stoppedMerge stamp, else the blocker count", () => {
		const stamped: WorkCheckRun = { ...blockersRun(3), stoppedMerge: 1 };
		const plain = blockersRun(2);
		expect(workCheckBlockerCounts([stamped, plain, stamped])).toEqual([
			1, 2, 1,
		]);
	});

	test("the limit's head and question name the serious count of the open findings", () => {
		const blockers: WorkCheckBlocker[] = [
			{ id: 1, finding: "a", quote: "q1", bugClass: "x" },
			{ id: 2, finding: "b", quote: "q2", bugClass: "x" },
			{ id: 3, finding: "c", quote: "q3", consequence: "small" },
		];
		const reason = workCheckLimitReason([blockersRun(3)], "cap", blockers);
		expect(reason).toContain("2 of the 3 open findings are serious");
		expect(reason).toContain(
			"the small ones move to a follow-up card when the card merges",
		);
		const [question] = workCheckLimitAsk([blockersRun(3)], "cap", blockers);
		expect(question!.question).toContain(
			"2 of the 3 open findings are serious",
		);
	});

	test("smallFindingsPart names the merged card and lists every finding", () => {
		const text = smallFindingsPart({
			parentId: "OTTR-7",
			parentTitle: "Fix the widget",
			blockers: [
				{ id: 3, finding: "weak test", quote: "expect(x);" },
				{ finding: "rare edge case", quote: "i <= n;" },
			],
		});
		expect(text).toBe(
			"\n\nCard #OTTR-7 (Fix the widget):\n3. weak test\n   quote: expect(x);\n2. rare edge case\n   quote: i <= n;",
		);
	});

	test("repeatedBugClasses lists the latest run's first-occurrence order, deduped", () => {
		const log = [blockersRun(2, ["x", "y"]), blockersRun(3, ["y", "x", "y"])];
		expect(repeatedBugClasses(log)).toEqual(["y", "x"]);
	});

	test("repeatedBugClasses never repeats a blocker without a bugClass", () => {
		const log = [blockersRun(1), blockersRun(1)];
		expect(repeatedBugClasses(log)).toEqual([]);
	});

	const directed = (n: number, direction: string, classes?: string[]) => ({
		...blockersRun(n, classes),
		direction,
	});

	test("workCheckWindow starts at the last blocking run with a direction", () => {
		const log = [
			directed(4, "first"),
			blockersRun(3),
			directed(2, "second"),
			otherRun("error"),
			blockersRun(1),
		];
		expect(workCheckWindow(log)).toEqual([log[2]!, log[4]!]);
	});

	test("workCheckWindow holds every blocking run when no run has a direction", () => {
		const log = [blockersRun(3), otherRun("error"), blockersRun(2)];
		expect(workCheckWindow(log)).toEqual([log[0]!, log[2]!]);
	});

	test("workCheckWindow starts at a user decision that carries no direction", () => {
		const log = [
			blockersRun(2),
			blockersRun(1),
			{ ...blockersRun(2), userDecision: true as const },
			blockersRun(2),
		];
		expect(workCheckWindow(log)).toEqual([log[2]!, log[3]!]);
		expect(workCheckLimit(log, 1)).toBeNull();
	});

	test("workCheckLimit is the cap at 3 send-backs, even with falling counts", () => {
		const log = [blockersRun(3), blockersRun(2), blockersRun(1)];
		expect(workCheckLimit(log, 3)).toBe("cap");
		expect(workCheckLimit(log, 2)).toBeNull();
	});

	test("workCheckLimit is flat when the counts 2, 2, 3 in the window do not fall", () => {
		const log = [blockersRun(2), blockersRun(2), blockersRun(3)];
		expect(workCheckLimit(log, 2)).toBe("flat");
		expect(workCheckLimit(log, 3)).toBe("cap");
	});

	test("workCheckLimit ignores the counts before the last direction run", () => {
		const before = [blockersRun(2), blockersRun(2), directed(3, "rethink")];
		expect(workCheckCountsDiverged(before)).toBe(true);
		expect(workCheckLimit(before, 1)).toBeNull();
		const after = [
			blockersRun(5),
			directed(2, "rethink"),
			blockersRun(2),
			blockersRun(3),
		];
		expect(workCheckLimit(after, 2)).toBe("flat");
	});

	test("workBlockerGroups groups by class in first-seen order, a classless blocker alone", () => {
		const a = { id: 1, finding: "a", quote: "qa", bugClass: "x" };
		const b = { id: 2, finding: "b", quote: "qb" };
		const c = { id: 3, finding: "c", quote: "qc", bugClass: "y" };
		const d = { id: 4, finding: "d", quote: "qd", bugClass: "x" };
		const e = { id: 5, finding: "e", quote: "qe" };
		expect(workBlockerGroups([a, b, c, d, e])).toEqual([
			{ bugClass: "x", blockers: [a, d] },
			{ bugClass: null, blockers: [b] },
			{ bugClass: "y", blockers: [c] },
			{ bugClass: null, blockers: [e] },
		]);
		expect(workBlockerGroups([])).toEqual([]);
	});

	const limitBlockers = [
		{ id: 4, finding: "loses hunks", quote: "q4", bugClass: "lossy-patch" },
		{ id: 6, finding: "drops hunks", quote: "q6", bugClass: "lossy-patch" },
		{ id: 9, finding: "no test", quote: "q9" },
	];

	test("workCheckLimitAsk asks one question with the four options, new approach recommended", () => {
		const log = [blockersRun(3), blockersRun(3), blockersRun(3)];
		const ask = workCheckLimitAsk(log, "cap", limitBlockers);
		expect(ask).toHaveLength(1);
		expect(ask[0]!.options.map((o) => o.label)).toEqual([
			WORK_CHECK_ASK_NEW_APPROACH,
			WORK_CHECK_ASK_SPLIT,
			WORK_CHECK_ASK_MERGE,
			WORK_CHECK_ASK_CANCEL,
		]);
		expect(ask[0]!.recommended).toBe(0);
		expect(ask[0]!.question.startsWith(WORK_CHECK_ASK_LIMIT)).toBe(true);
		expect(ask[0]!.question).toContain('"lossy-patch" (2)');
		expect(ask[0]!.question).toContain("unclassed (1)");
		expect(ask[0]!.question).toContain("3 send-backs went out");
	});

	test("workCheckLimitAsk names the window's counts on a flat limit", () => {
		const log = [
			blockersRun(9),
			directed(2, "rethink"),
			blockersRun(2),
			blockersRun(3),
		];
		const [question] = workCheckLimitAsk(log, "flat", limitBlockers);
		expect(question!.question).toContain("blockers per check: 2, 2, 3)");
	});

	test("workCheckLimitReason lists each open blocker by its stable id", () => {
		const reason = workCheckLimitReason([blockersRun(3)], "cap", limitBlockers);
		expect(reason.startsWith(WORK_CHECK_ASK_LIMIT)).toBe(true);
		expect(reason).toContain('"lossy-patch" (2), unclassed (1)');
		expect(reason).toContain("4. loses hunks 6. drops hunks 9. no test");
	});
});

describe("backlog grill slot", () => {
	test("a parked (idle) backlog card is never picked", () => {
		const parked = task({ stage: "backlog", state: "idle", queuedAt: null });
		expect(pickRunnable([parked], opts)).toEqual([]);
	});

	test("a kicked (queued) backlog card is picked in a work slot, one at a time", () => {
		const first = task({ stage: "backlog" });
		const second = task({ stage: "backlog" });
		expect(pickRunnable([first, second], opts)).toEqual([first]);
		expect(pickRunnable([first, second], { ...opts, maxParallel: 8 })).toEqual([
			first,
		]);
	});

	test("a kicked backlog card and a queued todo share the cap, todo first", () => {
		const grill = task({ stage: "backlog" });
		const todo = task({});
		expect(pickRunnable([grill, todo], opts)).toEqual([grill, todo]);
		expect(pickRunnable([grill, todo], { ...opts, maxParallel: 1 })).toEqual([
			grill,
		]);
	});

	test("a drain (`only` on another card) never picks the grill", () => {
		const grill = task({ stage: "backlog" });
		const check = task({});
		expect(pickRunnable([grill, check], { ...opts, only: check.id })).toEqual([
			check,
		]);
	});

	test("a backlog card blocked behind a running grill waits, then runs", () => {
		const running = task({ stage: "backlog", state: "running" });
		const kicked = task({ stage: "backlog" });
		expect(pickRunnable([running, kicked], opts)).toEqual([]);
	});
});

describe("pickRunnable code scanning cards", () => {
	const dirs: string[] = [];
	const stores: ProjectStore[] = [];
	const newStore = async (): Promise<ProjectStore> => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-pick-codescan-"));
		dirs.push(dir);
		const store = await ProjectStore.open(dir);
		stores.push(store);
		return store;
	};
	afterEach(async () => {
		for (const store of stores.splice(0)) await store.close(); // double close is a no-op
	});
	afterAll(() => {
		for (const dir of dirs.splice(0))
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	/** Deterministic alert for the fixture card; only the number varies. */
	const alert = (number: number): NewCodeScanAlert => ({
		number,
		rule: "js/x",
		severity: "high",
		path: "src/a.ts",
		line: 1,
		url: `https://github.com/o/r/security/code-scanning/${number}`,
		message: "m",
	});
	const item = {
		rule: "js/x",
		title: "Code scanning: js/x (3 alerts)",
		prompt: "p",
		alerts: [alert(1), alert(2), alert(3)],
	};
	const pickOpts = (now: number) => ({
		maxParallel: 2,
		hasRules: true,
		now,
	});

	test("an auto-started code scanning card is picked", async () => {
		const store = await newStore();
		await store.setSettings({ codeScanAutoStart: true });
		const now = 1_700_000_000_000;
		const [card] = await store.fileCodeScanCards({
			items: [item],
			now,
			start: true,
		});
		expect(card!.stage).toBe("todo");
		expect(card!.state).toBe("queued");
		expect(card!.queuedAt).not.toBeNull();
		expect(
			pickRunnable(await store.listTasks(), pickOpts(now)).map(
				(picked) => picked.id,
			),
		).toEqual([card!.id]);
	});

	test("a backlog code scanning card is not picked", async () => {
		const store = await newStore();
		const now = 1_700_000_000_000;
		const [card] = await store.fileCodeScanCards({ items: [item], now });
		expect(card!.stage).toBe("backlog");
		expect(card!.state).toBe("idle");
		expect(card!.queuedAt).toBeNull();
		expect(
			pickRunnable(await store.listTasks(), pickOpts(now)).map(
				(picked) => picked.id,
			),
		).toEqual([]);
	});
});

test("a blocked lead asks the Open check line, else the first 400 characters (OTTR-1797)", async () => {
	await fc.assert(
		fc.property(fc.string({ maxLength: 900, size: "max" }), (text) => {
			fc.pre(!text.includes("Open check:"));
			expect(blockedLeadQuestion(text)).toBe(text.slice(0, 400).trim());
			const named = `${text}\nOpen check: Is it public?\n${text}`;
			expect(blockedLeadQuestion(named)).toBe("Is it public?");
		}),
	);
});

describe("leadBlocker", () => {
	test("reads both fixed blocker lines with their payload", () => {
		expect(
			leadBlocker(
				"Needs validation: rate limiter bug\nBlocker: deployment fact: Does a trusted proxy set X-Forwarded-For?",
			),
		).toEqual({
			kind: "deployment",
			question: "Does a trusted proxy set X-Forwarded-For?",
		});
		expect(leadBlocker("x\nBlocker: sandbox run: no network deny")).toEqual({
			kind: "sandbox",
			control: "no network deny",
		});
	});

	test("the first blocker line wins and leading spaces are allowed", () => {
		expect(
			leadBlocker("Blocker: sandbox run: a\n  Blocker: deployment fact: q"),
		).toEqual({ kind: "sandbox", control: "a" });
		expect(
			leadBlocker("Blocker: deployment fact:  spaced question  \nrest"),
		).toEqual({ kind: "deployment", question: "spaced question" });
	});

	test("a missing or malformed line counts as a sandbox run", () => {
		expect(leadBlocker("Needs validation: flaky retry")).toEqual({
			kind: "sandbox",
			control: null,
		});
		expect(leadBlocker("Blocker: deployment-fact: q")).toEqual({
			kind: "sandbox",
			control: null,
		});
		expect(leadBlocker("Blocker: deployment fact without a colon")).toEqual({
			kind: "sandbox",
			control: null,
		});
		expect(leadBlocker("Blocker: deployment fact:")).toEqual({
			kind: "sandbox",
			control: null,
		});
		expect(leadBlocker("Inline Blocker: deployment fact: not a line")).toEqual({
			kind: "sandbox",
			control: null,
		});
	});

	test("the fixed option labels and question-card prefix hold their wording", () => {
		expect(LEAD_APPLIES_OPTION).toBe("Applies");
		expect(LEAD_NOT_APPLY_OPTION).toBe("Does not apply");
		expect(LEAD_UNSURE_OPTION).toBe("Not sure");
		// The labels the first question cards shipped with stay matched by the
		// reply route, so stored `asked` on open cards keeps working (OTTR-1227).
		expect(LEAD_APPLIES_OPTION_LEGACY).toBe("Yes, the risk applies");
		expect(LEAD_NOT_APPLY_OPTION_LEGACY).toBe("No, it does not apply");
		expect(LEAD_QUESTIONS_PROMPT_PREFIX).toBe(
			"Needs-validation lead questions from review #",
		);
	});

	test("cyclicDepIds flags the id that closes a birth-window cycle", () => {
		// The created card and the blocker of one project; the created card's list is
		// the birth write (OTTR-1318): an edit that validated B→[A] against the window
		// before the list landed must be flagged once A→[B] is on the row.
		const created: DepCard = {
			id: "P-2",
			title: "created",
			stage: "todo",
			cancelledAt: null,
		};
		const blocker: DepCard = {
			id: "P-1",
			title: "blocker",
			stage: "todo",
			cancelledAt: null,
		};
		const projects: DepProject[] = [
			{
				name: "p",
				prefix: "P",
				getTask: (id) =>
					id === created.id ? created : id === blocker.id ? blocker : null,
			},
		];
		// The created card's committed list is the birth write under test.
		expect(
			cyclicDepIds(["P-2"], "P-1", "p", projects, (project, id) =>
				project === "p" && id === created.id ? ["P-1"] : undefined,
			),
		).toEqual(["P-2"]);
		// An id that closes no path back to the card stays out of the drop list.
		expect(
			cyclicDepIds(["P-9"], "P-1", "p", projects, (project, id) =>
				project === "p" && id === created.id ? ["P-1"] : undefined,
			),
		).toEqual([]);
	});
});

describe("the cycle walk's findings edges (OTTR-1440)", () => {
	// The Split deadlock: the release card's settle parks at merging on its open findings
	// (FINDINGS_HOLD), and the split child is one of them — a dependsOn edge back to the
	// release would wait on the release going done, the release on the child.
	const release = (p: Partial<Task> = {}) =>
		task({ releaseVersion: "v1.2.0", base: "shaR", createdAt: 100, ...p });
	const finding = (p: Partial<Task> = {}) =>
		task({ followUpOf: "rel", createdAt: 200, ...p });
	const leadFinding = () =>
		finding({
			prompt:
				"Needs validation: proxy\nBlocker: deployment fact: Does a trusted proxy set X-Forwarded-For?",
		});
	const projectOf = (...cards: Task[]): DepProject[] => [
		{
			name: "p",
			prefix: "P",
			getTask: (id) => cards.find((c) => c.id === id) ?? null,
		},
	];

	test("reviewWaitsFindings holds for live reviews only", () => {
		expect(reviewWaitsFindings(release())).toBe(true);
		expect(reviewWaitsFindings(task({ kind: "review", base: "shaR" }))).toBe(
			true,
		);
		expect(reviewWaitsFindings(release({ cancelledAt: 5 }))).toBe(false);
		expect(reviewWaitsFindings(release({ stage: "done" }))).toBe(false);
		// A plain work card has no findings hold: its children keep the edge.
		expect(reviewWaitsFindings(task())).toBe(false);
	});

	test("findingsWaitEdges names a live review's open findings", () => {
		const rel = release({ id: "rel" });
		const open = finding({ id: "f1" });
		const done = finding({ id: "f2", stage: "done", doneAt: 300 });
		const lead = leadFinding();
		const edges = findingsWaitEdges([rel, open, done, lead]);
		expect(edges.get("rel")).toEqual([open.id]);
		// A done review settles over: no edge, however open its findings look.
		expect(
			findingsWaitEdges([release({ id: "rel2", stage: "done" }), open]).size,
		).toBe(0);
		// A backlog-stage finding never holds the review (the hold's own rule).
		expect(
			findingsWaitEdges([rel, finding({ id: "bl", stage: "backlog" })]).size,
		).toBe(0);
		expect(findingsWaitEdges([rel, lead]).size).toBe(0);
	});

	test("the walk refuses the child's dependsOn edge back to the review that waits for it", () => {
		const rel = release({ id: "rel" });
		const child = finding({ id: "child" });
		const depsOf = () => undefined;
		const findingsOf = (project: string, id: string) =>
			project === "p" && id === "rel" ? [child.id] : undefined;
		expect(
			cyclicDepIds(
				["rel"],
				child.id,
				"p",
				projectOf(rel, child),
				depsOf,
				findingsOf,
			),
		).toEqual(["rel"]);
		// The old walk (no findings resolver) saw no cycle: the split wrote the edge.
		expect(
			cyclicDepIds(["rel"], child.id, "p", projectOf(rel, child), depsOf),
		).toEqual([]);
	});

	test("the walk follows the findings edges through a finding's dependencies", () => {
		// The release waits for finding f1, f1 depends on mid, mid on the edited card:
		// the edge back to the release closes the loop through three hops.
		const rel = release({ id: "rel" });
		const f1 = finding({ id: "f1" });
		const mid = task({ id: "mid", dependsOn: ["edited"] });
		const edited = task({ id: "edited" });
		const lists: Record<string, string[]> = {
			rel: [],
			f1: ["mid"],
			mid: ["edited"],
		};
		const depsOf = (project: string, id: string) =>
			project === "p" ? lists[id] : undefined;
		const findingsOf = (project: string, id: string) =>
			project === "p" && id === "rel" ? [f1.id] : undefined;
		expect(
			cyclicDepIds(
				["rel"],
				"edited",
				"p",
				projectOf(rel, f1, mid, edited),
				depsOf,
				findingsOf,
			),
		).toEqual(["rel"]);
	});

	test("property: the walk flags exactly the ids whose edge closes a combined cycle", async () => {
		// The committed dependsOn links only point at older cards (a store invariant:
		// a card's dependencies exist before it), so the committed graph is acyclic.
		// The findings edges point anywhere: a finding's dependency may be younger than
		// the review. The oracle is plain reachability over the combined graph.
		const card = (i: number) => `c${i}`;
		await fc.assert(
			fc.property(
				fc.nat(6),
				fc.nat(30),
				fc.nat(30),
				(n, seedDeps, seedFindings) => {
					const lcg = (seed: number) => {
						let s = seed % 2_147_483_647;
						if (s <= 0) s += 2_147_483_646;
						return () => {
							s = (s * 48_271) % 2_147_483_647;
							return s / 2_147_483_647;
						};
					};
					const rand = lcg(seedDeps * 977 + seedFindings + 1);
					const pick = <T>(xs: readonly T[]): T =>
						xs[Math.floor(rand() * xs.length)]!;
					const deps = new Map<string, string[]>();
					for (let i = 0; i < n; i++) {
						const below = Array.from({ length: i }, (_, k) => card(k));
						deps.set(
							card(i),
							below.filter(() => rand() < 0.4),
						);
					}
					const findings = new Map<string, string[]>();
					for (let r = 0; r < n; r++) {
						const others = Array.from({ length: n }, (_, k) => card(k)).filter(
							(c) => c !== card(r),
						);
						const open = others.filter(() => rand() < 0.3);
						if (open.length > 0) findings.set(card(r), open);
					}
					const cards = Array.from({ length: n }, (_, k) =>
						task({ id: card(k), dependsOn: deps.get(card(k)) ?? [] }),
					);
					const depsOf = (project: string, id: string) =>
						project === "p" ? deps.get(id) : undefined;
					const findingsOf = (project: string, id: string) =>
						project === "p" ? findings.get(id) : undefined;
					// The committed graph is acyclic: no card reaches itself through deps.
					for (const [from, links] of deps)
						for (const to of links) {
							const seen = new Set([to]);
							const queue = [...(deps.get(to) ?? [])];
							while (queue.length > 0) {
								const step = queue.pop()!;
								if (step === from || seen.has(step)) {
									if (step === from)
										throw new Error("generator built a dependsOn cycle");
									continue;
								}
								seen.add(step);
								queue.push(...(deps.get(step) ?? []));
							}
						}
					const reach = (from: string): Set<string> => {
						const seen = new Set<string>();
						const queue = [
							...(deps.get(from) ?? []),
							...(findings.get(from) ?? []),
						];
						while (queue.length > 0) {
							const step = queue.pop()!;
							if (seen.has(step)) continue;
							seen.add(step);
							queue.push(
								...(deps.get(step) ?? []),
								...(findings.get(step) ?? []),
							);
						}
						return seen;
					};
					if (n < 2) {
						// One card: only an unresolvable id can be proposed, and the walk
						// stops there like the satisfied rule does.
						expect(
							cyclicDepIds(
								["c9"],
								card(0),
								"p",
								projectOf(...cards),
								depsOf,
								findingsOf,
							),
						).toEqual([]);
						return;
					}
					// One candidate edge per run: the flagged set matches the oracle.
					const own = pick(cards).id;
					const target = pick(cards.filter((c) => c.id !== own)).id;
					const closes = reach(target).has(own);
					expect(
						cyclicDepIds(
							[target],
							own,
							"p",
							projectOf(...cards),
							depsOf,
							findingsOf,
						),
					).toEqual(closes ? [target] : []);
				},
			),
		);
	});
});

describe("OTTR-1252: a lead waiting for its review's validation never runs and never holds", () => {
	// The deployment-fact blocker keeps pendingSandboxLead false, so the waitsValidation
	// marker alone must stop the pick; a sandbox-blocker lead is already caught by
	// OTTR-1128's guard.
	const waitingLead = (p: Partial<Task> = {}) =>
		task({
			followUpOf: "rev0",
			prompt:
				"Needs validation: proxy\nBlocker: deployment fact: Does a trusted proxy set X-Forwarded-For?",
			stage: "todo",
			state: "queued",
			queuedAt: 700,
			waitsValidation: true,
			...p,
		});

	test("pickRunnable never returns a lead waiting for validation, also with validatedAt set (OTTR-1252)", () => {
		const many = { ...opts, maxParallel: 10 };
		const unvalidated = waitingLead();
		// A "still blocked" result keeps the marker: validatedAt set alone never makes
		// the lead runnable.
		const blocked = waitingLead({
			validatedAt: 800,
			details:
				"\nValidated by validation run #id9000 on 2026-11-24: still blocked — no proxy.",
		});
		expect(pickRunnable([unvalidated, blocked], many)).toEqual([]);
		// The confirmed form: the marker cleared, the lead is normal queued work.
		const confirmed = waitingLead({ validatedAt: 800, waitsValidation: false });
		expect(pickRunnable([confirmed], many)).toEqual([confirmed]);
	});

	test("a waiting lead takes neither the grill slot nor a work slot (OTTR-1252)", () => {
		// A todo lead is never stage backlog, so grillSlot ignores it; the kicked
		// backlog card keeps the grill slot and the waiting lead stays unpicked.
		const kicked = task({ stage: "backlog" });
		expect(
			pickRunnable([waitingLead(), kicked], { ...opts, maxParallel: 10 }),
		).toEqual([kicked]);
	});

	test("a done release review with a waiting lead holds no merge and no findings (OTTR-1252)", () => {
		const review = task({
			kind: "review",
			releaseVersion: "v0.4.0",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const lead = waitingLead({
			followUpOf: review.id,
			createdAt: 310,
			leadAtDone: false,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, lead, other], other)).toBeNull();
		expect(findingsHold([review, lead], review)).toBeNull();
	});

	test("a committed finding in the same shape still holds, a confirmed lead never does (OTTR-1252)", () => {
		// Control for the exemption above: a committed non-lead finding in todo holds
		// the merge. A confirmed lead keeps its "Needs validation" prompt tag, so isLead
		// still exempts it in any stage (OTTR-1128) — the cleared marker is not what
		// frees it, the lead tag is.
		const review = task({
			kind: "review",
			releaseVersion: "v0.4.0",
			base: "abc",
			stage: "done",
			state: "idle",
			createdAt: 100,
			doneAt: 500,
		});
		const committed = task({
			followUpOf: review.id,
			createdAt: 310,
			stage: "todo",
			queuedAt: 700,
			waitsValidation: false,
		});
		const confirmedLead = waitingLead({
			followUpOf: review.id,
			createdAt: 310,
			validatedAt: 800,
			waitsValidation: false,
			leadAtDone: false,
		});
		const other = task({ stage: "merging", queuedAt: 100 });
		expect(mergeHold([review, committed, other], other)).toBe(FINDINGS_HOLD);
		expect(mergeHold([review, confirmedLead, other], other)).toBeNull();
	});
});

describe("OTTR-1252: the legacy-lead convergence decision reads the newest outcome", () => {
	const BLOCKED =
		"\nValidated by validation run #10 on 2026-11-21: still blocked — no retry control.";
	const DEPLOYMENT =
		"\nValidated by validation run #11 on 2026-11-22: deployment — Which proxy terminates TLS?";
	const CONFIRMED_WITH_EVIDENCE =
		"\nValidated by #12 on 2026-11-23: confirmed. The job reproduces the race.";

	test("leadValidationOutcome reads the newest segment, newest wins", () => {
		expect(leadValidationOutcome(null)).toBeNull();
		expect(leadValidationOutcome("no marker at all")).toBeNull();
		expect(leadValidationOutcome(`unverified.${BLOCKED}`)).toBe(
			"still blocked",
		);
		// An older blocked segment under a newer confirmed one: confirmed rules.
		expect(
			leadValidationOutcome(
				`unverified.${BLOCKED}\nValidated by validation run #11 on 2026-11-22: confirmed.`,
			),
		).toBe("confirmed");
		// The confirmed branch writes the evidence right after the outcome word.
		expect(leadValidationOutcome(`unverified.${CONFIRMED_WITH_EVIDENCE}`)).toBe(
			"confirmed",
		);
		expect(leadValidationOutcome(`unverified.${DEPLOYMENT}`)).toBe(
			"deployment",
		);
	});

	test("legacyLeadWaits waits for undecided rows and keeps decided rows", () => {
		const prompt = "Needs validation: suspicious retry loop";
		const blockedDetails =
			"Unverified lead.\nValidated by validation run #10 on 2026-11-21: still blocked — no retry control.";
		const confirmedDetails =
			"Unverified lead.\nValidated by validation run #9 on 2026-11-20: confirmed.";
		// Undecided: never validated, a blocked finding, an unanswered
		// deployment finding, and a blocked details segment (the reset reads
		// the segment too, so waiting stays unlockable — send-back 7).
		expect(legacyLeadWaits(prompt, null, null, null)).toBe(true);
		expect(legacyLeadWaits(prompt, 950, null, "blocked")).toBe(true);
		expect(legacyLeadWaits(prompt, 960, null, "deployment")).toBe(true);
		expect(legacyLeadWaits(prompt, 950, blockedDetails, null)).toBe(true);
		// Decided: confirmed work (finding or details), a refuted lead, and
		// the operator's applies answer (its marker rides the prompt, set by
		// the reply route).
		expect(legacyLeadWaits(prompt, 900, null, "confirmed")).toBe(false);
		expect(legacyLeadWaits(prompt, 900, confirmedDetails, null)).toBe(false);
		expect(
			legacyLeadWaits(
				`${prompt}\n\nThe user answered the review's question: Applies`,
				900,
				null,
				null,
			),
		).toBe(false);
		// A validatedAt with no readable outcome anywhere is decided: the
		// outcome was recorded through the started-lead branch, which keeps no
		// findings, and a later grill wiped the segment — re-locking the row
		// would strand work no route can unlock.
		expect(legacyLeadWaits(prompt, 900, null, null)).toBe(false);
		// Not a lead: the question cards' prefix carries the hyphen.
		expect(
			legacyLeadWaits(
				"Needs-validation lead questions from rev1: reply",
				null,
				null,
				null,
			),
		).toBe(false);
	});
});

describe("OTTR-1252: one outcome selector for every validation reader", () => {
	// The shared case table drives the selector directly: only the lead's own
	// review's runs count, runs newest first, the first result per lead inside
	// a run — and the selector's outcome must equal the table's `own` with the
	// table's `waits` following from it, for every caller's sake.
	test.each(leadOutcomeCases)(
		"$name decides $own, waiting: $waits",
		({ name, runs, own, waits }) => {
			const rows: ValidationOutcomeRow[] = [];
			for (const run of runs) {
				const cardId = run.foreign ? "F-run" : "R-run";
				run.results.forEach((outcome, order) => {
					rows.push({
						prompt: `Validation: #L ${outcome}`,
						order,
						cardId,
						cardCreatedAt: run.createdAt,
						cardKind: "validation",
						cardFollowUpOf: run.foreign ? "F" : "R",
					});
				});
			}
			const outcomes = validationOutcomes("R", rows);
			// The table's own outcome is the newest own run's first result.
			expect(own).not.toBeNull();
			expect(outcomes.get("L")?.outcome).toBe(own as LeadFindingOutcome);
			// waits follows from own: blocked and deployment keep waiting.
			expect(
				outcomes.get("L")?.outcome === "blocked" ||
					outcomes.get("L")?.outcome === "deployment",
			).toBe(waits);
			expect(name.length).toBeGreaterThan(0);
		},
	);

	test("a foreign review's run never appears in the lead's outcomes", () => {
		const rows: ValidationOutcomeRow[] = [
			{
				prompt: "Validation: #L confirmed",
				order: 0,
				cardId: "F-run",
				cardCreatedAt: 200,
				cardKind: "validation",
				cardFollowUpOf: "F",
			},
		];
		expect(validationOutcomes("R", rows).size).toBe(0);
	});
});

// OTTR-1401 send-back: Date.parse rolls impossible calendar dates over on this
// runtime (2026-02-30 reads as March 2), so the validator checks the parts itself.
describe("parseResumeAfter refuses impossible calendar dates", () => {
	const now = Date.parse("2026-02-27T00:00:00Z");
	const ok = (value: string) => parseResumeAfter(value, now);
	const invalid = (value: string) =>
		expect(ok(value)).toEqual({ ok: false, why: "invalid" });

	test("February 30 does not roll into March", () => {
		invalid("2026-02-30T12:00:00Z");
		invalid("2026-02-30");
	});

	test("a day beyond the month's length refuses", () => {
		invalid("2026-04-31");
		invalid("2026-06-31T00:00:00Z");
		invalid("2026-01-32");
		invalid("2026-01-00");
	});

	test("February 29 refuses off a leap year and accepts a leap year", () => {
		invalid("2025-02-29T00:00:00Z");
		invalid("2100-02-29T00:00:00Z");
		// `now` sits inside the 14-day cap for the accepted leap date.
		expect(
			parseResumeAfter(
				"2028-02-29T00:00:00Z",
				Date.parse("2028-02-20T00:00:00Z"),
			),
		).toEqual({ ok: true, at: Date.parse("2028-02-29T00:00:00Z") });
		expect(ok("2000-02-29")).toEqual({
			ok: true,
			at: Date.parse("2000-02-29"),
		});
	});

	test("a month outside 1-12 refuses", () => {
		invalid("2026-13-01");
		invalid("2026-00-10T00:00:00Z");
	});

	test("time parts over their range refuse", () => {
		invalid("2026-03-01T24:00:00Z");
		invalid("2026-03-01T12:60:00Z");
		invalid("2026-03-01T12:00:60Z");
	});

	test("real dates keep parsing, past and future", () => {
		expect(ok("2026-02-28T12:00:00Z")).toEqual({
			ok: true,
			at: Date.parse("2026-02-28T12:00:00Z"),
		});
		expect(ok("2026-02-26")).toEqual({
			ok: true,
			at: Date.parse("2026-02-26"),
		});
	});
});

// OTTR-1474: VELV-415 parked on `resumeWhenDone: "#velv-414"`. The settle and the
// resume-target route share this resolver: the harmless forms (a leading `#`, blanks,
// lower case) resolve to the card's canonical id; the rest miss with a reason.
describe("resolveResumeTarget (report_outcome resumeWhenDone forms)", () => {
	/** One resolver-side project whose lookups are recorded, addressable by exact id. */
	const side = (
		prefix: string,
		cards: Task[],
		name = prefix.toLowerCase(),
	): DepProject & { looked: string[] } => {
		const looked: string[] = [];
		return {
			name,
			prefix,
			looked,
			getTask: (id) => {
				looked.push(id);
				return cards.find((t) => t.id === id) ?? null;
			},
		};
	};
	const setup = () => {
		const own = side("VELV", [
			task({ id: "VELV-414", title: "the blocker" }),
			task({ id: "abcd1234", title: "a legacy hex card" }),
		]);
		const prd = side("PRD", [task({ id: "PRD-3", title: "over there" })]);
		return { own, prd, projects: [own, prd] };
	};
	const TAIL = "Fix resumeWhenDone, or omit it, and call report_outcome again.";

	test("the exact own id resolves to the own card", () => {
		const { own, projects } = setup();
		expect(resolveResumeTarget("VELV-414", projects, own)).toEqual({
			task: own.getTask("VELV-414")!,
			project: "velv",
		});
	});

	test.each([
		"#velv-414",
		" velv-414 ",
		"##VELV-414",
		"velv-414",
		"# velv-414",
	])("%p resolves to the own card VELV-414", (value) => {
		const { own, projects } = setup();
		const r = resolveResumeTarget(value, projects, own);
		expect(r).toEqual({ task: own.getTask("VELV-414")!, project: "velv" });
	});

	test("a lower-case legacy hex id resolves exactly, without the upper form", () => {
		const { own, projects } = setup();
		const r = resolveResumeTarget("abcd1234", projects, own);
		expect(r).toEqual({ task: own.getTask("abcd1234")!, project: "velv" });
		// The first lookup above is the resolver's; the exact form hit, so no
		// ABCD1234 lookup happened.
		expect(own.looked[0]).toBe("abcd1234");
		expect(own.looked).not.toContain("ABCD1234");
	});

	test("a foreign lower-case PREFIX-n id resolves to that project's card", () => {
		const { own, prd, projects } = setup();
		expect(resolveResumeTarget("prd-3", projects, own)).toEqual({
			task: prd.getTask("PRD-3")!,
			project: "prd",
		});
	});

	test("an unknown own-prefix id misses on the upper form with why task", () => {
		const { own, projects } = setup();
		expect(resolveResumeTarget("velv-999", projects, own)).toEqual({
			why: "task",
			id: "VELV-999",
			project: "velv",
		});
	});

	test("resumeWhenMissReason ends with a given tail, else the reply tail", () => {
		const { own, projects } = setup();
		const miss = resolveResumeTarget("velv-999", projects, own);
		if ("task" in miss) throw new Error("velv-999 must miss");
		// The settle and the route name the miss's own id: the last form tried.
		expect(resumeWhenMissReason(miss.id, miss, "velv", TAIL)).toBe(
			`report_outcome's resumeWhenDone names #VELV-999, which is not a card in this project. ${TAIL}`,
		);
		expect(resumeWhenMissReason(miss.id, miss, "velv")).toBe(
			"report_outcome's resumeWhenDone names #VELV-999, which is not a card in this project. Reply to continue, or cancel the card.",
		);
		const nope = resolveResumeTarget("#nope-5", projects, own);
		if ("task" in nope) throw new Error("#nope-5 must miss");
		expect(resumeWhenMissReason(nope.id, nope, "velv", TAIL)).toBe(
			`report_outcome's resumeWhenDone names #NOPE-5, but no project NOPE exists on the board. ${TAIL}`,
		);
	});

	test("givenResumeField trims and treats a blank field as absent", () => {
		expect(givenResumeField(undefined)).toBeUndefined();
		expect(givenResumeField("")).toBeUndefined();
		expect(givenResumeField(" \t\n")).toBeUndefined();
		expect(givenResumeField(" 2026-12-20 ")).toBe("2026-12-20");
	});

	test("resumeIdCandidates lists the exact form first, then the upper form", () => {
		expect(resumeIdCandidates("#velv-414")).toEqual(["velv-414", "VELV-414"]);
		expect(resumeIdCandidates(" VELV-414 ")).toEqual(["VELV-414"]);
		expect(resumeIdCandidates("abcd1234")).toEqual(["abcd1234", "ABCD1234"]);
		// A blank between the `#`s drops with them.
		expect(resumeIdCandidates("# #velv-414")).toEqual(["velv-414", "VELV-414"]);
	});

	/** A PREFIX-n card id like the store's: an upper-case letter-and-digit handle of 1-8
	 * characters, then n >= 1. */
	const cardId = fc
		.tuple(
			fc.stringMatching(/^[A-Z0-9]{1,8}$/),
			fc.integer({ min: 1, max: 1_000_000 }),
		)
		.map(([prefix, n]) => `${prefix}-${n}`);
	const blanks = fc.constantFrom("", " ", "\t", "  ", "\u00a0");

	test("property: a decorated own card id resolves to that card", async () => {
		await fc.assert(
			fc.property(
				cardId.chain((id) =>
					fc.record({
						id: fc.constant(id),
						cased: fc.mixedCase(fc.constant(id)),
						hashes: fc.nat(3),
						lead: blanks,
						gap: blanks,
						trail: blanks,
					}),
				),
				({ id, cased, hashes, lead, gap, trail }) => {
					const card = task({ id, title: "the target" });
					const own = side("OWN", [card]);
					const decorated = `${lead}${"#".repeat(hashes)}${gap}${cased}${trail}`;
					expect(resolveResumeTarget(decorated, [own], own)).toEqual({
						task: card,
						project: "own",
					});
				},
			),
		);
	});

	test("property: resumeIdCandidates gives 1-2 forms, the first bare; givenResumeField is idempotent", async () => {
		const text = fc.oneof(
			fc.string(),
			fc.string({
				unit: fc.constantFrom("#", " ", "\t", "\u00a0", "v", "V", "-", "4"),
			}),
		);
		await fc.assert(
			fc.property(text, (s) => {
				const c = resumeIdCandidates(s);
				expect(c.length).toBeGreaterThanOrEqual(1);
				expect(c.length).toBeLessThanOrEqual(2);
				const first = c[0]!;
				expect(first.startsWith("#")).toBe(false);
				expect(first).toBe(first.trim());
				if (c.length === 2) expect(c[1]).toBe(first.toUpperCase());
				const given = givenResumeField(s);
				expect(givenResumeField(given)).toBe(given);
				if (given !== undefined) expect(given).toBe(given.trim());
			}),
			// A `#`, a blank, then another `#`: the first form must still drop them all.
			{ examples: [["# #velv-414"]] },
		);
	});
});

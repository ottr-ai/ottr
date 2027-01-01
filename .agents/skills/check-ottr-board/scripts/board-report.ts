// check-ottr-board steps 2-3 as code: list the open cards, apply the verdict table, read
// the holds, the log ages, the gate-slot view, the asked questions and the main
// checkouts. Prints markdown.
// Board mode: bun <skill-dir>/scripts/board-report.ts (inside ottr-server-1). Host mode:
//   docker exec -i ottr-server-1 bun - < <skill-dir>/scripts/board-report.ts
// Read-only: only GET requests, stat, git status and the read-only inspectMainCheckout
// and ownerFindings (src/mainCheckout.ts). SKILL.md step 3 holds the verdict
// table this file implements — change both in the same commit.
import { existsSync, statSync } from "node:fs";

export type Asked = {
	question: string;
	/** Carried by every real AskQuestion (src/types.ts); the report prints options only. */
	multi?: boolean;
	options?: { label?: string }[];
	recommended?: number | null;
};

export type Card = {
	id: string;
	project: string;
	title?: string;
	stage: string;
	state: string;
	needsReason?: string | null;
	asked?: Asked[] | null;
	dependsOn?: string[];
	holdUntil?: number | null;
	/** Tracked resume wait a needs_you park carries (docs/specs/resume-waits.md). */
	resumeAfter?: number | null;
	resumeWhenDone?: string | null;
	cancelledAt?: number | null;
	followUpOf?: string | null;
	createdAt?: number;
	/** Carried by real TaskCard rows (src/types.ts); a lead parked for its review's validation run. */
	waitsValidation?: boolean;
	updatedAt?: number;
	/** Epoch ms the card's live turn started (TaskCard.runStartedAt, src/types.ts);
	 * present only while a turn runs. The gate-wait proof reads it. */
	runStartedAt?: number;
	/** Carried by real TaskCard rows (src/types.ts); mergeHold's isReview reads them. */
	kind?: string;
	releaseVersion?: string | null;
	/** The lead fields leadValidationHold reads. Wire rows (GET /api/state)
	 * stamp `sandboxLead` and ship no prompt; a store row reads the prompt tag. */
	prompt?: string;
	validatedAt?: number | null;
	sandboxLead?: true;
};

export type Project = {
	name: string;
	path: string;
	gitless?: boolean;
	/** The resolved integration target (src/types.ts ProjectView), e.g. "origin/main"; null = unresolved. */
	target?: string | null;
	/** The project's configured id handle (src/types.ts taskPrefix): the fact
	 * the dependency resolver matches, never inferred from card ids. */
	taskPrefix: string;
	/** The main guard's hold per project (src/types.ts ProjectView.mainHold):
	 * the tip `main` waits on and the card that moved it. Absent on older
	 * servers. */
	mainHold?: { tip: string; at: number; by?: string } | null;
	/** The project's settings (src/types.ts ProjectSettings), the fields this
	 * report reads. maxParallel caps the omp processes the project runs at
	 * once; null or absent (an older server) = no cap. */
	settings?: { maxParallel?: number | null } | null;
};

/** The compact card index the state ships next to tasks: every card
 * of every project, done and cancelled included, with no Done window. The field
 * list mirrors the frame's CardRef (src/types.ts), minus prOccurrence, which
 * this report never reads. depsOpen resolves against it; the report's other
 * reads stay on the windowed tasks. */
export type CardRef = {
	id: string;
	project: string;
	sessionTitle: string;
	kind: string;
	stage: string;
	state: string;
	releaseVersion?: string | null;
	lead?: true;
	leadAtDone?: boolean;
	cancelledAt?: number | null;
	createdAt: number;
	updatedAt: number;
	doneAt?: number | null;
	followUpOf?: string | null;
	followUpOfProject?: string | null;
	asked?: Asked[] | null;
	dependsOn?: string[];
};

/** One supervisor host-fault finding (src/types.ts HostFault), the fields the report prints. */
export type HostFault = {
	host: string;
	kind: string;
	text: string;
	repaired: boolean;
};

/** The fields of GET /api/state the report reads; the real answer carries more. */
export type BoardState = {
	tasks: Card[];
	/** Every card of every project, no Done window. */
	allCards: CardRef[];
	projects: Project[];
	maxTotal: number | null;
	drainUntil: number | null;
	/** The supervisor's host-fault findings; absent on an older server. */
	hostFaults?: HostFault[];
};

/** The holder row of GET /api/gate-slot (GateSlotHolder in src/gateSlot.ts):
 * the one turn that holds the host gate slot now. Loose mirror: the report
 * only prints the fields. */
export type GateSlotHolder = {
	project: string;
	task: string;
	turn: number;
	class: string;
	acquiredAt: number;
};

/** One waiter row of GET /api/gate-slot (GateSlotQueueRow in src/gateSlot.ts).
 * mode "poll" is a live acquire loop's reservation; mode "queue" is a turn
 * that ended into the board queue. requestedAt is the row's oldest request:
 * the store keeps it across re-requests, so it bounds the waiter's whole wait. */
export type GateSlotQueueRow = {
	slotId?: string;
	project: string;
	task: string;
	turn: number;
	class: string;
	mode: string;
	requestedAt?: number;
	claimedAt?: number | null;
};

/** The answer of GET /api/gate-slot (GateSlotView in src/gateSlot.ts), fetched
 * once per report run: it tells a live gate-slot wait from a stalled log. */
export type GateSlotView = {
	holder: GateSlotHolder | null;
	/** Every holder row of the multi-holder gate slot; absent in payloads from
	 * a board before the second-suite-slot change (docs/specs/full-suite-slot.md,
	 * "Second suite slot setting"). */
	holders?: GateSlotHolder[];
	queue: GateSlotQueueRow[];
};

export type Facts = {
	now: number;
	logAgeS: number | null;
	hold: string | null;
	/** leadValidationHold's text for this card, computed in report(); null
	 * when the card is no queued pending sandbox lead (or the scheduler import failed). */
	leadHold: string | null;
	/** The project's main hold (ProjectView.mainHold on GET /api/state),
	 * computed in report() as the note text; null when the project is
	 * unknown or holds nothing. */
	mainHold: string | null;
	depsOpen: string[];
	drain: boolean;
	capFull: boolean;
	/** The project cap's hold note for this card (settings.maxParallel full),
	 * null when the project has no cap or a slot is free. */
	projectCap: string | null;
	/** The board's cards. The queued merge scans them for a merge turn of the same
	 * project that runs or prepares: the scheduler runs one merge per project. */
	cards: Card[];
	/** The gate-slot view (GET /api/gate-slot), fetched once per report run;
	 * null when the fetch failed, the answer is malformed, or the caller predates
	 * the read. A runningVerdict gate-wait excuse needs it. */
	gate?: GateSlotView | null;
};

const IDLE_LIMIT_S = 20 * 60; // skill step 3: a run is stuck when its log does not grow for 20 minutes
// The gate-slot acquire loop's bounds (extension/tracker.ts, gateSlotAcquireArgs and
// gateSlotAcquire): the default budgetSeconds (2400 s) is the total wait budget, and
// each request long-polls at most one step (waitSeconds, capped at 240 s). A queued
// answer costs its whole step against the budget and the loop stops once the spent
// steps reach it, so the last request can run one step past the budget. A quiet wait
// at or past budget + step is beyond what the report can prove, so it stays stuck.
const GATE_BUDGET_MS = 2_400_000;
const GATE_STEP_MS = 240_000;
/** The longest live acquire wait the report excuses. It mirrors GATE_WAIT_BOUND_MS in
 * src/gateSlot.ts, the stale-turn pass's bound for the same wait; a test pins both. */
export const GATE_WAIT_BOUND_MS = GATE_BUDGET_MS + GATE_STEP_MS;
const APPROVAL = [
	/^Update card:/,
	/^Fork-research-born task:/,
	/Accept to start it, edit the prompt first, or cancel to decline\.?$/,
	/Accept starts it\. Edit task changes the prompt first\. Cancel task declines it\.?$/,
];
// A park that names its own resume condition waits by design (for example a release-line date or two reviews).
const WAITS = [
	/^Please resume .* after /,
	/^Please resume .* when /,
	/^Re-run this card's .* after /,
];
const FINDINGS = /waiting for the review's findings/;
// A posted PR review parks its card at in_progress/idle while the pull request stays open.
const PR_POSTED = /^Review posted; /;
const AHEAD = /ahead \d+/;

// Skill step 4 "Sign -> Cause -> Fix" as data: the first match gives the hint.
const SIGNS: [RegExp, string][] = [
	[
		/Reported answered, but the branch has \d+ commit/,
		"research card with commits: POST /unmark-research if the commits are the card's work",
	],
	[
		/Reported ready, but git shows|Kept the worktree: uncommitted/,
		"uncommitted files: read git status, reply to move scratch out and commit",
	],
	[
		/finished without calling report_outcome/,
		'early stop: read the log end, reply "Continue the task, then call report_outcome."',
	],
	[
		/^Tracker error:/,
		"board exception: read the message and docker logs --since 2h ottr-server-1",
	],
	[
		/^Release failed:/,
		"release command failed: read its output in the log, fix, reply to retry",
	],
	[
		/work check failed twice|review check failed twice/,
		"check model failed: read the check lines; when the provider works, reply to run it again",
	],
	[
		/work check blocked the merge a third time|diverging/i,
		"repeated blockers: read them; a review-only blocker after approval -> merge-anyway, else ask the user",
	],
	[
		/usage limit|rate limit|429/i,
		"provider limit: check for a hold until the reset",
	],
	[/out of memory|OOM/i, "worker OOM: reply to continue once"],
	[/^Prompt gate:/, "prompt gate: collect the questions for the user"],
];

/** A verdict table cell: the verdict word and its note. */
type Verdict = { verdict: string; note: string };

/** True when t runs or prepares, the two live states of a turn. */
const runsOrPrepares = (t: Card) =>
	t.state === "running" || t.state === "preparing";

/** The needs_you branch: question when the card asks, decision on the APPROVAL table,
 * waits on the WAITS table, stuck with the first matching SIGNS hint otherwise. */
function needsYouVerdict(c: Card, r: string): Verdict {
	if ((c.asked?.length ?? 0) > 0) return { verdict: "question", note: "" };
	if (APPROVAL.some((re) => re.test(r)))
		return { verdict: "decision", note: "" };
	if (typeof c.resumeAfter === "number")
		return {
			verdict: "waits",
			note: `resumes after ${new Date(c.resumeAfter).toISOString()}`,
		};
	if (typeof c.resumeWhenDone === "string" && c.resumeWhenDone !== "")
		return {
			verdict: "waits",
			note: `resumes when #${c.resumeWhenDone} is done`,
		};
	if (WAITS.some((re) => re.test(r)))
		return {
			verdict: "waits",
			note: "reason names a resume condition; no tracked auto-resume",
		};
	return {
		verdict: "stuck",
		note: SIGNS.find(([re]) => re.test(r))?.[1] ?? "unknown sign: diagnose",
	};
}

/** The waited time in ms when row r proves card c is in a live, bounded gate-slot
 * acquire wait, else null. The row must be a poll reservation of c's CURRENT turn
 * requested inside the acquire bound. The proof reads board-owned facts only:
 * - the wire card carries no turn id, so the turn is proved by time: requestedAt is
 *   the row's first request (the store keeps the oldest value across re-requests),
 *   and a first request at or after runStartedAt (the live turn's start on
 *   GET /api/state) was written by the live turn. The acquire route refuses a stale
 *   turn's request and the store moves a row's turn only forward, so the row then
 *   names this turn;
 * - requestedAt is the wait's start: a wait younger than GATE_WAIT_BOUND_MS is inside
 *   the loop's budget plus its last step; at or past it the loop has ended and the
 *   quiet log needs another cause.
 * Anything the state cannot prove gives null and the verdict stays stuck: a missing or
 * non-finite stamp, a preparing card (no runStartedAt), a row older than the turn, and
 * a stamp in the future (its negative wait would pass every upper bound). */
function liveGateWaitMs(
	c: Card,
	r: GateSlotQueueRow,
	now: number,
): number | null {
	const { requestedAt } = r;
	const started = c.runStartedAt;
	if (typeof requestedAt !== "number" || !Number.isFinite(requestedAt))
		return null;
	if (typeof started !== "number" || !Number.isFinite(started)) return null;
	if (requestedAt < started) return null;
	const waitedMs = now - requestedAt;
	return waitedMs >= 0 && waitedMs < GATE_WAIT_BOUND_MS ? waitedMs : null;
}

/** The running/preparing branch: stuck when the log is idle past the limit.
 * One exception: when the gate view holds a poll reservation of this card's
 * current turn inside the acquire bound, the verdict is a bounded wait that names
 * the live holder. A granted slot never excuses the quiet log: a past queue row
 * must not hide that stall. */
function runningVerdict(c: Card, f: Facts): Verdict {
	const a = f.logAgeS;
	if (a === null || a <= IDLE_LIMIT_S)
		return {
			verdict: "OK",
			note: a === null ? "no log yet" : `log ${a}s old`,
		};
	const idleNote = `log idle ${Math.round(a / 60)} min`;
	// The holders list; a payload from before the second-suite-slot change
	// (docs/specs/full-suite-slot.md) degrades to its single holder field.
	const holders =
		f.gate?.holders ?? (f.gate?.holder != null ? [f.gate.holder] : []);
	const own = holders.find((h) => h.project === c.project && h.task === c.id);
	if (own !== undefined)
		return {
			verdict: "stuck",
			note: `${idleNote}; the card holds the gate slot (turn ${own.turn}, class ${own.class})`,
		};
	const row = f.gate?.queue.find(
		(r) => r.mode === "poll" && r.project === c.project && r.task === c.id,
	);
	const waitedMs = row === undefined ? null : liveGateWaitMs(c, row, f.now);
	if (row === undefined || waitedMs === null)
		return { verdict: "stuck", note: idleNote };
	const holderPart =
		holders.length === 0
			? "slot free"
			: `held by ${holders
					.map(
						(h) => `${h.project}/${h.task} turn ${h.turn} (class ${h.class})`,
					)
					.join(", ")}`;
	return {
		verdict: "waits",
		note: `gate slot wait (class ${row.class}): ${holderPart}; waited ${Math.round(waitedMs / 60_000)}m of ${GATE_BUDGET_MS / 60_000}m budget`,
	};
}

/** True when t is another merge turn of c's project that runs or prepares. */
function otherRunningMerge(c: Card, t: Card): boolean {
	return (
		t.id !== c.id &&
		t.cancelledAt === null &&
		t.project === c.project &&
		t.stage === "merging" &&
		runsOrPrepares(t)
	);
}

/** The per-project running counts (pickRunnable's slot math): every live card
 * that runs or prepares, whatever its stage — a backlog card running aside
 * still holds its slot. Cancelled and settled cards never run. */
function runningByProject(tasks: Card[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const t of tasks) {
		if (t.cancelledAt === null && runsOrPrepares(t))
			counts.set(t.project, (counts.get(t.project) ?? 0) + 1);
	}
	return counts;
}

/** The project cap's hold note per project (settings.maxParallel), null when
 * the project has no cap or a slot is free. */
function projectCapNotes(
	projects: Project[],
	running: ReadonlyMap<string, number>,
): Map<string, string | null> {
	const notes = new Map<string, string | null>();
	for (const p of projects) {
		const cap = p.settings?.maxParallel;
		if (typeof cap !== "number") {
			notes.set(p.name, null);
			continue;
		}
		const run = running.get(p.name) ?? 0;
		notes.set(
			p.name,
			run >= cap
				? `queued: project cap (maxParallel ${cap}, ${run} running)`
				: null,
		);
	}
	return notes;
}

/** Every hold that keeps the queued card waiting, in note order. An empty list
 * means no hold explains the wait. */
function queuedHolds(c: Card, f: Facts): string[] {
	const hu = c.holdUntil;
	// The scheduler runs one merge per project (mergeSlot returns null while a
	// merge turn runs), so a queued merge waits for it by design.
	const runsMerge =
		c.stage === "merging"
			? f.cards.find((t) => otherRunningMerge(c, t))
			: undefined;
	return [
		f.drain && "drain",
		f.capFull && "cap full",
		f.projectCap,
		f.depsOpen.length > 0 && `waits for ${f.depsOpen.join(",")}`,
		hu !== null &&
			hu !== undefined &&
			hu > f.now &&
			`holdUntil ${new Date(hu).toISOString()}`,
		f.hold,
		f.leadHold,
		runsMerge && `a merge runs: ${runsMerge.id}`,
		f.mainHold,
	].filter((h): h is string => Boolean(h));
}

/** The queued branch: OK with the hold notes when a hold explains the wait, check
 * when none does. */
function queuedVerdict(c: Card, f: Facts): Verdict {
	if (c.waitsValidation === true) {
		// A finished run that left the lead waiting is one decision: the card
		// itself holds the causes (a question card, a cancelled review, a
		// blocked or deployment answer), so the report names no separate one.
		if (typeof c.validatedAt === "number")
			return {
				verdict: "decision",
				note: `its validation run ended on ${new Date(c.validatedAt).toISOString().slice(0, 10)} and left it blocked: open the card and decide`,
			};
		return {
			verdict: "waits",
			note: `waits for validation (review #${c.followUpOf ?? "?"})`,
		};
	}
	const holds = queuedHolds(c, f);
	return holds.length > 0
		? { verdict: "OK", note: holds.join("; ") }
		: { verdict: "check", note: "queued with no hold found" };
}

export function verdict(c: Card, f: Facts): { verdict: string; note: string } {
	const r = c.needsReason ?? "";
	if (c.state === "needs_you") return needsYouVerdict(c, r);
	if (runsOrPrepares(c)) return runningVerdict(c, f);
	if (c.state === "queued") return queuedVerdict(c, f);
	if (
		c.stage === "merging" &&
		c.state === "idle" &&
		FINDINGS.test(r + (f.hold ?? ""))
	)
		return { verdict: "OK", note: "release waits for its findings" };
	if (c.stage === "in_progress" && c.state === "idle" && PR_POSTED.test(r))
		return {
			verdict: "waits",
			note: "posted PR review; waits for the pull request to merge or close",
		};
	if (c.stage === "backlog" && c.state === "idle")
		return { verdict: "OK", note: "backlog" };
	return { verdict: "stuck", note: `state ${c.stage}/${c.state}` };
}

/** The dynamic import is the point: the specifier is runtime-selected — the server image
 * mounts the app at /app, a checkout resolves the repo root relative to this file (and a
 * `bun - < script` stdin run has no file URL to resolve against). A static import can only
 * name one of the two layouts. */
export const SCHEDULER_CANDIDATES: string[] = [
	"/app/src/scheduler.ts",
	new URL("../../../../src/scheduler.ts", import.meta.url).href,
];

/** Same layouts as SCHEDULER_CANDIDATES, for the main checkout findings; the
 * import is dynamic for the same reason: the specifier is runtime-selected. */
export const MAIN_CHECKOUT_CANDIDATES: string[] = [
	"/app/src/mainCheckout.ts",
	new URL("../../../../src/mainCheckout.ts", import.meta.url).href,
];

/** inspectMainCheckout's, ownerFindings' and describeFinding's shapes (src/mainCheckout.ts);
 * the findings stay opaque here: only describeFinding reads them. `owners` is null when the
 * module predates ownerFindings. */
type MainCheckout = {
	inspect: (mainPath: string, branch: string) => Promise<unknown[]>;
	owners: ((project: string, mainPath: string) => unknown[]) | null;
	describe: (project: string, f: unknown) => string;
};

/** Loads the main checkout reads from the first candidate that exports both; the
 * collected errors when none does. */
async function resolveMainCheckout(
	candidates: readonly string[],
): Promise<MainCheckout | { error: string }> {
	const errors: string[] = [];
	for (const c of candidates) {
		try {
			const mod = (await import(c)) as Record<string, unknown>;
			if (
				typeof mod.inspectMainCheckout !== "function" ||
				typeof mod.describeFinding !== "function"
			) {
				errors.push(`${c}: no inspectMainCheckout/describeFinding export`);
				continue;
			}
			return {
				inspect: mod.inspectMainCheckout as MainCheckout["inspect"],
				owners:
					typeof mod.ownerFindings === "function"
						? (mod.ownerFindings as NonNullable<MainCheckout["owners"]>)
						: null,
				describe: mod.describeFinding as MainCheckout["describe"],
			};
		} catch (e) {
			errors.push(`${c}: ${String(e).slice(0, 120)}`);
		}
	}
	return { error: errors.join("; ") };
}

/** mergeHold's shape (src/scheduler.ts); the cards here are the report's loose Card view. */
export type MergeHold = (
	tasks: Card[],
	merge: {
		id: string;
		stage: string;
		state: string;
		pushRetries?: number;
		pendingBy?: string | null;
	},
	o?: { now?: number },
) => string | null;

/** leadValidationHold's shape (src/scheduler.ts) over the same loose view. */
export type LeadHold = (lead: Card) => string | null;

/** One review hold as reviewHoldsFor returns it (src/scheduler.ts, docs/specs/review-hold-throughput.md). */
export type ReviewHoldDetail = {
	reviewId: string;
	hold: string;
	since: number;
	capAt: number | null;
};

/** reviewHoldsFor's shape; null when the loaded scheduler predates the review-hold cap — the report
 * then falls back to the bare mergeHold strings. */
export type ReviewHoldsFor = (
	tasks: Card[],
	merge: { id: string },
	now?: number,
) => ReviewHoldDetail[];

/** Loads mergeHold, leadValidationHold and reviewHoldsFor from the first candidate that
 * imports; nulls with the collected errors when none does — report() prints the errors
 * and renders the rest without the scheduler holds. */
export async function resolveMergeHold(candidates: readonly string[]): Promise<{
	mergeHold: MergeHold | null;
	leadHold: LeadHold | null;
	reviewHoldsFor: ReviewHoldsFor | null;
	error: string;
}> {
	const errors: string[] = [];
	for (const c of candidates) {
		try {
			const mod = (await import(c)) as Record<string, unknown>;
			if (typeof mod.mergeHold !== "function") {
				errors.push(`${c}: no mergeHold export`);
				continue;
			}
			return {
				mergeHold: mod.mergeHold as MergeHold,
				leadHold:
					typeof mod.leadValidationHold === "function"
						? (mod.leadValidationHold as LeadHold)
						: null,
				reviewHoldsFor:
					typeof mod.reviewHoldsFor === "function"
						? (mod.reviewHoldsFor as ReviewHoldsFor)
						: null,
				error: "",
			};
		} catch (e) {
			errors.push(`${c}: ${String(e).slice(0, 120)}`);
		}
	}
	return {
		mergeHold: null,
		leadHold: null,
		reviewHoldsFor: null,
		error: errors.join("; "),
	};
}

/** A hold duration as one short token: Xm below an hour, one-decimal hours below the
 * 48 h cap, one-decimal days past it. Non-finite input (a card without createdAt) gives null. */
export function holdDuration(ms: number): string | null {
	if (!Number.isFinite(ms) || ms < 0) return null;
	const m = Math.round(ms / 60_000);
	if (m < 60) return `${m}m`;
	const h = ms / 3_600_000;
	if (h < 48) return `${h.toFixed(1)}h`;
	return `${(ms / 86_400_000).toFixed(1)}d`;
}

const ORDER: Record<string, number> = {
	stuck: 0,
	check: 1,
	question: 2,
	decision: 3,
	waits: 4,
	OK: 5,
};

const cell = (x: string) =>
	x.replaceAll("|", "/").replaceAll("\n", " ").slice(0, 140);

/** One report table row before rendering: the card and its verdict. */
type Row = { c: Card; v: Verdict };

/** The table's sort: verdict order (ORDER, unknown verdicts as OK), then card id. */
const byVerdictThenId = (a: Row, b: Row) =>
	(ORDER[a.v.verdict] ?? 5) - (ORDER[b.v.verdict] ?? 5) ||
	a.c.id.localeCompare(b.c.id);

/** The card's log age in seconds, null when the card has no log file yet. */
function logAgeSeconds(c: Card, now: number): number | null {
	const log = `/data/${c.project}/logs/${c.id}.log`;
	return existsSync(log)
		? Math.round((now - statSync(log).mtimeMs) / 1000)
		: null;
}
/** One queued merge's hold note: the hold string mergeHold returns, enriched with the
 * holding review, the held time and the cap when the loaded scheduler exposes
 * reviewHoldsFor (the review-hold cap). Records the hold for the Open reviews section.
 * Null for other cards than merging ones or when no scheduler loaded. */
function holdNote(
	c: Card,
	sameProject: Card[],
	now: number,
	mergeHold: MergeHold,
	reviewHoldsFor: ReviewHoldsFor | null,
	holdByReview: Map<
		string,
		{ count: number; d: ReviewHoldDetail; project: string }
	>,
): string | null {
	try {
		const hold = mergeHold(sameProject, c, { now });
		const d = (reviewHoldsFor?.(sameProject, c, now) ?? [])[0];
		if (d === undefined) return hold;
		const dur = holdDuration(now - d.since);
		const note =
			d.hold +
			(dur !== null
				? ` (review ${d.reviewId}, held ${dur}${
						d.capAt !== null
							? `, cap frees at ${new Date(d.capAt).toISOString()}`
							: ", no cap"
					})`
				: "");
		if (c.state === "queued") {
			const seen = holdByReview.get(d.reviewId);
			holdByReview.set(d.reviewId, {
				count: (seen?.count ?? 0) + 1,
				d,
				project: c.project,
			});
		}
		return note;
	} catch (e) {
		return `hold unknown: ${String(e).slice(0, 80)}`;
	}
}

/** leadValidationHold's hold for the card c, null when the loader
 * found no scheduler, an error note in place of the hold when it throws. */
function leadHoldFor(c: Card, leadHold: LeadHold | null): string | null {
	if (leadHold === null) return null;
	try {
		return leadHold(c);
	} catch (e) {
		return `lead hold unknown: ${String(e).slice(0, 80)}`;
	}
}

/** The card's dependencies that are neither done nor cancelled, unknown ids included,
 * resolved against allCards project-qualified: ids are unique per project, so a same-id
 * card in another project never
 * answers a local dependency, and a done dep outside the windowed tasks never reads
 * as open. A miss falls to the configured id-handle walk, so a foreign done
 * dependency counts as done. */
function openDeps(
	c: Card,
	byId: Map<string, CardRef>,
	prefixOf: Map<string, string>,
): string[] {
	return (c.dependsOn ?? []).filter((d) => {
		let t = byId.get(`${c.project}\u0000${d}`);
		if (t === undefined) {
			const m = /^([A-Z0-9]{1,8})-(\d+)$/.exec(d);
			const prefix = m === null ? undefined : m[1];
			if (prefix !== undefined) {
				const foreign = [...prefixOf].find(
					([name, pfx]) => pfx === prefix && name !== c.project,
				);
				if (foreign !== undefined) t = byId.get(`${foreign[0]}\u0000${d}`);
			}
		}
		return t === undefined || (t.stage !== "done" && t.cancelledAt === null);
	});
}

/** One numbered asked question, options rendered as [a | b] with the recommended
 * one starred. */
function askedLine(q: Asked, i: number): string {
	const options = q.options?.length
		? ` [${q.options
				.map((o, j) => (j === q.recommended ? "*" : "") + (o.label ?? ""))
				.join(" | ")}]`
		: "";
	return `${i + 1}. ${q.question}${options}`;
}

/** The checkout line for one project: gitless note, git failure, or branch status. */
function checkoutLine(p: Project): string {
	if (p.gitless) return `- ${p.name}: gitless`;
	const r = Bun.spawnSync([
		"git",
		"-C",
		p.path,
		"status",
		"--porcelain",
		"--branch",
	]);
	if (r.exitCode !== 0)
		return `- ${p.name}: git status failed: ${r.stderr.toString().trim().slice(0, 120)}`;
	const [head, ...files] = r.stdout.toString().trim().split("\n");
	if (head === undefined) return `- ${p.name}: clean`;
	const flag = AHEAD.test(head)
		? " **ahead: check for a failed server push (skill step 4)**"
		: "";
	return `- ${p.name}: ${head}${files.length > 0 ? ` DIRTY: ${files.join(" ; ")}` : " clean"}${flag}`;
}

/** The branch the findings read: the board's resolved origin/<branch> target; a state
 * without the field falls back to the checked-out branch. Null = no origin target. */
function findingBranch(p: Project): string | null {
	if (p.target !== undefined) {
		const t = p.target ?? "";
		return t.startsWith("origin/") ? t.slice("origin/".length) : null;
	}
	const r = Bun.spawnSync([
		"git",
		"-C",
		p.path,
		"symbolic-ref",
		"--short",
		"HEAD",
	]);
	return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

/** The "Main checkout findings" section: the supervisor's own reads of each git
 * project's main checkout (inspectMainCheckout, then the owner read), one line per
 * finding. It repairs nothing. */
async function mainFindingsSection(projects: Project[]): Promise<string[]> {
	const out = ["", "## Main checkout findings"];
	const mc = await resolveMainCheckout(MAIN_CHECKOUT_CANDIDATES);
	if ("error" in mc) {
		out.push(
			`WARNING: main checkout findings unknown (mainCheckout import failed: ${mc.error.slice(0, 120)})`,
		);
		return out;
	}
	if (mc.owners === null)
		out.push(
			"WARNING: owner checks unavailable (the mainCheckout module has no ownerFindings export)",
		);
	for (const p of projects) {
		if (p.gitless) continue;
		const branch = findingBranch(p);
		const findings: unknown[] = [
			...(branch === null ? [] : await mc.inspect(p.path, branch)),
			...(mc.owners?.(p.name, p.path) ?? []),
		];
		if (branch === null)
			out.push(`- ${p.name}: no origin target, not inspected`);
		else if (findings.length === 0) out.push(`- ${p.name}: no findings`);
		for (const f of findings) out.push(`- ${mc.describe(p.name, f)}`);
	}
	return out;
}

/** The "Open reviews holding merges" section: per holding review, the count of queued
 * merges it gates, its hold string, how long it has held, and when the cap frees the
 * merges (the review-hold cap). Empty while no queued merge names a holding review. */
function openReviewsSection(
	holdByReview: Map<
		string,
		{ count: number; d: ReviewHoldDetail; project: string }
	>,
	now: number,
): string[] {
	if (holdByReview.size === 0) return [];
	const out: string[] = ["", "## Open reviews holding merges"];
	const held = [...holdByReview.entries()].sort(
		(a, b) => b[1].count - a[1].count,
	);
	for (const [id, h] of held) {
		const cap =
			h.d.capAt !== null ? new Date(h.d.capAt).toISOString() : "no cap";
		const frees = h.d.capAt !== null && h.d.capAt <= now;
		out.push(
			`- ${h.project}/${id}: holds ${h.count} queued merge${h.count === 1 ? "" : "s"} — "${h.d.hold}" held ${holdDuration(now - h.d.since) ?? "unknown time"} (cap: ${cap}${frees ? ", EXPIRED — the next merge slot ignores it" : ""}).`,
		);
	}
	return out;
}

/** The "Host faults" section: one line per finding, "none" for an empty list, and
 * "unknown" when an older board sends no hostFaults field. */
function hostFaultsSection(faults: HostFault[] | undefined): string[] {
	const out = ["", "## Host faults"];
	if (faults === undefined) out.push("unknown (the board sends no hostFaults)");
	else if (faults.length === 0) out.push("none");
	for (const f of faults ?? [])
		out.push(
			`- ${f.host} ${f.kind}: ${f.text}${f.repaired ? " (repaired)" : ""}`,
		);
	return out;
}

/** `gate` is the GET /api/gate-slot answer and `logAge` the card-log reader; both are
 * injection seams for tests, and a plain run passes the real fetch's answer and
 * leaves the reader at its default. */
export async function report(
	s: BoardState,
	now: number,
	gate?: GateSlotView | null,
	logAge: (c: Card, now: number) => number | null = logAgeSeconds,
): Promise<string> {
	// One unreadable or shape-broken gate view reads as no view: the verdicts
	// then keep the stuck rule, because liveGateWaitMs proves nothing without it.
	const gateView = Array.isArray(gate?.queue) ? gate : null;
	const open = s.tasks.filter(
		(t) =>
			t.cancelledAt === null && t.stage !== "done" && t.stage !== "backlog",
	);
	// Dependency ids resolve against allCards, project-qualified: ids are
	// unique per project, so a same-id card in another project must never answer a
	// local dependency, and a done dep outside the windowed tasks must not read as open.
	const byId = new Map(s.allCards.map((t) => [`${t.project}\u0000${t.id}`, t]));
	// The prefix walk matches each project's CONFIGURED id handle (taskPrefix
	// on s.projects, the same facts the UI's resolver reads): a project's
	// older card ids never redefine its handle.
	const prefixOf = new Map<string, string>();
	for (const p of s.projects) {
		if (p.taskPrefix !== undefined && !prefixOf.has(p.name))
			prefixOf.set(p.name, p.taskPrefix);
	}
	const {
		mergeHold,
		leadHold: leadHoldOf,
		reviewHoldsFor,
		error,
	} = await resolveMergeHold(SCHEDULER_CANDIDATES);
	const running = open.filter(runsOrPrepares).length;
	const drain = s.drainUntil !== null && s.drainUntil > now;
	// The cap holds read the live running counts (the scheduler's slot math
	// counts every live card), never the report's filtered rows: a backlog
	// card running aside fills the project and board caps the same way.
	const liveRunning = runningByProject(s.tasks);
	const liveRunningTotal = [...liveRunning.values()].reduce((a, n) => a + n, 0);
	const projectCapOf = projectCapNotes(s.projects, liveRunning);
	const out: string[] = [];
	out.push(
		`Board at ${new Date(now).toISOString()}: ${open.length} open, ${running} running, maxTotal ${s.maxTotal}, drain ${drain ? new Date(s.drainUntil ?? 0).toISOString() : "none"}.`,
	);
	if (mergeHold === null)
		out.push(
			`WARNING: scheduler holds unknown (scheduler import failed: ${error.slice(0, 120)})`,
		);
	out.push(
		"",
		"| Card | Stage/state | Verdict | Note | Reason |",
		"|---|---|---|---|---|",
	);
	const questions: string[] = [];
	/** The active review holds per holding review, for the Open reviews section. */
	const holdByReview = new Map<
		string,
		{ count: number; d: ReviewHoldDetail; project: string }
	>();
	// The main guard's hold per project (ProjectView.mainHold), one note per
	// project that every queued card it gates shares. A project without the
	// field (an older server) reads as no hold.
	const mainHoldOf = new Map(
		s.projects.map((p): [string, string | null] => [
			p.name,
			p.mainHold
				? `main hold at ${p.mainHold.tip.slice(0, 7)}${
						p.mainHold.by !== undefined
							? ` (card ${p.mainHold.by} moved it)`
							: ""
					}`
				: null,
		]),
	);
	const rows = open
		.map((c) => {
			// The complete project set from allCards, shaped for
			// mergeHold's review reads: a done release or finding outside the
			// window neither holds nor frees by accident, and leadAtDone rides
			// real (a promoted lead holds nothing after its review finished). The
			// loaded rows come first and win, so open cards keep their wide fields.
			const loaded = s.tasks.filter((t) => t.project === c.project);
			const loadedIds = new Set(loaded.map((t) => t.id));
			const sameProject: Card[] = [
				...loaded,
				...s.allCards
					.filter((t) => t.project === c.project && !loadedIds.has(t.id))
					.map((t) => ({
						...t,
						title: t.sessionTitle,
						leadAtDone: t.leadAtDone ?? false,
					})),
			];
			const hold =
				mergeHold !== null && c.stage === "merging"
					? holdNote(
							c,
							sameProject,
							now,
							mergeHold,
							reviewHoldsFor,
							holdByReview,
						)
					: null;
			const v = verdict(c, {
				now,
				logAgeS: logAge(c, now),
				hold,
				leadHold: leadHoldFor(c, leadHoldOf),
				mainHold: mainHoldOf.get(c.project) ?? null,
				depsOpen: openDeps(c, byId, prefixOf),
				drain,
				capFull: s.maxTotal !== null && liveRunningTotal >= s.maxTotal,
				projectCap: projectCapOf.get(c.project) ?? null,
				cards: s.tasks,
				gate: gateView,
			});
			if (v.verdict === "question")
				questions.push(
					`### ${c.project}/${c.id}: ${(c.title ?? "").slice(0, 90)}`,
					...(c.asked ?? []).map(askedLine),
				);
			return { c, v };
		})
		.sort(byVerdictThenId);
	for (const { c, v } of rows)
		out.push(
			`| ${c.project}/${c.id} ${cell((c.title ?? "").slice(0, 50))} | ${c.stage}/${c.state} | ${v.verdict} | ${cell(v.note)} | ${cell(c.needsReason ?? "")} |`,
		);
	// A backlog card parked at needs_you can also ask: its questions land in
	// the Questions section without a table row or an open-count change.
	for (const c of s.tasks) {
		if (c.stage !== "backlog" || c.state !== "needs_you") continue;
		if (c.cancelledAt != null) continue;
		if ((c.asked?.length ?? 0) === 0) continue;
		questions.push(
			`### ${c.project}/${c.id}: ${(c.title ?? "").slice(0, 90)}`,
			...(c.asked ?? []).map(askedLine),
		);
	}
	if (holdByReview.size > 0) out.push(...openReviewsSection(holdByReview, now));
	out.push("", "## Main checkouts");
	for (const p of s.projects) out.push(checkoutLine(p));
	out.push(...(await mainFindingsSection(s.projects)));
	out.push(...hostFaultsSection(s.hostFaults));
	if (questions.length > 0) out.push("", "## Questions", ...questions);
	return out.join("\n");
}

async function main() {
	const port =
		process.env.PORT ??
		(process.env.OTTR_BOARD_URL !== undefined
			? new URL(process.env.OTTR_BOARD_URL).port
			: undefined);
	if (port === undefined || port === "")
		throw new Error("no board to ask: set PORT or OTTR_BOARD_URL");
	const res = await fetch(`http://127.0.0.1:${port}/api/state`);
	if (!res.ok) throw new Error(`GET /api/state answered ${res.status}`);
	const s = (await res.json()) as BoardState;
	// One detail read per queued waiting lead: only those rows reach the lead
	// verdict, and the wire row carries no run answer. Only a successful read
	// of a finished run (still waiting, not cancelled, validatedAt set) gives
	// the blocked decision. Every other answer, and a failed read, keeps the
	// wait row, whatever time the wire carried.
	for (const t of s.tasks) {
		if (t.waitsValidation !== true || t.state !== "queued") continue;
		t.validatedAt = null;
		try {
			const d = await fetch(
				`http://127.0.0.1:${port}/api/projects/${encodeURIComponent(t.project)}/tasks/${encodeURIComponent(t.id)}`,
			);
			if (!d.ok) throw new Error(`answered ${d.status}`);
			const v = (await d.json()) as Partial<Card>;
			const finished =
				v.waitsValidation === true &&
				v.cancelledAt == null &&
				typeof v.validatedAt === "number";
			t.validatedAt = finished ? (v.validatedAt as number) : null;
		} catch (e) {
			console.error(
				`WARNING: the detail of lead ${t.project}/${t.id} is unreadable (${String(e).slice(0, 120)})`,
			);
		}
	}
	// One extra GET: the gate-slot view tells a live acquire loop's quiet wait
	// from a stalled log. A failed or malformed read stays null; the verdicts
	// then keep the stuck rule instead of an unbounded excuse.
	let gate: GateSlotView | null = null;
	try {
		const g = await fetch(`http://127.0.0.1:${port}/api/gate-slot`);
		if (!g.ok) throw new Error(`answered ${g.status}`);
		gate = (await g.json()) as GateSlotView;
	} catch (e) {
		console.error(
			`WARNING: the gate-slot view is unreadable (${String(e).slice(0, 120)})`,
		);
		gate = null;
	}
	console.log(await report(s, Date.now(), gate));
}

if (import.meta.main) await main();

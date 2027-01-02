// The work-check flow for work cards: the settle view, the check input, the attempt
// loop, the verdict apply, and the park and requeue paths. Extracted from turn.ts's
// turn loop (OTTR-1627); the loop's closure functions arrive through WorkCheckEnv.
import { resolve } from "node:path";
import { readBelow } from "./confine.ts";
import { errmsg } from "./errmsg.ts";
import { modelRoles } from "./models.ts";
import {
	WORK_CHECK_MAX_SENDBACKS,
	workCheckFormatRetryFeedback,
	workCheckPrompt,
	workCheckSendBack,
} from "./prompts.ts";
import { providerOf } from "./quota.ts";
import {
	CHECK_RATE_LIMIT,
	environmentalCheckFailure,
	rateLimitWaitMs,
} from "./runner.ts";
import {
	checkModelWarning,
	checkRoleFor,
	checkRoutingNote,
	clearRodeWorkBlockers,
	demoteUnquoted,
	idWorkBlockers,
	keepUnaccountedOpen,
	markSmallRodeWorkBlockers,
	nextWorkBlockerId,
	repeatedBugClasses,
	seriousWorkBlockers,
	staleCitationMessage,
	staleCitedBlockers,
	validVerdictEntries,
	verdictOpenBlockers,
	type WorkCheckSplit,
	type WorkCheckVerdict,
	workCheckAccountingError,
	workCheckBlockerCounts,
	workCheckLimit,
	workCheckLimitAsk,
	workCheckLimitReason,
	workCheckWindow,
} from "./scheduler.ts";
import { sessionFile } from "./session.ts";
import type { ProjectStore, TaskPatch } from "./store.ts";
import type { TurnOps, TurnSettle, UsageHold } from "./turn.ts";
import type {
	Next,
	Outcome,
	RunResult,
	Task,
	WorkCheckBlocker,
	WorkCheckRun,
} from "./types.ts";

/** The turn-loop closure functions the work-check flow calls: createTurnLoop builds
 * one object per loop and passes it into every entry point below. The member names
 * match the closure functions they bind (turn.ts builds it with shorthand properties). */
export interface WorkCheckEnv {
	ops: TurnOps;
	awaitCheckAttempt(
		st: WorkCheckSettle,
		input: string,
		selector: string | undefined,
		checkRole: string,
		checkKey: string,
	): Promise<{ result: RunResult; checkMs: number } | null>;
	usageHold(
		result: RunResult,
		model: string | null,
		attempts: number,
		role: string,
	): Promise<UsageHold>;
	checkQuotaPick(
		checkRole: string,
		current: string | undefined,
		tried: ReadonlySet<string>,
		log: (line: string) => void | Promise<void>,
	): Promise<
		{ hold: UsageHold; failed: string } | { hold: null; model: string } | null
	>;
	checkFallbackSelector(
		checkRole: string,
		exhaustedProvider: string | null,
		tried: ReadonlySet<string>,
	): Promise<string | null>;
	rateLimitHold(wait: number): UsageHold;
	holdPatch(
		store: ProjectStore,
		id: string,
		hold: UsageHold,
	): Promise<TaskPatch | null>;
	workAttemptOutcome(result: RunResult): {
		verdict: WorkCheckVerdict | null;
		failed: string;
		limitHit: boolean;
		formatError: string | null;
	};
	writePostCheckState(st: WorkCheckSettle, next: Next): Promise<void>;
	usageProbeWaitMs(attempts: number): number;
}

/** OTTR-1463: the settle context the work-check flow reads. A full TurnSettle assigns
 * (the in-flow callers pass one unchanged); a requeued check dispatch builds exactly
 * this shape and runs the same flow without an agent run's dispatch context. */
export type WorkCheckSettle = Pick<
	TurnSettle,
	| "name"
	| "id"
	| "key"
	| "kind"
	| "e"
	| "store"
	| "task"
	| "header"
	| "idn"
	| "loc"
	| "mx"
	| "openMeter"
	| "creditBlocked"
	| "log"
	| "result"
	| "now"
	| "holdHead"
	| "holdReason"
	| "holdPark"
	| "resumeWait"
	| "workCard"
	| "checkWillRun"
	| "plannedNext"
>;

/** The ready report text a work check judges: the outcome's summary and details, else the
 * run's final message when the agent sent no report. Pure. */
function readyReportText(outcome: Outcome | null, finalText: string): string {
	if (outcome === null) return finalText;
	return [outcome.summary, outcome.details ?? ""]
		.map((s) => s.trim())
		.filter((s) => s !== "")
		.join("\n\n");
}

// OTTR-847: a rate-limit wait longer than this holds the check through the wait; a
// shorter wait keeps today's immediate retry.
export const RATE_LIMIT_HOLD_MIN_MS = 60_000;
// OTTR-847: the longest rate-limit wait a check holds for. Above it the card parks
// needs_you as before, so a bad value cannot hide a card for days.
export const RATE_LIMIT_HOLD_MAX_MS = 24 * 3_600_000;

// ponytail: a fixed cap on the work check's transcript read; raise it when a real transcript hits it.
const TRANSCRIPT_MAX_BYTES = 128 * 1024 * 1024;

/** Automatic format retries per check flow (OTTR-1265): after a board validator rejects
 * a verdict's format, the check re-runs at the same head with the validator message as
 * feedback, at most this many times. Format retries never count as send-backs and never
 * clear a blocker. */
const WORK_CHECK_MAX_FORMAT_RETRIES = 2;

/** OTTR-1601: the run-record error a check that cannot read its diff carries. */
const WORK_CHECK_DIFF_FAILED = "git diff failed";

/** OTTR-1637: the check prompt's diff copy cuts here (the other diff captures in this
 * file cut at the same size). The uncapped diff still grounds every blocker quote. */
const WORK_CHECK_PROMPT_DIFF_MAX = 200_000;

/** OTTR-1415: one fresh-citation retry per check flow. A blocker whose cited code the
 * judged head does not contain goes back to the check once — never to the work agent;
 * after the retry the stale blockers drop and the card proceeds without parking. */
const WORK_CHECK_MAX_CITATION_RETRIES = 1;

/** Send the blockers back to the work agent, or ask the user once at the send-back limit
 * (OTTR-1363): only a fresh verdict reaches this. WORK_CHECK_MAX_SENDBACKS send-backs since
 * the last user decision, or a blocker count that did not fall for 2 rounds, ask one
 * question; the reply route turns the answer into a send-back, a split, the merge, or a
 * cancel. A repeated bug class alone never parks: the send-back names it. The
 * send-back text carries `stopping` (serious only from the second check on,
 * OTTR-1688) as its fix list and the small ones as marked context; the limit
 * reason and ask keep the full open list so the question names the serious
 * count. The work prompt's open-blockers data block stays skipped for queued
 * send-backs because the send-back text itself carries them. */
async function sendWorkCheckBack(
	st: WorkCheckSettle,
	cur: Task,
	head: string | null,
	blockers: WorkCheckBlocker[],
	stopping: WorkCheckBlocker[],
	runs: WorkCheckRun[],
): Promise<void> {
	const sendbacks = cur.workCheckSendbacks;
	// The ready report of the run being checked: the outcome's summary and
	// details, else the run's final message. The first completed check stamps
	// it on the card as the original result every later re-check gets.
	const readyReport = readyReportText(st.result.outcome, st.result.finalText);
	const reportStamp =
		cur.workCheckReport === null ? { workCheckReport: readyReport } : {};
	const limit = workCheckLimit(runs, sendbacks);
	if (limit !== null) {
		await st.store.updateTask(st.id, {
			stage: "in_progress",
			state: "needs_you",
			needsReason: workCheckLimitReason(runs, limit, blockers),
			asked: workCheckLimitAsk(runs, limit, blockers),
			// The check ran past the limit: the probe count clears.
			holdAttempts: 0,
			checkRetries: null,
			workCheckLog: runs,
			workCheckHead: head,
			...reportStamp,
		});
		const why =
			limit === "cap"
				? `${WORK_CHECK_MAX_SENDBACKS} send-backs`
				: `counts ${workCheckBlockerCounts(workCheckWindow(runs)).slice(-3).join(", ")} did not fall`;
		await st.log(
			`- work check: send-back limit reached (${why}); asked the user`,
		);
		return;
	}
	const small = blockers.filter((b) => !stopping.includes(b));
	// OTTR-1622: the card is still running while the check judges, so a steer can
	// land mid-check. It queues under the send-back text — the send-back keeps its
	// opening line (the next check's reply filter reads it), and the queue keeps
	// every word of the steer plus its images. Only a steer with text makes the
	// queue user text, so the gate judges the turn that carries it (OTTR-904). A
	// picture-only steer queues "." — the marker must not become send-back text,
	// and the queue then holds no user text, so it keeps the board's authorship;
	// its images ride pendingImages.
	const steer = cur.pendingPrompt;
	const steerQueued = steer !== null && steer !== ".";
	const back = workCheckSendBack({
		blockers: stopping,
		small,
		attempt: sendbacks + 1,
		max: WORK_CHECK_MAX_SENDBACKS,
		repeatedClasses: repeatedBugClasses(runs),
	});
	await st.store.updateTask(st.id, {
		stage: "in_progress",
		state: "queued",
		queuedAt: Date.now(),
		pendingPrompt: steerQueued ? `${back}\n\n${steer}` : back,
		pendingBy: steerQueued ? (cur.pendingBy ?? "user") : "supervisor",
		needsReason: null,
		// The check ran past the limit: the probe count clears.
		holdAttempts: 0,
		checkRetries: null,
		workCheckLog: runs,
		workCheckHead: head,
		workCheckSendbacks: sendbacks + 1,
		...reportStamp,
	});
	await st.log(
		`- work check: sent back to the work agent (${sendbacks + 1} of ${WORK_CHECK_MAX_SENDBACKS})`,
	);
}

/** Runs the second-model check on a work card that classify sent to merging (up to two
 * format-rejected retries beyond the first attempt, then the user decides: an unchecked
 * card never merges; a usage limit reruns the check
 * on the role's fallback provider when one has quota, else it holds until the reset).
 * At an unchanged head (a reply- or evidence-driven
 * re-check) the full diff stays, so the check can re-cite an earlier blocker's quote
 * verbatim; a re-check after new commits sees only those commits: the checked code was
 * already reviewed once, and repeat checks mostly re-flag old code. True: the turn stopped. */
export async function attemptWorkCheck(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	cur: Task,
	head: string | null,
	priorLog: WorkCheckRun[],
	open: WorkCheckBlocker[],
	replies: string[],
): Promise<boolean> {
	const built = await workCheckInput(env, st, cur, head, open, replies);
	const roles = workCheckRoles(env, st);
	// The routing's fallback explanation, once per check flow, before the first attempt.
	if (roles.note !== null) await st.log(roles.note);
	// OTTR-1601: no diff, no check. A git fault fails the check like a failed
	// provider run: the same park records an error run and asks for a re-run.
	// An empty diff would demote every quoted blocker and let the card merge.
	if (built === null) {
		const fromRole = roles.selector === undefined ? "default" : roles.checkRole;
		await parkFailedWorkCheck(
			env,
			st,
			priorLog,
			roles.warn,
			roles.checkModel,
			fromRole,
			Date.now(),
			0,
			WORK_CHECK_DIFF_FAILED,
			false,
			null,
			null,
			`The work check could not read the branch diff (git diff failed). Reply to re-run it, or cancel the card.`,
		);
		return false;
	}
	// The citation gate reads the judged head's tree (OTTR-1415); without a head
	// there is nothing to read against, so the gate stays closed.
	const reader =
		head === null
			? null
			: (path: string) => env.ops.showFile(st.loc.wt, head, path);
	return await workCheckAttempts(
		env,
		st,
		cur,
		head,
		open,
		priorLog,
		roles,
		built,
		reader,
	);
}

/** The work check attempts: after a format failure (a board validator rejection) the
 * check re-runs with the validator message as feedback, at most
 * WORK_CHECK_MAX_FORMAT_RETRIES retries per flow; a provider failure still gets one
 * plain second attempt, and a usage limit reruns the check on the role's fallback
 * provider when one has quota, else it holds until the reset. True: the turn stopped. */
async function workCheckAttempts(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	cur: Task,
	head: string | null,
	open: WorkCheckBlocker[],
	priorLog: WorkCheckRun[],
	roles: Awaited<ReturnType<typeof workCheckRoles>>,
	built: { input: string; ground: string; transcriptText: string },
	reader: ((path: string) => Promise<string | null>) | null,
): Promise<boolean> {
	// The role the check's model came from: the picked role, or "default" when
	// that role is unset and the model fell back to the default role. Never
	// stamp the picked role on a fallback: the card must show the fallback.
	const fromRole = roles.selector === undefined ? "default" : roles.checkRole;
	const checkStart = Date.now();
	let checkMs = 0;
	let checkFailed: string | null = null;
	let limitHit = false;
	let hold: UsageHold | null = null;
	let selector = roles.selector;
	let checkModel = roles.checkModel;
	let warn = roles.warn;
	const tried = new Set<string>();
	// The last failure's board validator message: the retry input's feedback. Set only
	// from workAttemptOutcome's formatError (board-generated strings), so provider,
	// diff, transcript, and verdict text never reach a retry input (OTTR-1265).
	let feedback: string | null = null;
	let lastFormat: string | null = null;
	let formatRetries = 0;
	let attempts = 0;
	// OTTR-1463: the last attempt's raw run result, so the failure tail can classify
	// the cause when the loop held nothing (a short rate limit, a missing check
	// model); null on a pre-pick hold, where no run reached the provider.
	let lastResult: RunResult | null = null;
	// The last attempt's parsed verdict when the board rejected its account of the
	// earlier blockers; null after any other failure.
	let unaccounted: {
		verdict: WorkCheckVerdict;
		split: WorkCheckSplit;
	} | null = null;
	// OTTR-1415: fresh-citation retries spent this flow, and the carried or restored
	// blockers dropped as stale (the run record marks them when the verdict applies).
	// Marks accumulate across attempts: pruning persists, so the mark of a blocker
	// dropped attempts ago must survive to the verdict that finally applies.
	let citationRetries = 0;
	const staleMark: { id: number; reason: string }[] = [];
	// The base two-attempt bound. Only a granted format retry extends it, so the
	// usage-limit fallback and the plain re-run never gain an attempt.
	let maxAttempts = 2;
	for (let attempt = 1; hold === null && attempt <= maxAttempts; attempt++) {
		// OTTR-1364: the check role's quota pick before each attempt, the retries
		// included: a limit the report shows after an attempt moves the next one to the
		// chain, or holds the card when every candidate is at its limit.
		const pre = await env.checkQuotaPick(
			roles.checkRole,
			selector,
			tried,
			st.log,
		);
		if (pre?.hold) {
			hold = pre.hold;
			checkFailed = pre.failed;
			limitHit = true;
			break;
		}
		if (pre) {
			selector = pre.model;
			checkModel = pre.model;
			warn = checkWarnFields(st.result.model, pre.model);
			tried.add(pre.model);
		}
		const ran = await awaitWorkCheckAttempt(
			env,
			st,
			feedback === null
				? built.input
				: built.input + workCheckFormatRetryFeedback({ message: feedback }),
			selector,
			roles.checkRole,
		);
		if (ran === null) return true;
		checkMs += ran.checkMs;
		attempts = attempt;
		lastResult = ran.result;
		const out = env.workAttemptOutcome(ran.result);
		unaccounted = null;
		if (out.verdict !== null) {
			// OTTR-1415 send-back 2: reduce the verdict to the entries accounting
			// accepts before any set derivation, so the citation gate, accounting,
			// and the keepUnaccountedOpen fallback judge the same entries — an entry
			// accounting rejects can never hide from the gate or ride the fallback
			// back ungated.
			const verdictValid = validVerdictEntries(out.verdict, open);
			let split = demoteUnquoted(
				verdictValid,
				built.ground,
				readyReportText(st.result.outcome, st.result.finalText),
				built.transcriptText,
			);
			// OTTR-1415 citation gate: every blocker that would count as open must cite
			// code the judged head holds — carried references, raised blockers, and the
			// omitted ones keepUnaccountedOpen would restore. Stale ones go back to the
			// check once; after the retry they drop and the card proceeds without
			// parking. Pruning the open list persists: later attempts and the
			// unaccounted apply never resurrect a dropped blocker.
			let verdictNow = verdictValid;
			if (reader !== null) {
				const { carried, raised, kept } = verdictOpenBlockers(
					open,
					verdictValid,
					split,
					priorLog,
				);
				const staleCarried = await staleCitedBlockers(carried, reader);
				const staleRaised = await staleCitedBlockers(raised, reader);
				const staleKept = await staleCitedBlockers(kept, reader);
				const staleAll = [...staleCarried, ...staleRaised, ...staleKept];
				const staleCount = staleAll.length;
				if (staleCount > 0) {
					const message = staleCitationMessage({
						stale: staleAll,
						head: head ?? "HEAD",
					});
					if (citationRetries < WORK_CHECK_MAX_CITATION_RETRIES) {
						citationRetries++;
						feedback = message;
						maxAttempts = Math.max(maxAttempts, attempt + 1);
						await st.log(`! work check attempt ${attempt} failed: ${message}`);
						await st.log(
							`- work check citation retry ${citationRetries}/${WORK_CHECK_MAX_CITATION_RETRIES}: ${staleCount} blocker(s) cite code head ${head} does not contain`,
						);
						continue;
					}
					// Retry spent: drop every stale entry. A stale re-quote that took an
					// earlier id drops that id from the open list too (send-back 1), so
					// accounting cannot restore the blocker from its stored quote.
					const dropIds = new Set(
						staleAll.flatMap((s) => (s.id === undefined ? [] : [s.id])),
					);
					const raisedQuotes = new Set(staleRaised.map((s) => s.quote));
					const why = staleAll.map((s) => s.failures.join("; ")).join("; ");
					open = open.filter((b) => !(b.id !== undefined && dropIds.has(b.id)));
					verdictNow = {
						...verdictValid,
						fixed: verdictValid.fixed.filter((f) => !dropIds.has(f.id)),
						stillOpen: verdictValid.stillOpen.filter((s) => !dropIds.has(s.id)),
					};
					split = {
						blockers: split.blockers.filter((b) => !raisedQuotes.has(b.quote)),
						notes: [
							...split.notes,
							...staleAll.map(
								(s) =>
									`${s.finding} (dropped as stale: ${s.failures.join("; ")} — not blocking)`,
							),
						],
					};
					// Marks accumulate across attempts (send-back 1): a drop earned on an
					// earlier attempt must still mark the raising run when a later
					// attempt's verdict finally applies, or openWorkBlockers reads the
					// unmarked record back as open.
					for (const s of staleAll)
						if (s.id !== undefined && !staleMark.some((m) => m.id === s.id))
							staleMark.push({
								id: s.id,
								reason: `dropped as stale: ${s.failures.join("; ")}`,
							});
					await st.log(
						`- work check: dropped ${staleCount} stale blocker(s) whose cited code head ${head} does not contain: ${why}`,
					);
				}
			}
			const accountingError = workCheckAccountingError(
				verdictNow,
				open,
				split.blockers,
				priorLog,
			);
			if (accountingError === null) {
				await applyWorkCheckVerdict(
					env,
					st,
					cur,
					head,
					checkModel,
					fromRole,
					open,
					priorLog,
					warn,
					checkStart,
					checkMs,
					verdictNow,
					split,
					staleMark,
				);
				return false;
			}
			unaccounted = { verdict: verdictNow, split };
			out.failed = accountingError;
			out.formatError = accountingError;
		}
		checkFailed = out.failed;
		limitHit = out.limitHit;
		lastFormat = out.formatError;
		await st.log(`! work check attempt ${attempt} failed: ${checkFailed}`);
		if (limitHit) {
			const exhausted = providerOf(
				ran.result.model ?? selector ?? checkModel ?? null,
			);
			if (selector !== undefined) tried.add(selector);
			const fallback = await env.checkFallbackSelector(
				roles.checkRole,
				exhausted,
				tried,
			);
			if (fallback !== null) {
				selector = fallback;
				checkModel = fallback;
				warn = checkWarnFields(st.result.model, fallback);
				await st.log(
					`- check provider ${exhausted ?? "provider"} hit its usage limit; the check runs on ${fallback}`,
				);
				continue;
			}
			hold = await env.usageHold(
				ran.result,
				ran.result.model ?? selector ?? null,
				st.task.holdAttempts,
				roles.checkRole,
			);
			break;
		}
		// OTTR-847: a rate limit with a long retry-after holds through the wait
		// instead of a retry that fails the same way; over the cap it parks as
		// today, so the second attempt still runs.
		const wait = rateLimitWaitMs(ran.result);
		if (
			wait !== null &&
			wait > RATE_LIMIT_HOLD_MIN_MS &&
			wait <= RATE_LIMIT_HOLD_MAX_MS
		) {
			hold = env.rateLimitHold(wait);
			break;
		}
		// A format failure buys a feedback retry while retries remain (OTTR-1265); the
		// attempt bound caps the grants, so a logged retry always runs. A first failure
		// of any kind still gets the plain second attempt as today.
		if (
			out.formatError !== null &&
			formatRetries < WORK_CHECK_MAX_FORMAT_RETRIES &&
			attempt <= WORK_CHECK_MAX_FORMAT_RETRIES
		) {
			formatRetries++;
			feedback = out.formatError;
			maxAttempts = 1 + WORK_CHECK_MAX_FORMAT_RETRIES;
			await st.log(
				`- work check format retry ${formatRetries}/${WORK_CHECK_MAX_FORMAT_RETRIES}: ${out.formatError}`,
			);
			continue;
		}
		if (attempt < 2) continue;
		break;
	}
	// An account still incomplete after the format retries parks nothing (OTTR-1363):
	// the board keeps every unaccounted blocker open and applies the verdict as valid,
	// so the card goes back with them. Parse, provider, and hold failures park below.
	if (checkFailed !== null && hold === null && unaccounted !== null) {
		const keep = keepUnaccountedOpen(
			unaccounted.verdict,
			open,
			unaccounted.split.blockers,
			priorLog,
		);
		const retries = `${formatRetries} format ${formatRetries === 1 ? "retry" : "retries"}`;
		await st.log(
			keep.kept.length > 0
				? `- work check: verdict still did not account for blocker ${keep.kept.join(", ")} after ${retries}; the board keeps them open`
				: `- work check: verdict still held invalid fixed or stillOpen entries after ${retries}; the board dropped them`,
		);
		await applyWorkCheckVerdict(
			env,
			st,
			cur,
			head,
			checkModel,
			fromRole,
			open,
			priorLog,
			warn,
			checkStart,
			checkMs,
			keep.verdict,
			unaccounted.split,
			// A blocker dropped as stale on an earlier attempt keeps its mark here too
			// (OTTR-1415 send-back 1): the restored set was gated, and the drop must
			// not lose its record when this fallback applies.
			staleMark,
		);
		return false;
	}
	if (checkFailed !== null) {
		const format =
			hold === null && lastFormat !== null
				? { attempts, retries: formatRetries }
				: null;
		// OTTR-1463: an environmental failure the retry bound has not spent requeues
		// the check instead of parking it: the card waits out the backoff in the
		// queue and the dispatch reruns the check on the stored ready outcome — no
		// work turn, no steer. The attempt loop's own hold (a usage limit's reset or
		// a long rate-limit wait) is the backoff; the loop held nothing for the
		// remaining causes, so the tail classifies the last run's text itself. A
		// board validator rejection (format !== null) is never environmental.
		const retryBackoff =
			hold ??
			(format === null &&
			lastResult !== null &&
			environmentalCheckFailure(lastResult)
				? limitHit
					? // The fallback scan exited the loop without a hold: the same
						// usage hold the in-flow path would have parked with.
						await env.usageHold(
							lastResult,
							lastResult.model ?? selector ?? checkModel ?? null,
							cur.holdAttempts,
							roles.checkRole,
						)
					: environmentalRetryHold(env, lastResult, cur.holdAttempts)
				: null);
		if (
			retryBackoff !== null &&
			(await requeueWorkCheck(
				st,
				priorLog,
				warn,
				checkModel,
				fromRole,
				checkStart,
				checkMs,
				checkFailed,
				retryBackoff,
			))
		)
			return false;
		await parkFailedWorkCheck(
			env,
			st,
			priorLog,
			warn,
			checkModel,
			fromRole,
			checkStart,
			checkMs,
			checkFailed,
			limitHit,
			hold,
			format,
		);
	}
	return false;
}

/** The check's input: at an unchanged head (a reply- or evidence-driven re-check) the full
 * diff stays, so the check can re-cite an earlier blocker's quote verbatim; a re-check
 * after new commits sees only those commits: the checked code was already reviewed once,
 * and repeat checks mostly re-flag old code. OTTR-1637: the since-diff runs only while
 * the stored head is still an ancestor of HEAD and the merge-base with the target did
 * not move; after a rebase or a target merge, with a stored head git cannot resolve, or
 * on a failed since-read, the re-check uses the full branch diff with its label, and
 * the prompt's diff copy is capped while the full diff and the uncapped since-diff
 * still ground quotes. The run
 * transcript rides when it is on disk; without it the check works from the diff alone. */
async function workCheckInput(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	cur: Task,
	head: string | null,
	open: WorkCheckBlocker[],
	replies: string[],
): Promise<{ input: string; ground: string; transcriptText: string } | null> {
	const checkBase = st.task.base ?? st.header.target ?? "HEAD";
	// A re-check sees only the commits since the head the last completed
	// check stamped — empty at an unchanged head, where only the report
	// moved. The checked code was already reviewed once, and repeat checks
	// mostly re-flag old code; the full branch diff is still read below for
	// quote grounding, so a re-cited blocker's quote stays verbatim there.
	// OTTR-1637: the since-range is the card's own new commits only while the
	// stored head is still on the branch line — an ancestor of HEAD, with the
	// merge-base to the target unmoved since its check. After a rebase (or a
	// merge of the moved target) a plain from..HEAD diff widens into commits
	// other cards landed, and a stored head git cannot resolve fails the read,
	// so every such case re-checks on the full branch diff with its label.
	const sinceHead =
		head !== null && cur.workCheckHead !== null && st.header.target !== null
			? { head: cur.workCheckHead, target: st.header.target }
			: null;
	// OTTR-1601: the full read diffs merge-base(header.target, head)..HEAD — the
	// branch's own work. diffText's third argument is the branch it merge-bases
	// against, never the card's own head: that reads back as HEAD and leaves the
	// committed work out of the diff. Null (a git fault) fails the check — an
	// empty diff would silently demote every quoted blocker.
	const diff = await env.ops
		.diffText(st.loc.wt, checkBase, st.header.target)
		.catch(() => null);
	if (diff === null) {
		await st.log(
			`! work check: the branch diff from ${checkBase} could not be read (git diff failed)`,
		);
		return null;
	}
	let checkDiff = diff;
	let sincePreviousCheck = false;
	// OTTR-1662: the since-diff the prompt shows, kept uncapped for quote
	// grounding — a line the branch added before the last check and deleted
	// after it appears only here (as "-line"), in neither side of the full
	// merge-base diff, so a blocker quoting the deletion needs it to ground.
	let sinceDiff = "";
	if (sinceHead !== null) {
		// OTTR-1637: the since-range is the card's own new commits only while the
		// stored head is still on the branch line — an ancestor of HEAD, with the
		// merge-base to the target unmoved since its check. After a rebase (or a
		// merge of the moved target) a plain from..HEAD diff widens into commits
		// other cards landed, so the guard's refusal (and its fault, and the
		// since-read's own failure below) keeps the full branch diff and its label.
		const own =
			(await env.ops
				.sinceDiffOwnWork?.(st.loc.wt, sinceHead.head, sinceHead.target)
				.catch(() => false)) ?? true;
		const since = own
			? await env.ops.diffTextFrom(st.loc.wt, sinceHead.head).catch(() => null)
			: null;
		if (since === null) {
			if (own) {
				// The since-read can fail alone (a rewritten, pruned head) while
				// the full read works; the full branch diff keeps the check
				// running instead of a park the reply cannot clear.
				await st.log(
					`! work check: the diff since the last checked head ${sinceHead.head} could not be read (git diff failed); falling back to the full branch diff`,
				);
			} else {
				await st.log(
					`- work check: the stored head ${sinceHead.head} is off the branch line (a rebase moved it, or its merge-base with ${sinceHead.target} moved); the re-check runs on the full branch diff`,
				);
			}
		} else {
			checkDiff = since;
			sinceDiff = since;
			sincePreviousCheck = true;
		}
	}
	const transcriptPath =
		sessionFile(st.store.sessionsDir, st.result.sessionId) ?? "";
	let transcriptText = "";
	if (transcriptPath !== "") {
		try {
			// Below the data root, no symlink followed: the sessions dir is
			// worker-writable (OTTR-989), and a planted symlink at the transcript
			// path must not feed a server-only file to the quote oracle.
			transcriptText =
				readBelow(
					st.store.dataRoot,
					resolve(transcriptPath),
					TRANSCRIPT_MAX_BYTES,
				)?.toString("utf8") ?? "";
		} catch (err) {
			// A refused transcript (a planted symlink, a FIFO, oversized): the
			// check works from the diff alone, and the checker gets no path.
			await st.log(`! transcript: ${errmsg(err)}`);
		}
	}
	// The ready report of the run being checked; on a re-check the report the
	// first completed check judged rides along as the original result.
	const readyReport = readyReportText(st.result.outcome, st.result.finalText);
	// OTTR-1637: the prompt's diff copy is capped so a vendored or generated file
	// cannot send a multi-megabyte prompt — each reply-driven re-run resends it.
	// The uncapped full diff and since-diff above still ground every blocker
	// quote (demoteUnquoted), whatever the cap cut from the prompt copy.
	const promptDiff =
		checkDiff.length > WORK_CHECK_PROMPT_DIFF_MAX
			? `${checkDiff.slice(0, WORK_CHECK_PROMPT_DIFF_MAX)}\n… diff truncated at 200 KB`
			: checkDiff;
	const input = workCheckPrompt({
		title: st.task.title,
		prompt: st.task.prompt,
		base: checkBase,
		head: head ?? "HEAD",
		diff: promptDiff,
		sincePreviousCheck,
		report: readyReport,
		originalReport: cur.workCheckReport ?? undefined,
		transcriptPath: transcriptText === "" ? undefined : transcriptPath,
		// openWorkBlockers fills every id; the position is only the type's fallback.
		earlier: open.map((b, i) => ({
			id: b.id ?? i + 1,
			finding: b.finding,
			quote: b.quote,
			// The stored consequence rides verbatim (OTTR-1688): the re-check prompt
			// renders the real value, never "unknown".
			...(b.consequence !== undefined ? { consequence: b.consequence } : {}),
		})),
		replies,
	});
	// The quote-grounding text: the full branch diff, plus the uncapped since-diff
	// when the prompt showed one (OTTR-1662).
	const ground = sinceDiff === "" ? diff : `${diff}\n${sinceDiff}`;
	return { input, ground, transcriptText };
}

/** The card's check-warning object for the model pair: the two no-second-opinion
 * messages, or {} when the pair gives an opinion. Pure. */
function checkWarnFields(
	workModel: string | null,
	checkModel: string | null,
): { warn?: string } {
	const checkWarn = checkModelWarning(workModel, checkModel);
	if (checkWarn === null) return {};
	return {
		warn:
			checkWarn === "same model"
				? `The check model ${checkModel} is the same model as the run it checks — no second-model opinion.`
				: `The check model ${checkModel} is from the same vendor as the run it checks — no second-vendor opinion.`,
	};
}

/** The check's model: the role's selector, else the board's default role (omp's fallback).
 * The check must not be the model it checks — same model or vendor goes on the card as a
 * warning. The role comes from the user-set vendor routing (ops.checkRouting), else the
 * built-in default rule (checkRoleFor); `note` carries the fallback explanation to log
 * once before the first attempt. */
function workCheckRoles(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
): {
	selector: string | undefined;
	checkRole: string;
	checkModel: string | null;
	warn: { warn?: string };
	note: string | null;
} {
	const roles = (env.ops.modelRoles ?? modelRoles)();
	const routing = env.ops.checkRouting?.() ?? null;
	const checkRole = checkRoleFor(routing, roles, st.result.model);
	const selector = roles[checkRole];
	const checkModel = selector ?? roles.default ?? null;
	return {
		selector,
		checkRole,
		checkModel,
		warn: checkWarnFields(st.result.model, checkModel),
		note: checkRoutingNote(routing, roles, st.result.model),
	};
}

/** One work-check attempt (the review check shares awaitCheckAttempt): a credit stop
 * before and after, the meter, the run, and the takeover check. Null: the turn stopped. */
async function awaitWorkCheckAttempt(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	input: string,
	selector: string | undefined,
	checkRole: string,
): Promise<{ result: RunResult; checkMs: number } | null> {
	return await env.awaitCheckAttempt(
		st,
		input,
		selector,
		checkRole,
		`${st.key}:workcheck`,
	);
}

/** Applies a valid work-check verdict. Explicit fixes take precedence over repeated
 * quotes and still-open references. A still-open reference keeps the earlier blocker
 * active in the new run: the card returns to the work agent and never merges past an
 * unresolved blocker. Blockers match by stable id (OTTR-1363): a carried or re-quoted
 * blocker keeps its id, a new one gets the next id on the card. Copies, never in place.
 * A pass stamps the card (the deferred write below stores merging/queued). Blockers
 * return to the work agent. */
async function applyWorkCheckVerdict(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	cur: Task,
	head: string | null,
	checkModel: string | null,
	checkRole: string,
	open: WorkCheckBlocker[],
	priorLog: WorkCheckRun[],
	warn: { warn?: string },
	checkStart: number,
	checkMs: number,
	verdict: WorkCheckVerdict,
	split: WorkCheckSplit,
	stale: { id: number; reason: string }[] = [],
): Promise<void> {
	const originalLog = st.log;
	const lines: string[] = [];
	st = {
		...st,
		log: (line) => {
			lines.push(line);
		},
	};
	try {
		return await st.store.transaction(async () => {
			const current = await st.store.getTask(st.id);
			if (
				current === null ||
				current.cancelledAt !== null ||
				(current.state !== "running" && current.state !== "preparing") ||
				current.sessionId !== cur.sessionId ||
				current.base !== cur.base
			)
				return;
			cur = current;
			const readyReport = readyReportText(
				st.result.outcome,
				st.result.finalText,
			);
			const fixedById = new Map(verdict.fixed.map((f) => [f.id, f.reason]));
			const staleById = new Map(stale.map((s) => [s.id, s.reason]));
			// A still-open reference rides into the new run as an active blocker with its
			// id and bugClass, so the card returns to the work agent with it instead of
			// merging past it. A re-quote already carries the problem, so only un-quoted
			// references carry; the re-quoted blocker takes the earlier id instead.
			// (verdictOpenBlockers, OTTR-1415: the citation gate sees the same set.)
			// The freshText gate marker is internal: the run record keeps the
			// blocker's own fields.
			const { carried, raised } = verdictOpenBlockers(
				open,
				verdict,
				split,
				priorLog,
			);
			const active: WorkCheckBlocker[] = [
				...carried.map(({ freshText: _freshText, ...blocker }) => blocker),
				...raised,
			];
			// OTTR-1688: from the second check on (a completed check stamped workCheckHead),
			// only serious blockers stop the merge; a small consequence rides to the merge.
			const recheck = cur.workCheckHead !== null;
			const stopping = recheck ? seriousWorkBlockers(active) : active;
			// OTTR-1688 send-back 3: a new verdict invalidates every earlier ride — PR
			// feedback can send a merged-in-queue card back to work, the new check
			// re-judges, and only the ride the last check stamps may reach the
			// follow-up card.
			const runs = clearRodeWorkBlockers(priorLog);
			const lastIdx = runs.findLastIndex((r) => r.outcome === "blockers");
			const prev = lastIdx === -1 ? undefined : runs[lastIdx];
			// The previous run's ids persist (a legacy run gets its positions), so later
			// rounds and the fixed and stale marks below match by id, never by position.
			if (prev !== undefined)
				runs[lastIdx] = {
					...prev,
					blockers: idWorkBlockers(prev.blockers).map((b) => {
						const reason =
							b.status === undefined && b.id !== undefined
								? fixedById.get(b.id)
								: undefined;
						if (reason !== undefined)
							return {
								...b,
								status: "fixed" as const,
								statusReason: reason,
							};
						const staleReason =
							b.status === undefined && b.id !== undefined
								? staleById.get(b.id)
								: undefined;
						if (staleReason !== undefined)
							return {
								...b,
								status: "stale" as const,
								statusReason: staleReason,
							};
						return b;
					}),
				};
			const run: WorkCheckRun = {
				at: checkStart,
				// The role the model came from: a fallback check stamps "default",
				// so the card shows the fallback instead of the unset role.
				model: checkModel,
				role: checkRole,
				outcome: stopping.length === 0 ? "pass" : "blockers",
				blockers: active,
				notes: split.notes,
				durationMs: checkMs,
				...warn,
				...(stopping.length > 0 ? { stoppedMerge: stopping.length } : {}),
			};
			const allRuns = appendWorkCheckRun(runs, run);
			await st.log(
				`- work check: ${active.length} blocker(s), ${split.notes.length} note(s), ${(checkMs / 1000).toFixed(0)}s`,
			);
			if (stopping.length === 0) {
				// Pass, or small findings only (OTTR-1688): the card goes to the merge
				// queue exactly as after a clean pass. The rode-marked small findings
				// ride as data; the follow-up card that holds them is filed when the
				// card merges (docs/specs/work-check.md).
				await st.store.updateTask(st.id, {
					workCheckLog: markSmallRodeWorkBlockers(allRuns),
					workCheckHead: head,
					workCheckSendbacks: cur.workCheckSendbacks,
					holdAttempts: 0,
					checkRetries: null,
					...(cur.workCheckReport === null
						? { workCheckReport: readyReport }
						: {}),
				});
				if (active.length > 0)
					await st.log(
						`- work check: ${active.length} small finding(s) only; from the second check on a small consequence does not stop the merge, and a follow-up card holds them when the card merges`,
					);
			} else await sendWorkCheckBack(st, cur, head, active, stopping, allRuns);
			if (st.plannedNext !== undefined)
				await env.writePostCheckState(st, st.plannedNext);
		});
	} finally {
		for (const line of lines) await originalLog(line);
	}
}

/** Keeps the latest unresolved blockers run within the 20-run history cap. Every run
 * stamps the card's blocker-id high-water mark, so an evicted run's ids are never
 * issued again (OTTR-1363). */
export function appendWorkCheckRun(
	log: readonly WorkCheckRun[],
	next: WorkCheckRun,
): WorkCheckRun[] {
	const run = {
		...next,
		lastBlockerId: nextWorkBlockerId([...log, next]) - 1,
	};
	const runs = [...log, run];
	if (runs.length <= 20) return runs;
	const kept = runs.slice(-20);
	const latest = runs.findLast((r) => r.outcome === "blockers");
	if (
		latest !== undefined &&
		latest.blockers.some((b) => b.status === undefined) &&
		!kept.includes(latest)
	)
		kept[0] = latest;
	return kept;
}

/** OTTR-1463: requeued work-check reruns one flow may spend (the card's checkRetries
 * counts them). Beyond it the flow parks as before. */
const CHECK_RETRY_BOUND = 3;

/** OTTR-1463: the backoff a requeued check waits out before the dispatch reruns it:
 * the attempt loop's own hold (a usage limit's reset or a long rate-limit wait), or
 * a computed retry wait for the causes the loop held nothing for. The requeue write
 * turns it into the card's hold columns, so the quota refresh can release a usage
 * requeue early (OTTR-688). */
type CheckRetryBackoff = {
	holdUntil: number;
	provider: string | null;
	window: string | null;
	rate: boolean;
	role: string | null;
};

/** OTTR-1463: the backoff for an environmental check failure the loop held nothing
 * for: a rate limit waits out its retry-after when one is named and capped, any
 * other environmental text takes the usage probe ladder (OTTR-880). `rate` rides
 * the failure text, so a 429 without a retry-after still reasons about the rate
 * limit and keeps the hold count. */
function environmentalRetryHold(
	env: WorkCheckEnv,
	result: RunResult,
	attempts: number,
): CheckRetryBackoff {
	const wait = rateLimitWaitMs(result);
	const capped = wait !== null && wait <= RATE_LIMIT_HOLD_MAX_MS;
	const rate =
		/\b429\b|rate[-_ ]?limit/i.test(
			`${result.stderrTail}\n${result.providerError ?? ""}`,
		) || capped;
	return {
		holdUntil: Date.now() + (capped ? wait : env.usageProbeWaitMs(attempts)),
		provider: null,
		window: null,
		rate,
		role: null,
	};
}

/** OTTR-1463: the requeue write for an environmentally failed work check with
 * reruns left: the card waits out the backoff in the queue, then the dispatch
 * reruns the check on the stored ready outcome — no work turn, no steer. The failed
 * run rides the card's check log like every check run. False: a cancel, a queued
 * user message, a state change, or a spent retry bound owns the card, and the park
 * that follows runs as before. */
async function requeueWorkCheck(
	st: WorkCheckSettle,
	priorLog: WorkCheckRun[],
	warn: { warn?: string },
	checkModel: string | null,
	checkRole: string,
	checkStart: number,
	checkMs: number,
	checkFailed: string,
	backoff: CheckRetryBackoff,
): Promise<boolean> {
	const originalLog = st.log;
	const lines: string[] = [];
	st = {
		...st,
		log: (line) => {
			lines.push(line);
		},
	};
	try {
		let landed = false;
		await st.store.transaction(async () => {
			const current = await st.store.getTask(st.id);
			if (
				current === null ||
				current.cancelledAt !== null ||
				(current.state !== "running" && current.state !== "preparing") ||
				// A queued user message overrides the requeue like a hold: the text
				// must reach the agent through a normal turn, not a check rerun.
				(current.pendingPrompt !== null && current.pendingBy !== "supervisor")
			)
				return;
			const retries = (current.checkRetries ?? 0) + 1;
			if (retries > CHECK_RETRY_BOUND) return;
			landed = true;
			const at = new Date(backoff.holdUntil)
				.toISOString()
				.slice(0, 16)
				.replace("T", " ");
			await st.log(
				`- work check requeued (retry ${retries}/${CHECK_RETRY_BOUND}) until ${at} UTC: ${checkFailed}`,
			);
			await st.store.updateTask(st.id, {
				stage: "in_progress",
				state: "queued",
				queuedAt: Date.now(),
				holdUntil: backoff.holdUntil,
				holdProvider: backoff.provider,
				holdWindow: backoff.window,
				holdRole: backoff.role,
				holdSetAt: Date.now(),
				// A usage requeue counts the card's consecutive usage holds, so the
				// next probe wait grows (OTTR-880); a rate or missing-model requeue
				// keeps the count.
				holdAttempts:
					backoff.provider !== null && !backoff.rate
						? current.holdAttempts + 1
						: current.holdAttempts,
				needsReason: checkRetryNeedsReason(backoff, retries, checkFailed),
				pendingPrompt: null,
				pendingBy: null,
				checkRetries: retries,
				// The stored ready outcome the retry judges: stamped once per flow,
				// never overwritten.
				...(current.workCheckReport === null
					? {
							workCheckReport: readyReportText(
								st.result.outcome,
								st.result.finalText,
							),
						}
					: {}),
				workCheckLog: appendWorkCheckRun(priorLog, {
					at: checkStart,
					model: checkModel,
					role: checkRole,
					outcome: "error",
					blockers: [],
					notes: [],
					durationMs: checkMs,
					...warn,
					error: checkFailed,
				}),
			});
		});
		return landed;
	} finally {
		for (const line of lines) await originalLog(line);
	}
}

/** OTTR-1463: the requeued check's card reason: names the cause, the retry count,
 * and the rerun time. A user message still overrides the backoff ("Send a message
 * to run it now"). Board-generated text; the bound park's steer stays as before. */
function checkRetryNeedsReason(
	backoff: CheckRetryBackoff,
	retries: number,
	checkFailed: string,
): string {
	const at = new Date(backoff.holdUntil)
		.toISOString()
		.slice(0, 16)
		.replace("T", " ");
	const rerun = `The board re-runs the check itself (retry ${retries} of ${CHECK_RETRY_BOUND}) at ${at} UTC. Send a message to run it now, or cancel the card.`;
	if (backoff.rate) return `${CHECK_RATE_LIMIT} ${rerun}`;
	if (backoff.provider !== null)
		return `The check hit the ${backoff.provider} usage limit. ${rerun}`;
	return `The check run failed on its model: ${checkFailed} ${rerun}`;
}

/** A work check that failed twice (or hit a usage limit): park needs_you for a re-run, or
 * hold the card until the provider's reset. A final failure the board's validators
 * caused (format !== null) parks with the validator message and the attempt count
 * instead (OTTR-1265). `reasonOverride` parks a pre-run failure (OTTR-1601's git-diff
 * fault) with its own reason: the templates below count provider attempts that never
 * ran. No head stamp: the next ready at this head
 * must run the check again. */
async function parkFailedWorkCheck(
	env: WorkCheckEnv,
	st: WorkCheckSettle,
	priorLog: WorkCheckRun[],
	warn: { warn?: string },
	checkModel: string | null,
	checkRole: string,
	checkStart: number,
	checkMs: number,
	checkFailed: string,
	limitHit: boolean,
	hold: UsageHold | null,
	format: { attempts: number; retries: number } | null,
	reasonOverride?: string,
): Promise<void> {
	const originalLog = st.log;
	const lines: string[] = [];
	st = {
		...st,
		log: (line) => {
			lines.push(line);
		},
	};
	try {
		return await st.store.transaction(async () => {
			const current = await st.store.getTask(st.id);
			if (
				current === null ||
				current.cancelledAt !== null ||
				(current.state !== "running" && current.state !== "preparing")
			)
				return;
			await st.log(
				hold !== null
					? `- work check held until ${new Date(hold.holdUntil).toISOString()}: ${hold.rate ? "rate limit" : "usage limit"}`
					: `- work check failed: ${checkFailed}`,
			);
			const patch =
				hold === null ? null : await env.holdPatch(st.store, st.id, hold);
			await st.store.updateTask(st.id, {
				...(hold === null
					? {
							stage: "in_progress" as const,
							state: "needs_you" as const,
							needsReason:
								reasonOverride ??
								(format !== null
									? `The work check failed after ${format.attempts} attempts: ${checkFailed}. The board re-ran it ${format.retries} times with its validator message, and every attempt was rejected for its format. Reply to re-run it, or cancel the card.`
									: `The work check failed${limitHit ? "" : " twice"}: ${checkFailed}. Reply to re-run it, or cancel the card.`),
							// The check ran past the limit: the probe count clears.
							holdAttempts: 0,
						}
					: patch),
				// The flow ended: the requeue counter does not survive into a later
				// one (OTTR-1463).
				checkRetries: null,
				workCheckLog: appendWorkCheckRun(priorLog, {
					at: checkStart,
					model: checkModel,
					role: checkRole,
					outcome: "error",
					blockers: [],
					notes: [],
					durationMs: checkMs,
					...warn,
					error: checkFailed,
				}),
			});
		});
	} finally {
		for (const line of lines) await originalLog(line);
	}
}

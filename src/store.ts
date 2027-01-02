import type { Dirent } from "node:fs";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { retitleBareLeadTitles } from "./auditLeads.ts";
import { mkdirBelow, writeBelow } from "./confine.ts";
import {
	closeLocked,
	openLocked,
	StoreLockedError,
	vacuumInto,
} from "./dblock.ts";
import { parseSweepState, type SweepState } from "./inboxSweepState.ts";
import type { PerfFacts } from "./perf.ts";
import { platform } from "./platform/index.ts";
import { databaseConfig } from "./postgresConfig.ts";
import {
	getPostgresDatabase,
	PostgresDatabase,
	type StoreDatabase,
} from "./postgresDriver.ts";
import {
	CONVERGE_LEAD_WAIT_SQL,
	initializeProjectSchema,
	projectSchemaName,
	selectAppliedValidationOutcomeRows,
} from "./postgresSchema.ts";
import { derivedTaskPrefix } from "./prefix.ts";
import { parseProductionCheck } from "./productionCheck.ts";
import {
	ARCH_REVIEW_MARKER,
	FORK_PROPOSED_REASON_PREFIX,
	forkProposedReason,
	LEGACY_FORK_PROPOSED_REASON_PREFIX,
	LEGACY_PROPOSED_REASON_PREFIX,
	PROPOSED_REASON_PREFIX,
	proposedReason,
	RETRO_MARKER,
	RULES_INTERVIEW_MARKER,
	shortTitle,
} from "./prompts.ts";
import { isVideoProof, MAX_PROOF_VIDEOS_PER_CARD } from "./proofVideo.ts";
import { sumUsageIn, type UsageSum } from "./retro.ts";
import {
	isLead,
	isReview,
	LEAD_APPLIES_OPTION,
	LEAD_NOT_APPLY_OPTION,
	LEAD_QUESTIONS_PROMPT_PREFIX,
	LEAD_UNSURE_OPTION,
	type LeadValidationOutcome,
	leadAnswered,
	leadBlocker,
	leadValidationOutcome,
	legacyLeadWaits,
	queueOrder,
	validationOutcomes,
} from "./scheduler.ts";
import type { SessionDirCache } from "./session.ts";
import {
	cleanTitle,
	firstSessionTitle,
	firstWorkTitle,
	readTranscript,
	sessionContext,
} from "./session.ts";
import { type SQLiteDatabase, sqliteNumber } from "./sqliteDriver.ts";
import { StoreQueue } from "./storeQueue.ts";
import { appendSyncGateRun } from "./syncGate.ts";
import { deriveTitle } from "./title.ts";
import { assignTopics } from "./topics.ts";
import type {
	AskQuestion,
	DiffFileStat,
	DupGateStamp,
	FixedThread,
	ForkBranchState,
	ForkHoldState,
	GateAssumption,
	ListedTask,
	MergeCompanion,
	OutcomeStatus,
	ProductionCheck,
	ProductionCheckState,
	ProjectSettings,
	PromptGateState,
	ProposalSummary,
	PrReviewRow,
	PrState,
	RecordedFinding,
	RetroBatch,
	RunState,
	Stage,
	SyncGateFileHash,
	SyncGateRun,
	SyncGateSkip,
	Task,
	TaskKind,
	TrendingVerdict,
	TrendingVerdictKind,
	Turn,
	TurnKind,
	VideoProof,
	WorkCheckBlocker,
	WorkCheckRun,
} from "./types.ts";
import {
	askQuestions,
	PR_REVIEW_POSTED,
	PR_REVIEW_WAITING,
	parseDependsWhy,
	pruneDependsWhy,
} from "./types.ts";

// The heavy-gate slot's shared row types (OTTR-1387, docs/specs/full-suite-slot.md).
// One slot per board host, global across projects; the slot lives in the global store
// (tracker.db / the PostgreSQL global schema) and src/gateSlot.ts carries the matching
// tool-side type shapes the routes and helpers use.
export type GateSlotClass = "suite" | "mutation";
export interface GateSlotHolder {
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	acquiredAt: number;
}
export interface GateSlotQueueRow {
	slotId: string;
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	mode: "poll" | "queue";
	requestedAt: number;
	claimedAt: number | null;
}
export interface GateSlotView {
	holder: GateSlotHolder | null;
	queue: GateSlotQueueRow[];
}

export const DEFAULT_SETTINGS: ProjectSettings = {
	// No per-project cap: the board-wide runner cap is the one limit by default.
	maxParallel: null,
	mergeBatch: 1,
	copyExtra: [],
	displayName: null,
	iconText: null,
	releaseCommand: null,
	releaseEnv: null,
	postReleaseCommand: null,
	postReleaseLanding: "card",
	postReleasePaths: [],
	archReviewCap: 150,
	validationBatchSize: 10,
	maxImages: 8,
	keptWorktreeDays: 7,
	autoTend: false,
	autoTendLimit: 12,
	tendChurnGlobs: [],
	holdUpdateMerges: false,
	forkMergeHold: true,
	retroSince: null,
	retroFilter: true,
	retroAutoStart: false,
	forkResearch: false,
	trendingScout: false,
	projectSupervisor: "off",
	supervisorModel: null,
	prReviews: false,
	prReviewNotify: true,
	prReviewApprove: false,
	prReviewRequestChanges: false,
	prReviewManualPost: true,
	prMode: false,
	issueWatch: false,
	codeScanWatch: false,
	codeScanAutoStart: false,
	issueWatchSince: null,
	ompWatch: false,
	dependabotWarn: true,
	autoDeltaReview: true,
	microVm: false,
	setupChecklist: false,
	targetBranch: null,
	originUrl: null,
	originDefaultBranch: null,
	taskIdPrefix: null,
	jiraConnection: null,
	jiraLastJql: null,
	defaultModel: null,
	nonProductPaths: [],
};

/** The tasks table DDL, kept separate so the CHECK migration below reuses the exact shape. */
const TASKS_DDL = `CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT,
  prompt TEXT,
  stage TEXT NOT NULL CHECK (stage IN ('todo','in_progress','merging','done','backlog')),
  state TEXT NOT NULL CHECK (state IN ('queued','preparing','running','needs_you','idle')),
  needs_reason TEXT,
  pending_prompt TEXT,
  branch TEXT,
  base TEXT,
  worktree TEXT,
  session_id TEXT,
  summary TEXT,
  details TEXT,
  report TEXT,
  research INTEGER NOT NULL DEFAULT 0,
  research_steps TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  queued_at INTEGER,
  cancelled_at INTEGER,
  images TEXT NOT NULL DEFAULT '[]',
  pending_images TEXT NOT NULL DEFAULT '[]',
  shots TEXT NOT NULL DEFAULT '[]',
  release_version TEXT,
  release_notes TEXT,
  session_title TEXT,
  asked TEXT,
  gate TEXT,
  prompt_author TEXT NOT NULL DEFAULT 'user',
  model TEXT,
  kept_files TEXT NOT NULL DEFAULT '[]',
  follow_up_of TEXT,
  push_sha TEXT,
  update_ids TEXT NOT NULL DEFAULT '[]',
  update_merge_approved INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  insertion_ordinal INTEGER,
  hold_kind TEXT,
  check_retries INTEGER,
  gate_slot_grant_turn INTEGER,
  merge_batch TEXT
)`;
/** The pr_review_runs table DDL, kept separate so the shape migration below reuses the exact shape. */
const PR_REVIEW_RUNS_DDL = `CREATE TABLE IF NOT EXISTS pr_review_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  head TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  blocking INTEGER NOT NULL DEFAULT 1
)`;
/** The application tables DDL: exported so the PostgreSQL migration-surface test can
 *  compare the SQLite columns against the numbered PG steps (AGENTS.md hard stop 2). */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
${TASKS_DDL};
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('work','merge')),
  prompt TEXT NOT NULL,
  input TEXT,
  input_by TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  pid INTEGER,
  exit_code INTEGER,
  outcome TEXT,
  summary TEXT,
  details TEXT,
  question TEXT,
  error TEXT,
  model TEXT,
  -- The --model selector the run was dispatched with, stored only when the run served a
  -- different model (the provider-error fallback); null when dispatch and served agree.
  dispatched_model TEXT,
  -- Why the turn ran on a quota fallback (OTTR-1364); null for the role or card model.
  model_reason TEXT,
  -- The known reset of the usage-limit stop whose immediate fallback the turn's settle
  -- queued (OTTR-1371); null when no source named one or no fallback was queued.
  usage_reset_at INTEGER,
  layer TEXT,
  ran_on TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  cache_read INTEGER,
  cache_write INTEGER,
  cost REAL,
  log_offset INTEGER,
  -- The park reason of a turn that ended on the agent's own question (Turn.agentAsk).
  agent_ask TEXT
);
CREATE INDEX IF NOT EXISTS idx_turns_task_id ON turns (task_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create','stage','state','error')),
  from_value TEXT,
  to_value TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events (task_id);
CREATE INDEX IF NOT EXISTS idx_events_at ON events (at);
CREATE TABLE IF NOT EXISTS fork_branch (
  fork_id INTEGER NOT NULL,
  branch_hash TEXT NOT NULL,
  branch TEXT NOT NULL,
  head TEXT,
  analyzed_head TEXT,
  first_pending_at INTEGER,
  last_run_at INTEGER,
  last_error TEXT,
  retries INTEGER NOT NULL DEFAULT 0,
  hold_prs TEXT,
  hold_base TEXT,
  PRIMARY KEY (fork_id, branch_hash)
);
CREATE TABLE IF NOT EXISTS fork_runs (
  started_at INTEGER NOT NULL,
  fork_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fork_runs_at ON fork_runs (started_at);
CREATE TABLE IF NOT EXISTS fork_hold (
  fork_id INTEGER NOT NULL,
  branch_hash TEXT NOT NULL,
  sha TEXT NOT NULL,
  pr INTEGER NOT NULL,
  pr_head TEXT NOT NULL,
  released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0,1)),
  PRIMARY KEY (fork_id, branch_hash, sha)
);
CREATE TABLE IF NOT EXISTS pr_review (
  number INTEGER PRIMARY KEY,
  task_id TEXT,
  head TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  reviewed_head TEXT,
  posted_head TEXT,
  posted_url TEXT,
  posted_login TEXT,
  posted_event TEXT,
  posted_via TEXT,
  state TEXT NOT NULL CHECK (state IN ('open','closed','merged')),
  draft INTEGER NOT NULL,
  title TEXT NOT NULL,
  post_error TEXT,
  comments_at INTEGER,
  comments_unseen INTEGER NOT NULL DEFAULT 0,
  fixed_threads TEXT
);
${PR_REVIEW_RUNS_DDL};
CREATE INDEX IF NOT EXISTS idx_pr_review_runs_at ON pr_review_runs (started_at);
CREATE TABLE IF NOT EXISTS trending_verdict (
  repo TEXT PRIMARY KEY,
  verdict TEXT NOT NULL CHECK (verdict IN ('filed','no_fit','deferred')),
  reason TEXT NOT NULL,
  rejected_by_user INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  judged_at INTEGER NOT NULL,
  scout_card_id TEXT,
  proposal_card_id TEXT
);
CREATE TABLE IF NOT EXISTS issue_watch (
  number INTEGER PRIMARY KEY,
  task_id TEXT,
  labelled INTEGER NOT NULL DEFAULT 0,
  filed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_watch_filed_at ON issue_watch (filed_at);
CREATE TABLE IF NOT EXISTS code_scan_alert (
  number INTEGER PRIMARY KEY,
  rule TEXT NOT NULL,
  task_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  url TEXT NOT NULL,
  message TEXT NOT NULL,
  skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0,1)),
  filed_at INTEGER NOT NULL,
  card_filed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_code_scan_alert_task ON code_scan_alert (task_id);
CREATE INDEX IF NOT EXISTS idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at);
CREATE TABLE IF NOT EXISTS code_scan_card (
  task_id TEXT PRIMARY KEY,
  rule TEXT NOT NULL,
  filed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  model TEXT,
  rank INTEGER,
  security TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(card_id, prompt)
);
CREATE TABLE IF NOT EXISTS jira_imports (
  site TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  filed_at INTEGER NOT NULL,
  PRIMARY KEY (site, issue_key)
);
-- The ask panel's unsent answers of a multi-question ask, one row per task (docs/specs/ask-drafts.md).
CREATE TABLE IF NOT EXISTS ask_drafts (
  task_id TEXT PRIMARY KEY,
  fp TEXT NOT NULL,
  answers TEXT NOT NULL,
  at INTEGER NOT NULL
);
-- Retired and unused: review conventions live in the project's AGENTS.md.
CREATE TABLE IF NOT EXISTS learnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  glob TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  from_task_id TEXT,
  created_at INTEGER NOT NULL
);
`;

interface TaskRow {
	id: string;
	title: string | null;
	prompt: string | null;
	stage: string;
	state: string;
	needs_reason: string | null;
	pending_prompt: string | null;
	pending_by: string | null;
	push_retries: number;
	branch: string | null;
	base: string | null;
	main_base: string | null;
	worktree: string | null;
	session_id: string | null;
	summary: string | null;
	details: string | null;
	report: string | null;
	research: number;
	research_steps: string;
	starred: number;
	created_at: number;
	updated_at: number;
	revision: number;
	queued_at: number | null;
	done_at: number | null;
	cancelled_at: number | null;
	commits: number | null;
	merge_head: string | null;
	images: string;
	pending_images: string;
	shots: string;
	videos: string;
	release_version: string | null;
	release_notes: string | null;
	delta_reviews: number;
	delta_review_head: string | null;
	delta_retries: number;
	asked: string | null;
	gate: string | null;
	prompt_author: string;
	model: string | null;
	kept_files: string;
	follow_up_of: string | null;
	follow_up_of_project: string | null;
	push_sha: string | null;
	pr_number: number | null;
	pr_url: string | null;
	pr_head_sha: string | null;
	pr_watch_at: number | null;
	ci_pr_answered_key: string | null;
	ci_pr_answered_info: string | null;
	pending_feedback: number;
	source_pr_number: number | null;
	source_pr_url: string | null;
	source_pr_head_ref: string | null;
	source_pr_head_sha: string | null;
	source_pr_cross_repo: number;
	source_pr_dependabot: number;
	source_pr_superseded: number;
	source_issue: string | null;
	follow_up_pr_number: number | null;
	follow_up_pr_url: string | null;
	topic: string | null;
	depends_on: string;
	depends_why: string | null;
	update_ids: string;
	update_merge_head: string | null;
	fork_merge_head: string | null;
	hold_head: string | null;
	diff_files: string | null;
	diff_text: string | null;
	uncommitted_files: string;
	work_check_log: string;
	sync_gate_log: string;
	work_check_sendbacks: number;
	work_check_head: string | null;
	work_check_report: string | null;
	priority: string | null;
	close_candidate: string | null;
	hold_until: number | null;
	hold_provider: string | null;
	hold_window: string | null;
	hold_attempts: number;
	hold_set_at: number | null;
	hold_role: string | null;
	resume_after: number | null;
	resume_when_done: string | null;
	hold_kind: string | null;
	check_retries: number | null;
	gate_slot_grant_turn: number | null;
	merge_batch: string | null;
	proposal_summary: string | null;
	production_check: string | null;
	production_check_state: string | null;
	retro_batch: string | null;
	findings_checked_at: number | null;
	validated_at: number | null;
	lead_at_done: number | null;
	waits_validation: number | null;
	key_limited: number | null;
	fresh_session: number | null;
	kind: string;
}

/** The row projection the list read selects: every TaskRow column but the four wide
 * ones (LIST_WIDE_COLUMNS). */
type TaskListRow = Omit<
	TaskRow,
	"diff_text" | "details" | "report" | "diff_files"
> & {
	insertion_ordinal: number | bigint;
	session_title: string | null;
	title_source: string | null;
};

/** One fork_branch row. */
interface ForkBranchRow {
	fork_id: number;
	branch_hash: string;
	branch: string;
	head: string | null;
	analyzed_head: string | null;
	first_pending_at: number | null;
	last_run_at: number | null;
	last_error: string | null;
	retries: number;
	// Retired cursor-hold columns, superseded by fork_hold; read once by the open
	// migration, then cleared. Never written again.
	hold_prs: string | null;
	hold_base: string | null;
}

/** Legacy hold list: a JSON array of `{ n, head }` entries; anything else reads as none.
 * The per-commit model replaced the cursor hold; this parser only feeds the one-time
 * migration in ProjectStore.open. */
function parseHoldPrs(
	s: string | null,
): Array<{ n: number; head: string }> | null {
	if (s === null) return null;
	try {
		const v: unknown = JSON.parse(s);
		if (!Array.isArray(v)) return null;
		const out: Array<{ n: number; head: string }> = [];
		for (const e of v) {
			if (typeof e !== "object" || e === null) continue;
			const { n, head } = e as Record<string, unknown>;
			if (
				typeof n === "number" &&
				Number.isInteger(n) &&
				n > 0 &&
				typeof head === "string"
			)
				out.push({ n, head });
		}
		return out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

function toForkBranch(r: ForkBranchRow): ForkBranchState {
	return {
		forkId: r.fork_id,
		branchHash: r.branch_hash,
		branch: r.branch,
		head: r.head,
		analyzedHead: r.analyzed_head,
		firstPendingAt: r.first_pending_at,
		lastRunAt: r.last_run_at,
		lastError: r.last_error,
		retries: r.retries,
	};
}

/** One fork_hold row: a held commit with the PR and head it was judged against. */
interface ForkHoldRow {
	fork_id: number;
	branch_hash: string;
	sha: string;
	pr: number;
	pr_head: string;
	released: number;
}

function toForkHold(r: ForkHoldRow): ForkHoldState {
	return {
		forkId: r.fork_id,
		branchHash: r.branch_hash,
		sha: r.sha,
		pr: r.pr,
		prHead: r.pr_head,
		released: r.released,
	};
}

/** One pr_review row. */
interface PrReviewDbRow {
	number: number;
	task_id: string | null;
	head: string;
	first_seen_at: number;
	reviewed_head: string | null;
	posted_head: string | null;
	posted_url: string | null;
	posted_login: string | null;
	posted_event: string | null;
	posted_via: string | null;
	state: string;
	draft: number;
	title: string;
	post_error: string | null;
	comments_at: number | null;
	comments_unseen: number;
	fixed_threads: string | null;
}

function toPrReview(r: PrReviewDbRow): PrReviewRow {
	return {
		number: r.number,
		taskId: r.task_id,
		head: r.head,
		firstSeenAt: r.first_seen_at,
		reviewedHead: r.reviewed_head,
		postedHead: r.posted_head,
		postedUrl: r.posted_url,
		postedLogin: r.posted_login,
		postedEvent: r.posted_event ?? null,
		postedVia: r.posted_via ?? null,
		state: r.state as PrState,
		draft: r.draft !== 0,
		title: r.title,
		postError: r.post_error,
		fixedThreads: parseFixedThreads(r.fixed_threads),
		commentsAt: r.comments_at,
		commentsUnseen: r.comments_unseen !== 0,
	};
}

/** The stored fixed-finding verdicts, as untrusted JSON: a malformed shape gives []. */
function parseFixedThreads(raw: string | null | undefined): FixedThread[] {
	if (raw === null || raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const threads: FixedThread[] = [];
	// No count cap: the column holds the posted review's own inline findings,
	// and the earlier-review reader already bounds their number (30 pages of
	// 100). A valid finding past any guessable cap must still resolve.
	for (const entry of parsed) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry))
			continue;
		const { id, path, line } = entry as Record<string, unknown>;
		if (
			typeof id !== "number" ||
			!Number.isSafeInteger(id) ||
			id <= 0 ||
			typeof path !== "string" ||
			path === "" ||
			path.length > 1000 ||
			path.includes("\n") ||
			typeof line !== "number" ||
			!Number.isSafeInteger(line) ||
			line <= 0
		)
			continue;
		threads.push({ id, path, line });
	}
	return threads;
}

/** One code_scan_alert row: one open GitHub code scanning alert, grouped onto its rule's card (OTTR-1087). */
export interface CodeScanAlertRow {
	/** The GitHub alert number; the table's primary key, so a refetch never files it twice. */
	number: number;
	rule: string;
	/** The rule's backlog card that owns this alert. */
	taskId: string;
	severity: string;
	path: string;
	line: number;
	url: string;
	message: string;
	/** True when the card was cancelled ("do not file"): the alert waits skipped until a new number re-files the rule. */
	skipped: boolean;
	/** Epoch ms of the row's last insert or append. */
	filedAt: number;
	/** Epoch ms of the owning card's creation; appends keep the card's value, the daily cap counts on it. */
	cardFiledAt: number;
}

/** A fetched alert not yet in the store, ready for fileCodeScanCards or appendCodeScanAlerts. */
export interface NewCodeScanAlert {
	number: number;
	rule: string;
	severity: string;
	path: string;
	line: number;
	url: string;
	message: string;
}

interface CodeScanAlertDbRow {
	number: number;
	rule: string;
	task_id: string;
	severity: string;
	path: string;
	line: number;
	url: string;
	message: string;
	skipped: number;
	filed_at: number;
	card_filed_at: number;
}

function toCodeScanAlert(r: CodeScanAlertDbRow): CodeScanAlertRow {
	return {
		number: r.number,
		rule: r.rule,
		taskId: r.task_id,
		severity: r.severity,
		path: r.path,
		line: r.line,
		url: r.url,
		message: r.message,
		skipped: r.skipped !== 0,
		filedAt: r.filed_at,
		cardFiledAt: r.card_filed_at,
	};
}

/** Worst first: the shared severity order for card rows and rule grouping (githubAlerts ALERT_SEVERITY_RANK). */
const CODE_SCAN_SEVERITY_SQL = `CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;

interface TurnRow {
	id: number;
	task_id: string;
	kind: string;
	prompt: string;
	input: string | null;
	input_by: string | null;
	started_at: number;
	ended_at: number | null;
	pid: number | null;
	exit_code: number | null;
	outcome: string | null;
	summary: string | null;
	details: string | null;
	question: string | null;
	error: string | null;
	model: string | null;
	dispatched_model: string | null;
	model_reason: string | null;
	usage_reset_at: number | null;
	layer: string | null;
	ran_on: string | null;
	log_offset: number | null;
	agent_ask: string | null;
}

/** Stores the value of a lazy column of toListedTask as a plain property, at its first read. */
function parsed<K extends "gate" | "workCheckLog" | "syncGateLog">(
	row: ListedTask,
	key: K,
	value: ListedTask[K],
): ListedTask[K] {
	Object.defineProperty(row, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return value;
}

/** One list row. The gate and the two logs are parsed at their first read: the board lists
 * every card several times in each second, and only the code for one card reads them. */
function toListedTask(
	project: string,
	r: Omit<TaskRow, "diff_text" | "details" | "report" | "diff_files">,
): ListedTask {
	return {
		id: r.id,
		project,
		title: r.title ?? "",
		prompt: r.prompt ?? "",
		stage: r.stage as Stage,
		state: r.state as RunState,
		needsReason: r.needs_reason,
		pendingPrompt: r.pending_prompt,
		pendingBy: r.pending_by as "user" | "supervisor" | null,
		pushRetries: r.push_retries,
		branch: r.branch,
		base: r.base,
		mainBase: r.main_base,
		worktree: r.worktree,
		sessionId: r.session_id,
		summary: r.summary,
		research: r.research === 1,
		steps:
			r.research_steps === "yes"
				? "yes"
				: r.research_steps === "no"
					? "no"
					: "unknown",
		starred: r.starred === 1,
		mergeHead: r.merge_head,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		revision: r.revision,
		queuedAt: r.queued_at,
		doneAt: r.done_at,
		cancelledAt: r.cancelled_at,
		commits: r.commits,
		images: parseStringList(r.images),
		pendingImages: parseStringList(r.pending_images),
		shots: parseStringList(r.shots),
		videos: parseVideos(r.videos),
		releaseVersion: r.release_version,
		releaseNotes: r.release_notes,
		deltaReviews: r.delta_reviews,
		deltaReviewHead: r.delta_review_head,
		deltaRetries: r.delta_retries,
		asked: parseAsked(r.asked),
		get gate(): PromptGateState | null {
			return parsed(this, "gate", parseGate(r.gate));
		},
		promptAuthor: r.prompt_author === "board" ? "board" : "user",
		model: r.model,
		keptFiles: parseStringList(r.kept_files),
		followUpOf: r.follow_up_of,
		followUpOfProject: r.follow_up_of_project,
		pushSha: r.push_sha,
		prNumber: r.pr_number,
		prUrl: r.pr_url,
		prHeadSha: r.pr_head_sha,
		prWatchAt: r.pr_watch_at,
		ciPrAnsweredKey: r.ci_pr_answered_key,
		ciPrAnsweredInfo: r.ci_pr_answered_info,
		pendingFeedback: r.pending_feedback === 1,
		sourcePrNumber: r.source_pr_number,
		sourcePrUrl: r.source_pr_url,
		sourcePrHeadRef: r.source_pr_head_ref,
		sourcePrHeadSha: r.source_pr_head_sha,
		sourcePrCrossRepo: r.source_pr_cross_repo === 1,
		sourcePrDependabot: r.source_pr_dependabot === 1,
		sourcePrSuperseded: r.source_pr_superseded === 1,
		sourceIssue: r.source_issue,
		followUpPrNumber: r.follow_up_pr_number,
		followUpPrUrl: r.follow_up_pr_url,
		topic: r.topic,
		dependsOn: parseStringList(r.depends_on),
		dependsWhy: parseDependsWhy(r.depends_why),
		updateIds: parseStringList(r.update_ids),
		updateMergeHead: r.update_merge_head,
		forkMergeHead: r.fork_merge_head,
		holdHead: r.hold_head,
		uncommittedFiles: parseStringList(r.uncommitted_files),
		get workCheckLog(): WorkCheckRun[] {
			return parsed(this, "workCheckLog", parseWorkCheckLog(r.work_check_log));
		},
		get syncGateLog(): SyncGateRun[] {
			return parsed(this, "syncGateLog", parseSyncGateLog(r.sync_gate_log));
		},
		workCheckSendbacks: r.work_check_sendbacks,
		workCheckHead: r.work_check_head,
		workCheckReport: r.work_check_report,
		priority: (r.priority as Task["priority"]) ?? null,
		closeCandidate: r.close_candidate,
		kind: r.kind as TaskKind,
		holdUntil: r.hold_until,
		holdProvider: r.hold_provider,
		holdWindow: r.hold_window,
		holdAttempts: r.hold_attempts,
		holdSetAt: r.hold_set_at,
		holdRole: r.hold_role,
		resumeAfter: r.resume_after,
		resumeWhenDone: r.resume_when_done,
		holdKind: r.hold_kind,
		checkRetries: r.check_retries,
		gateSlotGrantTurn: r.gate_slot_grant_turn,
		mergeBatch:
			r.merge_batch === null
				? null
				: (JSON.parse(r.merge_batch) as MergeCompanion[]),
		proposalSummary: parseProposalSummary(r.proposal_summary),
		retroBatch: parseRetroBatch(r.retro_batch),
		findingsCheckedAt: r.findings_checked_at,
		validatedAt: r.validated_at,
		leadAtDone: r.lead_at_done === 1,
		waitsValidation: r.waits_validation === 1,
		keyLimited: r.key_limited === 1,
		freshSession: r.fresh_session === 1,
		productionCheck: parseStoredProductionCheck(r.production_check),
		productionCheckState: parseProductionCheckState(r.production_check_state),
	};
}

function toTask(project: string, r: TaskRow): Task {
	return {
		...toListedTask(project, r),
		details: r.details,
		report: r.report,
		diffFiles: parseDiffFiles(r.diff_files),
		diffText: r.diff_text,
	};
}

/** One parsed diffstat entry, or null when the entry is wrong-shaped. */
function diffFileStat(entry: unknown): DiffFileStat | null {
	if (typeof entry !== "object" || entry === null) return null;
	const { file, plus, minus } = entry as Record<string, unknown>;
	if (typeof file !== "string") return null;
	if (plus !== null && typeof plus !== "number") return null;
	if (minus !== null && typeof minus !== "number") return null;
	return {
		file,
		plus: typeof plus === "number" ? plus : null,
		minus: typeof minus === "number" ? minus : null,
	};
}

/** Parses the stored diffstat JSON; null when absent. A wrong-shaped entry drops the whole list:
 * a half-valid stat list would understate the card's diff. */
function parseDiffFiles(raw: string | null): DiffFileStat[] | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return null;
		const files: DiffFileStat[] = [];
		for (const entry of value) {
			const stat = diffFileStat(entry);
			if (stat === null) return null;
			files.push(stat);
		}
		return files;
	} catch {
		return null;
	}
}

/** Parses the stored retro-batch JSON (docs/specs/retro-rule-batches.md); null when absent,
 * invalid JSON, or a wrong-shaped key. Entries keep only objects with a string source and
 * sourceProject. Never throws. */
function parseRetroBatch(raw: string | null): RetroBatch | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return null;
		const { project, week, entries } = value as Record<string, unknown>;
		if (
			typeof project !== "string" ||
			typeof week !== "string" ||
			!Array.isArray(entries)
		)
			return null;
		const kept: RetroBatch["entries"] = [];
		for (const entry of entries as unknown[]) {
			if (typeof entry !== "object" || entry === null) continue;
			const { source, sourceProject } = entry as Record<string, unknown>;
			if (typeof source === "string" && typeof sourceProject === "string")
				kept.push({ source, sourceProject });
		}
		return { project, week, entries: kept };
	} catch {
		return null;
	}
}

/** Parses the stored proposal-summary JSON; null when absent. A wrong-shaped entry drops the
 * whole summary: the drawer's decision panel needs all five fields to render. Never throws. */
function parseProposalSummary(raw: string | null): ProposalSummary | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return null;
		const { whatChanges, why, gain, risk, check, decision } = value as Record<
			string,
			unknown
		>;
		if (
			typeof whatChanges !== "string" ||
			!whatChanges ||
			typeof why !== "string" ||
			!why ||
			typeof gain !== "string" ||
			!gain ||
			typeof risk !== "string" ||
			!risk ||
			typeof check !== "string" ||
			!check
		)
			return null;
		// decision is optional: an older summary, or a wrong-shaped one, has none.
		return typeof decision === "string" && decision !== ""
			? { whatChanges, why, gain, risk, check, decision }
			: { whatChanges, why, gain, risk, check };
	} catch {
		return null;
	}
}

/** Parses the stored production check (OTTR-1367) through the one parser; bad JSON or a
 * check the parser rejects reads as null, like an absent check. */
function parseStoredProductionCheck(
	raw: string | null,
): ProductionCheck | null {
	if (raw === null) return null;
	try {
		const check = parseProductionCheck(JSON.parse(raw));
		return "error" in check ? null : check;
	} catch {
		return null;
	}
}

const PRODUCTION_CHECK_STATUSES: readonly string[] = [
	"watching",
	"verified",
	"returned",
];

/** Parses the stored production-check watch record (OTTR-1367); bad JSON, an unknown
 * status or a non-number since/lastRunAt/runs reads as null. A wrong-shaped optional
 * hit or followUpId is dropped alone, so the watch record itself stays readable. */
function parseProductionCheckState(
	raw: string | null,
): ProductionCheckState | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return null;
		const { status, since, lastRunAt, runs, hit, followUpId } = value as Record<
			string,
			unknown
		>;
		if (
			typeof status !== "string" ||
			!PRODUCTION_CHECK_STATUSES.includes(status) ||
			typeof since !== "number" ||
			typeof lastRunAt !== "number" ||
			typeof runs !== "number"
		)
			return null;
		const state: ProductionCheckState = {
			status: status as ProductionCheckState["status"],
			since,
			lastRunAt,
			runs,
		};
		const parsedHit = parseProductionHit(hit);
		if (parsedHit !== null) state.hit = parsedHit;
		if (typeof followUpId === "string") state.followUpId = followUpId;
		return state;
	} catch {
		return null;
	}
}

/** One stored probe hit, or null when it is absent or wrong-shaped. */
function parseProductionHit(
	value: unknown,
): ProductionCheckState["hit"] | null {
	if (typeof value !== "object" || value === null) return null;
	const { at, count, evidence } = value as Record<string, unknown>;
	if (
		typeof at !== "number" ||
		typeof count !== "number" ||
		!Array.isArray(evidence) ||
		!evidence.every((line) => typeof line === "string")
	)
		return null;
	return { at, count, evidence };
}

/** Parses the stored ask JSON via the shared normalizer; invalid or absent -> null. */
function parseAsked(raw: string | null): AskQuestion[] | null {
	if (raw === null) return null;
	try {
		return askQuestions({ questions: JSON.parse(raw) });
	} catch {
		return null;
	}
}

/** Parses the stored gate JSON (OTTR-823); invalid or absent -> null. */
function parseGate(raw: string | null): PromptGateState | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return null;
		const g = value as Partial<PromptGateState>;
		const state: PromptGateState = {
			hash: typeof g.hash === "string" ? g.hash : null,
			seen: typeof g.seen === "string" ? g.seen : null,
			fails: typeof g.fails === "number" ? g.fails : 0,
			sig: typeof g.sig === "string" ? g.sig : null,
			parked: g.parked === true,
		};
		// OTTR-904: the gate's assumptions and adopted check ride through when they parse.
		if (Array.isArray(g.assumptions))
			state.assumptions = g.assumptions.filter(
				(a): a is GateAssumption =>
					typeof a === "object" &&
					a !== null &&
					typeof a.question === "string" &&
					typeof a.answer === "string",
			);
		if (typeof g.check === "string" && g.check !== "") state.check = g.check;
		// OTTR-1160: the parked section's context lines ride through when they parse.
		if (Array.isArray(g.context))
			state.context = g.context.filter(
				(l): l is string => typeof l === "string",
			);
		// OTTR-1454: the error-park streak's timed-retry count rides through when it parses.
		if (
			typeof g.retries === "number" &&
			Number.isFinite(g.retries) &&
			g.retries > 0
		)
			state.retries = g.retries;
		// OTTR-941: the duplicate-work gate's stamp rides through when it parses.
		const dup = parseDupStamp(g.dup);
		if (dup !== null) state.dup = dup;
		return state;
	} catch {
		return null;
	}
}

/** One parsed duplicate-work gate stamp (OTTR-941), or null when it is absent or wrong-shaped. */
function parseDupStamp(raw: unknown): DupGateStamp | null {
	if (typeof raw !== "object" || raw === null) return null;
	const d = raw as Record<string, unknown>;
	if (
		d.verdict !== "duplicate" &&
		d.verdict !== "partial" &&
		d.verdict !== "new" &&
		d.verdict !== "error"
	)
		return null;
	return typeof d.note === "string"
		? { verdict: d.verdict, note: d.note }
		: { verdict: d.verdict };
}

function parseStringList(raw: string): string[] {
	if (raw === "[]") return []; // almost every list of almost every card
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return [];
		return value.filter((entry): entry is string => typeof entry === "string");
	} catch {
		return [];
	}
}

function parseVideos(raw: string): VideoProof[] {
	if (raw === "[]") return [];
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return [];
		const videos: VideoProof[] = [];
		for (const entry of value) {
			if (!isVideoProof(entry)) continue;
			videos.push(entry);
			if (videos.length === MAX_PROOF_VIDEOS_PER_CARD) break;
		}
		return videos;
	} catch {
		return [];
	}
}

/** One parsed blocker, or null when the entry is wrong-shaped (it drops alone). */
function parseWorkCheckBlocker(b: unknown): WorkCheckBlocker | null {
	if (typeof b !== "object" || b === null) return null;
	const blocker = b as Record<string, unknown>;
	if (typeof blocker.finding !== "string") return null;
	return {
		id:
			Number.isInteger(blocker.id) && (blocker.id as number) > 0
				? (blocker.id as number)
				: undefined,
		finding: blocker.finding,
		quote: typeof blocker.quote === "string" ? blocker.quote : "",
		severity:
			blocker.severity === "important" ||
			blocker.severity === "nit" ||
			blocker.severity === "pre-existing"
				? blocker.severity
				: undefined,
		bugClass:
			typeof blocker.bugClass === "string" ? blocker.bugClass : undefined,
		consequence:
			typeof blocker.consequence === "string" && blocker.consequence !== ""
				? blocker.consequence
				: undefined,
		status:
			blocker.status === "fixed" ||
			blocker.status === "overridden" ||
			blocker.status === "stale"
				? blocker.status
				: undefined,
		statusReason:
			typeof blocker.statusReason === "string"
				? blocker.statusReason
				: undefined,
		rode: blocker.rode === true ? true : undefined,
	};
}

/** One parsed work-check run, or null when the entry is wrong-shaped (it drops alone). */
function parseWorkCheckRun(r: unknown): WorkCheckRun | null {
	if (typeof r !== "object" || r === null) return null;
	const e = r as Record<string, unknown>;
	if (
		typeof e.at !== "number" ||
		(e.outcome !== "pass" &&
			e.outcome !== "blockers" &&
			e.outcome !== "error") ||
		!Array.isArray(e.blockers) ||
		!Array.isArray(e.notes)
	)
		return null;
	const blockers: WorkCheckBlocker[] = [];
	for (const b of e.blockers) {
		const blocker = parseWorkCheckBlocker(b);
		if (blocker !== null) blockers.push(blocker);
	}
	return {
		at: e.at,
		model: typeof e.model === "string" ? e.model : null,
		// The routed check role is user data (any nonempty role name); a non-string
		// drops, so one corrupt field never erases the run's history.
		role: typeof e.role === "string" && e.role !== "" ? e.role : undefined,
		outcome: e.outcome,
		blockers,
		notes: e.notes.filter((n): n is string => typeof n === "string"),
		durationMs: typeof e.durationMs === "number" ? e.durationMs : 0,
		error: typeof e.error === "string" ? e.error : undefined,
		warn: typeof e.warn === "string" ? e.warn : undefined,
		direction: typeof e.direction === "string" ? e.direction : undefined,
		userDecision: e.userDecision === true ? true : undefined,
		lastBlockerId:
			Number.isInteger(e.lastBlockerId) && (e.lastBlockerId as number) > 0
				? (e.lastBlockerId as number)
				: undefined,
		stoppedMerge:
			Number.isInteger(e.stoppedMerge) && (e.stoppedMerge as number) >= 0
				? (e.stoppedMerge as number)
				: undefined,
	};
}

/** Parses the stored work-check log; a wrong-shaped run or blocker drops that entry only, so
 * one corrupt run never erases the history the card shows. */
function parseWorkCheckLog(raw: string): WorkCheckRun[] {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(value)) return [];
	const runs: WorkCheckRun[] = [];
	for (const entry of value) {
		const run = parseWorkCheckRun(entry);
		if (run !== null) runs.push(run);
	}
	return runs.slice(-20);
}

/** Parses one stored sync-gate record; null drops that entry only, so one corrupt
 *  record never erases the run history the card shows. */
function parseSyncGateRun(r: unknown): SyncGateRun | null {
	if (typeof r !== "object" || r === null) return null;
	const e = r as Record<string, unknown>;
	if (typeof e.at !== "number") return null;
	const files: SyncGateFileHash[] = Array.isArray(e.files)
		? e.files.flatMap((f): SyncGateFileHash[] => {
				if (typeof f !== "object" || f === null) return [];
				const h = f as Record<string, unknown>;
				if (typeof h.path !== "string") return [];
				return [
					{
						path: h.path,
						sourceSha256:
							typeof h.sourceSha256 === "string" ? h.sourceSha256 : null,
						installedSha256:
							typeof h.installedSha256 === "string" ? h.installedSha256 : null,
						match: h.match === true,
					},
				];
			})
		: [];
	return {
		at: e.at,
		// The OTTR-1362 gate fields round-trip only with a known value: an unknown
		// gate or ref drops the field, never the record, and an absent gate reads
		// as the OTTR-1267 `sync` gate.
		...(e.gate === "sync" ||
		e.gate === "sync-projects" ||
		e.gate === "agent-data-sync"
			? { gate: e.gate }
			: {}),
		...(e.ref === "head" || e.ref === "main" ? { ref: e.ref } : {}),
		...(typeof e.project === "string" && e.project !== ""
			? { project: e.project }
			: {}),
		head: typeof e.head === "string" ? e.head : undefined,
		code: typeof e.code === "number" ? e.code : null,
		output: typeof e.output === "string" ? e.output : "",
		truncated: e.truncated === true,
		files,
		...(Array.isArray(e.skipped)
			? {
					skipped: e.skipped.flatMap((s): SyncGateSkip[] => {
						if (typeof s !== "object" || s === null) return [];
						const k = s as Record<string, unknown>;
						if (typeof k.path !== "string") return [];
						return [
							{
								path: k.path,
								reason: typeof k.reason === "string" ? k.reason : "",
							},
						];
					}),
				}
			: {}),
		durationMs: typeof e.durationMs === "number" ? e.durationMs : 0,
		error: typeof e.error === "string" ? e.error : undefined,
	};
}

/** Parses the stored sync-gate log; a wrong-shaped record drops that entry only. */
function parseSyncGateLog(raw: string): SyncGateRun[] {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(value)) return [];
	const runs: SyncGateRun[] = [];
	for (const entry of value) {
		const run = parseSyncGateRun(entry);
		if (run !== null) runs.push(run);
	}
	return runs.slice(-20);
}

function toTurn(r: TurnRow): Turn {
	return {
		id: r.id,
		taskId: r.task_id,
		kind: r.kind as TurnKind,
		prompt: r.prompt,
		input: r.input,
		inputBy: r.input_by as "user" | "supervisor" | null,
		startedAt: r.started_at,
		endedAt: r.ended_at,
		pid: r.pid,
		exitCode: r.exit_code,
		outcome: r.outcome as OutcomeStatus | null,
		summary: r.summary,
		details: r.details,
		question: r.question,
		error: r.error,
		model: r.model,
		dispatchedModel: r.dispatched_model,
		modelReason: r.model_reason,
		usageResetAt: r.usage_reset_at,
		layer: r.layer,
		ranOn: r.ran_on,
		logOffset: r.log_offset,
		agentAsk: r.agent_ask,
	};
}

/** The ask panel's unsent answers: `fp` fingerprints the questions, `answers` maps a question index to its answer, `at` is the client's change time in ms. */
export interface AskDraft {
	fp: string;
	answers: Record<string, string>;
	at: number;
}

// Column names for dynamic UPDATEs are this hardcoded whitelist only — values always bind via `?`.
// Keyed by the patch fields (R4-8): a new Task/Turn field extends TaskPatch/TurnPatch, so a
// missing column mapping here is a compile error instead of a silently dropped write.
/** Result of a revision-guarded write: ok carries the written task, a conflict
 * carries the row as it stands now (the route answers 409 with it). */
export type RevisionResult =
	{ ok: true; task: Task } | { ok: false; task: Task };

export type TaskPatch = Partial<
	// kind stays out of TaskPatch: it is set once by createTask and never patched.
	// revision stays out too: it moves only inside the UPDATE (optimistic-lock counter).
	Omit<
		Task,
		| "id"
		| "project"
		| "createdAt"
		| "updatedAt"
		| "doneAt"
		| "leadAtDone"
		| "kind"
		| "revision"
	>
>;
export type TurnPatch = Partial<
	Omit<Turn, "id" | "taskId" | "kind" | "prompt" | "startedAt">
>;
const TASK_COLUMNS: Record<keyof TaskPatch, string> = {
	title: "title",
	prompt: "prompt",
	stage: "stage",
	state: "state",
	needsReason: "needs_reason",
	pendingPrompt: "pending_prompt",
	pendingBy: "pending_by",
	pushRetries: "push_retries",
	branch: "branch",
	base: "base",
	mainBase: "main_base",
	worktree: "worktree",
	sessionId: "session_id",
	summary: "summary",
	details: "details",
	report: "report",
	research: "research",
	steps: "research_steps",
	starred: "starred",
	mergeHead: "merge_head",
	queuedAt: "queued_at",
	cancelledAt: "cancelled_at",
	commits: "commits",
	images: "images",
	pendingImages: "pending_images",
	shots: "shots",
	videos: "videos",
	releaseVersion: "release_version",
	releaseNotes: "release_notes",
	deltaReviews: "delta_reviews",
	deltaReviewHead: "delta_review_head",
	deltaRetries: "delta_retries",
	asked: "asked",
	gate: "gate",
	promptAuthor: "prompt_author",
	model: "model",
	keptFiles: "kept_files",
	followUpOf: "follow_up_of",
	followUpOfProject: "follow_up_of_project",
	pushSha: "push_sha",
	prNumber: "pr_number",
	prUrl: "pr_url",
	prHeadSha: "pr_head_sha",
	prWatchAt: "pr_watch_at",
	ciPrAnsweredKey: "ci_pr_answered_key",
	ciPrAnsweredInfo: "ci_pr_answered_info",
	pendingFeedback: "pending_feedback",
	sourcePrNumber: "source_pr_number",
	sourcePrUrl: "source_pr_url",
	sourcePrHeadRef: "source_pr_head_ref",
	sourcePrHeadSha: "source_pr_head_sha",
	sourcePrCrossRepo: "source_pr_cross_repo",
	sourcePrDependabot: "source_pr_dependabot",
	sourcePrSuperseded: "source_pr_superseded",
	sourceIssue: "source_issue",
	followUpPrNumber: "follow_up_pr_number",
	followUpPrUrl: "follow_up_pr_url",
	topic: "topic",
	dependsOn: "depends_on",
	dependsWhy: "depends_why",
	updateIds: "update_ids",
	updateMergeHead: "update_merge_head",
	forkMergeHead: "fork_merge_head",
	holdHead: "hold_head",
	diffFiles: "diff_files",
	diffText: "diff_text",
	uncommittedFiles: "uncommitted_files",
	workCheckLog: "work_check_log",
	syncGateLog: "sync_gate_log",
	workCheckSendbacks: "work_check_sendbacks",
	workCheckHead: "work_check_head",
	workCheckReport: "work_check_report",
	priority: "priority",
	closeCandidate: "close_candidate",
	holdUntil: "hold_until",
	holdProvider: "hold_provider",
	holdWindow: "hold_window",
	holdAttempts: "hold_attempts",
	holdSetAt: "hold_set_at",
	holdRole: "hold_role",
	resumeAfter: "resume_after",
	resumeWhenDone: "resume_when_done",
	holdKind: "hold_kind",
	checkRetries: "check_retries",
	gateSlotGrantTurn: "gate_slot_grant_turn",
	mergeBatch: "merge_batch",
	proposalSummary: "proposal_summary",
	retroBatch: "retro_batch",
	findingsCheckedAt: "findings_checked_at",
	validatedAt: "validated_at",
	waitsValidation: "waits_validation",
	keyLimited: "key_limited",
	freshSession: "fresh_session",
	productionCheck: "production_check",
	productionCheckState: "production_check_state",
};

// Wide text columns the list read never selects (OTTR-866): diff_text alone is up to
// 200 KB per card, and no list caller reads any of them; getTask loads them per task.
const LIST_WIDE_COLUMNS: Record<string, true> = {
	diff_text: true,
	details: true,
	report: true,
	diff_files: true,
};

// Derived from TASK_COLUMNS, so a new Task field (a compile error there until mapped)
// joins the list read automatically.
const TASK_LIST_COLUMNS = [
	"id",
	"created_at",
	"updated_at",
	"done_at",
	// lead_at_done is never caller-settable (not in TASK_COLUMNS), but the scheduler's
	// merge hold reads it from list rows (OTTR-963).
	"lead_at_done",
	"kind",
	// revision is not in TASK_COLUMNS (never caller-settable), so the board still gets it
	// on list rows and can send it back with guarded edits.
	"revision",
	"insertion_ordinal",
	// The board build takes the titles from the cached rows (boardTitleFacts).
	"session_title",
	"title_source",
	...Object.values(TASK_COLUMNS).filter((c) => !(c in LIST_WIDE_COLUMNS)),
].join(", ");

/** SQLite notes the id of each changed task row itself, so no SQL text must be judged
 * (docs/specs/task-list-cache.md). Everything is temporary: it belongs to this connection,
 * and a rollback takes back the notes and the read number like every other write. */
const TASK_LIST_JOURNAL = `
	CREATE TEMP TABLE task_list_changes (id TEXT);
	CREATE TEMP TABLE task_list_reads (n INTEGER NOT NULL);
	INSERT INTO temp.task_list_reads VALUES (0);
	CREATE TEMP TRIGGER task_list_insert AFTER INSERT ON main.tasks BEGIN
		INSERT INTO task_list_changes VALUES (NEW.id);
	END;
	CREATE TEMP TRIGGER task_list_update AFTER UPDATE ON main.tasks BEGIN
		INSERT INTO task_list_changes VALUES (OLD.id), (NEW.id);
	END;
	CREATE TEMP TRIGGER task_list_delete AFTER DELETE ON main.tasks BEGIN
		INSERT INTO task_list_changes VALUES (OLD.id);
	END;
`;

/** More changed rows than this: one read of the whole table is the simpler choice. */
const TASK_LIST_MAX_CHANGES = 500;

/** The order of the task list: the newest first, and for the same time the later insert.
 * No subtraction: the driver returns an integer above 2^53 as a BigInt. */
function newestFirst(a: TaskListRow, b: TaskListRow): number {
	const [x, y] =
		a.created_at === b.created_at
			? [a.insertion_ordinal, b.insertion_ordinal]
			: [a.created_at, b.created_at];
	return x < y ? 1 : -1;
}

const TURN_COLUMNS: Record<keyof TurnPatch, string> = {
	endedAt: "ended_at",
	pid: "pid",
	exitCode: "exit_code",
	outcome: "outcome",
	summary: "summary",
	details: "details",
	question: "question",
	error: "error",
	model: "model",
	dispatchedModel: "dispatched_model",
	modelReason: "model_reason",
	usageResetAt: "usage_reset_at",
	input: "input",
	inputBy: "input_by",
	layer: "layer",
	ranOn: "ran_on",
	logOffset: "log_offset",
	agentAsk: "agent_ask",
};

/**
 * A project's task data dir (logs, sessions, images, handoffs, quarantine, release notes):
 * `<project>/.tasks`, or `$OTTR_DATA_DIR/<folder name>` when the board keeps its state
 * outside the checkouts (compose: one volume the server and the workers mount at the
 * same path). tasks.db lives here only when OTTR_SERVER_DATA_DIR is unset (serverDirFor).
 * ponytail: keyed by folder name, which the board already uses as the
 * project id; renaming a project folder under OTTR_DATA_DIR needs its data dir renamed too.
 */
export function tasksDirFor(projectPath: string): string {
	const dataDir = process.env.OTTR_DATA_DIR;
	return dataDir
		? join(resolve(dataDir), basename(projectPath))
		: join(projectPath, ".tasks");
}

/**
 * The dir of the state the server trusts (tasks.db: settings incl. the releaseCommand it
 * runs, worktree paths; the fork mirror cache). Workers mount OTTR_DATA_DIR read-write, so
 * this state must not live there: `$OTTR_SERVER_DATA_DIR/<folder name>` on a volume only the
 * server mounts. Unset (native start, tests): the tasks dir, as before.
 */
function serverDirFor(projectPath: string): string {
	const serverDataDir = process.env.OTTR_SERVER_DATA_DIR;
	return serverDataDir
		? join(resolve(serverDataDir), basename(projectPath))
		: tasksDirFor(projectPath);
}

export type AdoptResult = {
	name: string;
	status: "adopted" | "failed";
	error?: string;
};

/** Adopts one old per-task DB into the server dir; null when the dir holds no adoptable
 * tasks.db or the server already has one. A StoreLockedError (a live board holds the DB)
 * propagates; any other failure comes back as a failed AdoptResult. */
async function adoptOne(
	oldDir: string,
	name: string,
	newDir: string,
): Promise<AdoptResult | null> {
	const oldDb = join(oldDir, "tasks.db");
	try {
		if (!lstatSync(oldDir).isDirectory()) return null;
		if (!lstatSync(oldDb).isFile()) return null;
	} catch {
		return null; // no tasks.db in this dir
	}
	const newDb = join(newDir, "tasks.db");
	if (existsSync(newDb)) return null;
	let db: SQLiteDatabase;
	try {
		db = await openLocked(oldDb);
	} catch (err) {
		if (err instanceof StoreLockedError) throw err;
		return {
			name,
			status: "failed",
			error: err instanceof Error ? err.message : String(err),
		};
	}
	let open = true;
	try {
		mkdirSync(newDir, { recursive: true });
		const tmp = join(newDir, "tasks.db.adopting");
		rmSync(tmp, { force: true });
		await vacuumInto(db, tmp, ["tasks", "turns"]);
		renameSync(tmp, newDb);
		open = false;
		await closeLocked(db);
		renameSync(oldDb, join(oldDir, "tasks.db.moved-to-server"));
		return { name, status: "adopted" };
	} catch (err) {
		if (open) await closeLocked(db);
		return {
			name,
			status: "failed",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/** The adoption marker's file name below OTTR_SERVER_DATA_DIR; the restore tool writes it too. */
export const ADOPTED_MARKER = ".adopted";

/**
 * One-time move of the task DBs that older boards kept on the worker-shared data dir into
 * the server-only dir. The marker makes it one-time: a tasks.db a worker plants later is
 * never adopted. A StoreLockedError (a live board holds the DB) goes up to stop the boot.
 */
export async function adoptSharedProjectData(
	dataDir: string,
	serverDataDir: string,
): Promise<AdoptResult[]> {
	const marker = join(serverDataDir, ADOPTED_MARKER);
	if (existsSync(marker)) return [];
	const results: AdoptResult[] = [];
	const names = existsSync(dataDir) ? readdirSync(dataDir) : [];
	for (const name of names) {
		const result = await adoptOne(
			join(dataDir, name),
			name,
			join(serverDataDir, name),
		);
		if (result !== null) results.push(result);
	}
	mkdirSync(serverDataDir, { recursive: true });
	writeFileSync(marker, `${new Date().toISOString()}\n`);
	return results;
}

/**
 * The trusted root above a project's task data dir: `$OTTR_DATA_DIR` (a mount point no
 * worker can replace), or the project checkout. Server writes below it go through
 * src/confine.ts, so a symlink a worker plants under it is never followed (OTTR-172).
 */
function dataRootFor(projectPath: string): string {
	const dataDir = process.env.OTTR_DATA_DIR;
	return dataDir ? resolve(dataDir) : resolve(projectPath);
}

/** Writes an ignore-everything .gitignore (and its parents) below anchor unless one exists. */
function writeIgnoreAll(anchor: string, file: string): void {
	try {
		writeBelow(anchor, file, "*\n", "exclusive");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
}

export function discoverProjects(
	roots: string[],
	extra: string[] = [],
	removed: string[] = [],
	registeredProjects?: readonly string[],
): string[] {
	// One path per basename: the board keys projects (and their OTTR_DATA_DIR data dirs) by
	// folder name, so two roots may not contribute the same name twice. Removed paths drop out
	// before dedupe, or a removed project would claim the name and hide a wanted duplicate.
	// Explicit extra paths go first — an explicit path wins over a root scan — then first root
	// hit wins.
	const byName = new Map<string, string>();
	const registered =
		registeredProjects === undefined ? null : new Set(registeredProjects);
	const add = (dir: string): void => {
		const abs = resolve(dir);
		if (removed.some((r) => platform.samePath(r, abs))) return;
		const name = basename(abs);
		if (registered === null) {
			if (!existsSync(join(serverDirFor(abs), "tasks.db"))) return;
		} else if (
			!registered.has(name) ||
			!existsSync(abs) ||
			!lstatSync(abs).isDirectory()
		) {
			return;
		}
		if (!byName.has(name)) byName.set(name, abs);
	};
	for (const p of extra) add(resolve(p));
	for (const root of roots) {
		let entries: Dirent[];
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch {
			continue; // missing/unreadable root: skip
		}
		for (const entry of entries) {
			if (entry.isDirectory()) add(resolve(root, entry.name));
		}
	}
	return [...byName.values()].sort();
}

/**
 * Short board-card name cut from the prompt line at a word boundary. The stopgap a card shows
 * before omp or the agent titles the session; never persisted, so the real title still wins.
 *
 * Defined in prompts.ts (the proposal reasons cut source titles with it too); re-exported here
 * for the store's own callers.
 */
export { shortTitle };

/** Per-task turn facts the board card build needs, batched by boardCardFacts: one scan
 * replaces the two listTurns calls and the lastTurnModel query the build ran per card. */
export interface BoardTurnFacts {
	/** Start of the task's first turn; null when none ran. */
	firstTurnAt: number | null;
	/** The task's first turn without an end, in id order (runStartedAt/etaMs); null when none is open. */
	openTurn: { startedAt: number; kind: TurnKind; model: string | null } | null;
	/** The newest recorded model: lastTurnModel's answer. */
	lastModel: string | null;
	/** The last work-kind turn's outcome, what answeredCard scans; null when no work turn ran. */
	lastWorkOutcome: OutcomeStatus | null;
	/** The task's newest settled turn (lastSettledTurn's answer); null when no turn has ended. */
	settled: {
		id: number;
		error: string | null;
		outcome: string | null;
		exitCode: number | null;
	} | null;
}

/** Per pr_review card facts the board card build and the alert diff read, batched by
 * boardCardFacts: one grouped query and one pr_review row scan per project. */
export interface BoardPrFact {
	/** The pr_review row's number; every fact comes from a row, so it is set. */
	number: number;
	/** The draft run stamp, or null when no run finished. */
	draft: number | null;
	/** The unseen comment stamp, or null when nothing waits. */
	comments: number | null;
	/** The board-posted PR number and head while the board's own post is still the
	 * current one; null otherwise. The head keys the posted occurrence: the same PR
	 * URL serves every head. `current` is false once a newer reviewed head lands. */
	posted: { number: number; head: string; current: boolean } | null;
}

/** One append-only lifecycle record in the `events` table: task created, a stage or state transition, or an error. */
export interface StatEvent {
	at: number;
	taskId: string | null;
	kind: "create" | "stage" | "state" | "error";
	from: string | null;
	to: string | null;
	detail: string | null;
}

// Per-key runtime validation, shared by getSettings; keyed so a new ProjectSettings
// field must declare its shape here or stored values silently keep the default.
const SETTINGS_SHAPES = {
	maxParallel: "number|null",
	mergeBatch: "number",
	copyExtra: "string[]",
	displayName: "string",
	iconText: "string",
	releaseCommand: "string",
	releaseEnv: "string",
	postReleaseCommand: "string|null",
	postReleaseLanding: "string",
	postReleasePaths: "string[]",
	archReviewCap: "number",
	validationBatchSize: "number",
	maxImages: "number",
	keptWorktreeDays: "number",
	autoTend: "boolean",
	autoTendLimit: "number",
	tendChurnGlobs: "string[]",
	holdUpdateMerges: "boolean",
	forkMergeHold: "boolean",
	retroSince: "number",
	retroFilter: "boolean",
	retroAutoStart: "boolean",
	forkResearch: "boolean",
	trendingScout: "boolean",
	projectSupervisor: "string",
	supervisorModel: "string|null",
	prReviews: "boolean",
	prReviewNotify: "boolean",
	prReviewApprove: "boolean",
	prReviewRequestChanges: "boolean",
	prReviewManualPost: "boolean",
	prMode: "boolean",
	issueWatch: "boolean",
	codeScanWatch: "boolean",
	codeScanAutoStart: "boolean",
	issueWatchSince: "number",
	ompWatch: "boolean",
	dependabotWarn: "boolean",
	autoDeltaReview: "boolean",
	microVm: "boolean",
	setupChecklist: "boolean",
	targetBranch: "string|null",
	originUrl: "string|null",
	originDefaultBranch: "string|null",
	taskIdPrefix: "string|null",
	jiraConnection: "string|null",
	jiraLastJql: "string|null",
	defaultModel: "string|null",
	nonProductPaths: "string[]",
} as const satisfies Record<keyof ProjectSettings, string>;

/** Validates one stored settings value; undefined when corrupt or of the wrong shape (keep default). */
function parseSetting(
	key: string,
	value: unknown,
): ProjectSettings[keyof ProjectSettings] | undefined {
	const shape = SETTINGS_SHAPES[key as keyof ProjectSettings];
	if (shape === undefined) return undefined;
	if (shape === "string[]")
		return Array.isArray(value) ? value.map(String) : undefined;
	if (shape === "number|null")
		return value === null || typeof value === "number"
			? (value as ProjectSettings[keyof ProjectSettings])
			: undefined;
	if (shape === "string|null")
		return value === null || typeof value === "string"
			? (value as ProjectSettings[keyof ProjectSettings])
			: undefined;
	if (typeof value !== shape) return undefined;
	return value as ProjectSettings[keyof ProjectSettings];
}

/** Logs a project store's failure at most once per 10 minutes per project: diagnosable, not spam.
 *  Lives beside the store because its fire-and-forget work (the transcript backfills and the
 *  turn-end captures) has no caller to throw into. */
const lastStoreErrorAt = new Map<string, number>();

/** Sessions whose transcript was refused as oversize; cost stays NULL and every later
 * capture in this process skips them. Process-wide by design: session transcripts only
 * grow, and store instances are created fresh per open, so an instance memo would never
 * outlive the backfill that needs it. */
const oversizeSessions = new Set<string>();

/** Clears the oversize-session memo; exists for tests (the memo is process-wide). */
export function resetOversizeSessions(): void {
	oversizeSessions.clear();
}

export function logStoreError(name: string, err: unknown): void {
	const now = Date.now();
	if (now - (lastStoreErrorAt.get(name) ?? 0) < 600_000) return;
	lastStoreErrorAt.set(name, now);
	console.error(`project ${name}:`, err);
}

/** A trending verdict's repo: lowercase `owner/repo`. */
const TRENDING_REPO_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

interface TrendingVerdictRow {
	repo: string;
	verdict: TrendingVerdictKind;
	reason: string;
	rejected_by_user: number;
	first_seen_at: number;
	judged_at: number;
	scout_card_id: string | null;
	proposal_card_id: string | null;
}

function rowToTrendingVerdict(r: TrendingVerdictRow): TrendingVerdict {
	return {
		repo: r.repo,
		verdict: r.verdict,
		reason: r.reason,
		rejectedByUser: r.rejected_by_user === 1,
		firstSeenAt: r.first_seen_at,
		judgedAt: r.judged_at,
		scoutCardId: r.scout_card_id,
		proposalCardId: r.proposal_card_id,
	};
}

/** Serializes one task patch value for binding: JSON arrays and objects, booleans as
 * 0/1, scalars pass through. */
function bindTaskValue(
	value: string | number | boolean | object | null,
): string | number | null {
	// Serialize JSON arrays and records; null and the scalars pass through.
	return Array.isArray(value)
		? JSON.stringify(value)
		: typeof value === "boolean"
			? value
				? 1
				: 0
			: value !== null && typeof value === "object"
				? JSON.stringify(value)
				: (value as string | number | null);
}

export class ProjectStore {
	readonly path: string;
	readonly name: string;
	readonly tasksDir: string;
	/** Server-only dir (serverDirFor): tasks.db, the fork cache, and checkSessionsDir. */
	readonly serverDir: string;
	/** The project's saved Stryker mutation caches (docs/specs/mutation-cache.md):
	 * `<serverDir>/mutation-cache/`, created on first use. Server-only state, so a
	 * worker turn cannot poison the seed. */
	readonly mutationCacheDir: string;
	/** Anchor for confined writes below tasksDir (dataRootFor). */
	readonly dataRoot: string;
	readonly sessionsDir: string;
	/** Sessions of the board-side check runs (startCheckRun): under the server-only dir, so a
	 * check transcript that captures a read of server-only state never lands on the
	 * worker-shared data volume (OTTR-985). Equals sessionsDir when OTTR_SERVER_DATA_DIR is unset. */
	readonly checkSessionsDir: string;
	readonly worktreesDir: string;

	private readonly db: StoreDatabase;
	private readonly queue: StoreQueue;
	/** Settles when open's fire-and-forget transcript backfills (cost columns, done
	 * context) have landed; rejection-free. Reads that must see the filled columns await
	 * it. Assigned after the migrations (OTTR-884 merge): the fills start on the
	 * migrated database. */
	backfill: Promise<void> = Promise.resolve();

	/** Raw TASK_LIST_COLUMNS rows of the last list read (docs/specs/task-list-cache.md),
	 * and the number they are current for: the read number of the journal (SQLite) or the
	 * write counter of the driver (PostgreSQL). toListedTask still maps per call, so
	 * callers keep today's fresh row objects and no mutable state is shared. */
	private taskListCache: { n: number; rows: TaskListRow[] } | null = null;

	private constructor(projectPath: string, db: StoreDatabase) {
		this.path = projectPath;
		this.name = basename(projectPath);
		this.tasksDir = tasksDirFor(projectPath);
		this.serverDir = serverDirFor(projectPath);
		this.mutationCacheDir = join(this.serverDir, "mutation-cache");
		this.dataRoot = dataRootFor(projectPath);
		this.sessionsDir = join(this.tasksDir, "sessions");
		this.checkSessionsDir = join(this.serverDir, "sessions");
		this.worktreesDir = join(projectPath, ".worktrees");
		this.db = db;

		this.queue =
			db instanceof PostgresDatabase
				? db.createQueue()
				: new StoreQueue({
						begin: () => db.exec("BEGIN"),
						commit: () => db.exec("COMMIT"),
						rollback: () => db.rollback(),
					});
	}

	async transaction<T>(work: () => T | Promise<T>): Promise<T> {
		// Public callbacks can have external effects. Never repeat them after connection loss.
		return this.queue.transaction(work, { replay: false });
	}

	/** Moves on each write that changed data. The scheduler tick and the /api/state
	 * cache compare it to see a write that did not publish (OTTR-1584). */
	get writeMark(): number {
		return this.db.writeMark;
	}

	static async init(projectPath: string): Promise<ProjectStore> {
		const root = resolve(projectPath);
		const tasksDir = tasksDirFor(root);
		const dataRoot = dataRootFor(root);
		mkdirBelow(dataRoot, join(tasksDir, "logs"));
		mkdirBelow(dataRoot, join(tasksDir, "sessions"));
		writeIgnoreAll(dataRoot, join(tasksDir, ".gitignore"));
		writeIgnoreAll(root, join(root, ".worktrees", ".gitignore"));
		return await ProjectStore.open(root);
	}

	private static async convergeInsertionOrdinals(
		db: SQLiteDatabase,
		cols: string[],
	): Promise<void> {
		await db.exec("BEGIN");
		try {
			await ProjectStore.addColumn(
				db,
				cols,
				"insertion_ordinal",
				"ALTER TABLE tasks ADD COLUMN insertion_ordinal INTEGER",
			);
			const counter = await db
				.query<{ value: string }, []>(
					"SELECT value FROM settings WHERE key = 'task-insertion-ordinal'",
				)
				.get();
			if (counter !== null && !/^[0-9]+$/.test(counter.value))
				throw new Error("Invalid task insertion ordinal counter");
			let ordinal = counter === null ? 0n : BigInt(counter.value);
			if (ordinal > 9223372036854775807n)
				throw new RangeError("Task insertion ordinal exhausted");
			const invalid = await db
				.query<{ id: string }, []>(
					"SELECT id FROM tasks WHERE insertion_ordinal IS NOT NULL AND (typeof(insertion_ordinal) <> 'integer' OR insertion_ordinal <= 0) LIMIT 1",
				)
				.get();
			if (invalid !== null) throw new Error("Invalid task insertion ordinal");
			const maximum = await db
				.query<{ ordinal: number | bigint | null }, []>(
					"SELECT MAX(insertion_ordinal) AS ordinal FROM tasks",
				)
				.get();
			if (maximum?.ordinal != null && BigInt(maximum.ordinal) > ordinal)
				ordinal = BigInt(maximum.ordinal);
			const pending = await db
				.query<{ id: string }, []>(
					"SELECT id FROM tasks WHERE insertion_ordinal IS NULL ORDER BY rowid ASC",
				)
				.all();
			for (const row of pending) {
				ordinal += 1n;
				if (ordinal > 9223372036854775807n)
					throw new RangeError("Task insertion ordinal exhausted");
				await db.run("UPDATE tasks SET insertion_ordinal = ? WHERE id = ?", [
					ordinal,
					row.id,
				]);
			}
			await db.run(
				"INSERT INTO settings (key, value) VALUES ('task-insertion-ordinal', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[ordinal.toString()],
			);
			await ProjectStore.installInsertionOrdinalTriggers(db);
			await db.exec("COMMIT");
		} catch (error) {
			await db.rollback();
			throw error;
		}
	}

	/** Raw SQLite demo/import inserts share the persistent allocation counter. */
	private static async installInsertionOrdinalTriggers(
		db: SQLiteDatabase,
	): Promise<void> {
		await db.exec(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_insertion_ordinal ON tasks (insertion_ordinal);
			CREATE TRIGGER IF NOT EXISTS tasks_insertion_ordinal_insert
			AFTER INSERT ON tasks BEGIN
				SELECT CASE WHEN NEW.insertion_ordinal IS NULL AND
					CAST((SELECT value FROM settings WHERE key = 'task-insertion-ordinal') AS INTEGER) = 9223372036854775807
					THEN RAISE(ABORT, 'Task insertion ordinal exhausted') END;
				UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
					WHERE key = 'task-insertion-ordinal' AND NEW.insertion_ordinal IS NULL;
				UPDATE tasks SET insertion_ordinal = CAST(
					(SELECT value FROM settings WHERE key = 'task-insertion-ordinal') AS INTEGER)
					WHERE id = NEW.id AND NEW.insertion_ordinal IS NULL;
				SELECT CASE WHEN (SELECT insertion_ordinal FROM tasks WHERE id = NEW.id) IS NULL
					OR (SELECT insertion_ordinal FROM tasks WHERE id = NEW.id) <= 0
					OR typeof((SELECT insertion_ordinal FROM tasks WHERE id = NEW.id)) <> 'integer'
					THEN RAISE(ABORT, 'Invalid task insertion ordinal') END;
				UPDATE settings SET value = CAST(NEW.insertion_ordinal AS TEXT)
					WHERE key = 'task-insertion-ordinal'
					AND CAST(value AS INTEGER) < NEW.insertion_ordinal;
			END;
			CREATE TRIGGER IF NOT EXISTS tasks_insertion_ordinal_update
			AFTER UPDATE OF insertion_ordinal ON tasks BEGIN
				SELECT CASE WHEN NEW.insertion_ordinal IS NULL OR NEW.insertion_ordinal <= 0
					OR typeof(NEW.insertion_ordinal) <> 'integer'
					THEN RAISE(ABORT, 'Invalid task insertion ordinal') END;
				UPDATE settings SET value = CAST(NEW.insertion_ordinal AS TEXT)
					WHERE key = 'task-insertion-ordinal'
					AND CAST(value AS INTEGER) < NEW.insertion_ordinal;
			END;
		`);
	}

	/** Add one absent column and refresh the convergence snapshot. */
	private static async addColumn(
		db: SQLiteDatabase,
		cols: string[],
		col: string,
		ddl: string,
	): Promise<void> {
		if (cols.includes(col)) return;
		await db.exec(ddl);
		cols.push(col);
	}

	/** Rebuilds the tasks table in one transaction when its stored DDL still carries the
	 * `detect` CHECK list: recreates from TASKS_DDL, adds `addCols`, copies the named
	 * columns explicitly, verifies the count, then swaps — a failure leaves the old
	 * table untouched. Returns the live columns so later convergence cannot use the old shape. */
	private static async rebuildTasksOnCheck(
		db: SQLiteDatabase,
		tasksSql: string,
		detect: string,
		addCols: readonly string[],
		names: string,
		label: string,
	): Promise<string[] | null> {
		if (!tasksSql.includes(detect)) return null;
		if (!names.split(",").some((name) => name.trim() === "insertion_ordinal"))
			names += ", insertion_ordinal";
		const count = async (table: string): Promise<number> =>
			(
				await db
					.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`)
					.get()
			)?.n ?? 0;
		const before = await count("tasks");
		await db.exec("BEGIN");
		try {
			await db.exec(
				TASKS_DDL.replace(
					"CREATE TABLE IF NOT EXISTS tasks",
					"CREATE TABLE tasks_migrating",
				),
			);
			for (const ddl of addCols) await db.exec(ddl);
			await db.exec(
				`INSERT INTO tasks_migrating (${names}) SELECT ${names} FROM tasks`,
			);
			const after = await count("tasks_migrating");
			if (after !== before)
				throw Error(
					`${label} migration would lose rows: ${before} -> ${after}`,
				);
			await db.exec("DROP TABLE tasks");
			await db.exec("ALTER TABLE tasks_migrating RENAME TO tasks");
			await ProjectStore.installInsertionOrdinalTriggers(db);
			const columns = (
				await db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all()
			).map((column) => column.name);
			await db.exec("COMMIT");
			return columns;
		} catch (err) {
			await db.rollback();
			throw err;
		}
	}

	/** Backfills topics for done cards missing one; idempotent (only null rows). */
	private static async backfillTopics(
		db: SQLiteDatabase,
		queue: StoreQueue,
	): Promise<void> {
		await queue.transaction(async () => {
			const untopic = await db
				.query<
					{ id: string; title: string | null; session_title: string | null },
					[]
				>(
					"SELECT id, title, session_title FROM tasks WHERE stage = 'done' AND topic IS NULL",
				)
				.all();
			if (untopic.length === 0) return;
			const topics = assignTopics(
				untopic.map((r) => ({
					id: r.id,
					title: r.title ?? "",
					sessionTitle: r.session_title,
				})),
			);
			for (const [id, topic] of topics)
				await db.run("UPDATE tasks SET topic = ? WHERE id = ?", [topic, id]);
		});
	}

	/** Consumes each open card's first valid agent rename into a work title (OTTR-912);
	 * idempotent (only rows still marked draft). Done and cancelled cards keep their titles.
	 * Runs inside open's queue.run, so no transaction of its own. */
	private static async backfillWorkTitles(
		db: SQLiteDatabase,
		sessionsDir: string,
	): Promise<void> {
		const drafts = await db
			.query<
				{
					id: string;
					session_id: string | null;
					session_title: string | null;
				},
				[]
			>(
				"SELECT id, session_id, session_title FROM tasks WHERE stage != 'done' AND cancelled_at IS NULL AND session_title IS NOT NULL AND title_source = 'draft'",
			)
			.all();
		for (const row of drafts) {
			const work = firstWorkTitle(
				sessionsDir,
				row.session_id,
				cleanTitle(row.session_title ?? ""),
			);
			if (work === null) continue;
			await db.run(
				"UPDATE tasks SET session_title = ?, title_source = 'work' WHERE id = ? AND title_source = 'draft'",
				[work, row.id],
			);
		}
	}

	/** The converged needs_reason for one legacy proposal row, or null when nothing rewrites it. */
	private static async convergedReason(
		db: SQLiteDatabase,
		row: { needs_reason: string; follow_up_of: string | null },
	): Promise<string | null> {
		const reason = row.needs_reason;
		if (reason.startsWith(LEGACY_PROPOSED_REASON_PREFIX)) {
			const parent = row.follow_up_of
				? await db
						.query<{ follow_up_of: string | null }, [string]>(
							"SELECT follow_up_of FROM tasks WHERE id = ?",
						)
						.get(row.follow_up_of)
				: null;
			const sourceId =
				parent === null ? null : (parent.follow_up_of ?? row.follow_up_of);
			return sourceId !== null ? proposedReason({ id: sourceId }) : null;
		}
		if (reason.startsWith(LEGACY_FORK_PROPOSED_REASON_PREFIX)) {
			return row.follow_up_of !== null
				? forkProposedReason({ id: row.follow_up_of })
				: null;
		}
		const id = /^(?:Retro proposal from |Fork proposal from )(\S+) \("/.exec(
			reason,
		)?.[1];
		if (id === undefined) return null;
		return reason.startsWith(PROPOSED_REASON_PREFIX)
			? proposedReason({ id })
			: forkProposedReason({ id });
	}

	/** Rewrites legacy proposal needs_reason text to the current wording. Display text
	 * only: it never touches titles, prompts or turn rows. A converged row no longer
	 * matches, so the pass stays idempotent on every open. */
	private static async convergeProposalReasons(
		db: SQLiteDatabase,
		queue: StoreQueue,
	): Promise<void> {
		await queue.transaction(async () => {
			// Proposal reasons written before the 2026-11 wording fix double the kind label
			// ("the retro of Retro of …", "the fork research Fork research: …") and describe
			// the actions without naming the drawer buttons. replace() with the exact
			// generated substrings converges held proposals; a converged row no longer
			// matches, so the pass stays idempotent on every open. Display text only: it
			// never touches titles, prompts or turn rows.
			await db.run(
				`UPDATE tasks SET needs_reason = replace(needs_reason, ? || ?, ?)
			 WHERE needs_reason LIKE ? || ? || '%'`,
				[
					LEGACY_PROPOSED_REASON_PREFIX,
					RETRO_MARKER,
					LEGACY_PROPOSED_REASON_PREFIX,
					LEGACY_PROPOSED_REASON_PREFIX,
					RETRO_MARKER,
				],
			);
			await db.run(
				`UPDATE tasks SET needs_reason = replace(needs_reason, ? || 'Fork research: ', ?)
			 WHERE needs_reason LIKE ? || 'Fork research: %'`,
				[
					LEGACY_FORK_PROPOSED_REASON_PREFIX,
					LEGACY_FORK_PROPOSED_REASON_PREFIX,
					LEGACY_FORK_PROPOSED_REASON_PREFIX,
				],
			);
			await db.run(
				`UPDATE tasks SET needs_reason = replace(needs_reason, '. Accept to start it, edit the prompt first, or cancel to decline.', '. Accept starts it. Edit task changes the prompt first. Cancel task declines it.') WHERE needs_reason LIKE '%Accept to start it, edit the prompt first, or cancel to decline.'`,
			);
			// Proposal reasons that quote the source title converge to the id-only text the
			// drawer can link. Legacy prefixes recover the source id through the follow-up
			// chain (a retro proposal names the parent retro's own follow-up, else that retro
			// itself; a fork proposal names the result card); a row whose chain is gone keeps
			// its legacy text — no id, no rewrite. Rows of the 2026-11 wording already carry
			// the id and only drop the quoted title.
			for (const row of await db
				.query<
					{ id: string; needs_reason: string; follow_up_of: string | null },
					[string, string, string, string]
				>(
					`SELECT id, needs_reason, follow_up_of FROM tasks
				 WHERE needs_reason LIKE ? || '%'
				    OR needs_reason LIKE ? || '%'
				    OR (needs_reason LIKE ? || '%' AND needs_reason LIKE '% ("%')
				    OR (needs_reason LIKE ? || '%' AND needs_reason LIKE '% ("%')`,
				)
				.all(
					LEGACY_PROPOSED_REASON_PREFIX,
					LEGACY_FORK_PROPOSED_REASON_PREFIX,
					PROPOSED_REASON_PREFIX,
					FORK_PROPOSED_REASON_PREFIX,
				)) {
				const next = await ProjectStore.convergedReason(db, row);
				if (next !== null)
					await db.run("UPDATE tasks SET needs_reason = ? WHERE id = ?", [
						next,
						row.id,
					]);
			}
		});
	}

	/** Stamps source_issue on the issue-watch and Jira cards filed before the column
	 * existed (OTTR-996), so the duplicate gate's outside-text exclusion covers every
	 * outside-text card, not only cards filed after the upgrade. Only NULL rows match,
	 * so the pass stays idempotent on every open. */
	private static async convergeSourceIssues(
		db: SQLiteDatabase,
		queue: StoreQueue,
	): Promise<void> {
		await queue.transaction(async () => {
			await db.run(
				`UPDATE tasks SET source_issue = (
					SELECT CAST(w.number AS TEXT) FROM issue_watch w WHERE w.task_id = tasks.id
				)
				WHERE source_issue IS NULL
					AND EXISTS (SELECT 1 FROM issue_watch w WHERE w.task_id = tasks.id)`,
			);
			await db.run(
				`UPDATE tasks SET source_issue = (
					SELECT j.issue_key FROM jira_imports j WHERE j.task_id = tasks.id
				)
				WHERE source_issue IS NULL
					AND EXISTS (SELECT 1 FROM jira_imports j WHERE j.task_id = tasks.id)`,
			);
		});
	}

	/** Rebuilds pr_review_runs when its stored shape predates the current columns: copies
	 * rows explicitly, verifies the count, swaps — one transaction, so a failure leaves
	 * the old table untouched. */
	private static async rebuildPrReviewRuns(
		db: SQLiteDatabase,
		runCols: string[],
	): Promise<void> {
		if (
			runCols.length === 0 ||
			["id", "number", "started_at", "head", "done"].every((c) =>
				runCols.includes(c),
			)
		)
			return;
		const count = async (table: string): Promise<number> =>
			(
				await db
					.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`)
					.get()
			)?.n ?? 0;
		const before = await count("pr_review_runs");
		await db.exec("BEGIN");
		try {
			await db.exec(
				PR_REVIEW_RUNS_DDL.replace(
					"CREATE TABLE IF NOT EXISTS pr_review_runs",
					"CREATE TABLE pr_review_runs_migrating",
				),
			);
			if (runCols.includes("head")) {
				// The head-era build wrote each row after its review finished, so done = 1
				// keeps the one-review-per-head gate for heads already reviewed there.
				await db.exec(
					"INSERT INTO pr_review_runs_migrating (number, started_at, head, done) SELECT number, started_at, head, 1 FROM pr_review_runs",
				);
				const after = await count("pr_review_runs_migrating");
				if (after !== before)
					throw Error(
						`pr_review_runs migration would lose rows: ${before} -> ${after}`,
					);
				// The first shape holds no head, so its rows cannot satisfy head NOT NULL
				// and drop: they only carry the daily rate-limit window, never review content.
			}
			await db.exec("DROP TABLE pr_review_runs");
			await db.exec(
				"ALTER TABLE pr_review_runs_migrating RENAME TO pr_review_runs",
			);
			await db.exec(
				"CREATE INDEX IF NOT EXISTS idx_pr_review_runs_at ON pr_review_runs (started_at)",
			);
			await db.exec("COMMIT");
		} catch (err) {
			await db.rollback();
			throw err;
		}
	}

	static async open(projectPath: string): Promise<ProjectStore> {
		const root = resolve(projectPath);
		const tasksDir = tasksDirFor(root);
		mkdirBelow(dataRootFor(root), tasksDir);
		const serverDir = serverDirFor(root);
		mkdirSync(serverDir, { recursive: true });
		// startCheckRun writes its transcripts here; omp creates the file lazily, the dir must
		// exist first (OTTR-985).
		mkdirSync(join(serverDir, "sessions"), { recursive: true });
		const dbPath = join(serverDir, "tasks.db");
		// Shared PRAGMA + instance-lock sequence (R2-9): one live opener per db file
		// (incident 2026-10-06); a refused opener throws with the holder named, handle closed.
		const db =
			databaseConfig().backend === "postgres"
				? await getPostgresDatabase(projectSchemaName(basename(root)))
				: await openLocked(dbPath);
		const store = new ProjectStore(root, db);
		try {
			if (db instanceof PostgresDatabase) {
				await initializeProjectSchema(db, basename(root));
				return await store.finishOpen();
			}
			await store.queue.run(async () => {
				await db.exec(SCHEMA);
				let cols = (
					await db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all()
				).map((c) => c.name);
				await ProjectStore.convergeInsertionOrdinals(db, cols);
				await ProjectStore.addColumn(
					db,
					cols,
					"images",
					"ALTER TABLE tasks ADD COLUMN images TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"pending_images",
					"ALTER TABLE tasks ADD COLUMN pending_images TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"shots",
					"ALTER TABLE tasks ADD COLUMN shots TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"session_title",
					"ALTER TABLE tasks ADD COLUMN session_title TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"commits",
					"ALTER TABLE tasks ADD COLUMN commits INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"release_version",
					"ALTER TABLE tasks ADD COLUMN release_version TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"release_notes",
					"ALTER TABLE tasks ADD COLUMN release_notes TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"asked",
					"ALTER TABLE tasks ADD COLUMN asked TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"model",
					"ALTER TABLE tasks ADD COLUMN model TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"kept_files",
					"ALTER TABLE tasks ADD COLUMN kept_files TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"follow_up_of",
					"ALTER TABLE tasks ADD COLUMN follow_up_of TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"done_at",
					"ALTER TABLE tasks ADD COLUMN done_at INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"push_sha",
					"ALTER TABLE tasks ADD COLUMN push_sha TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"report",
					"ALTER TABLE tasks ADD COLUMN report TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"research",
					"ALTER TABLE tasks ADD COLUMN research INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"research_steps",
					"ALTER TABLE tasks ADD COLUMN research_steps TEXT NOT NULL DEFAULT 'unknown'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"update_ids",
					"ALTER TABLE tasks ADD COLUMN update_ids TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"update_merge_approved",
					"ALTER TABLE tasks ADD COLUMN update_merge_approved INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"gate",
					"ALTER TABLE tasks ADD COLUMN gate TEXT",
				);
				// OTTR-850 prompt authorship: lives in TASKS_DDL, so its ALTER runs here, before
				// the CHECK rebuilds (gate-column precedent). The DEFAULT backfills every existing
				// row to 'user', so old cards keep today's gate behavior.
				await ProjectStore.addColumn(
					db,
					cols,
					"prompt_author",
					"ALTER TABLE tasks ADD COLUMN prompt_author TEXT NOT NULL DEFAULT 'user'",
				);
				// OTTR-795 optimistic-locking revision: lives in TASKS_DDL, so its ALTER runs here,
				// before the CHECK rebuilds, like the shots column. The stale cols list fires the
				// ALTER once on an old database; a rebuild afterwards recreates the table from
				// TASKS_DDL, which already carries the column, so no open re-queues the ALTER
				// (a column living in DDL but migrated after the rebuilds would dupe here instead).
				await ProjectStore.addColumn(
					db,
					cols,
					"revision",
					"ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1",
				);
				// Backfill runs on every open and is idempotent (only null rows): a process stop
				// between the ALTER above and the UPDATE converges here on the next open instead
				// of leaving done cards unstamped forever (includedTasks drops them from releases).
				await db.exec(
					"UPDATE tasks SET done_at = (SELECT ended_at FROM turns WHERE turns.task_id = tasks.id ORDER BY turns.id DESC LIMIT 1) WHERE stage = 'done' AND done_at IS NULL",
				);
				// OTTR-799: the conflict park's reason text grew the reply recovery, and
				// prConflictVerdict un-parks only on the exact current text. Rewrite stored
				// pre-update parks (the old text ends at "…pull request."), so cards parked
				// before the update take the automatic recovery again. Idempotent: the
				// migrated text no longer ends with the matched literal. Only the supervisor's
				// own park shape matches (the LIKE pins the full literal around the number).
				await db.exec(
					"UPDATE tasks SET needs_reason = REPLACE(needs_reason, 'Resolve the conflict on the pull request.', 'Resolve the conflict on the pull request, or reply to rebase the branch onto the target; the tracker pushes and updates the pull request.') WHERE needs_reason LIKE 'PR #% cannot merge: it conflicts with the target branch. Resolve the conflict on the pull request.'",
				);
				// A CHECK constraint can only change by rebuilding the table: databases created before
				// `preparing` carry the old state list, and the scheduler writes 'preparing' on every
				// claim. Runs after the column backfills so old and new shapes have the same named
				// columns; copies rows explicitly (legacy column ORDER can differ), verifies the count,
				// then swaps — all in one transaction, so a failure leaves the old table untouched.
				const tasksSql =
					(
						await db
							.query<{ sql: string }, []>(
								"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'",
							)
							.get()
					)?.sql ?? "";
				cols =
					(await ProjectStore.rebuildTasksOnCheck(
						db,
						tasksSql,
						"state IN ('queued','running','needs_you','idle')",
						[
							"ALTER TABLE tasks_migrating ADD COLUMN commits INTEGER",
							"ALTER TABLE tasks_migrating ADD COLUMN done_at INTEGER",
						],
						`id, title, prompt, stage, state, needs_reason, pending_prompt,
					branch, base, worktree, session_id, summary, details, created_at, updated_at,
					queued_at, cancelled_at, images, pending_images, release_version, release_notes,
					session_title, asked, model, kept_files, follow_up_of, commits, done_at`,
						"state",
					)) ?? cols;
				// topic lands after the state-CHECK rebuild above on purpose: that migration copies
				// named columns only, so a column added before it would be dropped together with the
				// freshly backfilled labels. Same idempotent pattern as done_at: only null rows.
				await ProjectStore.addColumn(
					db,
					cols,
					"topic",
					"ALTER TABLE tasks ADD COLUMN topic TEXT",
				);
				await ProjectStore.backfillTopics(db, store.queue);
				await ProjectStore.addColumn(
					db,
					cols,
					"depends_on",
					"ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'",
				);
				// Diff capture columns: null on every pre-existing row (never captured), so plain ADD COLUMN
				// converges; placed after the state-CHECK rebuild like topic, whose named-column copy would
				// drop them otherwise.
				await ProjectStore.addColumn(
					db,
					cols,
					"diff_files",
					"ALTER TABLE tasks ADD COLUMN diff_files TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"diff_text",
					"ALTER TABLE tasks ADD COLUMN diff_text TEXT",
				);
				// Work-check columns: absent from TASKS_DDL on purpose — the state-CHECK
				// rebuild recreates the table from that DDL, so a column living in both would dupe
				// here on the stale column list (same reason topic and the diff columns live here).
				await ProjectStore.addColumn(
					db,
					cols,
					"work_check_log",
					"ALTER TABLE tasks ADD COLUMN work_check_log TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"work_check_sendbacks",
					"ALTER TABLE tasks ADD COLUMN work_check_sendbacks INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"work_check_head",
					"ALTER TABLE tasks ADD COLUMN work_check_head TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"work_check_report",
					"ALTER TABLE tasks ADD COLUMN work_check_report TEXT",
				);
				// fork_merge_approved lives after the state-CHECK rebuild on purpose (like topic and the
				// diff columns): it is ALTER-only, so a rebuild before its backfill would drop the
				// column and the stale `cols` list would never re-add it.
				await ProjectStore.addColumn(
					db,
					cols,
					"fork_merge_approved",
					"ALTER TABLE tasks ADD COLUMN fork_merge_approved INTEGER NOT NULL DEFAULT 0",
				);
				// A CHECK constraint can only change by rebuilding the table: databases created before
				// `backlog` carry the old stage list, and a parked card writes 'backlog'. Same pattern as
				// the state-CHECK rebuild above: runs after every column backfill (named-column copy),
				// copies rows explicitly, verifies the count, swaps in one transaction.
				cols =
					(await ProjectStore.rebuildTasksOnCheck(
						db,
						tasksSql,
						"stage IN ('todo','in_progress','merging','done')",
						[
							"ALTER TABLE tasks_migrating ADD COLUMN commits INTEGER",
							"ALTER TABLE tasks_migrating ADD COLUMN done_at INTEGER",
							"ALTER TABLE tasks_migrating ADD COLUMN topic TEXT",
							"ALTER TABLE tasks_migrating ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'",
							"ALTER TABLE tasks_migrating ADD COLUMN diff_files TEXT",
							"ALTER TABLE tasks_migrating ADD COLUMN diff_text TEXT",
							"ALTER TABLE tasks_migrating ADD COLUMN work_check_log TEXT NOT NULL DEFAULT '[]'",
							"ALTER TABLE tasks_migrating ADD COLUMN work_check_sendbacks INTEGER NOT NULL DEFAULT 0",
							"ALTER TABLE tasks_migrating ADD COLUMN work_check_head TEXT",
							"ALTER TABLE tasks_migrating ADD COLUMN work_check_report TEXT",
							"ALTER TABLE tasks_migrating ADD COLUMN fork_merge_approved INTEGER NOT NULL DEFAULT 0",
						],
						`id, title, prompt, stage, state, needs_reason, pending_prompt,
					branch, base, worktree, session_id, summary, details, report, research, research_steps,
					created_at, updated_at, queued_at, cancelled_at, images, pending_images,
					release_version, release_notes, session_title, asked, model, kept_files,
					follow_up_of, push_sha, update_ids, update_merge_approved, fork_merge_approved,
					commits, done_at, topic, depends_on, diff_files, diff_text, work_check_log,
					work_check_sendbacks, work_check_head, work_check_report`,

						"stage",
					)) ?? cols;
				// Triage columns: ALTER-only and placed after both CHECK rebuilds on
				// purpose — the rebuilds copy named columns, so a column living in TASKS_DDL too
				// would dupe here on the stale column list (same reason topic and the diff columns).
				await ProjectStore.addColumn(
					db,
					cols,
					"priority",
					"ALTER TABLE tasks ADD COLUMN priority TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"close_candidate",
					"ALTER TABLE tasks ADD COLUMN close_candidate TEXT",
				);
				// Merge-hold heads (replace the retired update/fork_merge_approved flags, which stay
				// unused in old rows): ALTER-only after the rebuilds, same reason as priority above.
				for (const col of ["update_merge_head", "fork_merge_head", "hold_head"])
					await ProjectStore.addColumn(
						db,
						cols,
						col,
						`ALTER TABLE tasks ADD COLUMN ${col} TEXT`,
					);
				// OTTR-1776 (docs/specs/project-supervisor.md part 2): each dependency carries
				// its reason — a nullable JSON map of dependsOn id → { kind, text }. ALTER-only
				// and placed after both CHECK rebuilds (like priority): the rebuilds copy named
				// columns, so a column living in TASKS_DDL too would dupe here on the stale
				// column list. Null reads as "no reasons", the state of every older row.
				await ProjectStore.addColumn(
					db,
					cols,
					"depends_why",
					"ALTER TABLE tasks ADD COLUMN depends_why TEXT",
				);
				// Who authored pending_prompt ("user" | "supervisor"): ALTER-only after the
				// rebuilds, same reason as priority above; null behaves as "user" on old rows.
				await ProjectStore.addColumn(
					db,
					cols,
					"pending_by",
					"ALTER TABLE tasks ADD COLUMN pending_by TEXT",
				);
				// OTTR-394: how many automatic rebase retries a rejected server push has spent
				// (budget 2 per card). ALTER-only after the rebuilds, like pending_by above.
				await ProjectStore.addColumn(
					db,
					cols,
					"push_retries",
					"ALTER TABLE tasks ADD COLUMN push_retries INTEGER NOT NULL DEFAULT 0",
				);
				// OTTR-552 PR-mode PR fields: ALTER-only after both CHECK rebuilds, same reason as
				// push_retries above — a rebuild's explicit column list would drop them.
				await ProjectStore.addColumn(
					db,
					cols,
					"pr_number",
					"ALTER TABLE tasks ADD COLUMN pr_number INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"pr_url",
					"ALTER TABLE tasks ADD COLUMN pr_url TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"pr_head_sha",
					"ALTER TABLE tasks ADD COLUMN pr_head_sha TEXT",
				);
				// OTTR-760: the pull request a card was filed from (a Dependabot PR). The ship step
				// adopts it instead of opening a second PR. ALTER-only after both CHECK rebuilds,
				// same reason as pr_number above — a rebuild's explicit column list would drop them.
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_number",
					"ALTER TABLE tasks ADD COLUMN source_pr_number INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_url",
					"ALTER TABLE tasks ADD COLUMN source_pr_url TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_head_ref",
					"ALTER TABLE tasks ADD COLUMN source_pr_head_ref TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_head_sha",
					"ALTER TABLE tasks ADD COLUMN source_pr_head_sha TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_cross_repo",
					"ALTER TABLE tasks ADD COLUMN source_pr_cross_repo INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_dependabot",
					"ALTER TABLE tasks ADD COLUMN source_pr_dependabot INTEGER NOT NULL DEFAULT 0",
				);
				// OTTR-1063: the ship proved the card branch holds nothing beyond the target,
				// so the card finishes done once its source PR closes. ALTER-only after both
				// CHECK rebuilds, same reason as pr_number above — a rebuild's explicit
				// column list would drop it.
				await ProjectStore.addColumn(
					db,
					cols,
					"source_pr_superseded",
					"ALTER TABLE tasks ADD COLUMN source_pr_superseded INTEGER NOT NULL DEFAULT 0",
				);
				// OTTR-809: the follow-up PR the ship step opened for a Dependabot card's fixes
				// beyond the source PR's head. ALTER-only after both CHECK rebuilds, same reason
				// as pr_number above — a rebuild's explicit column list would drop them.
				await ProjectStore.addColumn(
					db,
					cols,
					"follow_up_pr_number",
					"ALTER TABLE tasks ADD COLUMN follow_up_pr_number INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"follow_up_pr_url",
					"ALTER TABLE tasks ADD COLUMN follow_up_pr_url TEXT",
				);
				// OTTR-877: the review feedback watch's cutoff. Null = never swept. ALTER-only
				// after both CHECK rebuilds, same reason as pr_number above — a rebuild's
				// explicit column list would drop them.
				await ProjectStore.addColumn(
					db,
					cols,
					"pr_watch_at",
					"ALTER TABLE tasks ADD COLUMN pr_watch_at INTEGER",
				);
				// OTTR-877: marks a pending_prompt the feedback watch wrote, so passes settle
				// through it (wentStale ignores it) and moving the card off the park clears it
				// with the prompt. ALTER-only after both CHECK rebuilds, same reason as
				// pr_watch_at above.
				await ProjectStore.addColumn(
					db,
					cols,
					"pending_feedback",
					"ALTER TABLE tasks ADD COLUMN pending_feedback INTEGER NOT NULL DEFAULT 0",
				);
				// OTTR-912 card titles: which source named the card ('draft' | 'work'). ALTER-only
				// after both CHECK rebuilds like the columns above — a rebuild's explicit column
				// list would drop it. The stamp is idempotent on NULL; the backfill then consumes
				// each open card's first valid agent rename once. Both run only when the table
				// already carries session_title and cancelled_at (a pre-title shape stores no
				// titles, so there is nothing to stamp), which keeps minimal old fixtures opening.
				await ProjectStore.addColumn(
					db,
					cols,
					"title_source",
					"ALTER TABLE tasks ADD COLUMN title_source TEXT",
				);
				if (cols.includes("session_title") && cols.includes("cancelled_at")) {
					await db.exec(
						"UPDATE tasks SET title_source = 'draft' WHERE session_title IS NOT NULL AND title_source IS NULL",
					);
					await ProjectStore.backfillWorkTitles(db, store.sessionsDir);
				}
				const turnCols = (
					await db.query<{ name: string }, []>("PRAGMA table_info(turns)").all()
				).map((c) => c.name);
				await ProjectStore.addColumn(
					db,
					turnCols,
					"model",
					"ALTER TABLE turns ADD COLUMN model TEXT",
				);
				// The --model selector a swapped run was dispatched with; null when none served a
				// different model than dispatched. Nullable, so plain ADD COLUMN converges.
				await ProjectStore.addColumn(
					db,
					turnCols,
					"dispatched_model",
					"ALTER TABLE turns ADD COLUMN dispatched_model TEXT",
				);
				// OTTR-1364: why the turn ran on a quota fallback; nullable, so plain ADD COLUMN converges.
				await ProjectStore.addColumn(
					db,
					turnCols,
					"model_reason",
					"ALTER TABLE turns ADD COLUMN model_reason TEXT",
				);
				// OTTR-1371: the known reset of a usage-limit stop that queued its immediate
				// fallback; nullable, so plain ADD COLUMN converges.
				await ProjectStore.addColumn(
					db,
					turnCols,
					"usage_reset_at",
					"ALTER TABLE turns ADD COLUMN usage_reset_at INTEGER",
				);
				// Where the turn's run executed; null for turns recorded before OTTR-503.
				await ProjectStore.addColumn(
					db,
					turnCols,
					"ran_on",
					"ALTER TABLE turns ADD COLUMN ran_on TEXT",
				);
				await ProjectStore.addColumn(
					db,
					turnCols,
					"input",
					"ALTER TABLE turns ADD COLUMN input TEXT",
				);
				// Who authored the delivered input ("user" | "supervisor"); null behaves as "user".
				await ProjectStore.addColumn(
					db,
					turnCols,
					"input_by",
					"ALTER TABLE turns ADD COLUMN input_by TEXT",
				);
				// Byte offset in the card log where the turn's own section starts; null for pre-field rows.
				await ProjectStore.addColumn(
					db,
					turnCols,
					"log_offset",
					"ALTER TABLE turns ADD COLUMN log_offset INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					turnCols,
					"agent_ask",
					"ALTER TABLE turns ADD COLUMN agent_ask TEXT",
				);
				// Cost capture columns: nullable, so plain ADD COLUMN converges like the
				// tasks columns above; the backfill below fills what the transcripts still allow.
				for (const col of [
					"tokens_in",
					"tokens_out",
					"cache_read",
					"cache_write",
				]) {
					await ProjectStore.addColumn(
						db,
						turnCols,
						col,
						`ALTER TABLE turns ADD COLUMN ${col} INTEGER`,
					);
				}
				await ProjectStore.addColumn(
					db,
					turnCols,
					"cost",
					"ALTER TABLE turns ADD COLUMN cost REAL",
				);
				await ProjectStore.addColumn(
					db,
					turnCols,
					"layer",
					"ALTER TABLE turns ADD COLUMN layer TEXT",
				);
				// Each frame reads nine small columns of every turn, and each tick the open pids.
				// Beside the prompts and reports of the rows, one such read took 93 MB from the disk
				// cache for the ottr store (docs/specs/server-main-thread-jam.md, 2027-01-02).
				// PostgreSQL keeps long values outside of the row, so it needs no such index.
				await db.exec(`
					CREATE INDEX IF NOT EXISTS idx_turns_board ON turns
						(id, task_id, started_at, ended_at, kind, model, outcome, error, exit_code);
					CREATE INDEX IF NOT EXISTS idx_turns_open_pid ON turns (pid) WHERE ended_at IS NULL;
				`);
				// kind: trusted, server-set card kind. ALTER-only and placed after both
				// table-rebuild blocks on purpose (like topic/fork_merge_approved): those copy rows by
				// an explicit name list and would reset kind to 'work'. The one-time backfill maps
				// pre-existing privileged cards to their kind: they were all created by the trusted
				// routes whose prompt builders emit these prefixes, so a LIKE on the marker constants
				// is exact here. After this backfill no code derives kind from prompt text again.
				if (!cols.includes("kind")) {
					await store.transaction(async () => {
						await ProjectStore.addColumn(
							db,
							cols,
							"kind",
							"ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work'",
						);
						await db.run(
							"UPDATE tasks SET kind = 'retro' WHERE prompt LIKE ? || '%'",
							[RETRO_MARKER],
						);
						await db.run(
							"UPDATE tasks SET kind = 'interview' WHERE prompt LIKE ? || '%'",
							[RULES_INTERVIEW_MARKER],
						);
						await db.run(
							"UPDATE tasks SET kind = 'review' WHERE release_version IS NULL AND prompt LIKE ? || '%'",
							[ARCH_REVIEW_MARKER],
						);
					});
				}
				// ALTER-only after every rebuild, like kind: a rebuild's explicit column list would drop it.
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_until",
					"ALTER TABLE tasks ADD COLUMN hold_until INTEGER",
				);
				// OTTR-688: which provider (and window) a usage-limit hold waits for; null on non-usage
				// holds. Nullable TEXT, so plain ADD COLUMN converges; ALTER-only after every rebuild
				// like hold_until above.
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_provider",
					"ALTER TABLE tasks ADD COLUMN hold_provider TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_window",
					"ALTER TABLE tasks ADD COLUMN hold_window TEXT",
				);
				// OTTR-880: increase the probe wait after each consecutive usage-limit hold.
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_attempts",
					"ALTER TABLE tasks ADD COLUMN hold_attempts INTEGER NOT NULL DEFAULT 0",
				);
				// Only blocked-window sightings after this stamp can release the hold early.
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_set_at",
					"ALTER TABLE tasks ADD COLUMN hold_set_at INTEGER",
				);
				// OTTR-1364: the chain key a usage hold was evaluated against; null for legacy and
				// rate-limit holds. Nullable TEXT, ALTER-only after every rebuild like hold_set_at.
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_role",
					"ALTER TABLE tasks ADD COLUMN hold_role TEXT",
				);
				// OTTR-1401: the tracked resume wait a needs_you park carries
				// (docs/specs/resume-waits.md); the supervisor queues the card when the time is
				// over or the named card is done. Nullable, ALTER-only after every rebuild like
				// hold_until above.
				await ProjectStore.addColumn(
					db,
					cols,
					"resume_after",
					"ALTER TABLE tasks ADD COLUMN resume_after INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"resume_when_done",
					"ALTER TABLE tasks ADD COLUMN resume_when_done TEXT",
				);
				// OTTR-1387: which hold kind holds the card ('gate-slot' = the host gate-slot
				// queue, docs/specs/full-suite-slot.md; null = a legacy usage, provider, or VM
				// hold). Nullable TEXT, so plain ADD COLUMN converges. Also lives in TASKS_DDL
				// (fresh databases get it from the CREATE TABLE), and its ALTER runs after both
				// CHECK rebuilds like hold_role above: a rebuild recreates the table from
				// TASKS_DDL, which already carries the column, so the refreshed cols list never
				// re-runs the ALTER (revision-column precedent).
				await ProjectStore.addColumn(
					db,
					cols,
					"hold_kind",
					"ALTER TABLE tasks ADD COLUMN hold_kind TEXT",
				);
				// OTTR-1463: requeued work-check reruns spent on the card's current check
				// flow; null = no requeued check is pending. Nullable, ALTER-only after
				// every rebuild like hold_kind above (the column lives in TASKS_DDL too, so
				// a rebuild's refreshed cols list never re-runs the ALTER).
				await ProjectStore.addColumn(
					db,
					cols,
					"check_retries",
					"ALTER TABLE tasks ADD COLUMN check_retries INTEGER",
				);
				// OTTR-1492 (docs/specs/gate-slot-grant-reset.md): the turn row id whose run
				// recorded a gate-slot grant; null = no grant recorded. Nullable, ALTER-only
				// after every rebuild like check_retries above (the column lives in TASKS_DDL
				// too, so a rebuild's refreshed cols list never re-runs the ALTER).
				await ProjectStore.addColumn(
					db,
					cols,
					"gate_slot_grant_turn",
					"ALTER TABLE tasks ADD COLUMN gate_slot_grant_turn INTEGER",
				);
				// OTTR-1758 (docs/specs/merge-batch.md): the cards this card's merge turn also
				// carries, nullable JSON text; null = not chosen yet. In TASKS_DDL too, like
				// gate_slot_grant_turn above.
				await ProjectStore.addColumn(
					db,
					cols,
					"merge_batch",
					"ALTER TABLE tasks ADD COLUMN merge_batch TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"starred",
					"ALTER TABLE tasks ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"merge_head",
					"ALTER TABLE tasks ADD COLUMN merge_head TEXT",
				);
				// The parent's project when follow_up_of names a card on another project's board
				// (create_task's project parameter); null keeps the link on this board. ALTER-only
				// after every rebuild, like the columns above: a rebuild's explicit column list
				// would drop it, and a column living in TASKS_DDL too would dupe here on the
				// stale cols list.
				await ProjectStore.addColumn(
					db,
					cols,
					"follow_up_of_project",
					"ALTER TABLE tasks ADD COLUMN follow_up_of_project TEXT",
				);
				// context_tokens: the task's final context-window size in prompt tokens, captured
				// at turn finish and backfilled for done tasks from their transcripts. ALTER-only
				// after every rebuild, like the columns above.
				await ProjectStore.addColumn(
					db,
					cols,
					"context_tokens",
					"ALTER TABLE tasks ADD COLUMN context_tokens INTEGER",
				);
				// uncommitted_files: the worktree's uncommitted files captured when a card settles
				// done, so the done drawer still names them after removeWorktree deletes the tree.
				// ALTER-only after every rebuild, like the columns above.
				await ProjectStore.addColumn(
					db,
					cols,
					"uncommitted_files",
					"ALTER TABLE tasks ADD COLUMN uncommitted_files TEXT NOT NULL DEFAULT '[]'",
				);
				// OTTR-528: the decision panel's five fields, nullable JSON, ALTER-only after the
				// rebuilds like the columns above.
				await ProjectStore.addColumn(
					db,
					cols,
					"proposal_summary",
					"ALTER TABLE tasks ADD COLUMN proposal_summary TEXT",
				);
				// OTTR-769: the review-check stamp over the card's stored findings. ALTER-only after
				// every rebuild, like the columns above.
				await ProjectStore.addColumn(
					db,
					cols,
					"findings_checked_at",
					"ALTER TABLE tasks ADD COLUMN findings_checked_at INTEGER",
				);
				// OTTR-963: the recorded stage at doneAt — 1 when the finding sat in backlog
				// when its review finished. ALTER-only like the columns above; the raw write
				// in runTaskUpdate sets it forward, so no patch column exists.
				await ProjectStore.addColumn(
					db,
					cols,
					"lead_at_done",
					"ALTER TABLE tasks ADD COLUMN lead_at_done INTEGER",
				);
				// OTTR-963: reviews that finished before the column existed get their stamps
				// from the stage history (events, kind 'stage'): a finding whose last stage
				// change at or before the review's done_at left it in 'backlog' was a parked
				// lead then. Only review cards count (isReview: the review kind, or a
				// release version), matching the forward write in runTaskUpdate. A finding
				// without stage history, or one already past backlog at doneAt, keeps NULL
				// and keeps today's hold. Idempotent: only NULL rows are filled.
				// Only run when the tasks table carries every column the backfill reads:
				// tables old enough to miss one (cancelled_at never converges additively —
				// it lands via TASKS_DDL or a rebuild) predate review findings entirely, so
				// their rows keep NULL and keep today's hold.
				const leadBackfillCols = [
					"lead_at_done",
					"stage",
					"cancelled_at",
					"follow_up_of",
					"created_at",
					"done_at",
					"kind",
					"release_version",
				];
				if (leadBackfillCols.every((c) => cols.includes(c)))
					await db.exec(`
					UPDATE tasks SET lead_at_done = 1
					WHERE lead_at_done IS NULL AND stage != 'done' AND cancelled_at IS NULL
						AND follow_up_of IS NOT NULL AND EXISTS (
							SELECT 1 FROM tasks r
							WHERE r.id = tasks.follow_up_of
								AND r.stage = 'done' AND r.cancelled_at IS NULL
								AND (r.kind = 'review' OR r.release_version IS NOT NULL)
								AND r.done_at IS NOT NULL AND tasks.created_at <= r.done_at
								AND (SELECT e.to_value FROM events e
									WHERE e.task_id = tasks.id AND e.kind = 'stage'
										AND e.at <= r.done_at
									ORDER BY e.at DESC, e.id DESC LIMIT 1) = 'backlog'
						)
				`);
				// OTTR-1164: leads filed while the review prompt put only the bare tag on
				// line 1 kept "Needs validation" as their whole title. Retitle the open
				// cards that still carry the bare title from their stored prompt; a
				// renamed card (any other title) and done or cancelled cards keep theirs.
				// Guarded like the backfill above: a tasks table old enough to miss
				// cancelled_at predates review findings entirely, so it holds no bare-tag
				// leads. Idempotent: the new title names the claim, so the bare-title
				// match never fires again.
				if (
					["title", "prompt", "stage", "cancelled_at"].every((c) =>
						cols.includes(c),
					)
				)
					await retitleBareLeadTitles(db);
				// OTTR-1047: the validation stamp on a backlog lead — set when the validation
				// settle applies a result to it. ALTER-only after every rebuild, like the
				// columns above; the validation settle writes it through TaskPatch.
				await ProjectStore.addColumn(
					db,
					cols,
					"validated_at",
					"ALTER TABLE tasks ADD COLUMN validated_at INTEGER",
				);
				// OTTR-1252: the wait marker on a review lead — 1 while the scheduler
				// must never start the card as a work turn. ALTER-only after every
				// rebuild, like the columns above; update patches write it through
				// TaskPatch.
				await ProjectStore.addColumn(
					db,
					cols,
					"waits_validation",
					"ALTER TABLE tasks ADD COLUMN waits_validation INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"key_limited",
					"ALTER TABLE tasks ADD COLUMN key_limited INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"fresh_session",
					"ALTER TABLE tasks ADD COLUMN fresh_session INTEGER NOT NULL DEFAULT 0",
				);
				// OTTR-1252: the pre-marker backlog leads converge to the waiting form
				// (todo/queued, queued_at = updated_at, marker set) on every open, but
				// only undecided ones — see legacyLeadWaits: a confirmed result, a
				// refuted lead, or the operator's applies answer (its marker rides the
				// prompt) is decided work that keeps its stage, because its outcome
				// excludes both batching and the blocked-result reset, so re-locking
				// it would strand the work. A per-row decision in TypeScript, not one
				// UPDATE, because "newest recorded outcome" needs the last Validated-by
				// segment of the details text — a LIKE cannot read newest-wins.
				// The helper checks the answer marker after the SELECT.
				// Guarded like the backfills above: a tasks table old enough to miss
				// cancelled_at or details predates review findings entirely, so it
				// holds no leads. Idempotent: only stage-backlog rows match, so a
				// converged lead (now todo) and every done or cancelled row never
				// match again, and queued_at is never restamped. The 'Needs-validation
				// lead questions' prefix does not match (the hyphen), so the question
				// cards stay untouched.
				if (
					[
						"stage",
						"state",
						"cancelled_at",
						"prompt",
						"queued_at",
						"updated_at",
						"details",
						"validated_at",
					].every((c) => cols.includes(c))
				) {
					const outcomeRows = await selectAppliedValidationOutcomeRows(db);
					const legacy = await db
						.query<
							{
								id: string;
								prompt: string;
								details: string | null;
								validated_at: number | null;
								follow_up_of: string | null;
							},
							[]
						>(
							"SELECT id, prompt, details, validated_at, follow_up_of FROM tasks WHERE stage = 'backlog' AND cancelled_at IS NULL AND prompt LIKE 'Needs validation%'",
						)
						.all();
					const byReview = new Map<string, typeof legacy>();
					for (const row of legacy) {
						if (row.follow_up_of === null) continue;
						const group = byReview.get(row.follow_up_of);
						if (group === undefined) byReview.set(row.follow_up_of, [row]);
						else group.push(row);
					}
					for (const [reviewId, group] of byReview) {
						const outcomes = validationOutcomes(reviewId, outcomeRows);
						for (const row of group)
							if (
								legacyLeadWaits(
									row.prompt,
									row.validated_at,
									row.details,
									outcomes.get(row.id)?.outcome ?? null,
								)
							)
								await db.run(CONVERGE_LEAD_WAIT_SQL, [row.id]);
					}
				}
				// OTTR-1056: the answered PR-head CI failure. The key is
				// `<pushSha>:<runId>#<attempt>[,...]`; a matching key keeps ciPrHeadReply from
				// replying again to the same head and run, also after the same head ships
				// again. The info holds the failed-check lines a no-change settle shows.
				// ALTER-only after both CHECK rebuilds, same reason as pr_number above — a
				// rebuild's explicit column list would drop them.
				await ProjectStore.addColumn(
					db,
					cols,
					"ci_pr_answered_key",
					"ALTER TABLE tasks ADD COLUMN ci_pr_answered_key TEXT",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"ci_pr_answered_info",
					"ALTER TABLE tasks ADD COLUMN ci_pr_answered_info TEXT",
				);
				// OTTR-996: the outside issue/ticket a card was filed from (an issue-watch
				// issue or a Jira ticket). The prompt embeds that author's text, so the
				// duplicate gate never uses the card as a candidate. ALTER-only after both
				// CHECK rebuilds, same reason as source_pr_number above.
				await ProjectStore.addColumn(
					db,
					cols,
					"source_issue",
					"ALTER TABLE tasks ADD COLUMN source_issue TEXT",
				);
				// OTTR-1267 agent-data sync gate records: ALTER-only after both CHECK
				// rebuilds (a rebuild's explicit column list would drop it), like
				// source_issue above. Empty array behaves as "no gate run yet".
				await ProjectStore.addColumn(
					db,
					cols,
					"sync_gate_log",
					"ALTER TABLE tasks ADD COLUMN sync_gate_log TEXT NOT NULL DEFAULT '[]'",
				);
				// Add videos after both CHECK rebuilds, whose named copies omit it.
				await ProjectStore.addColumn(
					db,
					cols,
					"videos",
					"ALTER TABLE tasks ADD COLUMN videos TEXT NOT NULL DEFAULT '[]'",
				);
				await ProjectStore.convergeSourceIssues(db, store.queue);
				await ProjectStore.convergeProposalReasons(db, store.queue);
				// OTTR-1226: the main checkout's target ref tip a guarded work turn recorded at
				// its start (docs/specs/work-turn-main-guard.md). The settle and the merge claim
				// compare the live ref against it. Null reads as "no recorded base", the state of
				// every older row and of cards without a guarded work turn. ALTER-only after both
				// CHECK rebuilds, same reason as source_issue above.
				await ProjectStore.addColumn(
					db,
					cols,
					"main_base",
					"ALTER TABLE tasks ADD COLUMN main_base TEXT",
				);
				// OTTR-1367: the card's production check and the supervisor's watch record
				// (docs/specs/production-check.md), nullable JSON text. Null reads as "no check"
				// and "the watch has not started", the state of every older row. ALTER-only after
				// both CHECK rebuilds, same reason as source_issue above.
				for (const col of ["production_check", "production_check_state"])
					await ProjectStore.addColumn(
						db,
						cols,
						col,
						`ALTER TABLE tasks ADD COLUMN ${col} TEXT`,
					);
				// OTTR-1368: the weekly batch key and entries of a retro rule batch card
				// (docs/specs/retro-rule-batches.md). Null on every other card and on every older
				// row. ALTER-only after both CHECK rebuilds, same reason as main_base above.
				await ProjectStore.addColumn(
					db,
					cols,
					"retro_batch",
					"ALTER TABLE tasks ADD COLUMN retro_batch TEXT",
				);
				// OTTR-1408 delta reviews (docs/specs/release-delta-review.md): the queued
				// delta rounds of a release card, and the head the queued or last-run delta
				// covered. Null head reads as "no delta yet", the state of every older row.
				// ALTER-only after both CHECK rebuilds, same reason as main_base above.
				await ProjectStore.addColumn(
					db,
					cols,
					"delta_reviews",
					"ALTER TABLE tasks ADD COLUMN delta_reviews INTEGER NOT NULL DEFAULT 0",
				);
				await ProjectStore.addColumn(
					db,
					cols,
					"delta_review_head",
					"ALTER TABLE tasks ADD COLUMN delta_review_head TEXT",
				);
				// OTTR-1451 the interrupted delta round's retry count
				// (docs/specs/release-delta-review.md "The interrupted round"): one retry
				// per stop, shared by gate-wait resumes and operator replies. 0 reads as
				// "no retry spent", the state of every older row. ALTER-only after both
				// CHECK rebuilds, same reason as main_base above.
				await ProjectStore.addColumn(
					db,
					cols,
					"delta_retries",
					"ALTER TABLE tasks ADD COLUMN delta_retries INTEGER NOT NULL DEFAULT 0",
				);
				// posted_url landed after the first pr_review release: CREATE TABLE IF NOT EXISTS never
				// updates a live table, so converge additively like the tasks columns above.
				const prCols = (
					await db
						.query<{ name: string }, []>("PRAGMA table_info(pr_review)")
						.all()
				).map((c) => c.name);
				await ProjectStore.addColumn(
					db,
					prCols,
					"posted_url",
					"ALTER TABLE pr_review ADD COLUMN posted_url TEXT",
				);
				// The open-PR hold columns landed after the first fork_branch release: same additive
				// convergence; null reads as "no hold", the state of every older row.
				const forkCols = (
					await db
						.query<{ name: string }, []>("PRAGMA table_info(fork_branch)")
						.all()
				).map((c) => c.name);
				for (const col of ["hold_prs", "hold_base"])
					await ProjectStore.addColumn(
						db,
						forkCols,
						col,
						`ALTER TABLE fork_branch ADD COLUMN ${col} TEXT`,
					);
				// The retired cursor hold (hold_prs/hold_base, superseded by the per-commit
				// fork_hold rows) converts in two steps, so a live board keeps every held
				// commit: each legacy entry held its PR's head, so the head sha seeds the
				// fork_hold row here; the watcher then expands the PR's other held commits
				// (they live between hold_base and the head, a window only git knows) and
				// clears hold_base. One transaction for this step; a later open is a no-op.
				await store.transaction(async () => {
					const legacy = await db
						.query<
							{ fork_id: number; branch_hash: string; hold_prs: string | null },
							[]
						>(
							"SELECT fork_id, branch_hash, hold_prs FROM fork_branch WHERE hold_prs IS NOT NULL",
						)
						.all();
					for (const row of legacy) {
						const prs = parseHoldPrs(row.hold_prs);
						if (prs !== null) {
							for (const e of prs)
								await db.run(
									"INSERT INTO fork_hold (fork_id, branch_hash, sha, pr, pr_head, released) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(fork_id, branch_hash, sha) DO NOTHING",
									[row.fork_id, row.branch_hash, e.head, e.n, e.head],
								);
						}
						await db.run(
							"UPDATE fork_branch SET hold_prs = NULL WHERE fork_id = ? AND branch_hash = ?",
							[row.fork_id, row.branch_hash],
						);
					}
				});
				// posted_login landed with the GitHub App posts: same additive convergence, so an
				// older database still reads and posts without a rebuild.
				await ProjectStore.addColumn(
					db,
					prCols,
					"posted_login",
					"ALTER TABLE pr_review ADD COLUMN posted_login TEXT",
				);
				// posted_event landed with the request-changes posts: same additive convergence, so an
				// older database still reads and posts without a rebuild; null reads as "not a
				// request-changes review", the state of every older row (older builds never sent
				// REQUEST_CHANGES).
				await ProjectStore.addColumn(
					db,
					prCols,
					"posted_event",
					"ALTER TABLE pr_review ADD COLUMN posted_event TEXT",
				);
				// posted_via landed with the board's automatic posts (docs/specs/pr-review-auto-post.md):
				// same additive convergence; null reads as "not posted by this build", the state of
				// every older row.
				await ProjectStore.addColumn(
					db,
					prCols,
					"posted_via",
					"ALTER TABLE pr_review ADD COLUMN posted_via TEXT",
				);
				// The comment watch landed with the PR review notifications: same additive
				// convergence, so an older database still sweeps and alerts without a rebuild.
				await ProjectStore.addColumn(
					db,
					prCols,
					"comments_at",
					"ALTER TABLE pr_review ADD COLUMN comments_at INTEGER",
				);
				await ProjectStore.addColumn(
					db,
					prCols,
					"comments_unseen",
					"ALTER TABLE pr_review ADD COLUMN comments_unseen INTEGER NOT NULL DEFAULT 0",
				);
				// The fixed-finding verdicts landed with the re-review's thread resolution
				// (docs/specs/pr-reviews.md "Resolve fixed threads"): same additive convergence;
				// null reads as "no re-review verdicts", the state of every older row.
				await ProjectStore.addColumn(
					db,
					prCols,
					"fixed_threads",
					"ALTER TABLE pr_review ADD COLUMN fixed_threads TEXT",
				);
				// pr_review_runs changed shape twice inside the first pr_review releases (head, then
				// id/done) and CREATE TABLE IF NOT EXISTS never updates a live table, so startPrRun,
				// prHeadReviewed and the done update then throw "no such column" and the watcher
				// only logs it. NOT NULL and the new primary key have no additive form: rebuild,
				// same pattern as the stage rebuilds above — copy rows explicitly, verify the count,
				// swap, one transaction, so a failure leaves the old table untouched.
				const runCols = (
					await db
						.query<{ name: string }, []>("PRAGMA table_info(pr_review_runs)")
						.all()
				).map((c) => c.name);
				await ProjectStore.rebuildPrReviewRuns(db, runCols);
				// The rebuild recreates from the current DDL (which has blocking); a live table that
				// predates the column converges additively. Default 1 is fail-safe: an old run reads
				// as blocking, so an approval needs a run that recorded a clean verdict.
				await ProjectStore.addColumn(
					db,
					(
						await db
							.query<{ name: string }, []>("PRAGMA table_info(pr_review_runs)")
							.all()
					).map((c) => c.name),
					"blocking",
					"ALTER TABLE pr_review_runs ADD COLUMN blocking INTEGER NOT NULL DEFAULT 1",
				);
				// Last: a migration above can rebuild tasks, and that drops its temp triggers.
				await db.exec(TASK_LIST_JOURNAL);
			});
			return await store.finishOpen();
		} catch (error) {
			await store.close();
			throw error;
		}
	}

	private async finishOpen(): Promise<ProjectStore> {
		await this.restoreDeploymentQuestions();
		// Transcript backfills start only after either backend finishes its migrations.
		this.backfill = this.backfillTranscriptData().catch(() => {
			/* backfill is best-effort; the next open retries */
		});
		await this.backfill;
		return this;
	}

	/** Restore decision paths before either backend admits callers. */
	private async restoreDeploymentQuestions(): Promise<void> {
		await this.transaction(async () => {
			const byReview = new Map<string, ListedTask[]>();
			for (const row of await this.listTasks()) {
				if (
					row.followUpOf === null ||
					row.followUpOfProject !== null ||
					row.cancelledAt !== null
				)
					continue;
				const group = byReview.get(row.followUpOf);
				if (group === undefined) byReview.set(row.followUpOf, [row]);
				else group.push(row);
			}
			for (const [reviewId, rows] of byReview)
				await this.restoreReviewDeploymentQuestions(reviewId, rows);
		});
	}

	private async restoreReviewDeploymentQuestions(
		reviewId: string,
		rows: ListedTask[],
	): Promise<void> {
		const leads = rows.filter(
			(row) =>
				isLead(row) &&
				(row.stage === "backlog" ||
					(row.stage === "todo" && row.waitsValidation)),
		);
		if (leads.length === 0) return;
		const outcomes = await this.appliedValidationOutcomes(reviewId);
		const pending = new Map<string, AskQuestion>();
		for (const lead of leads) {
			const question = await this.deploymentQuestionForLead(
				lead,
				outcomes.get(lead.id),
			);
			if (question !== null) pending.set(lead.id, question);
		}
		if (pending.size === 0) return;
		await this.restoreDeploymentQuestionCard(
			reviewId,
			rows.filter((row) => row.prompt.startsWith(LEAD_QUESTIONS_PROMPT_PREFIX)),
			pending,
			leads.some((lead) => lead.keyLimited === true && pending.has(lead.id)),
		);
	}

	private async deploymentQuestionForLead(
		lead: ListedTask,
		result: LeadValidationOutcome | undefined,
	): Promise<AskQuestion | null> {
		if (leadAnswered(lead.prompt)) return null;
		const details =
			result === undefined
				? ((await this.getTask(lead.id))?.details ?? null)
				: null;
		const outcome = result?.outcome ?? leadValidationOutcome(details);
		if (outcome === "confirmed" || outcome === "refuted") return null;
		// A wait marker remains authoritative when only the old result text is lost.
		if (
			!lead.waitsValidation &&
			!legacyLeadWaits(
				lead.prompt,
				lead.validatedAt,
				details,
				result?.outcome ?? null,
			)
		)
			return null;
		const blocker = leadBlocker(lead.prompt);
		if (blocker.kind !== "deployment" && outcome !== "deployment") return null;
		if (!lead.waitsValidation || lead.stage === "backlog")
			await this.updateTask(lead.id, {
				stage: "todo",
				state: "queued",
				waitsValidation: true,
				queuedAt: lead.updatedAt,
				needsReason: null,
				asked: null,
			});
		const text =
			(blocker.kind === "deployment" ? blocker.question : null) ||
			result?.evidence ||
			`Does the risk in "${lead.title ?? lead.id}" apply to this deployment?`;
		return {
			question: `${text} (card #${lead.id})`,
			options: [
				{ label: LEAD_APPLIES_OPTION },
				{ label: LEAD_NOT_APPLY_OPTION },
				{ label: LEAD_UNSURE_OPTION },
			],
			multi: false,
			recommended: null,
			text: false,
		};
	}

	private async restoreDeploymentQuestionCard(
		reviewId: string,
		cards: ListedTask[],
		pending: Map<string, AskQuestion>,
		keyLimited: boolean,
	): Promise<void> {
		const open = cards.find(
			(card) => card.stage !== "done" && card.state === "needs_you",
		);
		const target =
			open ??
			cards.find((card) => card.stage === "done") ??
			(await this.createTask(
				`${LEAD_QUESTIONS_PROMPT_PREFIX}${reviewId}: reply with one answer per question, and the board applies each answer to its lead card.`,
			));
		const asked = [...(target.asked ?? [])];
		const originals = cards.flatMap((card) => card.asked ?? []);
		for (const [id, question] of pending) {
			const suffix = `(card #${id})`;
			if (asked.some((q) => q.question.endsWith(suffix))) continue;
			asked.push(
				originals.find((q) => q.question.endsWith(suffix)) ?? question,
			);
		}
		if (open !== undefined && asked.length === (open.asked ?? []).length)
			return;
		await this.updateTask(target.id, {
			followUpOf: reviewId,
			...(keyLimited && { keyLimited }),
			promptAuthor: "board",
			stage: "backlog",
			state: "needs_you",
			queuedAt: null,
			asked,
			needsReason: `Wants your answer: ${asked.length} question${asked.length === 1 ? "" : "s"} about the review's needs-validation leads`,
		});
	}

	/** Find the live decision card within this project and review. */
	async leadQuestionCardId(
		leadId: string,
		reviewId: string,
	): Promise<string | null> {
		return this.queue.run(async () => {
			const tasks = await this.listTasks();
			const lead = tasks.find((row) => row.id === leadId);
			if (
				lead === undefined ||
				lead.followUpOf !== reviewId ||
				lead.followUpOfProject !== null
			)
				return null;
			for (const row of tasks) {
				if (
					row.followUpOf !== reviewId ||
					row.followUpOfProject !== null ||
					row.cancelledAt !== null ||
					row.stage === "done" ||
					row.state !== "needs_you" ||
					!row.prompt.startsWith(LEAD_QUESTIONS_PROMPT_PREFIX)
				)
					continue;
				if (row.asked?.some((q) => q.question.endsWith(`(card #${leadId})`)))
					return row.id;
			}
			return null;
		});
	}

	async logPath(taskId: string): Promise<string> {
		return join(this.tasksDir, "logs", `${taskId}.log`);
	}

	async imagesDir(taskId: string): Promise<string> {
		return join(this.tasksDir, "images", taskId);
	}

	/** OTTR-486: tasks with a failed prepare-phase title generation whose single retry has
	 * not settled; the value cancels the scheduled retry. While a hold is live, sessionTitle
	 * keeps the transcript title back, so the retry can still name the card before omp's
	 * card-prefixed transcript title lands. In-memory only: a restart drops the hold and
	 * the retry, and the card falls back to using the transcript title as before. */
	private titleHolds = new Map<string, () => void>();

	/** Holds the task's transcript title back until a pending generation retry settles. */
	async holdTitle(id: string, cancelRetry: () => void): Promise<void> {
		this.titleHolds.get(id)?.();
		this.titleHolds.set(id, cancelRetry);
	}

	/** Ends the hold and cancels the scheduled retry; true when a hold was live. */
	async releaseTitleHold(id: string): Promise<boolean> {
		const cancel = this.titleHolds.get(id);
		if (cancel === undefined) return false;
		this.titleHolds.delete(id);
		cancel();
		return true;
	}

	/** True while a title-generation retry is pending for the task. */
	async titleHold(id: string): Promise<boolean> {
		return this.titleHolds.has(id);
	}

	/** The task's raw stored session title, or null; one indexed read. */
	private async storedTitle(id: string): Promise<string | null> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ session_title: string | null }, [string]>(
							"SELECT session_title FROM tasks WHERE id = ?",
						)
						.get(id)
				)?.session_title ?? null
			);
		});
	}

	/** The task's title-source state, or null when the row is gone. */
	private async titleState(id: string): Promise<{
		source: string | null;
		stage: string;
		cancelledAt: number | null;
	} | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<
					{
						title_source: string | null;
						stage: string;
						cancelled_at: number | null;
					},
					[string]
				>("SELECT title_source, stage, cancelled_at FROM tasks WHERE id = ?")
				.get(id);
			if (row === null) return null;
			return {
				source: row.title_source,
				stage: row.stage,
				cancelledAt: row.cancelled_at,
			};
		});
	}

	/** One guarded write of the work title: it wins only while the stored title is still a
	 * draft, so two racing resolves cannot store different renames. */
	private async writeWorkTitle(id: string, title: string): Promise<boolean> {
		return this.queue.run(async () => {
			const res = await this.db.run(
				"UPDATE tasks SET session_title = ?, title_source = 'work' WHERE id = ? AND title_source = 'draft'",
				[title, id],
			);
			return res.changes > 0;
		});
	}

	/** One title ladder for every caller: the stored title first, then the first title in
	 * the session transcript, persisted once when `persist`; null when neither exists yet.
	 * Markdown from the titler and omp's card prefix are stripped on read, so rows written
	 * before the cleaning also display clean. A pending generation retry holds the
	 * transcript title back. A stored draft title (OTTR-912) yields once to the run agent's
	 * first valid rename, written with source `work`; a stored work title (a fixed turn name
	 * or a consumed rename) is final. Done and cancelled cards never yield.
	 *
	 * `source` is the batched title_source from boardCardFacts (titleSources): passing it
	 * skips the per-task titleState read. Leave it undefined outside the batched path —
	 * undefined means "read titleState"; a stored non-draft source only skips the read. */
	private async resolveTitle(
		task: ListedTask,
		storedTitle: string | null,
		persist: boolean,
		cache?: SessionDirCache,
		source?: string | null,
	): Promise<string | null> {
		if (storedTitle) {
			const cleaned = cleanTitle(storedTitle);
			let draftYield: boolean;
			if (source !== undefined) {
				// The batched path: title_source arrives with the facts, stage and
				// cancelledAt ride the ListedTask row, so no titleState read runs.
				draftYield =
					source === "draft" &&
					task.stage !== "done" &&
					task.cancelledAt === null;
			} else {
				const state = await this.titleState(task.id);
				draftYield =
					state !== null &&
					state.source === "draft" &&
					state.stage !== "done" &&
					state.cancelledAt === null;
			}
			if (draftYield && source !== undefined) {
				// The row's stage and cancel stamp predate this resolution: a
				// cancellation that lands while the build runs must not let the
				// rename replace the draft (OTTR-1701 send-back). The fresh read
				// gates only the write; every stored non-draft title still skips
				// it.
				const fresh = await this.titleState(task.id);
				draftYield =
					fresh !== null &&
					fresh.source === "draft" &&
					fresh.stage !== "done" &&
					fresh.cancelledAt === null;
			}
			if (draftYield) {
				const work = firstWorkTitle(
					this.sessionsDir,
					task.sessionId,
					cleaned,
					cache,
				);
				if (work !== null && (await this.writeWorkTitle(task.id, work)))
					return cleanTitle(work);
			}
			return cleaned;
		}
		if (await this.titleHold(task.id)) return null;
		const fromSession = firstSessionTitle(
			this.sessionsDir,
			task.sessionId,
			cache,
		);
		if (fromSession === null) return null;
		const title = cleanTitle(fromSession);
		return this.queue.transaction(async () => {
			const current = await this.getTask(task.id);
			if (current === null) return null;
			const saved = await this.storedTitle(task.id);
			if (saved) return cleanTitle(saved);
			if (current.sessionId !== task.sessionId || this.titleHolds.has(task.id))
				return null;
			if (!persist) return title;
			await this.nameTask(task.id, title);
			const winner = await this.storedTitle(task.id);
			return winner === null ? null : cleanTitle(winner);
		});
	}

	/** The task's own session title: the stored one, or the first title in the session
	 * transcript; null when neither exists yet. */
	async sessionTitle(task: ListedTask): Promise<string | null> {
		return await this.resolveTitle(
			task,
			await this.storedTitle(task.id),
			false,
		);
	}

	/** Persists a title once with its source: `IS NULL` keeps the first name authoritative
	 * even if two writes race. `draft` names a prepare-phase generation or a transcript title;
	 * `work` names a fixed turn name or the run agent's first valid rename (OTTR-912), final. */
	async nameTask(
		id: string,
		title: string,
		source: "draft" | "work" = "draft",
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE tasks SET session_title = ?, title_source = ? WHERE id = ? AND session_title IS NULL",
				[title, source, id],
			);
		});
	}

	/**
	 * Card title: a draft name (the tracker's prepare-phase generation or the first transcript
	 * title) stored once, then the run agent's first valid rename (OTTR-912) replaces it with
	 * source `work` — after that the title never changes, so later re-titles (merge turn,
	 * resume, New session) can't rename the card. A follow-up is a new task with a fresh
	 * session, so it gets that session's title. Until a title exists (omp, the run's rename,
	 * or the tracker's prepare-phase generation), the card shows a short cut of the prompt
	 * line — recomputed each call, never persisted.
	 */
	async frozenTitle(task: ListedTask): Promise<string> {
		return await this.frozenTitleFrom(task, await this.storedTitle(task.id));
	}

	/** frozenTitle for a batched caller (the board card build): the stored title and its
	 * source arrive from boardCardFacts (titles, titleSources) instead of per-task SELECTs,
	 * and the once-only persist runs only when the title came from the transcript — a
	 * stored title needs no write, and a stored non-draft title needs no titleState read.
	 * Same output as frozenTitle. */
	async frozenTitleFrom(
		task: ListedTask,
		storedTitle: string | null,
		cache?: SessionDirCache,
		source?: string | null,
	): Promise<string> {
		return (
			(await this.resolveTitle(task, storedTitle, true, cache, source)) ??
			shortTitle(task.title)
		);
	}

	async getSettings(): Promise<ProjectSettings> {
		return this.queue.run(async () => {
			// A deep copy: callers own the arrays (copyExtra, tendChurnGlobs), never the defaults'.
			const out = structuredClone(DEFAULT_SETTINGS);
			for (const row of await this.db
				.query<{ key: string; value: string }, []>(
					"SELECT key, value FROM settings WHERE key NOT LIKE 'inbox-sweep:%'",
				)
				.all()) {
				try {
					const value = parseSetting(row.key, JSON.parse(row.value) as unknown);
					if (value !== undefined)
						(out as Record<keyof ProjectSettings, unknown>)[
							row.key as keyof ProjectSettings
						] = value;
				} catch {
					// corrupt settings row: keep default
				}
			}
			return out;
		});
	}

	async setSettings(patch: Partial<ProjectSettings>): Promise<ProjectSettings> {
		return this.queue.transaction(async () => {
			for (const [key, value] of Object.entries(patch)) {
				// Unknown keys can only arrive from a hand-built JSON body; ignore them.
				if (value === undefined || !(key in DEFAULT_SETTINGS)) continue;
				// A reset stores JSON null instead of deleting the row: tracker data is never deleted.
				await this.db.run(
					"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
					[key, JSON.stringify(value)],
				);
			}
			return await this.getSettings();
		});
	}

	/** Board-only sweep state, outside the settings that clients can edit. */
	async getInboxSweep(id: string): Promise<SweepState | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ value: string }, [string]>(
					"SELECT value FROM settings WHERE key = ?",
				)
				.get(`inbox-sweep:${id}`);
			return row === null ? null : parseSweepState(row.value);
		});
	}

	async setInboxSweep(id: string, state: SweepState): Promise<void> {
		await this.queue.run(() =>
			this.db.run(
				"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[`inbox-sweep:${id}`, JSON.stringify(state)],
			),
		);
	}

	async listInboxSweeps(): Promise<Array<{ id: string; state: SweepState }>> {
		return this.queue.run(async () =>
			(
				await this.db
					.query<{ key: string; value: string }, []>(
						"SELECT key, value FROM settings WHERE key LIKE 'inbox-sweep:%'",
					)
					.all()
			).map((row) => ({
				id: row.key.slice("inbox-sweep:".length),
				state: parseSweepState(row.value),
			})),
		);
	}

	/** The card the Check the board button filed last (POST /api/projects/:project/board-check).
	 * Only that route writes the mark, so no prompt an agent writes can make a card a board
	 * check, which runs in the server's own container. Stored next to next-task-num, outside
	 * the project settings that the Settings route edits. */
	async boardCheckId(): Promise<string | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ value: string }, []>(
					"SELECT value FROM settings WHERE key = 'board-check'",
				)
				.get();
			return row === null ? null : (JSON.parse(row.value) as string);
		});
	}

	async setBoardCheckId(id: string): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('board-check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[JSON.stringify(id)],
			);
		});
	}

	/** What the project supervisor saw last (src/projectSupervisor.ts), beside board-check. */
	async supervisorState(): Promise<unknown> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ value: string }, []>(
					"SELECT value FROM settings WHERE key = 'supervisor-state'",
				)
				.get();
			return row === null ? null : JSON.parse(row.value);
		});
	}

	async setSupervisorState(state: object): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('supervisor-state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[JSON.stringify(state)],
			);
		});
	}

	/** OTTR-1226: the unresolved stray tip the work-turn main guard latched for this
	 * project's main checkout, else null. Stored in the project settings kv like
	 * board-check (a board-internal mark the Settings route never edits), so the hold
	 * survives replies, cancellations, and restarts. The cleared state is the JSON null
	 * value written by clearMainHoldTip — a settings row is never deleted.
	 * docs/specs/work-turn-main-guard.md. */
	async getMainHoldTip(): Promise<string | null> {
		return (await this.getMainHold())?.tip ?? null;
	}

	/** The latch row's parsed record; the shared read behind getMainHold and the
	 * guarded clears. Null while no latch stands. */
	private async readMainHoldRow(): Promise<{
		tip: string;
		at: number;
		by?: string;
	} | null> {
		const row = await this.db
			.query<{ value: string }, []>(
				"SELECT value FROM settings WHERE key = 'main-hold'",
			)
			.get();
		if (row === null) return null;
		const parsed: unknown = JSON.parse(row.value);
		if (typeof parsed === "string" && parsed !== "")
			return { tip: parsed, at: 0 };
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"tip" in parsed &&
			typeof parsed.tip === "string" &&
			parsed.tip !== ""
		) {
			const r = parsed as { tip: string; at?: unknown; by?: unknown };
			return {
				tip: r.tip,
				at: typeof r.at === "number" ? r.at : 0,
				...(typeof r.by === "string" && r.by !== "" ? { by: r.by } : {}),
			};
		}
		return null;
	}

	/** OTTR-1412 send-back: the operator's accepted resolution of a main hold —
	 * the trusted replacement tip main was reset to while a latch stood, kept
	 * in this row so every card reads it from project state, not from one
	 * card's dispatch. Null while a latch stands or the row is clear. */
	async getMainResolution(): Promise<{
		resolvedTip: string;
		at: number;
	} | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ value: string }, []>(
					"SELECT value FROM settings WHERE key = 'main-hold'",
				)
				.get();
			if (row === null) return null;
			let parsed: unknown;
			try {
				parsed = JSON.parse(row.value);
			} catch {
				return null;
			}
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				"resolvedTip" in parsed &&
				typeof parsed.resolvedTip === "string" &&
				parsed.resolvedTip !== ""
			) {
				// Every field is runtime-checked above; the cast only names the row shape.
				const r = parsed as { resolvedTip: string; at?: unknown };
				return {
					resolvedTip: r.resolvedTip,
					at: typeof r.at === "number" ? r.at : 0,
				};
			}
			return null;
		});
	}

	/** OTTR-1412 send-back: the dispatch or claim cleared a latch the live tip
	 * moved off — the operator resolved the hold by replacing it. Record the
	 * accepted replacement in the main-hold row (the latch's own kv) so every
	 * later guard discounts it. Refused when the standing latch no longer names
	 * exactly `priorTip` — a settle that re-latched another commit first keeps
	 * its hold, and the caller's acceptance then applies to nothing. */
	async resolveMainHold(
		priorTip: string,
		resolvedTip: string,
		at: number,
	): Promise<boolean> {
		return this.queue.run(async () => {
			const standing = await this.readMainHoldRow();
			if (standing?.tip !== priorTip) return false;
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[JSON.stringify({ resolvedTip, prior: priorTip, at })],
			);
			return true;
		});
	}

	/** OTTR-1375: the full latch record the asks read. `by` names the card whose
	 * merge turn the board blames for the move, when it knows one. */
	async getMainHold(): Promise<{
		tip: string;
		at: number;
		by?: string;
	} | null> {
		return this.queue.run(async () => {
			return await this.readMainHoldRow();
		});
	}

	async setMainHoldTip(tip: string, at: number, by?: string): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[JSON.stringify({ tip, at, ...(by !== undefined ? { by } : {}) })],
			);
		});
	}

	async clearMainHoldTip(): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				["null"],
			);
		});
	}

	/** OTTR-1375 send-back: clears the latch only while it still names exactly
	 * `tip`. A work settle that re-latched another commit between the caller's
	 * checks keeps its hold, because the queue serializes this compare-and-clear
	 * against every latch write. False when the latch names anything else. */
	async clearMainHoldIfTip(tip: string): Promise<boolean> {
		return this.queue.run(async () => {
			const current = await this.readMainHoldRow();
			if (current?.tip !== tip) return false;
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				["null"],
			);
			return true;
		});
	}

	/** OTTR-1375 send-back: the operator's acceptance is one atomic settings
	 * operation — compare the latch, write the receipt, clear the latch — so a
	 * settle that latches another commit while the route decides never loses its
	 * hold to a stale acceptance. False when the latch no longer names exactly
	 * `tip`; nothing is written in that case. */
	async acceptMainTip(
		tip: string,
		branch: string,
		at: number,
		by: string,
	): Promise<boolean> {
		return this.queue.run(async () => {
			const current = await this.readMainHoldRow();
			if (current?.tip !== tip) return false;
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-receipt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[JSON.stringify({ tip, branch, at, by })],
			);
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				["null"],
			);
			return true;
		});
	}

	/** The receipt row's parsed record; the shared read behind getMainReceipt and
	 * the guarded write. Null while no receipt stands. */
	private async readMainReceiptRow(): Promise<{
		tip: string;
		branch: string;
		at: number;
		by?: string;
	} | null> {
		const row = await this.db
			.query<{ value: string }, []>(
				"SELECT value FROM settings WHERE key = 'main-receipt'",
			)
			.get();
		if (row === null) return null;
		const parsed: unknown = JSON.parse(row.value);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"tip" in parsed &&
			"branch" in parsed &&
			typeof parsed.tip === "string" &&
			parsed.tip !== "" &&
			typeof parsed.branch === "string" &&
			parsed.branch !== ""
		) {
			const r = parsed as {
				tip: string;
				branch: string;
				at?: unknown;
				by?: unknown;
			};
			return {
				tip: r.tip,
				branch: r.branch,
				at: typeof r.at === "number" ? r.at : 0,
				...(typeof r.by === "string" && r.by !== "" ? { by: r.by } : {}),
			};
		}
		return null;
	}

	/** OTTR-1375: the trusted-tip receipt — the exact commit and branch of the last
	 * tip the board's own merge machinery landed, or the tip the operator accepted
	 * with "Trust this tip" (`by: "operator"`). A moved main tip at or before
	 * `tip` on `branch` is not a violation. The agent cannot write this row: the
	 * worker-writable gitdir holds no settings. Null while the board never landed
	 * a tip and no operator trusted one. */
	async getMainReceipt(): Promise<{
		tip: string;
		branch: string;
		at: number;
		by?: string;
	} | null> {
		return this.queue.run(async () => {
			return await this.readMainReceiptRow();
		});
	}

	/** OTTR-1375 send-back 2: the merge settle's receipt is one queued
	 * compare-and-set that re-reads the standing receipt at execution time, so
	 * an operator acceptance that landed earlier in the queue — even between the
	 * settle's own earlier reads and this write — always stands. A board settle
	 * never overwrites an operator receipt: operator trust yields only to a
	 * later operator acceptance. The freshly landed tip stays trusted without a
	 * receipt move through its card's base row, the in-memory receipts, and the
	 * origin tracking ref. False when skipped. */
	async recordOperationReceipt(
		tip: string,
		branch: string,
		at: number,
		/** OTTR-1412: set when the caller proved this tip provably extends the
		 * operator receipt it read — a strict descendant, so the acceptance keeps
		 * covering everything at or before it. The standing row is re-read at
		 * execution time and the claim must name exactly that row's tip, so an
		 * acceptance landing in the caller's read gap still wins. */
		supersedes?: { againstTip: string },
	): Promise<boolean> {
		return this.queue.run(async () => {
			const standing = await this.readMainReceiptRow();
			if (standing === null || standing.by !== "operator") {
				await this.db.run(
					"INSERT INTO settings (key, value) VALUES ('main-receipt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
					[JSON.stringify({ tip, branch, at })],
				);
				return true;
			}
			// The operator's acceptance is the trust floor: an older or unrelated
			// operation result never overwrites it, and a proven extension earns
			// its own receipt only against exactly the row the caller read.
			if (
				supersedes !== undefined &&
				supersedes.againstTip === standing.tip &&
				standing.tip !== tip
			) {
				await this.db.run(
					"INSERT INTO settings (key, value) VALUES ('main-receipt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
					[JSON.stringify({ tip, branch, at })],
				);
				return true;
			}
			return false;
		});
	}

	async setMainReceipt(
		tip: string,
		branch: string,
		at: number,
		by?: string,
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES ('main-receipt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				[
					JSON.stringify({
						tip,
						branch,
						at,
						...(by !== undefined ? { by } : {}),
					}),
				],
			);
		});
	}

	/** Pids of turns that never ended: the orphan scan must not kill live processes. */
	async runningPids(): Promise<number[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<{ pid: number }, []>(
						"SELECT DISTINCT pid FROM turns WHERE pid IS NOT NULL AND ended_at IS NULL",
					)
					.all()
			).map((r) => r.pid);
		});
	}

	// ---- Fork research watch state ----

	/** Branch watch rows of one fork, branch name ascending. */
	async listForkBranches(forkId: number): Promise<ForkBranchState[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<ForkBranchRow, [number]>(
						"SELECT * FROM fork_branch WHERE fork_id = ? ORDER BY branch",
					)
					.all(forkId)
			).map(toForkBranch);
		});
	}

	/** Every branch watch row (the gates scan the whole watch). */
	async listAllForkBranches(): Promise<ForkBranchState[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<ForkBranchRow, []>("SELECT * FROM fork_branch")
					.all()
			).map(toForkBranch);
		});
	}

	/** Per-commit holds of one fork, any order (the watcher merges them per branch). */
	async listForkHolds(forkId: number): Promise<ForkHoldState[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<ForkHoldRow, [number]>(
						"SELECT * FROM fork_hold WHERE fork_id = ?",
					)
					.all(forkId)
			).map(toForkHold);
		});
	}

	/** Replaces ALL per-commit hold rows of one branch in one transaction. */
	async setForkHolds(
		forkId: number,
		branchHash: string,
		rows: Array<{ sha: string; pr: number; prHead: string; released: boolean }>,
	): Promise<void> {
		return this.queue.transaction(async () => {
			for (const r of rows) {
				if (!/^[0-9a-f]{40}$/.test(r.prHead)) {
					throw new Error(`fork_hold: pr_head must be 40-hex, got ${r.prHead}`);
				}
			}
			await this.db.run(
				"DELETE FROM fork_hold WHERE fork_id = ? AND branch_hash = ?",
				[forkId, branchHash],
			);
			for (const r of rows) {
				await this.db.run(
					"INSERT INTO fork_hold (fork_id, branch_hash, sha, pr, pr_head, released) VALUES (?, ?, ?, ?, ?, ?)",
					[forkId, branchHash, r.sha, r.pr, r.prHead, r.released ? 1 : 0],
				);
			}
		});
	}

	/**
	 * The retired cursor-hold base of one branch (null once drained). The watcher reads
	 * it to expand a migrated PR-level hold into per-commit rows, then clears it; a
	 * failed expansion leaves it in place, so the next tick retries the conversion.
	 */
	async legacyForkHoldBase(
		forkId: number,
		branchHash: string,
	): Promise<string | null> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ hold_base: string | null }, [number, string]>(
							"SELECT hold_base FROM fork_branch WHERE fork_id = ? AND branch_hash = ?",
						)
						.get(forkId, branchHash)
				)?.hold_base ?? null
			);
		});
	}

	/** Clears the retired cursor-hold base after a successful legacy conversion. */
	async clearLegacyForkHoldBase(
		forkId: number,
		branchHash: string,
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE fork_branch SET hold_base = NULL WHERE fork_id = ? AND branch_hash = ?",
				[forkId, branchHash],
			);
		});
	}

	/** Upserts one branch watch row. */
	async saveForkBranch(s: ForkBranchState): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				`INSERT INTO fork_branch (fork_id, branch_hash, branch, head, analyzed_head, first_pending_at, last_run_at, last_error, retries)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(fork_id, branch_hash) DO UPDATE SET
			   branch = excluded.branch, head = excluded.head, analyzed_head = excluded.analyzed_head,
			   first_pending_at = excluded.first_pending_at, last_run_at = excluded.last_run_at,
			   last_error = excluded.last_error, retries = excluded.retries`,
				[
					s.forkId,
					s.branchHash,
					s.branch,
					s.head,
					s.analyzedHead,
					s.firstPendingAt,
					s.lastRunAt,
					s.lastError,
					s.retries,
				],
			);
		});
	}

	/** Analysis attempts started since `since` (project daily-rate gate). */
	async forkRunsSince(since: number): Promise<number> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ n: number }, [number]>(
							"SELECT COUNT(*) AS n FROM fork_runs WHERE started_at >= ?",
						)
						.get(since)
				)?.n ?? 0
			);
		});
	}

	async recordForkRun(forkId: number, at: number): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO fork_runs (started_at, fork_id) VALUES (?, ?)",
				[at, forkId],
			);
		});
	}

	/** Removes one recorded fork run: the hosted credit pause reverts its claim, so a
	 * run whose model call never started consumes no daily-rate slot. */
	async deleteForkRun(forkId: number, at: number): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"DELETE FROM fork_runs WHERE fork_id = ? AND started_at = ?",
				[forkId, at],
			);
		});
	}

	/** Drops watch rows of forks absent from the latest scan; an empty list clears the watch. */
	async deleteForkBranchesNotIn(ids: number[]): Promise<void> {
		return this.queue.transaction(async () => {
			if (ids.length === 0) {
				await this.db.run("DELETE FROM fork_branch");
				await this.db.run("DELETE FROM fork_hold");
				return;
			}
			const ph = ids.map(() => "?").join(", ");
			await this.db.run(
				`DELETE FROM fork_branch WHERE fork_id NOT IN (${ph})`,
				ids,
			);
			await this.db.run(
				`DELETE FROM fork_hold WHERE fork_id NOT IN (${ph})`,
				ids,
			);
		});
	}

	/**
	 * Creates a server-generated fork research result card with its held proposals and marks the
	 * analyzed branches — one transaction, so a restart cannot file the same result twice.
	 */
	async createForkResult(o: {
		prompt: string;
		title: string;
		report: string;
		topic: string;
		proposals: Array<{
			prompt: string;
			model: string | null;
		}>;
		analyzed: Array<{
			forkId: number;
			branchHash: string;
			/** The new cursor, or the unchanged one when the run kept no walk commit
			 * (only riding extras) and must consume their rows without advancing. */
			head: string | null;
			at: number;
			/** Per-commit hold shas this run consumed; the rows die with the cursor advance. */
			consumed?: string[];
		}>;
	}): Promise<Task> {
		return this.queue.transaction(async () => {
			let cardId = "";
			{
				const card = await this.createTask(o.prompt);
				cardId = card.id;
				await this.updateTask(card.id, {
					title: o.title,
					promptAuthor: "board",
					research: true,
					stage: "done",
					state: "idle",
					report: o.report,
					topic: o.topic,
				});
				for (const p of o.proposals) {
					const child = await this.createTask(p.prompt);
					await this.updateTask(child.id, {
						followUpOf: card.id,
						promptAuthor: "board",
						state: "needs_you",
						needsReason: forkProposedReason({ id: card.id }),
						model: p.model,
					});
				}
				for (const a of o.analyzed) {
					await this.db.run(
						"UPDATE fork_branch SET analyzed_head = ?, first_pending_at = NULL, last_run_at = ?, last_error = NULL, retries = 0 WHERE fork_id = ? AND branch_hash = ?",
						[a.head, a.at, a.forkId, a.branchHash],
					);
					if (a.consumed && a.consumed.length > 0) {
						const ph = a.consumed.map(() => "?").join(", ");
						await this.db.run(
							`DELETE FROM fork_hold WHERE fork_id = ? AND branch_hash = ? AND sha IN (${ph})`,
							[a.forkId, a.branchHash, ...a.consumed],
						);
					}
				}
			}
			const card = await this.getTask(cardId);
			if (!card) throw new Error(`fork result card vanished: ${cardId}`);
			return card;
		});
	}

	// ---- Ask drafts ----
	// The table is created by SCHEMA at open, so existing databases gain it without a migration step.

	async getAskDraft(taskId: string): Promise<AskDraft | null> {
		return this.queue.run(async () => await this.readAskDraft(taskId));
	}

	private async readAskDraft(taskId: string): Promise<AskDraft | null> {
		const row = await this.db
			.query<{ fp: string; answers: string; at: number }, [string]>(
				"SELECT fp, answers, at FROM ask_drafts WHERE task_id = ?",
			)
			.get(taskId);
		return row
			? {
					fp: row.fp,
					answers: JSON.parse(row.answers) as Record<string, string>,
					at: row.at,
				}
			: null;
	}

	/** Upserts the draft unless the stored one of the same round is newer; returns the row as it
	 *  stands after the write. The task check runs in the same queued step as the write, so an
	 *  ask change that lands first refuses the save: "no_ask" when the task has no open
	 *  question, "stale_round" when `fp` is not the current ask's fingerprint. */
	async saveAskDraft(
		taskId: string,
		draft: AskDraft,
	): Promise<AskDraft | "no_ask" | "stale_round"> {
		return this.queue.run(async () => {
			const task = await this.db
				.query<
					{ asked: string | null; state: string; cancelled_at: number | null },
					[string]
				>("SELECT asked, state, cancelled_at FROM tasks WHERE id = ?")
				.get(taskId);
			const asked = task ? parseAsked(task.asked) : null;
			if (
				!task ||
				asked === null ||
				task.state !== "needs_you" ||
				task.cancelled_at !== null
			)
				return "no_ask";
			if (draft.fp !== asked.map((q) => q.question).join("\n"))
				return "stale_round";
			await this.db.run(
				`INSERT INTO ask_drafts (task_id, fp, answers, at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(task_id) DO UPDATE SET fp = excluded.fp, answers = excluded.answers, at = excluded.at
			 WHERE excluded.at >= ask_drafts.at OR excluded.fp <> ask_drafts.fp`,
				[taskId, draft.fp, JSON.stringify(draft.answers), draft.at],
			);
			const stored = await this.readAskDraft(taskId);
			if (!stored) throw new Error(`ask draft vanished: ${taskId}`);
			return stored;
		});
	}

	async deleteAskDraft(taskId: string): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run("DELETE FROM ask_drafts WHERE task_id = ?", [taskId]);
		});
	}

	// ---- Trending scout verdicts ----
	// A repo's verdict row is created on first judgement; `filed` and `no_fit` are final,
	// `deferred` is offered to the scout again next scan. The table is created by SCHEMA
	// at open, so existing databases gain it without a migration step.

	async listTrendingVerdicts(): Promise<TrendingVerdict[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<TrendingVerdictRow, []>(
						"SELECT * FROM trending_verdict ORDER BY judged_at DESC, repo",
					)
					.all()
			).map(rowToTrendingVerdict);
		});
	}

	async getTrendingVerdict(repo: string): Promise<TrendingVerdict | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<TrendingVerdictRow, [string]>(
					"SELECT * FROM trending_verdict WHERE repo = ?",
				)
				.get(repo.trim().toLowerCase());
			return row ? rowToTrendingVerdict(row) : null;
		});
	}

	/** Upserts by lowercase repo; an existing row keeps its firstSeenAt. */
	async saveTrendingVerdict(v: TrendingVerdict): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				`INSERT INTO trending_verdict (repo, verdict, reason, rejected_by_user, first_seen_at, judged_at, scout_card_id, proposal_card_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(repo) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason,
			   rejected_by_user = excluded.rejected_by_user, judged_at = excluded.judged_at,
			   scout_card_id = excluded.scout_card_id, proposal_card_id = excluded.proposal_card_id`,
				[
					v.repo.trim().toLowerCase(),
					v.verdict,
					v.reason,
					v.rejectedByUser ? 1 : 0,
					v.firstSeenAt,
					v.judgedAt,
					v.scoutCardId,
					v.proposalCardId,
				],
			);
		});
	}

	async trendingVerdictByProposal(
		cardId: string,
	): Promise<TrendingVerdict | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<TrendingVerdictRow, [string]>(
					"SELECT * FROM trending_verdict WHERE proposal_card_id = ?",
				)
				.get(cardId);
			return row ? rowToTrendingVerdict(row) : null;
		});
	}

	/** Shared scout + repo checks of the agent's verdict tools; returns the error or the normalized repo. */
	private async checkTrendingJudgement(
		scoutId: string,
		repo: string,
	): Promise<{ ok: true; repo: string } | { ok: false; error: string }> {
		return this.queue.run<
			{ ok: true; repo: string } | { ok: false; error: string }
		>(async () => {
			const scout = await this.getTask(scoutId);
			if (
				scout?.kind !== "trending" ||
				scout.cancelledAt !== null ||
				scout.stage === "done"
			)
				return { ok: false, error: "not an open trending scout card" };
			const norm = repo.trim().toLowerCase();
			if (!TRENDING_REPO_RE.test(norm))
				return {
					ok: false,
					error: `invalid repo: ${repo} (expected owner/repo)`,
				};
			const prev = await this.getTrendingVerdict(norm);
			if (prev && prev.verdict !== "deferred")
				return {
					ok: false,
					error: `${norm} already has a final verdict (${prev.verdict})`,
				};
			return { ok: true, repo: norm };
		});
	}

	/** Files a backlog proposal card for `repo` under the scout card, at most `cap` per scout card. */
	async fileTrendingProposal(o: {
		scoutId: string;
		repo: string;
		prompt: string;
		title?: string;
		cap: number;
		now?: number;
	}): Promise<{ ok: true; task: Task } | { ok: false; error: string }> {
		return this.queue.transaction<
			{ ok: true; task: Task } | { ok: false; error: string }
		>(async () => {
			const now = o.now ?? Date.now();
			const res = await this.queue.transaction(
				async (): Promise<
					{ ok: true; id: string } | { ok: false; error: string }
				> => {
					const check = await this.checkTrendingJudgement(o.scoutId, o.repo);
					if (!check.ok) return check;
					const filed =
						(
							await this.db
								.query<{ n: number }, [string]>(
									"SELECT COUNT(*) AS n FROM trending_verdict WHERE scout_card_id = ? AND proposal_card_id IS NOT NULL",
								)
								.get(o.scoutId)
						)?.n ?? 0;
					if (filed >= o.cap)
						return {
							ok: false,
							error: `cap of ${o.cap} proposals per scan reached: record ${check.repo} as deferred instead`,
						};
					const card = await this.createTask(o.prompt, null);
					const title = o.title?.trim();
					await this.updateTask(card.id, {
						promptAuthor: "board",
						stage: "backlog",
						state: "idle",
						queuedAt: null,
						followUpOf: o.scoutId,
						...(title ? { title } : {}),
					});
					const prev = await this.getTrendingVerdict(check.repo);
					await this.saveTrendingVerdict({
						repo: check.repo,
						verdict: "filed",
						reason: "Filed as a proposal",
						rejectedByUser: false,
						firstSeenAt: prev?.firstSeenAt ?? now,
						judgedAt: now,
						scoutCardId: o.scoutId,
						proposalCardId: card.id,
					});
					return { ok: true, id: card.id };
				},
			);
			if (!res.ok) return res;
			const task = await this.getTask(res.id);
			if (!task) throw new Error(`trending proposal vanished: ${res.id}`);
			return { ok: true, task };
		});
	}

	/** Records `no_fit` (final) or `deferred` (offered again next scan) for a repo the scout judged. */
	async judgeTrendingRepo(o: {
		scoutId: string;
		repo: string;
		verdict: "no_fit" | "deferred";
		reason: string;
		now?: number;
	}): Promise<{ ok: true } | { ok: false; error: string }> {
		return this.queue.transaction<{ ok: true } | { ok: false; error: string }>(
			async () => {
				const now = o.now ?? Date.now();
				const reason = o.reason.trim().slice(0, 500);
				const check = await this.checkTrendingJudgement(o.scoutId, o.repo);
				if (!check.ok) return check;
				if (reason === "") return { ok: false, error: "reason is required" };
				const prev = await this.getTrendingVerdict(check.repo);
				await this.saveTrendingVerdict({
					repo: check.repo,
					verdict: o.verdict,
					reason,
					rejectedByUser: false,
					firstSeenAt: prev?.firstSeenAt ?? now,
					judgedAt: now,
					scoutCardId: o.scoutId,
					proposalCardId: null,
				});
				return { ok: true };
			},
		);
	}

	/** A cancelled proposal card turns its repo into a user-rejected `no_fit`; false when the card is no filed proposal. */
	async rejectTrendingProposal(
		cardId: string,
		reason: string | null,
		now: number = Date.now(),
	): Promise<boolean> {
		return this.queue.run(async () => {
			const note = reason?.trim() || "Rejected by the user (no reason given)";
			const res = await this.db.run(
				`UPDATE trending_verdict SET verdict = 'no_fit', rejected_by_user = 1, reason = ?, judged_at = ?
			 WHERE proposal_card_id = ? AND verdict = 'filed'`,
				[note, now, cardId],
			);
			return res.changes > 0;
		});
	}

	// ---- PR review watch state ----

	async listPrReviews(): Promise<PrReviewRow[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<PrReviewDbRow, []>("SELECT * FROM pr_review ORDER BY number")
					.all()
			).map(toPrReview);
		});
	}

	async getPrReview(number: number): Promise<PrReviewRow | null> {
		return this.queue.run(async () => {
			const r = await this.db
				.query<PrReviewDbRow, [number]>(
					"SELECT * FROM pr_review WHERE number = ?",
				)
				.get(number);
			return r ? toPrReview(r) : null;
		});
	}

	/** One issue_watch row by GitHub issue number, or null. */
	async getIssueWatch(number: number): Promise<{
		number: number;
		taskId: string | null;
		labelled: boolean;
		filedAt: number;
	} | null> {
		return this.queue.run(async () => {
			const r = await this.db
				.query<
					{
						number: number;
						task_id: string | null;
						labelled: number;
						filed_at: number;
					},
					[number]
				>("SELECT * FROM issue_watch WHERE number = ?")
				.get(number);
			return r
				? {
						number: r.number,
						taskId: r.task_id,
						labelled: r.labelled !== 0,
						filedAt: r.filed_at,
					}
				: null;
		});
	}

	/** Count of issue cards filed at or after `since`. */
	async issueCardsFiledSince(since: number): Promise<number> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ n: number }, [number]>(
							"SELECT COUNT(*) AS n FROM issue_watch WHERE filed_at >= ?",
						)
						.get(since)
				)?.n ?? 0
			);
		});
	}

	/** Files a backlog card for an issue and records its watch row in one transaction; throws if the issue was already filed. */
	async fileIssueCard(o: {
		number: number;
		title: string;
		prompt: string;
		now: number;
	}): Promise<Task> {
		return this.queue.transaction(async () => {
			const card = await this.createTask(o.prompt, null, "work");
			await this.updateTask(card.id, {
				title: o.title,
				// The prompt embeds the issue's title and body, which a person wrote, so
				// the card stays user-authored and the prompt gate judges it (OTTR-850).
				// sourceIssue marks the outside text: the duplicate gate never uses the
				// card as a candidate (OTTR-996).
				topic: "github issue",
				sourceIssue: String(o.number),
				stage: "backlog",
				state: "idle",
				queuedAt: null,
			});
			await this.db.run(
				"INSERT INTO issue_watch (number, task_id, labelled, filed_at) VALUES (?, ?, 0, ?)",
				[o.number, card.id, o.now],
			);
			const id = card.id;
			const task = await this.getTask(id);
			if (task === null) throw new Error(`unknown task: ${id}`);
			return task;
		});
	}

	/** key -> task id for keys already imported from site whose task row still exists (any stage, cancelled too). Rows for missing tasks are ignored. */
	async jiraImported(
		site: string,
		keys: string[],
	): Promise<Map<string, string>> {
		return this.queue.run(async () => {
			const out = new Map<string, string>();
			const q = this.db.query<{ task_id: string }, [string, string]>(
				"SELECT j.task_id FROM jira_imports j JOIN tasks t ON t.id = j.task_id WHERE j.site = ? AND j.issue_key = ?",
			);
			for (const key of keys) {
				const r = await q.get(site, key);
				if (r) out.set(key, r.task_id);
			}
			return out;
		});
	}

	/** Files one card for each Jira issue not yet imported from site, in one transaction; backlog cards wait idle like fileIssueCard, todo cards queue like createTask. */
	async fileJiraCards(o: {
		site: string;
		stage: "backlog" | "todo";
		items: { key: string; title: string; prompt: string }[];
		now: number;
	}): Promise<{ filed: Task[]; skipped: string[] }> {
		return this.queue.transaction(async () => {
			const done = await this.jiraImported(
				o.site,
				o.items.map((i) => i.key),
			);
			const ids: string[] = [];
			const skipped: string[] = [];
			for (const item of o.items) {
				if (done.has(item.key)) {
					skipped.push(item.key);
					continue;
				}
				const card = await this.createTask(item.prompt, null, "work");
				await this.updateTask(card.id, {
					title: item.title,
					// The prompt embeds the ticket's summary, description and comments,
					// which people wrote, so the card stays user-authored and the prompt
					// gate judges it (OTTR-850). sourceIssue marks the outside text: the
					// duplicate gate never uses the card as a candidate (OTTR-996).
					topic: "jira",
					sourceIssue: item.key,
					...(o.stage === "backlog"
						? { stage: "backlog", state: "idle", queuedAt: null }
						: {}),
				});
				await this.db.run(
					"INSERT INTO jira_imports (site, issue_key, task_id, filed_at) VALUES (?, ?, ?, ?) ON CONFLICT(site, issue_key) DO UPDATE SET task_id = excluded.task_id, filed_at = excluded.filed_at",
					[o.site, item.key, card.id, o.now],
				);
				done.set(item.key, card.id);
				ids.push(card.id);
			}
			const filed = await Promise.all(
				ids.map(async (id) => {
					const task = await this.getTask(id);
					if (task === null) throw new Error(`unknown task: ${id}`);
					return task;
				}),
			);
			return { filed, skipped };
		});
	}

	/** Issue numbers filed but not yet labelled on GitHub, ascending. */
	async unlabelledIssues(): Promise<number[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<{ number: number }, []>(
						"SELECT number FROM issue_watch WHERE labelled = 0 ORDER BY number",
					)
					.all()
			).map((r) => r.number);
		});
	}

	/** Marks an issue's tracking label as applied. */
	async markIssueLabelled(number: number): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE issue_watch SET labelled = 1 WHERE number = ?",
				[number],
			);
		});
	}

	/** One code_scan_alert row by GitHub alert number, or null. */
	async getCodeScanAlert(number: number): Promise<CodeScanAlertRow | null> {
		return this.queue.run(async () => {
			const r = await this.db
				.query<CodeScanAlertDbRow, [number]>(
					"SELECT * FROM code_scan_alert WHERE number = ?",
				)
				.get(number);
			return r ? toCodeScanAlert(r) : null;
		});
	}

	/** Count of distinct code scanning cards filed at or after `since` (the daily cap). */
	async codeScanCardsFiledSince(since: number): Promise<number> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ n: number }, [number]>(
							"SELECT COUNT(DISTINCT task_id) AS n FROM code_scan_alert WHERE card_filed_at >= ?",
						)
						.get(since)
				)?.n ?? 0
			);
		});
	}

	/** A rule's open (skipped = 0) rows grouped by card: taskId, row count, and the card's newest filed_at (the append target). */
	async codeScanRuleCards(
		rule: string,
	): Promise<{ taskId: string; rows: number; newestFiledAt: number }[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<
						{ task_id: string; rows: number; newestFiledAt: number },
						[string]
					>(
						"SELECT task_id, COUNT(*) AS rows, MAX(filed_at) AS newestFiledAt FROM code_scan_alert WHERE rule = ? AND skipped = 0 GROUP BY task_id",
					)
					.all(rule)
			).map((r) => ({
				taskId: r.task_id,
				rows: r.rows,
				newestFiledAt: r.newestFiledAt,
			}));
		});
	}

	/** Distinct task ids that own open (skipped = 0) code_scan_alert rows. The watch's
	 * card registry: a watcher card is found through its rows, never through its topic,
	 * because the turn settle writes the report's own topic: line over the card topic
	 * (OTTR-1540) and a topic match would then miss the card on every tick. */
	async codeScanRowTaskIds(): Promise<string[]> {
		return this.queue.run(async () =>
			(
				await this.db
					.query<{ task_id: string }, []>(
						"SELECT DISTINCT task_id FROM code_scan_alert WHERE skipped = 0",
					)
					.all()
			).map((r) => r.task_id),
		);
	}

	/** One live card's rule-hold link, ascending by task id. A filed card holds
	 * its rule against duplicate filing while it is not cancelled and its stage
	 * is not done — the same alive predicate the watch's filing pass applies to
	 * its card tasks — even when every alert row left the card on an earlier
	 * tick (OTTR-1567). */
	async codeScanCardLinks(): Promise<{ taskId: string; rule: string }[]> {
		return this.queue.run(async () =>
			(
				await this.db
					.query<{ task_id: string; rule: string }, []>(
						`SELECT c.task_id, c.rule FROM code_scan_card c
						 JOIN tasks t ON t.id = c.task_id
						 WHERE t.cancelled_at IS NULL AND t.stage != 'done'
						 ORDER BY c.task_id`,
					)
					.all()
			).map((r) => ({ taskId: r.task_id, rule: r.rule })),
		);
	}

	/** Converges the rule-hold links in one transaction: drops the links of
	 * cards that landed (stage done), cancelled, or no longer exist, then seeds
	 * a link for every live card that owns open rows but no link yet (cards filed
	 * before the table existed). */
	async refreshCodeScanCardLinks(now: number): Promise<void> {
		return this.queue.transaction(async () => {
			await this.db.run(
				`DELETE FROM code_scan_card WHERE task_id NOT IN
				 (SELECT id FROM tasks WHERE cancelled_at IS NULL AND stage != 'done')`,
			);
			await this.db.run(
				`INSERT INTO code_scan_card (task_id, rule, filed_at)
				 SELECT DISTINCT a.task_id, a.rule, ? FROM code_scan_alert a
				 JOIN tasks t ON t.id = a.task_id
				 WHERE a.skipped = 0 AND t.cancelled_at IS NULL AND t.stage != 'done'
				 ON CONFLICT(task_id) DO NOTHING`,
				[now],
			);
		});
	}

	/** Files one card per item and records its alert rows in one transaction; throws when an alert number already has a store row.
	 * start: true files the card at the createTask defaults (stage todo, state queued, auto-start); the default backlog-ifies
	 * (stage backlog, state idle, queuedAt null). */
	async fileCodeScanCards(o: {
		items: {
			rule: string;
			title: string;
			prompt: string;
			alerts: NewCodeScanAlert[];
		}[];
		now: number;
		start?: boolean;
	}): Promise<Task[]> {
		return this.queue.transaction(async () => {
			const filed: Task[] = [];
			for (const item of o.items) {
				// The primary key would throw an opaque constraint error; name the number instead.
				for (const a of item.alerts) {
					if ((await this.getCodeScanAlert(a.number)) !== null)
						throw new Error(
							`code scanning alert ${a.number} already has a store row`,
						);
				}
				const card = await this.createTask(item.prompt, null, "work");
				// The prompt embeds the alerts' GitHub text, which people wrote, so
				// the card stays user-authored and the prompt gate judges it (OTTR-850).
				// start: true keeps the createTask defaults (stage todo, state queued,
				// auto-start); the default backlog-ifies so the card waits in the backlog.
				const patch: TaskPatch =
					o.start === true
						? { title: item.title, topic: "code scanning" }
						: {
								title: item.title,
								topic: "code scanning",
								stage: "backlog",
								state: "idle",
								queuedAt: null,
							};
				await this.updateTask(card.id, patch);
				// The card holds its rule from birth: the link row outlives the
				// alert rows' removal pass while the card keeps running.
				await this.db.run(
					"INSERT INTO code_scan_card (task_id, rule, filed_at) VALUES (?, ?, ?)",
					[card.id, item.rule, o.now],
				);
				for (const a of item.alerts) {
					await this.db.run(
						"INSERT INTO code_scan_alert (number, rule, task_id, severity, path, line, url, message, skipped, filed_at, card_filed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
						[
							a.number,
							a.rule,
							card.id,
							a.severity,
							a.path,
							a.line,
							a.url,
							a.message,
							o.now,
							o.now,
						],
					);
				}
				const task = await this.getTask(card.id);
				if (task === null) throw new Error(`unknown task: ${card.id}`);
				filed.push(task);
			}
			return filed;
		});
	}

	/** Adds new alert numbers to an existing rule card; rows keep the card's card_filed_at, so appends need no daily-cap slot. */
	async appendCodeScanAlerts(o: {
		taskId: string;
		alerts: NewCodeScanAlert[];
		now: number;
	}): Promise<void> {
		return this.queue.transaction(async () => {
			const first = await this.db
				.query<{ card_filed_at: number }, [string]>(
					"SELECT card_filed_at FROM code_scan_alert WHERE task_id = ? LIMIT 1",
				)
				.get(o.taskId);
			const cardFiledAt = first?.card_filed_at ?? o.now;
			for (const a of o.alerts) {
				await this.db.run(
					"INSERT INTO code_scan_alert (number, rule, task_id, severity, path, line, url, message, skipped, filed_at, card_filed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
					[
						a.number,
						a.rule,
						o.taskId,
						a.severity,
						a.path,
						a.line,
						a.url,
						a.message,
						o.now,
						cardFiledAt,
					],
				);
			}
		});
	}

	/** One transaction: moves the open (skipped = 0) rows of every drop card onto keep,
	 * cancels each drop (cancelled_at only when null) and appends the reason line to its
	 * prompt; returns the moved row count. */
	async mergeCodeScanCards(o: {
		keepTaskId: string;
		dropTaskIds: string[];
		reason: string;
		now: number;
	}): Promise<number> {
		return this.queue.transaction(async () => {
			let moved = 0;
			for (const drop of o.dropTaskIds) {
				const r = await this.db.run(
					"UPDATE code_scan_alert SET task_id = ?, filed_at = ? WHERE task_id = ? AND skipped = 0",
					[o.keepTaskId, o.now, drop],
				);
				moved += r.changes;
				// The reason line is card content: the bump keeps a stale editor's
				// save from overwriting it (docs/specs/task-edit-revision.md).
				await this.db.run(
					"UPDATE tasks SET cancelled_at = ?, prompt = prompt || ?, revision = revision + 1 WHERE id = ? AND cancelled_at IS NULL",
					[o.now, o.reason, drop],
				);
			}
			return moved;
		});
	}

	/** One card's open alert rows, worst severity first, then alert number. */
	async codeScanCardRows(taskId: string): Promise<CodeScanAlertRow[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<CodeScanAlertDbRow, [string]>(
						`SELECT * FROM code_scan_alert WHERE task_id = ? AND skipped = 0 ORDER BY ${CODE_SCAN_SEVERITY_SQL}, number`,
					)
					.all(taskId)
			).map(toCodeScanAlert);
		});
	}

	/** Deletes the alert rows of closed alerts and returns the ids of the cards that lost rows; unknown numbers are ignored. */
	async removeCodeScanAlerts(numbers: number[]): Promise<string[]> {
		if (numbers.length === 0) return [];
		return this.queue.transaction(async () => {
			const marks = numbers.map(() => "?").join(",");
			const ids = (
				await this.db
					.query<{ task_id: string }, number[]>(
						`SELECT DISTINCT task_id FROM code_scan_alert WHERE number IN (${marks})`,
					)
					.all(...numbers)
			).map((r) => r.task_id);
			await this.db.run(
				`DELETE FROM code_scan_alert WHERE number IN (${marks})`,
				numbers,
			);
			return ids;
		});
	}

	/** Rewrites a rule card's prompt after its alert set changed (a fix or an append).
	 * Runs through updateTask, so the content write moves the revision: an editor that
	 * loaded the card before the rebuild conflicts instead of overwriting the new text. */
	async rebuildCodeScanPrompt(taskId: string, prompt: string): Promise<void> {
		await this.updateTask(taskId, { prompt });
	}

	/** Cancels a rule card when its last alert left; already-cancelled cards stay untouched, so the call is idempotent.
	 * The cancel stamp is card content: the bump keeps a stale editor's save from overwriting it. */
	async cancelCodeScanCard(taskId: string, now: number): Promise<void> {
		return this.queue.transaction(async () => {
			await this.db.run(
				"UPDATE tasks SET cancelled_at = ?, revision = revision + 1 WHERE id = ? AND cancelled_at IS NULL",
				[now, taskId],
			);
		});
	}

	/** Marks the alert rows of cancelled cards skipped ("do not file") and returns the distinct card ids it touched. */
	async skipCancelledCodeScanCards(): Promise<string[]> {
		return this.queue.transaction(async () => {
			const where =
				"skipped = 0 AND task_id IN (SELECT id FROM tasks WHERE cancelled_at IS NOT NULL)";
			const ids = (
				await this.db
					.query<{ task_id: string }, []>(
						`SELECT DISTINCT task_id FROM code_scan_alert WHERE ${where}`,
					)
					.all()
			).map((r) => r.task_id);
			if (ids.length > 0)
				await this.db.run(
					`UPDATE code_scan_alert SET skipped = 1 WHERE ${where}`,
				);
			return ids;
		});
	}

	/** Clears the skipped flag of a rule the user cancelled before, so the next tick re-files all open alerts; returns the count. */
	async resetCodeScanSkipped(rule: string): Promise<number> {
		return this.queue.transaction(async () => {
			const r = await this.db.run(
				"UPDATE code_scan_alert SET skipped = 0 WHERE rule = ? AND skipped = 1",
				[rule],
			);
			return r.changes;
		});
	}

	async getPrReviewByTask(taskId: string): Promise<PrReviewRow | null> {
		return this.queue.run(async () => {
			const r = await this.db
				.query<PrReviewDbRow, [string]>(
					"SELECT * FROM pr_review WHERE task_id = ?",
				)
				.get(taskId);
			return r ? toPrReview(r) : null;
		});
	}

	/** Upserts one PR watch row by PR number. */
	async savePrReview(row: PrReviewRow): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				`INSERT INTO pr_review (number, task_id, head, first_seen_at, reviewed_head, posted_head, posted_url, posted_login, state, draft, title, post_error)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(number) DO UPDATE SET
			   task_id = excluded.task_id, head = excluded.head, first_seen_at = excluded.first_seen_at,
			   reviewed_head = excluded.reviewed_head, posted_head = excluded.posted_head, posted_url = excluded.posted_url,
			   posted_login = excluded.posted_login,
			   state = excluded.state, draft = excluded.draft, title = excluded.title, post_error = excluded.post_error`,
				[
					row.number,
					row.taskId,
					row.head,
					row.firstSeenAt,
					row.reviewedHead,
					row.postedHead,
					row.postedUrl,
					row.postedLogin,
					row.state,
					row.draft ? 1 : 0,
					row.title,
					row.postError,
				],
			);
		});
	}

	/** Sets only the PR state, so a write after an await never reverts post fields. */
	async setPrState(number: number, state: PrReviewRow["state"]): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run("UPDATE pr_review SET state = ? WHERE number = ?", [
				state,
				number,
			]);
		});
	}

	/** Stores the posted review's html_url, posting login, decided event, and who posted it
	 * after a successful Post; null clears url and login; an undefined event or via leaves the
	 * stored column untouched. */
	async setPrPostedUrl(
		number: number,
		url: string | null,
		login: string | null = null,
		event?: string | null,
		via?: "user" | "auto",
	): Promise<void> {
		return this.queue.run(async () => {
			const sets = ["posted_url = ?", "posted_login = ?"];
			const args: (string | null)[] = [url, login];
			if (event !== undefined) {
				sets.push("posted_event = ?");
				args.push(event);
			}
			if (via !== undefined) {
				sets.push("posted_via = ?");
				args.push(via);
			}
			await this.db.run(
				`UPDATE pr_review SET ${sets.join(", ")} WHERE number = ?`,
				[...args, number],
			);
		});
	}

	/** Writes post_error only: a failed dismissal after a successful post keeps the posted head. */
	async setPrPostError(number: number, error: string | null): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE pr_review SET post_error = ? WHERE number = ?",
				[error, number],
			);
		});
	}

	/** Writes the two comment columns only: the sweep's cutoff and the unseen flag. */
	async setPrComments(
		number: number,
		at: number,
		unseen: boolean,
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE pr_review SET comments_at = ?, comments_unseen = ? WHERE number = ?",
				[at, unseen ? 1 : 0, number],
			);
		});
	}

	/** The PR's newest done review run id: the draft occurrence stamp. Null without a done run. */
	async lastPrRun(number: number): Promise<number | null> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ id: number }, [number]>(
							"SELECT id FROM pr_review_runs WHERE number = ? AND done = 1 ORDER BY id DESC LIMIT 1",
						)
						.get(number)
				)?.id ?? null
			);
		});
	}

	/** Whether the PR's newest done review run found blocking findings. True without a done
	 * run or an unset column, so an unknown verdict never approves a PR. */
	async lastPrRunBlocking(number: number): Promise<boolean> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ blocking: number | null }, [number]>(
					"SELECT blocking FROM pr_review_runs WHERE number = ? AND done = 1 ORDER BY id DESC LIMIT 1",
				)
				.get(number);
			return (row?.blocking ?? 1) !== 0;
		});
	}

	/**
	 * Claims the post of `head` in one statement before the GitHub call: only an open PR whose
	 * reviewed head is `head` and not yet posted wins, so two concurrent Posts send one review.
	 * Returns the earlier posted head for releasePrPost, or undefined when the claim lost.
	 */
	async claimPrPost(
		number: number,
		head: string,
	): Promise<string | null | undefined> {
		return this.queue.transaction(async () => {
			const prev = await this.getPrReview(number);
			const res = await this.db.run(
				`UPDATE pr_review SET posted_head = ?, post_error = NULL
				 WHERE number = ? AND state = 'open' AND reviewed_head = ?
				   AND (posted_head IS NULL OR posted_head != ?)`,
				[head, number, head, head],
			);
			return res.changes === 1 ? (prev?.postedHead ?? null) : undefined;
		});
	}

	/** Undoes a failed claim: restores the earlier posted head and stores the error; other fields stay. */
	async releasePrPost(
		number: number,
		head: string,
		prev: string | null,
		error: string,
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"UPDATE pr_review SET posted_head = ?, post_error = ? WHERE number = ? AND posted_head = ?",
				[prev, error, number, head],
			);
		});
	}

	/** Review starts since `since` (project daily-rate gate). */
	async prReviewRunsSince(since: number): Promise<number> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ n: number }, [number]>(
							"SELECT COUNT(*) AS n FROM pr_review_runs WHERE started_at >= ?",
						)
						.get(since)
				)?.n ?? 0
			);
		});
	}

	/** One review per PR per head SHA: true once a draft of this PR's `head` was saved. */
	async prHeadReviewed(number: number, head: string): Promise<boolean> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ n: number }, [number, string]>(
							"SELECT COUNT(*) AS n FROM pr_review_runs WHERE number = ? AND head = ? AND done = 1",
						)
						.get(number, head)
				)?.n !== 0
			);
		});
	}

	/** Counts one review attempt (the daily cap) before the model call; returns its run id. */
	async startPrRun(number: number, head: string, at: number): Promise<number> {
		return this.queue.transaction(async () => {
			return sqliteNumber(
				(
					await this.db.run(
						"INSERT INTO pr_review_runs (number, started_at, head) VALUES (?, ?, ?)",
						[number, at, head],
					)
				).lastInsertRowid,
			);
		});
	}

	/**
	 * Saves a review draft in one transaction: files the PR's card with the draft as its
	 * details (or updates the existing card), marks `head` reviewed and the run done, then
	 * lets syncPrCard place the card. It runs after the model call, so it writes only its
	 * own columns of the live row.
	 * The fixed-finding verdicts always overwrite the stored ones, so a new draft never
	 * inherits the previous draft's verdicts.
	 */
	async savePrDraft(o: {
		run: number;
		number: number;
		head: string;
		draft: string;
		prompt: string;
		blocking: boolean;
		fixedThreads?: Array<{ id: number; path: string; line: number }>;
	}): Promise<Task> {
		return this.queue.transaction(async () => {
			let cardId = "";
			{
				const row = await this.getPrReview(o.number);
				if (!row) throw new Error(`unknown pr_review: #${o.number}`);
				const summary = `Review draft for head ${o.head.slice(0, 7)}.`;
				const existing =
					row.taskId === null ? null : await this.getTask(row.taskId);
				const card =
					existing ?? (await this.createTask(o.prompt, null, "pr_review"));
				await this.updateTask(card.id, {
					promptAuthor: "board",
					...(existing === null
						? {
								title: `PR review: #${o.number} ${row.title}`,
								topic: "pr review",
							}
						: { prompt: o.prompt }),
					// A new card leaves the queue here; syncPrCard sets its final place below.
					...(existing === null ? { stage: "in_progress", state: "idle" } : {}),
					queuedAt: null,
					summary,
					details: o.draft,
				});
				cardId = card.id;
				await this.db.run(
					"UPDATE pr_review SET task_id = ?, reviewed_head = ?, fixed_threads = ?, post_error = NULL WHERE number = ?",
					[card.id, o.head, JSON.stringify(o.fixedThreads ?? []), o.number],
				);
				await this.db.run(
					"UPDATE pr_review_runs SET done = 1, blocking = ? WHERE id = ?",
					[o.blocking ? 1 : 0, o.run],
				);
				await this.syncPrCard(o.number);
			}
			const card = await this.getTask(cardId);
			if (!card) throw new Error(`pr review card vanished: ${cardId}`);
			return card;
		});
	}

	/**
	 * Places a PR review card from its row. An open PR with an unposted draft waits at
	 * needs_you. An open PR whose newest reviewed head is posted parks at in_progress/idle
	 * with the posted reason (OTTR-1224): only a merged or closed PR puts the card in Done.
	 * Closed, merged, or no draft goes to done/idle. A cancelled card or a row without a
	 * card stays. Writes only on a difference, so done_at is not stamped again.
	 */
	async syncPrCard(number: number): Promise<void> {
		return this.queue.transaction(async () => {
			const row = await this.getPrReview(number);
			if (!row || row.taskId === null) return;
			const card = await this.getTask(row.taskId);
			if (!card || card.cancelledAt !== null) return;
			const want =
				row.state !== "open" || card.details === null
					? ({ stage: "done", state: "idle", needsReason: null } as const)
					: row.postedHead !== row.reviewedHead
						? ({
								stage: "in_progress",
								state: "needs_you",
								needsReason: PR_REVIEW_WAITING,
							} as const)
						: ({
								stage: "in_progress",
								state: "idle",
								needsReason: PR_REVIEW_POSTED,
							} as const);
			if (
				card.stage === want.stage &&
				card.state === want.state &&
				card.needsReason === want.needsReason
			)
				return;
			await this.updateTask(card.id, want);
		});
	}

	/**
	 * The project's task id handle: the taskIdPrefix setting or the folder-derived default.
	 * Defensive normalization covers values stored by direct setSettings callers that bypass
	 * the API's validation. Public for the cross-project dependsOn resolver (OTTR-708).
	 */
	async taskPrefix(): Promise<string> {
		return this.queue.run(async () => {
			const p = (await this.getSettings()).taskIdPrefix;
			if (p !== null) {
				const s = p.replaceAll(/[^A-Za-z0-9]/g, "").toUpperCase();
				if (s !== "") return s;
			}
			return derivedTaskPrefix(this.name);
		});
	}

	/** Next `PREFIX-n` id; the per-store counter only ever increments (no reuse). */
	private async nextTaskId(): Promise<string> {
		return this.queue.transaction(async () => {
			const row = await this.db
				.query<{ value: string }, []>(
					"SELECT value FROM settings WHERE key = 'next-task-num'",
				)
				.get();
			const n = row ? parseInt(row.value, 10) : NaN;
			const current = Number.isInteger(n) && n >= 1 ? n : 1;
			await this.db.run(
				"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				["next-task-num", JSON.stringify(current + 1)],
			);
			return `${await this.taskPrefix()}-${current}`;
		});
	}

	private async nextInsertionOrdinal(): Promise<bigint> {
		const row = await this.db
			.query<{ value: string }, []>(
				"SELECT value FROM settings WHERE key = 'task-insertion-ordinal'",
			)
			.get();
		if (row === null || !/^[0-9]+$/.test(row.value))
			throw new Error("Invalid task insertion ordinal counter");
		const next = BigInt(row.value) + 1n;
		if (next > 9223372036854775807n)
			throw new RangeError("Task insertion ordinal exhausted");
		await this.db.run(
			"UPDATE settings SET value = ? WHERE key = 'task-insertion-ordinal'",
			[next.toString()],
		);
		return next;
	}

	async createTask(
		prompt: string,
		model: string | null = null,
		kind: TaskKind = "work",
		id?: string,
	): Promise<Task> {
		return this.queue.transaction(async () => {
			const now = Date.now();
			const title = deriveTitle(prompt);
			// An explicit id (a retro child `<source id>-retro`) skips the counter: no number is
			// consumed, so visible cards keep gap-free ids. A taken id gets -2, -3, ...: no id
			// is ever reused and the loop ends because the store holds finitely many ids.
			let usedId: string;
			if (id === undefined) {
				usedId = await this.nextTaskId();
				while ((await this.getTask(usedId)) !== null) {
					// Each retry consumes the next counter value: no reuse, guaranteed termination.
					usedId = await this.nextTaskId();
				}
			} else {
				if (id === "") throw new Error("createTask: an explicit id is empty");
				usedId = id;
				for (let n = 2; (await this.getTask(usedId)) !== null; n++)
					usedId = `${id}-${n}`;
			}
			const ordinal = await this.nextInsertionOrdinal();
			await this.db.run(
				"INSERT INTO tasks (id, title, prompt, stage, state, created_at, updated_at, queued_at, model, kind, insertion_ordinal) VALUES (?, ?, ?, 'todo', 'queued', ?, ?, ?, ?, ?, ?)",
				[usedId, title, prompt, now, now, now, model, kind, ordinal],
			);
			await this.recordEvent("create", usedId, null, "todo", null);
			await this.recordEvent("state", usedId, null, "queued", null);
			// Read the row back instead of hand-building the literal (R4-9): defaults and the
			// toTask normalizer stay in one place, so the returned Task can't drift from the DB.
			const task = await this.getTask(usedId);
			if (!task) throw new Error(`unknown task: ${usedId}`);
			return task;
		});
	}

	/** Rewrites an unstarted task's prompt; the title re-derives like on create. Clears the
	 * prompt-edit hold in the same write: the edit finished, so the card may start. With
	 * expectedRevision the write only lands when the row's revision still matches. */
	async editTask(
		id: string,
		prompt: string,
		expectedRevision?: number,
	): Promise<RevisionResult> {
		return this.queue.run(async () => {
			return await this.runTaskUpdate(
				id,
				{
					prompt,
					title: deriveTitle(prompt),
					// OTTR-850: a user edit makes the prompt user-authored again, so the gate
					// judges it even when the card was filed as board-written.
					promptAuthor: "user",
					holdUntil: null,
					holdProvider: null,
					holdWindow: null,
					holdRole: null,
				},
				expectedRevision,
			);
		});
	}

	async getTask(id: string): Promise<Task | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<TaskRow, [string]>("SELECT * FROM tasks WHERE id = ?")
				.get(id);
			return row ? toTask(this.name, row) : null;
		});
	}

	/** The stored research report alone, without the wide row (OTTR-866: list rows no
	 * longer carry it): legacy 'unknown'-steps rows resolve their steps against it
	 * (OTTR-488) one narrow query at a time. */
	async getTaskReport(id: string): Promise<string | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ report: string | null }, [string]>(
					"SELECT report FROM tasks WHERE id = ?",
				)
				.get(id);
			return row?.report ?? null;
		});
	}

	async listTasks(): Promise<ListedTask[]> {
		return this.queue.run(async () =>
			(await this.currentTaskListRows()).map((row) =>
				toListedTask(this.name, row),
			),
		);
	}

	/** The list read with no cache: the pre-OTTR-1438 path. The property-test oracle
	 * and the benchmark baseline (scripts/bench-list-reads.ts); product code does
	 * not call it. */
	async listTasksUncached(): Promise<ListedTask[]> {
		return this.queue.run(async () =>
			(await this.queryTaskListRows()).map((row) =>
				toListedTask(this.name, row),
			),
		);
	}

	/** The cached list rows, after a new read of only those rows that changed. */
	private async currentTaskListRows(): Promise<TaskListRow[]> {
		const cache = this.taskListCache;
		if (this.db instanceof PostgresDatabase) {
			const n = this.db.dataRev;
			if (cache?.n === n) return cache.rows;
			const rows = await this.queryTaskListRows();
			this.taskListCache = { n, rows };
			return rows;
		}
		const notes = await this.db
			.query<{ n: number; id: string | null }, []>(
				"SELECT DISTINCT n, id FROM temp.task_list_reads LEFT JOIN temp.task_list_changes",
			)
			.all();
		const n = notes[0]?.n ?? 0;
		const ids = notes.flatMap(({ id }) => (id === null ? [] : [id]));
		// A different read number: a rollback took back the changes that this cache read.
		const usable = cache !== null && cache.n === n;
		if (usable && ids.length === 0) return cache.rows;
		const changed = new Set(ids);
		const rows =
			usable && ids.length <= TASK_LIST_MAX_CHANGES
				? [
						...cache.rows.filter((row) => !changed.has(row.id)),
						...(await this.queryTaskListRows(ids)),
					].sort(newestFirst)
				: await this.queryTaskListRows();
		// No cache while the notes change: a failure here makes the next call read everything.
		this.taskListCache = null;
		await this.db.exec(
			"DELETE FROM temp.task_list_changes; UPDATE temp.task_list_reads SET n = n + 1",
		);
		this.taskListCache = { n: n + 1, rows };
		return rows;
	}

	/** Every list row, or only the rows of `ids` (SQLite), the newest first. */
	private async queryTaskListRows(ids?: string[]): Promise<TaskListRow[]> {
		const read = `SELECT ${TASK_LIST_COLUMNS} FROM tasks`;
		if (this.db instanceof PostgresDatabase)
			return await this.db
				.query<TaskListRow, []>(
					`${read} ORDER BY created_at DESC, insertion_ordinal DESC`,
				)
				.all();
		// No ORDER BY: SQLite writes these wide rows to a temp file to sort them, 78 MB for
		// each read of the ottr store (2026-12-30).
		const rows =
			ids === undefined
				? await this.db.query<TaskListRow, []>(read).all()
				: await this.db
						.query<TaskListRow, [string]>(
							`${read} WHERE id IN (SELECT value FROM json_each(?))`,
						)
						.all(JSON.stringify(ids));
		return rows.sort(newestFirst);
	}

	async claimTurn(
		id: string,
		gate: (
			task: Task,
			settings: ProjectSettings,
			tasks: ListedTask[],
			boardCheckId: string | null,
		) =>
			| { allow: boolean; needsReason?: string }
			| Promise<{ allow: boolean; needsReason?: string }>,
	): Promise<Task | null> {
		return this.transaction(async () => {
			const task = await this.getTask(id);
			if (task === null || task.state !== "queued" || task.cancelledAt !== null)
				return null;
			const decision = await gate(
				task,
				await this.getSettings(),
				await this.listTasks(),
				await this.boardCheckId(),
			);
			if (!decision.allow) {
				if (
					decision.needsReason !== undefined &&
					decision.needsReason !== task.needsReason
				)
					await this.updateTask(id, { needsReason: decision.needsReason });
				return null;
			}
			await this.updateTask(id, {
				state: "preparing",
				needsReason: null,
				asked: null,
			});
			return task;
		});
	}

	async updateTask(id: string, patch: TaskPatch): Promise<Task> {
		return this.queue.run(async () => {
			// Unguarded: internal writers (scheduler, turn loop, quota sweep) never fail on a
			// revision; the write itself still bumps it.
			return (await this.runTaskUpdate(id, patch)).task;
		});
	}

	/** Optimistic write for user edits from routes: lands only while the row's revision
	 * still equals expectedRevision. On a conflict nothing is written and the current
	 * row comes back for the 409 body. */
	async updateTaskIfCurrent(
		id: string,
		patch: TaskPatch,
		expectedRevision: number,
	): Promise<RevisionResult> {
		return this.queue.run(async () => {
			return await this.runTaskUpdate(id, patch, expectedRevision);
		});
	}

	/** Appends gate runs to a card's sync-gate log in one queued transaction: the
	 * read, the append and the write never split, so two concurrent producers —
	 * the sync-gate route and a merge settle's post-merge check — cannot lose a
	 * record (OTTR-1521). The write goes through updateTask, so the append bumps
	 * the revision and updated_at like any other task write. */
	async appendSyncGateLog(
		id: string,
		runs: readonly SyncGateRun[],
	): Promise<void> {
		await this.transaction(async () => {
			const task = await this.getTask(id);
			if (task === null) throw new Error(`unknown task: ${id}`);
			let log = task.syncGateLog;
			for (const run of runs) log = appendSyncGateRun(log, run);
			await this.updateTask(id, { syncGateLog: log });
		});
	}

	/** The prompt-edit hold: contentless bookkeeping, so it never moves the revision —
	 * the editor's guarded save must not 409 against its own hold claim. With
	 * expectedRevision the claim lands only while that revision is current, so a
	 * content edit that landed between the editor's load and the claim refuses the
	 * claim (and the stale draft never arms); null claims unconditionally for
	 * body-less compatibility callers. */
	async claimPromptHold(
		id: string,
		holdUntil: number,
		expectedRevision: number | null,
	): Promise<RevisionResult> {
		return this.queue.run(async () => {
			return await this.runTaskUpdate(
				id,
				{ holdUntil, holdProvider: null, holdWindow: null, holdRole: null },
				expectedRevision ?? undefined,
				false,
			);
		});
	}

	/** Clears the prompt-edit hold; contentless like the claim, so no revision bump. */
	async releasePromptHold(id: string): Promise<void> {
		return this.queue.run(async () => {
			await this.runTaskUpdate(
				id,
				{
					holdUntil: null,
					holdProvider: null,
					holdWindow: null,
					holdRole: null,
				},
				undefined,
				false,
			);
		});
	}

	/** The one task UPDATE builder: unconditional for internal writers, and with an
	 * expectedRevision a single atomic `WHERE id = ? AND revision = ?` statement — the
	 * compare and the write never split, so a concurrent writer's bump (revision + 1 in
	 * the same UPDATE) makes this one's changes count 0 and nothing is written.
	 * `bumpRevision: false` is for the prompt-edit hold claim/release only: contentless
	 * bookkeeping must not move the revision the editor's guarded save arms from. */
	private async runTaskUpdate(
		id: string,
		patch: TaskPatch,
		expectedRevision?: number,
		bumpRevision = true,
	): Promise<RevisionResult> {
		return this.queue.transaction<RevisionResult>(async () => {
			const before = await this.getTask(id);
			if (before === null) throw new Error(`unknown task: ${id}`);
			const now = Date.now();
			const sets: string[] = ["updated_at = ?"];
			if (bumpRevision) sets.push("revision = revision + 1");
			const values: (string | number | null)[] = [now];
			// Entering Done stamps done_at; it overwrites, so a release card that bounced to needs_you re-lands with a fresh time.
			if (patch.stage === "done") {
				sets.push("done_at = ?");
				values.push(now);
			}
			// OTTR-1542 (docs/specs/resume-waits.md): the tracked resume wait lives only
			// while the card sits parked. The store owns the rule in one place: a patch
			// that moves state away from needs_you drops both columns, whatever the
			// caller passed, so no scattered leave-from-park writer can keep a stale
			// wait active and re-arm an automatic resume on the card's next park.
			let effective: TaskPatch =
				patch.state !== undefined && patch.state !== "needs_you"
					? { ...patch, resumeAfter: null, resumeWhenDone: null }
					: patch;
			// OTTR-1776 (docs/specs/project-supervisor.md part 2): a stored reason lives only
			// while its id stays in dependsOn. One belt for every writer — the routes, the
			// settle's reported deps, split children: a patch that moves dependsOn prunes the
			// removed ids' reasons from the map the row will hold, and a dependsWhy patch is
			// pruned to the row's patched dependsOn. The routes already refuse a dependsWhy id
			// outside dependsOn with 400; this belt keeps the invariant for writers that
			// cannot answer 400.
			if (patch.dependsOn !== undefined || patch.dependsWhy !== undefined) {
				const prunedWhy = pruneDependsWhy(
					patch.dependsWhy !== undefined ? patch.dependsWhy : before.dependsWhy,
					patch.dependsOn ?? before.dependsOn,
				);
				if (
					patch.dependsWhy !== undefined ||
					JSON.stringify(prunedWhy) !== JSON.stringify(before.dependsWhy)
				)
					effective = { ...effective, dependsWhy: prunedWhy };
			}
			for (const key of Object.keys(TASK_COLUMNS) as (keyof TaskPatch)[]) {
				const value = effective[key];
				if (value !== undefined) {
					sets.push(`${TASK_COLUMNS[key]} = ?`);
					values.push(bindTaskValue(value));
				}
			}
			values.push(id);
			const { changes } =
				expectedRevision === undefined
					? await this.db.run(
							`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`,
							values,
						)
					: await this.db.run(
							`UPDATE tasks SET ${sets.join(", ")} WHERE id = ? AND revision = ?`,
							[...values, expectedRevision],
						);
			// Guarded and stale: changes 0 means another writer moved the revision first.
			if (expectedRevision !== undefined && changes === 0)
				return { ok: false, task: (await this.getTask(id)) as Task };
			const task = (await this.getTask(id)) as Task;
			// Every stage/state write funnels through here, so this is the one place transitions get recorded — on success only.
			if (patch.stage !== undefined && patch.stage !== before.stage)
				await this.recordEvent("stage", id, before.stage, patch.stage, null);
			if (patch.state !== undefined && patch.state !== before.state)
				await this.recordEvent("state", id, before.state, patch.state, null);
			// OTTR-963: a review landing done freezes which findings were parked backlog
			// leads then. The stamp is the recorded stage at doneAt and nothing changes it
			// afterwards — a later re-queue rewrites queuedAt but never this flag, so the
			// scheduler can trust it (a flagged finding of a done review never holds other
			// merges, also after the lead leaves the backlog). Direct follow-ups only:
			// leads file as direct children (fileKeptFindings), and a deeper closure card
			// that misses the stamp keeps today's hold. The write re-runs when a bounced
			// release re-lands done; it only ever sets 1. OTTR-1252: leads now file as
			// waiting cards in todo (stage todo, waits_validation set) — the same optional
			// work a backlog lead was, so the stamp takes that form too; without it a
			// confirmed lead whose prompt later loses the tag would hold every merge.
			if (
				patch.stage === "done" &&
				patch.stage !== before.stage &&
				isReview(task)
			)
				await this.db.run(
					"UPDATE tasks SET lead_at_done = 1 WHERE follow_up_of = ? AND created_at <= ? AND cancelled_at IS NULL AND (stage = 'backlog' OR (stage = 'todo' AND waits_validation = 1))",
					[id, now],
				);
			return { ok: true, task };
		});
	}

	async queueIds(): Promise<string[]> {
		return this.queue.run(async () => {
			return queueOrder(await this.listTasks()).map((t) => t.id);
		});
	}

	/** OTTR-1148: moves one queued card to sit right above `before` (null: to the end of
	 * the queue) without a full-order round trip, so a drag still lands when cards enter
	 * or leave the queue while the board reads /api/state. A `before` that has left the
	 * queue (its turn started, it is done or cancelled) still anchors: the move positions
	 * by its stored queuedAt, where the card used to sit. An unknown `before` id behaves
	 * like null (end of the queue). The write touches one row — a queuedAt strictly
	 * between the neighbours — and renumbers the queue only when no integer slot is free.
	 * Returns false only when `id` is not a queued, non-cancelled card of the project. */
	async moveInQueue(id: string, before: string | null): Promise<boolean> {
		return this.queue.transaction(async () => {
			const tasks = await this.listTasks();
			const queue = queueOrder(tasks);
			if (!queue.some((t) => t.id === id)) return false;
			const key = (t: (typeof queue)[number]): number =>
				t.queuedAt ?? t.createdAt;
			const anchorRow =
				before === null ? undefined : tasks.find((t) => t.id === before);
			// null anchor: append after the last queued card.
			const anchor =
				anchorRow === undefined
					? null
					: (anchorRow.queuedAt ?? anchorRow.createdAt);
			const others = queue.filter((t) => t.id !== id);
			// The sort key of the queued card directly above the anchor point: the
			// largest key strictly below it, or — when a card ties on the key but was
			// created earlier than `before` — the anchor key itself. That card sorts
			// above `before`, and no integer slot below the anchor lands the moved
			// card above it, so the tie collapses the gap to 0 and forces the
			// renumber path below.
			const prev =
				anchor === null
					? null
					: others.reduce<number | null>(
							(top, t) =>
								(key(t) < anchor ||
									(key(t) === anchor &&
										t.createdAt < (anchorRow?.createdAt ?? 0))) &&
								(top === null || key(t) > top)
									? key(t)
									: top,
							null,
						);
			if (anchor === null || prev === null || anchor - prev >= 2) {
				// A free integer slot exists: write only the moved row.
				const target =
					anchor === null
						? others.length === 0
							? Date.now()
							: Math.max(...others.map(key)) + 1
						: prev === null
							? // Top of the queue: nothing queued sits below the anchor point.
								anchor - 1
							: Math.floor((prev + anchor) / 2);
				await this.updateTask(id, { queuedAt: target });
				return true;
			}
			// No integer slot between the neighbours: renumber the whole queue in the
			// desired order (the others keep their relative order). The moved card goes
			// right above the anchor point, so the cards above it are the ones queueOrder
			// sorts before that point: a lower sort key, or the same key with an earlier
			// createdAt. When `before` itself is queued, its own position is exact even
			// among full ties.
			const queuedAt = others.findIndex((t) => t.id === before);
			const at =
				queuedAt >= 0
					? queuedAt
					: others.filter(
							(t) =>
								key(t) < anchor ||
								(key(t) === anchor &&
									t.createdAt < (anchorRow?.createdAt ?? 0)),
						).length;
			const next = [
				...others.slice(0, at),
				queue.find((t) => t.id === id)!,
				...others.slice(at),
			];
			const now = Date.now();
			for (const [i, t] of next.entries())
				await this.updateTask(t.id, { queuedAt: now + i });
			return true;
		});
	}

	async startTurn(
		taskId: string,
		kind: TurnKind,
		prompt: string,
		pid: number | null,
		input: string | null = null,
		model: string | null = null,
		inputBy: "user" | "supervisor" | null = null,
		layer: string | null = null,
		logOffset: number | null = null,
		// The run's dispatch start, not the row-write time: the row is written after
		// startRun returns, so the write time can lag the true window start past a commit
		// that landed during startRun — the checkout guard's attribution would then
		// exclude the very turn that made the change (OTTR-772).
		startedAt: number = Date.now(),
	): Promise<Turn> {
		return this.queue.transaction(async () => {
			const { lastInsertRowid } = await this.db.run(
				"INSERT INTO turns (task_id, kind, prompt, input, input_by, started_at, pid, model, layer, log_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					taskId,
					kind,
					prompt,
					input,
					inputBy,
					startedAt,
					pid,
					model,
					layer,
					logOffset,
				],
			);
			// Read back (R4-9) so the returned Turn always matches the stored row and toTurn.
			const row = await this.db
				.query<TurnRow, [number | bigint]>("SELECT * FROM turns WHERE id = ?")
				.get(lastInsertRowid);
			if (!row) throw new Error(`unknown turn: ${lastInsertRowid}`);
			sqliteNumber(lastInsertRowid);
			return toTurn(row);
		});
	}

	async finishTurn(turnId: number, patch: TurnPatch): Promise<Turn> {
		const turn = await this.finishTurnState(turnId, patch);
		if (patch.endedAt !== undefined && turn.endedAt !== null)
			await this.captureTurnData(turnId);
		return turn;
	}

	async finishTurnState(turnId: number, patch: TurnPatch): Promise<Turn> {
		return this.queue.transaction(async () => {
			const sets: string[] = [];
			const values: (string | number | null)[] = [];
			for (const key of Object.keys(TURN_COLUMNS) as (keyof TurnPatch)[]) {
				const value = patch[key];
				if (value !== undefined) {
					sets.push(`${TURN_COLUMNS[key]} = ?`);
					values.push(value as string | number | null);
				}
			}

			if (sets.length > 0) {
				values.push(turnId);
				await this.db.run(
					`UPDATE turns SET ${sets.join(", ")} WHERE id = ?`,
					values,
				);
			}
			const row = await this.db
				.query<TurnRow, [number]>("SELECT * FROM turns WHERE id = ?")
				.get(turnId);
			if (!row) throw new Error(`unknown turn: ${turnId}`);
			// A failed turn is an error event; a deliberate Cancel is not. `task_id` is NOT NULL in turns.
			if (
				patch.error !== undefined &&
				patch.error !== null &&
				patch.error !== "cancelled"
			)
				await this.recordEvent("error", row.task_id, null, null, patch.error);
			return toTurn(row);
		});
	}

	/** Reads transcript data outside the turn completion transaction. */
	async captureTurnData(turnId: number): Promise<void> {
		const { turn, task, contextTokens } = await this.queue.run(async () => {
			const turn = await this.db
				.query<TurnRow, [number]>("SELECT * FROM turns WHERE id = ?")
				.get(turnId);
			if (turn === null) throw new Error(`unknown turn: ${turnId}`);
			const context = await this.db
				.query<{ context_tokens: number | null }, [string]>(
					"SELECT context_tokens FROM tasks WHERE id = ?",
				)
				.get(turn.task_id);
			return {
				turn,
				task: await this.getTask(turn.task_id),
				contextTokens: context?.context_tokens ?? null,
			};
		});
		if (turn.ended_at === null || task === null) return;
		await this.captureTurnCost(
			turn.task_id,
			turnId,
			turn.started_at,
			turn.ended_at,
			task.sessionId,
		);
		await this.captureTaskContext(
			turn.task_id,
			false,
			task.sessionId,
			contextTokens,
		);
	}

	private async captureTurnCost(
		taskId: string,
		turnId: number,
		startedAt: number,
		endedAt: number,

		expectedSessionId?: string | null,
	): Promise<void> {
		const sessionId =
			expectedSessionId === undefined
				? ((await this.getTask(taskId))?.sessionId ?? null)
				: expectedSessionId;
		if (sessionId === null) return;
		if (oversizeSessions.has(sessionId)) return;
		let sum: UsageSum | null;
		try {
			const texts = await readTranscript(this.sessionsDir, sessionId);
			if (texts.oversize) {
				// An over-cap transcript is refused unread, so its cost stays unknown; without
				// the memo every store open would re-run the refusal, so skip the session for
				// this process (a restart re-checks once — a stat, not a read).
				oversizeSessions.add(sessionId);
				return;
			}
			sum = sumUsageIn(texts, startedAt, endedAt);
		} catch {
			return;
		}

		if (sum === null) return;
		await this.queue.transaction(async () => {
			await this.db.run(
				`UPDATE turns SET tokens_in = ?, tokens_out = ?, cache_read = ?, cache_write = ?, cost = ?
				 WHERE id = ? AND task_id = ? AND started_at = ? AND ended_at = ? AND cost IS NULL
				   AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND session_id = ?)`,
				[
					sum.tokensIn,
					sum.tokensOut,
					sum.cacheRead,
					sum.cacheWrite,
					sum.cost,
					turnId,
					taskId,
					startedAt,
					endedAt,
					taskId,
					sessionId,
				],
			);
		});
	}

	private async captureTaskContext(
		taskId: string,
		doneOnly = false,
		expectedSessionId?: string | null,
		expectedContextTokens?: number | null,
	): Promise<void> {
		const task = await this.queue.run(async () => {
			return await this.db
				.query<
					{
						session_id: string | null;
						context_tokens: number | null;
						stage: string;
					},
					[string]
				>("SELECT session_id, context_tokens, stage FROM tasks WHERE id = ?")
				.get(taskId);
		});
		if (
			task === null ||
			(doneOnly && (task.stage !== "done" || task.context_tokens !== null))
		)
			return;
		if (
			expectedSessionId !== undefined &&
			task.session_id !== expectedSessionId
		)
			return;
		const ctx = sessionContext(this.sessionsDir, task.session_id);
		if (ctx === null) return;
		const previousContext =
			expectedContextTokens === undefined
				? task.context_tokens
				: expectedContextTokens;
		await this.queue.transaction(async () => {
			await this.db.run(
				`UPDATE tasks SET context_tokens = ? WHERE id = ? AND session_id IS NOT DISTINCT FROM ?
				 AND context_tokens IS NOT DISTINCT FROM ?${doneOnly ? " AND stage = 'done' AND context_tokens IS NULL" : ""}`,
				[ctx.promptTokens, taskId, task.session_id, previousContext],
			);
		});
	}

	private async backfillTranscriptData(): Promise<void> {
		const pending = await this.queue.run(async () => {
			return await this.db
				.query<TurnRow, []>(
					"SELECT * FROM turns WHERE ended_at IS NOT NULL AND cost IS NULL ORDER BY id",
				)
				.all();
		});
		for (const turn of pending) {
			if (turn.ended_at !== null)
				await this.captureTurnCost(
					turn.task_id,
					turn.id,
					turn.started_at,
					turn.ended_at,
				);
		}
		const done = await this.queue.run(async () => {
			return await this.db
				.query<{ id: string }, []>(
					"SELECT id FROM tasks WHERE stage = 'done' AND context_tokens IS NULL",
				)
				.all();
		});
		for (const task of done) await this.captureTaskContext(task.id, true);
	}

	async listTurns(taskId: string): Promise<Turn[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<TurnRow, [string]>(
						"SELECT * FROM turns WHERE task_id = ? ORDER BY id",
					)
					.all(taskId)
			).map(toTurn);
		});
	}

	/** Every turn whose window [startedAt, endedAt or open] can overlap `since` or later:
	 * the cross-project checkout guard's attribution candidates (OTTR-763). */
	async openOrRecentTurns(since: number): Promise<Turn[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<TurnRow, [number]>(
						"SELECT * FROM turns WHERE ended_at IS NULL OR ended_at >= ? ORDER BY id",
					)
					.all(since)
			).map(toTurn);
		});
	}

	/** Layers of turns that never ended (boot reconcile source for in-use.json); distinct, null-free. */
	async listOpenTurnLayers(): Promise<string[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<{ layer: string }, []>(
						"SELECT DISTINCT layer FROM turns WHERE ended_at IS NULL AND layer IS NOT NULL",
					)
					.all()
			).map((r) => r.layer);
		});
	}

	/** Model of the task's newest turn that saw one (a run's snapshot); null when no turn recorded a model. */
	async lastTurnModel(taskId: string): Promise<string | null> {
		return this.queue.run(async () => {
			return (
				(
					await this.db
						.query<{ model: string | null }, [string]>(
							"SELECT model FROM turns WHERE task_id = ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1",
						)
						.get(taskId)
				)?.model ?? null
			);
		});
	}

	/** Batched facts for the board card build, two queries per project: per-task turn
	 * facts (first open turn, newest model, last work outcome, newest settled turn),
	 * each task's raw stored session title with its source, and the raw completed-turn
	 * durations. Replaces the two listTurns calls, the lastTurnModel, lastSettledTurn,
	 * and turnDurations queries, the sessionTitle and titleState SELECTs, and the no-op
	 * nameTask UPDATE the build ran per card. */
	async boardCardFacts(): Promise<{
		turns: Map<string, BoardTurnFacts>;
		/** Raw stored session_title per task id; frozenTitleFrom applies the cleaning. */
		titles: Map<string, string | null>;
		/** Raw stored title_source per task id; resolveTitle's batched source argument. */
		titleSources: Map<string, string | null>;
		/** Raw completed-turn durations, turnDurations' answer (perf.ts turnMedians). */
		durations: Array<{ kind: TurnKind; model: string | null; ms: number }>;
		/** Per pr_review card: the draft run stamp, the unseen comment stamp, and the
		 * board-posted PR number and head while the board's own post is still the current
		 * one. The head keys the posted occurrence: the same PR URL serves every head. */
		pr: Map<string, BoardPrFact>;
	}> {
		return this.queue.run(async () => {
			const { turns, durations } = await this.boardTurnFacts();
			const { titles, titleSources } = await this.boardTitleFacts(turns);
			const pr = await this.boardPrFacts();
			return { turns, titles, titleSources, pr, durations };
		});
	}

	/** Turn facts per task: first open turn, newest model, last work outcome, newest
	 * settled turn; plus the raw completed-turn durations (turnDurations' answer). */
	private async boardTurnFacts(): Promise<{
		turns: Map<string, BoardTurnFacts>;
		durations: Array<{ kind: TurnKind; model: string | null; ms: number }>;
	}> {
		return this.queue.run(async () => {
			const turns = new Map<string, BoardTurnFacts>();
			const durations: Array<{
				kind: TurnKind;
				model: string | null;
				ms: number;
			}> = [];
			const factsFor = (taskId: string): BoardTurnFacts => {
				let f = turns.get(taskId);
				if (f === undefined) {
					f = {
						firstTurnAt: null,
						openTurn: null,
						lastModel: null,
						lastWorkOutcome: null,
						settled: null,
					};
					turns.set(taskId, f);
				}
				return f;
			};
			for (const r of await this.db
				.query<
					{
						id: number;
						task_id: string;
						started_at: number;
						ended_at: number | null;
						kind: string;
						model: string | null;
						outcome: string | null;
						error: string | null;
						exit_code: number | null;
					},
					[]
				>(
					"SELECT id, task_id, started_at, ended_at, kind, model, outcome, error, exit_code FROM turns ORDER BY id",
				)
				.all()) {
				const f = factsFor(r.task_id);
				f.firstTurnAt ??= r.started_at;
				// The first open turn in id order is the one listTurns().find() reported.
				if (r.ended_at === null && f.openTurn === null)
					f.openTurn = {
						startedAt: r.started_at,
						kind: r.kind as TurnKind,
						model: r.model,
					};
				// Ascending id: the last non-null write is the newest, like lastTurnModel.
				if (r.model !== null) f.lastModel = r.model;
				if (r.kind === "work")
					f.lastWorkOutcome = r.outcome as OutcomeStatus | null;
				// Ascending id: the last write is the newest ended turn, lastSettledTurn's
				// ORDER BY id DESC LIMIT 1 answer.
				if (r.ended_at !== null)
					f.settled = {
						id: r.id,
						error: r.error,
						outcome: r.outcome,
						exitCode: r.exit_code,
					};
				// `ended_at >= started_at` filters stamp glitches (perf.ts turnMedians).
				if (r.ended_at !== null && r.ended_at >= r.started_at)
					durations.push({
						kind: r.kind as TurnKind,
						model: r.model,
						ms: r.ended_at - r.started_at,
					});
			}
			return { turns, durations };
		});
	}

	/** Raw stored session_title and title_source per task; also seeds an all-null fact
	 * row per task, so a turn-less task reads as all-null, not missing. */
	private async boardTitleFacts(turns: Map<string, BoardTurnFacts>): Promise<{
		titles: Map<string, string | null>;
		titleSources: Map<string, string | null>;
	}> {
		return this.queue.run(async () => {
			const titles = new Map<string, string | null>();
			const titleSources = new Map<string, string | null>();
			for (const r of await this.currentTaskListRows()) {
				titles.set(r.id, r.session_title);
				titleSources.set(r.id, r.title_source);
				// Total over the task rows: a turn-less task reads as all-null, not missing.
				if (!turns.has(r.id))
					turns.set(r.id, {
						firstTurnAt: null,
						openTurn: null,
						lastModel: null,
						lastWorkOutcome: null,
						settled: null,
					});
			}
			return { titles, titleSources };
		});
	}

	/** One grouped query and one row scan per project: the occurrence stamps the board
	 * build and the alert diff read for pr_review cards. */
	private async boardPrFacts(): Promise<Map<string, BoardPrFact>> {
		return this.queue.run(async () => {
			const pr = new Map<string, BoardPrFact>();
			const runs = new Map<number, number>();
			for (const r of await this.db
				.query<{ number: number; id: number }, []>(
					"SELECT number, MAX(id) AS id FROM pr_review_runs WHERE done = 1 GROUP BY number",
				)
				.all())
				runs.set(r.number, r.id);
			for (const row of await this.listPrReviews()) {
				if (row.taskId === null) continue;
				pr.set(row.taskId, {
					// The row's number: the prRun stamp reads it without a per-card
					// row read (OTTR-1701 send-back).
					number: row.number,
					draft: runs.get(row.number) ?? null,
					comments:
						row.commentsUnseen && row.commentsAt !== null
							? row.commentsAt
							: null,
					// The board's own post, while it is still the current one: the bell row
					// and the auto-post occurrence read it
					// (docs/specs/pr-review-auto-post.md). The posted head keys the
					// occurrence: the PR URL serves every head, the head does not.
					// `current` says a newer reviewed head has not replaced the post yet.
					posted:
						row.postedVia === "auto" &&
						row.postedHead !== null &&
						row.postedHead === row.reviewedHead &&
						row.state === "open"
							? {
									number: row.number,
									head: row.postedHead,
									current: row.postedHead === row.head,
								}
							: null,
				});
			}
			return pr;
		});
	}

	/** The batched wide read for legacy research rows whose steps harvested "unknown"
	 * (viewSteps resolves them against the stored report): the task report per id,
	 * absent for an id without a row. Empty ids run no query. */
	async researchReports(
		ids: readonly string[],
	): Promise<Map<string, string | null>> {
		return this.queue.run(async () => {
			const want = new Set(ids);
			const out = new Map<string, string | null>();
			if (want.size === 0) return out;
			// json_each is SQLite-only; PostgreSQL reads the rows and filters here,
			// like queryTaskListRows.
			const rows =
				this.db instanceof PostgresDatabase
					? await this.db
							.query<{ id: string; report: string | null }, [string[]]>(
								"SELECT id, report FROM tasks WHERE id = ANY($1)",
							)
							.all([...want])
					: await this.db
							.query<{ id: string; report: string | null }, [string]>(
								"SELECT id, report FROM tasks WHERE id IN (SELECT value FROM json_each(?))",
							)
							.all(JSON.stringify([...want]));
			for (const r of rows) if (want.has(r.id)) out.set(r.id, r.report);
			return out;
		});
	}

	/** The retro-lesson details of the project's retro cards, one query per supervisor
	 * tick; list rows carry no details (OTTR-866), so the retro lessons section used to
	 * read one getTask per retro card. */
	async retroDetails(): Promise<Map<string, string | null>> {
		return this.queue.run(async () => {
			return new Map(
				(
					await this.db
						.query<{ id: string; details: string | null }, []>(
							"SELECT id, details FROM tasks WHERE kind = 'retro'",
						)
						.all()
				).map((r): [string, string | null] => [r.id, r.details]),
			);
		});
	}

	/** Appends one lifecycle event; every stat derives from this log plus the tasks and turns tables. */
	private async recordEvent(
		kind: StatEvent["kind"],
		taskId: string | null,
		from: string | null,
		to: string | null,
		detail: string | null,
	): Promise<void> {
		return this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO events (at, task_id, kind, from_value, to_value, detail) VALUES (?, ?, ?, ?, ?, ?)",
				[Date.now(), taskId, kind, from, to, detail],
			);
		});
	}

	/** All lifecycle events, oldest first: the raw feed a stats dashboard reads. */
	async events(): Promise<StatEvent[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<
						{
							at: number;
							task_id: string | null;
							kind: StatEvent["kind"];
							from_value: string | null;
							to_value: string | null;
							detail: string | null;
						},
						[]
					>(
						"SELECT at, task_id, kind, from_value, to_value, detail FROM events ORDER BY id",
					)
					.all()
			).map((r) => ({
				at: r.at,
				taskId: r.task_id,
				kind: r.kind,
				from: r.from_value,
				to: r.to_value,
				detail: r.detail,
			}));
		});
	}

	/**
	 * The Overview performance facts of this project: flat task
	 * and turn rows for the pure perfMetrics. A few aggregates, no N+1: a task's done
	 * time is its latest stage→done event, the first-pass penalty any needs_you state
	 * event, and a turn fails on a real error or a non-zero exit (SQL semantics: a NULL
	 * exit_code is not `<> 0`).
	 */
	async perfFacts(): Promise<PerfFacts> {
		return this.queue.run(async () => {
			const tasks = await this.db
				.query<
					{
						id: string;
						created_at: number;
						cancelled_at: number | null;
						context_tokens: number | null;
					},
					[]
				>("SELECT id, created_at, cancelled_at, context_tokens FROM tasks")
				.all();
			const doneAt = new Map(
				(
					await this.db
						.query<{ task_id: string; at: number }, []>(
							"SELECT task_id, MAX(at) AS at FROM events WHERE kind = 'stage' AND to_value = 'done' GROUP BY task_id",
						)
						.all()
				).map((r): [string, number] => [r.task_id, r.at]),
			);
			const needsYou = new Set(
				(
					await this.db
						.query<{ task_id: string }, []>(
							"SELECT DISTINCT task_id FROM events WHERE kind = 'state' AND to_value = 'needs_you' AND task_id IS NOT NULL",
						)
						.all()
				).map((r) => r.task_id),
			);
			const workTurns = new Map(
				(
					await this.db
						.query<{ task_id: string; n: number }, []>(
							"SELECT task_id, COUNT(*) AS n FROM turns WHERE kind = 'work' GROUP BY task_id",
						)
						.all()
				).map((r): [string, number] => [r.task_id, r.n]),
			);
			const turns = await this.db
				.query<
					{
						ended_at: number;
						error: string | null;
						exit_code: number | null;
						cost: number | null;
					},
					[]
				>(
					"SELECT ended_at, error, exit_code, cost FROM turns WHERE ended_at IS NOT NULL",
				)
				.all();
			return {
				tasks: tasks.map((t) => ({
					id: t.id,
					project: this.name,
					createdAt: t.created_at,
					doneAt: doneAt.get(t.id) ?? null,
					cancelled: t.cancelled_at !== null,
					workTurns: workTurns.get(t.id) ?? 0,
					hadNeedsYou: needsYou.has(t.id),
					contextTokens: t.context_tokens,
				})),
				turns: turns.map((t) => ({
					endedAt: t.ended_at,
					failed:
						(t.error !== null && t.error !== "cancelled") ||
						(t.exit_code !== null && t.exit_code !== 0),
					cost: t.cost,
				})),
			};
		});
	}

	/** Reads only completed-run outcomes, after preceding transactions settle.
	 * Settlement consumes candidate findings through its separate input path. */
	appliedValidationOutcomes(reviewId: string) {
		return this.queue.run(async () =>
			validationOutcomes(
				reviewId,
				await selectAppliedValidationOutcomeRows(this.db),
			),
		);
	}

	/** Stores one arrived review finding; returns true when it was new (not a duplicate of a
	 * stored prompt). A new finding clears the card's findingsCheckedAt in the same
	 * transaction, so the next landing re-runs the review check. */
	async appendReviewFinding(
		cardId: string,
		finding: RecordedFinding,
	): Promise<boolean> {
		return this.queue.transaction(async () => {
			const result = await this.db.run(
				"INSERT INTO review_findings (card_id, prompt, model, rank, security, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(card_id, prompt) DO NOTHING",
				[
					cardId,
					finding.prompt,
					finding.model,
					finding.rank,
					finding.security,
					Date.now(),
				],
			);
			if (result.changes === 0) return false;
			await this.db.run(
				"UPDATE tasks SET findings_checked_at = NULL WHERE id = ? AND findings_checked_at IS NOT NULL",
				[cardId],
			);
			return true;
		});
	}

	/** The card's stored review findings in arrival order. */
	async listReviewFindings(cardId: string): Promise<RecordedFinding[]> {
		return this.queue.run(async () => {
			return (
				await this.db
					.query<
						{
							prompt: string;
							model: string | null;
							rank: number | null;
							security: string | null;
						},
						[string]
					>(
						"SELECT prompt, model, rank, security FROM review_findings WHERE card_id = ? ORDER BY id",
					)
					.all(cardId)
			).map((r) => ({
				prompt: r.prompt,
				model: r.model,
				rank: r.rank,
				security: (r.security as RecordedFinding["security"]) ?? null,
			}));
		});
	}

	/** Snapshot copy of tasks.db for the backup (docs/specs/db-backup.md); `dest` must not exist. */
	async backupTo(dest: string): Promise<void> {
		const db = this.db;
		if (db instanceof PostgresDatabase)
			throw new Error(
				"PostgreSQL backup is operator-owned; SQLite snapshots are unavailable",
			);
		return this.queue.run(async () => {
			await vacuumInto(db, dest, ["tasks", "turns"]);
		});
	}

	async close(): Promise<void> {
		await this.queue.close(async () => {
			if (this.db instanceof PostgresDatabase) await this.db.close();
			else await closeLocked(this.db);
		});
	}
}

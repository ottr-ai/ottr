import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BoardState,
	type Card,
	type CardRef,
	type Facts,
	GATE_WAIT_BOUND_MS,
	type GateSlotHolder,
	type GateSlotQueueRow,
	type GateSlotView,
	MAIN_CHECKOUT_CANDIDATES,
	report,
	resolveMergeHold,
	SCHEDULER_CANDIDATES,
	verdict,
} from "../.agents/skills/check-ottr-board/scripts/board-report.ts";
import { GATE_WAIT_BOUND_MS as SERVER_GATE_WAIT_BOUND_MS } from "../src/gateSlot.ts";
import { describeFinding } from "../src/mainCheckout.ts";

const F: Facts = {
	now: 1_760_000_000_000,
	logAgeS: 10,
	hold: null,
	leadHold: null,
	mainHold: null,
	depsOpen: [],
	drain: false,
	capFull: false,
	projectCap: null,
	cards: [],
};

const card = (x: Partial<Card>): Card => ({
	id: "T-1",
	project: "p",
	title: "T",
	stage: "in_progress",
	state: "running",
	needsReason: null,
	asked: null,
	dependsOn: [],
	holdUntil: null,
	cancelledAt: null,
	followUpOf: null,
	updatedAt: F.now - 60_000,
	...x,
});

/** The frame's CardRef (OTTR-1255): the fixture's allCards rows mirror it. */
const ref = (x: Partial<CardRef>): CardRef => ({
	id: "T-1",
	project: "p",
	sessionTitle: "T",
	kind: "task",
	stage: "in_progress",
	state: "running",
	cancelledAt: null,
	createdAt: F.now - 120_000,
	updatedAt: F.now - 60_000,
	doneAt: null,
	followUpOf: null,
	followUpOfProject: null,
	asked: null,
	dependsOn: [],
	...x,
});

describe("verdict", () => {
	test("needs_you with asked is a question", () => {
		const v = verdict(
			card({
				state: "needs_you",
				asked: [
					{
						question: "Which base?",
						options: [{ label: "a" }, { label: "b" }],
						multi: false,
						recommended: 0,
					},
				],
			}),
			F,
		);
		expect(v.verdict).toBe("question");
		expect(v.note).toBe("");
	});

	test("needs_you with an update-card approval reason is a decision", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason:
						"Update card: read the summary, then reply to approve the merge.",
				}),
				F,
			).verdict,
		).toBe("decision");
	});

	test("needs_you with a fork-research approval reason is a decision", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason:
						"Fork-research-born task: the merge is held. Reply to approve the head.",
				}),
				F,
			).verdict,
		).toBe("decision");
	});

	test("needs_you with a held proposal ending is a decision", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason:
						"Retro proposal from T-9. Accept to start it, edit the prompt first, or cancel to decline.",
				}),
				F,
			).verdict,
		).toBe("decision");
	});

	test("needs_you with the retro sign-off ending is a decision", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason:
						"Retro proposal from T-9. Accept starts it. Edit task changes the prompt first. Cancel task declines it.",
				}),
				F,
			).verdict,
		).toBe("decision");
	});

	test("needs_you with a resume-after reason waits by design", () => {
		const v = verdict(
			card({
				state: "needs_you",
				needsReason:
					"Please resume this card after 2026-11-18 21:44 UTC (release line opens).",
			}),
			F,
		);
		expect(v.verdict).toBe("waits");
		expect(v.note).toContain("no tracked auto-resume");
	});

	test("needs_you with a resume-when reason waits by design", () => {
		const v = verdict(
			card({
				state: "needs_you",
				needsReason:
					"Please resume this card when an upstream picomatch release fixes GHSA-fc5q-39xc-vjpf.",
			}),
			F,
		);
		expect(v.verdict).toBe("waits");
		expect(v.note).toContain("no tracked auto-resume");
	});

	test("needs_you with a re-run-after reason waits by design", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason:
						"Re-run this card's integration turn after 2026-11-18 21:44 UTC (when the branch turns 7 days old).",
				}),
				F,
			).verdict,
		).toBe("waits");
	});

	test("needs_you with an early stop gets the sign hint", () => {
		const v = verdict(
			card({
				state: "needs_you",
				needsReason: "The agent finished without calling report_outcome.",
			}),
			F,
		);
		expect(v.verdict).toBe("stuck");
		expect(v.note.startsWith("early stop")).toBe(true);
	});

	test("needs_you with an unknown sign says diagnose", () => {
		const v = verdict(
			card({ state: "needs_you", needsReason: "Something opaque happened." }),
			F,
		);
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("unknown sign: diagnose");
	});

	test("a running card with a log idle past the limit is stuck", () => {
		const v = verdict(card({}), { ...F, logAgeS: 22 * 60 + 5 });
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 22 min");
	});

	test("a running card with a young log is OK", () => {
		const v = verdict(card({}), { ...F, logAgeS: 60 });
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("log 60s old");
	});

	test("a running card with no log yet is OK", () => {
		const v = verdict(card({ state: "preparing" }), { ...F, logAgeS: null });
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("no log yet");
	});

	test("a queued card with no hold found needs a check", () => {
		const v = verdict(card({ state: "queued" }), F);
		expect(v.verdict).toBe("check");
		expect(v.note).toBe("queued with no hold found");
	});

	test("a queued pending sandbox lead holds on its review's validation run", () => {
		const holdText =
			"Waits for a validation run of review T-9; a work turn has no sandbox_run.";
		// A store-row card: leadValidationHold reads the prompt tag.
		const fromPrompt = verdict(
			card({
				state: "queued",
				prompt:
					"Needs validation: retry\nBlocker: sandbox run: no network deny",
				validatedAt: null,
				followUpOf: "T-9",
			}),
			{ ...F, leadHold: holdText },
		);
		expect(fromPrompt.verdict).toBe("OK");
		expect(fromPrompt.note).toContain("validation run of review T-9");
		// A wire card (GET /api/state): no prompt, the sandboxLead stamp instead.
		const fromStamp = verdict(
			card({
				state: "queued",
				sandboxLead: true,
				validatedAt: null,
				followUpOf: "T-9",
			}),
			{ ...F, leadHold: holdText },
		);
		expect(fromStamp.verdict).toBe("OK");
		expect(fromStamp.note).toContain("validation run of review T-9");
	});

	test("a queued card behind an open dependency holds on it", () => {
		const v = verdict(card({ state: "queued" }), {
			...F,
			depsOpen: ["T-2", "T-3"],
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("waits for T-2,T-3");
	});

	test("a queued card with a future holdUntil holds until it", () => {
		const v = verdict(card({ state: "queued", holdUntil: F.now + 2000 }), F);
		expect(v.verdict).toBe("OK");
		expect(v.note).toContain(new Date(F.now + 2000).toISOString());
	});

	test("a queued card with a past holdUntil does not hold", () => {
		const v = verdict(card({ state: "queued", holdUntil: F.now - 2000 }), F);
		expect(v.verdict).toBe("check");
	});

	test("a queued card during a drain holds on the drain", () => {
		const v = verdict(card({ state: "queued" }), { ...F, drain: true });
		expect(v.verdict).toBe("OK");
		expect(v.note).toContain("drain");
	});

	test("a queued card at a full cap holds on the cap", () => {
		const v = verdict(card({ state: "queued" }), { ...F, capFull: true });
		expect(v.verdict).toBe("OK");
		expect(v.note).toContain("cap full");
	});

	test("a queued card at a full project cap holds on it", () => {
		const v = verdict(card({ state: "queued" }), {
			...F,
			projectCap: "queued: project cap (maxParallel 1, 1 running)",
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("queued: project cap (maxParallel 1, 1 running)");
	});

	test("the project cap hold joins the other holds in note order", () => {
		const v = verdict(card({ state: "queued" }), {
			...F,
			drain: true,
			projectCap: "queued: project cap (maxParallel 1, 1 running)",
		});
		expect(v.note).toBe(
			"drain; queued: project cap (maxParallel 1, 1 running)",
		);
	});

	test("a queued merge behind the findings hold is OK with the hold text", () => {
		const v = verdict(card({ stage: "merging", state: "queued" }), {
			...F,
			hold: "waiting for the review's findings to be implemented",
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toContain("waiting for the review's findings");
	});

	test("a queued merge behind a running merge of the same project holds on it", () => {
		const v = verdict(card({ stage: "merging", state: "queued" }), {
			...F,
			cards: [
				card({ stage: "merging", state: "queued" }),
				card({ id: "T-8", stage: "merging", state: "running" }),
			],
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("a merge runs: T-8");
	});

	test("a queued merge behind a preparing merge of the same project holds on it", () => {
		const v = verdict(card({ stage: "merging", state: "queued" }), {
			...F,
			cards: [card({ id: "T-8", stage: "merging", state: "preparing" })],
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("a merge runs: T-8");
	});

	test("a queued merge with the running merge in another project still needs a check", () => {
		const v = verdict(card({ stage: "merging", state: "queued" }), {
			...F,
			cards: [
				card({ stage: "merging", state: "queued" }),
				card({
					id: "T-8",
					stage: "merging",
					state: "running",
					project: "velvarr",
				}),
			],
		});
		expect(v.verdict).toBe("check");
		expect(v.note).toBe("queued with no hold found");
	});

	test("a cancelled merging card of the same project holds nothing", () => {
		const v = verdict(card({ stage: "merging", state: "queued" }), {
			...F,
			cards: [
				card({ stage: "merging", state: "queued" }),
				card({ id: "T-8", stage: "merging", state: "running", cancelledAt: 5 }),
			],
		});
		expect(v.verdict).toBe("check");
		expect(v.note).toBe("queued with no hold found");
	});

	test("merging idle waiting for the review's findings is OK", () => {
		const v = verdict(card({ stage: "merging", state: "idle" }), {
			...F,
			hold: "waiting for the review's findings to be implemented",
		});
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("release waits for its findings");
	});

	test("merging idle with the reason text and no hold is OK", () => {
		const v = verdict(
			card({
				stage: "merging",
				state: "idle",
				needsReason: "waiting for the review's findings to be implemented",
			}),
			F,
		);
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("release waits for its findings");
	});

	test("merging idle without the findings text is stuck", () => {
		expect(verdict(card({ stage: "merging", state: "idle" }), F).verdict).toBe(
			"stuck",
		);
	});

	test("backlog idle is OK", () => {
		const v = verdict(card({ stage: "backlog", state: "idle" }), F);
		expect(v.verdict).toBe("OK");
		expect(v.note).toBe("backlog");
	});

	test("any other state is stuck", () => {
		const v = verdict(card({ stage: "in_progress", state: "idle" }), F);
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("state in_progress/idle");
	});
});

// Gate-slot fixtures: the wire shape of GET /api/gate-slot (GateSlotView in
// src/gateSlot.ts) with the live board's 2026-12-14 numbers (VELV-362 held the
// mutation slot while two turns polled the suite slot). The card's turn began
// 40 min ago; its poll row waited 30 min, inside the default 2400 s budget.
const gateCard = (x: Partial<Card>): Card =>
	card({
		id: "T-1",
		state: "running",
		runStartedAt: F.now - 40 * 60_000,
		...x,
	});

const holder = (x: Partial<GateSlotHolder>): GateSlotHolder => ({
	project: "velvarr",
	task: "VELV-362",
	turn: 1634,
	class: "mutation",
	acquiredAt: F.now - 90 * 60_000,
	...x,
});

const pollRow = (x: Partial<GateSlotQueueRow>): GateSlotQueueRow => ({
	project: "p",
	task: "T-1",
	turn: 1638,
	class: "suite",
	mode: "poll",
	requestedAt: F.now - 30 * 60_000,
	claimedAt: null,
	...x,
});

const gateView = (x: Partial<GateSlotView>): GateSlotView => ({
	holder: holder({}),
	queue: [pollRow({})],
	...x,
});

describe("verdict gate-slot wait", () => {
	const quiet = { ...F, logAgeS: 30 * 60 };

	test("a 30-minute quiet current-turn poll inside the 40-minute budget waits and names the live holder", () => {
		const v = verdict(gateCard({}), { ...quiet, gate: gateView({}) });
		expect(v.verdict).toBe("waits");
		expect(v.note).toBe(
			"gate slot wait (class suite): held by velvarr/VELV-362 turn 1634 (class mutation); waited 30m of 40m budget",
		);
	});

	test("a wait in the loop's last step, past the 40-minute budget, still waits", () => {
		// The last request runs one 240 s step past the budget: still the live loop.
		const v = verdict(gateCard({ runStartedAt: F.now - 50 * 60_000 }), {
			...quiet,
			gate: gateView({
				queue: [pollRow({ requestedAt: F.now - 43 * 60_000 })],
			}),
		});
		expect(v.verdict).toBe("waits");
		expect(v.note).toContain("waited 43m of 40m budget");
	});

	test("a wait at the bound (budget plus one step) is expired; one millisecond younger still waits", () => {
		const started = F.now - 50 * 60_000;
		const at = verdict(gateCard({ runStartedAt: started }), {
			...quiet,
			gate: gateView({
				queue: [pollRow({ requestedAt: F.now - 44 * 60_000 })],
			}),
		});
		expect(at.verdict).toBe("stuck");
		expect(at.note).toBe("log idle 30 min");
		const inside = verdict(gateCard({ runStartedAt: started }), {
			...quiet,
			gate: gateView({
				queue: [pollRow({ requestedAt: F.now - 44 * 60_000 + 1 })],
			}),
		});
		expect(inside.verdict).toBe("waits");
	});

	test("a free slot with a current-turn poll row still waits", () => {
		const v = verdict(gateCard({}), {
			...quiet,
			gate: gateView({ holder: null }),
		});
		expect(v.verdict).toBe("waits");
		expect(v.note).toContain("slot free");
		expect(v.note).toContain("waited 30m of 40m budget");
	});

	test("an old-turn reservation keeps the card stuck", () => {
		// The row names an older turn and predates the current one (requestedAt <
		// runStartedAt). The bound alone would allow the excuse: only the turn proof
		// rejects it.
		const v = verdict(gateCard({ runStartedAt: F.now - 30 * 60_000 }), {
			...quiet,
			gate: gateView({
				queue: [pollRow({ turn: 1630, requestedAt: F.now - 35 * 60_000 })],
			}),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("a same-id reservation of another project keeps the card stuck", () => {
		const v = verdict(gateCard({}), {
			...quiet,
			gate: gateView({ queue: [pollRow({ project: "velvarr" })] }),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("a missing reservation keeps the card stuck", () => {
		const v = verdict(gateCard({}), {
			...quiet,
			gate: gateView({ queue: [] }),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("an unreadable gate view keeps the card stuck", () => {
		const v = verdict(gateCard({}), { ...quiet, gate: null });
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("a wait past the bound keeps the card stuck", () => {
		// The turn started before the row, so the turn proof passes: only the
		// bound rejects this row.
		const v = verdict(gateCard({ runStartedAt: F.now - 60 * 60_000 }), {
			...quiet,
			gate: gateView({
				queue: [pollRow({ requestedAt: F.now - 45 * 60_000 })],
			}),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("a queue-mode row (the turn spent its budget) keeps the card stuck", () => {
		const v = verdict(gateCard({}), {
			...quiet,
			gate: gateView({ queue: [pollRow({ mode: "queue" })] }),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});

	test("a granted slot with no new output stays stuck; a past queue row must not hide the stall", () => {
		// The poll row alone would excuse the wait: only the holder check rejects it.
		const v = verdict(gateCard({}), {
			...quiet,
			gate: gateView({
				holder: holder({
					project: "p",
					task: "T-1",
					turn: 1638,
					class: "suite",
				}),
				queue: [pollRow({})],
			}),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe(
			"log idle 30 min; the card holds the gate slot (turn 1638, class suite)",
		);
	});

	test("a missing or malformed reservation timestamp proves nothing", () => {
		// Each row is otherwise valid: only its timestamp rejects it. The future
		// stamp is the unbounded-excuse case, a negative wait inside every bound.
		const bad: unknown[] = [
			undefined,
			null,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			String(F.now - 30 * 60_000),
			F.now + 60 * 60_000,
		];
		for (const requestedAt of bad) {
			const v = verdict(gateCard({}), {
				...quiet,
				gate: gateView({
					queue: [pollRow({ requestedAt: requestedAt as number })],
				}),
			});
			expect({ requestedAt, verdict: v.verdict }).toEqual({
				requestedAt,
				verdict: "stuck",
			});
		}
	});

	test("a preparing card carries no runStartedAt and stays stuck", () => {
		const v = verdict(card({ state: "preparing" }), {
			...quiet,
			gate: gateView({}),
		});
		expect(v.verdict).toBe("stuck");
		expect(v.note).toBe("log idle 30 min");
	});
});

describe("gate wait bound", () => {
	test("the report's bound equals the stale pass's bound in src/gateSlot.ts", () => {
		// One wait, one definition: the supervisor's stale pass and this report must
		// call the same wait live, so a change to either bound fails here.
		expect(GATE_WAIT_BOUND_MS).toBe(SERVER_GATE_WAIT_BOUND_MS);
	});
});

describe("resolveMergeHold", () => {
	test("missing candidates give null and the collected errors", async () => {
		const r = await resolveMergeHold([
			"/nonexistent/one.ts",
			"/nonexistent/two.ts",
		]);
		expect(r.mergeHold).toBeNull();
		expect(r.error).toContain("/nonexistent/one.ts");
		expect(r.error).toContain("/nonexistent/two.ts");
	});

	test("the checkout-relative candidate loads the real mergeHold", async () => {
		// SCHEDULER_CANDIDATES[0] is the image path; [1] resolves the repo root
		// from the script's own location, so the checkout run finds the scheduler.
		expect(SCHEDULER_CANDIDATES[0]).toBe("/app/src/scheduler.ts");
		const rel = SCHEDULER_CANDIDATES[1];
		expect(rel).toBeString();
		const r = await resolveMergeHold([rel!]);
		expect(r.mergeHold).not.toBeNull();
		const tasks = [
			{
				id: "T-5",
				project: "p",
				kind: "review",
				releaseVersion: null,
				stage: "merging",
				state: "idle",
				cancelledAt: null,
				followUpOf: null,
				followUpOfProject: null,
				leadAtDone: null,
			},
		];
		// The live rule: a merge behind a review parked at merging waits for its findings.
		expect(
			r.mergeHold?.(tasks, { id: "T-7", stage: "merging", state: "queued" }),
		).toBe("waiting for the review's findings to be implemented");
		// OTTR-1247: the same import carries leadValidationHold for the report's lead hold.
		expect(r.leadHold).not.toBeNull();
		// A wire card (GET /api/state): no prompt, the sandboxLead stamp instead.
		expect(
			r.leadHold?.({
				id: "T-8",
				project: "p",
				stage: "todo",
				state: "queued",
				cancelledAt: null,
				validatedAt: null,
				followUpOf: "T-5",
				sandboxLead: true,
			}),
		).toBe(
			"Waits for a validation run of review T-5; a work turn has no sandbox_run.",
		);
	});
});

describe("report", () => {
	const tmp = mkdtempSync(join(tmpdir(), "board-report-"));
	const git = (args: string[], cwd: string) => {
		const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
		if (r.exitCode !== 0)
			throw new Error(`${args.join(" ")} failed: ${r.stderr.toString()}`);
	};
	// The upstream repo for two clones: one ahead, one dirty, so the report's
	// git status walk sees a real [ahead 1] header and a real dirty file list.
	git(["git", "init", "-q", "-b", "main", join(tmp, "up")], tmp);
	git(
		[
			"git",
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"--allow-empty",
			"-q",
			"-m",
			"one",
		],
		join(tmp, "up"),
	);
	git(["git", "clone", "-q", join(tmp, "up"), join(tmp, "ahead")], tmp);
	git(["git", "clone", "-q", join(tmp, "up"), join(tmp, "dirty")], tmp);
	git(
		[
			"git",
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"--allow-empty",
			"-q",
			"-m",
			"two",
		],
		join(tmp, "ahead"),
	);
	mkdirSync(join(tmp, "dirty", "sub"), { recursive: true });
	writeFileSync(join(tmp, "dirty", "scratch.txt"), "leftover\n");
	// OTTR-1365: a third clone with a real conflicting cherry-pick in progress, so the
	// findings section reads a real CHERRY_PICK_HEAD.
	const pick = join(tmp, "pick");
	const ident = ["-c", "user.name=t", "-c", "user.email=t@t"];
	git(["git", "clone", "-q", join(tmp, "up"), pick], tmp);
	writeFileSync(join(pick, "a.txt"), "base\n");
	git(["git", "add", "a.txt"], pick);
	git(["git", ...ident, "commit", "-q", "-m", "base"], pick);
	git(["git", "branch", "side"], pick);
	writeFileSync(join(pick, "a.txt"), "main\n");
	git(["git", ...ident, "commit", "-q", "-am", "main"], pick);
	git(["git", "checkout", "-q", "side"], pick);
	writeFileSync(join(pick, "a.txt"), "side\n");
	git(["git", ...ident, "commit", "-q", "-am", "side"], pick);
	git(["git", "checkout", "-q", "main"], pick);
	const conflict = Bun.spawnSync(["git", ...ident, "cherry-pick", "side"], {
		cwd: pick,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (conflict.exitCode === 0)
		throw new Error("the planted cherry-pick did not conflict");

	afterAll(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	// The shape copies a real GET /api/state answer: the envelope keys and the
	// TaskCard (src/types.ts TaskCard) and ProjectView (src/types.ts) field
	// names and nullability; wide TaskCard text fields are trimmed — the report
	// reads none of them. No BoardState annotation: the fixture carries the real
	// rows' unread fields, and assignability still checks what report() reads.
	const rows = [
		card({
			id: "T-1",
			state: "needs_you",
			asked: [
				{
					question: "Which base for the rebase?",
					options: [{ label: "origin/main" }, { label: "local main" }],
					multi: false,
					recommended: 1,
				},
			],
		}),
		card({
			id: "T-2",
			state: "needs_you",
			needsReason:
				"Update card: read the summary, then reply to approve the merge.",
		}),
		card({
			id: "T-3",
			stage: "queued",
			state: "queued",
			dependsOn: ["T-9", "T-12", "Q-1"],
		}),
		card({ id: "T-4" }),
		card({
			id: "T-5",
			stage: "merging",
			state: "queued",
			project: "br-fixt-a1",
			kind: "task",
			releaseVersion: null,
		}),
		card({
			id: "T-6",
			stage: "merging",
			state: "idle",
			needsReason: "waiting for the review's findings to be implemented",
			project: "br-fixt-a1",
			kind: "review",
			releaseVersion: null,
			// The findings hold anchors at doneAt, else createdAt (OTTR-1253): the
			// note names the review and the held time.
			createdAt: F.now - 60_000,
		}),
		card({
			id: "T-11",
			stage: "merging",
			state: "running",
			project: "br-fixt-a1",
			kind: "task",
			releaseVersion: null,
		}),
		card({ id: "T-7", stage: "in_progress", state: "idle" }),
		card({ id: "T-8", stage: "done", state: "idle" }),
		card({ id: "T-10", stage: "in_progress", state: "idle", cancelledAt: 5 }),
		card({ id: "RM-1", project: "iso", stage: "merging", state: "queued" }),
	];
	// The compact index (OTTR-1255): every card, no Done window. It carries the
	// rows above plus T-12, a done card the windowed tasks left out — T-3's
	// dependsOn names it, so depsOpen must resolve it as done from allCards.
	const s = {
		tasks: rows,
		allCards: [
			...rows.map((t) => ref(t)),
			ref({ id: "T-12", stage: "done", state: "idle", doneAt: F.now - 30_000 }),
			// A same-id done card of another project: the project-scoped dep
			// lookup (OTTR-1255) must keep the local open T-9 dependency open.
			ref({
				id: "T-9",
				project: "zz",
				stage: "done",
				state: "idle",
				doneAt: F.now - 40_000,
			}),
			// A valid foreign done dependency: its prefix Q exists only on the
			// qq project, so the OTTR-708 walk must resolve it as done
			// (send-back 3, round 3).
			// An older qq card whose id prefix (A) differs from qq's configured
			// handle (Q): the resolver must read the configured handle, never
			// the first card id (send-back 3).
			ref({
				id: "A-1",
				project: "qq",
				stage: "done",
				state: "idle",
				doneAt: F.now - 44_000,
			}),
			ref({
				id: "Q-1",
				project: "qq",
				stage: "done",
				state: "idle",
				doneAt: F.now - 45_000,
			}),
			// A done review R with an open finding K, both outside the window:
			// the merging card RM-1 stays held by the review's findings.
			ref({
				id: "RT-1",
				project: "iso",
				kind: "review",
				releaseVersion: null,
				createdAt: F.now - 3_600_000,
				stage: "done",
				state: "idle",
				doneAt: F.now - 20_000,
			}),
			ref({
				id: "RK-1",
				project: "iso",
				followUpOf: "RT-1",
				followUpOfProject: "iso",
				stage: "todo",
				state: "queued",
				doneAt: null,
			}),
		],
		projects: [
			{
				name: "gp",
				taskPrefix: "GP",
				icon: null,
				remote: null,
				path: join(tmp, "unused"),
				sessionsDir: join(tmp, "unused", ".tasks", "sessions"),
				hasRules: true,
				target: null,
				gitless: true,
				dirty: false,
				mainBranch: null,
				mainUnpushed: false,
				github: null,
			},
			{
				name: "ahead-proj",
				taskPrefix: "AP",
				icon: null,
				remote: null,
				path: join(tmp, "ahead"),
				sessionsDir: join(tmp, "ahead", ".tasks", "sessions"),
				hasRules: true,
				target: "origin/main",
				gitless: false,
				dirty: false,
				mainBranch: "main",
				mainUnpushed: true,
				github: null,
			},
			{
				name: "dirty-proj",
				taskPrefix: "DP",
				icon: null,
				remote: null,
				path: join(tmp, "dirty"),
				sessionsDir: join(tmp, "dirty", ".tasks", "sessions"),
				hasRules: true,
				target: "origin/main",
				gitless: false,
				dirty: true,
				mainBranch: "main",
				mainUnpushed: false,
				github: null,
			},
			{
				name: "qq",
				taskPrefix: "Q",
				icon: null,
				remote: null,
				path: join(tmp, "unused"),
				sessionsDir: join(tmp, "unused", ".tasks", "sessions"),
				hasRules: true,
				target: null,
				gitless: true,
				dirty: false,
				mainBranch: null,
				mainUnpushed: false,
				github: null,
			},
			{
				name: "pick-proj",
				taskPrefix: "PP",
				icon: null,
				remote: null,
				path: pick,
				sessionsDir: join(pick, ".tasks", "sessions"),
				hasRules: true,
				target: "origin/main",
				gitless: false,
				dirty: true,
				mainBranch: "main",
				mainUnpushed: true,
				github: null,
			},
		],
		maxTotal: 3,
		drainUntil: null,
	};

	test("renders the table, the questions and the checkouts over a real-state shape", async () => {
		const out = await report(s, F.now);
		// Header with the open count (9 open: T-8 done and T-10 cancelled drop out).
		expect(out).toContain(
			"Board at 2025-10-09T08:53:20.000Z: 9 open, 2 running, maxTotal 3, drain none.",
		);
		// No warning: mergeHold resolved through the real scheduler.
		expect(out).not.toContain("WARNING:");
		// Stuck rows sort first; the question row follows the stuck one.
		expect(out.indexOf("p/T-7")).toBeLessThan(out.indexOf("p/T-1"));
		// T-5 is a queued merge behind the review parked at merging: the real
		// mergeHold names the findings hold in its note, and T-11's merge turn
		// of the same project adds the merge-slot hold.
		expect(out).toContain(
			"| br-fixt-a1/T-5 T | merging/queued | OK | waiting for the review's findings to be implemented (review T-6, held 1m, cap frees at 2025-10-11T08:52:20.000Z); a merge runs: T-11 |  |",
		);
		expect(out).toContain(
			"| br-fixt-a1/T-6 T | merging/idle | OK | release waits for its findings | waiting for the review's findings",
		);
		expect(out).toContain(
			'- br-fixt-a1/T-6: holds 1 queued merge — "waiting for the review\'s findings to be implemented" held 1m (cap: 2025-10-11T08:52:20.000Z).',
		);
		// T-3's dep T-12 is done and lives only in allCards (OTTR-1255): depsOpen
		// resolves it as done, so the note names only the everywhere-missing T-9.
		// A done T-9 of another project rides in allCards too: the project-scoped
		// lookup must keep the local open T-9 dependency open (OTTR-1255).
		expect(out).toContain("OK | waits for T-9 |  |");
		// RM-1 merges while the done review RT-1 still has the open finding RK-1
		// outside the window: the complete graph keeps the findings hold. The
		// "iso" project holds no other review, so only the hidden pair can
		// produce this row's hold.
		// No "; a merge runs" suffix: T-11 runs in another project, which also
		// proves the isolation — the hold comes from the hidden pair alone.
		expect(out).toContain(
			"| iso/RM-1 T | merging/queued | OK | waiting for the review's findings to be implemented (review RT-1, held 0m, cap frees at 2025-10-11T08:53:00.000Z) |  |",
		);
		expect(out).not.toContain("waits for T-9,T-12");
		// Done and cancelled cards never render.
		expect(out).not.toContain("T-8 ");
		expect(out).not.toContain("T-10 ");
		expect(out).not.toContain("T-12 ");
		// The question section lists the asked card with its options, recommended starred.
		expect(out).toContain("## Questions");
		expect(out).toContain("### p/T-1: T");
		expect(out).toContain(
			"1. Which base for the rebase? [origin/main | *local main]",
		);
		// Main checkouts: gitless, ahead flag, dirty file list.
		expect(out).toContain("- gp: gitless");
		expect(out).toContain(
			"**ahead: check for a failed server push (skill step 4)**",
		);
		expect(out).toContain("DIRTY: ?? scratch.txt");
		// Main checkout findings (OTTR-1365): one line per finding of each git project,
		// read through the real inspectMainCheckout; gitless projects are skipped.
		const findings = out.slice(out.indexOf("## Main checkout findings"));
		expect(findings).toContain(
			"- ahead-proj: main checkout main is 1 commit(s) ahead of origin/main",
		);
		expect(findings).toContain(
			"- dirty-proj: main checkout has uncommitted files: scratch.txt",
		);
		expect(findings).toMatch(
			/- pick-proj: main checkout has CHERRY_PICK_HEAD since \d{4}-\d\d-\d\dT/,
		);
		expect(findings).not.toContain("- gp:");
		expect(findings).not.toContain("- qq:");
	});

	// The settings.maxParallel cap: a queued card whose project's cap is full
	// reads the cap hold, not "queued with no hold found". A project without
	// the setting, and one with free slots, keeps the old output.
	test("a queued card behind a full settings.maxParallel cap reads the cap hold", async () => {
		const capRows = [
			card({
				id: "C-1",
				project: "capped",
				stage: "in_progress",
				state: "running",
			}),
			card({ id: "C-2", project: "capped", stage: "queued", state: "queued" }),
			card({
				id: "F-1",
				project: "freecap",
				stage: "in_progress",
				state: "running",
			}),
			card({ id: "F-2", project: "freecap", stage: "queued", state: "queued" }),
			card({
				id: "U-1",
				project: "uncapped",
				stage: "in_progress",
				state: "running",
			}),
			card({
				id: "U-2",
				project: "uncapped",
				stage: "queued",
				state: "queued",
			}),
		];
		const out = await report(
			{
				tasks: capRows,
				allCards: capRows.map((t) => ref(t)),
				projects: [
					{
						name: "capped",
						path: join(tmp, "capped"),
						taskPrefix: "C",
						target: null,
						gitless: true,
						settings: { maxParallel: 1 },
					},
					{
						name: "freecap",
						path: join(tmp, "freecap"),
						taskPrefix: "F",
						target: null,
						gitless: true,
						settings: { maxParallel: 2 },
					},
					{
						name: "uncapped",
						path: join(tmp, "uncapped"),
						taskPrefix: "U",
						target: null,
						gitless: true,
					},
				],
				maxTotal: null,
				drainUntil: null,
			},
			F.now,
		);
		expect(out).toContain(
			"| capped/C-2 T | queued/queued | OK | queued: project cap (maxParallel 1, 1 running) |  |",
		);
		// The cap with a free slot holds nothing, and a project without the
		// setting holds nothing: both keep the old no-hold output.
		expect(out).toContain(
			"| freecap/F-2 T | queued/queued | check | queued with no hold found |  |",
		);
		expect(out).toContain(
			"| uncapped/U-2 T | queued/queued | check | queued with no hold found |  |",
		);
	});

	// Regression (project-cap-undercount): pickRunnable's slot math counts
	// every live card in the running and preparing states, whatever its
	// stage — a backlog card running aside still holds its slot. The count
	// must read the live set, not the report's filtered rows.
	test("a running or preparing backlog card fills its project's cap", async () => {
		const backRows = [
			card({
				id: "B-1",
				project: "brun",
				stage: "backlog",
				state: "running",
			}),
			card({ id: "B-2", project: "brun", stage: "todo", state: "queued" }),
			card({
				id: "P-1",
				project: "bprep",
				stage: "backlog",
				state: "preparing",
			}),
			card({ id: "P-2", project: "bprep", stage: "todo", state: "queued" }),
		];
		const out = await report(
			{
				tasks: backRows,
				allCards: backRows.map((t) => ref(t)),
				projects: [
					{
						name: "brun",
						path: join(tmp, "brun"),
						taskPrefix: "B",
						target: null,
						gitless: true,
						settings: { maxParallel: 1 },
					},
					{
						name: "bprep",
						path: join(tmp, "bprep"),
						taskPrefix: "P",
						target: null,
						gitless: true,
						settings: { maxParallel: 1 },
					},
				],
				maxTotal: null,
				drainUntil: null,
			},
			F.now,
		);
		expect(out).toContain(
			"| brun/B-2 T | todo/queued | OK | queued: project cap (maxParallel 1, 1 running) |  |",
		);
		expect(out).toContain(
			"| bprep/P-2 T | todo/queued | OK | queued: project cap (maxParallel 1, 1 running) |  |",
		);
	});

	// Sibling of the same class: the board-wide cap full hold reads the same
	// live count, else a running backlog card hides the hold from a queued card.
	test("a running backlog card fills the board cap for a queued card", async () => {
		const capRows = [
			card({
				id: "G-1",
				project: "bwide",
				stage: "backlog",
				state: "running",
			}),
			card({ id: "G-2", project: "bwide", stage: "todo", state: "queued" }),
		];
		const out = await report(
			{
				tasks: capRows,
				allCards: capRows.map((t) => ref(t)),
				projects: [
					{
						name: "bwide",
						path: join(tmp, "bwide"),
						taskPrefix: "G",
						target: null,
						gitless: true,
					},
				],
				maxTotal: 1,
				drainUntil: null,
			},
			F.now,
		);
		expect(out).toContain("| bwide/G-2 T | todo/queued | OK | cap full |  |");
	});

	test("a merge-hold import failure warns loudly and still renders", async () => {
		const original = [...SCHEDULER_CANDIDATES];
		try {
			SCHEDULER_CANDIDATES.splice(
				0,
				SCHEDULER_CANDIDATES.length,
				"/nonexistent/x.ts",
			);
			const out = await report(s, F.now);
			expect(out).toContain(
				"WARNING: scheduler holds unknown (scheduler import failed: /nonexistent/x.ts",
			);
			// The rest of the report still renders.
			expect(out).toContain("## Main checkouts");
		} finally {
			SCHEDULER_CANDIDATES.splice(0, SCHEDULER_CANDIDATES.length, ...original);
		}
	});

	test("a main checkout import failure prints one warning line in its section", async () => {
		const original = [...MAIN_CHECKOUT_CANDIDATES];
		try {
			MAIN_CHECKOUT_CANDIDATES.splice(
				0,
				MAIN_CHECKOUT_CANDIDATES.length,
				"/nonexistent/m.ts",
			);
			const out = await report(s, F.now);
			const section = out.slice(out.indexOf("## Main checkout findings"));
			expect(section).toContain(
				"WARNING: main checkout findings unknown (mainCheckout import failed: /nonexistent/m.ts",
			);
			expect(section).not.toContain("- pick-proj:");
		} finally {
			MAIN_CHECKOUT_CANDIDATES.splice(
				0,
				MAIN_CHECKOUT_CANDIDATES.length,
				...original,
			);
		}
	});

	/** A stand-in mainCheckout module in the fixture dir: no findings from inspect,
	 * the real describeFinding, and (when `owners`) one owner finding per project. */
	function fakeMainCheckout(name: string, owners: boolean): string {
		const real = new URL("../src/mainCheckout.ts", import.meta.url).pathname;
		const file = join(tmp, `${name}.ts`);
		writeFileSync(
			file,
			[
				`export { describeFinding } from ${JSON.stringify(real)};`,
				"export async function inspectMainCheckout() { return []; }",
				owners
					? 'export function ownerFindings(project, mainPath) { return [{ kind: "owner", path: mainPath + "/.git/worktrees/c1/logs/HEAD", uid: 0, want: 2000 }]; }'
					: "",
			].join("\n"),
		);
		return file;
	}

	/** The report's main checkout findings section with `module` as the only candidate. */
	async function findingsWith(module: string): Promise<string> {
		const original = [...MAIN_CHECKOUT_CANDIDATES];
		try {
			MAIN_CHECKOUT_CANDIDATES.splice(
				0,
				MAIN_CHECKOUT_CANDIDATES.length,
				module,
			);
			const out = await report(s, F.now);
			return out.slice(out.indexOf("## Main checkout findings"));
		} finally {
			MAIN_CHECKOUT_CANDIDATES.splice(
				0,
				MAIN_CHECKOUT_CANDIDATES.length,
				...original,
			);
		}
	}

	test("an owner finding prints its describeFinding line for each git project", async () => {
		const section = await findingsWith(fakeMainCheckout("owners", true));
		const owner = {
			kind: "owner" as const,
			path: join(tmp, "ahead", ".git", "worktrees", "c1", "logs", "HEAD"),
			uid: 0,
			want: 2000,
		};
		expect(section).toContain(`- ${describeFinding("ahead-proj", owner)}`);
		expect(section).toContain(
			`- pick-proj: main checkout file ${pick}/.git/worktrees/c1/logs/HEAD is owned by uid 0, want 2000`,
		);
		// The owner finding replaces the "no findings" line; gitless projects stay out.
		expect(section).not.toContain("- ahead-proj: no findings");
		expect(section).not.toContain("- gp:");
		expect(section).not.toContain("WARNING:");
	});

	test("a module without ownerFindings prints one owner warning line", async () => {
		const section = await findingsWith(fakeMainCheckout("no-owners", false));
		expect(section.split("\n").filter((l) => l.startsWith("WARNING:"))).toEqual(
			[
				"WARNING: owner checks unavailable (the mainCheckout module has no ownerFindings export)",
			],
		);
		// The inspect reads still print.
		expect(section).toContain("- ahead-proj: no findings");
	});

	test("the host faults section lists each finding, none, or unknown (OTTR-1366)", async () => {
		const withFaults = await report(
			{
				...s,
				hostFaults: [
					{
						host: "w-a",
						kind: "leftovers",
						text: "w-a: killed 1 leftover process of ended runs: 42 (sleep 600, run r-1); the run-end kill missed them",
						repaired: true,
					},
					{
						host: "server",
						kind: "dangling-link",
						text: "server: dangling link /h/.omp/agent/x.json -> ../missing in the board home",
						repaired: false,
					},
				],
			},
			F.now,
		);
		const section = (out: string): string =>
			out.slice(out.indexOf("## Host faults")).split("\n## ")[0] ?? "";
		// After the checkouts, before the questions.
		expect(withFaults.indexOf("## Main checkouts")).toBeLessThan(
			withFaults.indexOf("## Host faults"),
		);
		expect(withFaults.indexOf("## Host faults")).toBeLessThan(
			withFaults.indexOf("## Questions"),
		);
		expect(section(withFaults)).toBe(
			[
				"## Host faults",
				"- w-a leftovers: w-a: killed 1 leftover process of ended runs: 42 (sleep 600, run r-1); the run-end kill missed them (repaired)",
				"- server dangling-link: server: dangling link /h/.omp/agent/x.json -> ../missing in the board home",
				"",
			].join("\n"),
		);
		expect(section(await report({ ...s, hostFaults: [] }, F.now))).toBe(
			"## Host faults\nnone\n",
		);
		// An older server sends no field: the report says so instead of "none".
		expect(section(await report(s, F.now))).toBe(
			"## Host faults\nunknown (the board sends no hostFaults)\n",
		);
	});

	test("the merge note names the holding review, the held time and the cap (OTTR-1253)", async () => {
		// Pin the checkout scheduler: candidates[0] is this container's /app image copy,
		// which predates OTTR-1253 and has no reviewHoldsFor. The server container's /app
		// copy is the one production should read.
		const original = [...SCHEDULER_CANDIDATES];
		try {
			SCHEDULER_CANDIDATES.splice(
				0,
				SCHEDULER_CANDIDATES.length,
				SCHEDULER_CANDIDATES[1]!,
			);
			const now = F.now;
			const review = card({
				id: "OTTR-1186",
				project: "br",
				title: "Architecture review",
				kind: "review",
				releaseVersion: null,
				stage: "in_progress",
				state: "needs_you",
				createdAt: now - 47 * 3_600_000,
			});
			const release = card({
				id: "OTTR-2",
				project: "br",
				kind: "task",
				releaseVersion: "v3.0.0",
				stage: "merging",
				state: "needs_you",
				createdAt: now - 3_600_000,
			});
			const merge = card({
				id: "T-9",
				project: "br",
				stage: "merging",
				state: "queued",
				kind: "task",
				releaseVersion: null,
			});
			const state: BoardState = {
				tasks: [review, release, merge],
				allCards: [],
				projects: [
					{
						name: "br",
						path: "/tmp/unused-br",
						gitless: true,
						taskPrefix: "BR",
					},
				],
				maxTotal: 2,
				drainUntil: null,
			};
			const out = await report(state, now);
			// The running review's note names the review, the held time and the cap instant.
			expect(out).toContain(
				`waiting for the review to finish (review OTTR-1186, held 47.0h, cap frees at ${new Date(now + 3_600_000).toISOString()})`,
			);
			// The open reviews section counts each review's held merges.
			expect(out).toContain("## Open reviews holding merges");
			expect(out).toContain(
				`- br/OTTR-1186: holds 1 queued merge — "waiting for the review to finish" held 47.0h (cap: ${new Date(now + 3_600_000).toISOString()}).`,
			);

			// Without the running review, the release's uncapped hold names its review too.
			const out2 = await report({ ...state, tasks: [release, merge] }, now);
			expect(out2).toContain(
				`waiting for release v3.0.0 (review OTTR-2, held 1.0h, no cap)`,
			);
			expect(out2).toContain(
				`- br/OTTR-2: holds 1 queued merge — "waiting for release v3.0.0" held 1.0h (cap: no cap).`,
			);
		} finally {
			SCHEDULER_CANDIDATES.splice(0, SCHEDULER_CANDIDATES.length, ...original);
		}
	});

	test("a quiet running card with a live gate wait reads waits through report()", async () => {
		// report() reads the card log from /data (root-owned here), so the log reader
		// is injected: the card's log is quiet for 30 minutes, its turn began 40
		// minutes ago, and its poll row was requested 30 minutes ago.
		const state: BoardState = {
			tasks: [card({ id: "T-4", runStartedAt: F.now - 40 * 60_000 })],
			allCards: [],
			projects: [],
			maxTotal: null,
			drainUntil: null,
		};
		const quietLog = (): number => 30 * 60;
		const row = "| p/T-4 T | in_progress/running |";
		const view = gateView({ queue: [pollRow({ task: "T-4" })] });
		expect(await report(state, F.now, view, quietLog)).toContain(
			`${row} waits | gate slot wait (class suite): held by velvarr/VELV-362 turn 1634 (class mutation); waited 30m of 40m budget |  |`,
		);
		// Without a readable view the same quiet card stays stuck: the view alone
		// excuses it. A shape-broken view reads as no view instead of a crash.
		const broken = {
			holder: null,
			queue: "garbage",
		} as unknown as GateSlotView;
		for (const gate of [null, undefined, broken]) {
			expect(await report(state, F.now, gate, quietLog)).toContain(
				`${row} stuck | log idle 30 min |  |`,
			);
		}
	});
});

describe("report backlog questions", () => {
	const tmp = mkdtempSync(join(tmpdir(), "board-report-backlog-"));
	afterAll(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	// A gitless project, shaped like the script's Project type: report()
	// spawns nothing for it.
	const projects = [
		{ name: "lp", taskPrefix: "LP", path: tmp, gitless: true, target: null },
	];

	test("a backlog card parked at needs_you asks in the Questions section", async () => {
		const tasks = [
			card({
				id: "Q-1",
				project: "lp",
				state: "needs_you",
				asked: [
					{
						question: "Which base for the rebase?",
						options: [{ label: "origin/main" }, { label: "local main" }],
						multi: false,
						recommended: 1,
					},
				],
			}),
			card({
				id: "B-1",
				project: "lp",
				stage: "backlog",
				state: "needs_you",
				asked: [
					{
						question: "Which proxy terminates TLS?",
						options: [{ label: "a" }, { label: "b" }],
						multi: false,
						recommended: 0,
					},
				],
			}),
		];
		const s = {
			tasks,
			allCards: tasks.map((t) => ref(t)),
			projects,
			maxTotal: 3,
			drainUntil: null,
		};
		const out = await report(s, F.now);
		// The open count stays 1: the backlog card joins no table row and no count.
		expect(out).toContain(
			"Board at 2025-10-09T08:53:20.000Z: 1 open, 0 running, maxTotal 3, drain none.",
		);
		// The backlog card stays out of the table.
		expect(out).not.toContain("| lp/B-1");
		const q = out.indexOf("## Questions");
		expect(q).toBeGreaterThan(-1);
		expect(out.indexOf("### lp/B-1: T")).toBeGreaterThan(q);
		// The star marks the recommended option (index 0 here).
		expect(
			out.indexOf("1. Which proxy terminates TLS? [*a | b]"),
		).toBeGreaterThan(out.indexOf("### lp/B-1: T"));
	});

	test("a cancelled backlog card asks nothing", async () => {
		// Cancellation stamps cancelledAt first and the state later: a card
		// in between must not present its questions as open.
		const tasks = [
			card({
				id: "B-2",
				project: "lp",
				stage: "backlog",
				state: "needs_you",
				cancelledAt: F.now - 1000,
				asked: [
					{
						question: "Which proxy for the pool?",
						options: [{ label: "a" }, { label: "b" }],
						multi: false,
						recommended: 0,
					},
				],
			}),
		];
		const s = {
			tasks,
			allCards: tasks.map((t) => ref(t)),
			projects,
			maxTotal: 3,
			drainUntil: null,
		};
		const out = await report(s, F.now);
		expect(out).not.toContain("Which proxy for the pool?");
		expect(out).not.toContain("### lp/B-2:");
	});
});

describe("verdict waiting lead", () => {
	test("a finished run names the decision and its date", () => {
		expect(
			verdict(
				card({
					state: "queued",
					waitsValidation: true,
					followUpOf: "R-1",
					validatedAt: Date.UTC(2026, 11, 19),
				}),
				F,
			),
		).toEqual({
			verdict: "decision",
			note: "its validation run ended on 2026-12-19 and left it blocked: open the card and decide",
		});
	});

	test("no result keeps the wait note", () => {
		expect(
			verdict(
				card({
					state: "queued",
					waitsValidation: true,
					followUpOf: "R-1",
					validatedAt: null,
				}),
				F,
			),
		).toEqual({
			verdict: "waits",
			note: "waits for validation (review #R-1)",
		});
	});
});

describe("main against a stub board", () => {
	const script = new URL(
		"../.agents/skills/check-ottr-board/scripts/board-report.ts",
		import.meta.url,
	).pathname;
	const emptyState: BoardState = {
		tasks: [],
		allCards: [],
		projects: [],
		maxTotal: null,
		drainUntil: null,
	};

	/** Runs the script as a child process against a stub board on a free local
	 * port. The stub records every request line the child sends. The state
	 * and the card-detail answer default to the empty board. */
	async function runAgainstStub(
		gateAnswer: () => Response,
		state: BoardState = emptyState,
		detail: (pathname: string) => Response = () =>
			new Response("unexpected", { status: 404 }),
	) {
		const seen: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				seen.push(`${req.method} ${req.url}`);
				const path = new URL(req.url).pathname;
				if (path === "/api/state") return Response.json(state);
				if (path === "/api/gate-slot") return gateAnswer();
				if (path.startsWith("/api/projects/")) return detail(path);
				return new Response("unexpected", { status: 404 });
			},
		});
		try {
			const child = Bun.spawn([process.execPath, script], {
				env: { ...process.env, PORT: String(server.port) },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return {
				seen,
				stdout,
				stderr,
				code,
				base: `http://127.0.0.1:${server.port}`,
			};
		} finally {
			server.stop(true);
		}
	}

	test("main sends exactly GET /api/state then GET /api/gate-slot and prints the report", async () => {
		// The stub's gate answer copies GateSlotView, the envelope that
		// GET /api/gate-slot returns (handleGETGateSlot in src/app.ts).
		const r = await runAgainstStub(() => Response.json(gateView({})));
		expect(r.code).toBe(0);
		expect(r.seen).toEqual([
			`GET ${r.base}/api/state`,
			`GET ${r.base}/api/gate-slot`,
		]);
		expect(r.stdout).toMatch(
			/^Board at \S+: 0 open, 0 running, maxTotal null, drain none\.$/m,
		);
		expect(r.stderr).not.toContain("gate-slot view is unreadable");
	});

	test("an unreadable gate view warns on stderr and the report still prints", async () => {
		const answers: [string, () => Response, string][] = [
			[
				"401 from the admin wall",
				() => Response.json({ error: "unauthorized" }, { status: 401 }),
				"(Error: answered 401)",
			],
			[
				"a body that is not JSON",
				() => new Response("<html>", { status: 200 }),
				"WARNING: the gate-slot view is unreadable (",
			],
		];
		for (const [why, answer, warning] of answers) {
			const r = await runAgainstStub(answer);
			expect({ why, code: r.code }).toEqual({ why, code: 0 });
			expect(r.stderr).toContain("WARNING: the gate-slot view is unreadable (");
			expect(r.stderr).toContain(warning);
			expect(r.stdout).toContain("0 open, 0 running");
		}
	});

	/** A queued todo lead that waits, in a gitless stub project. */
	const lead = (id: string, extra: Partial<Card> = {}): Card =>
		card({
			id,
			project: "lp",
			stage: "todo",
			state: "queued",
			waitsValidation: true,
			followUpOf: "R-1",
			validatedAt: null,
			...extra,
		});
	const leadState = (...tasks: Card[]): BoardState => ({
		...emptyState,
		projects: [{ name: "lp", taskPrefix: "LP", path: tmpdir(), gitless: true }],
		tasks,
	});
	const waitRow = (id: string) =>
		`| lp/${id} T | todo/queued | waits | waits for validation (review #R-1) |  |`;

	test("a finished waiting lead reads decision from its card detail", async () => {
		// One detail read per waiting lead. Only the complete answer (still
		// waiting, not cancelled, validatedAt set) turns the row into the
		// blocked decision; every other answer keeps the wait row.
		const state = leadState(lead("L-1"), lead("L-2"), lead("L-3"), lead("L-4"));
		const answers: Record<string, object | null> = {
			"L-1": {
				waitsValidation: true,
				cancelledAt: null,
				validatedAt: Date.UTC(2026, 11, 19),
			},
			"L-2": {
				waitsValidation: true,
				cancelledAt: null,
				validatedAt: null,
			},
			"L-3": {
				waitsValidation: false,
				cancelledAt: null,
				validatedAt: Date.UTC(2026, 11, 19),
			},
			"L-4": null,
		};
		const r = await runAgainstStub(
			() => Response.json(gateView({})),
			state,
			(path) => {
				const id = path.split("/").pop() ?? "";
				const a = answers[id];
				if (a !== undefined && a !== null) return Response.json(a);
				return new Response("unexpected", { status: 404 });
			},
		);
		expect(r.code).toBe(0);
		// The detail URL is the card-detail route, once per waiting lead.
		for (const id of ["L-1", "L-2", "L-3", "L-4"])
			expect(r.seen).toContain(`GET ${r.base}/api/projects/lp/tasks/${id}`);
		expect(r.stdout).toContain(
			"| lp/L-1 T | todo/queued | decision | its validation run ended on 2026-12-19 and left it blocked: open the card and decide |  |",
		);
		for (const id of ["L-2", "L-3", "L-4"])
			expect(r.stdout).toContain(waitRow(id));
	});

	test("a failed detail read keeps the wait row over a time on the wire", async () => {
		// GET /api/state can already carry a time: only a successful read of
		// a finished run may decide.
		const r = await runAgainstStub(
			() => Response.json(gateView({})),
			leadState(lead("L-5", { validatedAt: Date.UTC(2026, 11, 19) })),
		);
		expect(r.code).toBe(0);
		expect(r.stderr).toContain(
			"WARNING: the detail of lead lp/L-5 is unreadable (",
		);
		expect(r.stdout).toContain(waitRow("L-5"));
	});

	test("only a queued waiting lead gets a detail read", async () => {
		// A lead at needs_you never reaches the lead verdict.
		const r = await runAgainstStub(
			() => Response.json(gateView({})),
			leadState(lead("L-6", { state: "needs_you" }), lead("L-7")),
			() =>
				Response.json({
					waitsValidation: true,
					cancelledAt: null,
					validatedAt: null,
				}),
		);
		expect(r.code).toBe(0);
		expect(r.seen.filter((s) => s.includes("/api/projects/"))).toEqual([
			`GET ${r.base}/api/projects/lp/tasks/L-7`,
		]);
	});
});

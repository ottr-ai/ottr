import { describe, expect, test } from "bun:test";
import type { GateSlotFrame, GateSlotSlotRow } from "../types.ts";
import {
	gateSlotChip,
	gateSlotHolders,
	gateSlotWaiters,
	SLOT_MUTATION_WARN_MS,
	SLOT_RESERVED_WARN_MS,
	slotClassLabel,
	slotReservedText,
	slotRowName,
	slotRowTime,
} from "./gateSlots.ts";

// Fixed "now": 2027-01-01 12:00:00 UTC.
const NOW = 1798804800000;
const MIN = 60000;

/** A frame row; fields not named in the test stay at quiet defaults. */
const row = (over: Partial<GateSlotSlotRow> = {}): GateSlotSlotRow => ({
	kind: "holder",
	project: "ottr",
	task: "OTTR-1670",
	class: "suite",
	at: NOW,
	claimedAt: null,
	title: "Show who uses the shared test slot",
	...over,
});

const frame = (slots: number, rows: GateSlotSlotRow[]): GateSlotFrame => ({
	slots,
	rows,
});

describe("gateSlotChip", () => {
	test("an idle frame shows a free slot and no warning", () => {
		expect(gateSlotChip(frame(1, []), NOW)).toEqual({
			used: 0,
			total: 1,
			waiting: 0,
			reserved: 0,
			level: "ok",
			reason: null,
		});
	});

	test("one holder fills a one-slot capacity with nobody waiting", () => {
		const chip = gateSlotChip(frame(1, [row({ task: "OTTR-1601" })]), NOW);
		expect(chip.used).toBe(1);
		expect(chip.total).toBe(1);
		expect(chip.waiting).toBe(0);
		expect(chip.reserved).toBe(0);
		expect(chip.level).toBe("ok");
		expect(chip.reason).toBeNull();
	});

	test("holders and waiters split cleanly, keeping the shipped order across projects", () => {
		const holder = row({ project: "ottr", task: "OTTR-1601", title: null });
		const first = row({
			kind: "queued",
			project: "alate",
			task: "ALATE-9",
			title: "Queue first",
		});
		const second = row({
			kind: "queued",
			project: "ottr",
			task: "OTTR-1602",
			title: "Queue second",
		});
		const f = frame(1, [holder, first, second]);
		const chip = gateSlotChip(f, NOW);
		expect(chip.used).toBe(1);
		expect(chip.waiting).toBe(2);
		expect(chip.reserved).toBe(0);
		expect(chip.level).toBe("ok");
		expect(gateSlotHolders(f)).toEqual([holder]);
		expect(gateSlotWaiters(f)).toEqual([first, second]);
		// The popover's rows array feeds the same filter without a frame.
		expect(gateSlotWaiters([holder, first, second])).toEqual([first, second]);
	});

	test("two suite holders fill a two-slot capacity without a warning", () => {
		const chip = gateSlotChip(
			frame(2, [
				row({ task: "OTTR-1601" }),
				row({ task: "OTTR-1602", at: NOW - MIN }),
			]),
			NOW,
		);
		expect(chip.used).toBe(2);
		expect(chip.total).toBe(2);
		expect(chip.waiting).toBe(0);
		expect(chip.level).toBe("ok");
	});

	test("a young reservation counts as reserved and waiting, still ok", () => {
		const chip = gateSlotChip(
			frame(1, [
				row({ task: "OTTR-1601" }),
				row({
					kind: "queued",
					task: "OTTR-1602",
					claimedAt: NOW - SLOT_RESERVED_WARN_MS + MIN,
				}),
			]),
			NOW,
		);
		expect(chip.reserved).toBe(1);
		expect(chip.waiting).toBe(1);
		expect(chip.level).toBe("ok");
		expect(chip.reason).toBeNull();
	});

	test("a reservation past the limit warns with the reserved reason, first of all warnings", () => {
		const late = row({
			kind: "queued",
			task: "OTTR-1602",
			claimedAt: NOW - SLOT_RESERVED_WARN_MS - MIN,
		});
		const chip = gateSlotChip(
			frame(1, [
				row({
					task: "OTTR-1601",
					class: "mutation",
					at: NOW - SLOT_MUTATION_WARN_MS - MIN,
				}),
				late,
			]),
			NOW,
		);
		expect(chip.level).toBe("warn");
		// One minute past the limit, whatever the limit is.
		expect(chip.reason).toBe("reserved for OTTR-1602 6m without starting");
		// One minute below the limit the same frame stays quiet.
		const young = gateSlotChip(
			frame(1, [
				row({
					task: "OTTR-1601",
					class: "mutation",
					at: NOW - SLOT_MUTATION_WARN_MS + MIN,
				}),
				row({
					kind: "queued",
					task: "OTTR-1602",
					claimedAt: NOW - SLOT_RESERVED_WARN_MS + MIN,
				}),
			]),
			NOW,
		);
		expect(young.level).toBe("ok");
		expect(young.reason).toBeNull();
	});

	test("a mutation holder past the limit warns with the mutation reason", () => {
		const chip = gateSlotChip(
			frame(1, [
				row({
					task: "OTTR-1601",
					class: "mutation",
					at: NOW - SLOT_MUTATION_WARN_MS - MIN,
				}),
			]),
			NOW,
		);
		expect(chip.level).toBe("warn");
		expect(chip.reason).toBe("a mutation test has held a test slot for 2h 1m");
		// One minute below the limit the same holder stays quiet.
		const young = gateSlotChip(
			frame(1, [
				row({
					task: "OTTR-1601",
					class: "mutation",
					at: NOW - SLOT_MUTATION_WARN_MS + MIN,
				}),
			]),
			NOW,
		);
		expect(young.level).toBe("ok");
		expect(young.reason).toBeNull();
	});
});

describe("slotRowName and slotReservedText", () => {
	test("a titleless row falls back to its id; only reserved waiters read as reserved", () => {
		expect(slotRowName(row({ task: "OTTR-1601", title: null }))).toBe(
			"OTTR-1601",
		);
		expect(slotRowName(row({ task: "OTTR-1601" }))).toBe(
			"OTTR-1601 Show who uses the shared test slot",
		);
		expect(
			slotReservedText(row({ task: "OTTR-1601", title: null }), NOW),
		).toBeNull();
		const reserved = row({
			kind: "queued",
			task: "OTTR-1602",
			title: null,
			claimedAt: NOW - 4 * MIN,
		});
		expect(slotReservedText(reserved, NOW)).toBe(
			"reserved for OTTR-1602, not started for 4m",
		);
	});
});

describe("review round 2 pins", () => {
	test("the reserved limit sits below the board's 10-minute claim reap", () => {
		// The reap clears the claim stamp at 10 minutes; a limit at or past it
		// could never show (OTTR-1670 review round 2).
		expect(SLOT_RESERVED_WARN_MS).toBeLessThan(10 * MIN);
	});

	test("a mutation holder counts as every slot it blocks", () => {
		// A mutation run owns the whole gate: on a two-slot host nothing else
		// can start beside it, so the chip reads 2/2 (OTTR-1670 review round 2).
		const chip = gateSlotChip(
			frame(2, [row({ task: "OTTR-1603", class: "mutation" })]),
			NOW,
		);
		expect(chip.used).toBe(2);
		expect(chip.total).toBe(2);
	});
});

describe("slotRowTime and slotClassLabel", () => {
	test("elapsed words pick the verb by kind; class labels stay plain", () => {
		const holder = row({ task: "OTTR-1601", at: NOW - 3 * MIN });
		const waiter = row({
			kind: "queued",
			task: "OTTR-1602",
			at: NOW - 5 * MIN,
		});
		expect(slotRowTime(holder, NOW, "holder")).toBe("holding 3m");
		expect(slotRowTime(waiter, NOW, "queued")).toBe("waiting 5m");
		expect(slotClassLabel("suite")).toBe("full tests");
		expect(slotClassLabel("mutation")).toBe("mutation tests");
	});
});

// The top bar's test-slot view model (OTTR-1670). Pure shaping only: the frame
// (src/types.ts GateSlotFrame) carries every holder, the ordered queue and the
// suite-slot capacity; this module turns it into the chip's numbers, the
// popover's rows and the warning decision. Times render from the caller's
// clock (`now`), so nothing here re-renders on its own — the board's 30 s tick
// and every state push drive it (no new poll loop, OTTR-1670).
import type { GateSlotFrame, GateSlotSlotRow } from "../types.ts";
import { duration } from "./time.ts";

/** A slot reserved for a card that has not started warns after this long. The
 *  board's claim reap clears the stamp at 10 minutes, so the limit must sit
 *  below it or the warning could never show. */
export const SLOT_RESERVED_WARN_MS = 5 * 60_000;
/** A mutation run holding a slot warns after this long (mutation runs are the
 *  long gates; a full suite finishes in minutes). */
export const SLOT_MUTATION_WARN_MS = 2 * 3_600_000;

/** The chip's numbers and warning state. */
export interface GateSlotChip {
	used: number;
	total: number;
	waiting: number;
	/** Waiters the scheduler already handed a freed slot to (claimedAt set). */
	reserved: number;
	level: "ok" | "warn";
	/** First warning's plain reason, or null. Text, never color alone. */
	reason: string | null;
}

/** The chip model for one frame at `now`. Waiters count toward `waiting`;
 *  reserved ones also count there. Warning: a reserved-but-not-started row
 *  past SLOT_RESERVED_WARN_MS, or a mutation holder past
 *  SLOT_MUTATION_WARN_MS (holders checked first-acquired first). */
export function gateSlotChip(frame: GateSlotFrame, now: number): GateSlotChip {
	const holders = frame.rows.filter((r) => r.kind === "holder");
	const waiters = frame.rows.filter((r) => r.kind === "queued");
	const reserved = waiters.filter((r) => r.claimedAt !== null);
	let reason: string | null = null;
	const lateReserved = reserved.find(
		(r) => r.claimedAt !== null && now - r.claimedAt > SLOT_RESERVED_WARN_MS,
	);
	if (lateReserved?.claimedAt != null) {
		reason = `reserved for ${lateReserved.task} ${duration(now - lateReserved.claimedAt)} without starting`;
	} else {
		const lateMutation = holders.find(
			(r) => r.class === "mutation" && now - r.at > SLOT_MUTATION_WARN_MS,
		);
		if (lateMutation !== undefined) {
			reason = `a mutation test has held a test slot for ${duration(now - lateMutation.at)}`;
		}
	}
	// A mutation run blocks every slot of the gate, so it counts as all of
	// them: on a two-slot host the chip reads 2/2 while the run holds.
	const mutationHeld = holders.some((r) => r.class === "mutation");
	return {
		used: mutationHeld ? frame.slots : holders.length,
		total: frame.slots,
		waiting: waiters.length,
		reserved: reserved.length,
		level: reason === null ? "ok" : "warn",
		reason,
	};
}

/** Holder rows, acquired order as shipped. */
export function gateSlotHolders(frame: GateSlotFrame): GateSlotSlotRow[] {
	return frame.rows.filter((r) => r.kind === "holder");
}

/** Waiter rows in queue order as shipped. Accepts the frame or a pre-split
 *  rows array, so the popover can filter either shape with one call. */
export function gateSlotWaiters(
	rows: GateSlotSlotRow[] | GateSlotFrame,
): GateSlotSlotRow[] {
	const list = Array.isArray(rows) ? rows : rows.rows;
	return list.filter((r) => r.kind === "queued");
}

/** Plain class words, never "gate slot": "full tests" | "mutation tests". */
export function slotClassLabel(cls: GateSlotSlotRow["class"]): string {
	return cls === "suite" ? "full tests" : "mutation tests";
}

/** A row's link text: the id and the title together ("OTTR-1670 Show test
 *  slot users"), the id alone when the board serves no title (a card outside
 *  the loaded window stays named and linked). */
export function slotRowName(row: GateSlotSlotRow): string {
	return row.title === null ? row.task : `${row.task} ${row.title}`;
}

/** Glues a duration's number-unit pairs to one unwrappable chunk ("3h 0m"):
 *  the popover's narrow column otherwise strands the trailing pair on its own
 *  line. Call it on the time part only — a card title's numbers keep their
 *  breakable spaces, so a long numeric title can still wrap (OTTR-1670
 *  review round 3). */
export function keepDurations(text: string): string {
	return text.replace(/ (?=\d)/g, "\u00a0");
}

/** Elapsed words for a row at `now`: "holding 3m" / "waiting 5m". The caller
 *  picks the verb, so a popover section controls its own wording. */
export function slotRowTime(
	row: GateSlotSlotRow,
	now: number,
	kind: "holder" | "queued",
): string {
	return `${kind === "holder" ? "holding" : "waiting"} ${duration(now - row.at)}`;
}

/** A reserved waiter's popover line: `reserved for <id>, not started for
 *  <duration>`. Null when the row holds no reservation (holders ship
 *  claimedAt null, so they never read as reserved). */
export function slotReservedText(
	row: GateSlotSlotRow,
	now: number,
): string | null {
	if (row.claimedAt === null) return null;
	return `reserved for ${row.task}, not started for ${duration(now - row.claimedAt)}`;
}

// The state frame's test-slot view (OTTR-1670). One atomic global-store read
// (GlobalStore.gateSlotFullState) maps to flat rows the UI renders in order:
// holders first (oldest acquired first, the read's own order), then the queue
// (oldest requested first). Titles resolve from the frame's own card index
// (allCards): a project the board no longer serves cannot contribute one, so
// its row ships title null and the UI shows the id alone.
import type { GateSlotClass } from "./gateSlot.ts";
import type { GateSlotFrame, GateSlotSlotRow } from "./types.ts";

export function buildGateSlotFrame(
	// Structural slice of GlobalStore.gateSlotFullState(): the fields the frame
	// needs, so the builder stays decoupled from the store class.
	full: {
		view: {
			queue: Array<{
				project: string;
				task: string;
				class: GateSlotClass;
				requestedAt: number;
				claimedAt: number | null;
			}>;
		};
		holders: Array<{
			project: string;
			task: string;
			class: GateSlotClass;
			acquiredAt: number;
		}>;
		suiteSlots: number;
	},
	titles: ReadonlyMap<string, string>,
): GateSlotFrame {
	return {
		slots: full.suiteSlots,
		rows: [
			...full.holders.map(
				(h): GateSlotSlotRow => ({
					kind: "holder",
					project: h.project,
					task: h.task,
					class: h.class,
					at: h.acquiredAt,
					claimedAt: null,
					title: titles.get(`${h.project}/${h.task}`) || null,
				}),
			),
			...full.view.queue.map(
				(q): GateSlotSlotRow => ({
					kind: "queued",
					project: q.project,
					task: q.task,
					class: q.class,
					at: q.requestedAt,
					claimedAt: q.claimedAt,
					title: titles.get(`${q.project}/${q.task}`) || null,
				}),
			),
		],
	};
}

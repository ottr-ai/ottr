// OTTR-1365: the board's wiring of the supervisor's main checkout pass
// (docs/specs/main-checkout-guard.md section 2). Kept apart from server.ts so the real git
// sequence tests run the exact ops the board runs.
import {
	abortOperation,
	inspectMainCheckout,
	removeStaleLock,
} from "./mainCheckout.ts";
import type { MainCheckoutOps } from "./supervisor.ts";
import {
	fixLayoutOwners,
	layoutOwnerDrift,
	projectTurnUid,
} from "./turnUid.ts";
import { recordLandedReceipt, serverMergePush } from "./worktree.ts";

/** The main checkout ops over the board's shared project entries. A push goes the way
 * of the Push to origin route (POST /api/projects/:project/push-main): serverMergePush
 * with no task branch, no lease and the pinned origin URL, which refuses an unpinned
 * origin itself. A pushed result clears the entry's mainUnpushed flag like that route. */
export function mainCheckoutOps(
	projects: ReadonlyMap<string, { mainUnpushed: boolean }>,
): MainCheckoutOps {
	return {
		inspect: inspectMainCheckout,
		abort: abortOperation,
		removeLock: removeStaleLock,
		ownerDrift: (project, mainPath) =>
			layoutOwnerDrift(mainPath, projectTurnUid(project)),
		fixOwners: (project, mainPath) =>
			fixLayoutOwners(mainPath, projectTurnUid(project)),
		mainHoldTip: (store) => store.getMainHoldTip(),
		async push(e) {
			if (e.target === null) return { status: "failed", error: "no target" };
			let landedTip: string | null = null;
			const r = await serverMergePush(
				e.path,
				e.path,
				e.target,
				"",
				null,
				(await e.store.getSettings()).originUrl,
				false,
				(tip) => {
					landedTip = tip;
				},
			);
			if (r.status === "pushed") {
				const entry = projects.get(e.name);
				if (entry !== undefined) entry.mainUnpushed = false;
				// OTTR-1412: this push is the board's own landed push; the exact
				// tip it published earns its receipt through the shared helper, so
				// a push that provably extends the operator's accepted tip
				// supersedes the floor instead of stranding the tip unreceipted.
				if (landedTip !== null)
					await recordLandedReceipt(e.store, e.path, e.target, landedTip);
			}
			return r;
		},
	};
}

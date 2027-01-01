import { SMALL_FINDINGS_TITLE } from "../scheduler.ts";
import type { Task } from "../types.ts";

/** True for the collecting card that holds the small findings of the merged card `id`
 * (docs/specs/work-check.md). */
export function holdsSmallFindingsOf(
	card: Pick<Task, "prompt">,
	id: string,
): boolean {
	return (
		card.prompt.startsWith(SMALL_FINDINGS_TITLE) &&
		card.prompt.includes(`\n\nCard #${id} (`)
	);
}

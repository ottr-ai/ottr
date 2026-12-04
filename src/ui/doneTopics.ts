import type { DoneTopicRow } from "../types.ts";

/** The grouping of the Done-by-topic page (docs/specs/done-by-topic.md, "Groups"). A topic
 * key is always trimmed and lowercase, so these keys with a leading space can never collide
 * with a real topic: a topic named "No topic" or "Cancelled" stays its own group. */
export const NO_TOPIC_KEY = " NO_TOPIC";
export const CANCELLED_KEY = " CANCELLED";

export interface DoneTopicGroup {
	key: string;
	label: string;
	rows: DoneTopicRow[];
}

const idCompare = new Intl.Collator("en", { numeric: true }).compare;
const keyCompare = new Intl.Collator("en").compare;

/** The page's row order: newest landing first, then the larger card id, compared
 * numeric-aware so OTTR-100 comes before OTTR-99. */
export function compareDoneRows(a: DoneTopicRow, b: DoneTopicRow): number {
	return b.landedAt - a.landedAt || idCompare(b.id, a.id);
}

/** Groups settled rows by topic: topic groups A to Z by label (case-insensitive), then
 * "No topic" for null or blank topics, then "Cancelled" for every cancelled row whatever
 * its topic. Each group's label is the trimmed topic of its first row in compareDoneRows
 * order. An empty special group is omitted. */
export function groupDoneTopics(
	rows: readonly DoneTopicRow[],
): DoneTopicGroup[] {
	const byKey = new Map<string, DoneTopicGroup>();
	for (const row of [...rows].sort(compareDoneRows)) {
		const topic = row.topic?.trim() ?? "";
		const [key, label] = row.cancelled
			? [CANCELLED_KEY, "Cancelled"]
			: topic === ""
				? [NO_TOPIC_KEY, "No topic"]
				: [topic.toLowerCase(), topic];
		const group = byKey.get(key);
		if (group === undefined) byKey.set(key, { key, label, rows: [row] });
		else group.rows.push(row);
	}
	// A topic key is its label lowercased, so the key order is the case-insensitive A to Z
	// order of the labels.
	const topics = [...byKey.values()]
		.filter((g) => g.key !== NO_TOPIC_KEY && g.key !== CANCELLED_KEY)
		.sort((a, b) => keyCompare(a.key, b.key));
	const special = [byKey.get(NO_TOPIC_KEY), byKey.get(CANCELLED_KEY)].filter(
		(g): g is DoneTopicGroup => g !== undefined,
	);
	return [...topics, ...special];
}

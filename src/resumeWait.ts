// report_outcome's resume fields (docs/specs/resume-waits.md): a leaf module (no
// imports), shared by the board's settle, its resume-target route, and the tracker
// extension, which validates the fields inside the turn (OTTR-1474).

/** OTTR-1401: the farthest ahead a needs_you park's resumeAfter may sit (docs/specs/resume-waits.md). */
export const RESUME_AFTER_CAP_MS = 14 * 24 * 60 * 60 * 1000;

/** The ISO 8601 shapes report_outcome's resumeAfter accepts: a plain date or a date-time
 * with an explicit zone (`Z` or `±HH:MM`). A zoneless date-time is refused: the worker's
 * zone is not the board's. Capture groups feed the calendar check. */
const RESUME_AFTER_RE =
	/^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|z|[+-]\d{2}:\d{2}))?$/;

/** Days in a month, leap years included: every 4th year except century years not
 * divisible by 400. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Validates one report_outcome resumeAfter against `now` (pure, docs/specs/resume-waits.md):
 * `at` is the epoch ms (a date-only value parses as UTC midnight), `invalid` names a value
 * outside the accepted shapes, with impossible calendar parts, or one Date.parse cannot
 * read (`2026-02-30` must not roll over into March), `distant` a time more than the cap
 * ahead. A past or present time is valid and resumes at the next tick. */
export function parseResumeAfter(
	value: string,
	now: number,
): { ok: true; at: number } | { ok: false; why: "invalid" | "distant" } {
	const m = RESUME_AFTER_RE.exec(value);
	if (m === null) return { ok: false, why: "invalid" };
	const year = Number(m[1]);
	const month = Number(m[2]);
	const day = Number(m[3]);
	if (month < 1 || month > 12) return { ok: false, why: "invalid" };
	const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const monthDays = month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] ?? 0);
	if (day < 1 || day > monthDays) return { ok: false, why: "invalid" };
	if (m[4] !== undefined && m[5] !== undefined) {
		const hour = Number(m[4]);
		const minute = Number(m[5]);
		const second = m[6] !== undefined ? Number(m[6]) : 0;
		if (hour > 23 || minute > 59 || second > 59)
			return { ok: false, why: "invalid" };
	}
	const at = Date.parse(value);
	if (!Number.isFinite(at)) return { ok: false, why: "invalid" };
	if (at > now + RESUME_AFTER_CAP_MS) return { ok: false, why: "distant" };
	return { ok: true, at };
}

/** One resume field as given: the trimmed value, or undefined when it is absent or
 * blank. A blank field is a harmless form of "no wait" (AGEN-159 and CLIP-271 parked on
 * `resumeAfter: ""`), so it counts as absent. */
export function givenResumeField(
	value: string | undefined,
): string | undefined {
	const t = value?.trim() ?? "";
	return t === "" ? undefined : t;
}

/** The ids a resumeWhenDone value may mean, in lookup order: the value without its
 * leading `#` marks and surrounding blanks, then its upper-case form (VELV-415 parked
 * on `#velv-414`). The exact form goes first: legacy hex ids are lower case. */
export function resumeIdCandidates(value: string): string[] {
	const id = value.replace(/^[\s#]+/, "").trim();
	const upper = id.toUpperCase();
	return upper === id ? [id] : [id, upper];
}

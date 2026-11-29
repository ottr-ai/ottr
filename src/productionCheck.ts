// OTTR-1367: production checks (docs/specs/production-check.md).
import {
	PRODUCTION_NOTICE_KINDS,
	type ProductionCheck,
	type ProductionNoticeKind,
} from "./types.ts";

const PATTERN_MIN = 3;
const PATTERN_MAX = 200;

/** How long the watch window stays open after it opened (the server pass and the drawer). */
export const WATCH_MS = 48 * 3600_000;

/** The only parser of a production check from untrusted input (a request body, a tool call,
 * a stored column): the normalized check, or an error string. Never throws. */
export function parseProductionCheck(
	value: unknown,
): ProductionCheck | { error: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { error: "productionCheck must be an object" };
	const o = value as Record<string, unknown>;
	const keys = Object.keys(o).sort().join(",");
	if (o.kind === "notice") {
		if (keys !== "kind,notice")
			return { error: "a notice productionCheck holds only kind and notice" };
		if (
			typeof o.notice !== "string" ||
			!(PRODUCTION_NOTICE_KINDS as readonly string[]).includes(o.notice)
		)
			return {
				error: `productionCheck.notice must be one of ${PRODUCTION_NOTICE_KINDS.join(", ")}`,
			};
		return { kind: "notice", notice: o.notice as ProductionNoticeKind };
	}
	if (o.kind === "needsReason" || o.kind === "log") {
		if (keys !== "kind,pattern")
			return {
				error: `a ${o.kind} productionCheck holds only kind and pattern`,
			};
		if (typeof o.pattern !== "string")
			return { error: "productionCheck.pattern must be a string" };
		const pattern = o.pattern.trim();
		if (pattern.length < PATTERN_MIN || pattern.length > PATTERN_MAX)
			return {
				error: `productionCheck.pattern must hold ${PATTERN_MIN} to ${PATTERN_MAX} characters`,
			};
		if (/[\r\n]/.test(pattern))
			return { error: "productionCheck.pattern must be one line" };
		return { kind: o.kind, pattern };
	}
	return { error: "productionCheck.kind must be needsReason, log or notice" };
}

/** The hint a P0 or P1 card without a production check gets (API and drawer). */
export const PRODUCTION_CHECK_HINT =
	"P0 and P1 fix cards should carry a production check (docs/specs/production-check.md).";

/** Whether a card gets the hint: P0 or P1 and no production check. */
export function needsProductionCheckHint(t: {
	priority: string | null;
	productionCheck: ProductionCheck | null;
}): boolean {
	return (
		(t.priority === "P0" || t.priority === "P1") && t.productionCheck === null
	);
}

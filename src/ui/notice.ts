/** The bell line's notice-text helpers, DOM-free so server-side tests import
 *  them without the UI module's window state (OTTR-1097). */

/** True for a whitespace-delimited token whose shape is host detail the collapsed
 * line must not carry (OTTR-1084): a path (holds "/", but an http(s) link stays),
 * a CLI flag ("-d", "--no-deps"), or a container-style name ("ottr-worker-1").
 * Card refs ("OTTR-1071", "ottr#OTTR-1071") match no shape. The tests run on the
 * token's bare core: sentence punctuation and brackets ride on the token
 * ("ottr-worker-1.", "(alate-seed-2)") and must not hide the shape from the
 * anchored tests. */
function isNoticeDetailToken(token: string): boolean {
	const core = token.replace(/^[^\w/@#-]+/, "").replace(/[^\w/@#-]+$/, "");
	if (/^https?:\/\//i.test(core)) return false;
	if (core.includes("/")) return true;
	if (/^-{1,2}[a-zA-Z0-9]/.test(core)) return true;
	return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+$/.test(core);
}

/** A notice line's collapsed copy: detail tokens gone, repeated spaces
 * collapsed, and a connector word popped with a removed token so the line does
 * not end on a dangling preposition ("in /opt/x" goes as a unit). The line's
 * leading label token ("ottr:", "app-2:", "worker-1:") names who has the fault
 * and stays even when its shape matches a container name (OTTR-1626); a first
 * token that holds "/" is still a path and goes. A removed token keeps its
 * trailing punctuation so its sentence end survives and the next sentence does
 * not merge into it; that punctuation drops when no kept word precedes it (a
 * line of detail tokens alone strips empty). */
function stripNoticeTokens(line: string): string {
	let out = "";
	// An arrow between two paths only relates them, so it goes with them.
	const prose = line.replace(/(\/\S*) -> (?=\S*\/)/g, "$1 ");
	let first = true;
	for (const token of prose.split(/\s+/)) {
		if (token === "") continue;
		const label = first && token.endsWith(":") && !token.includes("/");
		first = false;
		if (!label && isNoticeDetailToken(token)) {
			const punct = /[.,;:!?]+$/.exec(token)?.[0] ?? "";
			const head = out.slice(out.lastIndexOf(" ") + 1);
			if (
				out.includes(" ") &&
				/^(?:in|of|at|on|from|with|to|for|by|into|under|via)$/.test(head)
			)
				out = out.slice(0, out.lastIndexOf(" "));
			if (out !== "" && punct !== "") out += punct;
			continue;
		}
		out += (out === "" ? "" : " ") + token;
	}
	return out;
}

/** The source tag of the board's own server findings (src/supervisor.ts). */
const SERVER = "server: ";

/** The collapsed form of a bell entry's text: the first line, stripped of host
 * detail first (stripNoticeTokens) so no cut point can still carry a path or
 * flag, then the "server: " tag dropped (OTTR-1590; a project or worker label
 * says which one is at fault and stays), then cut at the end of its first
 * sentence when more sentence follows. A colon never ends that sentence: it
 * introduces content, so a cut there leaves only a label or a dangling clause.
 * Then capped at maxChars on a word boundary with an ellipsis. The cap is for
 * the update script's flattened records, which hold no line break to cut at
 * (SeedFailedLine passes 160); the default leaves the line uncapped. A line
 * that strips empty returns "". Whatever this drops, the entry's Details
 * disclosure must carry. */
export function shortNoticeText(
	text: string,
	maxChars = Number.POSITIVE_INFINITY,
): string {
	const nl = text.indexOf("\n");
	const line = nl < 0 ? text : text.slice(0, nl);
	const stripped = stripNoticeTokens(line);
	let out = stripped.startsWith(SERVER)
		? stripped.slice(SERVER.length)
		: stripped;
	for (let i = 0; i < out.length - 1; i++) {
		const ch = out[i];
		if (
			ch !== undefined &&
			".!?;".includes(ch) &&
			out[i + 1] === " " &&
			out.slice(i + 2).trim() !== ""
		) {
			out = out.slice(0, i + 1);
			break;
		}
	}
	if (Number.isFinite(maxChars) && out.length > maxChars) {
		// Cut at the last whole word that fits; a single word past the cap
		// hard-cuts mid-word, since there is no boundary to cut at.
		const space = out.lastIndexOf(" ", maxChars);
		out =
			space < 0
				? `${out.slice(0, maxChars)}…`
				: `${out.slice(0, space).trimEnd()}…`;
	}
	return out;
}

/** The supervisor's repair prefix on a server warning (src/supervisor.ts). */
const REPAIRED = "repaired: ";

/** A supervisor repair warning ("repaired: <project>: <finding>. <note>") split
 * into its project and the collapsed first sentence of the finding; null for
 * any other warning. The bell shows these instead of the bare "repaired:" label
 * that shortNoticeText would cut the line to (OTTR-1485). */
export function repairNotice(
	text: string,
): { project: string; short: string } | null {
	if (!text.startsWith(REPAIRED)) return null;
	const rest = text.slice(REPAIRED.length);
	const colon = rest.indexOf(": ");
	if (colon <= 0) return null;
	const project = rest.slice(0, colon);
	if (/\s/.test(project)) return null;
	const short = shortNoticeText(rest.slice(colon + 2));
	return short === "" ? null : { project, short };
}

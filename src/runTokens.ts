import { createHash, randomBytes } from "node:crypto";
import { readTokenFile, writeTokenFile } from "./tokenFile.ts";

/** What one per-run board credential opens: the run's own card in its own project. */
export interface RunGrant {
	project: string;
	taskId: string;
	/** A canary turn's grant (docs/specs/post-roll-canary.md): the sync gate answers
	 * `{ canary: true }` and runs no sync. */
	canary?: boolean;
	/** OTTR-1387: the turn row this grant binds. The token is issued before
	 * store.startTurn, so bindTurn attaches the id after the row lands; the
	 * gate-slot routes take the caller's turn from here, never from the card's
	 * current open turn. */
	turn?: number;
	/** A project supervisor's run: the token opens the route of its tools and no other. */
	supervisor?: true;
}

/** A grant with the digest of the board token (OTTR_BOARD_TOKEN) its run carries beside it. */
interface Issued {
	grant: RunGrant;
	board: string;
}

/** Both a raw token (32 bytes hex) and its sha256 digest are 64 lowercase hex chars. */
const HEX64 = /^[0-9a-f]{64}$/;

function digest(raw: string): string {
	return createHash("sha256").update(raw).digest("hex");
}

function isTurnOf(
	grant: RunGrant,
	project: string,
	taskId: string,
	turn: number,
): boolean {
	return (
		grant.project === project && grant.taskId === taskId && grant.turn === turn
	);
}

/** One entry of the file: a grant with its turn; null for any other shape. */
function parseIssued(v: unknown): Issued | null {
	if (typeof v !== "object" || v === null) return null;
	const { project, taskId, turn, board, supervisor } = v as Record<
		string,
		unknown
	>;
	if (
		typeof project !== "string" ||
		typeof taskId !== "string" ||
		typeof turn !== "number" ||
		typeof board !== "string"
	)
		return null;
	return {
		grant: Object.freeze({
			project,
			taskId,
			turn,
			...(supervisor === true && { supervisor }),
		}),
		board,
	};
}

/**
 * Per-run board credentials for the sandbox endpoint (OTTR-1197). One boot token
 * per boot sits in every classic run's env, so it cannot bind a sandbox request
 * to the calling run's card: any run could name any qualifying card in any
 * project. Each classic run therefore also carries a token issued at dispatch
 * and bound to its project and task id (like a VM token, OTTR-532); the sandbox
 * endpoint checks it against the request body before it touches the store.
 *
 * A worker run can outlive the server that started it (OTTR-1729). So `file` (server-only,
 * like the one of VmTokens) keeps the sha256 digests of the newest run of each card. The next
 * boot honors none of them by itself: takeOver names the turn whose run goes on, and
 * revokeTurn ends its credentials with it. `file: null` keeps everything in memory.
 */
export class RunTokens {
	private readonly grants = new Map<string, Issued>();
	/** What the boot before this one left in the file. */
	private readonly earlier = new Map<string, Issued>();
	private readonly file: string | null;
	/** Digest of this boot's board token. */
	private readonly board: string;

	constructor(
		opts: { file: string | null; boardToken: string } = {
			file: null,
			boardToken: "",
		},
	) {
		this.file = opts.file;
		this.board = digest(opts.boardToken);
		if (this.file === null) return;
		for (const [k, v] of readTokenFile(this.file, "run token")) {
			const issued = parseIssued(v);
			if (issued !== null) this.earlier.set(k, issued);
		}
	}

	/** A fresh raw token (32 random bytes, hex) for `grant`. */
	issue(grant: RunGrant): string {
		if (grant.project.trim() === "" || grant.taskId.trim() === "")
			throw new Error("a run grant needs a project and a task id");
		const raw = randomBytes(32).toString("hex");
		this.grants.set(digest(raw), {
			grant: Object.freeze({ ...grant }),
			board: this.board,
		});
		return raw;
	}

	/** The grant of a live token; null for a missing, malformed or unknown one. */
	check(raw: string | null | undefined): RunGrant | null {
		// Malformed input never reaches the hash: only an issued token's shape can match.
		if (typeof raw !== "string" || !HEX64.test(raw)) return null;
		return this.grants.get(digest(raw))?.grant ?? null;
	}

	/**
	 * OTTR-1387: binds the grant to its turn row's id, once the row exists.
	 * Only a grant without a turn binds: a second bind with another turn returns
	 * false and changes nothing, so a predecessor's token can never adopt its
	 * replacement's identity. A same-turn rebind is a no-op. Unknown or
	 * malformed raws return false.
	 */
	bindTurn(raw: string, turn: number): boolean {
		const g = this.check(raw);
		if (g === null) return false;
		if (g.turn === turn) return true;
		if (g.turn !== undefined) return false;
		this.grants.set(digest(raw), {
			grant: Object.freeze({ ...g, turn }),
			board: this.board,
		});
		this.save();
		return true;
	}

	/** The run of this turn goes on from an earlier boot: its credentials open its card again. */
	takeOver(project: string, taskId: string, turn: number): void {
		for (const [k, v] of this.earlier)
			if (isTurnOf(v.grant, project, taskId, turn)) this.grants.set(k, v);
	}

	/** Ends the credentials of one turn's run. */
	revokeTurn(project: string, taskId: string, turn: number): void {
		for (const [k, v] of this.grants)
			if (isTurnOf(v.grant, project, taskId, turn)) this.grants.delete(k);
		this.save();
	}

	/** True for the board token of an earlier boot, while a run that carries it goes on here. */
	isEarlierBoardToken(raw: string): boolean {
		const d = digest(raw);
		for (const { board } of this.grants.values())
			if (board === d && board !== this.board) return true;
		return false;
	}

	/** One card never has two live runs, so the file holds the newest turn of each card. */
	private save(): void {
		if (this.file === null) return;
		const newest = new Map<string, [string, Issued]>();
		for (const [k, v] of this.grants) {
			const { project, taskId, turn } = v.grant;
			if (turn === undefined) continue;
			const card = `${project}/${taskId}`;
			if (turn >= (newest.get(card)?.[1].grant.turn ?? 0))
				newest.set(card, [k, v]);
		}
		writeTokenFile(
			this.file,
			"run token",
			[...newest.values()].map(([k, v]) => [k, { ...v.grant, board: v.board }]),
		);
	}
}

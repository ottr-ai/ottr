// Limited API keys (docs/specs/api-keys.md): key material, the runtime directory and the
// rate limits. The HTTP API that accepts these keys is src/apiV1.ts.

import { createHash, randomBytes } from "node:crypto";
import { RequestLimiter } from "./auth.ts";
import type { ApiKeyLevel, ApiKeyRow, GlobalStore } from "./globalStore.ts";
import type { Task } from "./types.ts";

/** The raw key's marker prefix; secret scanners find a leaked key by it. */
const API_KEY_PREFIX = "ottr_";
/** `ottr_` plus 8 raw characters: all that the key list ever shows. */
const KEY_PREFIX_CHARS = 13;
/** The project list entry that stands for every project, future ones included. */
export const ALL_PROJECTS = "*";

/** Each level includes the one before. */
export const LEVEL_RANK: Record<ApiKeyLevel, number> = {
	read: 0,
	write: 1,
	operate: 2,
};

/** The name goes into quoted one-line texts on cards, so a quote, a line break or a
 * control character would let a name forge such a line. */
export const KEY_NAME_RE = /^[^\p{C}\p{Zl}\p{Zp}"]{1,80}$/u;

/** Only this hash is stored and compared, never the raw key. */
export function hashKey(raw: string): string {
	return createHash("sha256").update(raw).digest("hex");
}

/** Mints one key; `raw` is shown once and then gone. */
export function newApiKey(): {
	id: string;
	raw: string;
	keyPrefix: string;
	keyHash: string;
} {
	const raw = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
	return {
		id: `ak${randomBytes(12).toString("hex")}`,
		raw,
		keyPrefix: raw.slice(0, KEY_PREFIX_CHARS),
		keyHash: hashKey(raw),
	};
}

/** What one request may do. Bound once at the auth step and passed on: a handler never
 * reads the key again, so a revoke applies from the next request. */
export interface KeyGrant {
	id: string;
	name: string;
	level: ApiKeyLevel;
	/** `["*"]` for every project. */
	projects: readonly string[];
}

type Links = Pick<Task, "keyLimited" | "followUpOf" | "followUpOfProject">;
type Row = Links & { id: string };

/** True when a limited key wrote to this card, or to a card that it follows: the runs of
 * such a card reach only their own project (docs/specs/api-keys.md "Turns"). Every card
 * that an agent or the board files from a card links to it, so no write copies the mark. */
export async function keyLimited(
	projects: ReadonlyMap<
		string,
		{ store: { getTask(id: string): Promise<Links | null> } }
	>,
	project: string,
	id: string,
): Promise<boolean> {
	const seen = new Set<string>();
	for (;;) {
		const at = `${project}/${id}`;
		if (seen.has(at)) return false;
		seen.add(at);
		const card = (await projects.get(project)?.store.getTask(id)) ?? null;
		if (card?.keyLimited === true) return true;
		if (card === null || card.followUpOf === null) return false;
		project = card.followUpOfProject ?? project;
		id = card.followUpOf;
	}
}

/** The patch that marks a card which gets a text of a limited key. The first mark also ends
 * the session: it can hold files of other projects, and the key could ask for them. */
export function keyMark(
	card: Pick<Task, "keyLimited"> | null,
): Pick<Task, "keyLimited" | "freshSession"> {
	return {
		keyLimited: true,
		...(card?.keyLimited !== true && { freshSession: true }),
	};
}

/** The ids of the marked cards of one project. For a card that the board builds from the
 * texts of other cards and that has no parent link to them. Read it before a store
 * transaction: a parent link can lead into the store of another project. */
export async function keyLimitedCards(
	projects: ReadonlyMap<string, { store: { listTasks(): Promise<Row[]> } }>,
	project: string,
): Promise<Set<string>> {
	// One list for each project that a link reaches: single reads took 300 ms on the real board.
	const lists = new Map<string, Promise<Map<string, Links>>>();
	const list = (name: string, store: { listTasks(): Promise<Row[]> }) => {
		const known =
			lists.get(name) ??
			store.listTasks().then((rows) => new Map(rows.map((r) => [r.id, r])));
		lists.set(name, known);
		return known;
	};
	const listed = new Map(
		[...projects].map(([name, { store }]) => [
			name,
			{
				store: {
					getTask: async (id: string) =>
						(await list(name, store)).get(id) ?? null,
				},
			},
		]),
	);
	const own = projects.get(project);
	const marked = new Set<string>();
	if (own === undefined) return marked;
	for (const id of (await list(project, own.store)).keys())
		if (await keyLimited(listed, project, id)) marked.add(id);
	return marked;
}

export type KeyRefusal =
	| "missing_key"
	| "invalid_scheme"
	| "unknown_key"
	| "revoked_key"
	| "expired_key";

/** At most one last-used write per key in this time. */
const TOUCH_THROTTLE_MS = 60_000;

/** The stored keys in memory. Create and revoke change one entry in the store and here;
 * nothing ever reloads the whole list, so no stale copy can revive a revoked key. */
export class KeyDirectory {
	readonly #byHash: Map<string, ApiKeyRow>;

	constructor(
		private readonly store: Pick<
			GlobalStore,
			"createApiKey" | "revokeApiKey" | "touchApiKey"
		>,
		rows: readonly ApiKeyRow[],
	) {
		this.#byHash = new Map(rows.map((row) => [row.keyHash, row]));
	}

	/** Oldest first, revoked and expired keys included. */
	list(): ApiKeyRow[] {
		return [...this.#byHash.values()];
	}

	async create(row: ApiKeyRow): Promise<void> {
		await this.store.createApiKey(row);
		this.#byHash.set(row.keyHash, row);
	}

	/** False for an unknown id; a second revoke keeps the first time. The entry changes
	 * before the store write, so the key is dead even when that write fails. */
	async revoke(id: string, at: number): Promise<boolean> {
		const row = this.list().find((r) => r.id === id);
		if (row === undefined) return false;
		row.revokedAt ??= at;
		await this.store.revokeApiKey(id, row.revokedAt);
		return true;
	}

	/** Reads the Authorization header: the key's grant, or the code of the refusal. */
	resolve(
		header: string | null,
		now: number,
	): { grant: KeyGrant } | { refused: KeyRefusal } {
		if (header === null) return { refused: "missing_key" };
		const raw = /^Bearer +(\S+)$/i.exec(header)?.[1];
		if (raw === undefined) return { refused: "invalid_scheme" };
		const row = this.#byHash.get(hashKey(raw));
		if (row === undefined) return { refused: "unknown_key" };
		if (row.revokedAt !== null) return { refused: "revoked_key" };
		if (row.expiresAt !== null && row.expiresAt <= now)
			return { refused: "expired_key" };
		const { id, name, level, projects } = row;
		return { grant: { id, name, level, projects } };
	}

	/** Stamps the last use, throttled. */
	async touch(id: string, now: number): Promise<void> {
		const row = this.list().find((r) => r.id === id);
		if (row === undefined || now - (row.lastUsedAt ?? 0) < TOUCH_THROTTLE_MS)
			return;
		row.lastUsedAt = now;
		await this.store.touchApiKey(id, now);
	}
}

/** Two separate budgets: requests per valid key, and failed attempts per source. A failed
 * attempt never counts against a key, and neither shares a bucket with the login limiter. */
export class KeyLimiters {
	readonly #requests = new RequestLimiter(60_000, 240, Number.MAX_SAFE_INTEGER);
	readonly #failures = new RequestLimiter(
		15 * 60_000,
		60,
		Number.MAX_SAFE_INTEGER,
	);

	request(keyId: string, now: number) {
		return this.#requests.admit(keyId, now);
	}

	failure(source: string, now: number) {
		return this.#failures.admit(source, now);
	}
}

// Quota-aware dispatch (docs/specs/quota-aware-dispatch.md): which model a dispatch point
// runs, given the quota report and the role's fallback chain. Pure; the UI never imports it.
import { providerOf, usageReset } from "./quota.ts";
import type { QuotaLimit } from "./types.ts";

/** One dispatch point's candidates: the chain key, the primary model, and the chain. */
export interface DispatchChain {
	key: string;
	primary: string | null;
	chain: readonly string[];
}

/** The model of a work, merge, or retro turn before the session and role fallbacks: the card's model, else the project's default model setting. */
export const cardOrProjectModel = (
	cardModel: string | null,
	projectDefault: string | null | undefined,
): string | null => cardModel?.trim() || projectDefault?.trim() || null;

/** The chain key of a work, merge, or retro turn: the card model, else the project's default model, else the default role. */
export const turnChainKey = (
	cardModel: string | null,
	projectDefault?: string | null,
): string => cardOrProjectModel(cardModel, projectDefault) ?? "default";

/** The candidates for `key`: the role's selector, else the key itself when it is a model
 * selector, else the default role; the chain is that primary, then
 * `retry.fallbackChains[key]`. The primary leads the chain so that a dispatch whose own
 * primary differs (a resume on a saved fallback, a run that died on a fallback) can return
 * to the role model; pickDispatchModel skips the entry that equals its own primary. */
export function dispatchChain(
	key: string,
	roles: Readonly<Record<string, string | undefined>>,
	chains: Readonly<Record<string, readonly string[] | undefined>>,
): DispatchChain {
	const primary =
		roles[key] ?? (providerOf(key) !== null ? key : (roles.default ?? null));
	const chain = chains[key] ?? [];
	return {
		key,
		primary,
		chain: primary === null ? chain : [primary, ...chain],
	};
}

/** A blocked candidate: its provider's binding window and reset. A null reset: a run stopped
 * at the provider's usage limit while the report named no reset for it (OTTR-1371). */
export interface BlockedEntry {
	model: string;
	provider: string;
	resetsAt: number | null;
	window: string | null;
}

/** What a dispatch point does: run the primary, run a fallback, or hold. */
export type QuotaPick =
	| { hold: false; model: string | null; fallback: null }
	| { hold: false; model: string; fallback: BlockedEntry }
	| {
			hold: true;
			provider: string;
			resetsAt: number;
			window: string | null;
	  };

/** The pick: the primary while it is not blocked (or the report is unknown); else the first
 * chain entry with a provider part, other than the primary, that is not blocked; else a
 * hold until the earliest reset over the blocked candidates. `fallback` names the blocked
 * primary. A report silent for a provider counts as quota left. */
export function pickDispatchModel(
	limits: readonly QuotaLimit[] | null,
	primary: string | null,
	chain: readonly string[],
	now: number,
): QuotaPick {
	type Known = BlockedEntry & { resetsAt: number };
	const blockedAt = (model: string): Known | null => {
		const r = usageReset(limits as QuotaLimit[], model, now);
		return r === null ? null : { model, ...r };
	};
	const first = limits === null || primary === null ? null : blockedAt(primary);
	if (first === null) return { hold: false, model: primary, fallback: null };
	let earliest = first;
	for (const model of chain) {
		if (model === primary || providerOf(model) === null) continue;
		const b = blockedAt(model);
		if (b === null) return { hold: false, model, fallback: first };
		if (b.resetsAt < earliest.resetsAt) earliest = b;
	}
	return {
		hold: true,
		provider: earliest.provider,
		resetsAt: earliest.resetsAt,
		window: earliest.window,
	};
}

/** OTTR-1371: the one immediate fallback after a run stopped at `stopped`'s usage limit — the
 * pick a Resume makes when the report shows the stopped provider blocked: the first chain
 * entry with a provider part on another provider that the report does not show blocked. A
 * null report counts as quota left, because the stop itself is the evidence against the
 * stopped provider. `fallback` names the stopped model, with the report's reset when it has
 * one. Null: no such entry (the caller holds). */
export function stopFallback(
	limits: readonly QuotaLimit[] | null,
	stopped: string,
	chain: readonly string[],
	now: number,
): { hold: false; model: string; fallback: BlockedEntry } | null {
	const provider = providerOf(stopped);
	if (provider === null) return null;
	const known = (limits ?? []) as QuotaLimit[];
	for (const model of chain) {
		const p = providerOf(model);
		if (p === null || sameProvider(p, provider)) continue;
		if (usageReset(known, model, now) !== null) continue;
		const r = usageReset(known, stopped, now);
		return {
			hold: false,
			model,
			fallback: {
				model: stopped,
				provider,
				resetsAt: r?.resetsAt ?? null,
				window: r?.window ?? null,
			},
		};
	}
	return null;
}

/** True when two provider ids name one sign-in (a prefix family like google ->
 * google-antigravity counts as the same, as in forProvider). */
export const sameProvider = (a: string | null, b: string | null): boolean =>
	a !== null &&
	b !== null &&
	(a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`));

const utc = (ms: number): string =>
	new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** The turn record's reason line for a fallback (turns.model_reason); null for the primary. */
export const fallbackReason = (pick: QuotaPick): string | null =>
	pick.hold || pick.fallback === null
		? null
		: pick.fallback.resetsAt === null
			? `fallback: ${pick.fallback.model} stopped at the ${pick.fallback.provider} usage limit`
			: `fallback: ${pick.fallback.model} is at the ${pick.fallback.provider}${pick.fallback.window === null ? "" : ` ${pick.fallback.window}`} limit until ${utc(pick.fallback.resetsAt)} UTC`;

/** True when two picks dispatch the same way (same hold state and same model). */
export const samePick = (a: QuotaPick, b: QuotaPick): boolean =>
	a.hold === b.hold && (a.hold || b.hold || a.model === b.model);

/** The bell warnings for blocking windows at 80% or more with a future reset, an exhausted
 * window (100%) included: a refresh can see a window jump from below 80% to the limit. One
 * per provider and window. `seen` keeps the reset first seen per window, so a rolling
 * reset does not make a new warning; an entry whose reset passed is dropped, and the next
 * window can warn again. Mutates `seen`. */
export function quotaWarnings(
	limits: readonly QuotaLimit[],
	now: number,
	seen: Map<string, number>,
): string[] {
	for (const [k, at] of seen) if (at <= now) seen.delete(k);
	const out: string[] = [];
	const shown = new Set<string>();
	for (const l of limits) {
		if (l.usedPct < 80) continue;
		if (l.resetsAt === null || l.resetsAt <= now) continue;
		const name = l.window ?? l.label;
		const key = `${l.provider}\u0000${name}`;
		if (shown.has(key)) continue;
		shown.add(key);
		let at = seen.get(key);
		if (at === undefined) {
			at = l.resetsAt;
			seen.set(key, at);
		}
		out.push(
			`The ${l.provider} ${name} quota is at 80% or more. It resets at ${utc(at)} UTC. At the limit, new turns move to the role's fallback model.`,
		);
	}
	return out;
}

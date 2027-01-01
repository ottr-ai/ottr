import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
	dispatchChain,
	fallbackReason,
	pickDispatchModel,
	quotaWarnings,
	stopFallback,
	turnChainKey,
} from "./quotaDispatch.ts";
import type { QuotaLimit } from "./types.ts";

const NOW = Date.UTC(2026, 10, 29, 12, 0);
const limit = (
	provider: string,
	usedPct: number,
	resetsAt: number | null,
	window: string | null = "7d",
): QuotaLimit => ({
	provider,
	label: `${provider} ${window}`,
	window,
	plan: null,
	usedPct,
	resetsAt,
});

describe("dispatchChain", () => {
	const roles = { default: "zai/glm-5.3-flash:max", plan: "anthropic/opus" };
	const chains = {
		default: ["anthropic/opus"],
		"openai-codex/sol": ["zai/glm"],
	};
	test("a role key reads the role's selector and chain", () => {
		expect(dispatchChain("default", roles, chains)).toEqual({
			key: "default",
			primary: "zai/glm-5.3-flash:max",
			chain: ["zai/glm-5.3-flash:max", "anthropic/opus"],
		});
	});
	test("a model key is its own primary; a missing role falls back to the default role", () => {
		expect(dispatchChain("openai-codex/sol", roles, chains).primary).toBe(
			"openai-codex/sol",
		);
		expect(dispatchChain("critic", roles, chains)).toEqual({
			key: "critic",
			primary: "zai/glm-5.3-flash:max",
			chain: ["zai/glm-5.3-flash:max"],
		});
	});
	test("turnChainKey: the card model, else the project's default model, else default", () => {
		expect(turnChainKey(null)).toBe("default");
		expect(turnChainKey("  ")).toBe("default");
		expect(turnChainKey("anthropic/opus")).toBe("anthropic/opus");
		// The project rung: a blank and an absent card model take the project default.
		expect(turnChainKey(null, "zai/glm-5.3-flash")).toBe("zai/glm-5.3-flash");
		expect(turnChainKey("  ", "zai/glm-5.3-flash")).toBe("zai/glm-5.3-flash");
		// The card model still wins over the project default.
		expect(turnChainKey("anthropic/opus", "zai/glm-5.3-flash")).toBe(
			"anthropic/opus",
		);
		// Both absent, or a blank project default: the default role.
		expect(turnChainKey(null, null)).toBe("default");
		expect(turnChainKey(null, "  ")).toBe("default");
	});
});

describe("pickDispatchModel", () => {
	const zaiFull = limit("zai", 100, NOW + 3_600_000);
	test("an unblocked primary runs; an unknown report runs the primary", () => {
		expect(
			pickDispatchModel(
				[limit("zai", 99, NOW + 1)],
				"zai/glm",
				["anthropic/x"],
				NOW,
			),
		).toEqual({ hold: false, model: "zai/glm", fallback: null });
		expect(pickDispatchModel(null, "zai/glm", ["anthropic/x"], NOW)).toEqual({
			hold: false,
			model: "zai/glm",
			fallback: null,
		});
	});
	test("a blocked primary runs the first chain entry with quota and names the primary", () => {
		const pick = pickDispatchModel(
			[zaiFull, limit("openai-codex", 100, NOW + 60_000)],
			"zai/glm",
			["no-provider", "zai/glm", "openai-codex/sol", "anthropic/opus"],
			NOW,
		);
		expect(pick).toEqual({
			hold: false,
			model: "anthropic/opus",
			fallback: {
				model: "zai/glm",
				provider: "zai",
				resetsAt: NOW + 3_600_000,
				window: "7d",
			},
		});
		expect(fallbackReason(pick)).toBe(
			"fallback: zai/glm is at the zai 7d limit until 2026-11-29 13:00 UTC",
		);
	});
	test("every entry blocked holds until the earliest reset", () => {
		expect(
			pickDispatchModel(
				[zaiFull, limit("anthropic", 100, NOW + 60_000, "5h")],
				"zai/glm",
				["anthropic/opus"],
				NOW,
			),
		).toEqual({
			hold: true,
			provider: "anthropic",
			resetsAt: NOW + 60_000,
			window: "5h",
		});
	});
	test("a full window whose reset passed does not block", () => {
		expect(
			pickDispatchModel([limit("zai", 100, NOW - 1)], "zai/glm", [], NOW).hold,
		).toBe(false);
	});

	test("property: a pick never runs a blocked model, and holds only at the earliest reset", async () => {
		const providers = ["zai", "anthropic", "openai-codex", "google"];
		const arbLimit = fc.record({
			provider: fc.constantFrom(...providers),
			usedPct: fc.constantFrom(0, 50, 99, 100),
			resetsAt: fc.option(fc.integer({ min: NOW - 5, max: NOW + 5 }), {
				nil: null,
			}),
			window: fc.constantFrom("5h", "7d", null),
		});
		const arbModel = fc.oneof(
			fc.constantFrom(...providers).map((p) => `${p}/m`),
			fc.constant("bare"),
		);
		const blocked = (ls: QuotaLimit[], m: string) =>
			ls.some(
				(l) =>
					m.startsWith(`${l.provider}/`) &&
					l.usedPct >= 100 &&
					l.resetsAt !== null &&
					l.resetsAt > NOW,
			);
		const prop = fc.property(
			fc.array(arbLimit, { maxLength: 6 }),
			arbModel,
			fc.array(arbModel, { maxLength: 4 }),
			(raw, primary, chain) => {
				const ls = raw.map((r) =>
					limit(r.provider, r.usedPct, r.resetsAt, r.window),
				);
				const pick = pickDispatchModel(ls, primary, chain, NOW);
				const candidates = [
					primary,
					...chain.filter((m) => m !== "bare" && m !== primary),
				];
				if (!pick.hold) {
					expect(pick.model === primary || !blocked(ls, pick.model ?? "")).toBe(
						true,
					);
					if (pick.fallback !== null) expect(blocked(ls, primary)).toBe(true);
					return;
				}
				expect(candidates.every((m) => blocked(ls, m))).toBe(true);
				const resets = ls
					.filter(
						(l) =>
							l.usedPct >= 100 &&
							l.resetsAt !== null &&
							l.resetsAt > NOW &&
							candidates.some((m) => m.startsWith(`${l.provider}/`)),
					)
					.map((l) => l.resetsAt as number);
				// Each candidate binds at its latest full window; the hold is the earliest of those.
				const binding = candidates.map((m) =>
					Math.max(
						...ls
							.filter(
								(l) =>
									m.startsWith(`${l.provider}/`) &&
									l.usedPct >= 100 &&
									l.resetsAt !== null &&
									l.resetsAt > NOW,
							)
							.map((l) => l.resetsAt as number),
					),
				);
				expect(resets.length > 0).toBe(true);
				expect(pick.resetsAt).toBe(Math.min(...binding));
			},
		);
		await fc.assert(prop, {
			seed: 42,
			numRuns: 200,
			examples: [[[], "bare", []]],
		});
	});
});

// OTTR-1371: the one immediate fallback after a usage-limit stop.
describe("stopFallback", () => {
	test("a stop runs the first entry on another provider, also with a silent or absent report", () => {
		const chain = ["zai/glm", "zai/glm-flash", "anthropic/opus", "openai/gpt"];
		for (const ls of [null, [limit("zai", 40, NOW + 60_000)]]) {
			const fb = stopFallback(ls, "zai/glm", chain, NOW);
			expect(fb?.model).toBe("anthropic/opus");
			expect(fb?.fallback).toEqual({
				model: "zai/glm",
				provider: "zai",
				resetsAt: null,
				window: null,
			});
			expect(fallbackReason(fb!)).toBe(
				"fallback: zai/glm stopped at the zai usage limit",
			);
		}
		// A blocked entry is skipped, and the report's reset for the stop is kept.
		const ls = [
			limit("zai", 100, NOW + 60_000),
			limit("anthropic", 100, NOW + 120_000),
		];
		const fb = stopFallback(ls, "zai/glm", chain, NOW);
		expect(fb?.model).toBe("openai/gpt");
		expect(fb?.fallback.resetsAt).toBe(NOW + 60_000);
		expect(fb?.fallback.window).toBe("7d");
	});

	test("no entry on another provider with quota gives null", () => {
		expect(stopFallback(null, "zai/glm", ["zai/glm", "bare"], NOW)).toBeNull();
		expect(
			stopFallback(
				[limit("anthropic", 100, NOW + 60_000)],
				"zai/glm",
				["anthropic/opus"],
				NOW,
			),
		).toBeNull();
		expect(stopFallback(null, "bare", ["anthropic/opus"], NOW)).toBeNull();
	});
});

describe("quotaWarnings", () => {
	test("one warning per window at 80% or more, at the first seen reset", () => {
		const seen = new Map<string, number>();
		const first = quotaWarnings(
			[
				limit("zai", 85, NOW + 3_600_000),
				limit("zai", 81, NOW + 3_600_000),
				limit("anthropic", 79, NOW + 60_000),
				limit("openai-codex", 50, NOW + 60_000),
			],
			NOW,
			seen,
		);
		expect(first).toEqual([
			"The zai 7d quota is at 80% or more. It resets at 2026-11-29 13:00 UTC. At the limit, new turns move to the role's fallback model.",
		]);
		// A rolling reset that moved keeps the same text.
		expect(
			quotaWarnings([limit("zai", 90, NOW + 3_660_000)], NOW + 60_000, seen),
		).toEqual(first);
		// After the first seen reset passes, the next window warns at its own reset.
		const later = NOW + 3_600_000;
		expect(
			quotaWarnings([limit("zai", 90, later + 7_200_000)], later, seen),
		).toEqual([
			"The zai 7d quota is at 80% or more. It resets at 2026-11-29 15:00 UTC. At the limit, new turns move to the role's fallback model.",
		]);
	});
	test("a window first seen at its limit warns: it can jump from below 80% to 100%", () => {
		expect(
			quotaWarnings([limit("openai-codex", 100, NOW + 60_000)], NOW, new Map()),
		).toEqual([
			"The openai-codex 7d quota is at 80% or more. It resets at 2026-11-29 12:01 UTC. At the limit, new turns move to the role's fallback model.",
		]);
	});
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The package-mirror spec (docs/specs/package-mirror.md, OTTR-1406) must hold
// measured daily demand, not only per-turn samples (work-check blocker 14 of
// OTTR-1406): the observed turn frequency and the daily request and byte
// totals derived from it. The numbers below are pinned for arithmetic
// consistency: the daily totals must equal the observed frequency times the
// measured per-install values, so a spec edit cannot detach a day's total
// from its measurement without this test going red.

const specPath = join(
	import.meta.dir,
	"..",
	"docs",
	"specs",
	"package-mirror.md",
);

function measuredDemandSection(): string {
	const text = readFileSync(specPath, "utf8");
	const start = text.indexOf("### Daily demand");
	const end = text.indexOf("## Tool decision");
	expect(start, "spec has a '### Daily demand' section").toBeGreaterThanOrEqual(
		0,
	);
	expect(end, "spec has a '## Tool decision' section after it").toBeGreaterThan(
		start,
	);
	return text.slice(start, end);
}

/**
 * Number in a table cell. `col` 2 is the first value column, 3 the second
 * (the cold/warm table). Strips thousands commas and trailing prose.
 */
function cell(section: string, label: string, col = 2): number {
	const row = section
		.split("\n")
		.find((l) => l.trim().startsWith(`| ${label} |`));
	expect(row, `table row '${label}' exists`).toBeDefined();
	const cells = (row ?? "").split("|").map((c) => c.trim().replace(/,/g, ""));
	const m = cells[col]?.match(/^\d+(?:\.\d+)?/);
	expect(m, `cell '${label}' parses (${cells[col]})`).not.toBeNull();
	return Number(m?.[0] ?? "");
}

describe("package-mirror spec measured daily demand", () => {
	const section = measuredDemandSection();

	test("observed turn frequency is measured", () => {
		const turns = cell(section, "Observed turns per day");
		const work = cell(section, "Observed work turns per day");
		const merge = cell(section, "Observed merge turns per day");
		expect(turns).toBeGreaterThan(0);
		expect(work + merge).toBeCloseTo(turns, 0);
	});

	// The fail-safe for the whole class: the Tool decision names the mirror
	// products, and every named product must hold cold/warm per-gate rows and
	// cold/warm daily rows in the Daily demand section, with its daily bounds
	// equal to its frequency row times its per-gate row. A registry that loses
	// any of those rows turns this test red, whatever the registry is.
	test("every mirrored registry holds measured daily demand", () => {
		const text = readFileSync(specPath, "utf8");
		const tool = text.slice(text.indexOf("## Tool decision"));
		const products = [
			{
				mirror: "Verdaccio",
				perGateRequests: "Client requests per install",
				perGateMb: "Upstream body MB per install",
				frequency: "Observed turns per day",
				dailyRequests: "Client requests per day, all-cold bound",
				dailyMb: "Upstream MB per day, all-cold bound",
				warmDailyRequests: "Client requests per day, warm day",
				warmDailyMb: "Upstream MB per day, warm day",
			},
			{
				mirror: "Reposilite",
				perGateRequests: "Maven client requests per gate",
				perGateMb: "Maven upstream body MB per gate",
				frequency: "Maven gates per day, ceiling",
				dailyRequests: "Maven client requests per day, all-cold bound",
				dailyMb: "Maven upstream MB per day, all-cold bound",
				warmDailyRequests: "Maven client requests per day, warm day",
				warmDailyMb: "Maven upstream MB per day, warm day",
			},
		];
		for (const p of products) {
			expect(tool.includes(p.mirror), `Tool decision names ${p.mirror}`).toBe(
				true,
			);
			const perGateRequests = cell(section, p.perGateRequests);
			const perGateMb = cell(section, p.perGateMb);
			const frequency = cell(section, p.frequency);
			const dailyRequests = cell(section, p.dailyRequests);
			const dailyMb = cell(section, p.dailyMb);
			expect(perGateRequests).toBeGreaterThan(0);
			expect(perGateMb).toBeGreaterThan(0);
			expect(cell(section, p.perGateRequests, 3)).toBe(0);
			expect(cell(section, p.perGateMb, 3)).toBe(0);
			expect(frequency).toBeGreaterThan(0);
			expect(dailyRequests).toBeGreaterThan(0);
			expect(dailyMb).toBeGreaterThan(0);
			expect(dailyRequests).toBeCloseTo(frequency * perGateRequests, -2);
			expect(dailyMb).toBeCloseTo(frequency * perGateMb, -2);
			expect(cell(section, p.warmDailyRequests)).toBe(0);
			expect(cell(section, p.warmDailyMb)).toBe(0);
		}
	});
});

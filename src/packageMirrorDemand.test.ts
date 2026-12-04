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

	test("per-install registry traffic is measured for both cache states", () => {
		const coldRequests = cell(section, "Client requests per install");
		const warmRequests = cell(section, "Client requests per install", 3);
		const coldMb = cell(section, "Upstream body MB per install");
		const warmMb = cell(section, "Upstream body MB per install", 3);
		expect(coldRequests).toBeGreaterThan(0);
		expect(coldMb).toBeGreaterThan(0);
		// A warm frozen-lockfile install contacts no registry: the measured
		// operating point of a day with no lockfile change.
		expect(warmRequests).toBe(0);
		expect(warmMb).toBe(0);
	});

	test("daily request and byte totals equal frequency times per-install", () => {
		const turns = cell(section, "Observed turns per day");
		const coldRequests = cell(section, "Client requests per install");
		const coldMb = cell(section, "Upstream body MB per install");
		const dailyRequests = cell(
			section,
			"Client requests per day, all-cold bound",
		);
		const dailyMb = cell(section, "Upstream MB per day, all-cold bound");
		expect(dailyRequests).toBeGreaterThan(0);
		expect(dailyMb).toBeGreaterThan(0);
		expect(dailyRequests).toBeCloseTo(turns * coldRequests, -2);
		expect(dailyMb).toBeCloseTo(turns * coldMb, -2);
	});

	test("the warm day records zero requests and zero upstream bytes", () => {
		expect(cell(section, "Client requests per day, warm day")).toBe(0);
		expect(cell(section, "Upstream MB per day, warm day")).toBe(0);
	});

	test("maven per-gate registry traffic is measured for both cache states", () => {
		const coldRequests = cell(section, "Maven client requests per gate");
		const warmRequests = cell(section, "Maven client requests per gate", 3);
		const coldMb = cell(section, "Maven upstream body MB per gate");
		const warmMb = cell(section, "Maven upstream body MB per gate", 3);
		expect(coldRequests).toBeGreaterThan(0);
		expect(coldMb).toBeGreaterThan(0);
		expect(warmRequests).toBe(0);
		expect(warmMb).toBe(0);
	});

	test("maven daily totals equal the merge-turn ceiling times per-gate", () => {
		const merge = cell(section, "Observed merge turns per day");
		const coldRequests = cell(section, "Maven client requests per gate");
		const coldMb = cell(section, "Maven upstream body MB per gate");
		const dailyRequests = cell(
			section,
			"Maven client requests per day, all-cold bound",
		);
		const dailyMb = cell(section, "Maven upstream MB per day, all-cold bound");
		expect(merge).toBeGreaterThan(0);
		expect(dailyRequests).toBeCloseTo(merge * coldRequests, -2);
		expect(dailyMb).toBeCloseTo(merge * coldMb, -2);
		expect(cell(section, "Maven client requests per day, warm day")).toBe(0);
		expect(cell(section, "Maven upstream MB per day, warm day")).toBe(0);
	});
});

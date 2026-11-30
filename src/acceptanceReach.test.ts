import { describe, expect, test } from "bun:test";
import {
	acceptanceLines,
	acceptanceReachError,
	hasAcceptanceSection,
	type ProjectRoots,
	parseProjectRoots,
	projectRootsFor,
} from "./acceptanceReach.ts";
import fc from "./test/properties.ts";

// The board's projects as projectRootsFor builds them: the checkout, then the task
// data dir (here outside the checkout, as under OTTR_DATA_DIR).
const roots: ProjectRoots = projectRootsFor([
	{
		name: "alate",
		path: "/workspace/alate",
		store: { tasksDir: "/data/alate" },
	},
	{
		name: "ottr",
		path: "/workspace/ottr/",
		store: { tasksDir: "/data/ottr" },
	},
	{
		name: "agent-data",
		path: "/workspace/agent-data",
		store: { tasksDir: "/data/agent-data" },
	},
	{
		name: "web",
		path: "/workspace/web",
		store: { tasksDir: "/workspace/web/.tasks" },
	},
]);

const withAcceptance = (line: string) =>
	`Do the thing\n\n## Acceptance\n- ${line}`;

describe("acceptanceLines", () => {
	test("collects the section's non-empty lines up to the next heading", () => {
		expect(
			acceptanceLines(
				"intro /x\n\n## Acceptance\n- one\n\n  two\n## Notes\n- three",
			),
		).toEqual(["- one", "  two"]);
	});

	test("takes a bold line's inline rest as the first line and keeps the section open", () => {
		expect(acceptanceLines("**Acceptance**: bun test\n- more")).toEqual([
			"bun test",
			"- more",
		]);
	});

	test("hasAcceptanceSection keeps the OTTR-850 grammar", () => {
		expect(hasAcceptanceSection("x\n\n### acceptance criteria\nbun test")).toBe(
			true,
		);
		expect(hasAcceptanceSection("**Acceptance**\nbun test")).toBe(true);
		expect(hasAcceptanceSection("no acceptance here")).toBe(false);
		expect(hasAcceptanceSection("## Acceptance\n## Follow-up")).toBe(false);
		expect(hasAcceptanceSection("## Acceptance\n\n   \n")).toBe(false);
	});
});

describe("acceptanceReachError", () => {
	test("names gate sync for the alate checkout on an agent-data card", () => {
		expect(
			acceptanceReachError(
				withAcceptance("`node /workspace/alate/sync.mjs` passes."),
				"agent-data",
				roots,
			),
		).toBe(
			'The Acceptance section names /workspace/alate/sync.mjs, which is in the checkout of project alate. The turn of a card in project agent-data cannot read that path. Name sync_gate (gate "sync") on that Acceptance line: the board runs the check.',
		);
	});

	test("names gate agent-data-sync for AGENTS.md at the ottr checkout root", () => {
		expect(
			acceptanceReachError(
				withAcceptance("/workspace/ottr/AGENTS.md matches the source."),
				"agent-data",
				roots,
			),
		).toContain(
			'Name sync_gate with gate "agent-data-sync" on that Acceptance line',
		);
	});

	test("names gate sync-projects with the project for another checkout file", () => {
		const error = acceptanceReachError(
			withAcceptance("sha256sum (/workspace/ottr/docs/x.md) matches"),
			"agent-data",
			roots,
		);
		expect(error).toContain(
			"names /workspace/ottr/docs/x.md, which is in the checkout of project ottr.",
		);
		expect(error).toContain(
			'Name sync_gate with gate "sync-projects" and project "ottr" on that Acceptance line',
		);
	});

	test("a task data dir path has no gate, even nested in the checkout or with sync_gate on the line", () => {
		for (const path of [
			"/data/ottr/logs/OTTR-1.log",
			"/workspace/web/.tasks/x",
		]) {
			const project = path.startsWith("/data") ? "ottr" : "web";
			for (const line of [`read ${path}`, `Run sync_gate and read ${path}`])
				expect(
					acceptanceReachError(withAcceptance(line), "agent-data", roots),
				).toBe(
					`The Acceptance section names ${path}, which is in the task data dir of project ${project}. The turn of a card in project agent-data cannot read that path. No gate covers it: file that check as a card in project ${project} with create_task (project "${project}").`,
				);
		}
	});

	test("a card outside agent-data has no gate for a foreign path, even with sync_gate on the line", () => {
		expect(
			acceptanceReachError(
				withAcceptance("sync_gate shows /workspace/alate clean"),
				"ottr",
				roots,
			),
		).toBe(
			'The Acceptance section names /workspace/alate, which is in the checkout of project alate. The turn of a card in project ottr cannot read that path. No gate covers it: file that check as a card in project alate with create_task (project "alate").',
		);
	});

	test("sync_gate on the same line covers an agent-data card; on another line it does not", () => {
		expect(
			acceptanceReachError(
				withAcceptance('sync_gate gate "sync" runs /workspace/alate/sync.mjs'),
				"agent-data",
				roots,
			),
		).toBeNull();
		expect(
			acceptanceReachError(
				"x\n\n## Acceptance\n- call sync_gate\n- /workspace/alate is clean",
				"agent-data",
				roots,
			),
		).toContain("names /workspace/alate,");
	});

	test("own-project paths, unregistered paths and paths outside the section pass", () => {
		expect(
			acceptanceReachError(
				"Touches /workspace/alate/x\n\n## Acceptance\n- /workspace/ottr/src/a.ts and /data/ottr/x pass, /tmp/y exists\n## Notes\n/workspace/alate",
				"ottr",
				roots,
			),
		).toBeNull();
		expect(
			acceptanceReachError("no section /workspace/alate", "ottr", roots),
		).toBeNull();
	});

	test("a sibling with a root as name prefix is not under that root", () => {
		expect(
			acceptanceReachError(
				withAcceptance("/workspace/alate2/x ok"),
				"ottr",
				roots,
			),
		).toBeNull();
		// A relative path's inner slash starts no token.
		expect(
			acceptanceReachError(
				withAcceptance("../workspace/alate/x ok"),
				"ottr",
				roots,
			),
		).toBeNull();
	});

	// For any suffix: a path under a foreign root on an uncovered line is refused, and a
	// path under no foreign root never is.
	test("property: foreign roots refuse, other paths pass", () => {
		const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/);
		const suffix = fc.array(segment, { maxLength: 4 }).map((s) => s.join("/"));
		fc.assert(
			fc.property(
				suffix,
				fc.constantFrom("alate", "ottr", "web"),
				(rest, p) => {
					const path =
						rest === "" ? `/workspace/${p}` : `/workspace/${p}/${rest}`;
					const line = withAcceptance(`check ${path} now`);
					expect(acceptanceReachError(line, "agent-data", roots)).toContain(
						`project ${p}`,
					);
					expect(acceptanceReachError(line, p, roots)).toBeNull();
					const outside = withAcceptance(`check /elsewhere/${p}/${rest} now`);
					expect(acceptanceReachError(outside, "agent-data", roots)).toBeNull();
				},
			),
		);
	});
});

describe("parseProjectRoots", () => {
	test("reads the env's JSON and refuses a malformed value", () => {
		expect(
			parseProjectRoots('[{"project":"alate","roots":["/workspace/alate"]}]'),
		).toEqual([{ project: "alate", roots: ["/workspace/alate"] }]);
		for (const bad of [
			undefined,
			"",
			"not json",
			"{}",
			'[{"project":1,"roots":[]}]',
			'[{"project":"a","roots":[2]}]',
			"[null]",
		])
			expect(parseProjectRoots(bad)).toBeNull();
	});
});

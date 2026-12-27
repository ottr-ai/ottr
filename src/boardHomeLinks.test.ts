import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BOARD_LINK_MAX_ENTRIES,
	danglingBoardLinks,
} from "./boardHomeLinks.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boardHome(): string {
	const home = mkdtempSync(join(tmpdir(), "board-links-"));
	dirs.push(home);
	mkdirSync(join(home, ".omp", "agent"), { recursive: true });
	return home;
}

describe("danglingBoardLinks", () => {
	test("reports a real dangling link under .omp/agent and nothing else", () => {
		const home = boardHome();
		const agent = join(home, ".omp", "agent");
		symlinkSync("../missing", join(agent, "x.json"));
		writeFileSync(join(agent, "real.json"), "{}");
		symlinkSync("real.json", join(agent, "ok.json"));
		// Outside every merge root: a merge never reads it.
		mkdirSync(join(home, "other"));
		symlinkSync("../gone", join(home, "other", "y.json"));
		// The agent state dirs are never copied into a merge home.
		mkdirSync(join(agent, "sessions"));
		symlinkSync("../nowhere", join(agent, "sessions", "z.jsonl"));
		expect(danglingBoardLinks(home)).toEqual({
			links: [{ path: join(agent, "x.json"), target: "../missing" }],
			capped: false,
		});
	});

	test("never follows a link into a directory", () => {
		const home = boardHome();
		const outside = join(home, "outside");
		mkdirSync(outside);
		symlinkSync("../absent", join(outside, "dead"));
		symlinkSync(outside, join(home, ".omp", "agent", "linked"));
		expect(danglingBoardLinks(home).links).toEqual([]);
	});

	test("a dangling root link and a dangling agent database are reported", () => {
		const home = boardHome();
		symlinkSync("/nonexistent-ottr-skills", join(home, ".agents"));
		const db = join(home, ".omp", "agent", "agent.db");
		symlinkSync("/nonexistent-ottr-state/agent.db", db);
		expect(danglingBoardLinks(home).links).toEqual([
			{ path: db, target: "/nonexistent-ottr-state/agent.db" },
			{ path: join(home, ".agents"), target: "/nonexistent-ottr-skills" },
		]);
	});

	test("a home without any root reports nothing", () => {
		const home = mkdtempSync(join(tmpdir(), "board-links-empty-"));
		dirs.push(home);
		expect(danglingBoardLinks(home)).toEqual({ links: [], capped: false });
	});

	// OTTR-1632: the live board home's .omp/plugins held 30,539 entries, so the
	// old 20,000 default stopped the walk before its end. Creating 30,600 real
	// entries costs about 5 s, so the walk runs on a scaled fixture through the
	// existing option, and the default is pinned to the real size here.
	test("the default cap covers a home of the live board's size and reaches its last entry", () => {
		expect(BOARD_LINK_MAX_ENTRIES).toBeGreaterThan(30_600);
		const home = boardHome();
		const plugins = join(home, ".omp", "plugins");
		for (let p = 0; p < 30; p++) {
			const pkg = join(plugins, `pkg-${p}`);
			mkdirSync(pkg, { recursive: true });
			for (let f = 0; f < 100; f++)
				writeFileSync(join(pkg, `f${f}`), "");
		}
		// 3,030 files + 30 dirs; .opencode is the last config root the walk
		// reaches, so only a cap that covers the whole tree finds the link.
		const opencode = join(home, ".opencode");
		mkdirSync(opencode);
		symlinkSync("../missing", join(opencode, "zz-dangling"));
		const out = danglingBoardLinks(home, { maxEntries: 4_000 });
		expect(out.capped).toBe(false);
		expect(out.links).toEqual([
			{ path: join(opencode, "zz-dangling"), target: "../missing" },
		]);
	});

	test("stops at maxEntries and reports the cap", () => {
		const home = boardHome();
		const agent = join(home, ".omp", "agent");
		for (let i = 0; i < 10; i++) writeFileSync(join(agent, `f${i}`), "");
		const capped = danglingBoardLinks(home, { maxEntries: 3 });
		expect(capped.capped).toBe(true);
		expect(danglingBoardLinks(home, { maxEntries: 100 }).capped).toBe(false);
	});
});

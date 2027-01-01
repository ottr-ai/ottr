import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RunTokens } from "./runTokens.ts";

describe("a worker run that outlives its server (OTTR-1729)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});
	function tokenFile(): string {
		const dir = mkdtempSync(join(tmpdir(), "ottr-run-tokens-"));
		dirs.push(dir);
		return join(dir, "server", "run-tokens.json");
	}
	/** One boot that gives a run its token, as a dispatch does. */
	function boot(file: string, boardToken: string) {
		const tokens = new RunTokens({ file, boardToken });
		const start = (taskId: string, turn: number): string => {
			const raw = tokens.issue({ project: "p1", taskId });
			tokens.bindTurn(raw, turn);
			return raw;
		};
		return { tokens, start };
	}

	test("the next boot honors the credentials of a turn it took over, until its run ends", () => {
		const file = tokenFile();
		const first = boot(file, "board-1");
		const raw = first.start("P1-1", 7);
		const other = first.start("P1-2", 8);

		const { tokens, start } = boot(file, "board-2");
		start("P1-3", 9);
		expect(tokens.isEarlierBoardToken("board-2")).toBe(false);
		// The file alone opens nothing, and neither does another turn, card or project.
		tokens.takeOver("p1", "P1-1", 6);
		tokens.takeOver("p1", "P1-9", 7);
		tokens.takeOver("p2", "P1-1", 7);
		expect(tokens.check(raw)).toBeNull();
		expect(tokens.isEarlierBoardToken("board-1")).toBe(false);

		tokens.takeOver("p1", "P1-1", 7);
		expect(tokens.check(raw)).toEqual({
			project: "p1",
			taskId: "P1-1",
			turn: 7,
		});
		expect(tokens.check(other)).toBeNull();
		expect(tokens.isEarlierBoardToken("board-1")).toBe(true);
		expect(tokens.isEarlierBoardToken("board-0")).toBe(false);

		tokens.revokeTurn("p1", "P1-1", 7);
		expect(tokens.check(raw)).toBeNull();
		expect(tokens.isEarlierBoardToken("board-1")).toBe(false);
	});

	test("a run goes on through a second restart", () => {
		const file = tokenFile();
		const raw = boot(file, "board-1").start("P1-1", 7);
		const second = boot(file, "board-2");
		second.tokens.takeOver("p1", "P1-1", 7);
		second.start("P1-2", 9);
		const { tokens } = boot(file, "board-3");
		tokens.takeOver("p1", "P1-1", 7);
		expect(tokens.check(raw)?.turn).toBe(7);
		expect(tokens.isEarlierBoardToken("board-1")).toBe(true);
		expect(tokens.isEarlierBoardToken("board-2")).toBe(false);
	});

	test("the file holds the newest turn of each card, and no token", () => {
		const file = tokenFile();
		const { tokens, start } = boot(file, "board-1");
		const raws = [start("P1-1", 1), start("P1-1", 2), start("P1-2", 3)];
		raws.push(tokens.issue({ project: "p1", taskId: "P1-3" }));
		const text = readFileSync(file, "utf8");
		for (const secret of [...raws, "board-1"])
			expect(text).not.toContain(secret);
		const entries = Object.values(JSON.parse(text) as Record<string, object>);
		expect(entries).toMatchObject([
			{ project: "p1", taskId: "P1-1", turn: 2 },
			{ project: "p1", taskId: "P1-2", turn: 3 },
		]);
		if (process.platform !== "win32")
			expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("a damaged entry opens nothing and does not stop the boot", () => {
		const file = tokenFile();
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ a: null, b: 1, c: { turn: 7 } }));
		const { tokens, start } = boot(file, "board-2");
		tokens.takeOver("p1", "P1-1", 7);
		expect(tokens.check(start("P1-1", 8))?.turn).toBe(8);
	});
});

describe("gate slot", () => {
	test("bindTurn attaches exactly one turn; a second bind with another turn changes nothing", () => {
		const t = new RunTokens();
		const raw = t.issue({ project: "p1", taskId: "P1-1" });
		// Issued before the turn row existed: the grant binds no turn yet.
		expect(t.check(raw)?.turn).toBeUndefined();
		expect(t.bindTurn(raw, 7)).toBe(true);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
		// A different turn refuses and leaves the grant untouched.
		expect(t.bindTurn(raw, 8)).toBe(false);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
		// The same turn is a no-op rebind, not a refusal.
		expect(t.bindTurn(raw, 7)).toBe(true);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
	});

	test("a grant issued with its turn checks with it; an unknown raw binds nothing", () => {
		const t = new RunTokens();
		const raw = t.issue({ project: "p1", taskId: "P1-2", turn: 3 });
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-2", turn: 3 });
		expect(t.bindTurn(raw, 4)).toBe(false);
		expect(t.bindTurn("f".repeat(64), 1)).toBe(false);
		expect(t.bindTurn("nope", 1)).toBe(false);
	});

	test("two tokens of one card bind their own turns: the predecessor keeps its identity", () => {
		const t = new RunTokens();
		const a = t.issue({ project: "p1", taskId: "P1-3" });
		const b = t.issue({ project: "p1", taskId: "P1-3" });
		expect(t.bindTurn(a, 1)).toBe(true);
		expect(t.bindTurn(b, 2)).toBe(true);
		expect(t.check(a)?.turn).toBe(1);
		expect(t.check(b)?.turn).toBe(2);
		// A cannot adopt b's turn after the fact.
		expect(t.bindTurn(a, 2)).toBe(false);
		expect(t.check(a)?.turn).toBe(1);
	});
});

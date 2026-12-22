import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectSnapshotFiles,
	copyBackMutationCache,
	MUTATION_CACHE_MAX_BYTES,
	MUTATION_CACHE_REPORTS_DIR,
	MUTATION_CACHE_SNAPSHOT_DIR,
	MUTATION_CACHE_SNAPSHOT_MAX_BYTES,
	MUTATION_CACHE_SNAPSHOT_SUBJECT,
	seedMutationCache,
	snapshotMessage,
} from "./mutationCache.ts";

const NAME = "stryker-incremental-main.json";

const dirs: string[] = [];
const dir = (label: string): string => {
	const d = mkdtempSync(join(tmpdir(), `mutation-cache-${label}-`));
	dirs.push(d);
	return d;
};

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Fixture {
	cacheDir: string;
	wt: string;
}

/** A cache folder with one saved file and an empty worktree. */
function fixture(
	cacheContent = "saved verdicts",
	mtime = new Date(Date.UTC(2026, 11, 1)),
): Fixture {
	const root = dir("fx");
	const cacheDir = join(root, "cache");
	const wt = join(root, "wt");
	mkdirSync(cacheDir, { recursive: true });
	mkdirSync(wt, { recursive: true });
	const file = join(cacheDir, NAME);
	writeFileSync(file, cacheContent);
	utimesSync(file, mtime, mtime);
	return { cacheDir, wt };
}

const saved = (f: Fixture): string => join(f.cacheDir, NAME);
const inReports = (f: Fixture, name = NAME): string =>
	join(f.wt, MUTATION_CACHE_REPORTS_DIR, name);

describe("seedMutationCache", () => {
	test("seeds the saved file into reports/ and preserves the saved mtime", async () => {
		const f = fixture();
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.seeded).toEqual([NAME]);
		expect(readFileSync(inReports(f), "utf8")).toBe("saved verdicts");
		expect(statSync(inReports(f)).mtimeMs).toBe(statSync(saved(f)).mtimeMs);
	});

	test("skips a worktree copy that is already newer (a killed run's fresher cache)", async () => {
		const f = fixture("saved verdicts", new Date(Date.UTC(2026, 11, 1)));
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f), "fresh verdicts");
		const fresh = new Date(Date.UTC(2026, 11, 2));
		utimesSync(inReports(f), fresh, fresh);
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.seeded).toEqual([]);
		expect(r.skipped).toEqual([NAME]);
		expect(readFileSync(inReports(f), "utf8")).toBe("fresh verdicts");
	});

	test("skips an oversized saved file", async () => {
		const f = fixture();
		truncateSync(saved(f), MUTATION_CACHE_MAX_BYTES + 1);
		const lines: string[] = [];
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.seeded).toEqual([]);
		expect(lines.join("\n")).toContain("larger than");
		expect(statSync(saved(f)).isFile()).toBe(true);
	});

	test("skips a symlink in the cache folder and a missing cache dir", async () => {
		const f = fixture();
		rmSync(saved(f));
		symlinkSync(join(dir("elsewhere"), "victim"), saved(f));
		const seeded = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(seeded.seeded).toEqual([]);
		const empty = await seedMutationCache({
			cacheDir: join(f.cacheDir, "missing"),
			worktreePath: f.wt,
		});
		expect(empty.seeded).toEqual([]);
	});
});

describe("copyBackMutationCache", () => {
	test("copies a newer cache file into the folder, with no temp leftovers", async () => {
		const f = fixture("old verdicts", new Date(Date.UTC(2026, 11, 1)));
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f), "run verdicts");
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([NAME]);
		expect(r.refused).toEqual([]);
		expect(readFileSync(saved(f), "utf8")).toBe("run verdicts");
		expect(
			readdirSync(f.cacheDir).filter((n) => n.startsWith(".tmp-")),
		).toEqual([]);
	});

	test("keeps the saved cache when the worktree file is not newer", async () => {
		const f = fixture("old verdicts", new Date(Date.UTC(2026, 11, 1)));
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f), "untouched copy");
		// Same mtime as the saved file: a seeded file the turn never rewrote.
		const at = new Date(Date.UTC(2026, 11, 1));
		utimesSync(inReports(f), at, at);
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
	});

	test("refuses a symlink and never follows it", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		const victim = join(dir("victim"), "outside.json");
		writeFileSync(victim, "outside");
		symlinkSync(victim, inReports(f));
		const lines: string[] = [];
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.copied).toEqual([]);
		expect(r.refused).toHaveLength(1);
		expect(r.refused[0]!.reason).toContain("symlink");
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
		expect(lines.join("\n")).toContain("refused");
	});

	test("refuses a file below a nested dir: only direct children of reports/ travel", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR, "sub"), {
			recursive: true,
		});
		writeFileSync(
			join(f.wt, MUTATION_CACHE_REPORTS_DIR, "sub", NAME),
			"nested",
		);
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
	});

	test("refuses a directory named like a cache file", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR, NAME), {
			recursive: true,
		});
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(r.refused[0]!.reason).toContain("regular file");
	});

	test("refuses a name that matches no cache pattern", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR, "notes.json"), "x");
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(r.refused).toEqual([
			{
				name: "notes.json",
				reason: "not a stryker-incremental*.json cache file",
			},
		]);
	});

	test("copies back and seeds a turn-sized cache above the old 50 MiB cap (OTTR-1527)", async () => {
		// The turn config's measured cache size on main 644ef3743.
		const TURN_BYTES = 73_532_356;
		expect(TURN_BYTES).toBeGreaterThan(50 * 1024 * 1024);
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f), "run verdicts");
		truncateSync(inReports(f), TURN_BYTES);
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r).toEqual({ copied: [NAME], refused: [] });
		expect(statSync(saved(f)).size).toBe(TURN_BYTES);
		const next = join(dir("wt2"), "wt");
		mkdirSync(next, { recursive: true });
		const seeded = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: next,
		});
		expect(seeded.seeded).toEqual([NAME]);
		expect(statSync(join(next, MUTATION_CACHE_REPORTS_DIR, NAME)).size).toBe(
			TURN_BYTES,
		);
	});

	test("refuses an oversized file before reading it and names it with its size", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		const big = inReports(f);
		writeFileSync(big, "start");
		truncateSync(big, MUTATION_CACHE_MAX_BYTES + 1);
		const lines: string[] = [];
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.copied).toEqual([]);
		expect(lines).toEqual([
			`! mutation cache: refused ${NAME}: ${MUTATION_CACHE_MAX_BYTES + 1} bytes, larger than ${MUTATION_CACHE_MAX_BYTES} bytes`,
		]);
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
	});

	test("a missing reports/ dir is a no-op", async () => {
		const f = fixture("old verdicts");
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(r.refused).toEqual([]);
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
	});

	test("a planted symlink at reports/ refuses the listing instead of naming its target", async () => {
		const f = fixture("old verdicts");
		const secretDir = join(dir("secret"), "target");
		mkdirSync(secretDir, { recursive: true });
		writeFileSync(join(secretDir, NAME), "secret verdicts");
		symlinkSync(secretDir, join(f.wt, MUTATION_CACHE_REPORTS_DIR));
		const lines: string[] = [];
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.copied).toEqual([]);
		// One bounded line; the target dir's entries and contents stay out of the log.
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("unreadable");
		expect(lines.join("\n")).not.toContain(NAME);
		expect(lines.join("\n")).not.toContain("secret verdicts");
		expect(readFileSync(saved(f), "utf8")).toBe("old verdicts");
	});

	test("refuses a non-regular saved entry instead of clobbering it", async () => {
		const f = fixture();
		rmSync(saved(f));
		mkdirSync(saved(f));
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f), "run verdicts");
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(r.refused[0]!.reason).toContain("not a regular file");
	});
});

test("the cap matches the OTTR-1527 measured bound", () => {
	expect(MUTATION_CACHE_MAX_BYTES).toBe(128 * 1024 * 1024);
});

describe("seedMutationCache from the git snapshot", () => {
	const A = "stryker-incremental-a.json";
	const B = "stryker-incremental-b.json";

	/** An empty board cache dir and a worktree whose snapshot dir holds `files`. */
	function snapshotFixture(files: Record<string, string>): Fixture {
		const root = dir("snap");
		const cacheDir = join(root, "cache");
		const wt = join(root, "wt");
		mkdirSync(cacheDir, { recursive: true });
		mkdirSync(join(wt, MUTATION_CACHE_SNAPSHOT_DIR), { recursive: true });
		for (const [name, content] of Object.entries(files))
			writeFileSync(snap({ cacheDir, wt }, name), content);
		return { cacheDir, wt };
	}
	const snap = (f: Fixture, name: string): string =>
		join(f.wt, MUTATION_CACHE_SNAPSHOT_DIR, name);

	test("an empty board cache seeds the snapshot file into reports/", async () => {
		const f = snapshotFixture({ [A]: "snapshot verdicts" });
		const lines: string[] = [];
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.seeded).toEqual([A]);
		expect(r.fromSnapshot).toEqual([A]);
		expect(readFileSync(inReports(f, A), "utf8")).toBe("snapshot verdicts");
		expect(lines).toContain(
			`+ mutation cache: seeded from the git snapshot ${A}`,
		);
	});

	test("a board cache file wins over the snapshot file with the same name", async () => {
		const f = snapshotFixture({ [A]: "snapshot A", [B]: "snapshot B" });
		writeFileSync(join(f.cacheDir, A), "board A");
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(readFileSync(inReports(f, A), "utf8")).toBe("board A");
		expect(readFileSync(inReports(f, B), "utf8")).toBe("snapshot B");
		expect(r.seeded).toEqual([A, B]);
		expect(r.fromSnapshot).toEqual([B]);
	});

	test("the board cache alone seeds nothing from the snapshot", async () => {
		const f = snapshotFixture({ [A]: "snapshot A" });
		writeFileSync(join(f.cacheDir, A), "board A");
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.fromSnapshot).toEqual([]);
		expect(readFileSync(inReports(f, A), "utf8")).toBe("board A");
	});

	test("never overwrites a reports/ copy the worktree already holds, whatever its mtime", async () => {
		const f = snapshotFixture({ [A]: "snapshot verdicts" });
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		writeFileSync(inReports(f, A), "worktree verdicts");
		const old = new Date(Date.UTC(2020, 0, 1));
		utimesSync(inReports(f, A), old, old);
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.seeded).toEqual([]);
		expect(r.fromSnapshot).toEqual([]);
		expect(r.skipped).toEqual([A]);
		expect(readFileSync(inReports(f, A), "utf8")).toBe("worktree verdicts");
	});

	test("a symlink planted as a snapshot file is refused, not followed", async () => {
		const f = snapshotFixture({});
		const victim = join(dir("victim"), "outside.json");
		writeFileSync(victim, "outside");
		symlinkSync(victim, snap(f, A));
		const lines: string[] = [];
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.seeded).toEqual([]);
		expect(r.fromSnapshot).toEqual([]);
		expect(() => statSync(inReports(f, A))).toThrow();
		expect(lines.join("\n")).toContain(`refused snapshot ${A}`);
		expect(lines.join("\n")).not.toContain(victim);
	});

	test("a planted symlink at the snapshot dir refuses the listing without throwing", async () => {
		const root = dir("snaplink");
		const f: Fixture = { cacheDir: join(root, "cache"), wt: join(root, "wt") };
		mkdirSync(f.wt, { recursive: true });
		const target = join(dir("secret"), "target");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, A), "secret verdicts");
		symlinkSync(target, join(f.wt, MUTATION_CACHE_SNAPSHOT_DIR));
		const lines: string[] = [];
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.seeded).toEqual([]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("unreadable");
		expect(lines.join("\n")).not.toContain(A);
	});

	test("an oversized snapshot file is refused", async () => {
		const f = snapshotFixture({ [A]: "start" });
		truncateSync(snap(f, A), MUTATION_CACHE_MAX_BYTES + 1);
		const lines: string[] = [];
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
			log: (line) => {
				lines.push(line);
			},
		});
		expect(r.seeded).toEqual([]);
		expect(lines.join("\n")).toContain("larger than");
	});

	test("ignores a name in the snapshot dir that matches no cache pattern", async () => {
		const f = snapshotFixture({ "notes.json": "x" });
		const r = await seedMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.seeded).toEqual([]);
		expect(r.skipped).toEqual([]);
		expect(() => statSync(inReports(f, "notes.json"))).toThrow();
	});

	test("a missing snapshot dir seeds nothing", async () => {
		const root = dir("nosnap");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const r = await seedMutationCache({
			cacheDir: join(root, "cache"),
			worktreePath: wt,
		});
		expect(r).toEqual({ seeded: [], skipped: [], fromSnapshot: [] });
	});
});

describe("collectSnapshotFiles", () => {
	test("accepts a small cache file with its bytes and refuses one over the cap with its size", () => {
		const cacheDir = dir("collect");
		writeFileSync(join(cacheDir, "stryker-incremental-a.json"), "verdicts");
		const big = join(cacheDir, "stryker-incremental-big.json");
		writeFileSync(big, "start");
		truncateSync(big, MUTATION_CACHE_SNAPSHOT_MAX_BYTES + 1);
		writeFileSync(join(cacheDir, "notes.json"), "x");
		const r = collectSnapshotFiles(cacheDir);
		expect(r.files).toEqual([
			{
				name: "stryker-incremental-a.json",
				content: Buffer.from("verdicts"),
				size: 8,
			},
		]);
		expect(r.refused).toEqual([
			{
				name: "stryker-incremental-big.json",
				size: MUTATION_CACHE_SNAPSHOT_MAX_BYTES + 1,
				reason: `larger than ${MUTATION_CACHE_SNAPSHOT_MAX_BYTES} bytes`,
			},
		]);
	});

	test("accepts a file exactly at the cap", () => {
		const cacheDir = dir("collect-cap");
		const at = join(cacheDir, "stryker-incremental-cap.json");
		writeFileSync(at, "");
		truncateSync(at, MUTATION_CACHE_SNAPSHOT_MAX_BYTES);
		const r = collectSnapshotFiles(cacheDir);
		expect(r.refused).toEqual([]);
		expect(r.files.map((x) => x.size)).toEqual([
			MUTATION_CACHE_SNAPSHOT_MAX_BYTES,
		]);
	});

	test("sorts by name and skips a symlink", () => {
		const cacheDir = dir("collect-sort");
		writeFileSync(join(cacheDir, "stryker-incremental-b.json"), "b");
		writeFileSync(join(cacheDir, "stryker-incremental-a.json"), "a");
		const victim = join(dir("victim"), "outside.json");
		writeFileSync(victim, "outside");
		symlinkSync(victim, join(cacheDir, "stryker-incremental-c.json"));
		const r = collectSnapshotFiles(cacheDir);
		expect(r.files.map((x) => x.name)).toEqual([
			"stryker-incremental-a.json",
			"stryker-incremental-b.json",
		]);
	});

	test("a missing dir yields nothing", () => {
		expect(collectSnapshotFiles(join(dir("collect-missing"), "none"))).toEqual({
			files: [],
			refused: [],
		});
	});
});

test("snapshotMessage: the subject, a blank line, then one size line per file", () => {
	expect(
		snapshotMessage([
			{ name: "stryker-incremental-a.json", size: 12 },
			{ name: "stryker-incremental-b.json", size: 3456 },
		]),
	).toBe(
		[
			MUTATION_CACHE_SNAPSHOT_SUBJECT,
			"",
			"stryker-incremental-a.json: 12 bytes",
			"stryker-incremental-b.json: 3456 bytes",
		].join("\n"),
	);
});

test("the snapshot constants match the spec", () => {
	expect(MUTATION_CACHE_SNAPSHOT_DIR).toBe(".mutation-cache");
	expect(MUTATION_CACHE_SNAPSHOT_MAX_BYTES).toBe(10 * 1024 * 1024);
	expect(MUTATION_CACHE_SNAPSHOT_SUBJECT).toBe(
		"chore: snapshot the Stryker incremental caches",
	);
});

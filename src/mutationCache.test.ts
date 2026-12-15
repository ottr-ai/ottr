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
	copyBackMutationCache,
	MUTATION_CACHE_MAX_BYTES,
	MUTATION_CACHE_REPORTS_DIR,
	seedMutationCache,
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

	test("refuses an oversized file before reading it", async () => {
		const f = fixture("old verdicts");
		mkdirSync(join(f.wt, MUTATION_CACHE_REPORTS_DIR), { recursive: true });
		const big = inReports(f);
		writeFileSync(big, "start");
		truncateSync(big, MUTATION_CACHE_MAX_BYTES + 1);
		const r = await copyBackMutationCache({
			cacheDir: f.cacheDir,
			worktreePath: f.wt,
		});
		expect(r.copied).toEqual([]);
		expect(r.refused[0]!.reason).toContain("larger than");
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

test("the cap matches the OTTR-1444 gate assumption", () => {
	expect(MUTATION_CACHE_MAX_BYTES).toBe(50 * 1024 * 1024);
});

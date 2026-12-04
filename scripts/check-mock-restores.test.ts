import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	listTrackedTestFiles,
	repoRoot,
	type ScanViolation,
	scanSource,
} from "./check-mock-restores.ts";

// The call token, built from parts: the guard skips string bodies, but keeping
// the literal out of this test file keeps the pass trivially true.
const TOKEN = ["mock", ".module("].join("");
const SCRIPT = join(import.meta.dir, "check-mock-restores.ts");
const FIXTURES = join(import.meta.dir, "testdata", "mock-restore");

const fixture = (name: string): string =>
	readFileSync(join(FIXTURES, name), "utf8");

describe("mock.module restore guard", () => {
	test("passes a file that mocks and restores (the post-OTTR-1399 dev.test.ts shape)", () => {
		expect(scanSource(fixture("restored.txt"))).toBeNull();
	});

	test("fails a file that mocks without a restore and reports the use line", () => {
		const unrestored = fixture("unrestored.txt");
		const expectedLine =
			unrestored.split("\n").findIndex((l) => l.includes(TOKEN)) + 1;
		const v: ScanViolation | null = scanSource(unrestored);
		expect(v).not.toBeNull();
		expect(v?.line).toBe(expectedLine);
		expect(v?.message).toContain("afterAll");
	});

	test("passes a file whose only mention is a whole-line comment", () => {
		expect(scanSource(fixture("commented.txt"))).toBeNull();
	});

	test("fails a spy-only restore: mockRestore() does not restore the registry", () => {
		expect(scanSource(fixture("spyrestore.txt"))).not.toBeNull();
	});

	test("passes a file with apostrophe comments and brace-bearing template literals", () => {
		expect(scanSource(fixture("hardstrings.txt"))).toBeNull();
	});

	test("a string literal that quotes the token does not trigger the guard", () => {
		const src = `const s = "mock.module(";\nexport const t = 1;`;
		expect(scanSource(src)).toBeNull();
	});

	// The live reader: the guard's own walk over git's real tracked-file list.
	// Fails here the moment any tracked test file in this repo leaks a mock.
	test("every tracked *.test.ts file in this repo passes the guard", () => {
		const root = repoRoot();
		const files = listTrackedTestFiles(root);
		expect(files.length).toBeGreaterThan(0);
		for (const f of files) {
			const v = scanSource(readFileSync(join(root, f), "utf8"));
			expect(v, `${f}: ${v?.message ?? "clean"}`).toBeNull();
		}
	});

	test("exits 2 outside a git repo, so a broken scan never reads as clean", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mockguard-nogit-"));
		try {
			const run = spawnSync(process.execPath, [SCRIPT], {
				cwd: dir,
				encoding: "utf8",
			});
			expect(run.status).toBe(2);
			expect(run.stderr).toContain("no repo root");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	test("exits 1 and names the file in a scratch git repo with an unrestored mock", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-mockguard-scratch-"));
		try {
			spawnSync("git", ["init", "-q", dir]);
			writeFileSync(join(dir, "bad.test.ts"), fixture("unrestored.txt"));
			spawnSync("git", ["-C", dir, "add", "bad.test.ts"]);
			const run = spawnSync(process.execPath, [SCRIPT], {
				cwd: dir,
				encoding: "utf8",
			});
			expect(run.status).toBe(1);
			expect(run.stderr).toContain("bad.test.ts");
			expect(run.stderr).toContain("re-registers the real module");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);
});

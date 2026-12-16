import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	exemptSpecs,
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

// Stryker sandboxes copy the tree without .git (OTTR-1422 send-back 1), so the
// live-repo invariant below only runs where git resolves a work tree.
const inGitRepo =
	spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
		cwd: import.meta.dir,
		encoding: "utf8",
		stdio: "ignore",
	}).status === 0;

const fixture = (name: string): string =>
	readFileSync(join(FIXTURES, name), "utf8");

describe("mock.module restore guard", () => {
	test("passes a file that mocks and restores in one describe (the dev.test.ts shape)", () => {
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

	test("fails a hook that re-registers a different module", () => {
		expect(scanSource(fixture("wrongmodule.txt"))).not.toBeNull();
	});

	test("fails a hook whose factory builds a fresh stub instead of the snapshot", () => {
		expect(scanSource(fixture("secondstub.txt"))).not.toBeNull();
	});

	test("fails a restore hook inside describe.skip, which never runs", () => {
		expect(scanSource(fixture("skippedhook.txt"))).not.toBeNull();
	});

	test("fails when mock.module( sits in the hook call's arguments, not its callback", () => {
		expect(scanSource(fixture("hookarg.txt"))).not.toBeNull();
	});

	test("fails an inherited-key pseudo-hook such as a local toString", () => {
		expect(scanSource(fixture("protokey.txt"))).not.toBeNull();
	});

	test("passes valid TypeScript whose regex literal quotes the token", () => {
		expect(scanSource(fixture("regexuse.txt"))).toBeNull();
	});

	test("keeps the hook span intact across a regex char class holding )", () => {
		expect(scanSource(fixture("regexparen.txt"))).toBeNull();
	});

	test("reads test.skip across an inline comment and fails the never-running file", () => {
		expect(scanSource(fixture("commenttestskip.txt"))).not.toBeNull();
	});

	test("fails every mock in a file whose tests are all statically skipped", () => {
		expect(scanSource(fixture("allskip.txt"))).not.toBeNull();
	});

	test("fails a describe-scoped hook answering a mock in a later describe", () => {
		expect(scanSource(fixture("crossscope.txt"))).not.toBeNull();
	});

	test("fails a hook that restores and then re-stubs the same specifier", () => {
		expect(scanSource(fixture("restorerenmock.txt"))).not.toBeNull();
	});

	test("fails a snapshot spread with an overridden export", () => {
		expect(scanSource(fixture("spreadoverride.txt"))).not.toBeNull();
	});

	test("fails a snapshot identifier declared inside the teardown", () => {
		expect(scanSource(fixture("teardowndecl.txt"))).not.toBeNull();
	});

	test("fails a restore inside a function the callback returns but never calls", () => {
		expect(scanSource(fixture("returnedfn.txt"))).not.toBeNull();
	});

	test("passes a function-expression callback that restores canonically", () => {
		expect(scanSource(fixture("fnkeyword.txt"))).toBeNull();
	});

	test("fails a local afterAll binding shadowing bun's hook", () => {
		expect(scanSource(fixture("shadowhook.txt"))).not.toBeNull();
	});

	test("fails a marked registration: there is no in-file opt-out", () => {
		expect(scanSource(fixture("exempted.txt"))).not.toBeNull();
	});

	test("fails a marker text inside a string value", () => {
		expect(scanSource(fixture("markerstring.txt"))).not.toBeNull();
	});

	test("fails a marker line inside a template literal", () => {
		expect(scanSource(fixture("markertemplate.txt"))).not.toBeNull();
	});

	test("passes a snapshot taken after an unrelated mock but before its own mock", () => {
		expect(scanSource(fixture("latesnapshot.txt"))).toBeNull();
	});

	test("fails a hook whose first argument is an intermediary call", () => {
		expect(scanSource(fixture("hookpassthrough.txt"))).not.toBeNull();
	});

	test("reads a regex after an if head as a regex, not division", () => {
		expect(scanSource(fixture("regexif.txt"))).toBeNull();
	});

	test("keeps the hook span intact across an if-head regex char class holding )", () => {
		expect(scanSource(fixture("regexparenif.txt"))).toBeNull();
	});

	test("fails a hook inside a describe skipped with an inline comment", () => {
		expect(scanSource(fixture("commentdot.txt"))).not.toBeNull();
	});

	test("fails a snapshot that aliases the live namespace", () => {
		expect(scanSource(fixture("snapalias.txt"))).not.toBeNull();
	});

	test("fails a snapshot taken through a dynamic import inside the teardown", () => {
		expect(scanSource(fixture("snapdynimport.txt"))).not.toBeNull();
	});

	test("fails a snapshot that is a plain literal object", () => {
		expect(scanSource(fixture("snapliteral.txt"))).not.toBeNull();
	});

	test("fails a hook registered inside an if block", () => {
		expect(scanSource(fixture("conditionalhook.txt"))).not.toBeNull();
	});

	test("fails a hook registered inside a never-called function", () => {
		expect(scanSource(fixture("deadfnhook.txt"))).not.toBeNull();
	});

	test("fails a braceless if consequent hook", () => {
		expect(scanSource(fixture("bracelessif.txt"))).not.toBeNull();
	});

	test("fails a braceless for body hook", () => {
		expect(scanSource(fixture("bracelessfor.txt"))).not.toBeNull();
	});

	test("fails a hook call as an && operand", () => {
		expect(scanSource(fixture("andoperand.txt"))).not.toBeNull();
	});

	test("fails a hook call as a ternary operand", () => {
		expect(scanSource(fixture("ternaryoperand.txt"))).not.toBeNull();
	});

	test("fails a hook inside a never-called concise arrow", () => {
		expect(scanSource(fixture("concisearrow.txt"))).not.toBeNull();
	});

	test("fails a never-called helper declared inside a describe", () => {
		expect(scanSource(fixture("helperindescribe.txt"))).not.toBeNull();
	});

	test("fails a hook under an outer skipped describe", () => {
		expect(scanSource(fixture("outerskip.txt"))).not.toBeNull();
	});

	test("fails a curried arrow the hook returns and bun never calls", () => {
		expect(scanSource(fixture("curried.txt"))).not.toBeNull();
	});

	test("fails a concise-arrow restorer built and returned but never called", () => {
		expect(scanSource(fixture("returnedconcise.txt"))).not.toBeNull();
	});

	test("fails a restore nested inside an if block in the callback", () => {
		expect(scanSource(fixture("conditionalbody.txt"))).not.toBeNull();
	});

	test("fails a callback body with an early return before the restore", () => {
		expect(scanSource(fixture("earlyreturn.txt"))).not.toBeNull();
	});

	test("reads a regex after an else-if head as a regex, not division", () => {
		expect(scanSource(fixture("elseifregex.txt"))).toBeNull();
	});

	test("keeps the canonical restore intact after an else-if regex char class", () => {
		expect(scanSource(fixture("elseifparen.txt"))).toBeNull();
	});

	test("a string literal that quotes the token does not trigger the guard", () => {
		const src = `const s = "mock.module(";\nexport const t = 1;`;
		expect(scanSource(src)).toBeNull();
	});

	test("exemptions are script-level path:specifier pairs, never in-file markers", () => {
		expect(exemptSpecs("src/dev.test.ts")).toEqual({
			"./server.ts": true,
		});
		expect(exemptSpecs("src/app.test.ts")).toEqual({});
		const exempt: Record<string, true> = { "./side-effect.ts": true };
		expect(scanSource(fixture("exempted.txt"), exempt)).toBeNull();
		expect(scanSource(fixture("unrestored.txt"), exempt)).not.toBeNull();
	});

	// The live reader: the guard's own walk over git's real tracked-file list.
	// Fails here the moment any tracked test file in this repo leaks a mock.
	test.skipIf(!inGitRepo)(
		"every tracked *.test.ts file in this repo passes the guard",
		() => {
			const root = repoRoot();
			const files = listTrackedTestFiles(root);
			expect(files.length).toBeGreaterThan(0);
			for (const f of files) {
				const v = scanSource(
					readFileSync(join(root, f), "utf8"),
					exemptSpecs(f),
				);
				expect(v, `${f}: ${v?.message ?? "clean"}`).toBeNull();
			}
		},
	);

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
			expect(run.stderr).toContain("same specifier");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);
});

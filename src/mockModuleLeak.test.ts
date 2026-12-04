import { expect, test } from "bun:test";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");

// OTTR-1399 regression harness. src/dev.test.ts used to mock.module
// "../scripts/demo-data.ts" with no restore. In the mutation dry run's child —
// bun test with an explicit --config toml (the shape of both
// scripts/mutation-delta.ts's wrapper config and scripts/stryker-base.mjs's
// sanitized bunfig) — that mock crosses file boundaries: sweepSeen's seedDemo
// became the stub, seeded nothing, and its raw tracker.db open failed with
// SQLITE_CANTOPEN (the stub binding was dumped in a failing child).
//
// The fixture is a plain file copy from disk — never git: inside a Stryker
// sandbox there is no repository to read (scripts/stryker-base.mjs keeps the
// sandbox outside any repo by design), so a git archive here exits 128 and fails
// every Stryker run. The child tree lives on the OS temp filesystem, where the
// leak reproduces on this host. A first preload initializes the Stryker coverage
// namespace so the copied sources stay runnable even when they carry
// instrumentation from the enclosing sandbox.
test(
	"dev.test.ts's demo-data mock never reaches server.sweepSeen.test.ts under the --config loader",
	() => {
		const dir = mkdtempSync("/tmp/mock-leak-");
		try {
			cpSync(join(REPO, "src"), join(dir, "src"), { recursive: true });
			mkdirSync(join(dir, "scripts"), { recursive: true });
			cpSync(
				join(REPO, "scripts/demo-data.ts"),
				join(dir, "scripts/demo-data.ts"),
			);
			symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
			// The gate child's sanitized bunfig: absolute preloads into the fixture.
			// The namespace initializer comes first so instrumented copies of the
			// sources run with or without Stryker's coverage preload around them.
			const strykerNamespace = join(dir, "src/test/strykerNamespace.ts");
			writeFileSync(
				strykerNamespace,
				"globalThis.__stryker__ ??= { mutantCoverage: { static: {}, perTest: {} } };\n",
			);
			const toml = [
				"[test]",
				"preload = [",
				`\t"${strykerNamespace}",`,
				`\t"${join(dir, "src/test/tempHygiene.ts")}",`,
				`\t"${join(dir, "src/test/boardRepoGuard.ts")}",`,
				`\t"${join(dir, "src/test/suiteEnv.ts")}",`,
				"]",
				"coverage = false",
				"onlyFailures = false",
				"",
			].join("\n");
			const config = join(dir, "sanitized.toml");
			writeFileSync(config, toml);
			const run = Bun.spawnSync(
				[
					"bun",
					"test",
					`--config=${config}`,
					"--max-concurrency=1",
					"--timeout=60000",
					"src/dev.test.ts",
					"src/server.sweepSeen.test.ts",
				],
				{
					cwd: dir,
					env: { ...process.env },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			if (run.exitCode !== 0) {
				// The child's own failure names the leaking mock; show it next to this one.
				console.error(run.stderr.toString().slice(-3000));
			}
			expect(run.exitCode).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	},
	180_000,
);

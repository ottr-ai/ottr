import { expect, test } from "bun:test";
import {
	cpSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
// The child here enforces the sequence in code, never via bun's file argument
// order (bun does not guarantee it): the generated probe file statically imports
// src/dev.test.ts FIRST — its mock registers, its tests run, its afterAll
// restore fires — and only then probes the demo-data binding through the
// shared loader. The fixture is a plain file copy from disk — never git: inside
// a Stryker sandbox there is no repository to read (scripts/stryker-base.mjs
// keeps the sandbox outside any repo by design). A first preload initializes
// the Stryker coverage namespace so the copied sources stay runnable even when
// they carry instrumentation from the enclosing sandbox.
//
// The probe asserts behavior, not names: the real seedDemo seeds a pool and
// writes seeded.json into the root it is given; dev.test.ts's stub pushes into
// a private array and writes nothing (a stub arrow bound as `seedDemo:` also
// carries the name "seedDemo", so .name cannot discriminate).
test(
	"dev.test.ts's demo-data mock never reaches files that load after it under the --config loader",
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
			// The probe file: dev.test.ts first (static import order), then the
			// behavioral probe.
			writeFileSync(
				join(dir, "probe.test.ts"),
				[
					'import { existsSync, mkdtempSync, rmSync } from "node:fs";',
					'import { tmpdir } from "node:os";',
					'import { join } from "node:path";',
					'import { expect, test } from "bun:test";',
					// The static import order matters: dev.test.ts evaluates first and
					// registers its mock; the probe's dynamic import below is then
					// demo-data's first evaluation, exactly like sweepSeen's import in
					// the dry-run child.
					'import "./src/dev.test.ts";',
					"test(",
					'"the real seedDemo is bound for files that load after dev.test.ts",',
					"async () => {",
					'\tconst demoData = await import("./scripts/demo-data.ts");',
					'\tconst root = mkdtempSync(join(tmpdir(), "mock-leak-probe-"));',
					"\ttry {",
					"\t\tawait demoData.seedDemo(root, true);",
					'\t\texpect(existsSync(join(root, "seeded.json"))).toBe(true);',
					"\t} finally {",
					"\t\trmSync(root, { recursive: true, force: true, maxRetries: 5 });",
					"\t}",
					"},",
					"120_000,",
					");",
					"",
				].join("\n"),
			);
			const toml = [
				"[test]",
				"preload = [",
				`\t"${join(dir, "src/test/strykerNamespace.ts")}",`,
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
					"--timeout=120000",
					"probe.test.ts",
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
	240_000,
);

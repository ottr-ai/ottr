import { expect, test } from "bun:test";
import {
	mkdtempSync,
	readFileSync,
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
// SQLITE_CANTOPEN (five pre-fix dry-run failures; the stub binding was dumped in
// a failing child). Under the plain bunfig.toml lookup bun scopes mock.module per
// file and the same child passes, so this harness replays the leaking shape
// exactly: a fresh archive copy of the working tree, its own node_modules
// symlink, the live dev.test.ts and sweepSeen file overlaid, a --config toml with
// absolute preload paths, one sequential process, both files in order.
test(
	"dev.test.ts's demo-data mock never reaches server.sweepSeen.test.ts under the --config loader",
	() => {
		// The child tree must live on the OS temp filesystem: on this host the
		// leak reproduces only with the extracted copy there (the same mount
		// class as the gate's own sandboxes), not under the turn-home TMPDIR.
		const dir = mkdtempSync("/tmp/mock-leak-");
		try {
			const archive = Bun.spawnSync(
				["git", "archive", "HEAD"],
				{ cwd: REPO, stdout: "pipe", stderr: "pipe" },
			);
			expect(archive.exitCode).toBe(0);
			// A file hand-off, not spawnSync input: bun's input pipe mangles a
			// multi-megabyte binary tar stream.
			const archivePath = join(dir, "tree.tar");
			writeFileSync(archivePath, archive.stdout);
			const untar = Bun.spawnSync(
				["tar", "-xf", archivePath, "-C", dir],
				{
					stdout: "ignore",
					stderr: "pipe",
				},
			);
			expect(untar.exitCode).toBe(0);
			// The live files under test overlay the committed copies, so the child
			// observes the working tree, not a stale snapshot.
			for (const rel of [
				"src/dev.test.ts",
				"src/server.sweepSeen.test.ts",
				"src/test/fileMocks.ts",
			]) {
				writeFileSync(
					join(dir, rel),
					readFileSync(join(REPO, rel)),
				);
			}
			symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
			// The gate child's sanitized bunfig: the repo's own test preloads by
			// absolute path, nothing else.
			const toml = [
				"[test]",
				"preload = [",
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
			console.log(
				"[mock-leak debug] child stdout:",
				run.stdout.toString().slice(0, 2000),
			);
			console.log(
				"[mock-leak debug] child stderr:",
				run.stderr.toString().slice(0, 2000),
			);
			console.log(
				"[mock-leak debug] copy src exists:",
				readFileSync(join(dir, "src/dev.test.ts"), "utf8").length,
				readFileSync(join(dir, "src/server.sweepSeen.test.ts"), "utf8")
					.length,
			);
			expect(run.exitCode).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	},
	180_000,
);

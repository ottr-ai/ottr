import { expect, test } from "bun:test";
import { join } from "node:path";

// OTTR-1399 regression: src/dev.test.ts used to mock.module("../scripts/demo-data.ts")
// with no restore, and bun's mock.module replaces the process-wide registry entry for
// every file that loads later. The mutation dry run runs test files sequentially in one
// bun process, so there dev.test.ts's seedDemo stub reached src/server.sweepSeen.test.ts:
// its seeding wrote nothing and its raw tracker.db open failed with SQLITE_CANTOPEN.
// The child below replays that exact shape — dev.test.ts first, sweepSeen second, one
// sequential process — and must pass now that dev.test.ts restores the real module.
test(
	"the dev board's demo-data mock never reaches server.sweepSeen.test.ts",
	() => {
		const run = Bun.spawnSync(
			[
				"bun",
				"test",
				"--max-concurrency=1",
				"src/dev.test.ts",
				"src/server.sweepSeen.test.ts",
			],
			{
				cwd: join(import.meta.dir, ".."),
				env: { ...process.env },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		if (run.exitCode !== 0) {
			// The child's own failure names the leaking test; show it next to this one.
			console.error(run.stderr.toString().slice(-3000));
		}
		expect(run.exitCode).toBe(0);
	},
	180_000,
);

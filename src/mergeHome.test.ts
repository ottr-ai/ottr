import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { prepareMergeHome } from "./mergeHome.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { projectTurnUid } from "./turnUid.ts";

const linuxTest = process.platform === "linux" ? test : test.skip;
const startupFiles = [
	".omp/cache/entry",
	".omp/sessions/entry",
	".omp/run/daemons/start/clients/entry",
	".omp/logs/entry",
	".omp/puppeteer/package.json",
	".omp/natives/entry",
	".omp/webcache/entry",
	".omp/agent/sessions/entry",
	".omp/agent/cache/entry",
	".omp/agent/blobs/entry",
	".omp/agent/hindsight-outbox/start/entry",
];

for (const sourceOutbox of [false, true]) {
	linuxTest(
		`protected merge home permits omp startup writes (source outbox: ${sourceOutbox})`,
		() => {
			const uid = process.getuid?.();
			const gid = process.getgid?.();
			if (uid === undefined || gid === undefined)
				throw new Error("The runtime probe requires a POSIX identity");
			const ids =
				uid === 0 ? projectTurnUid("merge-runtime-probe") : { uid, gid };
			const root = uidFixtureDir("ottr-merge-runtime-");
			const board = join(root, "board");
			const home = join(root, "home");
			const parents = [join(home, ".omp"), join(home, ".omp/agent")];
			const sourceRun = join(board, ".omp/run");
			const sourceEntry = join(
				board,
				".omp/agent/hindsight-outbox/source-entry",
			);
			try {
				mkdirSync(join(board, ".omp/agent"), { recursive: true, mode: 0o755 });
				writeFileSync(join(board, ".omp/agent/config.yml"), "{}\n", {
					mode: 0o644,
				});
				mkdirSync(sourceRun, { mode: 0o700 });
				writeFileSync(join(sourceRun, "sentinel"), "source runtime", {
					mode: 0o600,
				});
				if (sourceOutbox) {
					mkdirSync(join(board, ".omp/agent/hindsight-outbox"), {
						mode: 0o700,
					});
					writeFileSync(sourceEntry, "source outbox", { mode: 0o600 });
				}
				prepareMergeHome(board, board, home, join(root, "state"), ids, {});
				// A same-uid runner needs read-only parents to model daemon ownership.
				for (const parent of parents) chmodSync(parent, 0o555);
				const result = spawnSync(
					process.execPath,
					[
						"-e",
						`
					const fs = require("node:fs");
					const path = require("node:path");
					if (process.getuid() === 0) throw new Error("The runtime probe must not run as root");
					for (const rel of JSON.parse(process.argv[1])) {
						const file = path.join(process.env.HOME, rel);
						fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
						fs.writeFileSync(file, JSON.stringify(rel), { mode: 0o600 });
					}
					console.log(process.getuid());
					`,
						JSON.stringify(startupFiles),
					],
					{
						uid: ids.uid,
						gid: ids.gid,
						cwd: "/",
						env: { HOME: home },
						encoding: "utf8",
						timeout: 10_000,
					},
				);
				if (result.error) throw result.error;
				expect({ status: result.status, stderr: result.stderr }).toEqual({
					status: 0,
					stderr: "",
				});
				expect(Number(result.stdout.trim())).toBe(ids.uid);
				for (const rel of startupFiles) {
					const file = join(home, rel);
					expect(readFileSync(file, "utf8")).toBe(JSON.stringify(rel));
					expect(statSync(file).uid).toBe(ids.uid);
					expect(statSync(file).mode & 0o777).toBe(0o600);
				}
				expect(
					existsSync(join(home, ".omp/agent/hindsight-outbox/source-entry")),
				).toBe(false);
				if (sourceOutbox)
					expect(readFileSync(sourceEntry, "utf8")).toBe("source outbox");
				for (const parent of parents)
					expect(statSync(parent).mode & 0o777).toBe(0o555);
				expect(statSync(sourceRun).mode & 0o777).toBe(0o700);
				expect(readFileSync(join(sourceRun, "sentinel"), "utf8")).toBe(
					"source runtime",
				);
				expect(readFileSync(join(home, ".omp/agent/config.yml"), "utf8")).toBe(
					"{}\n",
				);
				expect(statSync(join(home, ".omp/agent/config.yml")).mode & 0o777).toBe(
					0o444,
				);
			} finally {
				for (const parent of parents)
					if (existsSync(parent)) chmodSync(parent, 0o755);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

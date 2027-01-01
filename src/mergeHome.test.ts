import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareMergeHome } from "./mergeHome.ts";
import { assertMergeHomeModel, type MergeModelProbe } from "./mergeTurnUid.ts";
import { parseModelOptions } from "./models.ts";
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
		async () => {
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
				await prepareMergeHome(
					board,
					board,
					home,
					join(root, "state"),
					ids,
					{},
				);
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

const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

/** A board home whose .pi config comes from an Alate layer, as on the live board. */
function boardHome(): { root: string; board: string; agent: string } {
	const root = mkdtempSync(join(tmpdir(), "merge-home-"));
	roots.push(root);
	const board = join(root, "board");
	const layerAgent = join(
		board,
		".alate",
		"layers",
		"a915f256620d-11",
		".pi",
		"agent",
	);
	mkdirSync(layerAgent, { recursive: true, mode: 0o755 });
	for (let dir = layerAgent; dir !== root; dir = join(dir, ".."))
		chmodSync(dir, 0o755);
	writeFileSync(join(layerAgent, "settings.json"), "{}\n");
	chmodSync(join(layerAgent, "settings.json"), 0o644);
	symlinkSync(
		join(board, ".alate", "layers", "a915f256620d-11", ".pi"),
		join(board, ".pi"),
	);
	return { root, board, agent: layerAgent };
}

async function prepare(root: string, board: string): Promise<string> {
	const home = join(root, "run", "home");
	await prepareMergeHome(board, board, home, join(root, "state"), owner, {});
	return home;
}

describe("prepareMergeHome configuration copy", () => {
	test("a long copy lets the other work of the server run", async () => {
		const { root, board, agent } = boardHome();
		for (let i = 0; i < 100; i++)
			writeFileSync(join(agent, `${i}.json`), "{}\n", { mode: 0o644 });
		let rounds = 0;
		const work = (): void => {
			rounds += 1;
			next = setImmediate(work);
		};
		let next = setImmediate(work);
		const home = await prepare(root, board);
		clearImmediate(next);
		// One round after every 20 entries, not only one at the start or the end.
		expect(rounds).toBeGreaterThanOrEqual(5);
		expect(existsSync(join(home, ".pi", "agent", "99.json"))).toBe(true);
	});

	test("skips a dangling state link and copies the rest", async () => {
		const { root, board, agent } = boardHome();
		// Alate links shared runtime state that the board has not created yet.
		symlinkSync(
			join(board, ".pi", "agent", "state", "optimizer.json"),
			join(agent, "optimizer.json"),
		);
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const home = await prepare(root, board);
			expect(
				readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8"),
			).toBe("{}\n");
			expect(
				lstatSync(join(home, ".pi", "agent", "optimizer.json"), {
					throwIfNoEntry: false,
				}),
			).toBeUndefined();
			expect(warn).toHaveBeenCalledWith(
				`merge turn configuration skips a dangling link: ${join(agent, "optimizer.json")}`,
			);
		} finally {
			warn.mockRestore();
		}
	});

	test("rejects a link to an existing file outside the board home", async () => {
		const { root, board, agent } = boardHome();
		const outside = join(root, "outside.json");
		writeFileSync(outside, "{}\n");
		chmodSync(outside, 0o644);
		symlinkSync(outside, join(agent, "optimizer.json"));
		await expect(prepare(root, board)).rejects.toThrow(
			"merge turn configuration source escapes the board home",
		);
	});

	test("rejects a writable configuration file", async () => {
		const { root, board, agent } = boardHome();
		chmodSync(join(agent, "settings.json"), 0o666);
		await expect(prepare(root, board)).rejects.toThrow(
			"merge turn configuration source is writable or not daemon-owned",
		);
	});

	test("rejects a directory link cycle", async () => {
		const { root, board, agent } = boardHome();
		symlinkSync(join(board, ".pi"), join(agent, "loop"));
		await expect(prepare(root, board)).rejects.toThrow(
			"merge turn configuration link cycle",
		);
	});

	test("rejects a self link instead of skipping it", async () => {
		const { root, board, agent } = boardHome();
		symlinkSync(join(agent, "self.json"), join(agent, "self.json"));
		await expect(prepare(root, board)).rejects.toThrow("ELOOP");
	});
});

/** OTTR-1470: the merge home must carry the server home's model registry. The fixture
 *  models.db holds the real omp model_cache schema (read from a live models.db), with
 *  one provider row whose models list the incident model. The probe reads the env's
 *  real HOME the way omp reads its registry — the model_cache rows as `omp models
 *  --json` selectors — so the assertions exercise the snapshot prepareMergeHome wrote,
 *  never a stand-in file. */
function sourceModelRegistry(agent: string): void {
	const db = new Database(join(agent, "models.db"));
	try {
		db.exec(`CREATE TABLE model_cache (
	provider_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	materialization_policy TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	authoritative INTEGER NOT NULL DEFAULT 0,
	static_fingerprint TEXT NOT NULL DEFAULT '',
	header_omitted_model_ids TEXT NOT NULL DEFAULT '[]',
	unrestorable_header_model_ids TEXT NOT NULL DEFAULT '[]',
	header_restore_version INTEGER NOT NULL DEFAULT 0,
	models_hash TEXT NOT NULL DEFAULT '',
	models TEXT NOT NULL,
	PRIMARY KEY (provider_id, materialization_policy)
)`);
		db.query(
			"INSERT INTO model_cache (provider_id, version, materialization_policy, updated_at, models) VALUES (?, ?, ?, ?, ?)",
		).run(
			"openai-codex",
			15,
			"app-19.1.1:test",
			Date.now(),
			JSON.stringify([
				{
					id: "gpt-6.2-sol",
					name: "GPT 6.2 Sol",
					provider: "openai-codex",
					kind: "chat",
					contextWindow: 400000,
				},
			]),
		);
	} finally {
		db.close();
	}
}

const mergeHomeCatalog: MergeModelProbe = async (env) => {
	const db = new Database(join(env.HOME ?? "", ".omp", "agent", "models.db"), {
		readonly: true,
	});
	try {
		// A registry no omp run has refreshed yet carries no model_cache table.
		const hasCache = db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'model_cache'",
			)
			.get()?.n;
		if (!hasCache) return [];
		const models = db
			.query<{ models: string }, []>("SELECT models FROM model_cache")
			.all()
			.flatMap((row) => JSON.parse(row.models))
			.map((m) => ({
				id: String(m.id),
				name: String(m.name ?? m.id),
				kind: "chat",
				selector: `${m.provider}/${m.id}`,
				contextWindow:
					typeof m.contextWindow === "number" ? m.contextWindow : null,
			}));
		return parseModelOptions(JSON.stringify({ models })).map((m) => m.selector);
	} finally {
		db.close();
	}
};

describe("the merge home's model registry and preflight", () => {
	linuxTest(
		"a model only the source home lists resolves in the merge home",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "merge-home-models-"));
			roots.push(root);
			const board = join(root, "board");
			const agent = join(board, ".omp", "agent");
			mkdirSync(agent, { recursive: true, mode: 0o755 });
			writeFileSync(join(agent, "config.yml"), "{}\n", { mode: 0o644 });
			sourceModelRegistry(agent);
			const home = join(root, "home");
			await prepareMergeHome(
				board,
				board,
				home,
				join(root, "state"),
				owner,
				{},
			);
			const env = { HOME: home };
			// The merge-turn preflight (OTTR-1470's acceptance) resolves the card's
			// model, `:max` thinking suffix included.
			await expect(
				assertMergeHomeModel(
					env,
					owner,
					"openai-codex/gpt-6.2-sol:max",
					mergeHomeCatalog,
				),
			).resolves.toBeUndefined();
			// The snapshot itself carries the source registry's row.
			const db = new Database(join(home, ".omp", "agent", "models.db"), {
				readonly: true,
			});
			try {
				const row = db
					.query<{ models: string }, [string]>(
						"SELECT models FROM model_cache WHERE provider_id = ?",
					)
					.get("openai-codex");
				if (row === undefined || row === null)
					throw new Error("the snapshot lost the model_cache row");
				expect(JSON.parse(row.models)).toEqual([
					expect.objectContaining({ id: "gpt-6.2-sol" }),
				]);
			} finally {
				db.close();
			}
		},
	);

	linuxTest("a model no home lists refuses with the model named", async () => {
		const root = mkdtempSync(join(tmpdir(), "merge-home-models-"));
		roots.push(root);
		const board = join(root, "board");
		const agent = join(board, ".omp", "agent");
		mkdirSync(agent, { recursive: true, mode: 0o755 });
		writeFileSync(join(agent, "config.yml"), "{}\n", { mode: 0o644 });
		sourceModelRegistry(agent);
		const home = join(root, "home");
		await prepareMergeHome(board, board, home, join(root, "state"), owner, {});
		await expect(
			assertMergeHomeModel(
				{ HOME: home },
				owner,
				"openai-codex/gpt-9-ghost",
				mergeHomeCatalog,
				// The board's own list does not show it either (OTTR-1532).
				async () => [],
			),
		).rejects.toThrow(
			"the merge turn cannot start on model openai-codex/gpt-9-ghost: unknown model openai-codex/gpt-9-ghost",
		);
	});

	linuxTest(
		"a model the home's catalog misses falls to the board's model list",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "merge-home-models-"));
			roots.push(root);
			const board = join(root, "board");
			const agent = join(board, ".omp", "agent");
			mkdirSync(agent, { recursive: true, mode: 0o755 });
			writeFileSync(join(agent, "config.yml"), "{}\n", { mode: 0o644 });
			sourceModelRegistry(agent);
			const home = join(root, "home");
			await prepareMergeHome(
				board,
				board,
				home,
				join(root, "state"),
				owner,
				{},
			);
			// The home's catalog is non-empty but incomplete: the run's provider
			// access rides the auth broker, whose providers need not appear in
			// it (OTTR-1531). A model the board's own list shows must pass.
			await expect(
				assertMergeHomeModel(
					{ HOME: home },
					owner,
					"zai/glm-5.3-flash:max",
					mergeHomeCatalog,
					async () => ["zai/glm-5.3-flash"],
				),
			).resolves.toBeUndefined();
		},
	);

	linuxTest(
		"an empty registry falls back to the board's model list",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "merge-home-models-"));
			roots.push(root);
			const board = join(root, "board");
			const agent = join(board, ".omp", "agent");
			mkdirSync(agent, { recursive: true, mode: 0o755 });
			writeFileSync(join(agent, "config.yml"), "{}\n", { mode: 0o644 });
			// No source models.db: prepareMergeHome creates an empty one.
			const home = join(root, "home");
			await prepareMergeHome(
				board,
				board,
				home,
				join(root, "state"),
				owner,
				{},
			);
			await expect(
				assertMergeHomeModel(
					{ HOME: home },
					owner,
					"openai-codex/gpt-6.2-sol:max",
					mergeHomeCatalog,
					async () => ["openai-codex/gpt-6.2-sol"],
				),
			).resolves.toBeUndefined();
		},
	);

	linuxTest(
		"an empty registry and a board list without the model refuse with the model named",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "merge-home-models-"));
			roots.push(root);
			const board = join(root, "board");
			const agent = join(board, ".omp", "agent");
			mkdirSync(agent, { recursive: true, mode: 0o755 });
			writeFileSync(join(agent, "config.yml"), "{}\n", { mode: 0o644 });
			const home = join(root, "home");
			await prepareMergeHome(
				board,
				board,
				home,
				join(root, "state"),
				owner,
				{},
			);
			await expect(
				assertMergeHomeModel(
					{ HOME: home },
					owner,
					"openai-codex/gpt-6.2-sol:max",
					mergeHomeCatalog,
					async () => [],
				),
			).rejects.toThrow(
				"the merge turn cannot start on model openai-codex/gpt-6.2-sol:max: unknown model openai-codex/gpt-6.2-sol",
			);
		},
	);
});

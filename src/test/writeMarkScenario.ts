/**
 * OTTR-1584: one scenario for both backends. A store write without publishSoon() reaches
 * the next /api/state read and the next scheduler tick. The backend is fixed for a whole
 * process, so app.test.ts calls this for SQLite and runs it in a fresh child for
 * PostgreSQL.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { GlobalStore } from "../globalStore.ts";
import { ALL_CLASSES_ON } from "../notifications.ts";
import { type DatabaseConfig, databaseConfig } from "../postgresConfig.ts";
import { closePostgresBackend } from "../postgresDriver.ts";
import { ProjectStore } from "../store.ts";
import { createTurnLoop, type TurnOps, type TurnProject } from "../turn.ts";
import type { StateResponse } from "../types.ts";
import { saveSubs } from "../webpush.ts";

export async function writeMarkScenario(
	root: string,
	backend: DatabaseConfig["backend"],
): Promise<void> {
	assert.equal(databaseConfig().backend, backend);
	const global = await GlobalStore.open(root);
	const store = await ProjectStore.init(join(root, "marked"));
	const project: TurnProject = {
		store,
		name: store.name,
		path: store.path,
		target: null,
		gitless: false,
		github: null,
		protectedTarget: false,
		remote: null,
		dirty: false,
		mainUnpushed: false,
		mainBranch: null,
		latestRelease: null,
		latestImage: null,
		archReview: null,
	};
	const projects = new Map([[project.name, project]]);
	// Runs once inside the next state build, after that build read the cards.
	let duringBuild: (() => Promise<unknown>) | null = null;
	const app = await createApp({
		gstore: global,
		defaultDir: root,
		projects,
		cancel: async () => ({ removed: true }),
		stopTurn: async () => ({ ok: true }),
		finishKept: async () => ({ ok: true }),
		claimedPids: () => new Set<number>(),
		schedule: () => {},
		memoryProbe: async () => null,
		tmpSpace: () => null,
		dataSpace: () => null,
		slotsUsed: async () => {
			const write = duringBuild;
			duringBuild = null;
			await write?.();
			return 0;
		},
		serverVersion: "test",
		port: 0,
		publicHosts: [],
		shared: {
			maxTotalRuns: 3,
			reviewCheck: true,
			workCheck: true,
			idleReviews: true,
			trendingScan: true,
			commitIdentity: null,
			removedPaths: [],
			envValues: {},
			envPlain: {},
			projectPaths: [],
			projectOrder: [],
		},
		serverRef: { current: undefined },
	});
	const server = Bun.serve({ port: 0, ...app.serveOptions });
	app.serverRef.current = server;
	try {
		const titles = async (): Promise<string[]> => {
			const res = await fetch(new URL("/api/state", server.url), {
				headers: { Host: "127.0.0.1:0", Origin: "http://127.0.0.1:0" },
			});
			assert.equal(res.status, 200);
			return ((await res.json()) as StateResponse).tasks.map((t) => t.title);
		};
		await titles();
		const builds = app.stateBuilds();
		await titles();
		assert.equal(app.stateBuilds(), builds, "a quiet board keeps its frame");
		await store.createTask("written without publishSoon");
		assert.ok(
			(await titles()).includes("written without publishSoon"),
			"the next read shows a write that did not publish",
		);
		duringBuild = () => store.createTask("written during a build");
		app.publishSoon();
		await titles();
		assert.equal(duringBuild, null, "the build ran the write");
		assert.ok(
			(await titles()).includes("written during a build"),
			"a write that lands during a build reaches the next read",
		);

		// A GET that arrives while a build is held after it read the cards.
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		duringBuild = () => {
			parked.resolve();
			return release.promise;
		};
		await store.createTask("starts the held build");
		const held = titles();
		await parked.promise;
		await store.createTask("written while a build is held");
		// The next GET reads the write mark before it joins or starts a build. Release
		// the held build only after that read, so the GET surely meets it.
		const checked = Promise.withResolvers<void>();
		Object.defineProperty(store, "writeMark", {
			configurable: true,
			get: () => {
				checked.resolve();
				return Reflect.get(ProjectStore.prototype, "writeMark", store);
			},
		});
		const next = titles();
		await checked.promise;
		release.resolve();
		assert.ok(
			(await next).includes("written while a build is held"),
			"a read does not join a build that started before a write",
		);
		await held;

		let published = 0;
		// Only the members an idle tick with no cards calls.
		const ops: Partial<TurnOps> = {
			maxTotalRuns: () => 0,
			drained: () => false,
			publishSoon: () => {
				published++;
			},
			notifyLog: () => {},
			refreshRelease: async () => {},
			refreshArchReview: async () => {},
			isClean: async () => true,
			checkedOutBranch: async () => null,
			targetTracksRules: async () => false,
			hasRules: () => false,
			gateGlobal: () => global,
		};
		const loop = createTurnLoop(projects, ops as TurnOps);
		/** One tick; returns how often it published. */
		const tick = async (): Promise<number> => {
			const before = published;
			await loop.scheduleTick();
			// The tick's flag refresh runs unawaited; its fake git reads settle at once.
			await Bun.sleep(20);
			return published - before;
		};
		// The first refresh cycle publishes its own flag edge: wait for two quiet ticks.
		let calm = 0;
		for (let i = 0; calm < 2; i++) {
			assert.ok(i < 20, "the scheduler never went quiet");
			calm = (await tick()) === 0 ? calm + 1 : 0;
		}
		await store.setSettings({ releaseCommand: "bin release" });
		assert.equal(await tick(), 1, "a project store write reaches the tick");
		await global.gateSlotRelease(project.name, "no card", 1, Date.now());
		assert.equal(await tick(), 0, "a write that changed no row stays quiet");
		await global.set("note", 1);
		assert.equal(await tick(), 1, "a global store write reaches the tick");

		// A publish that changes nothing writes nothing, so an idle board stays quiet.
		// The push device makes each publish run the seen prune, like an open page.
		await saveSubs(global, [
			{
				endpoint: "https://push.example/idle",
				keys: { p256dh: "k", auth: "a" },
				addedAt: 1,
				classes: ALL_CLASSES_ON,
			},
		]);
		await global.set("inbox_seen", ["notice:x"]);
		const publish = async (): Promise<void> => {
			app.publishSoon();
			await app.publishState();
		};
		const mark = global.writeMark;
		const built = app.stateBuilds();
		await publish();
		await publish();
		assert.ok(app.stateBuilds() >= built + 2, "each publish built the state");
		assert.equal(global.writeMark, mark, "an unchanged publish writes nothing");
	} finally {
		server.stop(true);
		await app.close();
		await store.close();
		await global.close();
		await closePostgresBackend();
	}
}

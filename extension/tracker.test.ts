import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "../src/projectTree.ts";
import {
	PROPOSE_TOOL_DESCRIPTION,
	REVIEW_PROPOSE_TOOL_DESCRIPTION,
} from "../src/prompts.ts";
import { applyEvent, newEventState } from "../src/runner.ts";
import { longWaitFetchInit } from "../src/sandboxRun.ts";
import { ProjectStore } from "../src/store.ts";
import { CARD_ENV_NOTE } from "../src/tokens.ts";
import { VM_VALIDATE } from "../src/vmValidateShared.ts";
import createTracker, {
	hasAcceptanceSection,
	localRefValidationError,
	openJobParkRefusal,
	sweepRecordValidationError,
} from "./tracker.ts";

// Hermeticity: every named omp session exports OTTR_SESSION_NAME into its child shells, and an
// ambient value would flip the refusal tests below into the pinned-name path. tracker.ts reads
// the pin per call (pinnedName), so clearing it here before any test runs is enough; tests that
// need a pin set their own.
delete process.env.OTTR_SESSION_NAME;

/** The seam the extension registers through; omp's real type is not installed. */
interface RegisteredTool {
	name: string;
	description?: string;
	approval?: string;
	parameters?: Record<string, unknown>;
	loadMode?: string;
	// omp's real call passes five arguments (toolCallId, params, signal,
	// onUpdate, ctx); the extension reads the context on the gate-slot park.
	execute(
		id: string,
		params: Record<string, unknown>,
		signal?: unknown,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<ToolResult>;
}
interface ToolResult {
	content: { type: string; text: string }[];
	details: object;
}

// Minimal fake of omp's extension API: capture registered tools, hand back the shape builder.
// Captured by the fake below so tests can pin what the extension writes/reads.
const setSessionNameCalls: string[] = [];
let currentSessionName: string | undefined;
let sessionNameFails = false;
// omp hands extensions a stub whose action methods throw until its session
// initialize() patches them (OTTR-418); tests flip this to model that window.
let runtimeReady = true;
// session_stop handlers, for tests that pin what `reported` gates.
const stopHandlers: Array<(...args: unknown[]) => unknown> = [];
// tool_result handlers: the session-file redaction of git host secrets.
const resultHandlers: Array<(...args: unknown[]) => unknown> = [];
// before_agent_start handlers: the card-env guidance injected into the system prompt.
const startHandlers: Array<(...args: unknown[]) => unknown> = [];
// session_shutdown handlers: the read_project_tree snapshot removal.
const shutdownHandlers: Array<(...args: unknown[]) => unknown> = [];

function fakePi(
	tracker: typeof createTracker = createTracker,
	setSessionNameHook?: (name: string) => Promise<void>,
): Record<string, RegisteredTool> {
	const tools: Record<string, RegisteredTool> = {};
	const chain = () => {
		// ponytail: the extension only builds shapes; execute reads params directly
		const s: Record<string, unknown> = {};
		s.optional = () => s;
		// Capture describe/enum/array/record payloads: the declared schema is the tool's contract.
		s.describe = (text: unknown) => {
			s.description = text;
			return s;
		};
		return s;
	};
	const pi = {
		zod: {
			// A nested object node (productionCheck) chains optional/describe; the methods
			// stay non-enumerable, so top-level key assertions see only the shape.
			object: (shape: Record<string, unknown>) =>
				Object.defineProperties(shape, {
					optional: { value: () => shape },
					describe: {
						value: (text: unknown) =>
							Object.assign(shape, { description: text }),
					},
				}),
			enum: (values: unknown[]) => Object.assign(chain(), { values }),
			string: () => chain(),
			number: () => chain(),
			boolean: () => chain(),
			array: (element: unknown) => Object.assign(chain(), { element }),
			record: (key: unknown, value: unknown) =>
				Object.assign(chain(), { key, value }),
		},
		registerTool: (def: object) => {
			const tool = def as RegisteredTool; // omp's registerTool passes an untyped definition record
			tools[tool.name] = tool;
		},
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			if (event === "session_stop") stopHandlers.push(handler);
			if (event === "tool_result") resultHandlers.push(handler);
			if (event === "before_agent_start") startHandlers.push(handler);
			if (event === "session_shutdown") shutdownHandlers.push(handler);
		},
		getSessionName: async () => {
			if (!runtimeReady)
				throw new Error(
					"Extension runtime not initialized. Action methods cannot be called during extension loading.",
				);
			if (sessionNameFails) throw new Error("name lookup failed");
			return currentSessionName;
		},
		setSessionName: async (name: string) => {
			if (!runtimeReady)
				throw new Error(
					"Extension runtime not initialized. Action methods cannot be called during extension loading.",
				);
			if (setSessionNameHook) {
				// The hook replaces the capture: it writes the live shape omp writes, so a
				// test can run the tool's write through the real readers downstream.
				await setSessionNameHook(name);
				return;
			}
			setSessionNameCalls.push(name);
			currentSessionName = name;
		},
	};
	tracker(pi as never);
	return tools;
}

const envKeys = [
	"OTTR_BOARD_URL",
	"OTTR_BOARD_TOKEN",
	"OTTR_PROJECT",
	"OTTR_TASK_ID",
	"OTTR_RUN_TOKEN",
	"OTTR_RETRO",
	"OTTR_LEADS",
	"OTTR_REVIEW",
	"OTTR_SWEEP",
	"OTTR_TRENDING",
	"OTTR_SUPERVISOR",
	"OTTR_SUPERVISOR_ACTS",
	"OTTR_MODELS",
	"OTTR_VM_RUNNER_URL",
	"OTTR_CARD_ENV_NOTE",
	"OTTR_PROJECT_ROOTS",
	"OTTR_RETRO_PROJECT",
] as const;
function setEnv(v: Partial<Record<(typeof envKeys)[number], string>>) {
	for (const k of envKeys) if (v[k] !== undefined) process.env[k] = v[k];
}
// Bun runs test files in one process: never delete globals, restore them.
const realFetch = globalThis.fetch;
afterEach(() => {
	for (const k of envKeys) delete process.env[k];
	delete process.env.OTTR_SESSION_NAME;
	globalThis.fetch = realFetch;
	setSessionNameCalls.length = 0;
	currentSessionName = undefined;
	sessionNameFails = false;
	runtimeReady = true;
	stopHandlers.length = 0;
	resultHandlers.length = 0;
	startHandlers.length = 0;
	shutdownHandlers.length = 0;
});

// The sandbox staging signature: <project>/validate-jobs/<id>. The belt root may
// legally carry other OTTR_DATA_DIR consumers — ProjectStore adopts
// <dataRoot>/<store name> per board entry — so only this signature names a leak.
function sandboxStageDirs(root: string): string[] {
	const out: string[] = [];
	for (const project of readdirSync(root, { withFileTypes: true })) {
		if (!project.isDirectory()) continue;
		for (const leaf of readdirSync(join(root, project.name), {
			withFileTypes: true,
		}))
			if (leaf.isDirectory() && leaf.name === "validate-jobs")
				out.push(join(project.name, leaf.name));
	}
	return out;
}

// Belt against /data: merge and review turns run bun test inside the server
// container, where OTTR_DATA_DIR is the board's live data root. The sandbox_run
// execute tests set their own data root, but a future staging call that drops
// it would consult the ambient env — and the afterEach above deletes it after
// every test, so this file re-establishes the belt root before every test. The
// sandbox data guard (src/sandboxRunDataGuard.test.ts) provides
// OTTR_TEST_DATA_ROOT: the belt then IS the guard's watched dir, so such a call
// lands there and fails both this file's afterAll and the guard.
const providedRoot = process.env.OTTR_TEST_DATA_ROOT;
const beltDataRoot =
	providedRoot ?? mkdtempSync(join(tmpdir(), "ottr-tracker-ambient-"));
// Only remove and restore what this file created; the guard owns its own dir.
const ownsRoot = providedRoot === undefined;
const savedDataDir = process.env.OTTR_DATA_DIR;
beforeEach(() => {
	process.env.OTTR_DATA_DIR = beltDataRoot;
});
afterAll(() => {
	// Read, restore, remove, then assert: a failure here must not orphan the dir.
	const staged = sandboxStageDirs(beltDataRoot);
	if (savedDataDir === undefined) delete process.env.OTTR_DATA_DIR;
	else process.env.OTTR_DATA_DIR = savedDataDir;
	if (ownsRoot)
		rmSync(beltDataRoot, { recursive: true, force: true, maxRetries: 5 });
	// Nothing may stage through the ambient env; the execute tests own their root.
	expect(staged).toEqual([]);
});

const text = (r: ToolResult) => r.content[0]!.text;

// The refusal state is module-level: a static import always returns the cached instance,
// so each test imports a virgin module through a query suffix instead (test-only module
// loading boundary). No test may see a previous test's refusedOnce.
let freshModules = 0;
async function freshTools(): Promise<Record<string, RegisteredTool>> {
	stopHandlers.length = 0;
	const mod = await import(`./tracker.ts?refuse-${++freshModules}`);
	return fakePi(mod.default as typeof createTracker);
}

// OTTR-850: create_task and propose_task refuse a prompt without an Acceptance
// section, so every fixture prompt that reaches the tools carries this tail.
const acceptance = "\n\n## Acceptance\n- bun test passes";

describe("report_outcome tool", () => {
	test("declares shots, so a reported screenshot survives the harness's schema", () => {
		expect(Object.keys(fakePi().report_outcome?.parameters ?? {})).toContain(
			"shots",
		);
	});

	const clip = { path: "shots/clip.webm", description: "The camera turns." };

	test("declares video entries with a path and a description", () => {
		const schema = fakePi().report_outcome?.parameters?.videos as {
			element: Record<string, unknown>;
		};
		expect(Object.keys(schema.element)).toEqual(["path", "description"]);
	});

	test.each([
		["videos", null],
		["videos[].description", "description"],
		["videos[].path", "path"],
	] as const)("declares %s without tool help", (_field, key) => {
		const schema = fakePi().report_outcome?.parameters?.videos as {
			element: Record<"description" | "path", object>;
		};
		const field = key === null ? schema : schema.element[key];
		expect(field).toBeDefined();
		expect(field).not.toHaveProperty("description");
	});

	test("records an outcome with screenshots and videos", async () => {
		const tools = await freshTools();
		currentSessionName = "Show the camera turn";
		expect(
			text(
				await tools.report_outcome!.execute("t1", {
					status: "ready",
					summary: "done",
					shots: ["shots/frame.png"],
					videos: [clip],
				}),
			),
		).toBe("Outcome recorded: ready");
	});

	test.each([
		{ label: "null", videos: null },
		{ label: "not an array", videos: clip },
		{ label: "not an object entry", videos: [clip.path] },
		{ label: "too many entries", videos: [clip, clip, clip] },
		{ label: "blank path", videos: [{ ...clip, path: " " }] },
		{ label: "long path", videos: [{ ...clip, path: "a".repeat(513) }] },
		{ label: "missing description", videos: [{ path: clip.path }] },
		{
			label: "long description",
			videos: [{ ...clip, description: "a".repeat(301) }],
		},
	])("does not record an outcome with videos: $label", async ({ videos }) => {
		const tools = await freshTools();
		currentSessionName = "Show the camera turn";
		await expect(
			tools.report_outcome!.execute("t1", {
				status: "ready",
				summary: "done",
				videos,
			}),
		).rejects.toThrow("Pass videos as an array");
		const stop = stopHandlers[0]?.() as { decision?: string } | undefined;
		expect(stop?.decision).toBe("block");
	});

	test("declares dependsOn with a hint naming the hold behavior", () => {
		const tools = fakePi().report_outcome;
		const params = tools?.parameters ?? {};
		expect(Object.keys(params)).toContain("dependsOn");
		// unchecked cast: the fake schema shape is built in this file's harness, not external input
		const dependsOn = params.dependsOn as { description?: string };
		expect(dependsOn.description).toContain(
			"requeues the card in its current stage",
		);
	});

	test("description names dependsOn", () => {
		expect(fakePi().report_outcome?.description).toContain("dependsOn");
	});

	// The gate-slot park text and the tool description must name every required
	// report_outcome argument (OTTR-1570): a park that omits status or summary
	// fails the runner's report validation and costs a retry.
	test("description names the report_outcome arguments for a gate-slot park", () => {
		const d = fakePi().gate_slot?.description ?? "";
		expect(d).toContain('status "needs_you"');
		expect(d).toContain("one-line summary");
		expect(d).toContain("details that start with");
	});

	test("records an outcome that carries dependsOn", async () => {
		const tools = await freshTools();
		currentSessionName = "Hold for siblings";
		expect(
			text(
				await tools.report_outcome!.execute("t1", {
					status: "needs_you",
					summary: "blocked on fix",
					dependsOn: ["id1"],
				}),
			),
		).toBe("Outcome recorded: needs_you");
	});

	test("records an outcome that carries dependsWhy", async () => {
		const tools = await freshTools();
		currentSessionName = "Hold for siblings";
		expect(
			text(
				await tools.report_outcome!.execute("t1", {
					status: "needs_you",
					summary: "blocked on fix",
					dependsOn: ["id1"],
					dependsWhy: {
						id1: { kind: "result", text: "needs its merged output" },
					},
				}),
			),
		).toBe("Outcome recorded: needs_you");
	});
});

describe("report_outcome refuses once while the session has no name", () => {
	const call = (tools: Record<string, RegisteredTool>) =>
		tools.report_outcome!.execute("t1", { status: "ready", summary: "done" });

	test("first call without a name throws the rename hint and leaves reported false", async () => {
		const tools = await freshTools();
		let err: unknown;
		try {
			await call(tools);
		} catch (e) {
			err = e;
		}
		expect((err as Error).message).toContain("rename");
		// reported stays false: session_stop still blocks for the missing outcome.
		const stop = stopHandlers[0]?.() as { decision?: string } | undefined;
		expect(stop?.decision).toBe("block");
	});

	test("rename, then a second call, records the second outcome", async () => {
		const tools = await freshTools();
		await expect(call(tools)).rejects.toThrow(/rename/);
		await tools.rename!.execute("t2", { title: "Fix the report gate" });
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a second call without a rename records the outcome", async () => {
		const tools = await freshTools();
		await expect(call(tools)).rejects.toThrow(/rename/);
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a named session records on the first call", async () => {
		currentSessionName = "Pinned review name";
		const tools = await freshTools();
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a getSessionName failure records on the first call", async () => {
		sessionNameFails = true;
		const tools = await freshTools();
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a retro run without a name records on the first call", async () => {
		setEnv({ OTTR_RETRO: "1" });
		const tools = await freshTools();
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a trending scout run without a name records on the first call", async () => {
		setEnv({ OTTR_TRENDING: "1" });
		const tools = await freshTools();
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});
});

// The failed model call, in the shape omp's session log holds: OTTR-1530's session
// (01a2a353, 2026-12-23) ended each retry cycle with exactly this record — an
// assistant message with stopReason "error", empty content, zero usage, and the
// retry budget's error text. omp hands the same message object to the session_stop
// event as `last_assistant_message` and inside the settle's `messages`.
const failedModelCall = {
	role: "assistant",
	content: [],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-opus-5-5",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	timestamp: 1798036516884,
	errorMessage: "Retry budget exhausted after 10 retries: Connection error.",
	errorId: 135168,
	duration: 46808.577170000004,
	completedAt: 1798036563696,
};
// An ordinary settle: the agent answered in text and never called report_outcome.
const ordinaryStop = {
	role: "assistant",
	content: [{ type: "text", text: "Work done; report follows." }],
	usage: {
		input: 100,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 110,
		cost: {
			input: 0.001,
			output: 0.0001,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0.0011,
		},
	},
	stopReason: "stop",
	timestamp: 1798036516884,
};
// omp's session_stop event (shared-events.d.ts SessionStopEvent): the fields the
// handler reads. `last_assistant_message` is the settle's last assistant message;
// omp passes it alongside the settled messages.
const stopEvent = (messages: unknown[], last?: unknown) => ({
	type: "session_stop",
	messages,
	turn_id: 1,
	last_assistant_message: last,
	session_id: "01a2a353",
	stop_hook_active: false,
});
const fireStop = (event?: unknown) =>
	(stopHandlers[0] as (...args: unknown[]) => unknown)(event);

describe("session_stop nudge", () => {
	test("a failed model call gets no nudge: the run ends with its error", async () => {
		await freshTools();
		expect(
			fireStop(stopEvent([failedModelCall], failedModelCall)),
		).toBeUndefined();
	});

	test("an event without last_assistant_message skips on the log's error record", async () => {
		await freshTools();
		expect(fireStop(stopEvent([failedModelCall]))).toBeUndefined();
	});

	test("an ordinary stop without report_outcome keeps the nudge, text included", async () => {
		await freshTools();
		const stop = fireStop(stopEvent([ordinaryStop], ordinaryStop)) as {
			decision?: string;
			reason?: string;
		};
		expect(stop?.decision).toBe("block");
		expect(stop?.reason).toBe(
			"Before finishing, call the report_outcome tool (status ready | answered | integrated | needs_you, " +
				"a 1-3 line summary, optional details and question). The task tracker reads it to decide what happens next.",
		);
	});

	test("the cap holds at two nudges and an error stop consumes none of it", async () => {
		await freshTools();
		const ordinary = stopEvent([ordinaryStop], ordinaryStop);
		expect(fireStop(ordinary)).toMatchObject({ decision: "block" });
		// The failed model call: no nudge, and the cap does not move.
		expect(
			fireStop(stopEvent([failedModelCall], failedModelCall)),
		).toBeUndefined();
		expect(fireStop(ordinary)).toMatchObject({ decision: "block" });
		expect(fireStop(ordinary)).toBeUndefined();
	});

	test("a stop that is not a failed model call keeps the nudge", async () => {
		await freshTools();
		const aborted = {
			...ordinaryStop,
			stopReason: "aborted",
			errorMessage: "aborted by user",
		};
		const stop = fireStop(stopEvent([aborted], aborted)) as {
			decision?: string;
		};
		expect(stop?.decision).toBe("block");
	});
});

describe("report_outcome applies the pinned session name", () => {
	const call = (tools: Record<string, RegisteredTool>) =>
		tools.report_outcome!.execute("t1", { status: "ready", summary: "done" });
	// The retry loop paces itself with real setTimeout calls, and bun:test 1.4.4's fake
	// timers lack advanceTimersByTimeAsync, so tests wait out one real 500 ms attempt gap.
	const settle = async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 600);
		await promise;
	};

	test("an unnamed pinned session records at once and applies the pin", async () => {
		// Padded: pins the trim in tracker.ts pinnedName.
		process.env.OTTR_SESSION_NAME = " Board check ";
		runtimeReady = false; // the load-time attempt dies on omp's stub, as in OTTR-413
		const tools = await freshTools();
		await settle();
		runtimeReady = true;
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
		expect(setSessionNameCalls).toEqual(["Board check"]);
		expect(currentSessionName).toBe("Board check");
		await settle(); // let the deferred retry loop finish so no timer leaks
	});

	test("the deferred retry names the session once omp's runtime is ready", async () => {
		process.env.OTTR_SESSION_NAME = "Review";
		runtimeReady = false;
		const tools = await freshTools();
		await settle(); // the load-time attempt fires here and dies on the stub
		expect(setSessionNameCalls).toEqual([]);
		runtimeReady = true;
		await settle();
		expect(setSessionNameCalls).toEqual(["Review"]);
		expect(currentSessionName).toBe("Review");
		expect(text(await call(tools))).toBe("Outcome recorded: ready");
	});

	test("a named pinned session is not renamed", async () => {
		process.env.OTTR_SESSION_NAME = "Review";
		runtimeReady = false;
		await freshTools();
		await settle(); // the load-time attempt fires here and dies on the stub
		currentSessionName = "Agent named it first";
		runtimeReady = true;
		await settle(); // the retry sees the agent's name and leaves it alone
		expect(setSessionNameCalls).toEqual([]);
	});

	test("an unnamed session without a pinned name still refuses once", async () => {
		const tools = await freshTools();
		await expect(call(tools)).rejects.toThrow(/rename/);
		// Yield one macrotask: a wrongly scheduled load-time naming loop (setTimeout 0) then
		// fires before the assertion, and with no pin none may run, let alone set an empty
		// name — this kills the registration-guard mutants at tracker.ts's pinnedName guard.
		// Real scheduling, not fake timers: bun:test 1.4.4's fake timers lack
		// advanceTimersByTimeAsync (see the settle helper above).
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve);
		await promise;
		expect(setSessionNameCalls).toEqual([]);
	});
});

// OTTR-1474: a wrong resume field must never park a finished turn. report_outcome
// refuses it inside the turn (a thrown error, which the runner does not record), and
// accepts the harmless forms: a blank resumeAfter, a `#`-prefixed or lower-case id.
describe("report_outcome validates the needs_you resume fields in-turn", () => {
	interface SeenRequest {
		method: string;
		path: string;
		body: unknown;
		token: string | null;
	}
	// Every request the fake board got; the beforeEach empties it.
	const seen: SeenRequest[] = [];
	let stopBoard = () => {};
	let tools: Record<string, RegisteredTool>;
	beforeEach(async () => {
		seen.length = 0;
		// The fake board's resume-target route: these ids resolve to VELV-414, `ottr-1`
		// to the reporting card itself, any other id is the board's 404 refusal.
		const listener = Bun.serve({
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as { id: string };
				seen.push({
					method: req.method,
					path: new URL(req.url).pathname,
					body,
					token: req.headers.get("x-board-token"),
				});
				if (["VELV-414", "velv-414", "#velv-414"].includes(body.id))
					return Response.json({ id: "VELV-414", project: "velv" });
				if (body.id === "ottr-1")
					return Response.json({ id: "OTTR-1", project: "ottr" });
				return Response.json(
					{
						// Like the board: the refusal names the normalized id.
						error: `report_outcome's resumeWhenDone names #${body.id.replace(/^#+/, "").toUpperCase()}, which is not a card in this project. Fix resumeWhenDone, or omit it, and call report_outcome again.`,
					},
					{ status: 404 },
				);
			},
		});
		stopBoard = () => listener.stop(true);
		setEnv({
			OTTR_BOARD_URL: `http://127.0.0.1:${listener.port}`,
			OTTR_BOARD_TOKEN: "board-secret",
			OTTR_PROJECT: "ottr",
			OTTR_TASK_ID: "OTTR-1",
		});
		tools = await freshTools();
		// A named session: the title gate must not be what refuses or records.
		currentSessionName = "Resume field checks";
	});
	afterEach(() => {
		stopBoard();
	});
	const park = (fields: Record<string, unknown>, status = "needs_you") =>
		tools.report_outcome!.execute("t1", {
			status,
			summary: "parked",
			question: "Which one?",
			...fields,
		});
	const daysAhead = (days: number) =>
		new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

	test('a blank resumeAfter ("") counts as absent and asks the board nothing', async () => {
		expect(text(await park({ resumeAfter: "" }))).toBe(
			"Outcome recorded: needs_you",
		);
		expect(seen).toEqual([]);
	});

	test("a whitespace-only resumeAfter counts as absent", async () => {
		expect(text(await park({ resumeAfter: "   " }))).toBe(
			"Outcome recorded: needs_you",
		);
	});

	test("a non-ISO resumeAfter is refused in-turn", async () => {
		await expect(park({ resumeAfter: "next tuesday" })).rejects.toThrow(
			'report_outcome\'s resumeAfter is not a valid ISO time (got "next tuesday"). Use YYYY-MM-DD or a date-time with a zone (Z or ±HH:MM), or omit resumeAfter, and call report_outcome again.',
		);
		// reported stays false: session_stop still blocks for the missing outcome.
		const stop = stopHandlers[0]?.() as { decision?: string } | undefined;
		expect(stop?.decision).toBe("block");
	});

	test("a resumeAfter past the 14-day cap is refused; one 2 days ahead records", async () => {
		await expect(park({ resumeAfter: daysAhead(30) })).rejects.toThrow(
			/resumeAfter is more than 14 days ahead \(cap \d{4}-\d{2}-\d{2}T[\d:.]+Z\)\. .*call report_outcome again\./,
		);
		expect(text(await park({ resumeAfter: daysAhead(2).slice(0, 10) }))).toBe(
			"Outcome recorded: needs_you",
		);
	});

	test('resumeWhenDone "#velv-414" resolves on the board and records', async () => {
		expect(text(await park({ resumeWhenDone: "  #velv-414 " }))).toBe(
			"Outcome recorded: needs_you",
		);
		expect(seen).toEqual([
			{
				method: "POST",
				path: "/api/projects/ottr/resume-target",
				body: { id: "#velv-414" },
				token: "board-secret",
			},
		]);
	});

	test('resumeWhenDone "velv-414" resolves on the board and records', async () => {
		expect(text(await park({ resumeWhenDone: "velv-414" }))).toBe(
			"Outcome recorded: needs_you",
		);
		expect(seen.map((r) => r.body)).toEqual([{ id: "velv-414" }]);
	});

	test("a resumeWhenDone the board cannot resolve is refused with the board's text", async () => {
		await expect(park({ resumeWhenDone: "VELV-999" })).rejects.toThrow(
			"report_outcome's resumeWhenDone names #VELV-999, which is not a card in this project. Fix resumeWhenDone, or omit it, and call report_outcome again.",
		);
	});

	test("a resumeWhenDone that resolves to the reporting card itself is refused", async () => {
		await expect(park({ resumeWhenDone: "ottr-1" })).rejects.toThrow(
			"report_outcome's resumeWhenDone names #OTTR-1, which is this card itself. Name another card, or omit resumeWhenDone, and call report_outcome again.",
		);
	});

	test("a status other than needs_you ignores the resume fields", async () => {
		expect(
			text(
				await park(
					{ resumeAfter: "garbage", resumeWhenDone: "VELV-999" },
					"ready",
				),
			),
		).toBe("Outcome recorded: ready");
		expect(seen).toEqual([]);
	});

	test("an unreachable board records the outcome: the board's settle is the backstop", async () => {
		const closed = Bun.serve({ port: 0, fetch: () => new Response() });
		const port = closed.port;
		closed.stop(true);
		process.env.OTTR_BOARD_URL = `http://127.0.0.1:${port}`;
		expect(text(await park({ resumeWhenDone: "VELV-1" }))).toBe(
			"Outcome recorded: needs_you",
		);
	});

	test("a session without board env records the outcome", async () => {
		delete process.env.OTTR_BOARD_URL;
		expect(text(await park({ resumeWhenDone: "VELV-999" }))).toBe(
			"Outcome recorded: needs_you",
		);
		expect(seen).toEqual([]);
	});

	test("a refused call can be corrected in the same turn", async () => {
		await expect(park({ resumeWhenDone: "VELV-999" })).rejects.toThrow(
			/resumeWhenDone names #VELV-999/,
		);
		await expect(park({ resumeAfter: "next tuesday" })).rejects.toThrow(
			/not a valid ISO time/,
		);
		expect(text(await park({ resumeWhenDone: "#velv-414" }))).toBe(
			"Outcome recorded: needs_you",
		);
		const stop = stopHandlers[0]?.() as { decision?: string } | undefined;
		expect(stop?.decision).not.toBe("block");
	});
});

// A report whose dependsOn names the card itself parks the card forever (OTTR-1540,
// 1595, 1633), so report_outcome refuses the self id inside the turn, before anything
// records; the settle's badDep backstop stays. The match is trim + case-insensitive; another card's id passes.
describe("dependsOn refuses the card itself", () => {
	beforeEach(() => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "ottr",
			OTTR_TASK_ID: "OTTR-1",
		});
	});

	test("report_outcome throws the exact error and records nothing", async () => {
		const tools = await freshTools();
		currentSessionName = "Self dependency";
		await expect(
			tools.report_outcome!.execute("t1", {
				status: "needs_you",
				summary: "parked",
				dependsOn: [" ottr-1 "],
			}),
		).rejects.toThrow(
			"Error: dependsOn names this card itself (#OTTR-1). A card cannot wait on its own report; remove the self id and call the tool again.",
		);
		// reported stays false: session_stop still blocks for the missing outcome.
		const stop = stopHandlers[0]?.() as { decision?: string } | undefined;
		expect(stop?.decision).toBe("block");
	});

	test("create_task files a follow-up that waits for its filing card", async () => {
		const tools = await freshTools();
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "child1" }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await tools.create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			dependsOn: ["OTTR-1"],
		});
		expect(text(out)).toContain("child1");
		expect(body).toMatchObject({ followUpOf: "OTTR-1", dependsOn: ["OTTR-1"] });
	});

	test("another card's id passes both tools", async () => {
		const tools = await freshTools();
		currentSessionName = "Sibling hold";
		expect(
			text(
				await tools.report_outcome!.execute("t1", {
					status: "needs_you",
					summary: "parked",
					dependsOn: ["OTTR-2"],
				}),
			),
		).toBe("Outcome recorded: needs_you");
		let seen: { url: string; body: unknown } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), body: JSON.parse(String(init.body)) };
			return new Response(JSON.stringify({ id: "child1" }), { status: 200 });
		}) as unknown as typeof fetch;
		expect(
			text(
				await tools.create_task!.execute("t1", {
					prompt: `p${acceptance}`,
					dependsOn: ["OTTR-2"],
				}),
			),
		).toContain("child1");
		expect(seen!.url).toBe("http://127.0.0.1:4747/api/projects/ottr/tasks");
		expect(seen!.body).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "OTTR-1",
			dependsOn: ["OTTR-2"],
		});
	});
});

describe("create_task tool", () => {
	test("registers headless-safe like the other board tools", () => {
		const tools = fakePi();
		expect(tools.create_task).toBeDefined();
		expect(tools.create_task?.approval).toBe("read");
		expect(tools.create_task?.loadMode).toBe("essential");
	});

	test("posts the prompt to the project's tasks route with followUpOf, model and the board token", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_BOARD_TOKEN: "boot-token",
			OTTR_PROJECT: "ottr",
			OTTR_TASK_ID: "parent1",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "abc12345" }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `  implement the thing  ${acceptance}`,
			model: " zai/glm ",
		});
		expect(seen!.url).toBe("http://127.0.0.1:4747/api/projects/ottr/tasks");
		expect(seen!.init.method).toBe("POST");
		expect(seen!.init.headers).toMatchObject({
			"content-type": "application/json",
			origin: "http://127.0.0.1:4747",
			"x-board-token": "boot-token",
		});
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			prompt: `implement the thing  ${acceptance}`,
			followUpOf: "parent1",
			model: "zai/glm",
		});
		expect(text(out)).toContain("abc12345");
	});

	test("omits the model and productionCheck keys when none given", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://localhost:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().create_task!.execute("t1", { prompt: `p${acceptance}` });
		expect(body).toEqual({ prompt: `p${acceptance}`, followUpOf: "t" });
	});

	test("sends a given productionCheck in the POST body as the agent passed it", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://localhost:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		const productionCheck = { kind: "needsReason", pattern: "stale lock" };
		await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			productionCheck,
		});
		expect(seen!.url).toBe("http://localhost:4747/api/projects/p/tasks");
		expect(seen!.init.method).toBe("POST");
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "t",
			productionCheck,
		});
	});

	test("sends a given dependsWhy in the POST body as the agent passed it", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://localhost:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		const dependsWhy = {
			dep1: { kind: "result", text: "needs its merged output" },
		};
		await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			dependsOn: ["dep1"],
			dependsWhy,
		});
		expect(seen!.url).toBe("http://localhost:4747/api/projects/p/tasks");
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "t",
			dependsOn: ["dep1"],
			dependsWhy,
		});
	});

	test("omits the dependsWhy key when none given", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://localhost:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			dependsOn: ["dep1"],
		});
		expect(body).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "t",
			dependsOn: ["dep1"],
		});
	});

	test("refuses a model that is an agent type, not a model id, and fetches nothing", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			model: "sonic",
		});
		expect(text(out)).toBe(
			"Error: sonic is not a model; omit model to use the board default, or pass provider/model such as anthropic/claude-opus-5-5.",
		);
		expect(called).toBe(false);
	});

	test("surfaces the board's catalog refusal with its fix", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error:
						"model zai/retired: unknown model zai/retired. Omit model to use the board default, or pick provider/model from the New task model list",
				}),
				{ status: 400 },
			)) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			model: "zai/retired",
		});
		expect(text(out)).toContain("HTTP 400");
		expect(text(out)).toContain("unknown model zai/retired");
	});

	test("project param files into the named project's route and still links back", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "abc12345" }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			project: " agent-data ",
		});
		expect(seen!.url).toBe(
			"http://127.0.0.1:4747/api/projects/agent-data/tasks",
		);
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "t",
		});
		expect(text(out)).toContain("abc12345");
		expect(text(out)).toContain("agent-data");
	});

	test("without project the card files in its own project", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "abc12345" }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(seen!.url).toBe("http://127.0.0.1:4747/api/projects/p/tasks");
		expect(text(out)).toContain("abc12345");
	});

	test("a blank project refuses before any HTTP call", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			project: "   ",
		});
		expect(text(out)).toContain("non-empty");
		expect(called).toBe(false);
	});

	test("without injected coordinates it refuses honestly and fetches nothing", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", { prompt: "p" });
		expect(text(out)).toContain("unavailable");
		expect(called).toBe(false);
	});

	test("rejects an empty or oversized prompt before any HTTP call", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		for (const prompt of ["   ", "x".repeat(20001)]) {
			const out = await fakePi().create_task!.execute("t1", { prompt });
			expect(text(out)).toContain("1-20000");
		}
		expect(called).toBe(false);
	});

	test("surfaces the board's error status and message", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "unknown followUpOf task" }), {
				status: 404,
			})) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toContain("HTTP 404");
		expect(text(out)).toContain("unknown followUpOf task");
	});

	test("reports an unreachable board without throwing", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toContain("unreachable");
		expect(text(out)).toContain("connection refused");
	});

	test("refuses a prompt without an Acceptance section and files no card", async () => {
		// The seeded URL is the listener's own host and port, so a wrongly sent
		// request is observable on the wire and its count must stay zero.
		let received = 0;
		const listener = Bun.serve({
			port: 0,
			fetch: () => {
				received++;
				return new Response(JSON.stringify({ id: "x" }), { status: 200 });
			},
		});
		setEnv({
			OTTR_BOARD_URL: `http://localhost.:${listener.port}`,
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		try {
			const out = await fakePi().create_task!.execute("t1", { prompt: "p" });
			expect(text(out)).toBe(
				'Error: the prompt needs an "Acceptance" section with at least one observable check (a command to run or a result to see). Add it and call create_task again.',
			);
			expect(received).toBe(0);
		} finally {
			listener.stop(true);
		}
	});

	test("refuses a prompt that references local:// and files no card", async () => {
		// OTTR-1687: omp resolves local:// inside this session's own folder only,
		// and a new card runs in a fresh session (often another project's uid)
		// that can never read it. The seeded URL is the listener's own host and
		// port, so a wrongly sent request is observable on the wire and its
		// count must stay zero.
		let received = 0;
		const listener = Bun.serve({
			port: 0,
			fetch: () => {
				received++;
				return new Response(JSON.stringify({ id: "x" }), { status: 200 });
			},
		});
		setEnv({
			OTTR_BOARD_URL: `http://localhost.:${listener.port}`,
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		try {
			for (const ref of ["local://payload.tar.gz", "LOCAL://payload.tar.gz"]) {
				const out = await fakePi().create_task!.execute("t1", {
					prompt: `Unpack ${ref} and continue${acceptance}`,
				});
				expect(text(out)).toContain("references local://");
				expect(text(out)).toContain("A new card runs in a fresh session");
				expect(text(out)).toContain("Put the content into the prompt");
				expect(text(out)).toContain("commit the file to a branch");
				expect(text(out)).toContain("call create_task again");
			}
			expect(received).toBe(0);
		} finally {
			listener.stop(true);
		}
	});

	test("files a prompt that only says local or names a localhost URL", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		const prompt = `Check the service at http://localhost:4852 and the local cache${acceptance}`;
		const out = await fakePi().create_task!.execute("t1", { prompt });
		expect(text(out)).toContain("x");
		expect(body).toEqual({ prompt, followUpOf: "t" });
	});

	test("files a prompt whose text names a different scheme, notlocal://", async () => {
		// Send-back fix (OTTR-1687): the matcher reads the URI scheme, so a
		// scheme like notlocal:// — not this session's folder — files.
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "y" }), { status: 200 });
		}) as unknown as typeof fetch;
		const prompt = `Re-run the loader at notlocal://asset and continue${acceptance}`;
		const out = await fakePi().create_task!.execute("t1", { prompt });
		expect(text(out)).toContain("y");
		expect(body).toEqual({ prompt, followUpOf: "t" });
	});
});

describe("trending scout tools", () => {
	const scoutEnv = {
		OTTR_BOARD_URL: "http://127.0.0.1:4747",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_PROJECT: "ottr",
		OTTR_TASK_ID: "scout1",
		OTTR_TRENDING: "1",
	};

	test("absent without OTTR_TRENDING so other runs never see them", () => {
		const tools = fakePi();
		expect(tools.propose_repo).toBeUndefined();
		expect(tools.judge_repo).toBeUndefined();
	});

	test("present with OTTR_TRENDING and headless-safe like the other board tools", () => {
		setEnv({ OTTR_TRENDING: "1" });
		const tools = fakePi();
		for (const name of ["propose_repo", "judge_repo"]) {
			expect(tools[name]?.approval).toBe("read");
			expect(tools[name]?.loadMode).toBe("essential");
		}
		expect(Object.keys(tools.propose_repo?.parameters ?? {})).toEqual([
			"repo",
			"title",
			"prompt",
		]);
		expect(Object.keys(tools.judge_repo?.parameters ?? {})).toEqual([
			"repo",
			"verdict",
			"reason",
		]);
	});

	test("propose_repo posts a filed verdict for this scout with the board token", async () => {
		setEnv(scoutEnv);
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ ok: true, id: "OTTR-9" }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().propose_repo!.execute("t1", {
			repo: " acme/widget ",
			title: " Adopt widget for the board ",
			prompt: "  Header\nFit\nRisks\nDraft  ",
		});
		expect(seen!.url).toBe(
			"http://127.0.0.1:4747/api/projects/ottr/trending/verdicts",
		);
		expect(seen!.init.method).toBe("POST");
		expect(seen!.init.headers).toMatchObject({
			"content-type": "application/json",
			origin: "http://127.0.0.1:4747",
			"x-board-token": "boot-token",
		});
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			scoutId: "scout1",
			repo: "acme/widget",
			verdict: "filed",
			reason: "Adopt widget for the board",
			prompt: "Header\nFit\nRisks\nDraft",
			title: "Adopt widget for the board",
		});
		expect(text(out)).toBe("Proposal OTTR-9 filed for acme/widget.");
	});

	test("judge_repo posts its verdict and reason", async () => {
		setEnv(scoutEnv);
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().judge_repo!.execute("t1", {
			repo: "acme/widget",
			verdict: "deferred",
			reason: " fits, but the cap is used up ",
		});
		expect(body).toEqual({
			scoutId: "scout1",
			repo: "acme/widget",
			verdict: "deferred",
			reason: "fits, but the cap is used up",
		});
		expect(text(out)).toBe("Recorded deferred for acme/widget.");
	});

	test("the board's refusal and an unreachable board come back as Error text, never a throw", async () => {
		setEnv(scoutEnv);
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "proposal cap reached" }), {
				status: 409,
			})) as unknown as typeof fetch;
		const refused = await fakePi().propose_repo!.execute("t1", {
			repo: "acme/widget",
			prompt: "p",
		});
		expect(text(refused)).toStartWith("Error: ");
		expect(text(refused)).toContain("HTTP 409");
		expect(text(refused)).toContain("proposal cap reached");
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const down = await fakePi().judge_repo!.execute("t1", {
			repo: "acme/widget",
			verdict: "no_fit",
			reason: "r",
		});
		expect(text(down)).toContain("unreachable");
		expect(text(down)).toContain("connection refused");
	});

	test("bad params refuse before any HTTP call", async () => {
		setEnv(scoutEnv);
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const tools = fakePi();
		for (const params of [
			{ repo: "widget", prompt: "p" },
			{ repo: "acme/widget", prompt: "   " },
			{ repo: "acme/widget", prompt: "p", title: "x".repeat(201) },
		])
			expect(text(await tools.propose_repo!.execute("t1", params))).toStartWith(
				"Error: ",
			);
		for (const params of [
			{ repo: "acme/widget", verdict: "filed", reason: "r" },
			{ repo: "acme/widget", verdict: "no_fit", reason: "  " },
			{ repo: "acme/widget", verdict: "no_fit", reason: "x".repeat(501) },
		])
			expect(text(await tools.judge_repo!.execute("t1", params))).toStartWith(
				"Error: ",
			);
		expect(called).toBe(false);
	});

	test("propose_repo refuses a prompt that references local:// before any HTTP call", async () => {
		// The trending proposal becomes a card prompt; the same local:// gap
		// applies. The seeded URL is the listener's own host and port, so a
		// wrongly sent verdict is observable and its count must stay zero.
		let received = 0;
		const listener = Bun.serve({
			port: 0,
			fetch: () => {
				received++;
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			},
		});
		setEnv({
			...scoutEnv,
			OTTR_BOARD_URL: `http://localhost.:${listener.port}`,
		});
		try {
			const out = await fakePi().propose_repo!.execute("t1", {
				repo: "acme/widget",
				prompt: `Header\nThe scan staged its bundle at local://scan.tar.gz\nDraft${acceptance}`,
			});
			expect(text(out)).toContain("references local://");
			expect(text(out)).toContain("call propose_repo again");
			expect(received).toBe(0);
		} finally {
			listener.stop(true);
		}
	});
});

describe("supervisor tools", () => {
	const supervisorEnv = {
		OTTR_BOARD_URL: "http://127.0.0.1:4747",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_RUN_TOKEN: "run-token",
		OTTR_PROJECT: "ottr",
		OTTR_TASK_ID: "sup1",
		OTTR_SUPERVISOR: "1",
	};

	test("absent without OTTR_SUPERVISOR so other runs never see them", () => {
		const tools = fakePi();
		expect(tools.card_read).toBeUndefined();
		expect(tools.write_decision).toBeUndefined();
	});

	test("with OTTR_SUPERVISOR they and report_outcome are the only tools", () => {
		setEnv(supervisorEnv);
		const tools = fakePi();
		expect(Object.keys(tools).sort()).toEqual([
			"card_read",
			"report_outcome",
			"write_decision",
		]);
		for (const name of ["card_read", "write_decision"]) {
			expect(tools[name]?.approval).toBe("read");
			expect(tools[name]?.loadMode).toBe("essential");
		}
	});

	test("an acting run has the steps and no write_decision", () => {
		setEnv({ ...supervisorEnv, OTTR_SUPERVISOR_ACTS: "1" });
		expect(Object.keys(fakePi()).sort()).toEqual([
			"card_order",
			"card_read",
			"card_wait",
			"report_outcome",
		]);
	});

	test("each call posts its fields with both tokens and shows the board's text", async () => {
		setEnv(supervisorEnv);
		const tools = fakePi();
		const decision = { card: "OTTR-7", action: "wait", reason: "OTTR-6 first" };
		for (const [name, params] of [
			["card_read", { card: "OTTR-7", file: "src/app.ts" }],
			["write_decision", decision],
		] as const) {
			let seen: { url: string; init: RequestInit } | null = null;
			globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
				seen = { url: String(url), init };
				return new Response(JSON.stringify({ text: `${name} answer` }));
			}) as unknown as typeof fetch;
			const out = await tools[name]!.execute("t1", params);
			expect(text(out)).toBe(`${name} answer`);
			expect(seen!.url).toBe(
				"http://127.0.0.1:4747/api/projects/ottr/supervisor",
			);
			expect(seen!.init.method).toBe("POST");
			expect(seen!.init.headers).toEqual({
				"content-type": "application/json",
				origin: "http://127.0.0.1:4747",
				"x-board-token": "boot-token",
				"x-run-token": "run-token",
			});
			expect(JSON.parse(String(seen!.init.body))).toEqual({
				tool: name,
				...params,
			});
		}
	});

	test("the board's refusal and an unreachable board come back as Error text, never a throw", async () => {
		setEnv(supervisorEnv);
		const tools = fakePi();
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "supervisor is off" }), {
				status: 409,
			})) as unknown as typeof fetch;
		expect(
			text(await tools.write_decision!.execute("t1", { card: "OTTR-7" })),
		).toBe("Error: write_decision failed (HTTP 409 - supervisor is off).");
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		expect(text(await tools.card_read!.execute("t1", { card: "OTTR-7" }))).toBe(
			"Error: the board at http://127.0.0.1:4747 is unreachable (connection refused).",
		);
	});
});

describe("propose_task tool", () => {
	// Module state `proposed` is process-global: run the never-setting tests first, then
	// consume the one-shot flag in the last test.
	test("absent without OTTR_RETRO so normal work runs never see it", () => {
		expect(fakePi().propose_task).toBeUndefined();
	});

	test("present with OTTR_RETRO and headless-safe like the other tools", () => {
		process.env.OTTR_RETRO = "1";
		const tool = fakePi().propose_task;
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("read");
		expect(tool?.loadMode).toBe("essential");
	});

	test("declares exactly prompt, model, project, the five summary fields, decision and productionCheck", () => {
		process.env.OTTR_RETRO = "1";
		expect(Object.keys(fakePi().propose_task?.parameters ?? {})).toEqual([
			"prompt",
			"model",
			"project",
			"whatChanges",
			"why",
			"gain",
			"risk",
			"check",
			"decision",
			"productionCheck",
		]);
	});

	test("rejects a missing, blank, oversized prompt and a blank model", async () => {
		process.env.OTTR_RETRO = "1";
		// The board injects the project names a retro run checks proposal
		// projects against; the list stays set for the accept test below.
		process.env.OTTR_PROJECTS = "alate\nagent-data\nottr";
		const tools = fakePi();
		const bad: Record<string, unknown>[] = [
			{},
			{ prompt: "   " },
			{ prompt: "x".repeat(20001) },
			{ prompt: `p${acceptance}`, model: "   " },
		];
		for (const params of bad) {
			const out = await tools.propose_task!.execute("t1", params);
			expect(text(out)).toMatch(/^Error: /);
		}
		const blank = await tools.propose_task!.execute("t1", {
			prompt: `p${acceptance}`,
			project: "   ",
		});
		expect(text(blank)).toBe(
			"Error: project must be a non-empty string when given.",
		);
	});

	test("refuses a model that is an agent type, not a model id, and spends no proposal", async () => {
		process.env.OTTR_RETRO = "1";
		const out = await fakePi().propose_task!.execute("t1", {
			prompt: `p${acceptance}`,
			model: "sonic",
		});
		expect(text(out)).toBe(
			"Error: sonic is not a model; omit model to use the board default, or pass provider/model such as anthropic/claude-opus-5-5.",
		);
	});

	test("refuses a shaped model the run's catalog does not name, level misses included", async () => {
		process.env.OTTR_RETRO = "1";
		process.env.OTTR_MODELS = "zai/glm-5.3-flash\nanthropic/claude-opus-5-5";
		const tools = fakePi();
		const unknown = await tools.propose_task!.execute("t1", {
			prompt: `p${acceptance}`,
			model: "zai/no-such-model",
		});
		expect(text(unknown)).toBe(
			"Error: model zai/no-such-model: unknown model zai/no-such-model. Omit model to use the board default, or pick provider/model from the New task model list.",
		);
		const level = await tools.propose_task!.execute("t1", {
			prompt: `p${acceptance}`,
			model: "zai/glm-5.3-flash:turbo",
		});
		expect(text(level)).toContain(
			"unknown thinking level (use one of off, minimal",
		);
	});

	test("rejects non-string, blank and over-400 summary fields", async () => {
		process.env.OTTR_RETRO = "1";
		const tools = fakePi();
		const bad: Record<string, unknown>[] = [
			{ prompt: `p${acceptance}`, whatChanges: 7 },
			{ prompt: `p${acceptance}`, whatChanges: "   " },
			{ prompt: `p${acceptance}`, why: "x".repeat(401) },
			{ prompt: `p${acceptance}`, gain: "" },
			{ prompt: `p${acceptance}`, risk: {} },
			{ prompt: `p${acceptance}`, check: "x".repeat(401) },
			{ prompt: `p${acceptance}`, decision: "  " },
			{ prompt: `p${acceptance}`, decision: "x".repeat(401) },
		];
		for (const params of bad) {
			const out = await tools.propose_task!.execute("t1", params);
			expect(text(out)).toMatch(
				/^Error: (whatChanges|why|gain|risk|check|decision) must be a string of 1-400 characters \(trimmed\) when given\.$/,
			);
		}
	});

	test("accepts all five summary fields and resolves the project locally; a second call replaces the record; create_task untouched", async () => {
		process.env.OTTR_RETRO = "1";
		// The board's project list this run proposes against; set here, not inherited
		// from an earlier test's value (OTTR-1180: the suite env belt restores the env
		// after each test, so a leaked value no longer reaches this call).
		process.env.OTTR_PROJECTS = "alate\nagent-data\nottr";
		let fetched = false;
		globalThis.fetch = (async () => {
			fetched = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const tools = fakePi();
		// An unknown name fails the call with the board's list and records
		// nothing: the retry with a listed name records below.
		const unknown = await tools.propose_task!.execute("t1", {
			prompt: `improve the thing${acceptance}`,
			project: "no-such-project",
		});
		expect(text(unknown)).toBe(
			'Error: unknown project "no-such-project". Known projects: alate, agent-data, ottr. Propose again with one of these projects, or without one.',
		);
		const out = await tools.propose_task!.execute("t1", {
			prompt: `  improve the thing  ${acceptance}`,
			project: "agent-data",
			whatChanges: "edit prompts.ts",
			why: "OTTR-1 duplicated text",
			gain: "200 characters per card",
			risk: "none found",
			check: "bun test",
		});
		expect(text(out)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
		expect(fetched).toBe(false);
		// A second call replaces the recorded proposal instead of refusing
		// (OTTR-1713): the retro end still files at most one card, the last
		// recorded proposal.
		const again = await tools.propose_task!.execute("t2", {
			prompt: `improve the other thing${acceptance}`,
			project: "ottr",
		});
		expect(text(again)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
		delete process.env.OTTR_PROJECTS;
	});

	test("a refused second call leaves the recorded proposal the retro end files", async () => {
		// A second call that fails validation records nothing, so the recorded
		// proposal stays the one the retro end files; a later valid call still
		// replaces it.
		process.env.OTTR_RETRO = "1";
		const tools = await freshTools();
		expect(
			text(
				await tools.propose_task!.execute("t1", {
					prompt: `first proposal${acceptance}`,
				}),
			),
		).toBe("Recorded. Ottr files it as a held card when this retro ends.");
		const invalid = await tools.propose_task!.execute("t2", {
			prompt: "no acceptance tail",
		});
		expect(text(invalid)).toBe(
			'Error: the prompt needs an "Acceptance" section with at least one observable check (a command to run or a result to see). Add it and call propose_task again.',
		);
		expect(
			text(
				await tools.propose_task!.execute("t3", {
					prompt: `third proposal${acceptance}`,
				}),
			),
		).toBe("Recorded. Ottr files it as a held card when this retro ends.");
	});

	test("refuses a proposal without an Acceptance section and spends nothing", async () => {
		process.env.OTTR_RETRO = "1";
		// A virgin module copy: the refusal must leave the one-shot flag unspent,
		// which the recording follow-up call proves.
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", { prompt: "p" });
		expect(text(refused)).toBe(
			'Error: the prompt needs an "Acceptance" section with at least one observable check (a command to run or a result to see). Add it and call propose_task again.',
		);
		const ok = await tools.propose_task!.execute("t2", {
			prompt: `p${acceptance}`,
		});
		expect(text(ok)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
	});

	test("refuses an invalid productionCheck and spends nothing; a valid one records", async () => {
		process.env.OTTR_RETRO = "1";
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", {
			prompt: `p${acceptance}`,
			productionCheck: { kind: "log", pattern: "ab" },
		});
		expect(text(refused)).toBe(
			"Error: productionCheck.pattern must hold 3 to 200 characters.",
		);
		const ok = await tools.propose_task!.execute("t2", {
			prompt: `p${acceptance}`,
			productionCheck: { kind: "notice", notice: "checkout-guard" },
		});
		expect(text(ok)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
	});

	test("refuses a proposal whose acceptance names another project's checkout and spends nothing", async () => {
		// docs/specs/server-run-gates.md: the retro run env carries every project's
		// roots; an agent-data card cannot read /workspace/alate, so the call names
		// the gate record to cite instead of the path.
		process.env.OTTR_RETRO = "1";
		process.env.OTTR_PROJECT_ROOTS = JSON.stringify([
			{ project: "alate", roots: ["/workspace/alate"] },
			{ project: "agent-data", roots: ["/workspace/agent-data"] },
		]);
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", {
			prompt:
				"Fix the rule\n\n## Acceptance\n- `node /workspace/alate/sync.mjs` passes",
			project: "agent-data",
		});
		expect(text(refused)).toBe(
			'Error: The Acceptance section names /workspace/alate/sync.mjs, which is in the checkout of project alate. The turn of a card in project agent-data cannot read that path. Write the check without the path, as the stored sync_gate record: for example "the sync_gate gate "sync" record shows code 0". Fix the Acceptance section and call propose_task again.',
		);
		// The fixed proposal cites the gate record without the path and records: the
		// refusal left the one-proposal lock unspent.
		const ok = await tools.propose_task!.execute("t2", {
			prompt:
				'Fix the rule\n\n## Acceptance\n- the sync_gate gate "sync" record shows code 0',
			project: "agent-data",
		});
		expect(text(ok)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
	});

	test("a proposal without a project checks reach against the retro's own project", async () => {
		// The stripped retro env has no OTTR_PROJECT: OTTR_RETRO_PROJECT names the
		// project a proposal without one files on.
		process.env.OTTR_RETRO = "1";
		process.env.OTTR_RETRO_PROJECT = "agent-data";
		process.env.OTTR_PROJECT_ROOTS = JSON.stringify([
			{ project: "alate", roots: ["/workspace/alate"] },
			{ project: "agent-data", roots: ["/workspace/agent-data"] },
		]);
		const refused = await (await freshTools()).propose_task!.execute("t1", {
			prompt: "Fix the rule\n\n## Acceptance\n- /workspace/alate is clean",
		});
		expect(text(refused)).toBe(
			'Error: The Acceptance section names /workspace/alate, which is in the checkout of project alate. The turn of a card in project agent-data cannot read that path. Write the check without the path, as the stored sync_gate record: for example "the sync_gate gate "sync" record shows code 0". Fix the Acceptance section and call propose_task again.',
		);
	});

	test("refuses a proposal whose prompt references local:// and spends nothing", async () => {
		// OTTR-1687: the settle files the card into a fresh session that cannot
		// read this session's local:// folder, so the call refuses at record time.
		process.env.OTTR_RETRO = "1";
		let fetched = false;
		globalThis.fetch = (async () => {
			fetched = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", {
			prompt: `Move the staged scan at local://scan.tar.gz into the repo${acceptance}`,
		});
		expect(text(refused)).toContain("references local://");
		expect(text(refused)).toContain("call propose_task again");
		// The refusal left the one-proposal lock unspent.
		const ok = await tools.propose_task!.execute("t2", {
			prompt: `p${acceptance}`,
		});
		expect(text(ok)).toBe(
			"Recorded. Ottr files it as a held card when this retro ends.",
		);
		expect(fetched).toBe(false);
	});
});

describe("propose_task tool in review runs", () => {
	test("inlined descriptions match src/prompts.ts (retro and review)", async () => {
		process.env.OTTR_RETRO = "1";
		expect(fakePi().propose_task?.description).toBe(PROPOSE_TOOL_DESCRIPTION);
		process.env.OTTR_RETRO = undefined;
		process.env.OTTR_REVIEW = "1";
		expect(fakePi().propose_task?.description).toBe(
			REVIEW_PROPOSE_TOOL_DESCRIPTION,
		);
	});

	test("a catalog model with a thinking level records; without the catalog env the shape check stands alone", async () => {
		process.env.OTTR_REVIEW = "1";
		process.env.OTTR_MODELS = "zai/glm-5.3-flash\nanthropic/claude-opus-5-5";
		const tools = fakePi();
		const levelled = await tools.propose_task!.execute("t1", {
			prompt: `Bug in src/a.ts${acceptance}`,
			model: "zai/glm-5.3-flash:high",
			rank: 1,
		});
		expect(text(levelled)).toContain("Recorded.");
		// An old board injects no OTTR_MODELS: the record-time check degrades to the
		// shape rule, and turn start remains the backstop.
		delete process.env.OTTR_MODELS;
		const shaped = await tools.propose_task!.execute("t2", {
			prompt: `Another${acceptance}`,
			model: "zai/no-such-model",
			rank: 2,
		});
		expect(text(shaped)).toContain("Recorded.");
	});

	test("absent without either mode env", () => {
		expect(fakePi().propose_task).toBeUndefined();
	});

	test("declares prompt, model, rank and security; allows many calls", async () => {
		process.env.OTTR_REVIEW = "1";
		const tools = fakePi();
		expect(Object.keys(tools.propose_task?.parameters ?? {})).toEqual([
			"prompt",
			"model",
			"rank",
			"security",
		]);
		const first = await tools.propose_task!.execute("t1", {
			prompt: `Bug in src/a.ts${acceptance}`,
			rank: 1,
		});
		expect(text(first)).toBe(
			"Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
		);
		// One finding per call: a second call records instead of refusing.
		const second = await tools.propose_task!.execute("t2", {
			prompt: `Another${acceptance}`,
			rank: 2,
			security: "high",
		});
		expect(text(second)).toContain("Recorded.");
	});

	test("rejects a blank prompt and a bad rank", async () => {
		process.env.OTTR_REVIEW = "1";
		const tools = fakePi();
		for (const params of [
			{ prompt: "   " },
			{ prompt: `p${acceptance}`, rank: 0 },
			{ prompt: `p${acceptance}`, rank: 1.5 },
			{ prompt: `p${acceptance}`, rank: "1" },
		]) {
			const out = await tools.propose_task!.execute("t1", params);
			expect(text(out)).toMatch(/^Error: /);
		}
	});

	test("refuses a finding without an Acceptance section and records nothing", async () => {
		process.env.OTTR_REVIEW = "1";
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", { prompt: "p" });
		expect(text(refused)).toBe(
			'Error: the prompt needs an "Acceptance" section with at least one observable check (a command to run or a result to see). Add it and call propose_task again.',
		);
		const ok = await tools.propose_task!.execute("t2", {
			prompt: `p${acceptance}`,
			rank: 1,
		});
		expect(text(ok)).toBe(
			"Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
		);
	});

	test("refuses a finding whose prompt references local:// and records nothing", async () => {
		// OTTR-1687: a filed finding card runs in a fresh session; a local://
		// reference would stall it the way AGEN-328 stalled.
		process.env.OTTR_REVIEW = "1";
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", {
			prompt: `Finding: a filed card staged data at local://big.bin${acceptance}`,
			rank: 1,
		});
		expect(text(refused)).toContain("references local://");
		expect(text(refused)).toContain("call propose_task again");
		const ok = await tools.propose_task!.execute("t2", {
			prompt: `Another finding without the scheme${acceptance}`,
			rank: 2,
		});
		expect(text(ok)).toContain("Recorded.");
	});

	test("a lead validation run's result that cites local:// evidence records", async () => {
		// Send-back 2 fix (OTTR-1687): the exemption follows the lead validation
		// run kind (OTTR_LEADS=1, set in src/turn.ts retroEnvMarks) — a
		// validation result updates an existing lead and files no card. The
		// prompt's shape never decides: a plain finding in the same run kind
		// would file, so it refuses.
		process.env.OTTR_REVIEW = "1";
		process.env.OTTR_LEADS = "1";
		const tools = await freshTools();
		const out = await tools.propose_task!.execute("t1", {
			prompt: `Validation: #P1-9 refuted\nThe job output shows the loader reads the repo copy, not the removed local://stage.bin path.${acceptance}`,
			rank: 1,
		});
		expect(text(out)).toContain("Recorded.");
		// The exemption is the whole run kind: nothing in a validation run files
		// a card, so a stray off-shape record records too, and the board's settle
		// files nothing from it. Ordinary reviews refuse the same text — the next
		// test and the finding refusal test above pin that side.
		const finding = await tools.propose_task!.execute("t2", {
			prompt: `Finding: a finding card staged data at local://big.bin${acceptance}`,
			rank: 2,
		});
		expect(text(finding)).toContain("Recorded.");
	});

	test("an ordinary review finding wearing a Validation: header still refuses", async () => {
		// Send-back 2 fix (OTTR-1687): an ordinary review run has no OTTR_LEADS,
		// so every finding files its prompt as a card whatever its first line
		// says — a Validation: header plus a local:// reference must refuse,
		// because the board would file the prompt unchanged.
		process.env.OTTR_REVIEW = "1";
		const tools = await freshTools();
		const refused = await tools.propose_task!.execute("t1", {
			prompt: `Validation: #P1-4 confirmed\nThe staged payload sat at local://payload.tar.gz.${acceptance}`,
			rank: 1,
		});
		expect(text(refused)).toContain("references local://");
		expect(text(refused)).toContain("call propose_task again");
	});
});

describe("hasAcceptanceSection", () => {
	test("a heading or bold line with a body opens the section", () => {
		expect(
			hasAcceptanceSection("Add the gate\n\n## Acceptance\n- bun test passes"),
		).toBe(true);
		expect(
			hasAcceptanceSection("Add the gate\n\n### acceptance criteria\nbun test"),
		).toBe(true);
		expect(
			hasAcceptanceSection("Add the gate\n\n**Acceptance**\nbun test"),
		).toBe(true);
		expect(hasAcceptanceSection("**Acceptance**: bun test passes")).toBe(true);
	});

	test("no section, an empty section, or a next heading is false", () => {
		expect(hasAcceptanceSection("no acceptance here")).toBe(false);
		expect(hasAcceptanceSection("## Acceptance\n## Follow-up")).toBe(false);
		expect(hasAcceptanceSection("## Acceptance\n\n   \n")).toBe(false);
	});
});

describe("sweepRecordValidationError", () => {
	test("the board's own marker namespaces refuse; verdict records pass", () => {
		// The applied and filed-draft markers are board-written records on the
		// run card. A model-recorded prompt in either namespace would forge
		// board state: a forged applied marker disables the row in the drawer
		// without an operator click, and a forged draft marker suppresses
		// filing that draft.
		expect(
			sweepRecordValidationError(
				"Sweep applied: #P1-1 implement\nthe model's text",
			),
		).toContain("board-written sweep records");
		expect(
			sweepRecordValidationError("Sweep draft: the model's draft text"),
		).toContain("board-written sweep records");
		expect(
			sweepRecordValidationError("Sweep: #P1-1 done\nevidence"),
		).toBeNull();
		expect(sweepRecordValidationError("A plain finding text")).toBeNull();
	});
});

describe("propose_task tool in sweep runs", () => {
	test("a verdict whose card draft references local:// refuses; a clean verdict records", async () => {
		// OTTR-1687: a verdict's card drafts become cards through the operator's
		// apply step, so a draft that references local:// refuses.
		process.env.OTTR_SWEEP = "1";
		const tools = fakePi();
		const refused = await tools.propose_task!.execute("t1", {
			prompt:
				"Sweep: #P1-1 partial\nevidence\n--- card draft ---\nFirst fetch local://scrape.json",
		});
		expect(text(refused)).toContain("references local://");
		expect(text(refused)).toContain("call propose_task again");
		const ok = await tools.propose_task!.execute("t2", {
			prompt: "Sweep: #P1-1 done\nevidence",
		});
		expect(text(ok)).toContain("Recorded.");
	});

	test("a done verdict that cites a removed local:// link as evidence records", async () => {
		// Send-back fix (OTTR-1687): only the card drafts file (the operator
		// applies them). Evidence text files nothing, so a done verdict whose
		// evidence cites a removed local:// link records.
		process.env.OTTR_SWEEP = "1";
		const tools = fakePi();
		const out = await tools.propose_task!.execute("t1", {
			prompt:
				"Sweep: #P1-2 done\nThe card's data moved into the repo; the removed link local://old.json no longer resolves.",
		});
		expect(text(out)).toContain("Recorded.");
	});

	test("a verdict whose second draft references local:// refuses", async () => {
		process.env.OTTR_SWEEP = "1";
		const tools = fakePi();
		const refused = await tools.propose_task!.execute("t1", {
			prompt:
				"Sweep: #P1-3 partial\nfirst draft is clean\n--- card draft ---\nDraft one without the scheme\n--- card draft ---\nDraft two fetches local://late.bin",
		});
		expect(text(refused)).toContain("references local://");
	});
});

describe("localRefValidationError", () => {
	test("a local:// reference refuses with the reason and both ways that work", () => {
		const hit = localRefValidationError(
			"Fetch local://payload.tar.gz first",
			"create_task",
		);
		expect(hit).toContain("references local://");
		expect(hit).toContain("only this session's folder holds that path");
		expect(hit).toContain("A new card runs in a fresh session");
		expect(hit).toContain("Put the content into the prompt");
		expect(hit).toContain("commit the file to a branch");
		expect(hit).toContain("call create_task again");
		// omp resolves the scheme case-insensitively, so an uppercase scheme
		// refuses too.
		expect(
			localRefValidationError("Fetch LOCAL://payload.tar.gz", "propose_repo"),
		).toContain("call propose_repo again");
	});

	test("plain local wording, a localhost URL and non-strings pass", () => {
		expect(
			localRefValidationError(
				"the local cache and http://localhost:4852",
				"create_task",
			),
		).toBeNull();
		expect(localRefValidationError("p", "create_task")).toBeNull();
		expect(localRefValidationError(undefined, "create_task")).toBeNull();
	});

	test("a different URI scheme that merely contains the word local passes", () => {
		// Send-back fix (OTTR-1687): the match reads the URI scheme (RFC 3986:
		// ALPHA / DIGIT / "+" / "-" / "." before "local" name another scheme),
		// so notlocal:// is not a reference to this session's folder.
		expect(
			localRefValidationError("see notlocal://asset", "create_task"),
		).toBeNull();
		expect(
			localRefValidationError("try ssh+local://host", "create_task"),
		).toBeNull();
		expect(
			localRefValidationError("mirror x.local://asset", "create_task"),
		).toBeNull();
		expect(
			localRefValidationError("read local://payload", "create_task"),
		).toContain("references local://");
		expect(
			localRefValidationError("(local://payload)", "create_task"),
		).toContain("references local://");
	});
});

describe("arch-review changed-line coverage", () => {
	test("report_outcome declares exactly the parameters the runner reads", () => {
		expect(Object.keys(fakePi().report_outcome?.parameters ?? {})).toEqual([
			"status",
			"summary",
			"details",
			"question",
			"shots",
			"videos",
			"dependsOn",
			"dependsWhy",
			"prBody",
			"followUp",
			"resumeAfter",
			"resumeWhenDone",
		]);
	});

	test("ask declares the questions parameter", () => {
		expect(Object.keys(fakePi().ask?.parameters ?? {})).toEqual(["questions"]);
	});

	// Module state `asked` is process-global: the empty-questions branch is only
	// reachable before the first successful ask, so this test must run first.
	test("ask rejects empty and non-array questions before setting the flag", async () => {
		for (const questions of [[], "nope", undefined]) {
			const out = await fakePi().ask!.execute("t1", { questions });
			expect(text(out)).toBe("Error: questions must not be empty.");
		}
	});

	test("ask delivers mixed questions with one without options and reports the pause", async () => {
		const out = await fakePi().ask!.execute("t1", {
			questions: [
				{ question: "Go left?", options: [{ label: "yes" }] },
				{ question: "Name it?" },
			],
		});
		expect(text(out)).toBe(
			"Your question was delivered to the tracker user. The run is paused; the answer arrives as the next user message. End your turn now WITHOUT calling report_outcome (the tracker knows you are waiting).",
		);
	});

	test("ask refuses a second question while the first waits", async () => {
		const out = await fakePi().ask!.execute("t2", {
			questions: [{ question: "Again?", options: [{ label: "no" }] }],
		});
		expect(text(out)).toBe(
			"Error: one ask per turn. The first ask is already waiting for the user's answer. End your turn; ask the remaining questions after the answer arrives.",
		);
	});

	test("rename with the session's current title keeps it untouched", async () => {
		currentSessionName = "Existing Name";
		const out = await fakePi().rename!.execute("t1", {
			title: "Existing Name",
		});
		expect(text(out)).toBe(
			'Session already named "Existing Name". Kept it; nothing to do.',
		);
		expect(setSessionNameCalls).toEqual([]);
	});

	// OTTR-912: the runner pins the draft title as the session name, so a name almost
	// always exists when the agent renames. The pre-fix early return made that rename a
	// no-op, so no title_change record ever reached the session and the card never saw
	// the agent's work title.
	test("rename with a different title replaces the pinned name", async () => {
		currentSessionName = "Add TikTok link check?";
		const out = await fakePi().rename!.execute("t1", {
			title: "Evaluate check idea from TikTok video",
		});
		expect(setSessionNameCalls).toEqual([
			"Evaluate check idea from TikTok video",
		]);
		expect(text(out)).toBe(
			'Session renamed to "Evaluate check idea from TikTok video".',
		);
	});

	// The live path end to end: the tool's write lands in a real omp-format session
	// file, and the store's title ladder lifts it onto the card (OTTR-912).
	test("a rename reaches the card through a real session file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rename-live-"));
		const store = await ProjectStore.open(dir);
		try {
			const sid = "cccc0000-0000-0000-0000-000000009901";
			const task = await store.updateTask(
				(await store.createTask("live rename path")).id,
				{ sessionId: sid },
			);
			// The runner pins the generated draft title; omp applies it to the session,
			// which writes line 1 and the first title_change record.
			await store.nameTask(task.id, "Add TikTok link check?");
			mkdirSync(store.sessionsDir, { recursive: true });
			const file = join(
				store.sessionsDir,
				`2026-09-27T10-00-00-000Z_${sid}.jsonl`,
			);
			writeFileSync(
				file,
				'{"type":"title","v":1,"title":"Add TikTok link check?"}\n{"type":"session"}\n{"type":"title_change","title":"Add TikTok link check?"}\n',
			);
			currentSessionName = "Add TikTok link check?";
			const tools = fakePi(createTracker, async (name) =>
				writeFileSync(
					file,
					`{"type":"title","v":1,"title":${JSON.stringify(name)}}\n{"type":"session"}\n{"type":"title_change","title":"Add TikTok link check?"}\n{"type":"title_change","title":${JSON.stringify(name)}}\n`,
				),
			);
			const out = await tools.rename!.execute("t1", {
				title: "Evaluate check idea from TikTok video",
			});
			expect(text(out)).toBe(
				'Session renamed to "Evaluate check idea from TikTok video".',
			);
			expect(await store.frozenTitle((await store.getTask(task.id))!)).toBe(
				"Evaluate check idea from TikTok video",
			);
		} finally {
			await store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rename treats a blank current name as unnamed", async () => {
		currentSessionName = "   ";
		const out = await fakePi().rename!.execute("t1", { title: "Fresh" });
		expect(setSessionNameCalls).toEqual(["Fresh"]);
		expect(text(out)).toBe('Session renamed to "Fresh".');
	});

	test("rename collapses whitespace and truncates to 80 characters", async () => {
		const out = await fakePi().rename!.execute("t1", {
			title: `  a   b\n\t c  ${"x".repeat(90)}  `,
		});
		expect(setSessionNameCalls).toEqual([`a b c ${"x".repeat(74)}`]);
		expect(text(out)).toBe(`Session renamed to "a b c ${"x".repeat(74)}".`);
	});

	test("rename rejects a non-string or blank title", async () => {
		for (const title of [42, "   ", "\n\t"]) {
			const out = await fakePi().rename!.execute("t1", { title });
			expect(text(out)).toBe("Error: title must be a non-empty string.");
		}
		expect(setSessionNameCalls).toEqual([]);
	});

	test("create_task declares exactly prompt, model, project, dependsOn, dependsWhy and productionCheck", () => {
		const params = fakePi().create_task?.parameters ?? {};
		expect(Object.keys(params)).toEqual([
			"prompt",
			"model",
			"project",
			"dependsOn",
			"dependsWhy",
			"productionCheck",
		]);
		// unchecked cast: the fake schema shape is built in this file's harness, not external input
		const check = params.productionCheck as {
			kind?: { values?: string[] };
			notice?: { values?: string[] };
			description?: string;
		};
		expect(check.kind?.values).toEqual(["needsReason", "log", "notice"]);
		expect(check.notice?.values).toEqual(["checkout-guard", "dev-null-guard"]);
		expect(check.description).toContain("P0/P1 fix");
	});

	test("report_outcome status accepts exactly the five tracker statuses", () => {
		// The zod fake records the enum payload on the captured schema node.
		const status = (fakePi().report_outcome?.parameters?.status ?? {}) as {
			values?: string[];
		};
		expect(status.values).toEqual([
			"ready",
			"answered",
			"integrated",
			"needs_you",
			"superseded",
		]);
	});

	test("followUp describes the superseded close's follow-up card id", () => {
		const params = fakePi().report_outcome?.parameters ?? {};
		expect(Object.keys(params)).toContain("followUp");
		// unchecked cast: the fake schema shape is built in this file's harness, not external input
		const followUp = params.followUp as { description?: string };
		expect(followUp.description).toContain("Superseded merge turns only");
		expect(followUp.description).toContain("parks the card instead of closing");
	});

	test("ask describes the option description field and the options array", () => {
		// The zod fake records describe strings and array elements on the captured nodes.
		const questions = (fakePi().ask?.parameters?.questions ?? {}) as {
			element?: {
				options?: {
					element?: { description?: { description?: unknown } };
					description?: unknown;
				};
			};
		};
		expect(questions.element?.options?.element?.description?.description).toBe(
			"Optional explanation of the choice",
		);
		expect(questions.element?.options?.description).toBe(
			"2-5 answer choices; omit for a free-text question the user answers by typing one line",
		);
	});

	test("create_task blocks the fetch when any blocking coordinate env var is missing", async () => {
		for (const missing of [
			"OTTR_BOARD_URL",
			"OTTR_PROJECT",
			"OTTR_TASK_ID",
		] as const) {
			let called = false;
			globalThis.fetch = (() => {
				called = true;
				return new Response(JSON.stringify({ id: "x" }), { status: 200 });
			}) as unknown as typeof fetch;
			setEnv({
				OTTR_BOARD_URL: "http://127.0.0.1:4747",
				OTTR_PROJECT: "p",
				OTTR_TASK_ID: "t",
			});
			delete process.env[missing];
			const out = await fakePi().create_task!.execute("t1", { prompt: "p" });
			expect(text(out)).toContain("unavailable");
			expect(called).toBe(false);
		}
	});

	test("rename declares the title parameter", () => {
		expect(Object.keys(fakePi().rename?.parameters ?? {})).toEqual(["title"]);
	});

	test("create_task trims and filters dependsOn entries and sends them in the body", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let body: unknown = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			dependsOn: [" b ", "a", "", 42, null, "   "],
		});
		expect(body).toEqual({
			prompt: `p${acceptance}`,
			followUpOf: "t",
			dependsOn: ["b", "a"],
		});
		expect(text(out)).toContain("x");
	});

	test("create_task omits the dependsOn key when the array is empty or absent", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		const bodies: unknown[] = [];
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
			dependsOn: [],
		});
		await fakePi().create_task!.execute("t1", { prompt: `p${acceptance}` });
		expect(bodies).toEqual([
			{ prompt: `p${acceptance}`, followUpOf: "t" },
			{ prompt: `p${acceptance}`, followUpOf: "t" },
		]);
	});

	test("create_task URL-encodes the project in the tasks route and sends no token header when absent", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "my proj/x",
			OTTR_TASK_ID: "t",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ id: "x" }), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().create_task!.execute("t1", { prompt: `p${acceptance}` });
		expect(seen!.url).toBe(
			"http://127.0.0.1:4747/api/projects/my%20proj%2Fx/tasks",
		);
		expect(seen!.init.headers).toEqual({
			"content-type": "application/json",
			origin: "http://127.0.0.1:4747",
		});
	});

	test("create_task strings a non-Error rejection into the unreachable message", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () => {
			throw "boom";
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toBe(
			"Error: the board at http://127.0.0.1:4747 is unreachable (boom). File no cards; report the blocker.",
		);
	});

	test("create_task reports a 200 with an unparseable body as not filed, without an error suffix", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response("<html>not json</html>", {
				status: 200,
			})) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toBe(
			"Error: card not filed (HTTP 200). Fix the cause or report the blocker.",
		);
	});

	test("create_task omits the suffix when the error body is not a string", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: { code: 7 } }), {
				status: 500,
			})) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toBe(
			"Error: card not filed (HTTP 500). Fix the cause or report the blocker.",
		);
	});

	test("create_task rejects a non-string id even on an ok response", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ id: 99 }), {
				status: 200,
			})) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toContain("card not filed");
	});

	test("create_task reports the exact filed-card text with the board id", async () => {
		setEnv({
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ id: "card9" }), {
				status: 200,
			})) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", {
			prompt: `p${acceptance}`,
		});
		expect(text(out)).toBe(
			"Card card9 filed and linked to this task. It starts when the scheduler picks it up. File more cards or continue; report_outcome as usual when done.",
		);
	});

	test("create_task treats blank injected coordinates as missing", async () => {
		setEnv({
			OTTR_BOARD_URL: "   ",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t",
		});
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().create_task!.execute("t1", { prompt: "p" });
		expect(text(out)).toContain("unavailable");
		expect(called).toBe(false);
	});
});

describe("git host secrets in tool results", () => {
	const token = "glpat-session-leak-0001";
	const keyDir = "/state/.tasks/ssh";
	test("a failed push that echoes a token-bearing URL is redacted before omp persists it", () => {
		process.env.OTTR_GIT_TOKEN_0 = token;
		process.env.GIT_SSH_COMMAND = `ssh -i '${keyDir}/projects/p' -o UserKnownHostsFile='${keyDir}/known_hosts' -o StrictHostKeyChecking=yes`;
		try {
			fakePi();
			const echoed = `fatal: unable to access 'https://oauth2:${token}@git.example.com/a/r.git/': 403\nLoad key "${keyDir}/projects/p": invalid format`;
			const out = resultHandlers[0]?.({
				type: "tool_result",
				toolName: "bash",
				content: [{ type: "text", text: echoed }],
				details: { output: echoed, exitCode: 128 },
				isError: true,
			}) as {
				content: { text: string }[];
				details: { output: string; exitCode: number };
			};
			// What omp writes to the session file is exactly this content and details.
			const persisted = JSON.stringify(out);
			expect(persisted).not.toContain(token);
			expect(persisted).not.toContain(keyDir);
			expect(out.content[0]?.text).toContain(
				"https://oauth2:[REDACTED]@git.example.com",
			);
			expect(out.details.exitCode).toBe(128);
		} finally {
			delete process.env.OTTR_GIT_TOKEN_0;
			delete process.env.GIT_SSH_COMMAND;
		}
	});

	test("tokens with quotes and backslashes are found in the raw text, not its JSON form", () => {
		for (const tok of [
			'tok"en-with-quote',
			"tok\\en-back\\slash",
			'mix\\"ed-0001',
		]) {
			process.env.OTTR_GIT_TOKEN_0 = tok;
			try {
				fakePi();
				const echoed = `fatal: auth failed for ${tok}`;
				const out = resultHandlers.at(-1)?.({
					type: "tool_result",
					content: [{ type: "text", text: echoed }],
					details: { output: echoed },
				}) as { content: { text: string }[]; details: { output: string } };
				expect(out).toBeDefined();
				expect(out.content[0]?.text).toBe("fatal: auth failed for [REDACTED]");
				expect(out.details.output).not.toContain(tok);
			} finally {
				delete process.env.OTTR_GIT_TOKEN_0;
			}
		}
	});

	test("results without a secret, and runs without git host env, stay untouched", () => {
		fakePi();
		const ev = { content: [{ type: "text", text: "ok" }], details: undefined };
		expect(resultHandlers[0]?.(ev)).toBeUndefined();
		process.env.OTTR_GIT_TOKEN_0 = token;
		try {
			expect(resultHandlers[0]?.(ev)).toBeUndefined();
		} finally {
			delete process.env.OTTR_GIT_TOKEN_0;
		}
	});
});

// OTTR-863: omp's eval kernel mints nested `tool.<name>` call ids `js-<name>-<uuid>`.
// The runner reads board tools only from direct tool_execution events, so an eval call's
// success text would be a false success the board never sees. Each event-riding board tool
// refuses the nested call; tools with real side effects (create_task, rename, the trending
// POSTs) keep working through eval.
describe("board tools called through the eval kernel", () => {
	const evalId = (name: string) => `js-${name}-${crypto.randomUUID()}`;

	test("two eval propose_task calls and one eval report_outcome refuse; direct calls still record", async () => {
		process.env.OTTR_REVIEW = "1";
		const tools = await freshTools();
		for (const prompt of ["First finding", "Second finding"])
			expect(
				text(
					await tools.propose_task!.execute(evalId("propose_task"), {
						prompt,
						rank: 1,
					}),
				),
			).toContain("Call propose_task directly, not through eval");
		expect(
			text(
				await tools.report_outcome!.execute(evalId("report_outcome"), {
					status: "ready",
					summary: "s",
				}),
			),
		).toContain("Call report_outcome directly, not through eval");
		// Nothing was consumed by the refusals: the direct calls after them still record.
		expect(
			text(
				await tools.propose_task!.execute("t1", {
					prompt: `Direct${acceptance}`,
					rank: 2,
				}),
			),
		).toContain("Recorded");
		currentSessionName = "Named before the direct report";
		expect(
			text(
				await tools.report_outcome!.execute("t2", {
					status: "ready",
					summary: "s",
				}),
			),
		).toBe("Outcome recorded: ready");
	});

	test("an eval ask refuses and spends no ask budget", async () => {
		const tools = await freshTools();
		expect(
			text(
				await tools.ask!.execute(evalId("ask"), {
					questions: [{ question: "Q?", options: [{ label: "a" }] }],
				}),
			),
		).toContain("Call ask directly, not through eval");
		// The one-ask-per-turn budget is untouched: the direct ask still delivers.
		expect(
			text(
				await tools.ask!.execute("t1", {
					questions: [{ question: "Q?", options: [{ label: "a" }] }],
				}),
			),
		).toContain("delivered to the tracker user");
	});

	// The acceptance's event-stream half: the refusal text comes from the REAL execute
	// (the code under test), wrapped in the bridge envelope omp actually returns — each
	// nested result serialized as a {text, details} object, the eval cell output carrying
	// that JSON (recorded live in src/fixtures/eval-bridge-stream.jsonl). Without the
	// guard the execute returns its success text, the refusal assertion fails, and the
	// stream would carry a false success the runner reads as nothing.
	test("a refused eval call rides the bridge envelope into the event stream", async () => {
		process.env.OTTR_REVIEW = "1";
		const tools = await freshTools();
		const runEval = async (name: string, params: Record<string, unknown>) => {
			const result = await tools[name]!.execute(evalId(name), params);
			const cell = JSON.stringify({ text: text(result), details: {} });
			const s = newEventState();
			applyEvent(s, {
				type: "tool_execution_start",
				toolName: "eval",
				toolCallId: "call_probe",
				args: { code: `await tool.${name}(...)`, language: "js" },
			});
			applyEvent(s, {
				type: "tool_execution_end",
				toolName: "eval",
				toolCallId: "call_probe",
				isError: false,
				result: { content: [{ type: "text", text: cell }] },
			});
			return { s, cell };
		};
		const finding = await runEval("propose_task", { prompt: "F", rank: 1 });
		expect(finding.s.recorded).toHaveLength(0);
		expect(finding.s.outcome).toBeNull();
		expect(finding.cell).toContain(
			"Call propose_task directly, not through eval",
		);
		const outcome = await runEval("report_outcome", {
			status: "ready",
			summary: "s",
		});
		expect(outcome.s.outcome).toBeNull();
		expect(outcome.cell).toContain(
			"Call report_outcome directly, not through eval",
		);
	});

	test("a retro eval proposal records nothing and the direct proposal still lands", async () => {
		process.env.OTTR_RETRO = "1";
		const tools = await freshTools();
		expect(
			text(
				await tools.propose_task!.execute(evalId("propose_task"), {
					prompt: "Eval proposal",
				}),
			),
		).toContain("Call propose_task directly, not through eval");
		// The refusal spent nothing: the direct call records, a second direct one replaces it.
		expect(
			text(
				await tools.propose_task!.execute("t1", {
					prompt: `Direct proposal${acceptance}`,
				}),
			),
		).toContain("Recorded");
		expect(
			text(
				await tools.propose_task!.execute("t2", {
					prompt: `Second direct${acceptance}`,
				}),
			),
		).toBe("Recorded. Ottr files it as a held card when this retro ends.");
	});
});

describe("sandbox_run tool", () => {
	// The board coordinates the runner injects into a review or scout session;
	// the tool reads them per call and POSTs to the board, whose server holds
	// the worker token (src/sandboxRun.ts runSandboxViaBoard).
	const boardEnv = {
		OTTR_BOARD_URL: "http://ottr:8080",
		OTTR_PROJECT: "p1",
		OTTR_TASK_ID: "P1-42",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_RUN_TOKEN: "run-token",
	};
	// The runner's answer fixture, copied from src/sandboxRun.test.ts.
	const guestResponse = {
		id: "val-1763000000-cafebabe",
		selfCheck: {
			ok: true,
			checks: [{ name: "interfaces", ok: true, detail: "lo only" }],
		},
		missingControl: null,
		job: {
			argv: ["bun", "test", "src/parse.ts"],
			cwd: "/target",
			exitCode: 0,
			signal: null,
			timedOut: false,
			stdoutTail: "1 pass",
			stderrTail: "",
		},
		artifacts: [],
		limits: { ...VM_VALIDATE },
		bootMs: 812,
		totalMs: 9400,
		logTail: "",
		resultSource: "guest",
	};

	test("absent without a review or scout run kind so work runs never see it", () => {
		// The board injection alone must not enable the tool.
		setEnv(boardEnv);
		expect(fakePi().sandbox_run).toBeUndefined();
	});

	test("absent in a retro run, which propose_task serves instead", () => {
		process.env.OTTR_RETRO = "1";
		expect(fakePi().sandbox_run).toBeUndefined();
	});

	test("present in review runs and headless-safe like the other tools", () => {
		process.env.OTTR_REVIEW = "1";
		const tool = fakePi().sandbox_run;
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("read");
		expect(tool?.loadMode).toBe("essential");
	});

	test("present in trending scout runs", () => {
		process.env.OTTR_TRENDING = "1";
		expect(fakePi().sandbox_run).toBeDefined();
	});

	test("declares exactly project, ref, argv, cwd and collect", () => {
		process.env.OTTR_REVIEW = "1";
		expect(Object.keys(fakePi().sandbox_run?.parameters ?? {})).toEqual([
			"project",
			"ref",
			"argv",
			"cwd",
			"collect",
		]);
	});

	test("rejects a bad project name or an empty argv before any call", async () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(boardEnv);
		const tools = fakePi();
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		expect(
			text(
				await tools.sandbox_run!.execute("t1", {
					project: "../evil",
					argv: ["true"],
				}),
			),
		).toContain("project must be a project name");
		expect(
			text(
				await tools.sandbox_run!.execute("t2", {
					project: "p1",
					argv: [],
				}),
			),
		).toBe("Error: argv must be a non-empty list of strings");
		expect(called).toBe(false);
	});

	test("execute posts the run's args and credential to the board and returns the runner's JSON", async () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(boardEnv);
		// The regression this card fixes: the runner strips both credentials from
		// agent env (src/runner.ts childEnv), and the run still lands through the
		// board, whose server holds the worker token.
		delete process.env.OTTR_WORKER_TOKEN;
		delete process.env.OTTR_VM_RUNNER_URL;
		expect(process.env.OTTR_WORKER_TOKEN).toBeUndefined();
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ ok: true, result: guestResponse }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().sandbox_run!.execute("t1", {
			project: "p1",
			argv: ["sh", "-c", "true"],
			ref: "main",
			collect: ["scratch/poc.txt"],
		});
		expect(seen!.url).toBe("http://ottr:8080/api/projects/p1/sandbox");
		expect(seen!.init.method).toBe("POST");
		expect(seen!.init.headers).toMatchObject({
			"x-board-token": "boot-token",
			"x-run-token": "run-token",
			origin: "http://ottr:8080",
		});
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			taskId: "P1-42",
			project: "p1",
			ref: "main",
			argv: ["sh", "-c", "true"],
			collect: ["scratch/poc.txt"],
		});
		const parsed = JSON.parse(text(out)) as {
			id: string;
			resultSource: string;
		};
		expect(parsed.id).toBe("val-1763000000-cafebabe");
		expect(parsed.resultSource).toBe("guest");
		// The board token rides the header only; the result text never carries it.
		expect(text(out)).not.toContain("boot-token");
	});

	test("refuses before any call when the run carries no OTTR_RUN_TOKEN", async () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(boardEnv);
		delete process.env.OTTR_RUN_TOKEN;
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		expect(
			text(
				await fakePi().sandbox_run!.execute("t1", {
					project: "p1",
					argv: ["true"],
				}),
			),
		).toContain("OTTR_RUN_TOKEN");
		expect(called).toBe(false);
	});

	test("relays the board's refusal and the runner blocker as the error text", async () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(boardEnv);
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error: "sandbox_run runs only in review or trending scout runs",
				}),
				{ status: 403 },
			)) as unknown as typeof fetch;
		expect(
			text(
				await fakePi().sandbox_run!.execute("t1", {
					project: "p1",
					argv: ["true"],
				}),
			),
		).toBe("Error: sandbox_run runs only in review or trending scout runs");
		// The runner blocker rides through unchanged: the audit records it as the
		// exact blocker of a needs_validation lead.
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error:
						"OTTR_VM_RUNNER_URL is not set; set it and bring up the vm-runner compose service (--profile vm) to run sandbox jobs.",
				}),
				{ status: 502 },
			)) as unknown as typeof fetch;
		expect(
			text(
				await fakePi().sandbox_run!.execute("t2", {
					project: "p1",
					argv: ["true"],
				}),
			),
		).toBe(
			"Error: OTTR_VM_RUNNER_URL is not set; set it and bring up the vm-runner compose service (--profile vm) to run sandbox jobs.",
		);
	});

	test("execute without the board coordinates reports the missing injection", async () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(boardEnv);
		delete process.env.OTTR_BOARD_URL;
		const out = await fakePi().sandbox_run!.execute("t1", {
			project: "p1",
			argv: ["true"],
		});
		expect(text(out)).toStartWith("Error: ");
		expect(text(out)).toContain("OTTR_BOARD_URL");
		expect(text(out)).toContain("sandbox_run is unavailable");
	});

	test("posts no boot token header on loopback, where the wall needs none", async () => {
		process.env.OTTR_REVIEW = "1";
		// A run inside the board's own container reaches it over loopback: no
		// boot token is injected, but the run keeps its own credential.
		setEnv({
			OTTR_BOARD_URL: "http://ottr:8080",
			OTTR_PROJECT: "p1",
			OTTR_TASK_ID: "P1-42",
			OTTR_RUN_TOKEN: "run-token",
		});
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ ok: true, result: guestResponse }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		await fakePi().sandbox_run!.execute("t1", {
			project: "p1",
			argv: ["sh", "-c", "true"],
		});
		const headers = seen!.init.headers as Record<string, string>;
		expect(headers["x-board-token"]).toBeUndefined();
	});
});

// The sync gate tool (docs/specs/agent-data-sync-gate.md): the turn uid cannot
// read the alate checkout (OTTR-994), so the tool routes through the board like
// sandbox_run, whose server runs sync.mjs with its own rights and records the
// run on the card. Work runs on agent-data cards only.
describe("sync_gate tool", () => {
	// The board coordinates the runner injects into an agent-data work session.
	const gateEnv = {
		OTTR_BOARD_URL: "http://ottr:8080",
		OTTR_PROJECT: "agent-data",
		OTTR_TASK_ID: "AGEN-7",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_RUN_TOKEN: "run-token",
	};
	const record = {
		at: 1764000000000,
		code: 0,
		output: "sync: installed ottr/AGENTS.md\nsync: done\n",
		truncated: false,
		files: [
			{
				path: "projects/ottr/AGENTS.md",
				sourceSha256: "a".repeat(64),
				installedSha256: "a".repeat(64),
				match: true,
			},
		],
		durationMs: 4200,
	};

	test("absent outside agent-data projects", () => {
		setEnv({ ...gateEnv, OTTR_PROJECT: "ottr" });
		expect(fakePi().sync_gate).toBeUndefined();
	});

	test("absent in review, retro and trending runs even on agent-data", () => {
		process.env.OTTR_REVIEW = "1";
		setEnv(gateEnv);
		expect(fakePi().sync_gate).toBeUndefined();
		process.env.OTTR_RETRO = "1";
		expect(fakePi().sync_gate).toBeUndefined();
		process.env.OTTR_TRENDING = "1";
		expect(fakePi().sync_gate).toBeUndefined();
	});

	test("present for work runs on agent-data cards, headless-safe, gate choice parameters", () => {
		setEnv(gateEnv);
		const tool = fakePi().sync_gate;
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("read");
		expect(tool?.loadMode).toBe("essential");
		expect(Object.keys(tool?.parameters ?? {})).toEqual([
			"files",
			"gate",
			"ref",
			"project",
		]);
	});

	test("missing run token refuses before any call", async () => {
		setEnv(gateEnv);
		delete process.env.OTTR_RUN_TOKEN;
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().sync_gate!.execute("t1", {});
		expect(text(out)).toContain("no OTTR_RUN_TOKEN");
		expect(called).toBe(false);
	});

	test("execute posts the credential headers and returns the stored record", async () => {
		setEnv(gateEnv);
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify(record), { status: 200 });
		}) as unknown as typeof fetch;
		const out = await fakePi().sync_gate!.execute("t1", {});
		expect(seen!.url).toBe(
			"http://ottr:8080/api/projects/agent-data/sync-gate",
		);
		expect(seen!.init.method).toBe("POST");
		const headers = seen!.init.headers as Record<string, string>;
		expect(headers["x-board-token"]).toBe("boot-token");
		expect(headers["x-run-token"]).toBe("run-token");
		expect(headers.origin).toBe("http://ottr:8080");
		expect(String(seen!.init.body)).toBe("{}");
		// OTTR-1432: sync.mjs can run past Bun's 300 s byteless idle cut; the
		// client sets no idle cut of its own.
		expect(seen!.init).toMatchObject({ timeout: false });
		expect(JSON.parse(text(out))).toEqual(record);
	});

	test("requested files ride the body as strings", async () => {
		setEnv(gateEnv);
		let seen: { init: RequestInit } | null = null;
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			seen = { init };
			return new Response(JSON.stringify(record), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().sync_gate!.execute("t1", {
			files: ["projects/ottr/AGENTS.md", "guard.md"],
		});
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			files: ["projects/ottr/AGENTS.md", "guard.md"],
		});
	});

	// docs/specs/server-run-gates.md: the gate choice rides the body as given, and
	// the board applies the defaults, so an absent choice stays absent.
	test("gate, ref and project ride the body only when given", async () => {
		setEnv(gateEnv);
		const bodies: unknown[] = [];
		globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify(record), { status: 200 });
		}) as unknown as typeof fetch;
		await fakePi().sync_gate!.execute("t1", {
			gate: "sync-projects",
			ref: "main",
			project: "ottr",
		});
		await fakePi().sync_gate!.execute("t1", { gate: "agent-data-sync" });
		expect(bodies).toEqual([
			{ gate: "sync-projects", ref: "main", project: "ottr" },
			{ gate: "agent-data-sync" },
		]);
	});

	test("an error envelope surfaces the board's reason", async () => {
		setEnv(gateEnv);
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ error: "sync_gate runs only in work runs" }),
				{ status: 403 },
			)) as unknown as typeof fetch;
		const out = await fakePi().sync_gate!.execute("t1", {});
		expect(text(out)).toContain("HTTP 403");
		expect(text(out)).toContain("sync_gate runs only in work runs");
	});

	test("an unreachable board reports the blocker", async () => {
		setEnv(gateEnv);
		globalThis.fetch = (async () => {
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const out = await fakePi().sync_gate!.execute("t1", {});
		expect(text(out)).toContain("is unreachable");
		expect(text(out)).toContain("connection refused");
	});
});

// The per-host heavy-gate slot tool (docs/specs/full-suite-slot.md): acquire
// wraps a turn's heavy gates, release frees the slot, status reads it. The
// routes wall on the run token only, like sandbox_run and sync_gate.
describe("gate_slot tool", () => {
	// The board coordinates the runner injects into every card session.
	const slotEnv = {
		OTTR_BOARD_URL: "http://ottr:8080",
		OTTR_PROJECT: "p1",
		OTTR_TASK_ID: "P1-42",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_RUN_TOKEN: "run-token",
	};
	// The loop emits one progress line per queued request onto the run's stdout
	// stream; the stub captures what the runner's log would receive.
	function captureProgress(): { lines: string[]; restore(): void } {
		const lines: string[] = [];
		const realWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string | Uint8Array) => {
			lines.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		return {
			lines,
			restore: () => {
				process.stdout.write = realWrite;
			},
		};
	}

	test("registers for every run kind, headless-safe, with the four parameters", () => {
		// No mode env, no board env: the tool is present from load on.
		const tool = fakePi().gate_slot;
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("read");
		expect(tool?.loadMode).toBe("essential");
		expect(Object.keys(tool?.parameters ?? {})).toEqual([
			"action",
			"class",
			"budgetSeconds",
			"waitSeconds",
		]);
		expect(tool?.description).toContain("GATE_SLOT_WAIT");
		expect(tool?.description).toContain("needs_you");
	});

	test("acquire grants on the zero-wait probe and carries the run token", async () => {
		setEnv(slotEnv);
		let seen: { url: string; init: RequestInit } | null = null;
		let calls = 0;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			calls += 1;
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ status: "granted" }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute("t1", {
			action: "acquire",
			class: "suite",
		});
		expect(text(out)).toBe("gate slot granted (class suite)");
		expect(calls).toBe(1);
		expect(seen!.url).toBe("http://ottr:8080/api/gate-slot/acquire");
		expect(seen!.init.method).toBe("POST");
		expect(seen!.init.headers).toMatchObject({
			"x-run-token": "run-token",
			origin: "http://ottr:8080",
		});
		// OTTR-1499: the first request is a zero-wait probe, so a free slot
		// grants without any long poll.
		expect(JSON.parse(String(seen!.init.body))).toEqual({
			class: "suite",
			waitMs: 0,
		});
		// OTTR-1432: the acquire long poll sends no bytes until the server's
		// step ends, so the init sets no client idle cut.
		expect(seen!.init).toMatchObject({ timeout: false });
	});

	test("queued path loops, emits one progress line per step, and never a wait above the cap", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			// The stub's own bodies: after the zero-wait probe, the loop must keep
			// every waitMs at the cap.
			const waits: Array<{ waitMs: number }> = [];
			let n = 0;
			globalThis.fetch = (async (_url: string | URL, init: RequestInit) => {
				waits.push(JSON.parse(String(init.body)));
				n += 1;
				return new Response(
					JSON.stringify(
						n === 1
							? { status: "queued", position: 2 }
							: n === 2
								? { status: "queued", position: 1 }
								: { status: "granted" },
					),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;
			// waitSeconds far above the cap: the per-request bound still holds.
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "mutation",
				waitSeconds: 100000,
			});
			expect(text(out)).toBe("gate slot granted (class mutation)");
			expect(n).toBe(3);
			expect(waits.map((b) => b.waitMs)).toEqual([0, 240000, 240000]);
			expect(progress.lines).toEqual([
				"gate slot queued, position 2\n",
				"gate slot queued, position 1\n",
			]);
		} finally {
			progress.restore();
		}
	});

	test("budget exhausted stamps the queue hold and returns the exact marker", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			const bodies: unknown[] = [];
			globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
				urls.push(String(url));
				bodies.push(JSON.parse(String(init.body)));
				return new Response(JSON.stringify({ status: "queued", position: 3 }), {
					status: 200,
				});
			}) as unknown as typeof fetch;
			// The zero-wait probe spends nothing; the first queued 240 s step
			// spends the 2 s budget.
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "mutation",
				budgetSeconds: 2,
			});
			expect(text(out)).toBe(
				'GATE_SLOT_WAIT position=3 — this card is queued for the host gate slot. End the turn now: report needs_you — pass status "needs_you", a one-line summary, and details that start with this marker line, with no question; the board restarts the card when the slot frees.',
			);
			// The park text names every required report_outcome argument
			// (OTTR-1570): the runner's validation rejects a report that omits
			// status or summary, and its classifier keys on the marker line
			// (src/runner.ts), so the prefix must stay intact.
			expect(text(out).startsWith("GATE_SLOT_WAIT position=3")).toBe(true);
			expect(text(out)).toContain('status "needs_you"');
			expect(text(out)).toContain("one-line summary");
			expect(text(out)).toContain("details that start with");
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/queue",
			]);
			expect(bodies[0]).toEqual({ class: "mutation", waitMs: 0 });
			expect(bodies[1]).toEqual({ class: "mutation", waitMs: 240000 });
			expect(bodies[2]).toEqual({ class: "mutation" });
			// One progress line for the probe; the marker is the answer.
			expect(progress.lines).toEqual(["gate slot queued, position 3\n"]);
		} finally {
			progress.restore();
		}
	});

	// OTTR-1494, OTTR-1499: a queue whose drain estimate exceeds the budget left
	// cannot drain in time, so the loop parks on the zero-wait probe's answer
	// before any long poll (OTTR-1484 polled the full 2400 s budget five times).
	// The stub never answers a long poll (waitMs > 0), as a deep queue's board
	// holds it for the whole step, so a loop that long-polls first misses the
	// bound and times out.
	test("an undrainable queue parks on the probe, in seconds, with the exact marker line", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
				urls.push(String(url));
				const body = JSON.parse(String(init.body)) as { waitMs?: number };
				if ((body.waitMs ?? 0) > 0) return new Promise<Response>(() => {});
				return new Response(
					JSON.stringify({
						status: "queued",
						position: 11,
						drainEstimateMs: 11 * 600_000,
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;
			const started = performance.now();
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "suite",
			});
			expect(performance.now() - started).toBeLessThan(10_000);
			// The classifier keys on this exact marker line (src/runner.ts).
			expect(text(out).split(" — ")[0]).toBe("GATE_SLOT_WAIT position=11");
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/queue",
			]);
			expect(progress.lines).toEqual([]);
		} finally {
			progress.restore();
		}
	}, 15000);

	// OTTR-1669: the park's open-job guard. omp hands the tool's execute a
	// context whose getAsyncJobSnapshot answers the session's async-job
	// snapshot; the tests fake it with this helper.
	const snapshotWith = (
		running: Array<{ id?: string; label?: string }>,
		delivery?: { queued?: number; pendingJobIds?: string[] },
	) => ({
		getAsyncJobSnapshot: () => ({
			running,
			recent: [],
			delivery: delivery ?? { queued: 0, pendingJobIds: [] },
		}),
	});

	test("an open background job refuses the park: no stamp, no marker, no end-the-turn order", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL) => {
				urls.push(String(url));
				return new Response(JSON.stringify({ status: "queued", position: 3 }), {
					status: 200,
				});
			}) as unknown as typeof fetch;
			// The zero-wait probe spends nothing; the first queued 240 s step
			// spends the 2 s budget, so the park decision runs with the job open.
			const out = await fakePi().gate_slot!.execute(
				"t1",
				{ action: "acquire", class: "suite", budgetSeconds: 2 },
				undefined,
				undefined,
				snapshotWith([{ id: "job-1", label: "security review subagent" }]),
			);
			const t = text(out);
			// The turn is not told to end: no marker line, no queue stamp POST.
			expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/acquire",
				// Blocker [abandoned-poll]: the refusal also drops the acquire
				// loop's poll row, so the queue never blocks on this turn.
				"http://ottr:8080/api/gate-slot/leave-queue",
			]);
			// The refusal names the open job and the recovery path.
			expect(t).toContain("security review subagent");
			expect(t).toContain("Wait for the jobs in the foreground");
			expect(t).toContain("gate_slot acquire again");
			expect(progress.lines).toEqual(["gate slot queued, position 3\n"]);
		} finally {
			progress.restore();
		}
	});

	test("an undrainable probe with an open job refuses the park at once", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
				urls.push(String(url));
				const body = JSON.parse(String(init.body)) as { waitMs?: number };
				if ((body.waitMs ?? 0) > 0) return new Promise<Response>(() => {});
				return new Response(
					JSON.stringify({
						status: "queued",
						position: 11,
						drainEstimateMs: 11 * 600_000,
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;
			const out = await fakePi().gate_slot!.execute(
				"t1",
				{ action: "acquire", class: "suite" },
				undefined,
				undefined,
				snapshotWith([{ id: "task-9", label: "" }]),
			);
			const t = text(out);
			expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
			// The probe alone: no long poll, no queue stamp; the refusal then
			// drops the probe's poll row (blocker [abandoned-poll]).
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/leave-queue",
			]);
			// A blank label falls back to the job id.
			expect(t).toContain("task-9");
			expect(progress.lines).toEqual([]);
		} finally {
			progress.restore();
		}
	}, 15000);

	test("a finished job with an undelivered result refuses the park too", async () => {
		setEnv(slotEnv);
		const urls: string[] = [];
		globalThis.fetch = (async (url: string | URL) => {
			urls.push(String(url));
			return new Response(JSON.stringify({ status: "queued", position: 1 }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute(
			"t1",
			{ action: "acquire", class: "suite", budgetSeconds: 2 },
			undefined,
			undefined,
			snapshotWith([], { queued: 2, pendingJobIds: ["job-7"] }),
		);
		const t = text(out);
		expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
		// Blocker [delivery-double-count]: omp counts one undelivered result in
		// both queued and pendingJobIds, so the ids are the count.
		expect(t).toContain("1 finished but undelivered");
		expect(t).not.toContain("2 finished but undelivered");
		expect(urls).toEqual([
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/leave-queue",
		]);
	});

	test("the refusal asks the board to drop the abandoned waiter row", async () => {
		// Blocker [abandoned-poll]: the refusal returns while the acquire loop's
		// poll row sits in the shared queue; at the head it blocks other turns
		// from a free slot until this turn retries or ends. The refusal's
		// cleanup POST names the run's own credential and carries no body.
		setEnv(slotEnv);
		const seen: Array<{ url: string; init: RequestInit }> = [];
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen.push({ url: String(url), init });
			return new Response(JSON.stringify({ status: "queued", position: 3 }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute(
			"t1",
			{ action: "acquire", class: "suite", budgetSeconds: 2 },
			undefined,
			undefined,
			snapshotWith([{ id: "job-1", label: "review" }]),
		);
		expect(text(out).startsWith("GATE_SLOT_WAIT")).toBe(false);
		const leave = seen.find((c) =>
			c.url.endsWith("/api/gate-slot/leave-queue"),
		);
		expect(leave).toBeDefined();
		expect(leave!.init.method).toBe("POST");
		expect(leave!.init.headers).toMatchObject({ "x-run-token": "run-token" });
		expect(leave!.init.body).toBeUndefined();
	});

	test("a failed stamp also drops the acquire loop's poll row", async () => {
		// The sibling of [abandoned-poll]: the stamp error returns with the turn
		// alive, and the poll row would block the head the same way.
		setEnv(slotEnv);
		const urls: string[] = [];
		globalThis.fetch = (async (url: string | URL) => {
			urls.push(String(url));
			if (String(url).endsWith("/api/gate-slot/queue"))
				return new Response(JSON.stringify({ error: "stamp refused" }), {
					status: 500,
				});
			return new Response(JSON.stringify({ status: "queued", position: 3 }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute(
			"t1",
			{ action: "acquire", class: "suite", budgetSeconds: 2 },
			undefined,
			undefined,
			snapshotWith([]),
		);
		const t = text(out);
		expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
		expect(t).toContain("stamp refused");
		expect(urls).toEqual([
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/queue",
			"http://ottr:8080/api/gate-slot/leave-queue",
		]);
	});

	test("a job started during the queue stamp still refuses the park", async () => {
		// Blocker [park-race]: omp runs tool calls in parallel, so a task in the
		// same batch can start its job while the stamp request runs. The guard
		// re-checks after the stamp and refuses with the row dropped.
		setEnv(slotEnv);
		const urls: string[] = [];
		globalThis.fetch = (async (url: string | URL) => {
			urls.push(String(url));
			return new Response(JSON.stringify({ status: "queued", position: 3 }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		let reads = 0;
		const ctx = {
			getAsyncJobSnapshot: () => {
				reads += 1;
				// The first read (before the stamp) sees no jobs; the parallel
				// task's job registers while the stamp request runs, and the
				// second read (after the stamp) sees it.
				return reads === 1
					? {
							running: [],
							recent: [],
							delivery: { queued: 0, pendingJobIds: [] },
						}
					: {
							running: [{ id: "job-late", label: "late review subagent" }],
							recent: [],
							delivery: { queued: 0, pendingJobIds: [] },
						};
			},
		};
		const out = await fakePi().gate_slot!.execute(
			"t1",
			{ action: "acquire", class: "suite", budgetSeconds: 2 },
			undefined,
			undefined,
			ctx,
		);
		const t = text(out);
		expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
		expect(t).toContain("late review subagent");
		// The stamp ran and its queue row was dropped again.
		expect(urls).toEqual([
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/acquire",
			"http://ottr:8080/api/gate-slot/queue",
			"http://ottr:8080/api/gate-slot/leave-queue",
		]);
	});

	test("a live background job refuses the park and the turn still receives its result", async () => {
		// Blocker [missing-live-job-test]: a real job the turn started, not a
		// fake snapshot row. The child runs while the acquire parks-then-refuses,
		// and the turn (this test) joins it and receives its result afterwards —
		// exactly the result a queued park would have lost.
		setEnv(slotEnv);
		// The child blocks on stdin, so the job is still running when the
		// acquire answers: the overlap is structural, no wall-clock timer.
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				"await new Response(Bun.stdin.stream()).text(); console.log('review-done')",
			],
			{ stdin: "pipe", stdout: "pipe" },
		);
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL) => {
				urls.push(String(url));
				return new Response(JSON.stringify({ status: "queued", position: 3 }), {
					status: 200,
				});
			}) as unknown as typeof fetch;
			// The snapshot names the live child: pid and label, the shape omp's
			// getAsyncJobSnapshot answers for a running process job.
			const ctx = {
				getAsyncJobSnapshot: () => ({
					running: [{ id: `pid-${child.pid}`, label: "live security review" }],
					recent: [],
					delivery: { queued: 0, pendingJobIds: [] },
				}),
			};
			const out = await fakePi().gate_slot!.execute(
				"t1",
				{ action: "acquire", class: "suite", budgetSeconds: 2 },
				undefined,
				undefined,
				ctx,
			);
			const t = text(out);
			// The turn is not told to end, so the job keeps running.
			expect(t.startsWith("GATE_SLOT_WAIT")).toBe(false);
			expect(t).toContain("live security review");
			// The refusal returned with the job still running; the turn goes on
			// and receives the job's result. Ending the job's input is the real
			// event its exit waits on, so the result arrives deterministically.
			child.stdin.end();
			const code = await child.exited;
			const stdout = await new Response(child.stdout).text();
			expect(stdout.trim()).toBe("review-done");
			expect(code).toBe(0);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	});

	test("a session with a snapshot and no open jobs parks as today", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL) => {
				urls.push(String(url));
				return new Response(JSON.stringify({ status: "queued", position: 3 }), {
					status: 200,
				});
			}) as unknown as typeof fetch;
			const out = await fakePi().gate_slot!.execute(
				"t1",
				{ action: "acquire", class: "mutation", budgetSeconds: 2 },
				undefined,
				undefined,
				snapshotWith([]),
			);
			// The exact marker text; the classifier keys on its start.
			expect(text(out).startsWith("GATE_SLOT_WAIT position=3")).toBe(true);
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/queue",
			]);
			expect(progress.lines).toEqual(["gate slot queued, position 3\n"]);
		} finally {
			progress.restore();
		}
	});

	test("openJobParkRefusal edge cases", () => {
		// No snapshot (older omp, no job manager): never blocks the park.
		expect(openJobParkRefusal(null)).toBeNull();
		expect(openJobParkRefusal(undefined)).toBeNull();
		// An empty snapshot parks as before.
		expect(
			openJobParkRefusal({
				running: [],
				delivery: { queued: 0, pendingJobIds: [] },
			}),
		).toBeNull();
		// Blocker [delivery-double-count]: omp counts one undelivered result in
		// both fields (getDeliveryState maps the same deliveries twice), so the
		// ids are the count and queued never adds to it.
		expect(
			openJobParkRefusal({
				running: [],
				delivery: { queued: 4, pendingJobIds: ["job-1", "job-2"] },
			}),
		).toContain("2 finished but undelivered");
		// An older omp shape without the ids falls back to the queued count.
		expect(
			openJobParkRefusal({ running: [], delivery: { queued: 2 } }),
		).toContain("2 finished but undelivered");
		// Blocker [hidden-cleanup-failure]'s sentence: the refusal itself names
		// that the abandoned queue row could stay, and who owns it then.
		expect(
			openJobParkRefusal({
				running: [{ id: "job-1", label: "review" }],
				delivery: { queued: 0, pendingJobIds: [] },
			}),
		).toContain("queue row could stay until this turn ends");
		expect(
			openJobParkRefusal({
				running: [{ id: "job-1", label: "review" }],
				delivery: { queued: 0, pendingJobIds: [] },
			}),
		).toContain("turn-end sweep owns it");
		// Labels are preferred over ids; jobs past three collapse into one line.
		const many = [
			{ id: "a", label: "review" },
			{ id: "b", label: "lint" },
			{ id: "c" },
			{ id: "d", label: "watch" },
		];
		const refusal = openJobParkRefusal({ running: many });
		expect(refusal).toContain("4 running");
		expect(refusal).toContain("review; lint; c; +1 more");
		expect(refusal?.startsWith("GATE_SLOT_WAIT")).toBe(false);
	});

	test("a drainable queue keeps polling and takes the slot when the holder releases", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		try {
			const urls: string[] = [];
			globalThis.fetch = (async (url: string | URL) => {
				urls.push(String(url));
				// Two queued steps, then the holder releases and the slot grants.
				return new Response(
					JSON.stringify(
						urls.length <= 2
							? { status: "queued", position: 2, drainEstimateMs: 1_200_000 }
							: { status: "granted" },
					),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "suite",
			});
			expect(text(out)).toBe("gate slot granted (class suite)");
			expect(urls).toEqual([
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/acquire",
				"http://ottr:8080/api/gate-slot/acquire",
			]);
			expect(progress.lines).toEqual([
				"gate slot queued, position 2\n",
				"gate slot queued, position 2\n",
			]);
		} finally {
			progress.restore();
		}
	});

	// OTTR-1432: Bun arms each fetch socket with an absolute ~300 s deadline at
	// connect and never re-arms it while the response headers wait, and the
	// board held acquires for 600 s, so the tool answered "unreachable" instead
	// of the queue answer and never reached the GATE_SLOT_WAIT path. The suite
	// cannot hold 300 s, so these tests scale the seam: a real test server
	// holds each acquire past a control cut, and the real tool fetch must
	// answer past it too.
	const HOLD_MS = 1600;
	// Real waits, not fake timers: the seam is the platform's own socket idle
	// deadline, and only the platform clock can hold a network response
	// byteless. holdMs scales it: 1.6 s for the loop and grant paths, 9 s for
	// the control cut (fetch({ timeout }) quantizes to ~8 s).
	function heldAcquireServer(
		route: () => Record<string, unknown>,
		holdMs: number = HOLD_MS,
	) {
		return Bun.serve({
			port: 0,
			development: false,
			async fetch(req) {
				// The queue stamp answers at once, so the budget path stays fast.
				if (new URL(req.url).pathname !== "/api/gate-slot/acquire")
					return Response.json({ ok: true });
				await Bun.sleep(holdMs);
				return Response.json(route());
			},
		});
	}

	test("the long-wait fetch init sets no client idle cut", () => {
		expect(longWaitFetchInit()).toEqual({ timeout: false } as RequestInit);
	});

	// 20 s per-test timeouts: the holds are real seconds, and the sandbox
	// data-guard's child run (Bun.spawnSync(["bun", "test", ...])) applies its
	// own 5 s default that these must survive.
	test("the real fetch answers an acquire held past a short control cut", async () => {
		const server = heldAcquireServer(() => ({
			status: "queued",
			position: 1,
		}));
		const progress = captureProgress();
		try {
			setEnv({
				...slotEnv,
				OTTR_BOARD_URL: `http://localhost:${server.port}`,
			});
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "suite",
				// Step 2 s, budget 6 s: the zero-wait probe plus three held steps
				// spend the budget, so the loop ends on the GATE_SLOT_WAIT marker,
				// never an error text.
				waitSeconds: 2,
				budgetSeconds: 6,
			});
			expect(text(out)).toContain("GATE_SLOT_WAIT position=1");
			expect(text(out)).not.toContain("unreachable");
			expect(progress.lines).toEqual([
				"gate slot queued, position 1\n",
				"gate slot queued, position 1\n",
				"gate slot queued, position 1\n",
			]);
		} finally {
			progress.restore();
			server.stop(true);
		}
	}, 20000);

	test("the real fetch returns the granted line for a held grant", async () => {
		const server = heldAcquireServer(() => ({ status: "granted" }));
		try {
			setEnv({
				...slotEnv,
				OTTR_BOARD_URL: `http://localhost:${server.port}`,
			});
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "suite",
				waitSeconds: 2,
			});
			expect(text(out)).toBe("gate slot granted (class suite)");
		} finally {
			server.stop(true);
		}
	});

	test("control: the platform's absolute header deadline cuts a held request", async () => {
		// The minimum provable cut: fetch({ timeout }) normalizes to seconds
		// and the timer wheel quantizes to ~8 s, so the hold sits just above.
		const server = heldAcquireServer(() => ({ status: "granted" }), 9000);
		try {
			let cut: unknown = null;
			try {
				await fetch(`http://localhost:${server.port}/api/gate-slot/acquire`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ class: "suite", waitMs: 2000 }),
					timeout: 1000,
				} as RequestInit);
			} catch (err) {
				cut = err;
			}
			// A finite cut under the hold fails inside the hold; the default
			// ~300 s cut is the same mechanism at scale (OTTR-1432).
			expect(cut).toBeInstanceOf(Error);
		} finally {
			server.stop(true);
		}
	}, 20000);

	test("the long-wait init answers the same hold the cut kills", async () => {
		const server = heldAcquireServer(() => ({ status: "granted" }), 9000);
		try {
			const res = await fetch(
				`http://localhost:${server.port}/api/gate-slot/acquire`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ class: "suite", waitMs: 2000 }),
					...longWaitFetchInit(),
				},
			);
			expect(await res.json()).toEqual({ status: "granted" });
		} finally {
			server.stop(true);
		}
	}, 20000);

	test("release returns both answer shapes and posts the run token", async () => {
		setEnv(slotEnv);
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(JSON.stringify({ freed: true }), { status: 200 });
		}) as unknown as typeof fetch;
		const held = await fakePi().gate_slot!.execute("t1", { action: "release" });
		expect(text(held)).toBe("gate slot released");
		expect(seen!.url).toBe("http://ottr:8080/api/gate-slot/release");
		expect(seen!.init.method).toBe("POST");
		expect(String(seen!.init.body)).toBe("{}");
		const headers = seen!.init.headers as Record<string, string>;
		expect(headers["x-run-token"]).toBe("run-token");
		expect(headers["x-board-token"]).toBe("boot-token");
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ freed: false }), {
				status: 200,
			})) as unknown as typeof fetch;
		const free = await fakePi().gate_slot!.execute("t2", { action: "release" });
		expect(text(free)).toBe("gate slot not held by this turn");
	});

	test("status renders one line for the holder and one per queued entry", async () => {
		setEnv(slotEnv);
		let seen: { url: string; init: RequestInit } | null = null;
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			seen = { url: String(url), init };
			return new Response(
				JSON.stringify({
					holder: {
						project: "p1",
						task: "P1-9",
						turn: 2,
						class: "suite",
						acquiredAt: 1764000000000,
					},
					queue: [
						{
							slotId: "host",
							project: "p1",
							task: "P1-42",
							turn: 7,
							class: "mutation",
							mode: "poll",
							requestedAt: 1764000001000,
							claimedAt: null,
						},
					],
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute("t1", { action: "status" });
		// Blocker [unreachable-tool-route]: the status rides the grant-bound POST
		// channel (the GET view stays on the admin wall, which a turn can never
		// pass) — same headers, JSON body, the /status path.
		expect(seen!.url).toBe("http://ottr:8080/api/gate-slot/status");
		expect(seen!.init.method).toBe("POST");
		expect(seen!.init.headers).toMatchObject({
			"x-run-token": "run-token",
			origin: "http://ottr:8080",
		});
		expect(text(out)).toBe(
			[
				`gate slot: held by p1/P1-9 (turn 2, suite, since ${new Date(1764000000000).toISOString()})`,
				"queue 1: p1/P1-42 (mutation, poll)",
			].join("\n"),
		);
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					holder: null,
					queue: [
						{
							slotId: "host",
							project: "p2",
							task: "P2-3",
							turn: 1,
							class: "suite",
							mode: "queue",
							requestedAt: 1764000002000,
							claimedAt: 1764000003000,
						},
					],
				}),
				{ status: 200 },
			)) as unknown as typeof fetch;
		const next = await fakePi().gate_slot!.execute("t2", { action: "status" });
		expect(text(next)).toBe(
			[
				"gate slot: idle (no holder)",
				"queue 1: p2/P2-3 (suite, queue, claimed)",
			].join("\n"),
		);
	});

	test("an empty queue answers with its own line", async () => {
		setEnv(slotEnv);
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ holder: null, queue: [] }), {
				status: 200,
			})) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute("t1", { action: "status" });
		expect(text(out)).toBe("gate slot: idle (no holder)\nqueue: empty");
	});

	test("refuses before any call without the run token, the coordinates, or valid params", async () => {
		setEnv(slotEnv);
		delete process.env.OTTR_RUN_TOKEN;
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const tools = fakePi();
		expect(
			text(
				await tools.gate_slot!.execute("t1", {
					action: "acquire",
					class: "suite",
				}),
			),
		).toContain("no OTTR_RUN_TOKEN");
		delete process.env.OTTR_BOARD_URL;
		expect(
			text(await tools.gate_slot!.execute("t2", { action: "status" })),
		).toContain("gate_slot is unavailable");
		expect(
			text(await tools.gate_slot!.execute("t3", { action: "status" })),
		).toContain("OTTR_BOARD_URL");
		setEnv(slotEnv);
		expect(text(await tools.gate_slot!.execute("t4", { action: "grab" }))).toBe(
			"Error: action must be acquire, release or status.",
		);
		expect(
			text(await tools.gate_slot!.execute("t5", { action: "acquire" })),
		).toBe("Error: class must be suite or mutation.");
		expect(called).toBe(false);
	});

	test("an unreachable board fails without the marker or a queue stamp", async () => {
		setEnv(slotEnv);
		let calls = 0;
		globalThis.fetch = (async () => {
			calls += 1;
			throw new Error("connection refused");
		}) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute("t1", {
			action: "acquire",
			class: "suite",
		});
		expect(text(out)).toContain("is unreachable");
		expect(text(out)).not.toContain("GATE_SLOT_WAIT");
		expect(calls).toBe(1);
	});

	test("the board's refusal surfaces its reason", async () => {
		setEnv(slotEnv);
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ error: "gate slot needs a valid run token" }),
				{ status: 403 },
			)) as unknown as typeof fetch;
		const out = await fakePi().gate_slot!.execute("t1", {
			action: "release",
		});
		expect(text(out)).toContain("HTTP 403");
		expect(text(out)).toContain("gate slot needs a valid run token");
	});

	test("a stale answer returns the rebase text to the running turn and stamps no queue hold", async () => {
		setEnv(slotEnv);
		const progress = captureProgress();
		const urls: string[] = [];
		globalThis.fetch = (async (url: string | URL) => {
			urls.push(String(url));
			return new Response(JSON.stringify({ status: "stale", target: "main" }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		try {
			const out = await fakePi().gate_slot!.execute("t1", {
				action: "acquire",
				class: "suite",
			});
			// The exact text (OTTR-1671): the running turn rebases at once and
			// asks again — no park, no second turn, no budget.
			expect(text(out)).toBe(
				"origin/main has moved. Rebase your branch now, then call gate_slot acquire again. Your place in the queue is kept.",
			);
			// One call, the probe: no /queue stamp ride-along.
			expect(urls).toEqual(["http://ottr:8080/api/gate-slot/acquire"]);
			expect(progress.lines).toEqual([]);
		} finally {
			progress.restore();
		}
	});
});

// The read-only snapshot of another project's committed tree
// (docs/specs/project-tree-snapshot.md): the tool extracts the board's tar under
// TMPDIR, the result is read-only, and the shutdown handler removes it.
describe("read_project_tree tool", () => {
	const treeEnv = {
		OTTR_BOARD_URL: "http://ottr:8080",
		OTTR_PROJECT: "p1",
		OTTR_TASK_ID: "P1-42",
		OTTR_BOARD_TOKEN: "boot-token",
		OTTR_RUN_TOKEN: "run-token",
	};
	const sha = "0123456789abcdef0123456789abcdef01234567";
	const savedTmp = process.env.TMPDIR;
	let tmp = "";
	let tar = new Uint8Array(0);

	beforeEach(() => {
		// A real tar of a.txt and sub/b.txt, the shape `git archive` answers.
		const src = mkdtempSync(join(tmpdir(), "ottr-tree-src-"));
		writeFileSync(join(src, "a.txt"), "alpha\n");
		mkdirSync(join(src, "sub"));
		writeFileSync(join(src, "sub", "b.txt"), "beta\n");
		tar = new Uint8Array(
			execFileSync("tar", ["-c", "-C", src, "a.txt", "sub"]),
		);
		rmSync(src, { recursive: true, force: true });
		tmp = mkdtempSync(join(tmpdir(), "ottr-tree-tmp-"));
		process.env.TMPDIR = tmp;
	});
	afterEach(() => {
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
		removeTree(tmp);
	});

	// A board stub that answers the tar with the given commit header and records each call.
	function stubBoard(commit: string | null): {
		url: string;
		init: RequestInit;
	}[] {
		const calls: { url: string; init: RequestInit }[] = [];
		globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
			calls.push({ url: String(url), init });
			return new Response(tar, {
				status: 200,
				headers: {
					"content-type": "application/x-tar",
					...(commit !== null ? { "x-ottr-commit": commit } : {}),
				},
			});
		}) as unknown as typeof fetch;
		return calls;
	}

	// Every path below `dir`, `dir` included.
	function walk(dir: string): string[] {
		const out = [dir];
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, ent.name);
			if (ent.isDirectory()) out.push(...walk(p));
			else out.push(p);
		}
		return out;
	}

	test("registers with project and ref, read approval, absent in retro mode", () => {
		const tool = fakePi().read_project_tree;
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("read");
		expect(tool?.loadMode).toBe("essential");
		expect(Object.keys(tool?.parameters ?? {})).toEqual(["project", "ref"]);
		expect(tool?.description).toContain("read-only");
		setEnv({ OTTR_RETRO: "1" });
		expect(fakePi().read_project_tree).toBeUndefined();
	});

	test("extracts the board's tar read-only under TMPDIR", async () => {
		setEnv(treeEnv);
		const calls = stubBoard(sha);
		const out = await fakePi().read_project_tree!.execute("t1", {
			project: "alate",
		});
		const dest = join(tmp, "ottr-project-tree", `alate-${sha}`);
		expect(text(out)).toBe(
			`Snapshot of alate at ${sha} (ref main): ${dest}\nCommitted files only, read-only, removed when this turn ends.`,
		);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.url).toBe("http://ottr:8080/api/projects/alate/tree");
		expect(call.init.method).toBe("POST");
		expect(call.init.headers).toMatchObject({
			"content-type": "application/json",
			origin: "http://ottr:8080",
			"x-run-token": "run-token",
			"x-board-token": "boot-token",
		});
		expect(JSON.parse(String(call.init.body))).toEqual({ ref: "main" });
		expect(call.init).toMatchObject(longWaitFetchInit());
		expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("alpha\n");
		expect(readFileSync(join(dest, "sub", "b.txt"), "utf8")).toBe("beta\n");
		const paths = walk(dest);
		expect(paths).toHaveLength(4);
		for (const p of paths) expect(lstatSync(p).mode & 0o222).toBe(0);
		if (process.getuid?.() !== 0) {
			expect(() => writeFileSync(join(dest, "a.txt"), "x")).toThrow(/EACCES/);
			expect(() => writeFileSync(join(dest, "sub", "new.txt"), "x")).toThrow(
				/EACCES/,
			);
		}
	});

	test("a sha ref rides the body", async () => {
		setEnv(treeEnv);
		const calls = stubBoard(sha);
		const out = await fakePi().read_project_tree!.execute("t1", {
			project: "alate",
			ref: "0123456",
		});
		expect(text(out)).toContain("(ref 0123456)");
		expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
			ref: "0123456",
		});
	});

	test("the session_shutdown handler removes the snapshot", async () => {
		setEnv(treeEnv);
		stubBoard(sha);
		await fakePi().read_project_tree!.execute("t1", { project: "alate" });
		const dest = join(tmp, "ottr-project-tree", `alate-${sha}`);
		expect(existsSync(dest)).toBe(true);
		expect(shutdownHandlers.length).toBeGreaterThan(0);
		for (const h of shutdownHandlers) h({ type: "session_shutdown" });
		expect(existsSync(dest)).toBe(false);
	});

	test("a bad project name or ref makes no board call", async () => {
		setEnv(treeEnv);
		const calls = stubBoard(sha);
		const tool = fakePi().read_project_tree!;
		const badProject = await tool.execute("t1", { project: "../x" });
		expect(text(badProject)).toStartWith("Error:");
		expect(text(badProject)).toContain("not a project name");
		const badRef = await tool.execute("t1", {
			project: "alate",
			ref: "HEAD~1",
		});
		expect(text(badRef)).toStartWith("Error:");
		expect(text(badRef)).toContain("ref must be main or a commit sha");
		expect(calls).toHaveLength(0);
		expect(existsSync(join(tmp, "ottr-project-tree"))).toBe(false);
	});

	test("the board's refusal surfaces its reason", async () => {
		setEnv(treeEnv);
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ error: "project tree needs OTTR_RUN_TOKEN" }),
				{ status: 403 },
			)) as unknown as typeof fetch;
		const out = await fakePi().read_project_tree!.execute("t1", {
			project: "alate",
		});
		expect(text(out)).toBe(
			"Error: read_project_tree failed (HTTP 403 - project tree needs OTTR_RUN_TOKEN).",
		);
	});

	test("a missing or short commit header is an error and leaves no snapshot", async () => {
		setEnv(treeEnv);
		for (const commit of [null, "0123456"]) {
			stubBoard(commit);
			const out = await fakePi().read_project_tree!.execute("t1", {
				project: "alate",
			});
			expect(text(out)).toStartWith("Error:");
			expect(text(out)).toContain("x-ottr-commit");
			expect(existsSync(join(tmp, "ottr-project-tree"))).toBe(false);
		}
	});
});

// The card-env guidance must reach the model, not only the process env: turnEnv sets
// OTTR_CARD_ENV_NOTE and the extension's before_agent_start handler puts the guidance
// into the session system prompt on its presence (OTTR-1099).
describe("before_agent_start card-env guidance", () => {
	const event = (systemPrompt: string[]) => ({
		type: "before_agent_start",
		reason: "prompt",
		prompt: "do the task",
		systemPrompt,
	});

	test("a turn env that carries the note injects the guidance into the system prompt", () => {
		fakePi();
		expect(startHandlers.length).toBe(1);
		process.env.OTTR_CARD_ENV_NOTE = CARD_ENV_NOTE;
		const out = startHandlers[0]?.(event(["base prompt"])) as
			| { systemPrompt?: string[] }
			| undefined;
		expect(out).not.toBeUndefined();
		expect(out?.systemPrompt).toEqual([
			"base prompt",
			expect.stringContaining("eval kernel env"),
		]);
		// The guidance names the documented path an eval cell must take.
		expect(out?.systemPrompt?.[1]).toContain("bash tool");
	});

	test("no note in the env injects nothing", () => {
		fakePi();
		expect(startHandlers[0]?.(event(["base prompt"]))).toBeUndefined();
	});

	test("the injection appends to omp's chained prompt, it never replaces it", () => {
		fakePi();
		process.env.OTTR_CARD_ENV_NOTE = CARD_ENV_NOTE;
		const base = ["first block", "second block"];
		const out = startHandlers[0]?.(event(base)) as
			| { systemPrompt?: string[] }
			| undefined;
		expect(out?.systemPrompt?.slice(0, 2)).toEqual(base);
		expect(out?.systemPrompt).toHaveLength(3);
	});
});

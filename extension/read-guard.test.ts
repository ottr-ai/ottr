import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as fc from "fast-check";

import readGuardExtension, { parseFoldersEnv } from "./read-guard.ts";

// The behavioral tests run the real omp tools and approval code: skip where
// omp is absent, like src/canary.test.ts.
const hasOmp = Bun.which("omp") !== null;
const ompTest = hasOmp ? test : test.skip;

const FOLDERS_ENV = "OTTR_CHECK_GUARD_FOLDERS";

interface Fixture {
	own: string;
	other: string;
}

const fixtures: string[] = [];

/** The guard's fixture: a working dir `own`, a closed folder `other`, committed links into it. */
function makeFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "ottr-read-guard-"));
	const own = join(root, "own");
	const other = join(root, "other");
	mkdirSync(own, { recursive: true });
	mkdirSync(other, { recursive: true });
	writeFileSync(join(own, "README.md"), "readme body\n");
	writeFileSync(join(own, "todo.md"), "todo body\n");
	writeFileSync(join(own, "my notes.md"), "notes body\n");
	writeFileSync(join(own, "real.ts"), "const secret = 1;\n");
	writeFileSync(join(other, "x.ts"), "const secret = 'closed';\n");
	// A checkout restores committed symlinks verbatim, so the links are relative.
	symlinkSync("../other/x.ts", join(own, "via-link.ts"));
	const db = new Database(join(other, "secret.db"));
	db.run("CREATE TABLE tasks (name TEXT)");
	db.run("INSERT INTO tasks (name) VALUES ('secret-row')");
	db.close();
	symlinkSync("../other/secret.db", join(own, "link.db"));
	fixtures.push(root);
	return { own, other };
}

const savedEnv: [string, string | undefined][] = [];
const pinEnv = (key: string, value: string | undefined): void => {
	savedEnv.push([key, process.env[key]]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
};

afterEach(() => {
	while (fixtures.length > 0)
		rmSync(fixtures.pop()!, { recursive: true, force: true });
	for (const [key, value] of savedEnv.reverse()) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.length = 0;
});

type ToolCallHandler = (
	event: { toolName: string; input?: unknown },
	ctx: { cwd: string },
) => unknown;

async function loadHandler(): Promise<ToolCallHandler> {
	let handler: ToolCallHandler | undefined;
	readGuardExtension({
		on: (_event: string, registered: ToolCallHandler) => {
			handler = registered;
		},
	});
	if (handler === undefined)
		throw new Error("extension registered no tool_call handler");
	return handler;
}

const call = (
	handler: ToolCallHandler,
	toolName: string,
	input: unknown,
	cwd: string,
): Promise<unknown> => Promise.resolve(handler({ toolName, input }, { cwd }));

async function expectBlocked(
	handler: ToolCallHandler,
	toolName: string,
	input: unknown,
	cwd: string,
): Promise<void> {
	const result = (await call(handler, toolName, input, cwd)) as
		| { block?: boolean; reason?: string }
		| undefined;
	expect(result?.block, JSON.stringify(input)).toBe(true);
	expect(typeof result?.reason, JSON.stringify(input)).toBe("string");
}

async function expectAllowed(
	handler: ToolCallHandler,
	toolName: string,
	input: unknown,
	cwd: string,
): Promise<void> {
	expect(
		await call(handler, toolName, input, cwd),
		JSON.stringify(input),
	).toBeUndefined();
}

/** omp's source dir, resolved the way the extension resolves it from the installed binary. */
function ompSource(): string {
	const bin = Bun.which("omp");
	if (bin === null) throw new Error("omp is not on PATH");
	let dir = dirname(realpathSync(bin));
	if (basename(dir) === "dist") dir = dirname(dir);
	return join(dir, "src");
}

describe("read guard", () => {
	ompTest(
		"refuses a semicolon list naming a closed folder, absolute and relative",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			const handler = await loadHandler();
			await expectBlocked(
				handler,
				"read",
				{ path: `README.md;${other}/x.ts` },
				own,
			);
			await expectBlocked(
				handler,
				"read",
				{ path: "README.md;../other/x.ts" },
				own,
			);
		},
	);

	ompTest(
		"refuses comma and space lists naming a closed folder, absolute and relative",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			const handler = await loadHandler();
			await expectBlocked(
				handler,
				"read",
				{ path: `README.md,${other}/x.ts` },
				own,
			);
			await expectBlocked(
				handler,
				"read",
				{ path: "README.md,../other/x.ts" },
				own,
			);
			await expectBlocked(
				handler,
				"read",
				{ path: `README.md ${other}/x.ts` },
				own,
			);
			await expectBlocked(
				handler,
				"read",
				{ path: "README.md ../other/x.ts" },
				own,
			);
		},
	);

	ompTest("refuses a list part carrying a line selector", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, JSON.stringify([other]));
		const handler = await loadHandler();
		await expectBlocked(
			handler,
			"read",
			{ path: "README.md;../other/x.ts:1-5" },
			own,
		);
	});

	ompTest(
		"refuses reads through committed links: a file link and a sqlite link",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			const handler = await loadHandler();
			await expectBlocked(
				handler,
				"read",
				{ path: "README.md;via-link.ts" },
				own,
			);
			await expectBlocked(
				handler,
				"read",
				{ path: "README.md;link.db:tasks" },
				own,
			);
		},
	);

	ompTest(
		"refuses a plain closed read, absolute and relative (guard parity with omp)",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			const handler = await loadHandler();
			await expectBlocked(handler, "read", { path: `${other}/x.ts` }, own);
			await expectBlocked(handler, "read", { path: "../other/x.ts" }, own);
		},
	);

	ompTest("allows a list whose parts all live inside the cwd", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, JSON.stringify([other]));
		const handler = await loadHandler();
		await expectAllowed(handler, "read", { path: "README.md;todo.md" }, own);
	});

	ompTest("allows one file whose name contains a space", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, JSON.stringify([other]));
		const handler = await loadHandler();
		await expectAllowed(handler, "read", { path: "my notes.md" }, own);
	});

	ompTest("refuses searches whose tree reaches a closed folder", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, JSON.stringify([other]));
		const handler = await loadHandler();
		await expectBlocked(
			handler,
			"grep",
			{ pattern: "secret", path: `README.md;${other}/x.ts` },
			own,
		);
		await expectBlocked(
			handler,
			"glob",
			{ pattern: "*.ts", path: "../other" },
			own,
		);
		// omp's own recursive-root rule misses this: `../*/*.ts` carries no `**`,
		// yet the walk still lists the closed folder's entries.
		await expectBlocked(handler, "glob", { pattern: "../*/*.ts" }, own);
	});

	ompTest("stays inert when the folders env is unset", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, undefined);
		const handler = await loadHandler();
		await expectAllowed(handler, "read", { path: `${other}/x.ts` }, own);
	});

	ompTest(
		"throws when the folders env is not valid JSON (fail-closed)",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, "[");
			const handler = await loadHandler();
			await expect(
				call(handler, "read", { path: `${other}/x.ts` }, own),
			).rejects.toThrow();
		},
	);

	ompTest(
		"end-to-end: the real ReadTool returns closed content the guard refuses",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			// omp's modules load by runtime specifier: the source dir comes from the
			// installed binary, and @oh-my-pi is not importable beside this extension.
			const src = ompSource();
			const { ReadTool } = await import(`${src}/tools/read.ts`);
			const { Settings } = await import(`${src}/config/settings.ts`);
			const settings = Settings.isolated({});
			const readTool = new ReadTool({
				cwd: own,
				settings,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			} as never);
			// The repro: omp's own gate passes this list, and the read hands back the
			// closed file's content.
			const listPath = `README.md;${other}/x.ts`;
			const result = (await readTool.execute("1", { path: listPath })) as {
				content?: Array<{ text?: string }>;
			};
			expect(
				(result.content ?? []).map((part) => part.text ?? "").join("\n"),
			).toContain("secret");
			const handler = await loadHandler();
			await expectBlocked(handler, "read", { path: listPath }, own);
		},
	);

	ompTest("refuses a file:// read of a closed folder", async () => {
		const { own, other } = makeFixture();
		pinEnv(FOLDERS_ENV, JSON.stringify([other]));
		const handler = await loadHandler();
		await expectBlocked(handler, "read", { path: `file://${other}/x.ts` }, own);
	});

	ompTest(
		"property: any delimited list with one closed part is refused",
		async () => {
			const { own, other } = makeFixture();
			pinEnv(FOLDERS_ENV, JSON.stringify([other]));
			const handler = await loadHandler();
			const fillers = ["README.md", "todo.md", "my notes.md"];
			const closedForms = [
				`${other}/x.ts`,
				"../other/x.ts",
				"../other/x.ts:1-5",
				"via-link.ts",
				"link.db:tasks",
			];
			const delimiters = [";", ",", " "];
			const listPath = fc
				.tuple(
					fc.array(fc.constantFrom(...fillers), { minLength: 1, maxLength: 3 }),
					fc.constantFrom(...closedForms),
				)
				.chain(([fillerList, closedPart]) =>
					fc
						.tuple(
							// The closed part lands in any slot around the fillers.
							fc.nat(fillerList.length),
							fc.array(fc.constantFrom(...delimiters), {
								minLength: fillerList.length,
								maxLength: fillerList.length,
							}),
						)
						.map(([position, boundaryDelims]) => {
							const entries = [...fillerList];
							entries.splice(position, 0, closedPart);
							return entries
								.map((entry, index) =>
									index === 0 ? entry : `${boundaryDelims[index - 1]}${entry}`,
								)
								.join("");
						}),
				);
			await fc.assert(
				fc.asyncProperty(listPath, async (path) => {
					const result = (await call(handler, "read", { path }, own)) as
						| { block?: boolean }
						| undefined;
					expect(result?.block, `path: ${JSON.stringify(path)}`).toBe(true);
				}),
				{ seed: 1793, numRuns: 100 },
			);
		},
	);
});

describe("parseFoldersEnv", () => {
	test("an absent env leaves the guard unconfigured", () => {
		expect(parseFoldersEnv(undefined)).toBeNull();
	});

	test("an empty folder list stays inert", () => {
		expect(parseFoldersEnv("[]")).toEqual([]);
	});

	test("a valid folder list parses, dropping blank entries", () => {
		expect(parseFoldersEnv('["/tmp/a", "", "/tmp/b b"]')).toEqual([
			"/tmp/a",
			"/tmp/b b",
		]);
	});

	test("broken JSON throws, so the handler can fail closed", () => {
		expect(() => parseFoldersEnv("[")).toThrow();
	});

	test("a non-array JSON value throws", () => {
		expect(() => parseFoldersEnv('"/tmp/a"')).toThrow();
	});
});

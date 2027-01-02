import { afterAll, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import readGuard, { type Host, loadHost, refusal } from "./read-guard.ts";

// The guard runs against the installed omp's own path code.
const omp = Bun.which("omp");
const ompTest = test.skipIf(!omp);
const PROPERTY = { seed: 1793, numRuns: 100 };

const root = realpathSync(mkdtempSync(join(tmpdir(), "read-guard-")));
const own = join(root, "own");
const other = join(root, "other");
mkdirSync(own);
mkdirSync(other);
for (const name of ["README.md", "todo.md", "my notes.md"])
	writeFileSync(join(own, name), "own\n");
writeFileSync(join(other, "x.ts"), "closed\n");
writeFileSync(join(other, "data.db"), "closed\n");
symlinkSync("../other/x.ts", join(own, "via-link.ts"));
symlinkSync("../other/data.db", join(own, "link.db"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function host(
	folders: readonly string[] | undefined = [other],
): Promise<Host> {
	// `bin/omp` is `<package>/dist/cli.js`.
	const src = join(dirname(dirname(realpathSync(omp!))), "src");
	const real = await loadHost((m) => import(`${src}/${m}.ts`));
	return { ...real, restrictedFolders: () => folders };
}

const read = (h: Host, path: string) => refusal(h, "read", { path }, own);

// A retro stores and reads its lessons with the memory tools of omp. A check run has its memory
// off (check.yml), so omp gives it none.
test("the memory tools of omp run besides the tool list (OTTR-1807)", async () => {
	let call: Parameters<Parameters<typeof readGuard>[0]["on"]>[1] | undefined;
	const argv = process.argv;
	process.argv = ["bun", "omp", "--tools", "read,report_outcome"];
	try {
		readGuard({
			on: (_event, handler) => {
				call = handler;
			},
		});
	} finally {
		process.argv = argv;
	}
	const blocked = async (toolName: string) =>
		(await call!({ toolName, input: {} }, { cwd: own }))?.block === true;
	for (const name of ["recall", "retain", "reflect", "report_outcome"])
		expect([name, await blocked(name)]).toEqual([name, false]);
	for (const name of ["memory_edit", "learn", "ask", "report_issue"])
		expect([name, await blocked(name)]).toEqual([name, true]);
});

const inTree = fc
	.tuple(
		fc.constantFrom("README.md", "todo.md", "my notes.md"),
		fc.constantFrom("", ":1-5"),
	)
	.map(([name, selector]) => name + selector);
const delimiter = fc.constantFrom(";", ",", " ");

/** `parts` joined with the delimiter drawn for each boundary. */
const joinList = (parts: string[], delimiters: string[]) =>
	parts.reduce((list, part, i) => list + delimiters[i - 1]! + part);
const boundaries = fc.array(delimiter, { minLength: 3, maxLength: 3 });

ompTest(
	"a read list with one closed part at any position is refused",
	async () => {
		const h = await host();
		const closedPart = fc.constantFrom(
			join(other, "x.ts"),
			"../other/x.ts",
			"../other/x.ts:1-5",
			"via-link.ts",
			"link.db:tasks",
		);
		await fc.assert(
			fc.asyncProperty(
				fc.array(inTree, { minLength: 1, maxLength: 3 }),
				closedPart,
				fc.nat(3),
				boundaries,
				async (parts, closed, at, delimiters) => {
					const list = parts.toSpliced(at % (parts.length + 1), 0, closed);
					expect(await read(h, joinList(list, delimiters))).toBeDefined();
				},
			),
			PROPERTY,
		);
	},
	60_000,
);

ompTest(
	"a read list of in-tree parts only is allowed",
	async () => {
		const h = await host();
		await fc.assert(
			fc.asyncProperty(
				fc.array(inTree, { minLength: 1, maxLength: 3 }),
				boundaries,
				async (parts, delimiters) => {
					expect(await read(h, joinList(parts, delimiters))).toBeUndefined();
				},
			),
			PROPERTY,
		);
	},
	60_000,
);

ompTest("a name with a space and a two-file list are allowed", async () => {
	const h = await host();
	expect(await read(h, "my notes.md")).toBeUndefined();
	expect(await read(h, "README.md;todo.md")).toBeUndefined();
});

ompTest("every call is refused when no folder is configured", async () => {
	const h = { ...(await host()), restrictedFolders: () => undefined };
	expect(await read(h, "README.md")).toStartWith("Read guard: ");
});

ompTest("a list with more than 24 segments is blocked", async () => {
	const h = await host();
	await expect(read(h, Array(25).fill("todo.md").join(";"))).rejects.toThrow(
		"Read guard: ",
	);
});

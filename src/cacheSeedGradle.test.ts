import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { main } from "./cacheSeedFetch.ts";
import {
	DEFAULT_GRADLE_CHECKSUM_REPOS,
	parseGradleCli,
	seedGradle,
} from "./cacheSeedGradle.ts";
import { gradleStoreEntry, seedGradleCache } from "./cacheSeeds.ts";

const GROUP = "org.robolectric";
const MODULE = "nativeruntime-dist-compat";
const VERSION = "1.0.20";
const FILE = `${MODULE}-${VERSION}.jar`;
const URL_PATH = `org/robolectric/${MODULE}/${VERSION}/${FILE}.sha1`;
const JAR = new TextEncoder().encode("jar bytes for nativeruntime 1.0.20\n");
const sha1 = (bytes: Uint8Array | string) =>
	createHash("sha1").update(bytes).digest("hex");
const SHA = sha1(JAR);
const REL = `files-2.1/${GROUP}/${MODULE}/${VERSION}/${SHA}/${FILE}`;

let routes = new Map<string, () => Response>();
let requests: string[] = [];
const server = Bun.serve({
	port: 0,
	fetch(req) {
		const path = new URL(req.url).pathname;
		requests.push(`${req.method} ${path}`);
		return routes.get(path)?.() ?? new Response("not found", { status: 404 });
	},
});
const base = `http://127.0.0.1:${server.port}`;
let tmp = "";
let from = "";
let root = "";

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "cache-seed-gradle-"));
	from = join(tmp, "caches");
	root = join(tmp, "seeds");
	mkdirSync(join(from, "modules-2"), { recursive: true });
	routes = new Map();
	requests = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
afterAll(() => server.stop(true));

const src = (rel: string) => join(from, "modules-2", ...rel.split("/"));
const store = (rel = "") =>
	join(root, "clipshelf", "gradle", "modules-2", ...rel.split("/"));
const scratch = () => join(root, "clipshelf", "gradle-fill");
/** Every non-directory below the store, relative to `modules-2`, sorted. */
const storeFiles = () =>
	existsSync(store())
		? readdirSync(store(), { recursive: true, encoding: "utf8" })
				.filter((rel) => !lstatSync(store(rel)).isDirectory())
				.sort()
		: [];
const put = (path: string, bytes: Uint8Array | string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, bytes);
};
const publish = (repo: string, body: string) =>
	routes.set(`/${repo}/${URL_PATH}`, () => new Response(body));
const opts = (...repos: string[]) => ({
	root,
	project: "clipshelf",
	from,
	checksumRepos: repos.map((r) => `${base}/${r}`),
});
const summary = (
	seeded: number,
	present: number,
	refused: number,
	failed: number,
	metadata = "none",
) =>
	`gradle clipshelf: ${seeded} seeded, ${present} present, ${refused} refused, ${failed} failed; metadata ${metadata}`;
const bytes = (path: string) => new Uint8Array(readFileSync(path));
const mode = (path: string) => statSync(path).mode & 0o777;
const argv = (...extra: string[]) => [
	"gradle",
	"--project",
	"clipshelf",
	"--from",
	from,
	"--root",
	root,
	...extra,
];
const quiet = async (args: string[]) => {
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		return { code: await main(args), lines: log.mock.calls.map((c) => c[0]) };
	} finally {
		log.mockRestore();
	}
};

describe("seedGradle artifacts", () => {
	test("a verified artifact lands read-only at its store path after one .sha1 request", async () => {
		put(src(REL), JAR);
		publish("a", `${SHA}  ${FILE}\n`);
		publish("b", SHA);
		const result = await seedGradle(opts("a", "b"));
		expect(requests).toEqual([`GET /a/${URL_PATH}`]);
		expect(result).toEqual({ lines: [summary(1, 0, 0, 0)], ok: true });
		expect(bytes(store(REL))).toEqual(JAR);
		expect(mode(store(REL))).toBe(0o444);
		expect(readdirSync(dirname(store(REL)))).toEqual([FILE]);
		expect(readdirSync(scratch())).toEqual([]);
		for (const dir of [
			join(root, "clipshelf"),
			store(),
			store(`files-2.1/${GROUP}`),
			dirname(store(REL)),
		])
			expect(mode(dir)).toBe(0o755);
	});

	test("a SHA-1 with a leading zero lands below Gradle's stripped dir name", async () => {
		let i = 0;
		while (!sha1(`jar ${i}`).startsWith("0")) i++;
		const content = `jar ${i}`;
		const full = sha1(content);
		const rel = `files-2.1/${GROUP}/${MODULE}/${VERSION}/${full.replace(/^0+/, "")}/${FILE}`;
		put(src(rel), content);
		publish("a", full.toUpperCase());
		const result = await seedGradle(opts("a"));
		expect(result).toEqual({ lines: [summary(1, 0, 0, 0)], ok: true });
		expect(readFileSync(store(rel), "utf8")).toBe(content);
	});

	test("a published hash that differs on every repository is refused and lands no file", async () => {
		put(src(REL), JAR);
		publish("a", sha1("other bytes"));
		publish("b", "not-a-hash");
		const repos = ["a", "b", "c/"].flatMap((r) => [
			"--checksum-repo",
			`${base}/${r}`,
		]);
		const { code, lines } = await quiet(argv(...repos));
		expect(code).toBe(1);
		expect(lines).toEqual([
			`refused ${REL}: ${base}/a: sha1 mismatch; ${base}/b: answer is not a SHA-1 hex digest; ${base}/c: HTTP 404`,
			summary(0, 0, 1, 0),
		]);
		expect(requests).toEqual([
			`GET /a/${URL_PATH}`,
			`GET /b/${URL_PATH}`,
			`GET /c/${URL_PATH}`,
		]);
		expect(storeFiles()).toEqual([]);
		expect(readdirSync(scratch())).toEqual([]);
	});

	test("source bytes that differ from the <sha1> segment are refused without a request", async () => {
		put(src(REL), "tampered bytes");
		publish("a", SHA);
		const result = await seedGradle(opts("a"));
		expect(requests).toEqual([]);
		expect(result).toEqual({
			lines: [
				`refused ${REL}: source sha1 ${sha1("tampered bytes")} does not match its path`,
				summary(0, 0, 1, 0),
			],
			ok: false,
		});
		expect(storeFiles()).toEqual([]);
		expect(readdirSync(scratch())).toEqual([]);
	});

	test("a symlink in the source is refused and never followed", async () => {
		const outside = join(tmp, "outside");
		put(join(outside, FILE), JAR);
		mkdirSync(dirname(src(REL)), { recursive: true });
		symlinkSync(join(outside, FILE), src(REL));
		const linkedDir = `files-2.1/${GROUP}/${MODULE}/2.0`;
		symlinkSync(outside, src(linkedDir));
		publish("a", SHA);
		const result = await seedGradle(opts("a"));
		expect(requests).toEqual([]);
		expect(result).toEqual({
			lines: [
				`refused ${REL}: a symbolic link`,
				`refused ${linkedDir}: a symbolic link`,
				summary(0, 0, 2, 0),
			],
			ok: false,
		});
		expect(existsSync(store("files-2.1"))).toBe(false);
	});

	test("a file out of the layout is refused and lock state is skipped silently", async () => {
		put(src("files-2.1/readme.txt"), "hello");
		put(src("modules-2.lock"), "");
		put(src("gc.properties"), "");
		put(src("files-2.1/org.x/m/1/abc/m-1.jar.lock"), "");
		const result = await seedGradle(opts("a"));
		expect(requests).toEqual([]);
		expect(result).toEqual({
			lines: [
				"refused files-2.1/readme.txt: out of the Gradle cache layout",
				summary(0, 0, 1, 0),
			],
			ok: false,
		});
		expect(existsSync(store())).toBe(false);
	});

	test("a present file with a matching hash sends no request", async () => {
		put(src(REL), JAR);
		put(store(REL), JAR);
		const result = await seedGradle(opts("a"));
		expect(requests).toEqual([]);
		expect(result).toEqual({ lines: [summary(0, 1, 0, 0)], ok: true });
	});

	test("a present file with a wrong hash is replaced by the verified copy", async () => {
		put(src(REL), JAR);
		put(store(REL), "stale");
		publish("a", SHA);
		const result = await seedGradle(opts("a"));
		expect(result).toEqual({ lines: [summary(1, 0, 0, 0)], ok: true });
		expect(bytes(store(REL))).toEqual(JAR);
	});

	test("a 429 on the first repository falls through to the next one", async () => {
		put(src(REL), JAR);
		routes.set(
			`/a/${URL_PATH}`,
			() =>
				new Response("", { status: 429, headers: { "Retry-After": "120" } }),
		);
		publish("b", SHA);
		const result = await seedGradle(opts("a", "b"));
		expect(requests).toEqual([`GET /a/${URL_PATH}`, `GET /b/${URL_PATH}`]);
		expect(result).toEqual({ lines: [summary(1, 0, 0, 0)], ok: true });
		expect(bytes(store(REL))).toEqual(JAR);
	});

	test("a 429 or a network error on every repository fails and names the Retry-After ISO time", async () => {
		put(src(REL), JAR);
		const dead = Bun.serve({ port: 0, fetch: () => new Response() });
		const deadBase = `http://127.0.0.1:${dead.port}`;
		dead.stop(true);
		routes.set(
			`/a/${URL_PATH}`,
			() =>
				new Response("", {
					status: 429,
					headers: { "Retry-After": "Wed, 01 Jan 2031 06:30:00 GMT" },
				}),
		);
		const result = await seedGradle({
			...opts("a"),
			checksumRepos: [`${base}/a`, `${deadBase}/d`],
		});
		expect(result.ok).toBe(false);
		const prefix = `failed ${REL}: ${base}/a: HTTP 429, Retry-After 2031-01-01T06:30:00.000Z; ${deadBase}/d: `;
		expect(result.lines[0]).toStartWith(prefix);
		expect(result.lines[1]).toBe(summary(0, 0, 0, 1));
		expect(result.lines).toHaveLength(2);
		expect(storeFiles()).toEqual([]);
		expect(readdirSync(scratch())).toEqual([]);
	});

	test("a 429 next to a 404 is a refusal, not a network failure", async () => {
		put(src(REL), JAR);
		routes.set(
			`/a/${URL_PATH}`,
			() =>
				new Response("", { status: 429, headers: { "Retry-After": "120" } }),
		);
		const result = await seedGradle(opts("a", "b"));
		expect(result.lines[0]).toStartWith(`refused ${REL}: ${base}/a: HTTP 429`);
		expect(result.lines[0]).toEndWith(`; ${base}/b: HTTP 404`);
		expect(result.lines[1]).toBe(summary(0, 0, 1, 0));
	});
});

describe("seedGradle metadata", () => {
	const META = "metadata-2.107";

	test("the source metadata replaces the store's dir and skips lock files", async () => {
		put(store(`${META}/old.bin`), "old");
		put(src(`${META}/module-metadata.bin`), "new index");
		put(src(`${META}/descriptors/org.x/m/1/descriptor.bin`), "descriptor");
		put(src(`${META}/journal.lock`), "");
		const result = await seedGradle(opts("a"));
		expect(requests).toEqual([]);
		expect(result).toEqual({
			lines: [summary(0, 0, 0, 0, META)],
			ok: true,
		});
		expect(readdirSync(store())).toEqual([META]);
		expect(readdirSync(scratch())).toEqual([]);
		expect(readdirSync(store(META)).sort()).toEqual([
			"descriptors",
			"module-metadata.bin",
		]);
		expect(readFileSync(store(`${META}/module-metadata.bin`), "utf8")).toBe(
			"new index",
		);
		expect(mode(store(`${META}/module-metadata.bin`))).toBe(0o444);
		const descriptor = store(`${META}/descriptors/org.x/m/1/descriptor.bin`);
		expect(readFileSync(descriptor, "utf8")).toBe("descriptor");
		expect(mode(descriptor)).toBe(0o444);
		expect(mode(dirname(descriptor))).toBe(0o755);
	});

	test("a symlink in the source metadata keeps the store's old dir and exits 1", async () => {
		put(store(`${META}/old.bin`), "old");
		put(src(`${META}/module-metadata.bin`), "new index");
		symlinkSync(join(tmp, "elsewhere"), src(`${META}/link.bin`));
		const { code, lines } = await quiet(argv("--checksum-repo", `${base}/a`));
		expect(code).toBe(1);
		expect(lines).toEqual([
			`refused ${META}/link.bin: a symbolic link`,
			summary(0, 0, 1, 0),
		]);
		expect(readdirSync(store())).toEqual([META]);
		expect(readdirSync(store(META))).toEqual(["old.bin"]);
		expect(readdirSync(scratch())).toEqual([]);
	});

	test("an empty source dir with an unsafe name is refused", async () => {
		put(src(`${META}/module-metadata.bin`), "new index");
		mkdirSync(src(`${META}/bad name`));
		const result = await seedGradle(opts("a"));
		expect(result.lines).toEqual([
			`refused ${META}/bad name: unsafe directory name`,
			summary(0, 0, 1, 0),
		]);
		expect(existsSync(store())).toBe(false);
		expect(readdirSync(scratch())).toEqual([]);
	});
});

describe("seedGradle and the merge copy", () => {
	const META = "metadata-2.107";

	test("refusals and an in-flight request leave only layout entries below gradle/", async () => {
		const other = "other jar";
		const otherRel = `files-2.1/org.x/m/1/${sha1(other)}/m-1.jar`;
		put(src(otherRel), other);
		put(store(otherRel), other);
		put(store(`${META}/old.bin`), "old");
		put(src(REL), JAR);
		let during: string[] = [];
		routes.set(`/a/${URL_PATH}`, () => {
			during = storeFiles();
			return new Response(sha1("other bytes"));
		});
		put(src(`${META}/module-metadata.bin`), "new index");
		symlinkSync(join(tmp, "elsewhere"), src(`${META}/link.bin`));
		const result = await seedGradle(opts("a"));
		expect(result.ok).toBe(false);
		expect(result.lines.at(-1)).toBe(summary(0, 1, 2, 0));
		expect(during).toEqual([otherRel, `${META}/old.bin`]);
		expect(readdirSync(join(root, "clipshelf", "gradle"))).toEqual([
			"modules-2",
		]);
		expect(storeFiles()).toEqual(during);
		for (const rel of storeFiles())
			expect(["artifact", "metadata"]).toContain(
				gradleStoreEntry(rel)?.kind ?? "",
			);
		expect(readdirSync(scratch())).toEqual([]);
	});

	test("the merge copy accepts the fill output", async () => {
		put(src(REL), JAR);
		publish("a", SHA);
		put(src(`${META}/module-metadata.bin`), "new index");
		expect((await seedGradle(opts("a"))).ok).toBe(true);
		const target = join(tmp, "gradle-ro");
		expect(seedGradleCache(root, "clipshelf", target).files).toBe(2);
		expect(bytes(join(target, "modules-2", ...REL.split("/")))).toEqual(JAR);
		const index = join(target, "modules-2", META, "module-metadata.bin");
		expect(readFileSync(index, "utf8")).toBe("new index");
	});
});

describe("main gradle", () => {
	test("exits 0 and prints the summary when every file lands", async () => {
		put(src(REL), JAR);
		publish("a", SHA);
		const { code, lines } = await quiet(argv("--checksum-repo", `${base}/a/`));
		expect(code).toBe(0);
		expect(lines).toEqual([summary(1, 0, 0, 0)]);
		expect(requests).toEqual([`GET /a/${URL_PATH}`]);
	});

	test.each([
		["a missing --from", ["gradle", "--project", "clipshelf"]],
		["an empty --from", ["gradle", "--project", "clipshelf", "--from", ""]],
		["a missing --project", ["gradle", "--from", "/x"]],
		[
			"a --project with a slash",
			["gradle", "--project", "a/b", "--from", "/x"],
		],
		[
			"a non-http checksum repository",
			[
				"gradle",
				"--project",
				"clipshelf",
				"--from",
				"/x",
				"--checksum-repo",
				"file:///x",
			],
		],
		[
			"an extra argument",
			["gradle", "--project", "clipshelf", "--from", "/x", "extra"],
		],
		[
			"a maven flag",
			["gradle", "--project", "clipshelf", "--from", "/x", "--dir", "a"],
		],
	])("exits 2 on %s without a request", async (_name, args) => {
		const err = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await main(args)).toBe(2);
			expect(err.mock.calls.at(-1)?.[0]).toContain(
				"\n       bun src/cacheSeedFetch.ts gradle --project <name> --from <caches dir>",
			);
		} finally {
			err.mockRestore();
		}
		expect(requests).toEqual([]);
	});

	test("the defaults are the three checksum repositories and the default store root", () => {
		const parsed = parseGradleCli([
			"gradle",
			"--project",
			"clipshelf",
			"--from",
			"/x",
		]);
		expect(parsed.checksumRepos).toEqual([
			"https://repo1.maven.org/maven2",
			"https://dl.google.com/dl/android/maven2",
			"https://plugins.gradle.org/m2",
		]);
		expect(DEFAULT_GRADLE_CHECKSUM_REPOS).toEqual(parsed.checksumRepos);
		expect(parsed.root.endsWith(join(".ottr", "cache-seeds"))).toBe(true);
		expect(parsed.from).toBe("/x");
	});
});

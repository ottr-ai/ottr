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
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, parseCli, seedMaven } from "./cacheSeedFetch.ts";

const COORD = "org.robolectric:android-all-instrumented:14-x";
const JAR_PATH =
	"org/robolectric/android-all-instrumented/14-x/android-all-instrumented-14-x.jar";
const DIR = "clipshelf/robolectric-all/14-x";
const JAR = new TextEncoder().encode(
	"jar bytes for android-all-instrumented 14-x\n",
);
const SHA = createHash("sha512").update(JAR).digest("hex");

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
let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cache-seed-fetch-"));
	routes = new Map();
	requests = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
afterAll(() => server.stop(true));

const storeDir = () => join(root, "clipshelf", "xdg", ...DIR.split("/"));
const target = () => join(storeDir(), "android-all-instrumented-14-x.jar");
const checksumOk = () =>
	routes.set(
		`/m2/${JAR_PATH}.sha512`,
		() => new Response(`${SHA}  ${JAR_PATH}\n`),
	);
const opts = (repos: string[]) => ({
	root,
	project: "clipshelf",
	dir: DIR,
	repos,
	checksumRepo: `${base}/m2`,
	coords: [COORD],
});
const argv = (...extra: string[]) => [
	"maven",
	"--project",
	"clipshelf",
	"--dir",
	DIR,
	"--root",
	root,
	"--checksum-repo",
	`${base}/m2/`,
	...extra,
];

describe("seedMaven", () => {
	test("fetches the .sha512 then the jar and lands the verified jar read-only at the store path", async () => {
		checksumOk();
		routes.set(`/m2/${JAR_PATH}`, () => new Response(JAR));
		const result = await seedMaven(opts([`${base}/m2`]));
		expect(requests).toEqual([
			`GET /m2/${JAR_PATH}.sha512`,
			`GET /m2/${JAR_PATH}`,
		]);
		expect(result).toEqual({
			lines: [`seeded ${COORD} -> ${target()} (sha512 ${SHA.slice(0, 12)})`],
			ok: true,
		});
		expect(new Uint8Array(readFileSync(target()))).toEqual(JAR);
		expect(statSync(target()).mode & 0o777).toBe(0o444);
		expect(readdirSync(storeDir())).toEqual([
			"android-all-instrumented-14-x.jar",
		]);
		for (const dir of [
			join(root, "clipshelf"),
			join(root, "clipshelf", "xdg"),
			storeDir(),
		])
			expect(statSync(dir).mode & 0o777).toBe(0o755);
	});

	test("a 429 on the first repository falls through to the next one", async () => {
		checksumOk();
		routes.set(
			`/a/${JAR_PATH}`,
			() =>
				new Response("slow down", {
					status: 429,
					headers: { "Retry-After": "120" },
				}),
		);
		routes.set(`/b/${JAR_PATH}`, () => new Response(JAR));
		const result = await seedMaven(opts([`${base}/a`, `${base}/b`]));
		expect(requests).toEqual([
			`GET /m2/${JAR_PATH}.sha512`,
			`GET /a/${JAR_PATH}`,
			`GET /b/${JAR_PATH}`,
		]);
		expect(result.ok).toBe(true);
		expect(result.lines).toEqual([
			`seeded ${COORD} -> ${target()} (sha512 ${SHA.slice(0, 12)})`,
		]);
		expect(new Uint8Array(readFileSync(target()))).toEqual(JAR);
	});

	test("every repository failing names each status and its Retry-After ISO time", async () => {
		checksumOk();
		routes.set(
			`/a/${JAR_PATH}`,
			() =>
				new Response("", { status: 429, headers: { "Retry-After": "120" } }),
		);
		routes.set(
			`/b/${JAR_PATH}`,
			() =>
				new Response("", {
					status: 429,
					headers: { "Retry-After": "Wed, 01 Jan 2031 06:30:00 GMT" },
				}),
		);
		routes.set(`/c/${JAR_PATH}`, () => new Response("", { status: 503 }));
		const before = Date.now();
		const result = await seedMaven(
			opts([`${base}/a`, `${base}/b`, `${base}/c`]),
		);
		const after = Date.now();
		expect(result.ok).toBe(false);
		const line = result.lines[0] ?? "";
		const prefix = `failed ${COORD}: ${base}/a: HTTP 429, Retry-After `;
		expect(line.startsWith(prefix)).toBe(true);
		const iso = line.slice(prefix.length).split(";")[0] ?? "";
		expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		const at = Date.parse(iso);
		expect(at).toBeGreaterThanOrEqual(before + 120_000);
		expect(at).toBeLessThanOrEqual(after + 120_000);
		expect(line.slice(prefix.length + iso.length)).toBe(
			`; ${base}/b: HTTP 429, Retry-After 2031-01-01T06:30:00.000Z; ${base}/c: HTTP 503`,
		);
		expect(readdirSync(storeDir())).toEqual([]);
	});

	test("a network error records the message and tries the next repository", async () => {
		const dead = Bun.serve({ port: 0, fetch: () => new Response() });
		const deadBase = `http://127.0.0.1:${dead.port}`;
		dead.stop(true);
		checksumOk();
		routes.set(`/b/${JAR_PATH}`, () => new Response(JAR));
		const result = await seedMaven(opts([`${deadBase}/a`, `${base}/b`]));
		expect(result.ok).toBe(true);
		expect(requests).toEqual([
			`GET /m2/${JAR_PATH}.sha512`,
			`GET /b/${JAR_PATH}`,
		]);
	});

	test("a checksum mismatch never lands a file and leaves no temp file", async () => {
		checksumOk();
		routes.set(`/a/${JAR_PATH}`, () => new Response("tampered bytes"));
		const result = await seedMaven(opts([`${base}/a`]));
		expect(result).toEqual({
			lines: [`failed ${COORD}: ${base}/a: sha512 mismatch`],
			ok: false,
		});
		expect(readdirSync(storeDir())).toEqual([]);
	});

	test("a present file with a matching hash sends no jar request", async () => {
		checksumOk();
		mkdirSync(storeDir(), { recursive: true });
		writeFileSync(target(), JAR);
		const result = await seedMaven(opts([`${base}/a`]));
		expect(requests).toEqual([`GET /m2/${JAR_PATH}.sha512`]);
		expect(result).toEqual({
			lines: [`present ${COORD} -> ${target()}`],
			ok: true,
		});
	});

	test("a present file with a wrong hash is replaced by the verified download", async () => {
		checksumOk();
		routes.set(`/a/${JAR_PATH}`, () => new Response(JAR));
		mkdirSync(storeDir(), { recursive: true });
		writeFileSync(target(), "stale");
		const result = await seedMaven(opts([`${base}/a`]));
		expect(result.lines).toEqual([
			`seeded ${COORD} -> ${target()} (sha512 ${SHA.slice(0, 12)})`,
		]);
		expect(new Uint8Array(readFileSync(target()))).toEqual(JAR);
	});

	test("a checksum answer that is not 128 hex characters fails without a jar request", async () => {
		routes.set(
			`/m2/${JAR_PATH}.sha512`,
			() => new Response(`${SHA.slice(0, 127)}  ${JAR_PATH}\n`),
		);
		routes.set(`/a/${JAR_PATH}`, () => new Response(JAR));
		const result = await seedMaven(opts([`${base}/a`]));
		expect(requests).toEqual([`GET /m2/${JAR_PATH}.sha512`]);
		expect(result).toEqual({
			lines: [
				`failed ${COORD}: checksum ${base}/m2: answer is not a SHA-512 hex digest`,
			],
			ok: false,
		});
		expect(readdirSync(storeDir())).toEqual([]);
	});

	test("a checksum 404 fails the coordinate", async () => {
		const result = await seedMaven(opts([`${base}/a`]));
		expect(requests).toEqual([`GET /m2/${JAR_PATH}.sha512`]);
		expect(result).toEqual({
			lines: [`failed ${COORD}: checksum ${base}/m2: HTTP 404`],
			ok: false,
		});
	});
});

describe("main", () => {
	test("exits 0 and prints the seeded line when every coordinate lands", async () => {
		checksumOk();
		routes.set(`/a/${JAR_PATH}`, () => new Response(JAR));
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(await main(argv("--repo", `${base}/a/`, COORD))).toBe(0);
			expect(log.mock.calls).toEqual([
				[`seeded ${COORD} -> ${target()} (sha512 ${SHA.slice(0, 12)})`],
			]);
		} finally {
			log.mockRestore();
		}
		expect(requests).toEqual([
			`GET /m2/${JAR_PATH}.sha512`,
			`GET /a/${JAR_PATH}`,
		]);
	});

	test("exits 1 on a checksum mismatch and lands no file", async () => {
		checksumOk();
		routes.set(`/a/${JAR_PATH}`, () => new Response("tampered bytes"));
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(await main(argv("--repo", `${base}/a`, COORD))).toBe(1);
		} finally {
			log.mockRestore();
		}
		expect(readdirSync(storeDir())).toEqual([]);
	});

	test.each([
		[
			"a --dir with ..",
			["maven", "--project", "clipshelf", "--dir", "../x", COORD],
		],
		[
			"an absolute --dir",
			["maven", "--project", "clipshelf", "--dir", "/x", COORD],
		],
		[
			"a --dir with an empty segment",
			["maven", "--project", "clipshelf", "--dir", "a//b", COORD],
		],
		[
			"a --dir under omp",
			["maven", "--project", "clipshelf", "--dir", "omp/x", COORD],
		],
		[
			"a --dir hiding omp behind .",
			["maven", "--project", "clipshelf", "--dir", "./omp", COORD],
		],
		[
			"a bad coordinate",
			[
				"maven",
				"--project",
				"clipshelf",
				"--dir",
				DIR,
				"org.robolectric:android-all",
			],
		],
		[
			"a coordinate with a .. version",
			["maven", "--project", "clipshelf", "--dir", DIR, "g:a:.."],
		],
		[
			"a coordinate with an empty group segment",
			["maven", "--project", "clipshelf", "--dir", DIR, "a..b:a:1"],
		],
		["a missing --project", ["maven", "--dir", DIR, COORD]],
		[
			"a --project with a slash",
			["maven", "--project", "a/b", "--dir", DIR, COORD],
		],
		["a missing --dir", ["maven", "--project", "clipshelf", COORD]],
		["no coordinate", ["maven", "--project", "clipshelf", "--dir", DIR]],
		[
			"a kind other than maven",
			["npm", "--project", "clipshelf", "--dir", DIR, COORD],
		],
		[
			"an unknown flag",
			["maven", "--project", "clipshelf", "--dir", DIR, "--force", COORD],
		],
		[
			"a non-http repository",
			[
				"maven",
				"--project",
				"clipshelf",
				"--dir",
				DIR,
				"--repo",
				"file:///x",
				COORD,
			],
		],
	])("exits 2 on %s without a request", async (_name, args) => {
		const err = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await main(args)).toBe(2);
			expect(err.mock.calls.at(-1)?.[0]).toStartWith(
				"usage: bun src/cacheSeedFetch.ts maven",
			);
		} finally {
			err.mockRestore();
		}
		expect(requests).toEqual([]);
	});

	test("the defaults are the two Maven Central hosts and the default store root", () => {
		const parsed = parseCli([
			"maven",
			"--project",
			"clipshelf",
			"--dir",
			DIR,
			COORD,
		]);
		expect(parsed.repos).toEqual([
			"https://maven-central.storage-download.googleapis.com/maven2",
			"https://repo1.maven.org/maven2",
		]);
		expect(parsed.checksumRepo).toBe("https://repo1.maven.org/maven2");
		expect(parsed.root.endsWith(join(".ottr", "cache-seeds"))).toBe(true);
	});
});

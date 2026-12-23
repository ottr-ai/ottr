import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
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
import { join } from "node:path";
import { cacheSeedRoot, seedMergeCache } from "./cacheSeeds.ts";

const ids = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
const project = "clipshelf";
const rel = join("clipshelf", "robolectric-all", "ids");
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store() {
	const base = mkdtempSync(join(tmpdir(), "ottr-cache-seeds-"));
	dirs.push(base);
	const root = join(base, "seeds");
	const seedDir = join(root, project, "xdg", rel);
	mkdirSync(seedDir, { recursive: true, mode: 0o755 });
	const xdg = join(base, "xdg-cache");
	mkdirSync(xdg, { mode: 0o700 });
	return { root, seedDir, xdg, xdgRoot: join(root, project, "xdg") };
}

describe("seedMergeCache", () => {
	test("cacheSeedRoot is below the board home", () => {
		expect(cacheSeedRoot("/h")).toBe("/h/.ottr/cache-seeds");
	});

	test("copies the store with exact paths, bytes, mode 0444 and owner", () => {
		const s = store();
		const a = Buffer.from("jar-a-bytes");
		const b = Buffer.from("jar-b-longer-bytes");
		writeFileSync(join(s.seedDir, "a.jar"), a, { mode: 0o444 });
		writeFileSync(join(s.seedDir, "b.jar"), b, { mode: 0o644 });
		chmodSync(join(s.seedDir, "b.jar"), 0o644);
		expect(seedMergeCache(s.root, project, s.xdg, ids)).toEqual({
			files: 2,
			bytes: a.length + b.length,
		});
		expect(readdirSync(join(s.xdg, rel)).sort()).toEqual(["a.jar", "b.jar"]);
		expect(readdirSync(s.xdg)).toEqual(["clipshelf"]);
		for (const [name, body] of [
			["a.jar", a],
			["b.jar", b],
		] as const) {
			const out = join(s.xdg, rel, name);
			expect(readFileSync(out).equals(body)).toBe(true);
			const st = statSync(out);
			expect(st.mode & 0o777).toBe(0o444);
			expect(st.uid).toBe(ids.uid);
			expect(st.gid).toBe(ids.gid);
		}
		const dirSt = statSync(join(s.xdg, rel));
		expect(dirSt.mode & 0o777).toBe(0o700);
		expect(dirSt.uid).toBe(ids.uid);
	});

	test("a missing store does nothing", () => {
		const s = store();
		expect(seedMergeCache(s.root, "other", s.xdg, ids)).toEqual({
			files: 0,
			bytes: 0,
		});
		expect(readdirSync(s.xdg)).toEqual([]);
	});

	test("a symlink throws with its path", () => {
		const s = store();
		const link = join(s.seedDir, "link.jar");
		symlinkSync("/etc/passwd", link);
		expect(() => seedMergeCache(s.root, project, s.xdg, ids)).toThrow(link);
	});

	test("a FIFO throws with its path", () => {
		const s = store();
		const fifo = join(s.seedDir, "pipe.jar");
		expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
		chmodSync(fifo, 0o644);
		expect(() => seedMergeCache(s.root, project, s.xdg, ids)).toThrow(fifo);
	});

	test("a group-writable file throws with its path", () => {
		const s = store();
		const file = join(s.seedDir, "w.jar");
		writeFileSync(file, "x");
		chmodSync(file, 0o664);
		expect(() => seedMergeCache(s.root, project, s.xdg, ids)).toThrow(file);
	});

	test("a group-writable store dir throws with its path", () => {
		const s = store();
		chmodSync(s.xdgRoot, 0o775);
		expect(() => seedMergeCache(s.root, project, s.xdg, ids)).toThrow(
			s.xdgRoot,
		);
	});

	test("a top-level omp entry throws with its path", () => {
		const s = store();
		const omp = join(s.xdgRoot, "omp");
		mkdirSync(omp, { mode: 0o755 });
		expect(() => seedMergeCache(s.root, project, s.xdg, ids)).toThrow(omp);
	});
});

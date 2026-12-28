import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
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
import {
	cacheSeedRoot,
	gradleStoreEntry,
	seedGradleCache,
	seedMergeCache,
} from "./cacheSeeds.ts";
import fc from "./test/properties.ts";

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

describe("seedGradleCache", () => {
	const artifactRel =
		"modules-2/files-2.1/org.example/lib/1.0/0a1b2c/lib-1.0.jar";
	const metadataRel = "modules-2/metadata-2.107/descriptors/x/descriptor.bin";

	function gradleStore() {
		const base = mkdtempSync(join(tmpdir(), "ottr-gradle-seeds-"));
		dirs.push(base);
		const root = join(base, "seeds");
		const gradle = join(root, project, "gradle");
		mkdirSync(join(gradle, "modules-2"), { recursive: true, mode: 0o755 });
		return { root, gradle, target: join(base, "gradle-ro") };
	}

	function plant(gradle: string, rel: string, body: string | Buffer): string {
		const path = join(gradle, rel);
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
		writeFileSync(path, body, { mode: 0o444 });
		return path;
	}

	test("copies artifacts and metadata read-only and daemon-owned", () => {
		const s = gradleStore();
		const jar = Buffer.from("jar-bytes");
		const bin = Buffer.from("metadata-index-bytes");
		plant(s.gradle, artifactRel, jar);
		plant(s.gradle, metadataRel, bin);
		expect(seedGradleCache(s.root, project, s.target)).toEqual({
			files: 2,
			bytes: jar.length + bin.length,
		});
		expect(readdirSync(s.target)).toEqual(["modules-2"]);
		expect(readdirSync(join(s.target, "modules-2")).sort()).toEqual([
			"files-2.1",
			"metadata-2.107",
		]);
		const euid = process.geteuid?.() ?? 0;
		for (const [rel, body] of [
			[artifactRel, jar],
			[metadataRel, bin],
		] as const) {
			const out = join(s.target, rel);
			expect(readFileSync(out).equals(body)).toBe(true);
			const st = statSync(out);
			expect(st.mode & 0o777).toBe(0o444);
			expect(st.uid).toBe(euid);
			for (let dir = join(out, ".."); dir.length >= s.target.length; ) {
				const dirSt = statSync(dir);
				expect(dirSt.mode & 0o777).toBe(0o755);
				expect(dirSt.uid).toBe(euid);
				dir = join(dir, "..");
			}
		}
	});

	test("a missing store returns zero and creates no target", () => {
		const s = gradleStore();
		expect(seedGradleCache(s.root, "other", s.target)).toEqual({
			files: 0,
			bytes: 0,
		});
		expect(existsSync(s.target)).toBe(false);
	});

	test("a symlink throws with its path", () => {
		const s = gradleStore();
		const link = join(s.gradle, artifactRel);
		mkdirSync(join(link, ".."), { recursive: true, mode: 0o755 });
		symlinkSync("/etc/passwd", link);
		expect(() => seedGradleCache(s.root, project, s.target)).toThrow(link);
	});

	test("a group-writable file throws with its path", () => {
		const s = gradleStore();
		const file = plant(s.gradle, artifactRel, "x");
		chmodSync(file, 0o664);
		expect(() => seedGradleCache(s.root, project, s.target)).toThrow(file);
	});

	test.each([
		["a lock file", "modules-2/modules-2.lock"],
		["a file out of layout", "modules-2/files-2.1/evil.jar"],
		["a file beside modules-2", "gc.properties"],
	])("%s throws with its path", (_label, rel) => {
		const s = gradleStore();
		const file = plant(s.gradle, rel, "x");
		expect(() => seedGradleCache(s.root, project, s.target)).toThrow(file);
	});

	test("a directory beside modules-2 throws with its path", () => {
		const s = gradleStore();
		const dir = join(s.gradle, "jars-9");
		mkdirSync(dir, { mode: 0o755 });
		expect(() => seedGradleCache(s.root, project, s.target)).toThrow(dir);
	});
});

describe("gradleStoreEntry", () => {
	const segment = fc.stringMatching(/^[A-Za-z0-9._+/-]{1,12}$/);
	// Structured paths reach the artifact branch; free arrays probe the rest.
	const paths = fc.oneof(
		fc.array(segment, { minLength: 1, maxLength: 7 }),
		fc.tuple(
			fc.constantFrom("files-2.1", "metadata-2.107", "files-2.2"),
			segment,
			segment,
			segment,
			fc.oneof(fc.stringMatching(/^[0-9a-f]{1,41}$/), segment),
			segment,
		),
	);
	test("an accepted path never escapes modules-2 and an artifact round-trips", async () => {
		await fc.assert(
			fc.property(paths, (parts) => {
				const rel = parts.join("/");
				const entry = gradleStoreEntry(rel);
				if (entry === null) return;
				const segments = rel.split("/");
				expect(segments.every((s) => s !== "" && s !== "." && s !== "..")).toBe(
					true,
				);
				if (entry.kind !== "artifact") return;
				const a = entry.artifact;
				expect(a.sha1).toMatch(/^[0-9a-f]{40}$/);
				expect(a.sha1.endsWith(segments[4] as string)).toBe(true);
				expect(
					["files-2.1", a.group, a.module, a.version, segments[4], a.file].join(
						"/",
					),
				).toBe(rel);
			}),
			{
				examples: [
					[["files-2.1", "org.x", "m", "1.0", "0ab", "m-1.0.jar"]],
					[["files-2.1", "org.x", "m", "..", "0ab", "m-1.0.jar"]],
					[["metadata-2.107", "descriptors", "..", "x.bin"]],
				],
			},
		);
	});

	test("classifies the Gradle layout, lock state, and paths out of layout", () => {
		const jar =
			"files-2.1/org.robolectric/nativeruntime-dist-compat/1.0.20/bceced8728e7ea2e5e89bfebc710e2d09e9effaf/nativeruntime-dist-compat-1.0.20.jar";
		expect(gradleStoreEntry(jar)).toEqual({
			kind: "artifact",
			artifact: {
				group: "org.robolectric",
				module: "nativeruntime-dist-compat",
				version: "1.0.20",
				sha1: "bceced8728e7ea2e5e89bfebc710e2d09e9effaf",
				file: "nativeruntime-dist-compat-1.0.20.jar",
			},
		});
		expect(gradleStoreEntry("files-2.1/g/m/1/abc/f.jar")).toMatchObject({
			artifact: { sha1: `${"0".repeat(37)}abc` },
		});
		expect(
			gradleStoreEntry("metadata-2.107/descriptors/g/m/1/h/descriptor.bin"),
		).toEqual({ kind: "metadata" });
		expect(gradleStoreEntry("modules-2.lock")).toEqual({ kind: "lock" });
		expect(gradleStoreEntry("metadata-2.107/module-metadata.bin.lock")).toEqual(
			{ kind: "lock" },
		);
		expect(gradleStoreEntry("gc.properties")).toEqual({ kind: "lock" });
		for (const bad of [
			"files-2.1/evil.jar",
			"files-2.1/g/m/1/ABC/f.jar",
			"files-2.1/g/m/1/abc/x/f.jar",
			`files-2.1/g/m/1/${"a".repeat(41)}/f.jar`,
			"files-2.1/.bad/m/1/abc/f.jar",
			"files-2.1/g/m/../abc/f.jar",
			"metadata-2.107",
			"metadata-x/descriptor.bin",
			"jars-9/x.jar",
			"files-2.1//m/1/abc/f.jar",
		])
			expect(gradleStoreEntry(bad)).toBeNull();
	});
});

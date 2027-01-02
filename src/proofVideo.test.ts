import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectProofVideos,
	isReportedVideos,
	isVideoProof,
	MAX_PROOF_VIDEO_BYTES,
	videoProofMime,
} from "./proofVideo.ts";
import fc from "./test/properties.ts";
import type { VideoProof } from "./types.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "proof-video-"));
	roots.push(root);
	const worktree = join(root, "repo", "worktree");
	const dir = join(root, "data", "media");
	mkdirSync(join(worktree, "shots"), { recursive: true });
	mkdirSync(join(root, "data"));
	const logs: string[] = [];
	const collect = (paths: string[], existing: VideoProof[] = []) =>
		collectProofVideos({
			worktree,
			anchor: join(root, "repo"),
			dataRoot: join(root, "data"),
			dir,
			existing,
			reported: paths.map((path) => ({
				path,
				description: "PRIVATE DESCRIPTION",
			})),
			log: (line) => {
				logs.push(line);
			},
		});
	return { worktree, dir, logs, collect };
}

const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

test("reported videos must have bounded, nonblank path and description strings", () => {
	const valid = { path: "p".repeat(512), description: "d".repeat(300) };
	expect(isReportedVideos([valid, valid])).toBe(true);
	expect(isReportedVideos([])).toBe(true);
	for (const input of [
		undefined,
		null,
		[null],
		new Array<unknown>(1),
		[valid, valid, valid],
		[{ ...valid, path: `${valid.path}p` }],
		[{ ...valid, description: `${valid.description}d` }],
		[{ ...valid, path: " \t" }],
		[{ ...valid, description: "\n" }],
	])
		expect(isReportedVideos(input)).toBe(false);
	return fc.assert(
		fc.property(
			fc.array(fc.record({ path: fc.string(), description: fc.string() }), {
				maxLength: 4,
			}),
			(reports) => {
				const expected =
					reports.length <= 2 &&
					reports.every(
						({ path, description }) =>
							/\S/.test(path) && /\S/.test(description),
					);
				expect(isReportedVideos(reports)).toBe(expected);
			},
		),
	);
});

test("served names require the exact lowercase hash and video suffix", () => {
	const hash = "a".repeat(64);
	expect(videoProofMime(`${hash}.mp4`)).toBe("video/mp4");
	expect(videoProofMime(`${hash}.webm`)).toBe("video/webm");
	expect(isVideoProof({ name: `${hash}.webm`, description: "<plain>" })).toBe(
		true,
	);
	expect(isVideoProof({ name: `${hash}.webm`, description: "  " })).toBe(false);
	for (const name of [
		`${hash}.webm\n`,
		`${hash}.MP4`,
		`${hash.toUpperCase()}.mp4`,
		`${hash.slice(1)}.webm`,
		`${hash}a.mp4`,
		`${hash}.png`,
		`shots/${hash}.mp4`,
	])
		expect(videoProofMime(name)).toBeNull();
});

test("refuses unsafe paths, symlinks, wrong headers, and files over the limit", async () => {
	const { worktree, dir, logs, collect } = fixture();
	const outside = join(worktree, "outside.webm");
	writeFileSync(outside, webm);
	writeFileSync(join(worktree, "shots", "valid.webm"), webm);
	writeFileSync(join(worktree, "shots", "wrong.mp4"), webm);
	const large = join(worktree, "shots", "large.webm");
	writeFileSync(large, webm);
	truncateSync(large, MAX_PROOF_VIDEO_BYTES + 1);
	symlinkSync(outside, join(worktree, "shots", "link.webm"));
	symlinkSync(worktree, join(worktree, "shots", "linked-dir"));
	for (const path of [
		"",
		"shots/",
		"shots/./valid.webm",
		"shots//valid.webm",
		"shots/../outside.webm",
		"shots/linked-dir/outside.webm",
		"outside.webm",
		outside,
		"shots\\valid.webm",
		"shots/a:valid.webm",
		"shots/\nvalid.webm",
		"shots/\u007fvalid.webm",
		"shots/missing.webm",
		"shots/wrong.mp4",
		"shots/large.webm",
		"shots/link.webm",
	])
		expect(await collect([path])).toBeUndefined();
	expect(existsSync(dir)).toBe(false);
	expect(logs).toContain("! video large.webm: file exceeds 6 MiB");
	expect(logs).toContain("! video missing.webm: no such file");
	expect(logs.join("\n")).not.toContain("PRIVATE DESCRIPTION");
	expect(logs.join("\n")).not.toContain(worktree);
});

test("caps the card at four clips and preserves the exact bytes at the size limit", async () => {
	const { worktree, dir, collect } = fixture();
	for (let index = 0; index < 5; index++) {
		writeFileSync(
			join(worktree, "shots", `${index}.webm`),
			Buffer.concat([webm, Buffer.from([index])]),
		);
	}
	const source = join(worktree, "shots", "0.webm");
	truncateSync(source, MAX_PROOF_VIDEO_BYTES);
	const first = (await collect(["shots/0.webm", "shots/1.webm"]))!;
	const next = (await collect(["shots/2.webm", "shots/3.webm"], first))!;
	expect(next).toHaveLength(4);
	expect(next.slice(0, 2)).toEqual(first);
	expect(
		readFileSync(join(dir, first[0]!.name)).equals(readFileSync(source)),
	).toBe(true);
	expect(await collect(["shots/4.webm"], next)).toBeUndefined();
});

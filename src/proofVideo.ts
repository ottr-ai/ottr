import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { isSizeRefusal, readBelow, writeBelow } from "./confine.ts";
import type { ReportedVideoProof, VideoProof } from "./types.ts";

export const MAX_PROOF_VIDEO_BYTES = 6 * 1024 * 1024;
export const MAX_PROOF_VIDEOS_PER_CARD = 4;
const MAX_REPORTED_VIDEOS = 2;

function nonblank(value: unknown, max: number): value is string {
	return (
		typeof value === "string" && value.length <= max && value.trim() !== ""
	);
}

export function isReportedVideos(
	input: unknown,
): input is ReportedVideoProof[] {
	if (!Array.isArray(input) || input.length > MAX_REPORTED_VIDEOS) return false;
	for (const item of input) {
		if (
			!item ||
			typeof item !== "object" ||
			!nonblank(item.path, 512) ||
			!nonblank(item.description, 300)
		)
			return false;
	}
	return true;
}

export function videoProofMime(
	name: string,
): "video/mp4" | "video/webm" | null {
	if (!/^[a-f0-9]{64}$/.test(name.slice(0, 64))) return null;
	const ext = name.slice(64);
	return ext === ".mp4" ? "video/mp4" : ext === ".webm" ? "video/webm" : null;
}

export function isVideoProof(value: unknown): value is VideoProof {
	return (
		value !== null &&
		typeof value === "object" &&
		"name" in value &&
		typeof value.name === "string" &&
		videoProofMime(value.name) !== null &&
		"description" in value &&
		nonblank(value.description, 300)
	);
}

function videoExtension(path: string): ".mp4" | ".webm" | null {
	const lower = path.toLowerCase();
	if (lower.endsWith(".mp4")) return ".mp4";
	return lower.endsWith(".webm") ? ".webm" : null;
}

function matchesHeader(bytes: Buffer, ext: ".mp4" | ".webm"): boolean {
	return ext === ".mp4"
		? bytes.length >= 8 && bytes.readUInt32BE(4) === 0x66747970 // ftyp
		: bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3; // EBML
}

function reportedPathIsSafe(path: string): boolean {
	return (
		path.startsWith("shots/") &&
		!/[\\:\p{Cc}\p{Cf}]/u.test(path) &&
		!path
			.split("/")
			.some((part) => part === "" || part === "." || part === "..")
	);
}

type CollectionResult = { name: string } | { refusal: string };

function collectOne(
	{ worktree, anchor, dataRoot, dir }: CollectOptions,
	path: string,
	clips: readonly VideoProof[],
): CollectionResult {
	if (!reportedPathIsSafe(path))
		return { refusal: "use a relative path under shots/" };
	const ext = videoExtension(path);
	if (!ext) return { refusal: "use an MP4 or WebM file" };
	if (clips.length >= MAX_PROOF_VIDEOS_PER_CARD)
		return { refusal: "card video limit reached" };
	const bytes = readBelow(anchor, join(worktree, path), MAX_PROOF_VIDEO_BYTES);
	if (bytes === null) return { refusal: "no such file" };
	if (!matchesHeader(bytes, ext))
		return { refusal: "file header does not match the extension" };
	const hash = createHash("sha256").update(bytes).digest("hex");
	if (clips.some((clip) => clip.name.slice(0, 64) === hash))
		return { refusal: "duplicate of an existing video" };
	const name = `${hash}${ext}`;
	const dest = join(dir, name);
	try {
		writeBelow(dataRoot, dest, bytes, "exclusive");
	} catch (err) {
		// A prior settle can leave the file before it records the card reference.
		if (
			(err as NodeJS.ErrnoException).code !== "EEXIST" ||
			!readBelow(dataRoot, dest, MAX_PROOF_VIDEO_BYTES)?.equals(bytes)
		)
			throw err;
	}
	return { name };
}

type CollectOptions = {
	worktree: string;
	anchor: string;
	dataRoot: string;
	dir: string;
	existing: readonly VideoProof[];
	reported: readonly ReportedVideoProof[];
	log: (line: string) => void | Promise<void>;
};

export async function collectProofVideos(
	options: CollectOptions,
): Promise<VideoProof[] | undefined> {
	let updated: VideoProof[] | undefined;
	for (const [index, { path, description }] of options.reported.entries()) {
		let result: CollectionResult;
		try {
			result = collectOne(options, path, updated ?? options.existing);
		} catch (err) {
			result = {
				refusal: isSizeRefusal(err)
					? "file exceeds 6 MiB"
					: "could not read or store a regular file",
			};
		}
		if ("refusal" in result) {
			const leaf = basename(path);
			const label =
				reportedPathIsSafe(path) && /^[A-Za-z0-9._-]{1,80}$/.test(leaf)
					? leaf
					: `#${index + 1}`;
			await options.log(`! video ${label}: ${result.refusal}`);
			continue;
		}
		updated ??= [...options.existing];
		updated.push({ name: result.name, description });
	}
	return updated;
}

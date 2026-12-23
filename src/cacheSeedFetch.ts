// The seed command for the board's cache seed store (docs/specs/cache-seeds.md, Seed command):
// `bun src/cacheSeedFetch.ts maven --project <name> --dir <relative dir> [--root <dir>]
//  [--repo <url>]... [--checksum-repo <url>] <group:artifact:version>...`
// downloads each Maven jar into `<root>/<project>/xdg/<dir>/<artifact>-<version>.jar` and
// lands it only when its SHA-512 matches the checksum repository's `.sha512` answer.
// Output: one `seeded`, `present` or `failed` line per coordinate on stdout; usage errors on
// stderr. Exit 0 when every coordinate is present or seeded, 1 when one failed, 2 on a usage error.

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

import { cacheSeedRoot } from "./cacheSeeds.ts";
import { retryAfterMs } from "./githubRetry.ts";
import { assertProjectSegment } from "./turnUid.ts";

export const DEFAULT_REPOS = [
	"https://maven-central.storage-download.googleapis.com/maven2",
	"https://repo1.maven.org/maven2",
];
export const DEFAULT_CHECKSUM_REPO = "https://repo1.maven.org/maven2";
const REQUEST_TIMEOUT_MS = 600_000;
const USAGE =
	"usage: bun src/cacheSeedFetch.ts maven --project <name> --dir <relative dir> [--root <dir>] [--repo <url>]... [--checksum-repo <url>] <group:artifact:version>...";

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const GROUP = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const SHA512 = /^[0-9a-f]{128}$/i;

export type SeedOptions = {
	root: string;
	project: string;
	dir: string;
	repos: string[];
	checksumRepo: string;
	coords: string[];
};

/** One path segment of `--dir` or a coordinate part: safe characters, never `.` or `..`. */
function safeSegment(value: string): boolean {
	return SEGMENT.test(value) && value !== "." && value !== "..";
}

function assertDir(dir: string): void {
	const segments = dir.split("/");
	if (!segments.every(safeSegment))
		throw new Error(
			`--dir must be a relative path of [A-Za-z0-9._-] segments: ${JSON.stringify(dir)}`,
		);
	// omp's own cache is never seeded; seedMergeCache refuses a top-level xdg/omp too.
	if (segments[0] === "omp")
		throw new Error(`--dir must not start with omp: ${JSON.stringify(dir)}`);
}

/** The repository-relative jar path of `group:artifact:version`. */
function jarPath(coord: string): string {
	const [group = "", artifact = "", version = ""] = coord.split(":");
	return `${group.replaceAll(".", "/")}/${artifact}/${version}/${artifact}-${version}.jar`;
}

function assertCoord(coord: string): void {
	const [group = "", artifact = "", version = "", ...rest] = coord.split(":");
	if (
		rest.length > 0 ||
		!GROUP.test(group) ||
		!safeSegment(artifact) ||
		!safeSegment(version)
	)
		throw new Error(
			`bad coordinate ${JSON.stringify(coord)}: want group:artifact:version`,
		);
}

function repoUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`bad repository URL ${JSON.stringify(value)}`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new Error(
			`repository URL must be http or https: ${JSON.stringify(value)}`,
		);
	return value.replace(/\/+$/, "");
}

/** Parses the command line; any throw is a usage error. */
export function parseCli(argv: string[]): SeedOptions {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			project: { type: "string" },
			dir: { type: "string" },
			root: { type: "string" },
			repo: { type: "string", multiple: true },
			"checksum-repo": { type: "string" },
		},
	});
	const [kind, ...coords] = positionals;
	if (kind !== "maven") throw new Error("the first argument must be maven");
	if (values.project === undefined) throw new Error("--project is required");
	assertProjectSegment(values.project);
	if (values.dir === undefined) throw new Error("--dir is required");
	assertDir(values.dir);
	if (coords.length === 0)
		throw new Error("at least one group:artifact:version is required");
	for (const coord of coords) assertCoord(coord);
	return {
		root: values.root ?? cacheSeedRoot(),
		project: values.project,
		dir: values.dir,
		repos: (values.repo ?? DEFAULT_REPOS).map(repoUrl),
		checksumRepo: repoUrl(values["checksum-repo"] ?? DEFAULT_CHECKSUM_REPO),
		coords,
	};
}

/** The failure reason of a non-2xx answer; a 429 names its Retry-After time as an ISO time. */
function statusReason(repo: string, res: Response): string {
	if (res.status !== 429) return `${repo}: HTTP ${res.status}`;
	const header = res.headers.get("retry-after");
	const now = Date.now();
	const ms = header === null ? null : retryAfterMs(header, now);
	if (ms === null) return `${repo}: HTTP 429`;
	return `${repo}: HTTP 429, Retry-After ${new Date(now + ms).toISOString()}`;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The expected lowercase SHA-512 hex, or the failure reason. */
async function fetchChecksum(
	repo: string,
	path: string,
): Promise<{ hash: string } | { reason: string }> {
	try {
		const res = await fetch(`${repo}/${path}.sha512`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!res.ok) {
			await res.body?.cancel();
			return { reason: `checksum ${statusReason(repo, res)}` };
		}
		const token = (await res.text()).trim().split(/\s+/)[0] ?? "";
		if (!SHA512.test(token))
			return { reason: `checksum ${repo}: answer is not a SHA-512 hex digest` };
		return { hash: token.toLowerCase() };
	} catch (err) {
		return { reason: `checksum ${repo}: ${errorText(err)}` };
	}
}

/** The SHA-512 hex of a regular file at `path`; `null` when no regular file is there. */
async function fileSha512(path: string): Promise<string | null> {
	try {
		if (!lstatSync(path).isFile()) return null;
	} catch {
		return null;
	}
	const hasher = new Bun.CryptoHasher("sha512");
	for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

/** Creates `dir` and its missing parents with mode 0755, whatever the umask. */
function mkdirs(dir: string): void {
	const first = mkdirSync(dir, { recursive: true, mode: 0o755 });
	if (first === undefined) return;
	let current = first;
	chmodSync(current, 0o755);
	for (const segment of relative(first, dir)
		.split("/")
		.filter((s) => s !== "")) {
		current = join(current, segment);
		chmodSync(current, 0o755);
	}
}

/** Downloads one jar from `repo` and renames it onto `target` when its hash is `expected`. */
async function fetchJar(
	repo: string,
	path: string,
	expected: string,
	target: string,
): Promise<string | null> {
	const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		const res = await fetch(`${repo}/${path}`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!res.ok || res.body === null) {
			await res.body?.cancel();
			return statusReason(repo, res);
		}
		const hasher = new Bun.CryptoHasher("sha512");
		const handle = await open(tmp, "wx", 0o600);
		try {
			for await (const chunk of res.body) {
				hasher.update(chunk);
				for (let offset = 0; offset < chunk.length; )
					offset += (await handle.write(chunk, offset)).bytesWritten;
			}
		} finally {
			await handle.close();
		}
		if (hasher.digest("hex") !== expected) return `${repo}: sha512 mismatch`;
		chmodSync(tmp, 0o444);
		renameSync(tmp, target);
		return null;
	} catch (err) {
		return `${repo}: ${errorText(err)}`;
	} finally {
		rmSync(tmp, { force: true });
	}
}

async function seedOne(
	opts: SeedOptions,
	dir: string,
	coord: string,
): Promise<{ line: string; ok: boolean }> {
	const path = jarPath(coord);
	const target = join(dir, path.slice(path.lastIndexOf("/") + 1));
	const checksum = await fetchChecksum(opts.checksumRepo, path);
	if ("reason" in checksum)
		return { line: `failed ${coord}: ${checksum.reason}`, ok: false };
	if ((await fileSha512(target)) === checksum.hash)
		return { line: `present ${coord} -> ${target}`, ok: true };
	const reasons: string[] = [];
	for (const repo of opts.repos) {
		const reason = await fetchJar(repo, path, checksum.hash, target);
		if (reason === null)
			return {
				line: `seeded ${coord} -> ${target} (sha512 ${checksum.hash.slice(0, 12)})`,
				ok: true,
			};
		reasons.push(reason);
	}
	return { line: `failed ${coord}: ${reasons.join("; ")}`, ok: false };
}

/** Seeds every coordinate into the store; one line per coordinate, `ok` when none failed. */
export async function seedMaven(
	opts: SeedOptions,
): Promise<{ lines: string[]; ok: boolean }> {
	const dir = join(opts.root, opts.project, "xdg", ...opts.dir.split("/"));
	mkdirs(dir);
	const lines: string[] = [];
	let ok = true;
	for (const coord of opts.coords) {
		const result = await seedOne(opts, dir, coord);
		lines.push(result.line);
		ok &&= result.ok;
	}
	return { lines, ok };
}

/** Runs the command; returns the exit code. */
export async function main(argv: string[]): Promise<number> {
	let opts: SeedOptions;
	try {
		opts = parseCli(argv);
	} catch (err) {
		console.error(`cache-seed: ${errorText(err)}`);
		console.error(USAGE);
		return 2;
	}
	const { lines, ok } = await seedMaven(opts);
	for (const line of lines) console.log(line);
	return ok ? 0 : 1;
}

// Guarded so the Stryker coverage preload can import this module without running it (OTTR-973).
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

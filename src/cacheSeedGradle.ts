// The Gradle fill command for the board's cache seed store (docs/specs/cache-seeds.md, Gradle module
// store, Fill command): `bun src/cacheSeedFetch.ts gradle --project <name> --from <caches dir>
// [--root <dir>] [--checksum-repo <url>]...`. src/cacheSeedFetch.ts stays the entry point and
// dispatches here. The source is not trusted: the walk uses lstat only, an artifact lands only when
// its bytes match its `<sha1>` path segment and a checksum repository publishes the same SHA-1, and
// a metadata dir replaces the store's dir only when every entry passes.

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	constants,
	copyFileSync,
	lstatSync,
	readdirSync,
	renameSync,
	rmSync,
	type Stats,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { errorText, mkdirs, repoUrl, statusReason } from "./cacheSeedRepo.ts";
import {
	cacheSeedRoot,
	type GradleArtifact,
	gradleStoreEntry,
	safeSegment,
} from "./cacheSeeds.ts";
import { assertProjectSegment } from "./turnUid.ts";

export const DEFAULT_GRADLE_CHECKSUM_REPOS = [
	"https://repo1.maven.org/maven2",
	"https://dl.google.com/dl/android/maven2",
	"https://plugins.gradle.org/m2",
];
const REQUEST_TIMEOUT_MS = 60_000;
const SHA1 = /^[0-9a-f]{40}$/i;
const METADATA_DIR = /^metadata-2\.[0-9]+$/;

export type GradleSeedOptions = {
	root: string;
	project: string;
	/** The caches dir that holds `modules-2`, for example `$HOME/.gradle/caches`. */
	from: string;
	checksumRepos: string[];
};

/** Parses `gradle ...` (the first argument included); any throw is a usage error. */
export function parseGradleCli(argv: string[]): GradleSeedOptions {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			project: { type: "string" },
			from: { type: "string" },
			root: { type: "string" },
			"checksum-repo": { type: "string", multiple: true },
		},
	});
	const [kind, ...rest] = positionals;
	if (kind !== "gradle") throw new Error("the first argument must be gradle");
	if (rest.length > 0)
		throw new Error(`unexpected argument ${JSON.stringify(rest[0])}`);
	if (values.project === undefined) throw new Error("--project is required");
	assertProjectSegment(values.project);
	if (values.from === undefined || values.from === "")
		throw new Error("--from is required");
	return {
		root: values.root ?? cacheSeedRoot(),
		project: values.project,
		from: values.from,
		checksumRepos: (
			values["checksum-repo"] ?? DEFAULT_GRADLE_CHECKSUM_REPOS
		).map(repoUrl),
	};
}

type Entry = { path: string; rel: string; st: Stats };

/** Every entry below `dir` in name order, depth first; lstat only, so a link is never followed. */
function* walk(dir: string, rel: string): Generator<Entry> {
	for (const name of readdirSync(dir).sort()) {
		const path = join(dir, name);
		const entryRel = `${rel}/${name}`;
		const st = lstatSync(path);
		yield { path, rel: entryRel, st };
		if (st.isDirectory()) yield* walk(path, entryRel);
	}
}

/** Why a source entry that is not a directory is no regular file, or `null` when it is one. */
function notRegular(st: Stats): string | null {
	if (st.isSymbolicLink()) return "a symbolic link";
	return st.isFile() ? null : "not a regular file";
}

/** The lowercase SHA-1 hex of a regular file at `path`; `null` when no regular file is there. */
async function fileSha1(path: string): Promise<string | null> {
	try {
		if (!lstatSync(path).isFile()) return null;
	} catch {
		return null;
	}
	const hasher = new Bun.CryptoHasher("sha1");
	for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

/**
 * Asks one checksum repository for the artifact's `.sha1`. `null` when it publishes the same
 * SHA-1; else the reason, and `network` when the repository did not answer (an error or a 429).
 */
async function publishedSha1Mismatch(
	repo: string,
	a: GradleArtifact,
): Promise<{ reason: string; network: boolean } | null> {
	const url = `${repo}/${a.group.replaceAll(".", "/")}/${a.module}/${a.version}/${a.file}.sha1`;
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!res.ok) {
			await res.body?.cancel();
			return { reason: statusReason(repo, res), network: res.status === 429 };
		}
		const token = (await res.text()).trim().split(/\s+/)[0] ?? "";
		if (!SHA1.test(token))
			return {
				reason: `${repo}: answer is not a SHA-1 hex digest`,
				network: false,
			};
		if (token.toLowerCase() !== a.sha1)
			return { reason: `${repo}: sha1 mismatch`, network: false };
		return null;
	} catch (err) {
		return { reason: `${repo}: ${errorText(err)}`, network: true };
	}
}

type Outcome =
	| { status: "seeded" | "present" }
	| { status: "refused" | "failed"; reason: string };

/**
 * `store` is `<root>/<project>/gradle/modules-2`. `scratch` is the sibling
 * `<root>/<project>/gradle-fill` for temp files and staging dirs: the merge copy walks all of
 * `gradle/` and throws on each entry out of layout, so only verified files may appear there.
 */
type Dirs = { store: string; scratch: string };

/** Lands one source artifact at `<store>/<rel>` after both SHA-1 checks pass. */
async function seedArtifact(
	repos: string[],
	{ store, scratch }: Dirs,
	source: string,
	rel: string,
	a: GradleArtifact,
): Promise<Outcome> {
	const dir = join(store, ...rel.split("/").slice(0, -1));
	const target = join(dir, a.file);
	if ((await fileSha1(target)) === a.sha1) return { status: "present" };
	mkdirs(scratch);
	const tmp = join(scratch, `${randomBytes(6).toString("hex")}.tmp`);
	try {
		copyFileSync(source, tmp, constants.COPYFILE_EXCL);
		// The copy is hashed, not the source: the source can change between the hash and the copy.
		const actual = await fileSha1(tmp);
		if (actual !== a.sha1)
			return {
				status: "refused",
				reason: `source sha1 ${actual} does not match its path`,
			};
		const reasons: string[] = [];
		let network = true;
		for (const repo of repos) {
			const mismatch = await publishedSha1Mismatch(repo, a);
			if (mismatch === null) {
				chmodSync(tmp, 0o444);
				mkdirs(dir);
				renameSync(tmp, target);
				return { status: "seeded" };
			}
			reasons.push(mismatch.reason);
			network &&= mismatch.network;
		}
		return {
			status: network ? "failed" : "refused",
			reason: reasons.join("; "),
		};
	} finally {
		rmSync(tmp, { force: true });
	}
}

/** The outcome of one source file outside the metadata dirs; `null` for lock state. */
async function seedSourceFile(
	repos: string[],
	dirs: Dirs,
	{ path, rel, st }: Entry,
): Promise<Outcome | null> {
	const why = notRegular(st);
	if (why !== null) return { status: "refused", reason: why };
	const entry = gradleStoreEntry(rel);
	if (entry?.kind === "lock") return null;
	if (entry?.kind !== "artifact")
		return { status: "refused", reason: "out of the Gradle cache layout" };
	return seedArtifact(repos, dirs, path, rel, entry.artifact);
}

/**
 * Copies the source dir `metadata-2.<n>` into a staging dir and swaps it with the store's dir of
 * the same name. Returns the refusal lines; on a refusal the store keeps its old dir.
 */
function seedMetadata(
	source: string,
	{ store, scratch }: Dirs,
	name: string,
): string[] {
	const random = randomBytes(6).toString("hex");
	const staging = join(scratch, `${name}.${random}.staging`);
	const refused: string[] = [];
	mkdirs(staging);
	try {
		for (const { path, rel, st } of walk(source, name)) {
			const to = join(staging, ...rel.split("/").slice(1));
			if (st.isDirectory()) {
				// An empty dir has no file for gradleStoreEntry to reject its name with.
				if (safeSegment(rel.slice(rel.lastIndexOf("/") + 1))) mkdirs(to);
				else refused.push(`refused ${rel}: unsafe directory name`);
				continue;
			}
			const why = notRegular(st);
			if (why !== null) {
				refused.push(`refused ${rel}: ${why}`);
				continue;
			}
			const entry = gradleStoreEntry(rel);
			if (entry?.kind === "lock") continue;
			if (entry?.kind !== "metadata") {
				refused.push(`refused ${rel}: out of the Gradle cache layout`);
				continue;
			}
			copyFileSync(path, to, constants.COPYFILE_EXCL);
			chmodSync(to, 0o444);
		}
		if (refused.length > 0) return refused;
		const live = join(store, name);
		const old = join(scratch, `${name}.${random}.old`);
		try {
			renameSync(live, old);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		mkdirs(store);
		renameSync(staging, live);
		rmSync(old, { recursive: true, force: true });
		return [];
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/**
 * Fills `<root>/<project>/gradle/modules-2` from `<from>/modules-2`: one line per refused or
 * failed file, then the summary line. `ok` when nothing was refused or failed.
 */
export async function seedGradle(
	opts: GradleSeedOptions,
): Promise<{ lines: string[]; ok: boolean }> {
	const source = join(opts.from, "modules-2");
	if (!lstatSync(source).isDirectory())
		throw new Error(`gradle: not a directory: ${source}`);
	const project = join(opts.root, opts.project);
	const dirs = {
		store: join(project, "gradle", "modules-2"),
		scratch: join(project, "gradle-fill"),
	};
	const lines: string[] = [];
	const count = { seeded: 0, present: 0, refused: 0, failed: 0 };
	const metadataDirs: string[] = [];
	for (const name of readdirSync(source).sort()) {
		const path = join(source, name);
		const st = lstatSync(path);
		if (st.isDirectory() && METADATA_DIR.test(name)) {
			metadataDirs.push(name);
			continue;
		}
		const entries = st.isDirectory()
			? walk(path, name)
			: [{ path, rel: name, st }];
		for (const file of entries) {
			if (file.st.isDirectory()) continue;
			const outcome = await seedSourceFile(opts.checksumRepos, dirs, file);
			if (outcome === null) continue;
			count[outcome.status]++;
			if ("reason" in outcome)
				lines.push(`${outcome.status} ${file.rel}: ${outcome.reason}`);
		}
	}
	const swapped: string[] = [];
	for (const name of metadataDirs) {
		const refused = seedMetadata(join(source, name), dirs, name);
		count.refused += refused.length;
		lines.push(...refused);
		if (refused.length === 0) swapped.push(name);
	}
	lines.push(
		`gradle ${opts.project}: ${count.seeded} seeded, ${count.present} present, ${count.refused} refused, ${count.failed} failed; metadata ${swapped.length > 0 ? swapped.join(", ") : "none"}`,
	);
	return { lines, ok: count.refused === 0 && count.failed === 0 };
}

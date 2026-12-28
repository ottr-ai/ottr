import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import {
	extractProjectTree,
	isFullSha,
	PROJECT_TREE_DIR,
	projectTreePath,
	projectTreeRef,
	removeTree,
} from "./projectTree.ts";
import fc from "./test/properties.ts";

const root = mkdtempSync(join(tmpdir(), "project-tree-test-"));
const nonRoot = process.getuid?.() !== 0;

// Own cleanup, not removeTree: a broken removeTree must not leak the fixtures.
afterAll(() => {
	execFileSync("chmod", ["-R", "u+rwX", root]);
	rmSync(root, { recursive: true, force: true });
});

const gitArgs = [
	"-c",
	"user.name=t",
	"-c",
	"user.email=t@t",
	"-c",
	"commit.gpgsign=false",
];
const gitRaw = (cwd: string, ...args: string[]): Buffer =>
	execFileSync("git", [...gitArgs, ...args], {
		cwd,
		env: fixtureGitEnv(),
		maxBuffer: 64 * 1024 * 1024,
	});
const git = (cwd: string, ...args: string[]): string =>
	gitRaw(cwd, ...args)
		.toString()
		.trim();

let seq = 0;
const fresh = (name: string): string => join(root, `${name}-${seq++}`);

function newRepo(): string {
	const repo = fresh("repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	return repo;
}

function commitAll(repo: string, message: string): string {
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", message);
	return git(repo, "rev-parse", "HEAD");
}

/** Every entry below `dir`, relative and sorted; directories end with "/". */
function walk(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const rel = `${prefix}${ent.name}`;
		if (ent.isDirectory())
			out.push(`${rel}/`, ...walk(join(dir, ent.name), `${rel}/`));
		else out.push(rel);
	}
	return out.sort();
}

function errCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (err) {
		return (err as NodeJS.ErrnoException).code;
	}
	return undefined;
}

/** A repo with C1 (a.txt, d/b.txt, .gitignore) and C2 (a.txt changed, c.txt
 *  added), then an uncommitted edit, an untracked file and an ignored file. */
function coreRepo(): { repo: string; c1: string; c2: string } {
	const repo = newRepo();
	writeFileSync(join(repo, "a.txt"), "one\n");
	mkdirSync(join(repo, "d"));
	writeFileSync(join(repo, "d", "b.txt"), "bee\n");
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
	const c1 = commitAll(repo, "c1");
	writeFileSync(join(repo, "a.txt"), "two\n");
	writeFileSync(join(repo, "c.txt"), "see\n");
	const c2 = commitAll(repo, "c2");
	writeFileSync(join(repo, "a.txt"), "dirty\n");
	writeFileSync(join(repo, "untracked.txt"), "untracked\n");
	writeFileSync(join(repo, "ignored.txt"), "ignored\n");
	return { repo, c1, c2 };
}

describe("projectTreeRef", () => {
	test("an absent or empty ref means main", () => {
		expect(projectTreeRef(undefined)).toEqual({ ref: "main" });
		expect(projectTreeRef("")).toEqual({ ref: "main" });
		expect(projectTreeRef(null)).toEqual({ ref: "main" });
	});

	test("main and lowercase hex of 7 to 64 characters pass", () => {
		for (const ref of ["main", "abcdef1", "0".repeat(40), "f".repeat(64)])
			expect(projectTreeRef(ref)).toEqual({ ref });
	});

	test("revision expressions, options, uppercase, bad lengths and non-strings fail", () => {
		for (const ref of [
			"HEAD",
			"HEAD~1",
			"--output=x",
			"ABCDEF1",
			"abcdef",
			"a".repeat(65),
			"main~1",
			123,
			{},
			["main"],
		])
			expect(projectTreeRef(ref)).toHaveProperty("error");
	});

	test("property: an accepted ref is main or hex and never an option", async () => {
		const input = fc.oneof(
			fc.string(),
			fc.stringMatching(/^-?[0-9a-fA-F]{0,70}$/),
			fc.constantFrom("main", " main ", "-main", "--output=x"),
			fc.anything(),
		);
		await fc.assert(
			fc.property(input, (value) => {
				const r = projectTreeRef(value);
				if (!("ref" in r)) return;
				expect(r.ref === "main" || /^[0-9a-f]{7,64}$/.test(r.ref)).toBe(true);
				expect(r.ref.startsWith("-")).toBe(false);
			}),
		);
	});
});

test("isFullSha accepts only 40 or 64 lowercase hex characters", () => {
	expect(isFullSha("a".repeat(40))).toBe(true);
	expect(isFullSha("a".repeat(64))).toBe(true);
	for (const sha of ["a".repeat(7), "a".repeat(41), "A".repeat(40), "main"])
		expect(isFullSha(sha)).toBe(false);
});

test("projectTreePath stays one segment inside the snapshot dir for hostile names", () => {
	const tmp = "/scratch/run";
	const base = join(tmp, PROJECT_TREE_DIR);
	const sha = "a".repeat(40);
	for (const project of ["..", "a/b", "../../etc", ".", "", "a\\b", "ottr"]) {
		const p = resolve(projectTreePath(tmp, project, sha));
		expect(dirname(p)).toBe(base);
		expect(basename(p).endsWith(`-${sha}`)).toBe(true);
	}
});

describe("extractProjectTree", () => {
	test("the snapshot holds exactly the archived commit, read-only", () => {
		const { repo, c1 } = coreRepo();
		const tar = gitRaw(repo, "archive", "--format=tar", c1);
		const dest = projectTreePath(fresh("tmp"), "proj", c1);
		expect(extractProjectTree(tar, dest)).toEqual({ ok: true });

		const expected = git(repo, "ls-tree", "-r", "--name-only", c1)
			.split("\n")
			.sort();
		const entries = walk(dest);
		expect(entries.filter((e) => !e.endsWith("/"))).toEqual(expected);
		for (const f of expected)
			expect(readFileSync(join(dest, f), "utf8")).toBe(
				gitRaw(repo, "show", `${c1}:${f}`).toString("utf8"),
			);
		expect(existsSync(join(dest, "c.txt"))).toBe(false);
		expect(existsSync(join(dest, "untracked.txt"))).toBe(false);
		expect(existsSync(join(dest, "ignored.txt"))).toBe(false);
		expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("one\n");

		for (const e of ["", ...entries])
			expect({ e, w: statSync(join(dest, e)).mode & 0o222 }).toEqual({
				e,
				w: 0,
			});
		if (nonRoot) {
			expect(errCode(() => writeFileSync(join(dest, "a.txt"), "x"))).toBe(
				"EACCES",
			);
			expect(
				errCode(() => writeFileSync(join(dest, "d", "new.txt"), "x")),
			).toBe("EACCES");
			expect(errCode(() => rmSync(join(dest, "d", "b.txt")))).toBe("EACCES");
		}
	});

	test("removeTree removes a snapshot that plain rm cannot", () => {
		const { repo, c1 } = coreRepo();
		const dest = projectTreePath(fresh("tmp"), "proj", c1);
		expect(
			extractProjectTree(gitRaw(repo, "archive", "--format=tar", c1), dest),
		).toEqual({
			ok: true,
		});
		if (nonRoot)
			expect(
				errCode(() => rmSync(dest, { recursive: true, force: true })),
			).toBe("EACCES");
		expect(existsSync(dest)).toBe(true);
		removeTree(dest);
		expect(existsSync(dest)).toBe(false);
		expect(existsSync(dirname(dest))).toBe(true);
	});

	test("a second extraction to the same dest keeps the snapshot", () => {
		const { repo, c1 } = coreRepo();
		const tar = gitRaw(repo, "archive", "--format=tar", c1);
		const dest = projectTreePath(fresh("tmp"), "proj", c1);
		expect(extractProjectTree(tar, dest)).toEqual({ ok: true });
		const before = walk(dest);
		expect(extractProjectTree(tar, dest)).toEqual({ ok: true });
		expect(walk(dest)).toEqual(before);
		expect(readFileSync(join(dest, "d", "b.txt"), "utf8")).toBe("bee\n");
		expect(readdirSync(dirname(dest))).toEqual([basename(dest)]);
	});

	test("a corrupt tar fails and leaves neither dest nor a part dir", () => {
		const parent = join(fresh("tmp"), PROJECT_TREE_DIR);
		mkdirSync(parent, { recursive: true });
		const dest = join(parent, `proj-${"b".repeat(40)}`);
		const junk = Buffer.from("this is not a tar archive\n".repeat(200));
		const r = extractProjectTree(junk, dest);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
		expect(existsSync(dest)).toBe(false);
		expect(readdirSync(parent)).toEqual([]);
	});

	test("a symlink stays a symlink and its target keeps its write bit", () => {
		const outside = fresh("outside");
		mkdirSync(outside, { mode: 0o755 });
		writeFileSync(join(outside, "keep.txt"), "mine\n");
		const repo = newRepo();
		writeFileSync(join(repo, "x.txt"), "x\n");
		symlinkSync(outside, join(repo, "l"));
		const sha = commitAll(repo, "link");
		const dest = projectTreePath(fresh("tmp"), "proj", sha);
		expect(
			extractProjectTree(gitRaw(repo, "archive", "--format=tar", sha), dest),
		).toEqual({
			ok: true,
		});
		expect(lstatSync(join(dest, "l")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(dest, "l"))).toBe(outside);
		expect(statSync(outside).mode & 0o200).toBe(0o200);
		expect(statSync(join(outside, "keep.txt")).mode & 0o200).toBe(0o200);
		expect(statSync(join(dest, "x.txt")).mode & 0o222).toBe(0);
	});
});

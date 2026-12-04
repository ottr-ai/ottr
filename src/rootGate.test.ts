// Mechanics tests for the root test gate (docs/specs/root-only-test-gate.md):
// the red path, the child env boundary, the docs-only skip, and the install
// step, each against a tiny fixture worktree instead of a full install and
// suite. The uid-0 part of the contract (the server runs these children as
// uid 0) is proven where the gate really runs: the server process in the
// ottr-worker:local container, and scripts/root-gate-acceptance.ts on the host.

import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { runRootTestGate } from "./rootGate.ts";

/** Fixtures must supply their own git identity: a host that cannot infer one
 *  (the GitHub runner) would fail every fixture commit. */
const fixtureIdentity = {
	GIT_AUTHOR_NAME: "root-gate-fixture",
	GIT_AUTHOR_EMAIL: "root-gate-fixture@example.com",
	GIT_COMMITTER_NAME: "root-gate-fixture",
	GIT_COMMITTER_EMAIL: "root-gate-fixture@example.com",
};

const roots: string[] = [];

/** Restored after the env probe so sibling tests never see the decoys. */
let prevWorkerToken: string | undefined;
let prevWorkerUrls: string | undefined;

function freshRoot(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `ottr-rootgate-${prefix}-`));
	roots.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	const r = Bun.spawnSync(["git", ...args], {
		cwd,
		env: { ...fixtureGitEnv(), ...fixtureIdentity },
		stdout: "pipe",
		stderr: "pipe",
	});
	if (r.exitCode !== 0)
		throw new Error(
			`git ${args.join(" ")} exited ${r.exitCode}: ${r.stderr.toString()}`,
		);
	return r.stdout.toString().trim();
}

/** A committed two-commit fixture: base (a src file) and a card branch tip. */
function seedGitRepo(
	dir: string,
	referencedInSrc: boolean,
): {
	base: string;
	head: string;
} {
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
	git(dir, ["init"]);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", "base"]);
	const base = git(dir, ["rev-parse", "HEAD"]);
	git(dir, ["checkout", "-qb", "card"]);
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "docs", "x.md"), "# x\n");
	if (referencedInSrc)
		writeFileSync(
			join(dir, "src", "ref.ts"),
			'export const p = "docs/x.md";\n',
		);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", "docs"]);
	return { base, head: git(dir, ["rev-parse", "HEAD"]) };
}

/** A planted suite file: `fail` makes it fail for every uid, so a red result
 *  proves the gate really ran the suite in the fixture worktree. */
function plantTest(dir: string, name: string, fail: boolean): void {
	writeFileSync(
		join(dir, `${name}.test.ts`),
		[
			'import { expect, test } from "bun:test";',
			`test("planted ${name}", () => {`,
			`	expect(${fail ? "1" : "1"}).toBe(${fail ? "2" : "1"});`,
			"});",
			"",
		].join("\n"),
	);
}

describe("root test gate", () => {
	afterAll(() => {
		for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	});

	test("a planted failing suite turns the gate red", async () => {
		const dir = freshRoot("red");
		plantTest(dir, "fail", true);
		const r = await runRootTestGate(dir, {
			base: "",
			head: null,
			install: false,
			tmpBase: join(dir, "tmp"),
		});
		expect(r.ok).toBe(false);
		if (r.ok) throw new Error("the gate passed a planted failure");
		expect(r.reason).toBe("bun test exited 1");
		expect(r.output).toContain("planted fail");
		// The temp dir is removed before the result lands.
		expect(existsSync(r.tmpDir)).toBe(false);
	});

	test("the gate child env strips server credentials and pins TMPDIR", async () => {
		const dir = freshRoot("env");
		prevWorkerToken = process.env.OTTR_WORKER_TOKEN;
		prevWorkerUrls = process.env.OTTR_WORKER_URLS;
		process.env.OTTR_WORKER_TOKEN = "decoy-root-gate-token";
		process.env.OTTR_WORKER_URLS = "http://worker-a:8787";
		try {
			writeFileSync(
				join(dir, "probe.test.ts"),
				[
					'import { writeFileSync } from "node:fs";',
					'import { tmpdir } from "node:os";',
					'import { expect, test } from "bun:test";',
					'test("env probe", () => {',
					"	writeFileSync(",
					'		"env.json",',
					"		JSON.stringify({",
					"			tmpdir: tmpdir(),",
					"			token: process.env.OTTR_WORKER_TOKEN ?? null,",
					"			urls: process.env.OTTR_WORKER_URLS ?? null,",
					"			project: process.env.OTTR_PROJECT ?? null,",
					"		}),",
					"	);",
					"	expect(true).toBe(true);",
					"});",
					"",
				].join("\n"),
			);
			const tmpBase = join(dir, "tmp");
			const r = await runRootTestGate(dir, {
				base: "",
				head: null,
				install: false,
				tmpBase,
			});
			expect(r.ok).toBe(true);
			const probe = JSON.parse(
				await Bun.file(join(dir, "env.json")).text(),
			) as {
				tmpdir: string;
				token: string | null;
				urls: string | null;
				project: string | null;
			};
			// TMPDIR is the gate's fresh dir under the requested base.
			expect(probe.tmpdir.startsWith(`${tmpBase}/`)).toBe(true);
			// No server credential or board coordinate rode along.
			expect(probe.token).toBeNull();
			expect(probe.urls).toBeNull();
			expect(probe.project).toBeNull();
		} finally {
			if (prevWorkerToken === undefined) delete process.env.OTTR_WORKER_TOKEN;
			else process.env.OTTR_WORKER_TOKEN = prevWorkerToken;
			if (prevWorkerUrls === undefined) delete process.env.OTTR_WORKER_URLS;
			else process.env.OTTR_WORKER_URLS = prevWorkerUrls;
		}
	});

	test("a docs-only merged diff skips the gate", async () => {
		const dir = freshRoot("docs");
		const { base, head } = seedGitRepo(dir, false);
		// A failing plant: if the gate ran the suite anyway, this would go red.
		plantTest(dir, "fail", true);
		const r = await runRootTestGate(dir, {
			base,
			head,
			install: false,
			tmpBase: join(dir, "tmp"),
		});
		expect(r.ok).toBe(true);
		if (!r.ok) throw new Error("a docs-only diff ran the gate");
		expect(r.skipped).toBe("docs-only");
	});

	test("a src reference sends the docs-only diff through the gate", async () => {
		const dir = freshRoot("ref");
		const { base, head } = seedGitRepo(dir, true);
		plantTest(dir, "fail", true);
		const r = await runRootTestGate(dir, {
			base,
			head,
			install: false,
			tmpBase: join(dir, "tmp"),
		});
		expect(r.ok).toBe(false);
		if (r.ok) throw new Error("a referenced doc skipped the gate");
		expect(r.reason).toBe("bun test exited 1");
	});

	test("the install step runs and its failure is recorded", async () => {
		const dir = freshRoot("install");
		// No package.json and no lockfile: --frozen-lockfile refuses.
		const r = await runRootTestGate(dir, {
			base: "",
			head: null,
			tmpBase: join(dir, "tmp"),
		});
		expect(r.ok).toBe(false);
		if (r.ok) throw new Error("the install step did not run");
		expect(r.reason).toBe("bun install exited 1");
	});
});

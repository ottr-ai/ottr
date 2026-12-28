import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { probeTurnHome } from "./turnHomeProbe.ts";
import type { TurnIdentity } from "./turnUid.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	roots.length = 0;
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "ottr-home-probe-"));
	roots.push(root);
	const home = join(root, "home");
	const cwd = join(root, "repo");
	const agent = join(home, ".omp", "agent");
	const blobs = join(agent, "blobs");
	mkdirSync(blobs, { recursive: true });
	mkdirSync(cwd);
	// An allowlist excludes all ambient Git routing, config, and identity overrides.
	const env: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		LC_ALL: "C",
	};
	const ids: TurnIdentity = {
		uid: process.getuid?.() ?? 0,
		gid: process.getgid?.() ?? 0,
	};
	// Fixture setup never calls production helpers, including the probe's Git path.
	function git(...args: string[]) {
		const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		return result;
	}
	git("init", "--quiet");
	git("config", "--local", "user.name", "Probe Fixture");
	git("config", "--local", "user.email", "probe@example.invalid");
	return { root, home, cwd, agent, blobs, env, ids, git };
}

function expectFault(
	lines: string[],
	check: string,
	path: string,
	errno: string,
) {
	expect(lines).toHaveLength(1);
	const line = lines[0]!;
	expect(line).toContain(check);
	expect(line).toContain(JSON.stringify(path));
	expect(line).toContain(errno);
	expect(line).not.toMatch(/[\r\n]/);
	expect(line).not.toContain("Probe Fixture");
	expect(line).not.toContain("probe@example.invalid");
}

// Fault fixtures use ENOTDIR and a dangling symlink so they remain valid under root.
function breakBlobs(blobs: string) {
	rmSync(blobs, { recursive: true });
	writeFileSync(blobs, "not a directory");
}

function danglingIgnore(f: {
	home: string;
	root: string;
	git: (...args: string[]) => unknown;
}) {
	const path = join(f.home, "ignore");
	symlinkSync(join(f.root, "absent-ignore-target"), path);
	f.git("config", "--local", "core.excludesFile", path);
	return path;
}

describe("probeTurnHome", () => {
	test("a healthy home leaves no probe file and preserves existing blobs", () => {
		const f = fixture();
		const retained = join(f.blobs, "retained");
		writeFileSync(retained, "existing blob");
		const before = readdirSync(f.root, { recursive: true }).sort();

		expect(probeTurnHome(f.cwd, f.env, f.ids)).toEqual([]);
		expect(readdirSync(f.blobs)).toEqual(["retained"]);
		expect(readFileSync(retained, "utf8")).toBe("existing blob");
		expect(readdirSync(f.root, { recursive: true }).sort()).toEqual(before);
	});

	test("a blobs non-directory reports its exact path and ENOTDIR", () => {
		const f = fixture();
		breakBlobs(f.blobs);

		expectFault(
			probeTurnHome(f.cwd, f.env, f.ids),
			"blobs",
			f.blobs,
			"ENOTDIR",
		);
		expect(readFileSync(f.blobs, "utf8")).toBe("not a directory");
	});

	test("a dangling configured ignore reports its exact path and ENOENT", () => {
		const f = fixture();
		const path = danglingIgnore(f);

		expectFault(
			probeTurnHome(f.cwd, f.env, f.ids),
			"git-ignore",
			path,
			"ENOENT",
		);
		expect(readdirSync(f.blobs)).toEqual([]);
	});

	test("an empty higher-priority ignore setting disables an earlier missing path", () => {
		const f = fixture();
		danglingIgnore(f);
		f.env.GIT_CONFIG_COUNT = "1";
		f.env.GIT_CONFIG_KEY_0 = "core.excludesFile";
		f.env.GIT_CONFIG_VALUE_0 = "";

		expect(probeTurnHome(f.cwd, f.env, f.ids)).toEqual([]);
		expect(readdirSync(f.blobs)).toEqual([]);
	});

	test("both filesystem faults appear in one result", () => {
		const f = fixture();
		const path = danglingIgnore(f);
		breakBlobs(f.blobs);

		const lines = probeTurnHome(f.cwd, f.env, f.ids);
		expect(lines).toHaveLength(2);
		expectFault(
			lines.filter((line) => line.includes("blobs")),
			"blobs",
			f.blobs,
			"ENOTDIR",
		);
		expectFault(
			lines.filter((line) => line.includes("git-ignore")),
			"git-ignore",
			path,
			"ENOENT",
		);
	});

	test("the configured agent directory overrides the default blobs path", () => {
		const f = fixture();
		breakBlobs(f.blobs);
		const agent = join(f.root, "custom agent");
		const blobs = join(agent, "blobs");
		mkdirSync(blobs, { recursive: true });
		f.env.PI_CODING_AGENT_DIR = agent;

		expect(probeTurnHome(f.cwd, f.env, f.ids)).toEqual([]);
		expect(readdirSync(blobs)).toEqual([]);
		expect(readFileSync(f.blobs, "utf8")).toBe("not a directory");
	});

	for (const kind of ["relative", "home-relative"] as const) {
		test(`${kind} ignore paths use the final cwd and HOME`, () => {
			const f = fixture();
			const base = kind === "relative" ? f.cwd : f.home;
			const path = join(base, "ignore file");
			writeFileSync(path, "ignored\n");
			f.git(
				"config",
				"--local",
				"core.excludesFile",
				kind === "relative" ? "ignore file" : "~/ignore file",
			);

			expect(probeTurnHome(f.cwd, f.env, f.ids)).toEqual([]);
			unlinkSync(path);
			expectFault(
				probeTurnHome(f.cwd, f.env, f.ids),
				"git-ignore",
				path,
				"ENOENT",
			);
			expect(readdirSync(f.blobs)).toEqual([]);
		});
	}

	test("an invalid config path fails when Git silently ignores it", () => {
		const f = fixture();
		const blocker = join(f.root, "config-parent");
		writeFileSync(blocker, "not a directory");
		const path = join(blocker, "config");
		f.env.GIT_CONFIG_GLOBAL = path;
		f.git("var", "GIT_AUTHOR_IDENT");

		expectFault(
			probeTurnHome(f.cwd, f.env, f.ids),
			"git-config",
			path,
			"ENOTDIR",
		);
		expect(readdirSync(f.blobs)).toEqual([]);
	});

	test("missing Git identity refuses the probe without identity output", () => {
		const f = fixture();
		f.git("config", "--local", "--unset", "user.name");
		f.git("config", "--local", "--unset", "user.email");
		f.git("config", "--local", "user.useConfigOnly", "true");

		const lines = probeTurnHome(f.cwd, f.env, f.ids);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("git");
		expect(lines[0]).toMatch(/exit.*128/);
		expect(lines[0]).not.toContain("Probe Fixture");
		expect(lines[0]).not.toContain("probe@example.invalid");
		expect(readdirSync(f.blobs)).toEqual([]);
	});

	test("pathname round trips through real Git preserve reads and quoted faults", async () => {
		const f = fixture();
		const names = fc
			.array(
				fc.constantFrom(
					"a",
					"Z",
					"0",
					" ",
					"-",
					"_",
					"=",
					'"',
					"'",
					"\\",
					"\t",
					"\n",
					"é",
				),
				{ minLength: 1, maxLength: 24 },
			)
			.map((characters) => `ignore-${characters.join("")}`);
		await fc.assert(
			fc.property(names, (name) => {
				const path = join(f.home, name);
				writeFileSync(path, "ignored\n");
				f.git("config", "--local", "core.excludesFile", path);
				expect(probeTurnHome(f.cwd, f.env, f.ids)).toEqual([]);
				unlinkSync(path);
				expectFault(
					probeTurnHome(f.cwd, f.env, f.ids),
					"git-ignore",
					path,
					"ENOENT",
				);
				expect(readdirSync(f.blobs)).toEqual([]);
			}),
			{
				seed: 1376,
				numRuns: 100,
				examples: [['ignore-quote"=\nnext-line\\é']],
			},
		);
	}, 30000); // 100 runs at 3 process spawns each (2 probeTurnHome calls plus git config) measured 14.9 s at load 16; twice the measured time, above the 5 s default.
});

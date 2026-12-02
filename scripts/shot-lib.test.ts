import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromeLaunchArgs } from "./shot-lib.ts";

const chromePath = "/usr/local/bin/google-chrome";
const userDir = "/tmp/ottr-cd";
const window = { width: 1440, height: 900 };

describe("chromeLaunchArgs", () => {
	test("the first attempt on a non-root user keeps the Chrome sandbox on", () => {
		// The safeguard regression under test: the sandbox flag is not a default —
		// only root, or a host that refused the sandboxed attempt, carries it.
		const argv = chromeLaunchArgs(chromePath, userDir, window, {
			uid: 1000,
			sandboxFallback: false,
		});
		expect(argv).not.toContain("--no-sandbox");
	});

	test("the fallback attempt after a sandbox refusal runs with --no-sandbox", () => {
		const argv = chromeLaunchArgs(chromePath, userDir, window, {
			uid: 1000,
			sandboxFallback: true,
		});
		expect(argv).toContain("--no-sandbox");
	});

	test("root always carries --no-sandbox, chrome refuses its sandbox as root", () => {
		const argv = chromeLaunchArgs(chromePath, userDir, window, {
			uid: 0,
			sandboxFallback: false,
		});
		expect(argv).toContain("--no-sandbox");
	});

	test("every attempt is a real headless shot pinned to its own profile", () => {
		for (const sandboxFallback of [false, true]) {
			const argv = chromeLaunchArgs(chromePath, userDir, window, {
				uid: 1000,
				sandboxFallback,
			});
			expect(argv[0]).toBe(chromePath);
			expect(argv).toContain("--headless=new");
			expect(argv).toContain("--remote-debugging-port=0");
			expect(argv).toContain(`--user-data-dir=${userDir}`);
			expect(argv).toContain("--window-size=1440,900");
		}
	});

	test("every chrome launch in the shot tooling gates --no-sandbox through chromeLaunchArgs", () => {
		// The safeguard regression under test: card-shot.ts and readme-screenshot.ts
		// both carried an unconditional --no-sandbox at some point, so the literal is
		// allowed only inside shot-lib's gated factory; every script launches through
		// chromeLaunchArgs and carries none of its own.
		const scripts = ["card-shot.ts", "readme-screenshot.ts", "sweep-shot.ts"];
		for (const name of scripts) {
			const src = readFileSync(join(import.meta.dir, name), "utf8");
			expect(src.includes('"--no-sandbox"')).toBe(false);
			expect(src.includes("chromeLaunchArgs(")).toBe(true);
		}
		const lib = readFileSync(join(import.meta.dir, "shot-lib.ts"), "utf8");
		expect(lib).toContain('noSandbox ? ["--no-sandbox"]');
	});
});

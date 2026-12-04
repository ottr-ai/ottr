import { describe, expect, test } from "bun:test";
import { parseGateArgs } from "./root-gate-acceptance.ts";

describe("root gate acceptance argument parsing", () => {
	test("every documented invocation parses without an unknown-argument error", () => {
		// The regression: the unknown-argument check ran before the flags were
		// consumed, so each of these died with "unknown arguments: --plant ...".
		for (const argv of [
			[],
			["--plant"],
			["--plant", "--repo", "C:/workspace/ottr", "--branch", "ott/ottr-1420"],
			["--image", "ottr-worker:local", "--build"],
			["--repo", "/tmp/repo"],
		]) {
			const parsed = parseGateArgs(argv);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) throw new Error(`"${argv.join(" ")}" was rejected`);
		}
	});

	test("flags are consumed and defaults apply", () => {
		const parsed = parseGateArgs([
			"--plant",
			"--build",
			"--image",
			"other:image",
			"--repo",
			"/some/repo",
			"--branch",
			"ott/x",
		]);
		expect(parsed).toEqual({
			ok: true,
			plant: true,
			build: true,
			image: "other:image",
			repo: expect.any(String),
			branch: "ott/x",
		});
		const plain = parseGateArgs([]);
		if (!plain.ok) throw new Error("the bare invocation was rejected");
		expect(plain.plant).toBe(false);
		expect(plain.image).toBe("ottr-worker:local");
		expect(plain.branch).toBeNull();
	});

	test("unknown arguments still fail, after parsing", () => {
		const parsed = parseGateArgs(["--plant", "--turbo"]);
		expect(parsed.ok).toBe(false);
		if (parsed.ok) throw new Error("an unknown argument was accepted");
		expect(parsed.error).toContain("--turbo");
	});
});

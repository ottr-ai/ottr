import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";

import { grepGate } from "../scripts/verify-image-age-gate.ts";

const root = join(import.meta.dir, "..");
const scriptPath = join(root, "scripts/verify-image-age-gate.ts");

const AGE_FLAG = "--minimum-release-age 604800";

const ompLine =
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Dockerfile ARG expansion, not a TS template
	'RUN bun install -g --ignore-scripts "@oh-my-pi/pi-coding-agent@${OMP_VERSION}" \\';
const gatedOmpLine =
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Dockerfile ARG expansion, not a TS template
	'RUN bun install -g --ignore-scripts --minimum-release-age 604800 "@oh-my-pi/pi-coding-agent@${OMP_VERSION}" \\';
const gatedLine =
	'RUN bun install -g --ignore-scripts --minimum-release-age 604800 "typescript@7.0.2" \\';
const otherLine =
	'RUN bun install -g --ignore-scripts "@toon-format/cli@4.4.0" \\';

function realDockerfile(): string {
	return readFileSync(join(root, "Dockerfile.worker"), "utf8");
}

describe("grepGate", () => {
	test("the real Dockerfile passes", () => {
		const result = grepGate(realDockerfile());
		expect(result.ok).toBe(true);
		expect(result.output).toContain("age-gate: ok");
		expect(result.output).not.toContain("waiver");
	});

	test("a bumped OMP_VERSION alone still passes", () => {
		const file = realDockerfile().replace(
			"ARG OMP_VERSION=19.8.14",
			"ARG OMP_VERSION=19.9.0",
		);
		expect(file).toContain("ARG OMP_VERSION=19.9.0");
		const result = grepGate(file);
		expect(result.ok).toBe(true);
		expect(result.output).toContain("age-gate: ok");
	});

	test("the gate passes with the clock at 2027-01-02 and a bumped pin", () => {
		try {
			setSystemTime(new Date("2027-01-02T12:00:00Z"));
			const file = realDockerfile().replace(
				"ARG OMP_VERSION=19.8.14",
				"ARG OMP_VERSION=19.9.0",
			);
			const result = grepGate(file);
			expect(result.ok).toBe(true);
			expect(result.output).toContain("age-gate: ok");
		} finally {
			setSystemTime();
		}
	});

	test("an unflagged install line fails with the count and the line", () => {
		const result = grepGate(`${gatedLine}\n${ompLine}\n`);
		expect(result.ok).toBe(false);
		expect(result.output).toContain(
			"FAIL: 1 of 2 'bun install -g' lines lack --minimum-release-age 604800",
		);
		expect(result.output).toContain(ompLine.trim());
	});

	test("a file with no install lines still fails", () => {
		const result = grepGate("FROM oven/bun:1.4.5\n");
		expect(result.ok).toBe(false);
		expect(result.output).toContain("FAIL: 0 of 0");
	});
});

describe("grepGate properties", () => {
	const candidate = fc.constantFrom(
		gatedLine,
		gatedOmpLine,
		otherLine,
		ompLine,
		"# a comment line",
		"ARG OMP_VERSION=19.9.0",
	);

	test("ok exactly when every install line carries the flag, and failures name each offender", async () => {
		const prop = fc.property(
			fc.array(candidate, { maxLength: 12 }),
			(lines) => {
				const result = grepGate(lines.join("\n"));
				const installLines = lines.filter((line) =>
					line.includes("bun install -g"),
				);
				const expectedOk =
					installLines.length > 0 &&
					installLines.every((line) => line.includes(AGE_FLAG));
				expect(result.ok).toBe(expectedOk);
				if (!expectedOk) {
					const offenders = installLines.filter(
						(line) => !line.includes(AGE_FLAG),
					);
					for (const line of offenders) {
						expect(result.output).toContain(line.trim());
					}
				}
			},
		);
		await fc.assert(prop, { seed: 42, numRuns: 200 });
	});
});

describe("verify-image-age-gate --grep", () => {
	test("every global install line carries the release-age flag", () => {
		const out = Bun.spawnSync([process.execPath, scriptPath, "--grep"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(out.exitCode).toBe(0);
		expect(out.stdout.toString()).toContain("age-gate: ok");
	});

	test("an ungated install line fails the gate", () => {
		const dir = mkdtempSync(join(tmpdir(), "age-gate-"));
		try {
			writeFileSync(
				join(dir, "Dockerfile.worker"),
				"RUN bun install -g typescript@7.0.2\n",
			);
			const out = Bun.spawnSync([process.execPath, scriptPath, "--grep"], {
				cwd: dir,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(out.exitCode).toBe(1);
			expect(out.stderr.toString()).toContain("FAIL");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the default mode exits 2 with the hint when docker is absent", () => {
		const out = Bun.spawnSync([process.execPath, scriptPath], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PATH: "/age-gate-no-docker" },
		});
		expect(out.exitCode).toBe(2);
		expect(out.stderr.toString()).toContain("no docker engine here");
	});
});

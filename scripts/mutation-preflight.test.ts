import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMeminfo } from "../src/systemStats.ts";
import fc from "../src/test/properties.ts";
import {
	checkMutationLock,
	minimumBytes,
	mutationLockPid,
} from "./mutation-preflight.ts";

const GIB = 1024 ** 3;
const script = join(import.meta.dir, "mutation-preflight.ts");
const helper = new URL("./stryker-load.mjs", import.meta.url).href;

function withRoot(run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "ottr-mutation-preflight-"));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function runPreflight(root: string, overrides: NodeJS.ProcessEnv = {}) {
	const env = { ...process.env };
	delete env.MUTATION_MIN_TMP_FREE_BYTES;
	delete env.MUTATION_MIN_MEM_AVAILABLE_BYTES;
	delete env.OTTR_TMP_ROOT;
	const child = spawnSync(process.execPath, [script], {
		cwd: join(import.meta.dir, ".."),
		env: { ...env, TMPDIR: root, TMP: root, TEMP: root, ...overrides },
		encoding: "utf8",
		timeout: 10_000,
	});
	expect(child.error).toBeUndefined();
	return child;
}

test("a healthy preflight reports three checks and creates no lock or sandbox", () => {
	withRoot((root) => {
		const child = runPreflight(root);
		expect(child.status).toBe(0);
		expect(child.stderr).toBe("");
		const lines = child.stdout.trim().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(
			/TMPDIR .* free: \d+ bytes \(minimum 2147483648 bytes\)/,
		);
		expect(lines[1]).toMatch(
			process.platform === "linux"
				? /MemAvailable: \d+ bytes \(minimum 4294967296 bytes\)/
				: /MemAvailable: skipped on /,
		);
		expect(lines[2]).toContain('ott-stryker.lock": absent');
		expect(readdirSync(root)).toEqual([]);
	});
});

for (const separateHostRoot of [false, true]) {
	const mode = separateHostRoot ? "OTTR_TMP_ROOT" : "TMPDIR";
	test(`a lock from an exited child is removed at the ${mode} root`, () => {
		withRoot((root) => {
			const host = separateHostRoot ? join(root, "host") : root;
			if (separateHostRoot) mkdirSync(host);
			const base = join(host, "ott-stryker");
			const lock = `${base}.lock`;
			// Copy the real acquisition file before the child's exit hook removes it.
			// Static imports cannot use the helper URL from the child's environment.
			const dead = spawnSync(
				process.execPath,
				[
					"-e",
					`import { readFileSync } from "node:fs";
const { acquireMutationLock } = await import(process.env.LOCK_HELPER);
acquireMutationLock(process.env.LOCK_BASE);
console.log(readFileSync(process.env.LOCK_BASE + ".lock", "utf8"));`,
				],
				{
					env: { ...process.env, LOCK_HELPER: helper, LOCK_BASE: base },
					encoding: "utf8",
					timeout: 10_000,
				},
			);
			expect(dead.error).toBeUndefined();
			expect(dead.status).toBe(0);
			expect(JSON.parse(dead.stdout)).toEqual({ pid: dead.pid });
			writeFileSync(lock, dead.stdout);
			const decoy = join(root, "ott-stryker.lock");
			const live = JSON.stringify({ pid: process.pid });
			if (separateHostRoot) writeFileSync(decoy, live);
			const child = runPreflight(
				root,
				separateHostRoot ? { OTTR_TMP_ROOT: host } : {},
			);
			expect(child.status).toBe(0);
			expect(child.stderr).toBe("");
			expect(child.stdout).toContain(`stale pid ${dead.pid}, removed`);
			expect(existsSync(lock)).toBe(false);
			if (separateHostRoot) expect(readFileSync(decoy, "utf8")).toBe(live);
		});
	});

	test(`a lock naming the live test process is kept at the ${mode} root`, () => {
		withRoot((root) => {
			const host = separateHostRoot ? join(root, "host") : root;
			if (separateHostRoot) mkdirSync(host);
			const lock = join(host, "ott-stryker.lock");
			const text = JSON.stringify({ pid: process.pid });
			writeFileSync(lock, text);
			const child = runPreflight(
				root,
				separateHostRoot ? { OTTR_TMP_ROOT: host } : {},
			);
			expect(child.status).toBe(1);
			expect(child.stderr).toContain(
				`live holder pid ${process.pid}, lock kept`,
			);
			expect(readFileSync(lock, "utf8")).toBe(text);
		});
	});
}

test("a disk minimum above the real filesystem size fails with the measured bytes", () => {
	withRoot((root) => {
		const stats = statfsSync(root);
		const total = stats.blocks * stats.frsize;
		const minimum = total + GIB;
		const child = runPreflight(root, {
			MUTATION_MIN_TMP_FREE_BYTES: String(minimum),
		});
		expect(child.status).toBe(1);
		const match = child.stderr.match(
			/free: (\d+) bytes \(minimum (\d+) bytes\): below minimum/,
		);
		expect(match).not.toBeNull();
		expect(Number(match![1])).toBeGreaterThan(0);
		expect(Number(match![1])).toBeLessThanOrEqual(total);
		expect(Number(match![2])).toBe(minimum);
		expect(child.stdout).toContain('ott-stryker.lock": absent');
	});
});

test.skipIf(process.platform !== "linux")(
	"a memory minimum above real MemAvailable fails with the measured bytes",
	() => {
		withRoot((root) => {
			const memory = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
			expect(memory.memAvailable).toBeGreaterThan(0);
			const minimum = memory.memTotal! + GIB;
			const child = runPreflight(root, {
				MUTATION_MIN_MEM_AVAILABLE_BYTES: String(minimum),
			});
			expect(child.status).toBe(1);
			const match = child.stderr.match(
				/MemAvailable: (\d+) bytes \(minimum (\d+) bytes\): below minimum/,
			);
			expect(match).not.toBeNull();
			expect(Number(match![1])).toBeGreaterThan(0);
			expect(Number(match![1])).toBeLessThanOrEqual(memory.memTotal!);
			expect(Number(match![2])).toBe(minimum);
			expect(child.stdout).toContain('ott-stryker.lock": absent');
		});
	},
);

test("threshold overrides cannot lower either minimum", () => {
	withRoot((root) => {
		const child = runPreflight(root, {
			MUTATION_MIN_TMP_FREE_BYTES: "1",
			MUTATION_MIN_MEM_AVAILABLE_BYTES: "1",
		});
		expect(child.status).toBe(1);
		expect(child.stderr).toContain("at least 2147483648 bytes");
		if (process.platform === "linux")
			expect(child.stderr).toContain("at least 4294967296 bytes");
	});
});

test.each([
	"",
	"{",
	"null",
	"{}",
	'{"pid":0}',
	'{"pid":-1}',
	'{"pid":"1"}',
	'{"pid":1.5}',
	'{"pid":2147483648}',
])("an invalid lock stays untouched: %s", (text) => {
	withRoot((root) => {
		const lock = join(root, "ott-stryker.lock");
		writeFileSync(lock, text);
		const child = runPreflight(root);
		expect(child.status).toBe(1);
		expect(child.stderr).toContain("stays untouched");
		expect(readFileSync(lock, "utf8")).toBe(text);
	});
});

test.each(["EPERM", "EACCES", "EINVAL"])(
	"a %s probe failure never removes the lock",
	(code) => {
		withRoot((root) => {
			const lock = join(root, "ott-stryker.lock");
			const text = JSON.stringify({ pid: process.pid });
			writeFileSync(lock, text);
			expect(() =>
				checkMutationLock(lock, () => {
					throw Object.assign(new Error(code), { code });
				}),
			).toThrow(code);
			expect(readFileSync(lock, "utf8")).toBe(text);
		});
	},
);

test.each(["identity", "contents"])(
	"a lock whose %s changes during the probe is kept",
	(change) => {
		withRoot((root) => {
			const lock = join(root, "ott-stryker.lock");
			const text = JSON.stringify({ pid: process.pid });
			writeFileSync(lock, text);
			const replacement = change === "identity" ? text : `${text}\n`;
			expect(() =>
				checkMutationLock(lock, () => {
					if (change === "identity") {
						const next = join(root, "replacement");
						writeFileSync(next, replacement);
						renameSync(next, lock);
					} else {
						writeFileSync(lock, replacement);
					}
					throw Object.assign(new Error("dead"), { code: "ESRCH" });
				}),
			).toThrow("lock changed");
			expect(readFileSync(lock, "utf8")).toBe(replacement);
		});
	},
);

test("property: only positive 32-bit integer JSON PIDs can reach the probe", async () => {
	await fc.assert(
		fc.property(
			fc.oneof(
				fc.jsonValue(),
				fc.record({ pid: fc.integer({ min: -2, max: 2_147_483_648 }) }),
			),
			(value) => {
				const pid =
					value !== null && typeof value === "object" && "pid" in value
						? value.pid
						: undefined;
				const text = JSON.stringify(value);
				if (
					typeof pid === "number" &&
					Number.isInteger(pid) &&
					pid > 0 &&
					pid <= 2_147_483_647
				)
					expect(mutationLockPid(text)).toBe(pid);
				else expect(() => mutationLockPid(text)).toThrow("positive 32-bit pid");
			},
		),
	);
});

test("property: a threshold accepts only safe decimal counts at or above its floor", async () => {
	await fc.assert(
		fc.property(
			fc.option(fc.oneof(fc.string(), fc.maxSafeInteger().map(String)), {
				nil: undefined,
			}),
			fc.constantFrom(2 * GIB, 4 * GIB),
			(value, floor) => {
				if (value === undefined) {
					expect(minimumBytes(value, floor)).toBe(floor);
					return;
				}
				const digits = [...value].every((char) => char >= "0" && char <= "9");
				const count = value.length > 0 && digits ? BigInt(value) : -1n;
				if (count >= BigInt(floor) && count <= BigInt(Number.MAX_SAFE_INTEGER))
					expect(minimumBytes(value, floor)).toBe(Number(count));
				else expect(() => minimumBytes(value, floor)).toThrow("minimum must");
			},
		),
		{
			examples: [
				["4294967296\n", 4 * GIB],
				["4294967296", 4 * GIB],
				["", 2 * GIB],
				["9007199254740992", 2 * GIB],
			],
		},
	);
});

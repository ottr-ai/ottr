import {
	lstatSync,
	readFileSync,
	type Stats,
	statfsSync,
	unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMeminfo } from "../src/systemStats.ts";

const GIB = 1024 ** 3;

export function minimumBytes(value: string | undefined, floor: number): number {
	if (value === undefined) return floor;
	const bytes = Number(value);
	if (
		value.length === 0 ||
		/\D/.test(value) ||
		!Number.isSafeInteger(bytes) ||
		bytes < floor
	)
		throw new Error(
			`minimum must be a decimal integer of at least ${floor} bytes`,
		);
	return bytes;
}

export function mutationLockPid(text: string): number {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("lock has invalid JSON and stays untouched");
	}
	const pid =
		value !== null && typeof value === "object" && "pid" in value
			? value.pid
			: undefined;
	if (
		typeof pid !== "number" ||
		!Number.isInteger(pid) ||
		pid <= 0 ||
		pid > 2_147_483_647
	)
		throw new Error("lock must name a positive 32-bit pid and stays untouched");
	return pid;
}

function requireHeadroom(bytes: number, minimum: number): string {
	const reading = `${bytes} bytes (minimum ${minimum} bytes)`;
	if (bytes < minimum) throw new Error(`${reading}: below minimum`);
	return reading;
}

export function checkMutationLock(
	path: string,
	probe: (pid: number) => unknown = (pid) => process.kill(pid, 0),
): string {
	let snapshot: Stats;
	try {
		snapshot = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return `${JSON.stringify(path)}: absent`;
	}
	if (!snapshot.isFile())
		throw new Error("lock is not a regular file, lock kept");
	const text = readFileSync(path, "utf8");
	const pid = mutationLockPid(text);
	try {
		probe(pid);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ESRCH")
			throw new Error(
				`holder pid ${pid}: ${code ?? "probe failed"}, lock kept`,
			);
		const current = lstatSync(path);
		if (
			current.dev !== snapshot.dev ||
			current.ino !== snapshot.ino ||
			readFileSync(path, "utf8") !== text
		)
			throw new Error(`lock changed after the probe of pid ${pid}, lock kept`);
		unlinkSync(path);
		return `${JSON.stringify(path)}: stale pid ${pid}, removed`;
	}
	throw new Error(`live holder pid ${pid}, lock kept`);
}

export function main(): number {
	const temp = tmpdir();
	const checks = [
		[
			`TMPDIR ${JSON.stringify(temp)} free`,
			() => {
				const stats = statfsSync(temp);
				return requireHeadroom(
					stats.bavail * stats.frsize,
					minimumBytes(process.env.MUTATION_MIN_TMP_FREE_BYTES, 2 * GIB),
				);
			},
		],
		[
			"MemAvailable",
			() => {
				if (process.platform !== "linux")
					return `skipped on ${process.platform}`;
				const bytes = parseMeminfo(
					readFileSync("/proc/meminfo", "utf8"),
				).memAvailable;
				if (bytes === null || !Number.isSafeInteger(bytes) || bytes < 0)
					throw new Error(
						"cannot read a valid MemAvailable from /proc/meminfo",
					);
				return requireHeadroom(
					bytes,
					minimumBytes(process.env.MUTATION_MIN_MEM_AVAILABLE_BYTES, 4 * GIB),
				);
			},
		],
		[
			"lock",
			() =>
				checkMutationLock(
					join(process.env.OTTR_TMP_ROOT ?? temp, "ott-stryker.lock"),
				),
		],
	] as const;
	let failed = false;
	for (const [name, check] of checks) {
		try {
			console.log(`mutation-preflight: ${name}: ${check()}`);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.error(
				`mutation-preflight: ${name}: ${reason.replace(/[\r\n]+/g, " ")}`,
			);
			failed = true;
		}
	}
	return failed ? 1 : 0;
}

if (import.meta.main) process.exit(main());

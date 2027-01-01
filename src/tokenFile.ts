import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * The entries of a server-only file that maps token digests to their grants
 * (src/vmTokens.ts, src/runTokens.ts). `what` names the tokens in a warning. A file
 * that is missing, unreadable or no JSON object reads as empty: the turns it named get
 * a 401, instead of the board failing to boot.
 */
export function readTokenFile(file: string, what: string): [string, unknown][] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT")
			console.warn(`! ${what} file unreadable (${file}): ${String(err)}`);
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// A torn file cannot happen (atomic rename); this one is corrupt.
		console.warn(`! ${what} file is not JSON (${file}); starting empty`);
		return [];
	}
	return typeof parsed === "object" && parsed !== null
		? Object.entries(parsed)
		: [];
}

/**
 * Best effort, never throws: memory is authoritative for this process, and a failed write
 * only costs the tokens a board restart would keep. A throw here would fail a turn's settle.
 * Temp file + rename, so a crash mid-write never leaves a torn file; mode 0600 from create.
 */
export function writeTokenFile(
	file: string,
	what: string,
	entries: Iterable<readonly [string, unknown]>,
): void {
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), {
			mode: 0o600,
		});
		renameSync(tmp, file);
	} catch (err) {
		console.warn(`! ${what} file write failed (${file}): ${String(err)}`);
		try {
			rmSync(tmp, { force: true });
		} catch {
			// The folder is closed too. The next write has a name of its own.
		}
	}
}

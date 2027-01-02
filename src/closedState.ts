import { chmodSync, statSync } from "node:fs";
import { errmsg } from "./errmsg.ts";

/** Closes the board's own folders to every other user (docs/WORKERS.md "The data boundary"). A
 * merge turn runs beside the server as the user of its project. A new folder has the mode
 * 0755, and one that came from Windows 0777. Returns one line for each folder that stays open. */
export function closeStateDirs(
	dirs: readonly (string | undefined)[],
): string[] {
	// Windows has access lists instead of these modes.
	if (process.platform === "win32") return [];
	const open: string[] = [];
	for (const dir of dirs) {
		if (!dir) continue;
		try {
			if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT")
				open.push(`${dir}: ${errmsg(err)}`);
		}
	}
	return open;
}

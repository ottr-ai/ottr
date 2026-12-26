import { readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** The open fds of this process whose /proc/self/fd targets sit under root, one
 * readlink per entry. The fd-leak checks assert this list is empty instead of
 * comparing a whole-process `readdirSync("/proc/self/fd").length` across a call:
 * that count covers every fd of the bun process, so an unrelated fd that closes
 * between the two reads fails the check (OTTR-1575: expected 13, received 11 at
 * the root gate) and one that opens passes a real leak. An entry whose fd closes
 * between the readdir and the readlink is skipped, never a throw. */
export function fdsUnder(root: string): string[] {
	const found: string[] = [];
	for (const name of readdirSync("/proc/self/fd")) {
		let target: string;
		try {
			target = readlinkSync(join("/proc/self/fd", name));
		} catch {
			continue; // the fd closed between the readdir and the readlink
		}
		if (target === root || target.startsWith(`${root}/`)) found.push(target);
	}
	return found;
}

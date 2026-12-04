import { chmodSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

/** Cross-uid fixtures must not inherit a private ancestor from TMPDIR. 01777
 *  (world-writable WITH the sticky bit, like /tmp itself): the dropped second
 *  uid traverses, reads and creates here; a 0711 root hides directory
 *  listings from bun's module resolver and a 0700 root blocks every dropped
 *  child (both seen on the OTTR-1420 root-runner host runs), and a plain 0777
 *  without the sticky bit is rejected as untrusted by trustedMergeSource's
 *  ancestor walk. */
export function uidFixtureDir(prefix: string): string {
	const dir = mkdtempSync(join("/tmp", prefix));
	chmodSync(dir, 0o1777);
	return dir;
}

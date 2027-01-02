import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeStateDirs } from "./closedState.ts";

const root = mkdtempSync(join(tmpdir(), "ottr-closed-state-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")(
	"only the board's user can open its folders, and each folder that stays open is named",
	() => {
		const modes = { windows: 0o777, fresh: 0o755, group: 0o750, closed: 0o700 };
		const dirs = Object.entries(modes).map(([name, mode]) => {
			const dir = join(root, name);
			mkdirSync(dir);
			chmodSync(dir, mode);
			return dir;
		});
		const missing = join(root, "missing");
		writeFileSync(join(root, "file"), "");
		const broken = join(root, "file", "below");

		const open = closeStateDirs([...dirs, undefined, "", missing, broken]);

		for (const dir of dirs) expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(existsSync(missing)).toBe(false);
		expect(open).toHaveLength(1);
		expect(open[0]).toStartWith(`${broken}: `);
	},
);

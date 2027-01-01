import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { errmsg } from "./errmsg.ts";
import {
	assertProjectSegment,
	projectTurnUid,
	workspaceRoot,
} from "./turnUid.ts";

function setfacl(device: string, entries: string): void {
	const r = spawnSync("setfacl", ["-m", entries, device], { encoding: "utf8" });
	if (r.status !== 0) throw r.error ?? new Error(`setfacl: ${r.stderr.trim()}`);
}

/**
 * Lets only the turns of the projects in OTTR_GPU_PROJECTS open the graphics device of a
 * Windows host (docs/WORKERS.md, ADR 0018). Docker creates the device open for every uid
 * at each container start, so this runs before the worker accepts a turn. Returns the
 * log lines.
 */
export function limitGpuDevice(
	o: {
		device?: string;
		projects?: string;
		workspace?: string;
		grant?: (device: string, entries: string) => void;
	} = {},
): string[] {
	const device = o.device ?? "/dev/dxg";
	if (!existsSync(device)) return [];
	// Not caught: a worker that cannot close the device, for example without root, must
	// not accept a turn.
	chmodSync(device, 0o600);
	const notes: string[] = [];
	const uids = new Map<string, number>();
	const list = o.projects ?? process.env.OTTR_GPU_PROJECTS ?? "";
	for (const name of list.split(",").map((s) => s.trim())) {
		if (name === "") continue;
		try {
			assertProjectSegment(name);
			if (!existsSync(join(o.workspace ?? workspaceRoot(), name, ".git")))
				throw new Error("the workspace has no such project");
			uids.set(name, projectTurnUid(name).uid);
		} catch (err) {
			notes.push(
				`${device}: no access for ${JSON.stringify(name)}: ${errmsg(err)}`,
			);
		}
	}
	if (uids.size > 0) {
		const entries = [...uids.values()].map((uid) => `u:${uid}:rw`).join(",");
		try {
			(o.grant ?? setfacl)(device, entries);
		} catch (err) {
			// The mode is also the mask of the entries, so this closes the device again.
			chmodSync(device, 0o600);
			return [...notes, `${device}: closed for every project: ${errmsg(err)}`];
		}
	}
	return [
		...notes,
		`${device}: open for ${[...uids.keys()].join(", ") || "no project"}`,
	];
}

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { limitGpuDevice } from "./gpuDevice.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { projectTurnUid } from "./turnUid.ts";

const dir = uidFixtureDir("ottr-gpu-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const workspace = join(dir, "workspace");
for (const project of ["alpha", "beta"])
	mkdirSync(join(workspace, project, ".git"), { recursive: true });
mkdirSync(join(workspace, "scratch"));

const mode = (path: string): number => statSync(path).mode & 0o777;
const entry = (project: string): string =>
	`u:${projectTurnUid(project).uid}:rw`;

/** Runs the boot step on a file that is open for every uid, as Docker creates the
 *  device, and records each grant with the mode that the file had at that moment. */
let n = 0;
function boot(projects: string, grant?: (device: string) => void) {
	const device = join(dir, `dxg-${n++}`);
	writeFileSync(device, "");
	chmodSync(device, 0o666);
	const grants: [entries: string, mode: number][] = [];
	const notes = limitGpuDevice({
		device,
		projects,
		workspace,
		grant: (path, entries) => {
			grants.push([entries, mode(path)]);
			grant?.(path);
		},
	});
	return { device, grants, notes };
}

describe("limitGpuDevice", () => {
	test("each listed project gets one entry, on a device that is already closed", () => {
		const { device, grants, notes } = boot(" alpha ,beta,,alpha");
		expect(grants).toEqual([[`${entry("alpha")},${entry("beta")}`, 0o600]]);
		expect(notes).toEqual([`${device}: open for alpha, beta`]);
	});

	test("an empty list closes the device and gives no entry", () => {
		const { device, grants, notes } = boot("");
		expect(grants).toEqual([]);
		expect(mode(device)).toBe(0o600);
		expect(notes).toEqual([`${device}: open for no project`]);
	});

	test("an unknown or invalid name gets a log line and no entry", () => {
		const { grants, notes } = boot("gamma,../workspace/beta,scratch,alpha");
		expect(grants.map(([entries]) => entries)).toEqual([entry("alpha")]);
		expect(notes[0]).toContain('no access for "gamma"');
		expect(notes[1]).toContain('no access for "../workspace/beta"');
		expect(notes[2]).toContain('no access for "scratch"');
	});

	test("an error leaves the device closed, also when it had already opened", () => {
		const { device, notes } = boot("alpha", (path) => {
			chmodSync(path, 0o666);
			throw new Error("no such tool");
		});
		expect(mode(device)).toBe(0o600);
		expect(notes).toEqual([
			`${device}: closed for every project: no such tool`,
		]);
	});

	// Root could change the mode of this file, so only another user runs it.
	test.skipIf(process.getuid?.() === 0)(
		"a worker that cannot close the device does not start",
		() => {
			expect(() =>
				limitGpuDevice({ device: "/etc/passwd", projects: "", workspace }),
			).toThrow("EPERM");
		},
	);

	test("a container without the device logs nothing", () => {
		expect(limitGpuDevice({ device: join(dir, "absent") })).toEqual([]);
	});

	// The image of the commit has setfacl; an older worker image does not.
	const aclTest =
		process.getuid?.() === 0 && Bun.which("setfacl") ? test : test.skip;
	aclTest(
		"the real entry lets a turn of the listed project in and no other one [requires uid 0]",
		() => {
			const device = join(dir, "dxg-real");
			writeFileSync(device, "");
			chmodSync(device, 0o666);
			limitGpuDevice({ device, projects: "alpha", workspace });
			const open = (project: string) => {
				const uid = String(projectTurnUid(project).uid);
				return spawnSync(
					"setpriv",
					`--reuid ${uid} --regid ${uid} --clear-groups --no-new-privs`
						.split(" ")
						.concat("sh", "-c", `: <> ${device}`),
					{ encoding: "utf8" },
				);
			};
			expect(open("alpha")).toMatchObject({ status: 0, stderr: "" });
			expect(open("beta").stderr).toContain("Permission denied");
		},
	);
});

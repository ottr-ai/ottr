// Host acceptance of the graphics card access (OTTR-1696): docs/WORKERS.md, "The graphics
// card of a Windows host". Only Docker Desktop on Windows has /dev/dxg, so no work
// container can run this. It uses one throwaway container and changes nothing else.
// Usage: bun scripts/gpu-acceptance.ts [image]  (default: ottr-worker:local)
import { projectTurnUid } from "../src/turnUid.ts";

const image = process.argv[2] ?? "ottr-worker:local";
const LIMITED = "gpu: /dev/dxg: open for listed";
let failed = 0;

function docker(...args: string[]): { ok: boolean; out: string } {
	const r = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
	return { ok: r.exitCode === 0, out: `${r.stdout}${r.stderr}`.trim() };
}

function check(what: string, ok: boolean, out: string): void {
	if (!ok) failed++;
	console.log(ok ? `PASS ${what}` : `FAIL ${what}: ${out}`);
}

/** Opens the device like a turn of the project: its uid, no groups, no new privileges. */
function open(id: string, project: string): { ok: boolean; out: string } {
	const uid = String(projectTurnUid(project).uid);
	const drop = ["--reuid", uid, "--regid", uid, "--clear-groups"];
	const run = ["--no-new-privs", "sh", "-c", ": <> /dev/dxg"];
	return docker("exec", id, "setpriv", ...drop, ...run);
}

async function checkAccess(id: string, when: string, starts: number) {
	const health = "http://127.0.0.1:8787/healthz";
	const end = Date.now() + 60_000;
	let answers = false;
	while (!answers && Date.now() < end) {
		await Bun.sleep(200);
		answers = docker("exec", id, "curl", "-fs", health).ok;
	}
	const log = docker("logs", id).out;
	const limited = answers && log.split(LIMITED).length === starts + 1;
	check(`${when}: the worker answers and has limited the device`, limited, log);
	const mode = docker("exec", id, "stat", "-c", "%u:%g %a", "/dev/dxg").out;
	check(`${when}: root owns it, others get nothing`, mode === "0:0 660", mode);
	const listed = open(id, "listed");
	check(`${when}: a listed project opens it`, listed.ok, listed.out);
	const other = open(id, "other");
	const denied = !other.ok && other.out.includes("Permission denied");
	check(`${when}: another project gets "Permission denied"`, denied, other.out);
}

// The real worker, with a workspace of two empty projects.
const boot =
	"mkdir -p /workspace/listed/.git /workspace/other/.git && exec bun /app/src/worker.ts";
const started = docker(
	...["run", "-d", "--rm", "--network", "none", "--entrypoint", "sh"],
	...["--device", "/dev/dxg", "-v", "/usr/lib/wsl:/usr/lib/wsl:ro"],
	...["-e", "OTTR_GPU_PROJECTS=listed", "-e", "OTTR_WORKER_TOKEN=none"],
	...[image, "-c", boot],
);
check("the container starts", started.ok, started.out);
if (started.ok) {
	const id = started.out;
	try {
		await checkAccess(id, "first start", 1);
		docker("restart", "-t", "1", id);
		await checkAccess(id, "after a restart", 2);
	} finally {
		docker("rm", "-f", id);
	}
}
process.exit(failed === 0 ? 0 : 1);

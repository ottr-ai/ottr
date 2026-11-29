import { spawnSync } from "node:child_process";
import type { TurnIdentity } from "./turnUid.ts";

// Keep all home access in the uid child, not in the root worker.
const TURN_HOME_PROBE = String.raw`
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const faults = [];
const fault = (check, path, reason) => {
	const line = "turn-home: " + check + " " + JSON.stringify(path) + " " + reason;
	if (!faults.includes(line)) faults.push(line);
};
const errno = (error) => error.code || "filesystem error";
const home = process.env.HOME;
const blobs = resolve(process.env.PI_CODING_AGENT_DIR || join(home, ".omp/agent"), "blobs");
const temporary = join(blobs, ".turn-home-probe-" + randomUUID());
let created = false;
try {
	const fd = openSync(temporary, "wx", 0o600);
	created = true;
	closeSync(fd);
} catch (error) {
	fault("blobs", blobs, errno(error));
}
if (created) {
	try {
		unlinkSync(temporary);
	} catch (error) {
		fault("blobs", blobs, errno(error));
	}
}

// Git can silently ignore ENOTDIR on optional configuration paths.
const configPaths = process.env.GIT_CONFIG_GLOBAL !== undefined
	? [process.env.GIT_CONFIG_GLOBAL]
	: [join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "git/config"), join(home, ".gitconfig")];
if (!process.env.GIT_CONFIG_NOSYSTEM || /^(0|false|no|off)$/i.test(process.env.GIT_CONFIG_NOSYSTEM)) {
	configPaths.push(process.env.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig");
}
const checkConfig = (path, optional) => {
	path = resolve(path);
	try {
		readFileSync(path);
	} catch (error) {
		if (!optional || error.code !== "ENOENT") {
			fault("git-config", path, errno(error));
			return true;
		}
	}
	return false;
};
for (const path of configPaths) {
	if (path) checkConfig(path, true);
}

const git = spawnSync("git", ["var", "GIT_AUTHOR_IDENT"], {
	cwd: process.cwd(),
	env: {
		...process.env,
		LC_ALL: "C",
		GIT_TRACE2_EVENT: "1",
		GIT_TRACE2_CONFIG_PARAMS: "core.excludesFile",
	},
	encoding: "utf8",
	timeout: 10_000,
});
let excludes;
let warning = false;
const configWarning = (message) => {
	const match = /^(?:unable to access|unable to read config file|could not open config file) '([\s\S]+)': [^\n]*$/.exec(message);
	if (match) {
		if (!checkConfig(match[1], false)) warning = true;
	} else {
		warning = true;
	}
};
for (const line of (git.stderr || "").split("\n")) {
	if (!line) continue;
	if (!line.startsWith("{")) {
		configWarning(line.replace(/^(?:warning|error|fatal): /, ""));
		continue;
	}
	try {
		const event = JSON.parse(line);
		if (event.event === "def_param" && event.param === "core.excludesfile") {
			excludes = event.value;
		} else if (event.event === "error") {
			configWarning(event.msg || "");
		}
	} catch {
		fault("git-config", process.cwd(), "invalid trace");
	}
}
if (git.error) {
	fault("git", process.cwd(), errno(git.error));
} else if (git.status !== 0) {
	fault("git", process.cwd(), "exit " + git.status + (git.signal ? " signal " + git.signal : ""));
} else if (warning) {
	fault("git-config", process.cwd(), "warning (exit 0)");
}
if (excludes !== undefined && excludes !== "") {
	if (typeof excludes !== "string") {
		fault("git-ignore", process.cwd(), "invalid path");
	} else {
		const path = resolve(excludes.startsWith("~/") ? join(home, excludes.slice(2)) : excludes);
		try {
			readFileSync(path);
		} catch (error) {
			fault("git-ignore", path, errno(error));
		}
	}
}
process.stdout.write(JSON.stringify(faults));
`;

export function probeTurnHome(
	cwd: string,
	env: Record<string, string | undefined>,
	ids: TurnIdentity,
): string[] {
	const result = spawnSync(process.execPath, ["--eval", TURN_HOME_PROBE], {
		cwd,
		env,
		uid: ids.uid,
		gid: ids.gid,
		encoding: "utf8",
		timeout: 30_000,
	});
	const prefix = `turn-home: child ${JSON.stringify(process.execPath)}`;
	if (result.error)
		return [
			`${prefix} ${(result.error as NodeJS.ErrnoException).code || "startup error"}`,
		];
	if (result.status !== 0) {
		return [
			`${prefix} exit ${result.status}${result.signal ? ` signal ${result.signal}` : ""}`,
		];
	}
	try {
		const faults: unknown = JSON.parse(result.stdout);
		if (
			Array.isArray(faults) &&
			faults.every((line) => typeof line === "string")
		)
			return faults;
	} catch {
		// A missing result must refuse the start without exposing child output.
	}
	return [`${prefix} invalid result`];
}

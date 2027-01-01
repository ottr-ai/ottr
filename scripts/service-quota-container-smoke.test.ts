import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import fc from "../src/test/properties.ts";
import {
	ancestorProbe,
	assertQuotaIsolation,
	type QuotaContainerInspection,
} from "./service-quota-container-smoke.ts";

function isolated(): QuotaContainerInspection {
	return {
		Config: {
			Entrypoint: ["bun", "--no-env-file"],
			User: "65534:65534",
			Healthcheck: { Test: ["NONE"] },
		},
		HostConfig: {
			PidMode: "",
			NetworkMode: "bridge",
			Binds: null,
			Privileged: false,
			Init: false,
			ReadonlyRootfs: true,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges:true"],
			RestartPolicy: { Name: "no" },
			LogConfig: { Type: "none" },
			PortBindings: {},
		},
		Mounts: [],
		State: { Running: true },
	};
}

describe("quota container isolation", () => {
	test("standalone configuration excludes shared runtime inputs", () => {
		const config = Bun.YAML.parse(
			readFileSync(
				new URL("../docker-compose.quota.yml", import.meta.url),
				"utf8",
			),
		) as {
			services: Record<string, Record<string, unknown>>;
		};
		expect(Object.keys(config)).toEqual(["services"]);
		expect(Object.keys(config.services)).toEqual(["quota"]);
		const service = config.services.quota!;
		// An extra key can import mounts, namespaces, or shared environment through Compose.
		expect(Object.keys(service).sort()).toEqual(
			[
				"image",
				"entrypoint",
				"command",
				"working_dir",
				"user",
				"environment",
				"init",
				"healthcheck",
				"network_mode",
				"read_only",
				"cap_drop",
				"security_opt",
				"pids_limit",
				"mem_limit",
				"cpus",
				"restart",
				"logging",
			].sort(),
		);
		expect(service.environment).toEqual(["PIXELLAB_API_TOKEN"]);
		expect(service.command).toEqual(["/app/src/serviceQuotaReadOnce.ts"]);
		expect(service).toMatchObject({
			entrypoint: ["bun", "--no-env-file"],
			user: "65534:65534",
			init: false,
			healthcheck: { disable: true },
			network_mode: "bridge",
			read_only: true,
			cap_drop: ["ALL"],
			security_opt: ["no-new-privileges:true"],
			restart: "no",
			logging: { driver: "none" },
		});
	});

	test("arbitrary PID modes and healthcheck commands cannot relax isolation", async () => {
		await fc.assert(
			fc.property(fc.string({ maxLength: 80 }), (mode) => {
				const container = isolated();
				container.HostConfig.PidMode = mode;
				if (mode === "") assertQuotaIsolation(container);
				else expect(() => assertQuotaIsolation(container)).toThrow();
			}),
			{ examples: [[""], ["host"], ["container:server"]] },
		);
		await fc.assert(
			fc.property(
				fc.array(fc.string({ maxLength: 40 }), { maxLength: 5 }),
				(command) => {
					const container = isolated();
					container.Config.Healthcheck = { Test: command };
					if (command.length === 1 && command[0] === "NONE")
						assertQuotaIsolation(container);
					else expect(() => assertQuotaIsolation(container)).toThrow();
				},
			),
			{ examples: [[["NONE"]], [["CMD", "bun"]]] },
		);
	});

	test.each([
		[
			"shared PID namespace",
			(c: QuotaContainerInspection) => {
				c.HostConfig.PidMode = "container:server";
			},
		],
		[
			"host PID namespace",
			(c: QuotaContainerInspection) => {
				c.HostConfig.PidMode = "host";
			},
		],
		[
			"init ancestor",
			(c: QuotaContainerInspection) => {
				c.HostConfig.Init = true;
			},
		],
		[
			"healthcheck process",
			(c: QuotaContainerInspection) => {
				c.Config.Healthcheck = { Test: ["CMD", "bun", "-e", "1"] };
			},
		],
		[
			"shared mount",
			(c: QuotaContainerInspection) => {
				c.Mounts = [{ Destination: "/data" }];
			},
		],
		[
			"daemon socket",
			(c: QuotaContainerInspection) => {
				c.HostConfig.Binds = ["/var/run/docker.sock:/var/run/docker.sock"];
			},
		],
		[
			"privileged process",
			(c: QuotaContainerInspection) => {
				c.HostConfig.Privileged = true;
			},
		],
		[
			"server entrypoint",
			(c: QuotaContainerInspection) => {
				c.Config.Entrypoint = ["/ottr-entry.sh"];
			},
		],
		[
			"incomplete run",
			(c: QuotaContainerInspection) => {
				c.State.Running = false;
			},
		],
	] as const)("rejects %s", (_label, change) => {
		const container = isolated();
		change(container);
		expect(() => assertQuotaIsolation(container)).toThrow();
	});

	test.skipIf(process.platform !== "linux")(
		"ancestor and independently launched healthcheck retain a shared token despite board scrubbing",
		async () => {
			const module = new URL("../src/serviceQuotaSecrets.ts", import.meta.url)
				.href;
			const board = `
import { takeServiceQuotaCredential } from ${JSON.stringify(module)};
takeServiceQuotaCredential([{id:'pixellab-primary',adapterId:'pixellab-v2',label:'PixelLab',credentialEnv:'PIXELLAB_API_TOKEN'}]);
const task = Bun.spawn([process.execPath, '--no-env-file', '--eval', ${JSON.stringify(ancestorProbe)}],
 {env:{QUOTA_ANCESTOR_PID:process.argv[1], QUOTA_HEALTHCHECK_PID:process.argv[2]},stdout:'pipe',stderr:'pipe'});
console.log((await new Response(task.stdout).text()).trim());
process.exitCode = await task.exited;
`;
			const parent = `
const unsafe = Object.hasOwn(process.env, 'PIXELLAB_API_TOKEN');
const credential = process.env.PIXELLAB_API_TOKEN ?? crypto.randomUUID();
const health = Bun.spawn([process.execPath, '--no-env-file', '--eval', 'await Bun.stdin.text()'],
 {env:unsafe?{PIXELLAB_API_TOKEN:credential}:{},stdin:'pipe',stdout:'ignore',stderr:'ignore'});
try {
 const board = Bun.spawn([process.execPath, '--no-env-file', '--eval', ${JSON.stringify(board)}, String(process.pid), String(health.pid)],
 {env:{PIXELLAB_API_TOKEN:credential},stdout:'pipe',stderr:'pipe'});
 const output = await new Response(board.stdout).text();
 if(await board.exited !== 0) throw new Error('Board fixture failed');
 console.log(output.trim());
} finally { health.stdin.end(); await health.exited; }
`;
			for (const unsafe of [true, false]) {
				const child = Bun.spawn(
					[process.execPath, "--no-env-file", "--eval", parent],
					{
						env: unsafe ? { PIXELLAB_API_TOKEN: crypto.randomUUID() } : {},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, exit] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(stderr).toBe("");
				expect(exit).toBe(0);
				expect(JSON.parse(stdout)).toEqual({
					ancestor: unsafe,
					healthcheck: unsafe,
					child: false,
				});
			}
		},
	);
});

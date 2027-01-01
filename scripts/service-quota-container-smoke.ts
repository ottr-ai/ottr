import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface QuotaContainerInspection {
	Config: {
		Entrypoint: string[];
		User: string;
		Healthcheck?: { Test: string[] };
	};
	HostConfig: {
		PidMode: string;
		NetworkMode: string;
		Binds: string[] | null;
		Privileged: boolean;
		Init?: boolean;
		ReadonlyRootfs: boolean;
		CapDrop: string[];
		SecurityOpt: string[];
		RestartPolicy: { Name: string };
		LogConfig: { Type: string };
		PortBindings: Record<string, unknown> | null;
	};
	Mounts: unknown[];
	State: { Running: boolean };
}

/** Check the daemon's effective configuration, not only the Compose source. */
export function assertQuotaIsolation(
	container: QuotaContainerInspection,
): void {
	assert.deepEqual(container.Config.Entrypoint, ["bun", "--no-env-file"]);
	assert.equal(container.Config.User, "65534:65534");
	assert.deepEqual(container.Config.Healthcheck?.Test, ["NONE"]);
	const host = container.HostConfig;
	assert.equal(host.PidMode, "");
	assert.equal(host.NetworkMode, "bridge");
	assert.equal(host.Privileged, false);
	assert.equal(host.Init, false);
	assert.equal(host.ReadonlyRootfs, true);
	assert.deepEqual(host.Binds ?? [], []);
	assert.deepEqual(container.Mounts, []);
	assert.deepEqual(host.CapDrop, ["ALL"]);
	assert.deepEqual(host.SecurityOpt, ["no-new-privileges:true"]);
	assert.equal(host.RestartPolicy.Name, "no");
	assert.equal(host.LogConfig.Type, "none");
	assert.deepEqual(host.PortBindings ?? {}, {});
	assert.equal(container.State.Running, true);
}

// The clean task reads the actual init and healthcheck environments. It receives no token.
export const ancestorProbe = `
import { readFileSync } from "node:fs";
const present = (pid) => readFileSync('/proc/' + pid + '/environ').toString().split('\\0')
  .some(field => field.startsWith('PIXELLAB_API_TOKEN='));
const healthPid = process.env.QUOTA_HEALTHCHECK_PID ?? readFileSync('/tmp/quota-health-pid', 'utf8');
console.log(JSON.stringify({ ancestor: present(process.env.QUOTA_ANCESTOR_PID ?? 1), healthcheck: present(healthPid),
  child: present(process.pid) }));
`;

export async function quotaContainerSmoke(image: string): Promise<void> {
	const env = {
		...process.env,
		OTTR_QUOTA_IMAGE: image,
		PIXELLAB_API_TOKEN: crypto.randomUUID(),
	};
	const docker = async (args: string[]): Promise<string> => {
		const child = Bun.spawn(["docker", ...args], {
			env,
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(child.stdout).text();
		assert.equal(
			await child.exited,
			0,
			"Docker command failed; no raw output is reported",
		);
		return output.trim();
	};
	const compose = [
		"compose",
		"--env-file",
		"/dev/null",
		"--project-name",
		"ottr-quota-proof",
		"-f",
		fileURLToPath(new URL("../docker-compose.quota.yml", import.meta.url)),
	];
	const spec = readFileSync(
		new URL("../docs/specs/service-quotas.md", import.meta.url),
		"utf8",
	);
	const fixture = spec.match(
		/### Fixture and exact mapping[\s\S]*?```json\s*([\s\S]*?)```/,
	)?.[1];
	assert.ok(fixture, "Missing documented BalanceResponse fixture");
	const helper = `
import assert from 'node:assert/strict';
import { serviceQuotaReadOnce } from '/app/src/serviceQuotaReadOnce.ts';
assert.ok(process.env.PIXELLAB_API_TOKEN);
const token = process.env.PIXELLAB_API_TOKEN;
// Keep the startup value present during both sibling probes. Isolation must not depend on scrubbing.
await Bun.sleep(45000);
let requests = 0;
const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
  requests++;
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.get('authorization'), 'Bearer ' + token);
  return Response.json(${fixture});
}});
const transport = Object.assign((url, init) => {
  assert.equal(String(url), 'https://api.pixellab.ai/v2/balance');
  assert.equal(init.method, 'GET');
  return fetch(new URL('/v2/balance', listener.url), init);
}, { preconnect: fetch.preconnect });
const result = await serviceQuotaReadOnce({ fetch: transport });
assert.deepEqual(result, { httpOutcome: { status: 200, result: 'success' },
  schemaValidity: 'valid', metricKinds: ['balance', 'balance'] });
assert.equal(requests, 1);
await listener.stop();
`;
	const helperId = await docker([
		...compose,
		"run",
		"--no-deps",
		"--pull",
		"never",
		"-d",
		"quota",
		"--eval",
		helper,
	]);
	const inspect = async () => {
		const [container] = JSON.parse(await docker(["inspect", helperId]));
		assertQuotaIsolation(container);
	};
	await inspect();
	const health =
		"await Bun.write('/tmp/quota-health-pid', String(process.pid)); await Bun.sleep(3000)";
	const parent = `
import { existsSync } from 'node:fs';
for (let i = 0; i < 100 && !existsSync('/tmp/quota-health-pid'); i++) await Bun.sleep(50);
if (!existsSync('/tmp/quota-health-pid')) throw new Error('Healthcheck did not start');
const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', ${JSON.stringify(ancestorProbe)}],
  { env: {}, stdout: 'pipe', stderr: 'ignore' });
const output = await new Response(child.stdout).text();
if (await child.exited !== 0) throw new Error('Ancestor probe failed');
console.log(output.trim());
await Bun.sleep(3500);
`;
	for (const unsafe of [true, false]) {
		const id = await docker([
			"run",
			"-d",
			"--init",
			"--log-driver",
			"local",
			"--network",
			"none",
			"--health-cmd",
			`bun --no-env-file -e ${JSON.stringify(health)}`,
			"--health-interval",
			"1s",
			"--health-timeout",
			"10s",
			...(unsafe ? ["--env", "PIXELLAB_API_TOKEN"] : []),
			"--entrypoint",
			"bun",
			"--",
			image,
			"--no-env-file",
			"--eval",
			parent,
		]);
		assert.equal(await docker(["wait", id]), "0", "Ancestor fixture failed");
		const result = JSON.parse(await docker(["logs", id]));
		assert.deepEqual(result, {
			ancestor: unsafe,
			healthcheck: unsafe,
			child: false,
		});
		await inspect();
	}
	assert.equal(await docker(["wait", helperId]), "0", "Isolated reader failed");
	console.log(
		"PASS: unsafe ancestor and healthcheck control exposes the synthetic channel",
	);
	console.log(
		"PASS: isolated helper excludes the token from sibling ancestors and healthchecks",
	);
	console.log(
		"PASS: hardened helper completes one local-listener read with the safe summary",
	);
}

if (import.meta.main) {
	try {
		const image = process.env.OTTR_QUOTA_IMAGE;
		assert.ok(image, "OTTR_QUOTA_IMAGE is required");
		await quotaContainerSmoke(image);
	} catch {
		console.error(
			"FAIL: quota container acceptance is incomplete; no live read occurred",
		);
		process.exitCode = 1;
	}
}

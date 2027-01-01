import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServiceQuotaHttpReader } from "./serviceQuotaHttp.ts";
import { createPixellabQuotaAdapter } from "./serviceQuotaPixellab.ts";
import {
	SERVICE_QUOTA_CREDENTIAL_ENV,
	stripServiceQuotaCredential,
	takeServiceQuotaCredential,
} from "./serviceQuotaSecrets.ts";
import { createServiceQuotaCoordinator } from "./serviceQuotas.ts";
import fc from "./test/properties.ts";
import type { ServiceQuotaSourceConfig } from "./types.ts";

const source: ServiceQuotaSourceConfig = {
	id: "account",
	adapterId: "pixellab-v2",
	label: "PixelLab account",
	credentialEnv: SERVICE_QUOTA_CREDENTIAL_ENV,
};

const spec = readFileSync(
	new URL("../docs/specs/service-quotas.md", import.meta.url),
	"utf8",
);
const fixture = spec.match(
	/### Fixture and exact mapping[\s\S]*?```json\s*([\s\S]*?)```/,
)?.[1];
if (!fixture) throw new Error("Missing documented PixelLab JSON fixture");

function localProvider() {
	let requests = 0;
	const seen: { method: string; path: string; authorization: string | null }[] =
		[];
	const endpoint = "https://api.pixellab.ai/v2/balance";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests++;
			seen.push({
				method: request.method,
				path: new URL(request.url).pathname,
				authorization: request.headers.get("Authorization"),
			});
			return new Response(fixture, {
				headers: { "Content-Type": "application/json" },
			});
		},
	});
	const fetch: typeof globalThis.fetch = Object.assign(
		(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
			expect(input).toBe(endpoint);
			expect(init?.method).toBe("GET");
			expect(init?.body).toBeUndefined();
			expect(init?.redirect).toBe("manual");
			expect(new Headers(init?.headers).get("Accept")).toBe("application/json");
			return globalThis.fetch(new URL("/v2/balance", server.url), init);
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	return {
		adapter: createPixellabQuotaAdapter({ fetch }),
		listenerAdapter: {
			id: source.adapterId,
			createReader: ({ credential }: { credential: string }) =>
				createServiceQuotaHttpReader({
					endpoint: new URL("/v2/balance", server.url).href.replace(
						"http:",
						"https:",
					),
					credential,
					decode: () => [],
					fetch: Object.assign(
						(
							input: Parameters<typeof globalThis.fetch>[0],
							init?: RequestInit,
						) =>
							globalThis.fetch(String(input).replace(/^https:/, "http:"), init),
						{ preconnect: globalThis.fetch.preconnect },
					),
				}),
		},
		seen,
		get requests() {
			return requests;
		},
		close: () => server.stop(true),
	};
}

describe("service quota startup credential", () => {
	test("only the exact internal reference permits the startup snapshot", () => {
		const credential = randomUUID();
		const unrelated = randomUUID();
		const env: Record<string, string | undefined> = {
			[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
			UNRELATED: unrelated,
		};
		const resolve = takeServiceQuotaCredential([source], env);
		expect(resolve(SERVICE_QUOTA_CREDENTIAL_ENV)).toBe(credential);
		for (const reference of [
			"",
			"UNRELATED",
			"__proto__",
			SERVICE_QUOTA_CREDENTIAL_ENV.toLowerCase(),
		]) {
			expect(resolve(reference)).toBeUndefined();
		}
		expect(env).toEqual({ UNRELATED: unrelated });
		env[SERVICE_QUOTA_CREDENTIAL_ENV] = randomUUID();
		expect(resolve(SERVICE_QUOTA_CREDENTIAL_ENV)).toBe(credential);
		const rotated = env[SERVICE_QUOTA_CREDENTIAL_ENV];
		expect(
			takeServiceQuotaCredential([source], env)(SERVICE_QUOTA_CREDENTIAL_ENV),
		).toBe(rotated);
		expect(SERVICE_QUOTA_CREDENTIAL_ENV in env).toBe(false);
	});

	test("empty and unapproved sources neither read nor retain a credential", () => {
		for (const sources of [[], [{ ...source, credentialEnv: "UNRELATED" }]]) {
			const env: Record<string, string | undefined> = {
				UNRELATED: randomUUID(),
			};
			Object.defineProperty(env, SERVICE_QUOTA_CREDENTIAL_ENV, {
				configurable: true,
				get() {
					throw new Error("Unauthorized credential read");
				},
			});
			const resolve = takeServiceQuotaCredential(sources, env);
			expect(resolve(SERVICE_QUOTA_CREDENTIAL_ENV)).toBeUndefined();
			expect(resolve("UNRELATED")).toBeUndefined();
			expect(SERVICE_QUOTA_CREDENTIAL_ENV in env).toBe(false);
			env[SERVICE_QUOTA_CREDENTIAL_ENV] = randomUUID();
			expect(resolve(SERVICE_QUOTA_CREDENTIAL_ENV)).toBeUndefined();
		}
	});

	test("filter removes only the reserved name and is idempotent", async () => {
		await fc.assert(
			fc.property(
				fc.dictionary(fc.string(), fc.option(fc.string(), { nil: undefined })),
				fc.uuid(),
				(unrelated, credential) => {
					delete unrelated[SERVICE_QUOTA_CREDENTIAL_ENV];
					const env: Record<string, string | undefined> = {
						...unrelated,
						[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
					};
					stripServiceQuotaCredential(env);
					expect(env).toEqual(unrelated);
					stripServiceQuotaCredential(env);
					expect(env).toEqual(unrelated);
				},
			),
		);
	});

	test("capture grants only the exact authorized reference for arbitrary names", async () => {
		await fc.assert(
			fc.property(fc.string(), fc.uuid(), (reference, credential) => {
				const env: Record<string, string | undefined> = {
					[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
				};
				const resolve = takeServiceQuotaCredential(
					[{ ...source, credentialEnv: reference }],
					env,
				);
				expect(resolve(SERVICE_QUOTA_CREDENTIAL_ENV)).toBe(
					reference === SERVICE_QUOTA_CREDENTIAL_ENV ? credential : undefined,
				);
				expect(resolve(reference)).toBe(
					reference === SERVICE_QUOTA_CREDENTIAL_ENV ? credential : undefined,
				);
				expect(env).toEqual({});
			}),
		);
	});

	test("the captured resolver reaches the real PixelLab reader and rebind keeps the snapshot", async () => {
		const provider = localProvider();
		const credential = randomUUID();
		const replacement = randomUUID();
		const env: Record<string, string | undefined> = {
			[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
		};
		const resolveCredential = takeServiceQuotaCredential([source], env);
		let completed = Promise.withResolvers<void>();
		const coordinator = createServiceQuotaCoordinator({
			sources: [source],
			registry: new Map([[provider.adapter.id, provider.adapter]]),
			resolveCredential,
			onChange: () => {
				const state = coordinator.getState()[0];
				if (state && state.lastAttemptAt !== null) completed.resolve();
			},
		});
		try {
			coordinator.checkDue();
			await completed.promise;
			env[SERVICE_QUOTA_CREDENTIAL_ENV] = replacement;
			completed = Promise.withResolvers<void>();
			coordinator.rebind(source);
			coordinator.checkDue();
			await completed.promise;
			expect(provider.requests).toBe(2);
			expect(provider.seen).toEqual(
				[1, 2].map(() => ({
					method: "GET",
					path: "/v2/balance",
					authorization: `Bearer ${credential}`,
				})),
			);
			const state = coordinator.getState();
			expect(state[0]?.status).toBe("ok");
			expect(
				state[0]?.sample?.metrics.map((metric) =>
					metric.kind === "balance" ? metric.remaining : null,
				),
			).toEqual([10.5, 450]);
			for (const privateValue of [
				credential,
				replacement,
				SERVICE_QUOTA_CREDENTIAL_ENV,
			]) {
				expect(JSON.stringify(state)).not.toContain(privateValue);
			}
		} finally {
			coordinator.dispose();
			await provider.close();
		}
	});

	test("an environment value alone activates no source or request", async () => {
		const provider = localProvider();
		const env: Record<string, string | undefined> = {
			[SERVICE_QUOTA_CREDENTIAL_ENV]: randomUUID(),
		};
		const resolveCredential = takeServiceQuotaCredential([], env);
		const coordinator = createServiceQuotaCoordinator({
			sources: [],
			registry: new Map([[source.adapterId, provider.listenerAdapter]]),
			resolveCredential,
		});
		try {
			coordinator.checkDue();
			expect(coordinator.getState()).toEqual([]);
			expect(resolveCredential(SERVICE_QUOTA_CREDENTIAL_ENV)).toBeUndefined();
			// A later source cannot recover a value discarded at boot.
			coordinator.setSources([source]);
			coordinator.checkDue();
			expect(coordinator.getState()[0]).toMatchObject({
				status: "unconfigured",
				error: { code: "configuration" },
				sample: null,
			});
			expect(provider.requests).toBe(0);
			const reader = provider.listenerAdapter.createReader({
				credential: randomUUID(),
			});
			expect(
				await reader.read({ signal: new AbortController().signal }),
			).toEqual({ ok: true, metrics: [] });
			expect(provider.requests).toBe(1);
		} finally {
			coordinator.dispose();
			await provider.close();
		}
	});

	test("missing, blank, and control credentials remain safe configuration errors", async () => {
		const provider = localProvider();
		try {
			for (const credential of [
				undefined,
				"",
				" \t ",
				`${randomUUID()}\n`,
				`${randomUUID()}\x7f`,
			]) {
				const env: Record<string, string | undefined> = {
					[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
				};
				const coordinator = createServiceQuotaCoordinator({
					sources: [source],
					registry: new Map([[source.adapterId, provider.listenerAdapter]]),
					resolveCredential: takeServiceQuotaCredential([source], env),
				});
				try {
					coordinator.checkDue();
					expect(coordinator.getState()[0]).toMatchObject({
						status: "unconfigured",
						error: { code: "configuration" },
						sample: null,
					});
					expect(env).toEqual({});
					if (credential?.trim())
						expect(JSON.stringify(coordinator.getState())).not.toContain(
							credential.trim(),
						);
				} finally {
					coordinator.dispose();
				}
			}
			expect(provider.requests).toBe(0);
			const reader = provider.listenerAdapter.createReader({
				credential: randomUUID(),
			});
			expect(
				await reader.read({ signal: new AbortController().signal }),
			).toEqual({ ok: true, metrics: [] });
			expect(provider.requests).toBe(1);
		} finally {
			await provider.close();
		}
	});

	test.skipIf(process.platform === "win32")(
		"real Git helper children use the current environment after startup capture",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-quota-git-env-"));
			const credential = randomUUID();
			const probe =
				'#!/bin/sh\nif [ "${PIXELLAB_API_TOKEN+x}" = x ]; then echo present; else echo absent; fi\n';
			try {
				for (const command of ["git", "ssh-keyscan"])
					writeFileSync(join(dir, command), probe, { mode: 0o755 });
				const script = `
				import { takeServiceQuotaCredential } from ${JSON.stringify(new URL("./serviceQuotaSecrets.ts", import.meta.url).href)};
				import { readAmbientHelpers, realKeyscan } from ${JSON.stringify(new URL("./gitHosts.ts", import.meta.url).href)};
				takeServiceQuotaCredential(${JSON.stringify([source])});
				console.log(JSON.stringify({
					helpers: readAmbientHelpers(),
					scan: await realKeyscan("fixture.invalid", null),
				}));
			`;
				const result = Bun.spawnSync([process.execPath, "-e", script], {
					cwd: dir,
					env: { PATH: dir, [SERVICE_QUOTA_CREDENTIAL_ENV]: credential },
				});
				expect(result.exitCode).toBe(0);
				expect(result.stderr.toString()).toBe("");
				expect(JSON.parse(result.stdout.toString())).toEqual({
					helpers: [
						["absent", ""],
						["absent", ""],
					],
					scan: ["absent"],
				});
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("real startup capture prevents child inheritance and restart captures a new value", () => {
		const module = new URL("./serviceQuotaSecrets.ts", import.meta.url).href;
		for (const sources of [[source], []]) {
			for (let restart = 0; restart < 2; restart++) {
				const credential = randomUUID();
				const childScript = `console.log(JSON.stringify({
					name: ${JSON.stringify(SERVICE_QUOTA_CREDENTIAL_ENV)} in process.env,
					value: Object.values(process.env).includes(${JSON.stringify(credential)}),
					unrelated: process.env.QUOTA_PROBE_UNRELATED
				}));`;
				const script = `
					import { takeServiceQuotaCredential, SERVICE_QUOTA_CREDENTIAL_ENV } from ${JSON.stringify(module)};
					import { readFileSync } from "node:fs";
					const resolve = takeServiceQuotaCredential(${JSON.stringify(sources)});
					const value = resolve(SERVICE_QUOTA_CREDENTIAL_ENV);
					const child = Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(childScript)}], { env: process.env });
					const raw = process.platform === "linux" ? readFileSync("/proc/self/environ") : null;
					console.log(JSON.stringify({
						bound: value === ${sources.length ? JSON.stringify(credential) : "undefined"},
						inEnv: SERVICE_QUOTA_CREDENTIAL_ENV in process.env,
						procName: raw?.includes(SERVICE_QUOTA_CREDENTIAL_ENV + "=") ?? false,
						procValue: raw?.includes(${JSON.stringify(credential)}) ?? false,
						childExit: child.exitCode,
						child: JSON.parse(child.stdout.toString()),
						childError: child.stderr.toString()
					}));
				`;
				const result = Bun.spawnSync([process.execPath, "-e", script], {
					env: {
						[SERVICE_QUOTA_CREDENTIAL_ENV]: credential,
						QUOTA_PROBE_UNRELATED: "kept",
					},
				});
				expect(result.exitCode).toBe(0);
				expect(result.stderr.toString()).toBe("");
				expect(JSON.parse(result.stdout.toString())).toEqual({
					bound: true,
					inEnv: false,
					procName: false,
					procValue: false,
					childExit: 0,
					child: { name: false, value: false, unrelated: "kept" },
					childError: "",
				});
			}
		}
	});
});

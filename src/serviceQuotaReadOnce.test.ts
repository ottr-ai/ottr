import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ServiceQuotaReadSummary,
	serviceQuotaReadOnce,
} from "./serviceQuotaReadOnce.ts";
import fc from "./test/properties.ts";

const endpoint = "https://api.pixellab.ai/v2/balance";
const specification = readFileSync(
	new URL("../docs/specs/service-quotas.md", import.meta.url),
	"utf8",
);
const fixtureText = specification.match(
	/### Fixture and exact mapping[\s\S]*?```json\s*([\s\S]*?)```/,
)?.[1];
if (!fixtureText) throw new Error("Missing documented BalanceResponse fixture");
const fixture = JSON.parse(fixtureText);
const success: ServiceQuotaReadSummary = {
	httpOutcome: { status: 200, result: "success" },
	schemaValidity: "valid",
	metricKinds: ["balance", "balance"],
};
const failure = (
	result: ServiceQuotaReadSummary["httpOutcome"]["result"],
	status: number | null = null,
): ServiceQuotaReadSummary => ({
	httpOutcome: { status, result },
	schemaValidity: result === "invalid_response" ? "invalid" : "not_checked",
	metricKinds: [],
});

function listener(
	respond: (request: Request) => Response = () => Response.json(fixture),
) {
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests++;
			return respond(request);
		},
	});
	const target = new URL("/v2/balance", server.url);
	const calls: { url: string; init: RequestInit | undefined }[] = [];
	const request: typeof fetch = Object.assign(
		(input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			calls.push({ url: String(input), init });
			expect(String(input)).toBe(endpoint);
			return fetch(target, init);
		},
		{ preconnect: fetch.preconnect },
	);
	return {
		server,
		target,
		request,
		calls,
		get requests() {
			return requests;
		},
	};
}

async function cli(
	target: URL,
	env: Record<string, string>,
	args: string[] = [],
) {
	// Keep generated fixtures outside the checkout. The operator forbids directory removal.
	const dir = mkdtempSync(join(tmpdir(), "ottr-quota-once-"));
	const preload = join(dir, "transport.ts");
	writeFileSync(
		join(dir, ".env"),
		`PIXELLAB_API_TOKEN=${crypto.randomUUID()}\n`,
	);
	writeFileSync(
		preload,
		`
		const request = globalThis.fetch;
		globalThis.fetch = Object.assign((input, init) => {
			if (String(input) !== ${JSON.stringify(endpoint)} || init?.method !== "GET")
				throw new Error("Unexpected outbound request");
			return request(${JSON.stringify(target.href)}, init);
		}, { preconnect: request.preconnect });
	`,
	);
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--preload",
			preload,
			fileURLToPath(new URL("./serviceQuotaReadOnce.ts", import.meta.url)),
			...args,
		],
		{ cwd: dir, env, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exit };
}

describe("operator service quota one-shot", () => {
	test("the real reader sends one exact GET and returns only the approved summary", async () => {
		const credential = crypto.randomUUID();
		const p = listener((request) => {
			expect(request.method).toBe("GET");
			expect(new URL(request.url).pathname).toBe("/v2/balance");
			expect(request.headers.get("Authorization")).toBe(`Bearer ${credential}`);
			return Response.json(fixture);
		});
		try {
			const env: Record<string, string | undefined> = {
				PIXELLAB_API_TOKEN: credential,
			};
			expect(await serviceQuotaReadOnce({ env, fetch: p.request })).toEqual(
				success,
			);
			expect(env).toEqual({});
			expect(p.requests).toBe(1);
			expect(p.calls).toHaveLength(1);
			expect(p.calls[0]?.url).toBe(endpoint);
			expect(p.calls[0]?.init).toMatchObject({
				method: "GET",
				redirect: "manual",
			});
			expect(p.calls[0]?.init?.body).toBeUndefined();
		} finally {
			await p.server.stop();
		}
	});

	test("missing and invalid credentials send zero requests to their seeded listener", async () => {
		const p = listener();
		try {
			for (const token of [
				undefined,
				"",
				" \t ",
				`${crypto.randomUUID()}\n`,
				`${crypto.randomUUID()}\x7f`,
				`${crypto.randomUUID()}\u2013`,
				`${crypto.randomUUID()}\u200b`,
				`${crypto.randomUUID()}\ud800`,
			]) {
				expect(
					await serviceQuotaReadOnce({
						env: { PIXELLAB_API_TOKEN: token },
						fetch: p.request,
					}),
				).toEqual(failure("configuration"));
			}
			expect(p.calls).toEqual([]);
			expect(p.requests).toBe(0);
			expect(
				await serviceQuotaReadOnce({
					env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
					fetch: p.request,
				}),
			).toEqual(success);
			expect(p.requests).toBe(1);
		} finally {
			await p.server.stop();
		}
	});

	test("arguments, task markers, and hosted mode refuse before credential access", async () => {
		const p = listener();
		try {
			for (const blocked of [
				{ args: ["--token=not-accepted"], env: {} },
				...["OTTR_TASK_ID", "OTTR_PROJECT", "OTTR_BOARD_TOKEN"].map((key) => ({
					args: [],
					env: { [key]: "" },
				})),
				{ args: [], env: { OTTR_HOSTED: "1" } },
				{ args: [], env: { OTTR_HOSTED: "invalid" } },
			]) {
				Object.defineProperty(blocked.env, "PIXELLAB_API_TOKEN", {
					get() {
						throw new Error("Credential must not be read");
					},
				});
				expect(
					await serviceQuotaReadOnce({ ...blocked, fetch: p.request }),
				).toEqual(failure("refused"));
			}
			expect(p.calls).toEqual([]);
			expect(p.requests).toBe(0);
		} finally {
			await p.server.stop();
		}
	});

	test.each([401, 403, 429, 503])(
		"HTTP %s returns a safe failure without retry",
		async (status) => {
			const p = listener(
				() =>
					new Response(crypto.randomUUID(), {
						status,
						headers: { "retry-after": "1" },
					}),
			);
			try {
				expect(
					await serviceQuotaReadOnce({
						env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
						fetch: p.request,
					}),
				).toEqual(
					failure(
						status === 429
							? "rate_limit"
							: status === 503
								? "http"
								: "authentication",
						status,
					),
				);
				expect(p.requests).toBe(1);
			} finally {
				await p.server.stop();
			}
		},
	);

	test.each(["malformed", "oversized"])(
		"%s response exposes no body or partial values",
		async (mode) => {
			const p = listener(
				() => new Response(mode === "malformed" ? "{" : "x".repeat(65_537)),
			);
			try {
				expect(
					await serviceQuotaReadOnce({
						env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
						fetch: p.request,
					}),
				).toEqual(failure("invalid_response", 200));
				expect(p.requests).toBe(1);
			} finally {
				await p.server.stop();
			}
		},
	);

	test("redirects never reach the second listener", async () => {
		const destination = listener();
		const p = listener(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: destination.target.href },
				}),
		);
		try {
			expect(
				await serviceQuotaReadOnce({
					env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
					fetch: p.request,
				}),
			).toEqual(failure("http", 302));
			expect(p.requests).toBe(1);
			expect(destination.requests).toBe(0);
		} finally {
			await p.server.stop();
			await destination.server.stop();
		}
	});

	test("network and capture exceptions expose no exception text", async () => {
		const secret = crypto.randomUUID();
		const request: typeof fetch = Object.assign(
			() => Promise.reject(new Error(secret)),
			{ preconnect: fetch.preconnect },
		);
		expect(
			await serviceQuotaReadOnce({
				env: { PIXELLAB_API_TOKEN: secret },
				fetch: request,
			}),
		).toEqual(failure("network"));
		const env = Object.defineProperty({}, "PIXELLAB_API_TOKEN", {
			configurable: true,
			get() {
				throw new Error(secret);
			},
		});
		expect(await serviceQuotaReadOnce({ env, fetch: request })).toEqual(
			failure("internal"),
		);
	});

	test("an ignored abort still ends once at the transport deadline", async () => {
		let calls = 0;
		const request: typeof fetch = Object.assign(
			() => {
				calls++;
				return new Promise<Response>(() => {});
			},
			{ preconnect: fetch.preconnect },
		);
		expect(
			await serviceQuotaReadOnce({
				env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
				fetch: request,
			}),
		).toEqual(failure("timeout"));
		expect(calls).toBe(1);
	}, 15_000);

	test("provider text and numeric variations cannot change the safe summary", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.string({ maxLength: 100 }),
				fc.integer(),
				fc.integer(),
				async (text, credits, generations) => {
					const body = {
						credits: { usd: credits },
						subscription: { generations, total: 0, status: text, plan: text },
					};
					const request: typeof fetch = Object.assign(
						async () => Response.json(body),
						{ preconnect: fetch.preconnect },
					);
					expect(
						await serviceQuotaReadOnce({
							env: { PIXELLAB_API_TOKEN: crypto.randomUUID() },
							fetch: request,
						}),
					).toEqual(success);
				},
			),
		);
	});

	test("the CLI prints only safe JSON and exits without another read", async () => {
		let status = 200;
		const p = listener(() =>
			status === 200
				? Response.json(fixture)
				: new Response(crypto.randomUUID(), { status }),
		);
		try {
			const credential = crypto.randomUUID();
			expect(await cli(p.target, { PIXELLAB_API_TOKEN: credential })).toEqual({
				stdout: `${JSON.stringify(success)}\n`,
				stderr: "",
				exit: 0,
			});
			expect(p.requests).toBe(1);
			status = 401;
			expect(await cli(p.target, { PIXELLAB_API_TOKEN: credential })).toEqual({
				stdout: `${JSON.stringify(failure("authentication", 401))}\n`,
				stderr: "",
				exit: 1,
			});
			expect(p.requests).toBe(2);
		} finally {
			await p.server.stop();
		}
	});

	test("the CLI ignores dotenv and refuses task execution without any request", async () => {
		const p = listener();
		try {
			expect(await cli(p.target, {})).toEqual({
				stdout: `${JSON.stringify(failure("configuration"))}\n`,
				stderr: "",
				exit: 1,
			});
			expect(
				await cli(p.target, {
					OTTR_TASK_ID: "fixture",
					PIXELLAB_API_TOKEN: crypto.randomUUID(),
				}),
			).toEqual({
				stdout: `${JSON.stringify(failure("refused"))}\n`,
				stderr: "",
				exit: 1,
			});
			expect(await cli(p.target, {}, ["--endpoint=ignored"])).toEqual({
				stdout: `${JSON.stringify(failure("refused"))}\n`,
				stderr: "",
				exit: 1,
			});
			expect(p.requests).toBe(0);
		} finally {
			await p.server.stop();
		}
	});
});

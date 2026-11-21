import { createPixellabQuotaAdapter } from "./serviceQuotaPixellab.ts";
import {
	SERVICE_QUOTA_CREDENTIAL_ENV,
	takeServiceQuotaCredential,
} from "./serviceQuotaSecrets.ts";
import { validServiceQuotaCredential } from "./serviceQuotas.ts";
import type { ServiceQuotaMetric, ServiceQuotaReadError } from "./types.ts";

export interface ServiceQuotaReadSummary {
	httpOutcome: {
		status: number | null;
		result:
			| "success"
			| "configuration"
			| "refused"
			| ServiceQuotaReadError["code"];
	};
	schemaValidity: "valid" | "invalid" | "not_checked";
	metricKinds: ServiceQuotaMetric["kind"][];
}

/** One operator invocation, with no board state, timers for refresh, or child processes. */
export async function serviceQuotaReadOnce({
	env = process.env,
	fetch: request = globalThis.fetch,
	args = [],
}: {
	env?: Record<string, string | undefined>;
	fetch?: typeof globalThis.fetch;
	args?: readonly string[];
} = {}): Promise<ServiceQuotaReadSummary> {
	let status: number | null = null;
	const failure = (
		result: ServiceQuotaReadSummary["httpOutcome"]["result"],
	): ServiceQuotaReadSummary => ({
		httpOutcome: { status, result },
		schemaValidity: result === "invalid_response" ? "invalid" : "not_checked",
		metricKinds: [],
	});
	try {
		if (
			args.length > 0 ||
			["OTTR_TASK_ID", "OTTR_PROJECT", "OTTR_BOARD_TOKEN"].some((key) =>
				Object.hasOwn(env, key),
			) ||
			![undefined, "", "0"].includes(env.OTTR_HOSTED)
		)
			return failure("refused");

		const resolve = takeServiceQuotaCredential(
			[
				{
					id: "pixellab-primary",
					adapterId: "pixellab-v2",
					label: "PixelLab",
					credentialEnv: SERVICE_QUOTA_CREDENTIAL_ENV,
				},
			],
			env,
		);
		const credential = resolve(SERVICE_QUOTA_CREDENTIAL_ENV);
		if (!validServiceQuotaCredential(credential))
			return failure("configuration");
		const transport: typeof globalThis.fetch = Object.assign(
			async (
				input: Parameters<typeof globalThis.fetch>[0],
				init?: RequestInit,
			) => {
				const response = await request(input, init);
				status = response.status;
				return response;
			},
			{ preconnect: request.preconnect },
		);
		const reader = createPixellabQuotaAdapter({
			fetch: transport,
		}).createReader({ credential });
		const result = await reader.read({ signal: new AbortController().signal });
		if (!result.ok) return failure(result.error.code);
		return {
			httpOutcome: { status, result: "success" },
			schemaValidity: "valid",
			metricKinds: result.metrics.map((metric) => metric.kind),
		};
	} catch {
		// The error may contain a credential or provider text. Keep failure explicit, not raw.
		return failure("internal");
	}
}

if (import.meta.main) {
	const summary = await serviceQuotaReadOnce({ args: process.argv.slice(2) });
	console.log(JSON.stringify(summary));
	process.exitCode = summary.httpOutcome.result === "success" ? 0 : 1;
}

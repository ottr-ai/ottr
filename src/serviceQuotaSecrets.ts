import { scrubProcEnviron } from "./hosted.ts";
import type { ServiceQuotaSourceConfig } from "./types.ts";

// Reserved server-only channel. Its presence never activates a source.
export const SERVICE_QUOTA_CREDENTIAL_ENV = "PIXELLAB_API_TOKEN";

export function stripServiceQuotaCredential(
	env: Record<string, string | undefined>,
): void {
	delete env[SERVICE_QUOTA_CREDENTIAL_ENV];
}

/** Capture only an internally authorized startup value. Rotation requires restart. */
export function takeServiceQuotaCredential(
	sources: readonly ServiceQuotaSourceConfig[],
	env: Record<string, string | undefined> = process.env,
): (reference: string) => string | undefined {
	let credential: string | undefined;
	try {
		if (
			sources.some(
				(source) => source.credentialEnv === SERVICE_QUOTA_CREDENTIAL_ENV,
			)
		) {
			credential = env[SERVICE_QUOTA_CREDENTIAL_ENV];
		}
	} finally {
		stripServiceQuotaCredential(env);
		if (env === process.env) scrubProcEnviron(SERVICE_QUOTA_CREDENTIAL_ENV);
	}
	return (reference) =>
		reference === SERVICE_QUOTA_CREDENTIAL_ENV ? credential : undefined;
}

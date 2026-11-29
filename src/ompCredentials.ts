import { createDecipheriv, hkdfSync } from "node:crypto";

export type CredentialKeyReader = () => Promise<string | null>;

const credentialError =
	"Cannot decrypt omp credentials. Check the credential key and store.";
const hkdfInfo = Buffer.from("omp credential v1");

function decodeBase64(value: string): Buffer {
	const bytes = Buffer.from(value, "base64");
	if (bytes.toString("base64") !== value) throw new Error(credentialError);
	return bytes;
}

export async function revealOmpCredentials<
	T extends { data: string; salt?: string | null },
>(
	rows: T[],
	readKey: CredentialKeyReader = () =>
		Bun.secrets.get({ service: "sh.omp.agent", name: "credential-key" }),
): Promise<T[]> {
	if (!rows.some((row) => row.salt !== null && row.salt !== undefined))
		return rows;

	try {
		const encodedKey = await readKey();
		if (encodedKey === null) throw new Error(credentialError);
		const masterKey = decodeBase64(encodedKey);
		if (masterKey.length !== 32) throw new Error(credentialError);
		return rows.map((row) => {
			if (row.salt === null || row.salt === undefined) return row;
			const salt = decodeBase64(row.salt);
			const bytes = decodeBase64(row.data);
			if (salt.length !== 16 || bytes.length < 16)
				throw new Error(credentialError);
			const derived = Buffer.from(
				hkdfSync("sha256", masterKey, salt, hkdfInfo, 44),
			);
			const decipher = createDecipheriv(
				"aes-256-gcm",
				derived.subarray(0, 32),
				derived.subarray(32),
			);
			decipher.setAuthTag(bytes.subarray(bytes.length - 16));
			const data = Buffer.concat([
				decipher.update(bytes.subarray(0, bytes.length - 16)),
				decipher.final(),
			]).toString("utf8");
			return { ...row, data };
		});
	} catch {
		// Vault and crypto errors can contain secret input. Do not retain their causes.
		throw new Error(credentialError);
	}
}

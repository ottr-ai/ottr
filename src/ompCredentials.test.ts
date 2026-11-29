import { describe, expect, test } from "bun:test";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { revealOmpCredentials } from "./ompCredentials";
import fc from "./test/properties";

// Independent seal oracle follows omp 19.3.0's CredentialCipher.seal.
function seal(plaintext: string, masterKey: Buffer) {
	const salt = randomBytes(16);
	const material = Buffer.from(
		hkdfSync("sha256", masterKey, salt, Buffer.from("omp credential v1"), 44),
	);
	const cipher = createCipheriv(
		"aes-256-gcm",
		material.subarray(0, 32),
		material.subarray(32),
	);
	return {
		data: Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
			cipher.getAuthTag(),
		]).toString("base64"),
		salt: salt.toString("base64"),
	};
}

function alter(data: string, index: number): string {
	const bytes = Buffer.from(data, "base64");
	bytes[index] = (bytes[index] ?? 0) ^ 1;
	return bytes.toString("base64");
}

const errorMessage =
	"Cannot decrypt omp credentials. Check the credential key and store.";

describe("revealOmpCredentials", () => {
	test("preserves mixed-row metadata and reads the key once", async () => {
		const key = randomBytes(32);
		const plaintext = {
			data: randomBytes(12).toString("hex"),
			salt: null,
			id: 1,
		};
		const payload = JSON.stringify({
			token: randomBytes(24).toString("hex"),
			label: "日本語 🔐 é",
		});
		const encrypted = { ...seal(payload, key), id: 2, provider: "test" };
		const empty = { ...seal("", key), id: 3 };
		let reads = 0;
		const result = await revealOmpCredentials(
			[plaintext, encrypted, empty],
			async () => {
				reads++;
				return key.toString("base64");
			},
		);
		expect(reads).toBe(1);
		expect(result[0]).toBe(plaintext);
		expect(result[1]).toEqual({ ...encrypted, data: payload });
		expect(result[2]).toEqual({ ...empty, data: "" });
		expect(encrypted.data).not.toBe(payload);
	});

	test("empty and old plaintext rows do not require the vault", async () => {
		const readKey = async () => {
			throw new Error("Unexpected vault access");
		};
		const empty: { data: string }[] = [];
		const old = [{ data: randomBytes(12).toString("hex") }];
		const plain = [
			{ data: "", salt: null },
			{ data: "", salt: undefined },
		];
		expect(await revealOmpCredentials(empty, readKey)).toBe(empty);
		expect(await revealOmpCredentials(old, readKey)).toBe(old);
		expect(await revealOmpCredentials(plain, readKey)).toBe(plain);
		// The default reader must also stay untouched for legacy stores.
		expect(await revealOmpCredentials(old)).toBe(old);
	});

	test("rejects missing, malformed, short, and wrong keys", async () => {
		const key = randomBytes(32);
		const row = seal(randomBytes(20).toString("hex"), key);
		for (const invalid of [
			null,
			"",
			"!",
			randomBytes(31).toString("base64"),
			randomBytes(33).toString("base64"),
			randomBytes(32).toString("base64"),
			`${key.toString("base64")}\n`,
			key.toString("base64").replace(/=$/, ""),
		]) {
			await expect(
				revealOmpCredentials([row], async () => invalid),
			).rejects.toThrow(errorMessage);
		}
		const encoded = key.toString("base64");
		const alphabet =
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
		const padBits = `${encoded.slice(0, -2)}${alphabet[alphabet.indexOf(encoded.at(-2) ?? "") + 1]}=`;
		await expect(
			revealOmpCredentials([row], async () => padBits),
		).rejects.toThrow(errorMessage);
	});

	test("rejects invalid salt, payload, ciphertext, and tag without skipping rows", async () => {
		const key = randomBytes(32);
		const row = seal(randomBytes(20).toString("hex"), key);
		const invalidRows = [
			{ ...row, salt: "" },
			{ ...row, salt: "!" },
			{ ...row, salt: randomBytes(15).toString("base64") },
			{ ...row, salt: randomBytes(17).toString("base64") },
			{ ...row, salt: `${row.salt}\n` },
			{ ...row, salt: row.salt.slice(0, -2) },
			{ ...row, salt: alter(row.salt, 0) },
			{ ...row, data: "!" },
			{ ...row, data: "" },
			{ ...row, data: randomBytes(15).toString("base64") },
			{ ...row, data: `${row.data}\n` },
			{ ...row, data: alter(row.data, 0) },
			{
				...row,
				data: alter(row.data, Buffer.from(row.data, "base64").length - 1),
			},
		];
		for (const invalid of invalidRows) {
			await expect(
				revealOmpCredentials([row, invalid], async () =>
					key.toString("base64"),
				),
			).rejects.toThrow(errorMessage);
		}
	});

	test("does not expose secret values or retain a vault error cause", async () => {
		const key = randomBytes(32);
		const payload = randomBytes(24).toString("hex");
		const row = seal(payload, key);
		const secretError = `${key.toString("base64")} ${payload} ${row.salt} ${row.data}`;
		try {
			await revealOmpCredentials([row], async () => {
				throw new Error(secretError);
			});
			throw new Error("Expected credential failure");
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			const failure = error as Error;
			expect(failure.message).toBe(errorMessage);
			expect(failure.cause).toBeUndefined();
			for (const secret of [
				key.toString("base64"),
				payload,
				row.salt,
				row.data,
			]) {
				expect(failure.stack).not.toContain(secret);
			}
		}
	});

	test("reads the current key on each call", async () => {
		let key = randomBytes(32);
		let reads = 0;
		const readKey = async () => {
			reads++;
			return key.toString("base64");
		};
		const first = seal("first", key);
		expect((await revealOmpCredentials([first], readKey))[0]?.data).toBe(
			"first",
		);
		key = randomBytes(32);
		const second = seal("second", key);
		expect((await revealOmpCredentials([second], readKey))[0]?.data).toBe(
			"second",
		);
		await expect(revealOmpCredentials([first], readKey)).rejects.toThrow(
			errorMessage,
		);
		expect(reads).toBe(3);
	});

	test("round trips Unicode payloads and rejects altered authenticated bytes", async () => {
		const unicode = fc
			.array(
				fc
					.integer({ min: 0, max: 0x10ffff })
					.filter((point) => point < 0xd800 || point > 0xdfff),
				{ maxLength: 100 },
			)
			.map((points) => String.fromCodePoint(...points));
		await fc.assert(
			fc.asyncProperty(unicode, fc.nat(), async (payload, position) => {
				const key = randomBytes(32);
				const row = seal(payload, key);
				const readKey = async () => key.toString("base64");
				expect(await revealOmpCredentials([row], readKey)).toEqual([
					{ ...row, data: payload },
				]);
				const index = position % Buffer.from(row.data, "base64").length;
				await expect(
					revealOmpCredentials(
						[{ ...row, data: alter(row.data, index) }],
						readKey,
					),
				).rejects.toThrow(errorMessage);
			}),
			{ seed: 1357, numRuns: 100 },
		);
	});
});

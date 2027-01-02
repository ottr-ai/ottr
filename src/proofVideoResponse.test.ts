import { afterEach, expect, test } from "bun:test";
import {
	fstatSync,
	mkdtempSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRegularBelow } from "./confine.ts";
import { proofByteRange, proofVideoResponse } from "./proofVideoResponse.ts";
import fc from "./test/properties.ts";

test("byte ranges match the set of byte positions in the file", () => {
	return fc.assert(
		fc.property(fc.nat(64), fc.nat(128), fc.nat(128), (size, a, b) => {
			const positions = Array.from({ length: size }, (_, i) => i);
			for (const [value, selected] of [
				[`bytes=${a}-${b}`, positions.filter((i) => i >= a && i <= b)],
				[`bytes=${a}-`, positions.filter((i) => i >= a)],
				[`bytes=-${a}`, positions.filter((i) => size - i <= a)],
			] as const) {
				const [start] = selected;
				expect(proofByteRange(value, size)).toEqual(
					start === undefined ? false : { start, end: selected.at(-1)! + 1 },
				);
			}
		}),
	);
});

let dir: string | undefined;
afterEach(() => {
	if (dir !== undefined) rmSync(dir, { recursive: true });
	dir = undefined;
});

function clip(bytes: string, init?: RequestInit) {
	dir = mkdtempSync(join(tmpdir(), "proof-video-response-"));
	const path = join(dir, "clip.webm");
	writeFileSync(path, bytes);
	const fd = openRegularBelow(dir, path);
	const response = proofVideoResponse(
		new Request("http://localhost/clip.webm", init),
		fd,
		"video/webm",
	);
	if (response === null) throw new Error("expected a video response");
	return { fd, path, response };
}

test("serves the open file after its path changes and closes it at EOF", async () => {
	const { fd, path, response } = clip("original video");
	renameSync(path, `${path}.original`);
	writeFileSync(path, "replacement");
	expect(response.headers.get("content-type")).toBe("video/webm");
	expect(await response.text()).toBe("original video");
	expect(() => fstatSync(fd)).toThrow("EBADF");
});

test("closes the file if the client cancels before EOF", async () => {
	const { fd, response } = clip("v".repeat(128 * 1024));
	const reader = response.body?.getReader();
	if (reader === undefined) throw new Error("expected a video body");
	const first = await reader.read();
	expect(first.done).toBe(false);
	expect(first.value?.length).toBeLessThan(128 * 1024);
	await reader.cancel();
	expect(() => fstatSync(fd)).toThrow("EBADF");
});

test("errors instead of shortening a response if the open file shrinks", async () => {
	const { fd, path, response } = clip("original video");
	truncateSync(path, 2);
	await expect(response.arrayBuffer()).rejects.toThrow();
	expect(() => fstatSync(fd)).toThrow("EBADF");
});

test.each([
	[{ method: "HEAD" }, 200],
	[{ headers: { Range: "bytes=12-" } }, 416],
] as const)("closes the file without a body for %j", (init, status) => {
	const { fd, response } = clip("short video", init);
	expect(response.status).toBe(status);
	expect(response.body).toBeNull();
	expect(() => fstatSync(fd)).toThrow("EBADF");
});

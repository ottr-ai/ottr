import { closeSync, fstatSync, readSync } from "node:fs";
import { MAX_PROOF_VIDEO_BYTES } from "./proofVideo.ts";

/** A half-open byte interval, null for a full response, or false for 416. */
export function proofByteRange(
	value: string | null,
	size: number,
): { start: number; end: number } | null | false {
	if (value === null) return null;
	const unit = /^[\w!#$%&'*+.^`|~-]+/.exec(value)?.[0];
	if (unit?.toLowerCase() !== "bytes") return null;

	const range = /^bytes=(\d*)-(\d*)$/i.exec(value);
	if (!range) return false;
	const first = range[1] ?? "";
	const last = range[2] ?? "";
	if (first === "" && last === "") return false;

	// The file size is bounded. A decimal larger than Number can hold sorts
	// past EOF as Infinity, so it still clamps (or fails) without overflow.
	const start = first === "" ? Math.max(0, size - Number(last)) : Number(first);
	const end =
		first === "" || last === "" ? size : Math.min(size, Number(last) + 1);
	return start < end ? { start, end } : false;
}

function proofBody(fd: number, start: number, end: number) {
	let offset = start;
	let closed = false;
	function close() {
		if (closed) return;
		closed = true;
		closeSync(fd);
	}
	return new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				try {
					const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - offset));
					const n = readSync(fd, chunk, 0, chunk.length, offset);
					if (n === 0)
						throw new Error("proof video ended before its stated size");
					offset += n;
					controller.enqueue(n === chunk.length ? chunk : chunk.subarray(0, n));
					if (offset === end) {
						close();
						controller.close();
					}
				} catch (error) {
					close();
					throw error;
				}
			},
			cancel: close,
		},
		// Do not read before the response owns the stream or without demand.
		{ highWaterMark: 0 },
	);
}

/** Takes ownership of the already-confined descriptor, including on errors. */
export function proofVideoResponse(
	req: Request,
	fd: number,
	mime: "video/mp4" | "video/webm",
): Response | null {
	let streaming = false;
	try {
		const size = fstatSync(fd).size;
		if (size > MAX_PROOF_VIDEO_BYTES) return null;
		const headers = new Headers({
			"Accept-Ranges": "bytes",
			"Cache-Control": "private, no-store",
			"Content-Type": mime,
			"X-Content-Type-Options": "nosniff",
			Connection: "close",
		});
		// Range only applies to GET. No validator exists to satisfy If-Range.
		const range =
			req.method === "GET" && !req.headers.has("if-range")
				? proofByteRange(req.headers.get("range"), size)
				: null;
		if (range === false) {
			headers.set("Content-Range", `bytes */${size}`);
			return new Response(null, { status: 416, headers });
		}
		const start = range?.start ?? 0;
		const end = range?.end ?? size;
		if (range !== null)
			headers.set("Content-Range", `bytes ${start}-${end - 1}/${size}`);
		headers.set("Content-Length", String(end - start));
		const body =
			req.method === "HEAD" || start === end ? null : proofBody(fd, start, end);
		const response = new Response(body, {
			status: range === null ? 200 : 206,
			headers,
		});
		streaming = body !== null;
		return response;
	} finally {
		if (!streaming) closeSync(fd);
	}
}

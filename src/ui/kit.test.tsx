import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { type Node as HappyNode, Window } from "happy-dom";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	type Act,
	clampPan,
	httpNextStep,
	httpProblem,
	httpStatusWords,
	type InstantSave,
	interviewMsg,
	LiveElapsed,
	Modal,
	Skeleton,
	unwrap,
	useInstantSave,
	ZoomableImage,
	zoomAt,
} from "./kit.tsx";
import { type ModelMenu, ModelMenuBody } from "./model-menu.tsx";

// React interaction needs browser globals; bun test has none. happy-dom (added
// with the card's approval) registers them here; afterAll puts the originals
// back, so later test files in the same process see no DOM. One named alias
// keeps the assignments type-checked in one place.
const window = new Window({ url: "http://localhost/" });
const host = globalThis as unknown as Record<string, unknown>;
const browserGlobals: Record<string, unknown> = {
	window,
	document: window.document,
	navigator: window.navigator,
	Event: window.Event,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	Node: window.Node,
	getComputedStyle: window.getComputedStyle,
	requestAnimationFrame: window.requestAnimationFrame,
	cancelAnimationFrame: window.cancelAnimationFrame,
};
const originals = new Map<string, unknown>();

beforeAll(() => {
	host.IS_REACT_ACT_ENVIRONMENT = true;
	for (const [key, value] of Object.entries(browserGlobals)) {
		originals.set(key, host[key]);
		host[key] = value;
	}
});

afterAll(() => {
	delete host.IS_REACT_ACT_ENVIRONMENT;
	for (const [key, value] of originals) {
		if (value === undefined) delete host[key];
		else host[key] = value;
	}
});

const contentPoint = (
	z: { scale: number; x: number; y: number },
	rect: { left: number; top: number },
	clientX: number,
	clientY: number,
): { x: number; y: number } => ({
	x: (clientX - rect.left - z.x) / z.scale,
	y: (clientY - rect.top - z.y) / z.scale,
});

describe("zoomAt", () => {
	test("keeps the anchored content point fixed", () => {
		const z = { scale: 2, x: -40, y: -60 };
		const rect = { left: 100, top: 50 };
		const before = contentPoint(z, rect, 300, 200);
		const after = zoomAt(z, rect, 300, 200, 3);
		expect(contentPoint(after, rect, 300, 200)).toEqual(before);
		expect(after.scale).toBe(3);
	});

	test("clamps nextScale into [1, 8]", () => {
		const z = { scale: 1, x: 0, y: 0 };
		const rect = { left: 0, top: 0 };
		expect(zoomAt(z, rect, 0, 0, 0.5).scale).toBe(1);
		expect(zoomAt(z, rect, 0, 0, 99).scale).toBe(8);
	});

	test("property: anchored point is invariant and scale stays in [1, 8]", async () => {
		const stateArb = fc.record({
			scale: fc.float({ min: 1, max: 8, noNaN: true }),
			x: fc.float({ min: -2000, max: 0, noNaN: true }),
			y: fc.float({ min: -2000, max: 0, noNaN: true }),
		});
		const rectArb = fc.record({
			left: fc.float({ min: -500, max: 500, noNaN: true }),
			top: fc.float({ min: -500, max: 500, noNaN: true }),
		});
		const pointArb = fc.record({
			clientX: fc.float({ min: -1000, max: 2000, noNaN: true }),
			clientY: fc.float({ min: -1000, max: 2000, noNaN: true }),
		});
		const props = fc.property(
			stateArb,
			rectArb,
			pointArb,
			fc.double({ min: 1, max: 8, noNaN: true }),
			(z, rect, p, nextScale) => {
				const before = contentPoint(z, rect, p.clientX, p.clientY);
				const after = zoomAt(z, rect, p.clientX, p.clientY, nextScale);
				const afterPoint = contentPoint(after, rect, p.clientX, p.clientY);
				expect(Math.abs(afterPoint.x - before.x)).toBeLessThan(1e-6);
				expect(Math.abs(afterPoint.y - before.y)).toBeLessThan(1e-6);
				expect(after.scale).toBeGreaterThanOrEqual(1);
				expect(after.scale).toBeLessThanOrEqual(8);
			},
		);
		await fc.assert(props, { seed: 424242, numRuns: 200 });
	});
});

describe("clampPan", () => {
	test("clamps translate to keep the image covering its box", () => {
		const out = clampPan({ scale: 3, x: -1500, y: 500 }, 500, 400);
		expect(out.scale).toBe(3);
		expect(out.x).toBe(-1000);
		expect(out.y).toBe(0);
		expect(out.x).toBeGreaterThanOrEqual(-1000);
		expect(out.x).toBeLessThanOrEqual(0);
		expect(out.y).toBeGreaterThanOrEqual(-800);
		expect(out.y).toBeLessThanOrEqual(0);
	});

	test("snaps to identity at scale 1 and below", () => {
		expect(clampPan({ scale: 1, x: -30, y: -5 }, 500, 400)).toEqual({
			scale: 1,
			x: 0,
			y: 0,
		});
		expect(clampPan({ scale: 0.5, x: 20, y: 20 }, 500, 400)).toEqual({
			scale: 1,
			x: 0,
			y: 0,
		});
	});
});

/** A plain bubbling Event with pointer fields assigned, per the wheel trick below. */
function pointerEvent(type: string, id: number, x: number, y: number): Event {
	const e = new window.Event(type, { bubbles: true }) as unknown as Event;
	Object.assign(e, {
		pointerId: id,
		clientX: x,
		clientY: y,
		pointerType: "mouse",
	});
	return e;
}

/** A parsed translate(x, y) scale(s) transform string. */
function transformOf(img: HTMLElement): {
	x: number;
	y: number;
	s: number;
} {
	const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(
		img.style.transform,
	);
	if (m === null) throw new Error(`no transform: ${img.style.transform}`);
	return { x: Number(m[1]), y: Number(m[2]), s: Number(m[3]) };
}

/** happy-dom computes no layout: mirror the browser's geometry for the 800x600
 *  stub image. The image's transformed box sits at the viewport origin plus the
 *  translate (transformOrigin "0 0"); the wrapper carries no transform, so its
 *  box is the image's layout box and moves only with `viewport`; offsetLeft and
 *  offsetTop are layout values and stay 0. A test moves `viewport` between
 *  events to model a moved dialog, and the component reads the moved geometry. */
function movableStub(
	img: HTMLElement,
	wrap: HTMLElement,
	viewport: { left: number; top: number },
): void {
	Object.defineProperty(img, "offsetWidth", {
		value: 800,
		configurable: true,
	});
	Object.defineProperty(img, "offsetHeight", {
		value: 600,
		configurable: true,
	});
	Object.defineProperty(img, "offsetLeft", {
		value: 0,
		configurable: true,
	});
	Object.defineProperty(img, "offsetTop", {
		value: 0,
		configurable: true,
	});
	wrap.getBoundingClientRect = () =>
		({
			left: viewport.left,
			top: viewport.top,
			right: viewport.left + 800,
			bottom: viewport.top + 600,
			width: 800,
			height: 600,
			x: viewport.left,
			y: viewport.top,
			toJSON: () => ({}),
		}) as DOMRect;
	img.getBoundingClientRect = () => {
		const t = transformOf(img);
		return {
			left: viewport.left + t.x,
			top: viewport.top + t.y,
			right: viewport.left + t.x + 800 * t.s,
			bottom: viewport.top + t.y + 600 * t.s,
			width: 800 * t.s,
			height: 600 * t.s,
			x: viewport.left + t.x,
			y: viewport.top + t.y,
			toJSON: () => ({}),
		} as DOMRect;
	};
}

describe("ZoomableImage", () => {
	function render(src = "/img.png"): {
		container: HTMLElement;
		root: Root;
	} {
		// happy-dom's DOM classes do not structurally match lib.dom's; the test
		// speaks lib types, so the boundary converts once here.
		const container = window.document.createElement(
			"div",
		) as unknown as HTMLDivElement;
		window.document.body.append(container as unknown as HappyNode);
		const root = createRoot(container);
		act(() => {
			root.render(<ZoomableImage src={src} alt="Attachment, full size" />);
		});
		return { container, root };
	}

	test("renders the image and the zoom buttons", () => {
		const { container, root } = render();
		const img = container.querySelector("img");
		expect(img?.getAttribute("alt")).toBe("Attachment, full size");
		expect(img?.getAttribute("src")).toBe("/img.png");
		const buttons = [...container.querySelectorAll("button")];
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Zoom in",
			"Zoom out",
		]);
		act(() => root.unmount());
		container.remove();
	});

	test("wheel up zooms in", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		// happy-dom's WheelEvent and preventDefault are limited; a plain Event
		// with wheel fields assigned still drives the listener under test.
		const e = new window.Event("wheel", {
			bubbles: true,
		}) as unknown as Event;
		Object.assign(e, { deltaY: -240, clientX: 0, clientY: 0, deltaMode: 0 });
		act(() => {
			wrap.dispatchEvent(e);
		});
		const match = /scale\(([\d.]+)\)/.exec(img.style.transform);
		expect(match).not.toBeNull();
		expect(Number(match?.[1] ?? 0)).toBeGreaterThan(1);
		act(() => root.unmount());
		container.remove();
	});

	test("zoom in raises scale, zoom out returns to identity", () => {
		const { container, root } = render();
		const img = container.querySelector("img") as HTMLElement;
		const [zoomIn, zoomOut] = [...container.querySelectorAll("button")];
		if (zoomIn === undefined || zoomOut === undefined)
			throw new Error("zoom buttons missing");
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(/scale\(([\d.]+)\)/.exec(img.style.transform)?.[1]).not.toBe("1");
		act(() => {
			zoomOut.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(img.style.transform).toBe("translate(0px, 0px) scale(1)");
		act(() => root.unmount());
		container.remove();
	});

	test("a new src resets the transform", async () => {
		// happy-dom's DOM classes do not structurally match lib.dom's; the test
		// speaks lib types, so the boundary converts once here.
		const container = window.document.createElement(
			"div",
		) as unknown as HTMLDivElement;
		window.document.body.append(container as unknown as HappyNode);
		const root = createRoot(container);
		act(() => {
			root.render(<ZoomableImage src="/a.png" alt="Attachment, full size" />);
		});
		const img = container.querySelector("img") as HTMLElement;
		const [zoomIn] = [...container.querySelectorAll("button")];
		if (zoomIn === undefined) throw new Error("zoom button missing");
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(img.style.transform).not.toBe("translate(0px, 0px) scale(1)");
		// The reset lands in the micro task the src effect schedules; the async act
		// yields, so the reset has committed before the assertion.
		await act(async () => {
			root.render(<ZoomableImage src="/b.png" alt="Attachment, full size" />);
		});
		expect(img.style.transform).toBe("translate(0px, 0px) scale(1)");
		act(() => root.unmount());
		container.remove();
	});

	test("pan accumulates across pointer moves and persists after release", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		const [zoomIn] = [...container.querySelectorAll("button")];
		if (zoomIn === undefined) throw new Error("zoom button missing");
		movableStub(img, wrap, { left: 0, top: 0 });
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		// The + button anchors at the image's visible center: 400 - 400*1.25 = -100.
		expect(img.style.transform).toBe("translate(-100px, -75px) scale(1.25)");
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 200, 150));
		});
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 170, 130));
		});
		expect(img.style.transform).toBe("translate(-130px, -95px) scale(1.25)");
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 140, 110));
		});
		// The second move must chain from the first, not restart from the press point.
		expect(img.style.transform).toBe("translate(-160px, -115px) scale(1.25)");
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointerup", 1, 140, 110));
		});
		expect(img.style.transform).toBe("translate(-160px, -115px) scale(1.25)");
		act(() => root.unmount());
		container.remove();
	});

	test("+ zoom keeps the anchored image center across clicks", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		movableStub(img, wrap, { left: 0, top: 0 });
		const [zoomIn] = [...container.querySelectorAll("button")];
		if (zoomIn === undefined) throw new Error("zoom button missing");
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(img.style.transform).toBe("translate(-100px, -75px) scale(1.25)");
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		// The image's center point stays at client (400, 300): -225 + 400*1.5625 = 400.
		expect(img.style.transform).toBe(
			"translate(-225px, -168.75px) scale(1.5625)",
		);
		act(() => root.unmount());
		container.remove();
	});

	test("pinch zoom accumulates across move steps", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		movableStub(img, wrap, { left: 0, top: 0 });
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 100, 300));
		});
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 2, 200, 300));
		});
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 0, 300));
		});
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 2, 250, 300));
		});
		// The span doubles (100 -> 200 px) and then grows by 1.25 (200 -> 250 px),
		// so the scale is 2 * 1.25 = 2.5. The image point under the start midpoint
		// (image x 150) stays under it: x = 125 - 150*2.5 = -250, y = 300 - 300*2.5.
		expect(img.style.transform).toBe("translate(-250px, -450px) scale(2.5)");
		act(() => root.unmount());
		container.remove();
	});

	test("pinch steps compose when React has not committed the earlier ones", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		movableStub(img, wrap, { left: 0, top: 0 });
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 100, 300));
		});
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 2, 200, 300));
		});
		// Both moves batch inside one act: React commits once, so a step that read
		// the rendered box would anchor on a stale view. The result must match the
		// step-by-step gesture exactly.
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 0, 300));
			wrap.dispatchEvent(pointerEvent("pointermove", 2, 250, 300));
		});
		expect(img.style.transform).toBe("translate(-250px, -450px) scale(2.5)");
		act(() => root.unmount());
		container.remove();
	});

	test("wheel steps compose when React has not committed the earlier ones", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		const wheel = (dy: number): Event => {
			const e = new window.Event("wheel", {
				bubbles: true,
			}) as unknown as Event;
			Object.assign(e, { deltaY: dy, clientX: 0, clientY: 0, deltaMode: 0 });
			return e;
		};
		// Both wheels batch inside one act; each step must chain from the previous
		// one's applied scale, not from the last committed render.
		act(() => {
			wrap.dispatchEvent(wheel(-240));
			wrap.dispatchEvent(wheel(-240));
		});
		const match = /scale\(([\d.]+)\)/.exec(img.style.transform);
		expect(match).not.toBeNull();
		expect(Number(match?.[1] ?? 0)).toBeCloseTo(Math.exp(0.96), 8);
		act(() => root.unmount());
		container.remove();
	});

	test("wheel zoom keeps the anchored point when the dialog moved since the last zoom", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		const viewport = { left: 0, top: 0 };
		movableStub(img, wrap, viewport);
		const wheel = (dy: number, cx: number, cy: number): Event => {
			const e = new window.Event("wheel", {
				bubbles: true,
			}) as unknown as Event;
			Object.assign(e, {
				deltaY: dy,
				clientX: cx,
				clientY: cy,
				deltaMode: 0,
			});
			return e;
		};
		act(() => {
			wrap.dispatchEvent(wheel(-240, 400, 300));
		});
		const t1 = transformOf(img);
		// The dialog moves without a zoom commit; the cached-origin design kept the
		// old origin here and zoomed the wrong image point.
		viewport.left = 100;
		viewport.top = 100;
		// The image point under the cursor just before the second wheel.
		const p2x = (400 - (viewport.left + t1.x)) / t1.s;
		const p2y = (300 - (viewport.top + t1.y)) / t1.s;
		act(() => {
			wrap.dispatchEvent(wheel(-240, 400, 300));
		});
		const t2 = transformOf(img);
		expect(t2.s).toBeCloseTo(Math.exp(0.96), 9);
		// The cursor still sits over the same image point after the zoom.
		expect((400 - (viewport.left + t2.x)) / t2.s).toBeCloseTo(p2x, 9);
		expect((300 - (viewport.top + t2.y)) / t2.s).toBeCloseTo(p2y, 9);
		act(() => root.unmount());
		container.remove();
	});

	test("double-tap zoom keeps the anchored point when the dialog moved between taps", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		const viewport = { left: 0, top: 0 };
		movableStub(img, wrap, viewport);
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 400, 300));
		});
		viewport.left = 100;
		viewport.top = 100;
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 400, 300));
		});
		// The tap point (400, 300) maps to image point (300, 200) at the moved
		// origin: x = 400 - 100 - 300*2.5 = -450, y = 300 - 100 - 200*2.5 = -300.
		expect(img.style.transform).toBe("translate(-450px, -300px) scale(2.5)");
		const t = transformOf(img);
		expect((400 - (100 + t.x)) / t.s).toBeCloseTo(300, 9);
		expect((300 - (100 + t.y)) / t.s).toBeCloseTo(200, 9);
		act(() => root.unmount());
		container.remove();
	});

	test("pinch keeps the anchor when the dialog moves mid-gesture", () => {
		const { container, root } = render();
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		const viewport = { left: 0, top: 0 };
		movableStub(img, wrap, viewport);
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 1, 100, 300));
		});
		act(() => {
			img.dispatchEvent(pointerEvent("pointerdown", 2, 200, 300));
		});
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 50, 300));
			wrap.dispatchEvent(pointerEvent("pointermove", 2, 250, 300));
		});
		// The start midpoint's image point is (150, 300).
		expect(img.style.transform).toBe("translate(-150px, -300px) scale(2)");
		viewport.left = 100;
		viewport.top = 100;
		act(() => {
			wrap.dispatchEvent(pointerEvent("pointermove", 1, 0, 300));
			wrap.dispatchEvent(pointerEvent("pointermove", 2, 250, 300));
		});
		// The midpoint moved to (125, 300) in the moved dialog; the start anchor
		// follows: x = 125 - 100 - 150*2.5 = -350, y = 300 - 100 - 300*2.5 = -550.
		expect(img.style.transform).toBe("translate(-350px, -550px) scale(2.5)");
		const t = transformOf(img);
		expect((125 - (100 + t.x)) / t.s).toBeCloseTo(150, 9);
		expect((300 - (100 + t.y)) / t.s).toBeCloseTo(300, 9);
		act(() => root.unmount());
		container.remove();
	});

	test("wheel zoom right after a src change anchors at the true layout origin", async () => {
		// The reset race: the src effect resets the applied zoom before React
		// commits the reset transform. A wheel event in that interval once mixed
		// the old translation into the layout origin and shifted the anchor.
		const container = window.document.createElement(
			"div",
		) as unknown as HTMLDivElement;
		window.document.body.append(container as unknown as HappyNode);
		const root = createRoot(container);
		const fireRef: { current: () => void } = { current: () => {} };
		function Harness({ src }: { src: string }) {
			// The parent's passive effect runs after the child's src effect in the
			// same flush, so a wheel dispatched here sees the reset ref while the
			// reset transform is not committed yet.
			useEffect(() => {
				fireRef.current();
			}, [src]);
			return <ZoomableImage src={src} alt="Attachment, full size" />;
		}
		act(() => {
			root.render(<Harness src="/a.png" />);
		});
		const wrap = container.querySelector(".zoomable") as HTMLElement;
		const img = container.querySelector("img") as HTMLElement;
		movableStub(img, wrap, { left: 0, top: 0 });
		const [zoomIn] = [...container.querySelectorAll("button")];
		if (zoomIn === undefined) throw new Error("zoom button missing");
		act(() => {
			zoomIn.dispatchEvent(
				new window.Event("click", { bubbles: true }) as unknown as Event,
			);
		});
		expect(img.style.transform).toBe("translate(-100px, -75px) scale(1.25)");
		const wheel = (dy: number, cx: number, cy: number): Event => {
			const e = new window.Event("wheel", {
				bubbles: true,
			}) as unknown as Event;
			Object.assign(e, {
				deltaY: dy,
				clientX: cx,
				clientY: cy,
				deltaMode: 0,
			});
			return e;
		};
		let fired = false;
		await act(async () => {
			root.render(<Harness src="/b.png" />);
			fireRef.current = () => {
				if (fired) return;
				fired = true;
				wrap.dispatchEvent(wheel(-240, 400, 300));
			};
		});
		expect(fired).toBe(true);
		// The wheel may zoom the old state while it is still paired with the DOM,
		// but the src reset wins the race: the new screenshot starts unzoomed, so
		// the stale-origin anchor the old code computed can never survive into the
		// state the user sees.
		expect(img.style.transform).toBe("translate(0px, 0px) scale(1)");
		act(() => root.unmount());
		container.remove();
	});
});

describe("Modal native close", () => {
	test("reopens after native close while dismissal is disabled and closes normally after release", async () => {
		const container = window.document.createElement(
			"div",
		) as unknown as HTMLDivElement;
		window.document.body.append(container as unknown as HappyNode);
		const root = createRoot(container);
		let closes = 0;
		const render = (dismissible: boolean): void => {
			root.render(
				<Modal
					label="Busy operation"
					dismissible={dismissible}
					onClose={() => {
						closes += 1;
					}}
				>
					<p>Save project</p>
				</Modal>,
			);
		};
		try {
			await act(async () => {
				render(false);
			});
			const dialog = container.querySelector("dialog");
			if (dialog === null) throw new Error("no modal dialog");
			expect(dialog.open).toBe(true);
			for (let attempt = 0; attempt < 2; attempt += 1) {
				await act(async () => {
					dialog.open = false;
					dialog.dispatchEvent(new window.Event("close") as unknown as Event);
				});
				expect(dialog.open).toBe(true);
				expect(closes).toBe(0);
			}
			await act(async () => {
				render(true);
			});
			await act(async () => {
				dialog.close();
			});
			expect(dialog.open).toBe(false);
			expect(closes).toBe(1);
		} finally {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		}
	});
});

test("Skeleton renders a labelled status region in the asked shape", () => {
	const html = renderToStaticMarkup(
		<Skeleton rows={2} shape="list" label="Loading the model list" />,
	);
	expect(html).toContain('role="status"');
	expect(html).toContain('aria-label="Loading the model list"');
	expect(html).toContain('data-shape="list"');
	// Two list rows: two bones, no label/field pairs.
	expect(html.match(/skeleton-bone/g)).toHaveLength(2);
	const pairs = renderToStaticMarkup(
		<Skeleton rows={2} shape="rows" label="Loading the model roles" />,
	);
	// Each definition row is a label stub plus a field stub.
	expect(pairs.match(/skeleton-bone/g)).toHaveLength(4);
});

test("LiveElapsed ticks the elapsed duration, then the status words and the estimate", () => {
	const now = Date.now();
	// 65s in: one unit, floored. The static render needs no timer.
	expect(renderToStaticMarkup(<LiveElapsed since={now - 65_000} />)).toContain(
		"1m",
	);
	// The status words and the median estimate ride the same line, mutation-run style.
	expect(
		renderToStaticMarkup(
			<LiveElapsed
				since={now - 65_000}
				status="running"
				etaMs={65_000 + 4 * 60_000 + 30_000}
			/>,
		),
	).toContain("1m · running · about 4m left");
	// No etaMs (thin history): elapsed and status only.
	expect(
		renderToStaticMarkup(<LiveElapsed since={now - 65_000} status="running" />),
	).toContain("1m · running");
	// A spent median renders no estimate, and an empty status no separator.
	expect(
		renderToStaticMarkup(
			<LiveElapsed since={now - 65_000} status="" etaMs={60_000} />,
		),
	).toContain("1m");
	expect(
		renderToStaticMarkup(
			<LiveElapsed since={now - 65_000} status="" etaMs={60_000} />,
		),
	).not.toContain("·");
});

describe("interviewMsg", () => {
	test("each route verdict maps to its notice; unknown text passes through", () => {
		expect(interviewMsg("queued")).toBe(
			"Rules interview queued as a card - it starts shortly and asks its questions on the card.",
		);
		expect(interviewMsg("running")).toBe(
			"A rules task is already live - it asks its questions on the card.",
		);
		expect(interviewMsg("not-needed")).toBe(
			"AGENTS.md found - no interview needed.",
		);
		// OTTR-1065 removed the "gitless" verdict: no route answers with it any more.
		expect(interviewMsg("standalone")).toBe("standalone");
	});
});

describe("httpStatusWords and httpNextStep", () => {
	test("known statuses map to their words", () => {
		expect(httpStatusWords(400)).toBe("invalid request");
		expect(httpStatusWords(401)).toBe("not signed in");
		expect(httpStatusWords(403)).toBe("refused");
		expect(httpStatusWords(404)).toBe("not found");
		expect(httpStatusWords(409)).toBe("conflict");
		expect(httpStatusWords(413)).toBe("too large");
		expect(httpStatusWords(429)).toBe("too many requests");
		expect(httpStatusWords(500)).toBe("server error");
		expect(httpStatusWords(502)).toBe("bad gateway");
		expect(httpStatusWords(503)).toBe("unavailable");
		expect(httpStatusWords(504)).toBe("gateway timeout");
	});
	test("unknown statuses fall back to status n", () => {
		expect(httpStatusWords(418)).toBe("status 418");
		expect(httpStatusWords(599)).toBe("status 599");
	});
	test("next steps match the status", () => {
		expect(httpNextStep(401)).toBe("Sign in again.");
		expect(httpNextStep(403)).toBe("Check the board token's access.");
		expect(httpNextStep(404)).toBe("Refresh the board; it may be gone.");
		expect(httpNextStep(409)).toBe("Refresh and try again.");
		expect(httpNextStep(500)).toBe(
			"Try again; if it repeats, the server log has the reason.",
		);
		expect(httpNextStep(599)).toBe(
			"Try again; if it repeats, the server log has the reason.",
		);
		expect(httpNextStep(400)).toBe("Check the value and try again.");
		expect(httpNextStep(429)).toBe("Check the value and try again.");
	});
});

describe("httpProblem", () => {
	test("a JSON string error field wins verbatim", async () => {
		const res = new Response('{"error":"boom: bad roles"}', { status: 400 });
		expect(await httpProblem(res, "Save")).toBe("boom: bad roles");
	});
	test("a non-JSON body names what, the status words and the next step", async () => {
		const res = new Response("<html>oops</html>", { status: 503 });
		const message = await httpProblem(res, "Save the roles");
		expect(message).toContain("Save the roles failed");
		expect(message).toContain("503");
		expect(message).toContain("unavailable");
		expect(message).toContain(
			"Try again; if it repeats, the server log has the reason.",
		);
	});
});

describe("unwrap", () => {
	test("a non-JSON 500 names the path, the status words and the next step", async () => {
		const res = new Response("nope", { status: 500 });
		Object.defineProperty(res, "url", {
			value: "http://localhost/api/models/roles",
		});
		const err = await unwrap(res).then(
			() => null,
			(e: unknown) => e as Error,
		);
		expect(err?.message).toContain("/api/models/roles");
		expect(err?.message).toContain("500");
		expect(err?.message).toContain("server error");
		expect(err?.message).toContain(
			"Try again; if it repeats, the server log has the reason.",
		);
	});
	test("a JSON error body still wins verbatim", async () => {
		const res = new Response('{"error":"kept verbatim"}', { status: 400 });
		const err = await unwrap(res).then(
			() => null,
			(e: unknown) => e as Error,
		);
		expect(err?.message).toBe("kept verbatim");
	});
});

describe("useInstantSave reason", () => {
	type Captured = InstantSave & { run: InstantSave["run"] };
	let latest: Captured | undefined;
	function Probe({ act }: { act: Act }) {
		latest = useInstantSave(act) as Captured;
		return null;
	}
	// happy-dom's DOM classes do not structurally match lib.dom's; the boundary
	// converts once here, like settings.test.tsx does.
	function render(hookAct: Act): { root: Root; container: HTMLDivElement } {
		const container = window.document.createElement(
			"div",
		) as unknown as HTMLDivElement;
		window.document.body.append(container as unknown as HappyNode);
		const root = createRoot(container);
		act(() => {
			root.render(<Probe act={hookAct} />);
		});
		return { root, container };
	}
	const failAct: Act = async (fn, onError) => {
		try {
			await fn();
			return true;
		} catch (err) {
			onError?.(err instanceof Error ? err.message : String(err));
			return false;
		}
	};
	const silentAct: Act = async (fn) => {
		try {
			await fn();
		} catch {
			// act reports the failure without a message, like the real act can.
		}
		return false;
	};
	function teardown(root: Root, container: HTMLDivElement): void {
		act(() => root.unmount());
		container.remove();
	}

	test("a failed run sets reason and still fires the caller's onError", async () => {
		const { root, container } = render(failAct);
		const seen: string[] = [];
		await act(async () => {
			latest?.run(
				() => Promise.reject(new Error("boom")),
				undefined,
				(m) => seen.push(m),
			);
		});
		expect(latest?.reason).toBe("boom");
		expect(seen).toEqual(["boom"]);
		expect(latest?.failed).toBe(true);
		teardown(root, container);
	});

	test("a following successful run clears reason", async () => {
		const { root, container } = render(failAct);
		await act(async () => {
			latest?.run(() => Promise.reject(new Error("boom")));
		});
		expect(latest?.reason).toBe("boom");
		await act(async () => {
			latest?.run(() => Promise.resolve());
		});
		expect(latest?.reason).toBeNull();
		teardown(root, container);
	});

	test("a failing run whose act reports no message leaves reason null", async () => {
		const { root, container } = render(silentAct);
		await act(async () => {
			latest?.run(() => Promise.reject(new Error("boom")));
		});
		expect(latest?.failed).toBe(true);
		expect(latest?.reason).toBeNull();
		teardown(root, container);
	});
});

describe("ModelMenuBody unavailable rows (OTTR-1524)", () => {
	test("renders the row disabled with a tag and the reason, and a click picks nothing", async () => {
		const picks: string[] = [];
		const menu: ModelMenu = {
			popId: "mm",
			anchor: "--mm",
			trigger: { current: null },
			search: { current: null },
			arrowOpen: { current: false },
			setOpen: () => {},
			keys: () => {},
			openFromTrigger: () => {},
			close: () => {},
		};
		const why = "Worker w1 cannot start z/slow.";
		const el = document.createElement("div");
		document.body.appendChild(el);
		const root: Root = createRoot(el as unknown as Element);
		await act(async () => {
			root.render(
				<ModelMenuBody
					menu={menu}
					query=""
					setQuery={() => {}}
					rows={[
						{
							key: "z/slow",
							label: "Slow",
							selector: "z/slow",
							pressed: false,
							unavailable: why,
						},
						{
							key: "z/fast",
							label: "Fast",
							selector: "z/fast",
							pressed: false,
						},
					]}
					shown={2}
					total={2}
					onPick={(s) => picks.push(s)}
				/>,
			);
		});
		const [slow, fast] = [
			...el.querySelectorAll("button.model-option"),
		] as unknown as HTMLButtonElement[];
		expect(slow!.disabled).toBe(true);
		expect(slow!.getAttribute("aria-disabled")).toBe("true");
		expect(slow!.getAttribute("title")).toBe(why);
		expect(slow!.textContent).toContain("unavailable");
		const hint = document.getElementById(
			slow!.getAttribute("aria-describedby")!,
		);
		expect(hint?.textContent).toBe(why);
		expect(fast!.disabled).toBe(false);
		const onClickOf = (b: HTMLButtonElement) =>
			(b as unknown as Record<string, { onClick: () => void }>)[
				Object.keys(b).find((k) => k.startsWith("__reactProps$"))!
			]!.onClick;
		await act(async () => {
			onClickOf(slow!)();
			onClickOf(fast!)();
		});
		expect(picks).toEqual(["z/fast"]);
		await act(async () => root.unmount());
		el.remove();
	});
});

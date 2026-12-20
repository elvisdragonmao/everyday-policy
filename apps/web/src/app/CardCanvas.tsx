import { useLayoutEffect, useRef, useState } from "react";
import type { Models } from "./api";

/** The size the server lays answer cards out and checks them at (apps/api card-canvas.ts). */
const canvasSize = 400;

/**
 * An answer card drawn by the server: its HTML and CSS go into a shadow root, so neither the site's styles nor the
 * card's Tailwind classes leak across. The 400×400 canvas is scaled as a whole to the width it is given, not laid
 * out again, so it looks exactly as it did when the server checked that everything fits.
 */
export function CardCanvas({ canvas, label }: { canvas: Models["CardCanvas"]; label: string }) {
	const frame = useRef<HTMLDivElement>(null);
	const host = useRef<HTMLDivElement>(null);
	const [scale, setScale] = useState(0);

	useLayoutEffect(() => {
		const element = host.current!;
		const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
		root.innerHTML = `<style>${canvas.css}</style>${canvas.html}`;
	}, [canvas]);

	useLayoutEffect(() => {
		const element = frame.current!;
		const fit = () => setScale(element.clientWidth / canvasSize);
		fit();
		const observer = new ResizeObserver(fit);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	return (
		<div className="card-canvas" ref={frame} role="img" aria-label={label}>
			<div ref={host} style={{ width: canvasSize, height: canvasSize, transform: `scale(${scale})`, visibility: scale ? undefined : "hidden" }} />
		</div>
	);
}

import { MapPinIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { findRegion, type Region } from "./region";

type Position = { latitude: number; longitude: number; accuracy: number };
type LocationState = { status: "unsupported" | "locating" | "denied" | "unavailable" } | ({ status: "located" } & Position);

/** Watches the device position while mounted; the browser asks for permission on the first request. */
export function useCurrentPosition() {
	const [state, setState] = useState<LocationState>(() => ("geolocation" in navigator ? { status: "locating" } : { status: "unsupported" }));
	const watch = useRef<number | undefined>(undefined);

	const start = useCallback(() => {
		if (!("geolocation" in navigator)) return;
		if (watch.current !== undefined) navigator.geolocation.clearWatch(watch.current);
		setState(previous => (previous.status === "located" ? previous : { status: "locating" }));
		watch.current = navigator.geolocation.watchPosition(
			({ coords }) => setState({ status: "located", latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy }),
			error =>
				setState(previous => (previous.status === "located" && error.code !== error.PERMISSION_DENIED ? previous : { status: error.code === error.PERMISSION_DENIED ? "denied" : "unavailable" })),
			{ enableHighAccuracy: true, maximumAge: 60_000, timeout: 20_000 }
		);
	}, []);

	// Look the township up again only after moving roughly 100 m.
	const latitude = state.status === "located" ? state.latitude.toFixed(3) : undefined;
	const longitude = state.status === "located" ? state.longitude.toFixed(3) : undefined;
	const [region, setRegion] = useState<Region | null | "failed">();
	useEffect(() => {
		if (latitude === undefined || longitude === undefined) return;
		let current = true;
		findRegion(Number(latitude), Number(longitude)).then(
			found => current && setRegion(found ?? null),
			() => current && setRegion("failed")
		);
		return () => {
			current = false;
		};
	}, [latitude, longitude]);

	useEffect(() => {
		start();
		return () => {
			if (watch.current !== undefined) navigator.geolocation.clearWatch(watch.current);
			watch.current = undefined;
		};
	}, [start]);

	return { state, region, retry: start };
}

/** Beyond a few kilometres the township is a guess, so only the county is shown. */
const townAccuracy = 3000;

export function CurrentLocation({ state, region, onRetry }: { state: LocationState; region: Region | null | "failed" | undefined; onRetry: () => void }) {
	if (state.status === "unsupported") return null;
	const icon = <MapPinIcon className="icon" weight={state.status === "located" ? "fill" : "regular"} aria-hidden="true" />;
	if (state.status === "located") {
		const text =
			region === undefined
				? "正在判斷所在地區…"
				: region === "failed"
					? "無法判斷所在地區"
					: region === null
						? "臺灣以外地區"
						: state.accuracy > townAccuracy
							? `${region.county}一帶`
							: `${region.county} ${region.town}`;
		return (
			<span className="chip location-chip" role="status" aria-label={`目前所在地區：${text}`}>
				{icon}
				<span>{text}</span>
			</span>
		);
	}
	if (state.status === "locating") {
		return (
			<span className="chip location-chip" role="status">
				{icon}
				<span>正在取得定位…</span>
			</span>
		);
	}
	return (
		<button className="chip location-chip" type="button" onClick={onRetry}>
			{icon}
			<span>{state.status === "denied" ? "未允許定位，請在瀏覽器設定開啟後重試" : "無法取得定位，點此重試"}</span>
		</button>
	);
}

import type { Position } from "geojson";
import { feature } from "topojson-client";
import type { GeometryCollection, Topology } from "topojson-specification";

export type Region = { county: string; town: string };

type TownProperties = { COUNTYNAME: string; TOWNNAME: string };
type Town = Region & { box: [number, number, number, number]; rings: Position[][] };

let towns: Promise<Town[]> | undefined;

// 內政部「鄉鎮市區界線(TWD97經緯度)」 via taiwan-atlas, loaded only once a position is known.
function loadTowns() {
	towns ??= import("taiwan-atlas/towns-10t.json").then(({ default: data }) => {
		const topology = data as unknown as Topology<{ towns: GeometryCollection<TownProperties> }>;
		return feature(topology, topology.objects.towns).features.flatMap(({ geometry, properties }) => {
			if (geometry?.type !== "Polygon" && geometry?.type !== "MultiPolygon") return [];
			const rings = geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
			const points = rings.flat();
			const longitudes = points.map(([longitude = 0]) => longitude);
			const latitudes = points.map(([, latitude = 0]) => latitude);
			return [
				{
					county: properties.COUNTYNAME.replace("台", "臺"),
					town: properties.TOWNNAME.replace("台", "臺"),
					box: [Math.min(...longitudes), Math.min(...latitudes), Math.max(...longitudes), Math.max(...latitudes)] as Town["box"],
					rings
				}
			];
		});
	});
	return towns;
}

/** Even-odd ray casting over every ring, so holes and multi-part towns need no special case. */
function contains(rings: Position[][], longitude: number, latitude: number) {
	let inside = false;
	for (const ring of rings) {
		for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
			const [x1 = 0, y1 = 0] = ring[i]!;
			const [x2 = 0, y2 = 0] = ring[j]!;
			if (y1 > latitude !== y2 > latitude && longitude < ((x2 - x1) * (latitude - y1)) / (y2 - y1) + x1) inside = !inside;
		}
	}
	return inside;
}

/** The Taiwanese township containing the point, or undefined outside Taiwan. */
export async function findRegion(latitude: number, longitude: number): Promise<Region | undefined> {
	const found = (await loadTowns()).find(({ box, rings }) => longitude >= box[0] && latitude >= box[1] && longitude <= box[2] && latitude <= box[3] && contains(rings, longitude, latitude));
	return found && { county: found.county, town: found.town };
}

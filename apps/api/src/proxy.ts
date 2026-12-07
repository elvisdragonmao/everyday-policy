import type { FastifyRequest } from "fastify";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

function address(ip: string) {
	return ip.replace(/^::ffff:/i, "");
}

export async function loadProxy(host?: string) {
	const hops = host ? await lookup(host, { all: true }).catch(() => []) : [];
	const trusted = new Set(hops.map(hop => address(hop.address)));
	const edge = new BlockList();
	if (trusted.size) {
		await Promise.all(
			[4, 6].map(async family => {
				try {
					const response = await fetch(`https://www.cloudflare.com/ips-v${family}`, { signal: AbortSignal.timeout(2000) });
					if (!response.ok) return;
					for (const line of (await response.text()).trim().split("\n")) {
						const [ip, prefix] = line.trim().split("/");
						if (ip && isIP(ip) === family && prefix && /^\d+$/.test(prefix)) {
							edge.addSubnet(ip, Number(prefix), family === 4 ? "ipv4" : "ipv6");
						}
					}
				} catch {
					// If the trusted edge list is unavailable, use the address verified by Fastify.
				}
			})
		);
	}

	return {
		// Trust only the configured ingress itself, and its immediately preceding peer.
		trustProxy: (ip: string, hop: number) => hop === 0 && trusted.has(address(ip)),
		rateKey(request: FastifyRequest) {
			const ip = address(request.ip);
			const visitor = request.headers["cf-connecting-ip"];
			if (trusted.has(address(request.raw.socket.remoteAddress ?? "")) && typeof visitor === "string" && isIP(visitor) && isIP(ip) && edge.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6"))
				return address(visitor);
			return ip;
		}
	};
}

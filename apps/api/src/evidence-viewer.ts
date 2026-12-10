/**
 * Local page that shows what policy page generation retrieves for one policy:
 * the evidence sent to the model, the full prompt, and every link that was left out.
 *
 *   pnpm evidence        → http://127.0.0.1:3100
 *
 * Development only: it reads the database without authentication and binds to localhost.
 */
import { createServer, type ServerResponse } from "node:http";
import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { isPolicyId } from "./features/policies/catalog.js";
import { collectEvidence, limits, prompt } from "./features/policies/generate.js";

const config = readConfig();
if (config.NODE_ENV === "production") throw new Error("The evidence viewer is for local development only");
const port = Number(process.env.EVIDENCE_PORT ?? 3100);
const db = createPool(config);

async function policies(query: string) {
	const { rows } = await db.query(
		`SELECT p.id::text, p.name, p.measure_type,
			(SELECT count(*) FROM policy_source ps WHERE ps.policy_id=p.id)::int AS sources,
			(SELECT count(*) FROM policy_law pl WHERE pl.policy_id=p.id)::int AS laws,
			EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id=p.id) AS generated
		FROM policy p
		WHERE $1 = '' OR p.id::text = $1 OR p.name ILIKE '%' || $1 || '%'
		ORDER BY (p.id::text = $1) DESC, generated DESC, p.id DESC LIMIT 60`,
		[query]
	);
	return rows;
}

/** Every link the policy has, so the page can show what was sent and what was left out. */
async function links(id: string) {
	const [sources, laws] = await Promise.all([
		db.query(
			`SELECT s.id::text, ps.found_by, ps.score, s.is_official AS official, COALESCE(s.link,r.url) AS url,
				COALESCE(NULLIF(s.summary,''),s.publisher,r.source_name) AS title, s.publisher, s.published_at::text AS date,
				r.source_name, (SELECT count(*) FROM chunk c WHERE c.owner_type='source' AND c.owner_id=s.id)::int AS chunks
			FROM policy_source ps JOIN source s ON s.id=ps.source_id LEFT JOIN raw_document r ON r.id=s.raw_document_id
			WHERE ps.policy_id=$1 ORDER BY ps.found_by, ps.score DESC NULLS LAST, s.id`,
			[id]
		),
		db.query(
			`SELECT 'law-' || l.id AS id, l.name, pl.found_by, pl.score, pl.articles, l.abandoned, l.moj_pcode IS NOT NULL AS citable
			FROM policy_law pl JOIN law l ON l.id=pl.law_id
			WHERE pl.policy_id=$1 ORDER BY (pl.found_by='manual') DESC, pl.score DESC NULLS LAST, cardinality(pl.articles) DESC, l.id`,
			[id]
		)
	]);
	return { sources: sources.rows, laws: laws.rows };
}

async function evidence(id: string) {
	const started = performance.now();
	const [collected, all] = await Promise.all([collectEvidence(db, id), links(id)]);
	const asOf = new Date().toISOString().slice(0, 10);
	const text = prompt(collected, asOf);
	return {
		policy: { id, name: collected.row.name, measureType: collected.row.measure_type, shortSummary: collected.row.short_summary },
		limits,
		evidence: collected.evidence,
		documents: collected.documents,
		links: all,
		prompt: text,
		promptChars: text.length,
		ms: Math.round(performance.now() - started)
	};
}

function send(response: ServerResponse, status: number, type: string, body: string) {
	response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
	response.end(body);
}

const server = createServer(async (request, response) => {
	const url = new URL(request.url ?? "/", "http://localhost");
	try {
		if (url.pathname === "/") return send(response, 200, "text/html; charset=utf-8", page);
		if (url.pathname === "/api/policies") return send(response, 200, "application/json", JSON.stringify(await policies((url.searchParams.get("q") ?? "").trim())));
		if (url.pathname === "/api/evidence") {
			const id = url.searchParams.get("id") ?? "";
			if (!isPolicyId(id)) return send(response, 400, "application/json", JSON.stringify({ error: "Expected a numeric policy ID" }));
			return send(response, 200, "application/json", JSON.stringify(await evidence(id)));
		}
		send(response, 404, "text/plain", "Not found");
	} catch (error) {
		send(response, 500, "application/json", JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
	}
});

server.listen(port, "127.0.0.1", () => console.info(`Evidence viewer: http://127.0.0.1:${port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close(() => void db.end()));

const page = /* html */ `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Evidence viewer · 日常政策所</title>
<style>
	:root { color-scheme: light dark; --bg: #f7f7f5; --panel: #fff; --line: #e2e2dd; --muted: #6b6b66; --text: #1d1d1b; --accent: #2b6cb0;
		--own: #2f855a; --related: #2b6cb0; --law: #805ad5; --social: #c05621; --off: #a0a09a; }
	@media (prefers-color-scheme: dark) { :root { --bg: #161615; --panel: #1f1f1d; --line: #33332f; --muted: #9a9a93; --text: #ececea; --accent: #63b3ed; } }
	* { box-sizing: border-box; }
	body { margin: 0; font: 14px/1.55 system-ui, -apple-system, "PingFang TC", "Noto Sans TC", sans-serif; background: var(--bg); color: var(--text);
		display: grid; grid-template-columns: 320px 1fr; height: 100vh; }
	aside { border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
	aside header { padding: 14px; border-bottom: 1px solid var(--line); }
	aside h1 { font-size: 15px; margin: 0 0 8px; }
	input[type=search] { width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--text); font: inherit; }
	#list { overflow: auto; flex: 1; }
	#list button { all: unset; box-sizing: border-box; display: block; width: 100%; padding: 9px 14px; border-bottom: 1px solid var(--line); cursor: pointer; }
	#list button:hover, #list button[aria-current=true] { background: color-mix(in srgb, var(--accent) 12%, transparent); }
	#list .name { display: block; }
	#list .meta { color: var(--muted); font-size: 12px; }
	main { overflow: auto; padding: 20px 28px 60px; min-width: 0; }
	h2 { font-size: 20px; margin: 0 0 4px; }
	h3 { font-size: 15px; margin: 28px 0 10px; display: flex; gap: 8px; align-items: baseline; }
	h3 small { color: var(--muted); font-weight: normal; }
	.muted { color: var(--muted); }
	.stats { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
	.stat { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; min-width: 110px; }
	.stat b { display: block; font-size: 18px; }
	.stat span { color: var(--muted); font-size: 12px; }
	.bar { display: flex; height: 10px; border-radius: 5px; overflow: hidden; background: var(--line); margin: 6px 0 2px; }
	.bar div { height: 100%; }
	.legend { display: flex; gap: 14px; font-size: 12px; color: var(--muted); flex-wrap: wrap; }
	.legend i { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
	.card { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--c, var(--line)); border-radius: 8px; padding: 10px 14px; margin-bottom: 10px; }
	.card .head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
	.card .title { font-weight: 600; }
	.tag { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: color-mix(in srgb, var(--c, var(--muted)) 18%, transparent); color: var(--c, var(--muted)); font-weight: 600; }
	.warn { color: #c53030; font-size: 12px; }
	.passage { white-space: pre-wrap; background: var(--bg); border-radius: 6px; padding: 8px 10px; margin-top: 8px; font-size: 13px; }
	details summary { cursor: pointer; color: var(--accent); font-size: 13px; margin-top: 6px; }
	table { border-collapse: collapse; width: 100%; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; font-size: 13px; }
	th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
	th { color: var(--muted); font-weight: 600; font-size: 12px; }
	tr.sent td:first-child { box-shadow: inset 3px 0 var(--own); }
	tr.unsent { color: var(--muted); }
	td.num { text-align: right; font-variant-numeric: tabular-nums; }
	a { color: var(--accent); }
	pre.prompt { white-space: pre-wrap; word-break: break-all; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px; font-size: 12px; max-height: 70vh; overflow: auto; }
	button.copy { font: inherit; font-size: 12px; padding: 3px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); color: var(--text); cursor: pointer; }
	.empty { color: var(--muted); padding: 40px 0; }
	.filters { display: flex; gap: 12px; font-size: 13px; margin-bottom: 8px; color: var(--muted); }
</style>
</head>
<body>
<aside>
	<header>
		<h1>Evidence viewer</h1>
		<input id="q" type="search" placeholder="Policy name or ID" autofocus>
	</header>
	<div id="list"></div>
</aside>
<main id="main"><p class="empty">Choose a policy to see what page generation sends to the model.</p></main>
<script>
const colors = { own: "var(--own)", related: "var(--related)", law: "var(--law)", social: "var(--social)" };
const labels = { own: "own · 官方本文", related: "related · 相關官方文件", law: "law · 法規", social: "social · 社群" };

function h(tag, attrs, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (value == null || value === false) continue;
		if (key === "style") el.style.cssText = value;
		else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
		else el.setAttribute(key, value === true ? "" : value);
	}
	for (const child of children.flat()) if (child != null && child !== false) el.append(child instanceof Node ? child : String(child));
	return el;
}
const chars = list => list.reduce((sum, text) => sum + text.length, 0);
const fmt = n => n.toLocaleString("en-US");
const score = s => (s == null ? "—" : Number(s).toFixed(3));
const link = (url, text) => (url && /^https?:/i.test(url) ? h("a", { href: url, target: "_blank", rel: "noreferrer" }, text ?? url) : text ?? "");

async function json(url) {
	const response = await fetch(url);
	const body = await response.json();
	if (!response.ok) throw new Error(body.error ?? response.statusText);
	return body;
}

let current = location.hash.slice(1);
let searchTimer;
async function search() {
	const list = document.getElementById("list");
	try {
		const rows = await json("/api/policies?q=" + encodeURIComponent(document.getElementById("q").value));
		list.replaceChildren(...rows.map(row => h("button", { "aria-current": String(row.id === current), onclick: () => show(row.id) },
			h("span", { class: "name" }, row.name),
			h("span", { class: "meta" }, "#" + row.id + " · " + row.sources + " sources · " + row.laws + " laws" + (row.generated ? " · page ✓" : "") + (row.measure_type ? " · " + row.measure_type : ""))
		)));
		if (!rows.length) list.replaceChildren(h("p", { class: "empty", style: "padding:14px" }, "No policies match."));
	} catch (error) {
		list.replaceChildren(h("p", { class: "warn", style: "padding:14px" }, error.message));
	}
}
document.getElementById("q").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 200); });

async function show(id) {
	current = id;
	history.replaceState(null, "", "#" + id);
	document.querySelectorAll("#list button").forEach(b => b.setAttribute("aria-current", String(b.querySelector(".meta").textContent.startsWith("#" + id + " "))));
	const main = document.getElementById("main");
	main.replaceChildren(h("p", { class: "empty" }, "Collecting evidence for #" + id + "…"));
	try {
		render(await json("/api/evidence?id=" + id));
	} catch (error) {
		main.replaceChildren(h("p", { class: "warn" }, "#" + id + ": " + error.message));
	}
}

function render(data) {
	const { policy, evidence, documents, links, limits } = data;
	const byType = type => evidence.sources.filter(s => s.type === type);
	const sent = new Set(evidence.sources.map(s => s.id));
	const types = ["own", "related", "law", "social"];
	const sizes = Object.fromEntries(types.map(t => [t, chars(byType(t).flatMap(s => s.passages))]));
	const passageTotal = Object.values(sizes).reduce((a, b) => a + b, 0) || 1;
	const docUrl = new Map(documents.map(d => [d.id, d]));

	const caps = { own: limits.ownDocuments, related: limits.related, law: limits.laws, social: limits.social };
	const sections = types.map(type => {
		const items = byType(type);
		return h("section", null,
			h("h3", null, h("span", { class: "tag", style: "--c:" + colors[type] }, type), labels[type].split(" · ")[1],
				h("small", null, items.length + " / " + caps[type] + " · " + fmt(sizes[type]) + " chars")),
			items.length ? items.map(source => card(source, type, docUrl.get(source.id))) : h("p", { class: "muted" }, "Nothing retrieved.")
		);
	});

	const statistics = h("section", null,
		h("h3", null, "Statistics", h("small", null, evidence.statistics.length + " / " + limits.statistics)),
		evidence.statistics.length
			? h("table", null, h("tr", null, ["Name", "Value", "Unit", "Period", "Source"].map(t => h("th", null, t))),
				evidence.statistics.map(s => h("tr", null, h("td", null, s.name), h("td", { class: "num" }, fmt(s.number)), h("td", null, s.unit ?? ""), h("td", null, s.period ?? ""),
					h("td", null, link(docUrl.get(s.sourceId)?.url, s.sourceId)))))
			: h("p", { class: "muted" }, "None."));
	const events = h("section", null,
		h("h3", null, "Events", h("small", null, evidence.events.length + " / " + limits.events)),
		evidence.events.length
			? h("table", null, h("tr", null, ["Stage", "Date", "Source"].map(t => h("th", null, t))),
				evidence.events.map(e => h("tr", null, h("td", null, e.stage), h("td", null, e.date ?? ""), h("td", null, link(docUrl.get(e.sourceId)?.url, e.sourceId)))))
			: h("p", { class: "muted" }, "None."));
	const related = h("section", null,
		h("h3", null, "Related policies", h("small", null, evidence.relatedPolicies.length + " / " + limits.relatedPolicies + " · only ones with a generated page")),
		evidence.relatedPolicies.length
			? h("ul", null, evidence.relatedPolicies.map(p => h("li", null, h("a", { href: "#" + p.id, onclick: event => { event.preventDefault(); show(p.id); } }, p.title), " #" + p.id)))
			: h("p", { class: "muted" }, "None."));

	main.replaceChildren(
		h("h2", null, policy.name),
		h("div", { class: "muted" }, "#" + policy.id + (policy.measureType ? " · " + policy.measureType : "") + " · collected in " + data.ms + " ms"),
		policy.shortSummary ? h("p", null, policy.shortSummary) : null,
		h("div", { class: "stats" },
			stat(fmt(data.promptChars), "prompt chars"),
			stat(evidence.sources.length, "sources sent"),
			stat(links.sources.length, "sources linked"),
			stat(links.laws.length, "laws linked"),
			stat(documents.length, "citable documents")),
		h("div", { class: "bar" }, types.map(t => h("div", { style: "background:" + colors[t] + ";width:" + (100 * sizes[t] / passageTotal) + "%", title: t + ": " + fmt(sizes[t]) + " chars" }))),
		h("div", { class: "legend" }, types.map(t => h("span", null, h("i", { style: "background:" + colors[t] }), t + " " + fmt(sizes[t])))),
		sections,
		statistics,
		events,
		related,
		linkTable(links, sent),
		lawTable(links.laws, sent),
		promptSection(data.prompt)
	);
}

function stat(value, label) {
	return h("div", { class: "stat" }, h("b", null, value), h("span", null, label));
}

function card(source, type, doc) {
	const total = chars(source.passages);
	return h("div", { class: "card", style: "--c:" + colors[type] },
		h("div", { class: "head" },
			h("span", { class: "title" }, link(doc?.url, source.title)),
			h("span", { class: "muted" }, source.id + (doc?.publisher ? " · " + doc.publisher : "") + (doc?.date ? " · " + doc.date : "")),
			h("span", { class: "muted" }, source.passages.length + " passages · " + fmt(total) + " chars")),
		!source.passages.length ? h("div", { class: "warn" }, type === "own" ? "No text sent: the own-text budget was used up by earlier documents, or the source has no chunks." : "No passages sent.") : null,
		source.passages.length
			? h("details", { open: source.passages.length <= 3 || null },
				h("summary", null, "Show passages"),
				source.passages.map((text, i) => h("div", { class: "passage" }, h("span", { class: "muted" }, "[" + (i + 1) + "] "), text)))
			: null
	);
}

function linkTable(links, sent) {
	const rows = links.sources;
	let onlyUnsent = false;
	const body = h("tbody");
	const fill = () => body.replaceChildren(...rows.filter(r => !onlyUnsent || !sent.has(r.id)).map(r =>
		h("tr", { class: sent.has(r.id) ? "sent" : "unsent" },
			h("td", null, sent.has(r.id) ? "✓" : ""),
			h("td", null, r.id),
			h("td", null, r.found_by),
			h("td", { class: "num" }, score(r.score)),
			h("td", null, r.official ? "official" : "social"),
			h("td", null, link(r.url, r.title ?? r.url)),
			h("td", null, r.source_name ?? ""),
			h("td", null, r.date ?? ""),
			h("td", { class: "num" }, r.chunks))));
	fill();
	return h("section", null,
		h("h3", null, "All linked sources", h("small", null, rows.length + " links · ✓ = sent to the model")),
		h("div", { class: "filters" }, h("label", null, h("input", { type: "checkbox", onchange: e => { onlyUnsent = e.target.checked; fill(); } }), " Only show sources not sent")),
		h("table", null, h("thead", null, h("tr", null, ["Sent", "ID", "found_by", "Score", "Kind", "Title", "Crawler source", "Date", "Chunks"].map(t => h("th", null, t)))), body));
}

function lawTable(laws, sent) {
	return h("section", null,
		h("h3", null, "All linked laws", h("small", null, laws.length + " links")),
		laws.length
			? h("table", null, h("tr", null, ["Sent", "Law", "found_by", "Score", "Articles", "Note"].map(t => h("th", null, t))),
				laws.map(l => h("tr", { class: sent.has(l.id) ? "sent" : "unsent" },
					h("td", null, sent.has(l.id) ? "✓" : ""), h("td", null, l.name), h("td", null, l.found_by), h("td", { class: "num" }, score(l.score)),
					h("td", null, (l.articles ?? []).join("、")), h("td", null, l.abandoned ? "abandoned" : !l.citable ? "no pcode" : ""))))
			: h("p", { class: "muted" }, "None."));
}

function promptSection(text) {
	const copy = h("button", { class: "copy", onclick: async () => { await navigator.clipboard.writeText(text); copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1200); } }, "Copy");
	let pretty = text;
	const split = text.indexOf("\\n\\n{");
	if (split > 0) {
		try { pretty = text.slice(0, split) + "\\n\\n" + JSON.stringify(JSON.parse(text.slice(split + 2)), null, 2); } catch {}
	}
	return h("section", null,
		h("h3", null, "Full prompt", h("small", null, fmt(text.length) + " chars, exactly as generate() sends it (JSON indented here for reading)"), copy),
		h("details", null, h("summary", null, "Show prompt"), h("pre", { class: "prompt" }, pretty)));
}

search();
if (current) show(current);
</script>
</body>
</html>`;

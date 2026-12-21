import { isPolicyCategory, pageSections, sectionAnchor } from "@everyday-policy/contracts";
import { ArrowDownIcon, ArrowRightIcon, ArrowUpIcon, BookmarkSimpleIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useParams } from "react-router-dom";
import { api, useAccount, type Models } from "./api";
import { Link, useNavigate } from "./motion";
import { BackButton, EditorialPolicyCard, Icon, SourceLabel, SourceLink, UnsplashCredit } from "./parts";
import { LaterButton } from "./Saved";

type Page = Models["PolicyPage"];
const PolicyDiagram = lazy(() => import("./PolicyDiagram"));
const chartColors = Array.from({ length: 6 }, (_, i) => `var(--chart-${i + 1})`);
const reactions = [
	{ value: "care", label: "在乎", Arrow: ArrowUpIcon },
	{ value: "indifferent", label: "不在乎", Arrow: ArrowDownIcon }
] as const;
const chapters = [
	["background", "議題背景"],
	["schemes", "法規現狀"],
	["documents", "相關文件"],
	["related", "相關公共政策"]
] as const;

type References = Map<string, { number: number; doc: Page["documents"][number] }>;

/** Number each cited document once, in the order the page first cites it, so a document cited in several places keeps one number. */
function numberReferences(page: Page): References {
	const cited = [
		...page.summary.flatMap(item => item.sourceIds),
		...page.background.flatMap(item => item.sourceIds),
		...page.backgroundCharts.flatMap(chart => chart.sourceIds),
		...page.schemes.flatMap(scheme => scheme.sourceIds)
	];
	const references: References = new Map();
	for (const id of cited) {
		const doc = page.documents.find(item => item.id === id);
		if (doc && !references.has(id)) references.set(id, { number: references.size + 1, doc });
	}
	return references;
}

function SourceLinks({ ids, references, inline = false }: { ids: string[]; references: References; inline?: boolean }) {
	const cited = [...new Set(ids)].flatMap(id => references.get(id) ?? []).sort((a, b) => a.number - b.number);
	if (!cited.length) return null;
	return (
		<span className={inline ? "source-links source-links-inline" : "source-links"}>
			{cited.map(({ doc }) => (
				<SourceLink key={doc.id} source={doc} />
			))}
		</span>
	);
}

function ChapterLink({ id, children, className }: { id: string; children: string; className?: string }) {
	const hash = "#" + id;
	return (
		<a
			href={hash}
			className={className}
			onClick={event => {
				if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
				const target = document.getElementById(id);
				if (!target) return;
				event.preventDefault();
				window.history.replaceState(window.history.state, "", hash);
				target.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
			}}
		>
			{children}
		</a>
	);
}

/** Attributes of a section that an answer can link to; the linked one is highlighted and takes focus. */
type SectionProps = { id: string; tabIndex: -1; "data-cited"?: true };

/** The chapter a section belongs to, for links whose text has changed since the answer was written. */
const chapterOf: Record<string, string> = { summary: "summary", background: "background", chart: "background", scheme: "schemes" };

/** Where a link from the chat points: the cited section, or only its chapter if the page was rewritten. */
function jumpTarget(page: Page, hash: string, excerpt: unknown) {
	const anchor = hash.slice(1);
	const chapter = chapterOf[anchor.replace(/-\d+$/, "")];
	if (!chapter || anchor === chapter) return;
	const section = pageSections(page).find(item => item.anchor === anchor);
	const same = section && (typeof excerpt !== "string" || section.excerpt === excerpt);
	return same ? { id: anchor, cited: true } : { id: chapter, cited: false };
}

function Chart({ data, references, section }: { data: Models["Chart"]; references: References; section: SectionProps }) {
	const isPie = data.kind === "pie" || data.kind === "distribution";
	const table = (
		<table aria-label={data.title}>
			{data.kind === "scatter" && (
				<thead>
					<tr>
						<th>對象</th>
						<th>{data.xAxisLabel}</th>
						<th>
							{data.title}（{data.unit}）
						</th>
					</tr>
				</thead>
			)}
			<tbody>
				{data.points.map((point, index) => (
					<tr key={point.label}>
						<th scope="row">
							{isPie && <span className="chart-swatch" style={{ backgroundColor: chartColors[index % chartColors.length] }} aria-hidden="true" />}
							{point.label}
						</th>
						{data.kind === "scatter" && <td>{point.xValue?.toLocaleString("zh-TW")}</td>}
						<td>{point.displayValue ?? point.value.toLocaleString("zh-TW")}</td>
						{isPie && <td>{point.displayShare}</td>}
					</tr>
				))}
			</tbody>
		</table>
	);
	return (
		<figure className="surface chart" {...section}>
			{data.kind === "metric" &&
				(data.headline ? (
					<strong className="chart-number">{data.headline}</strong>
				) : (
					data.points.map(point => (
						<p key={point.label}>
							{point.label} <strong className="chart-number">{point.displayValue ?? point.value}</strong>
						</p>
					))
				))}
			<figcaption>{data.title}</figcaption>
			{data.kind !== "metric" && data.headline && <strong className="chart-number">{data.headline}</strong>}
			{data.subtitle && <p>{data.subtitle}</p>}
			{data.kind !== "metric" && data.points.length > 0 && (
				<div className={isPie ? "chart-visual chart-visual-pie" : "chart-visual"}>
					<Suspense fallback={<div className="chart-plot" aria-hidden="true" />}>
						<PolicyDiagram data={data} colors={chartColors} />
					</Suspense>
					{isPie ? (
						table
					) : (
						<details className="chart-data">
							<summary>查看數據</summary>
							{table}
						</details>
					)}
				</div>
			)}
			{[data.unit, data.period, data.scope].filter(Boolean).length > 0 && <p className="metadata">{[data.unit, data.period, data.scope].filter(Boolean).join(" · ")}</p>}
			<SourceLinks ids={data.sourceIds} references={references} />
		</figure>
	);
}

function Timeline({ scheme, popup = false }: { scheme: Models["Scheme"]; popup?: boolean }) {
	return (
		<ol className="timeline">
			{scheme.steps.map((step, index) => (
				<li key={step.title} aria-current={step.current ? "step" : undefined}>
					<span>{!popup && step.title === "公布與施行" ? "公布" : step.title}</span>
					{index < scheme.steps.length - 1 && <ArrowRightIcon size={12} aria-hidden="true" />}
				</li>
			))}
		</ol>
	);
}

function Disclosure({
	title,
	children,
	initiallyOpen = false,
	surface = false,
	section
}: {
	title: ReactNode;
	children: ReactNode;
	initiallyOpen?: boolean;
	surface?: boolean;
	section?: SectionProps;
}) {
	const details = useRef<HTMLDetailsElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const running = useRef<Animation>(null);
	const expanded = useRef(initiallyOpen);
	useEffect(() => () => running.current?.cancel(), []);

	function toggle() {
		const node = details.current;
		const body = panel.current;
		if (!node || !body) return;
		const from = node.open ? body.getBoundingClientRect().height : 0;
		const opacity = node.open ? getComputedStyle(body).opacity : "0";
		const opening = !expanded.current;
		expanded.current = opening;
		running.current?.cancel();
		node.dataset.expanded = String(opening);
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
			node.open = opening;
			return;
		}
		node.open = true;
		const animation = body.animate(
			[
				{ height: from + "px", opacity },
				{ height: (opening ? body.getBoundingClientRect().height : 0) + "px", opacity: opening ? 1 : 0 }
			],
			{ duration: opening ? 280 : 230, easing: "cubic-bezier(0.25, 0.8, 0.25, 1)", fill: "both" }
		);
		running.current = animation;
		animation.onfinish = () => {
			node.open = opening;
			animation.cancel();
			running.current = null;
		};
	}

	return (
		<details ref={details} {...section} className={surface ? "surface disclosure" : "disclosure"} open={initiallyOpen} data-expanded={initiallyOpen}>
			<summary
				onClick={event => {
					event.preventDefault();
					toggle();
				}}
			>
				<CaretRightIcon size={16} className="disclosure-arrow" aria-hidden="true" />
				{title}
			</summary>
			<div className="disclosure-clip" ref={panel}>
				<div className="disclosure-body">{children}</div>
			</div>
		</details>
	);
}

/** A policy page, or with `questionPage` a page generated from a user's question (same layout). */
export function Policy({ questionPage = false }: { questionPage?: boolean }) {
	const { id = "" } = useParams();
	const { pathname, hash, state } = useLocation();
	// Following and the card ID use "page-<id>" for question pages.
	const key = questionPage ? "page-" + id : id;
	const navigate = useNavigate();
	const cache = useQueryClient();
	const account = useAccount();
	const procedure = useRef<HTMLDialogElement>(null);
	const [activeScheme, setActiveScheme] = useState<Models["Scheme"]>();
	const policyPath = { params: { path: { id } } };
	const pageQuery = useQuery({
		queryKey: ["policy", key],
		queryFn: async () => {
			const response = questionPage ? await api.GET("/api/pages/{id}", { params: { path: { id } } }) : await api.GET("/api/policies/{id}", { params: { path: { id } } });
			if (!response.data) throw new Error(response.error?.message ?? (questionPage ? "找不到這個分析頁" : "找不到這項政策"));
			return response.data;
		}
	});
	const following = useQuery({
		queryKey: ["following", key],
		enabled: Boolean(account.data),
		queryFn: async ({ signal }) => (await api.GET("/api/following/{id}", { params: { path: { id: key } }, signal })).data?.followed ?? false
	});
	const isFollowed = following.data ?? false;
	const reactionKey = ["policy-reaction", key];
	const reactionPath = questionPage ? "/api/pages/{id}/reaction" : "/api/policies/{id}/reaction";
	const reaction = useQuery({
		queryKey: reactionKey,
		queryFn: async ({ signal }) => (await api.GET(reactionPath, { ...policyPath, signal })).data?.reaction ?? null
	});
	const updateReaction = useMutation({
		mutationFn: async (value: Models["PolicyReaction"]) => {
			const { response } = await api.PUT(reactionPath, { ...policyPath, body: { reaction: reaction.data === value ? "clear" : value } });
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: pathname } });
				return;
			}
			if (!response.ok) throw new Error("無法更新回應");
			await cache.invalidateQueries({ queryKey: reactionKey });
		}
	});
	const toggle = useMutation({
		mutationFn: async () => {
			const options = { params: { path: { id: key } } };
			const { response } = isFollowed ? await api.DELETE("/api/following/{id}", options) : await api.PUT("/api/following/{id}", options);
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: pathname } });
				return;
			}
			if (!response.ok) throw new Error("無法更新追蹤");
		},
		onSuccess: () => Promise.all([cache.invalidateQueries({ queryKey: ["following"] }), cache.invalidateQueries({ queryKey: ["read-later"] })])
	});

	const page = pageQuery.data;
	const jump = useMemo(() => page && jumpTarget(page, hash, state?.excerpt), [page, hash, state?.excerpt]);
	useEffect(() => {
		const target = jump && document.getElementById(jump.id);
		const article = target?.closest("article");
		if (!target || !article) return;
		if (jump.cited) target.focus({ preventScroll: true });
		// The cover and charts load after the text and move it, so hold the position until the reader takes over.
		const observer = new ResizeObserver(() => target.scrollIntoView({ block: "start", behavior: "instant" }));
		const release = () => observer.disconnect();
		const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		observer.observe(article);
		for (const input of inputs) window.addEventListener(input, release, { once: true, passive: true });
		const timer = setTimeout(release, 4000);
		return () => {
			release();
			clearTimeout(timer);
			for (const input of inputs) window.removeEventListener(input, release);
		};
	}, [jump]);
	const section = (...[kind, index]: Parameters<typeof sectionAnchor>): SectionProps => {
		const anchor = sectionAnchor(kind, index);
		return { id: anchor, tabIndex: -1, ...(jump?.cited && jump.id === anchor ? { "data-cited": true } : {}) };
	};
	const back = <BackButton fallback="/explore" />;
	if (!page)
		return (
			<div className="policy-page">
				{back}
				{pageQuery.isError && <p role="alert">{pageQuery.error.message}</p>}
			</div>
		);
	const { documents, policy } = page;
	const references = numberReferences(page);
	// 相關文件: the cited documents by number, then the other listed ones.
	const listed = [...references.values(), ...documents.filter(doc => !references.has(doc.id) && doc.shownInDocuments !== false).map(doc => ({ number: undefined, doc }))];
	const titleParts = policy.title.includes("，") ? [policy.title.slice(0, policy.title.indexOf("，") + 1), policy.title.slice(policy.title.indexOf("，") + 1)] : [policy.title];
	return (
		<>
			<article className="policy-page">
				{back}
				<p className="policy-kicker">公共政策分析</p>
				<div className="policy-title">
					<h1>
						{titleParts.map(part => (
							<span key={part}>{part}</span>
						))}
					</h1>
				</div>
				<div className="chips save-actions">
					<LaterButton key={key} id={key} />
					<button className="chip" type="button" aria-pressed={isFollowed} disabled={toggle.isPending} onClick={() => toggle.mutate()}>
						<BookmarkSimpleIcon size={17} weight={isFollowed ? "fill" : "regular"} aria-hidden="true" />
						{isFollowed ? "追蹤中" : "追蹤議題"}
					</button>
				</div>
				<div className="chips metadata policy-meta">
					{policy.example && <span>示範資料</span>}
					{policy.tags.filter(isPolicyCategory).map(category => (
						<Link key={category} className="chip" to={"/explore?" + new URLSearchParams({ category })}>
							{category}
						</Link>
					))}
					{page.followerCount !== undefined && <span>{page.followerCount.toLocaleString("zh-TW")} 人追蹤</span>}
					<span>{page.asOf.replaceAll("-", ".")} 更新</span>
				</div>
				{toggle.isError && <p role="alert">{toggle.error.message}</p>}
				{page.cover && (
					<figure className="policy-photo">
						<img className="cover" src={page.cover.src} alt={page.cover.alt} />
						{page.cover.provider === "unsplash" ? (
							<figcaption className="metadata">
								主題照片 · <UnsplashCredit cover={page.cover} />
							</figcaption>
						) : (
							page.cover.credit && (
								<figcaption className="metadata">
									{page.cover.src.startsWith("/api/photo-covers/") && "主題照片 · "}
									{page.cover.creditUrl ? (
										<a href={page.cover.creditUrl} target="_blank" rel="noreferrer">
											{page.cover.credit} ↗
										</a>
									) : (
										page.cover.credit
									)}
									{page.cover.license && (
										<>
											{" · "}
											{page.cover.licenseUrl ? (
												<a href={page.cover.licenseUrl} target="_blank" rel="noreferrer" title={page.cover.src.startsWith("/api/photo-covers/") ? "網站版調整了圖片尺寸與格式" : undefined}>
													{page.cover.license}
												</a>
											) : (
												page.cover.license
											)}
										</>
									)}
								</figcaption>
							)
						)}
					</figure>
				)}
				{page.summary.length > 0 && (
					<section className="summary" id="summary">
						<h3>重點摘要</h3>
						<ul>
							{page.summary.map((item, index) => (
								<li key={item.text} {...section("summary", index)}>
									{item.text}
									<SourceLinks ids={item.sourceIds} references={references} inline />
								</li>
							))}
						</ul>
					</section>
				)}
				<section className="surface policy-feedback">
					<h2>這件事你在乎嗎？</h2>
					<div className="reactions">
						{reactions.map(({ value, label, Arrow }) => (
							<button
								type="button"
								className="chip"
								key={value}
								aria-pressed={reaction.data === value}
								disabled={reaction.isPending || updateReaction.isPending}
								onClick={() => updateReaction.mutate(value)}
							>
								<Arrow size={17} weight="bold" aria-hidden="true" />
								{label}
							</button>
						))}
					</div>
				</section>
				{updateReaction.isError && <p role="alert">{updateReaction.error.message}</p>}
				<section className="contents" id="contents" aria-label="目錄">
					<h3>目錄</h3>
					<div>
						{chapters
							.filter(([anchor]) => anchor !== "related" || page.relatedPolicies.length)
							.map(([anchor, title]) => (
								<ChapterLink key={anchor} id={anchor}>
									{title}
								</ChapterLink>
							))}
					</div>
				</section>

				<section className="policy-chapter" id="background">
					<h3>議題背景</h3>
					{page.background.map((item, index) => (
						<div className={index ? "surface paragraph" : "paragraph"} key={item.text} {...section("background", index)}>
							<p>{item.text}</p>
							<SourceLinks ids={item.sourceIds} references={references} />
						</div>
					))}
					{page.backgroundCharts.map((data, index) => (
						<Chart key={data.title} section={section("chart", index)} data={data} references={references} />
					))}
				</section>

				<section className="policy-chapter" id="schemes">
					<h3>法規現狀</h3>
					{page.schemes.map((scheme, index) => (
						<Disclosure
							surface
							key={scheme.title}
							section={section("scheme", index)}
							initiallyOpen={index === 0 || jump?.id === sectionAnchor("scheme", index)}
							title={
								<span>
									<span className="metadata">{scheme.state}</span>
									<strong>{scheme.title}</strong>
								</span>
							}
						>
							{scheme.description && <p>{scheme.description}</p>}
							{scheme.steps.length > 0 && (
								<>
									<Timeline scheme={scheme} />
									{scheme.milestone && <p className="metadata">{scheme.milestone}</p>}
									<button
										type="button"
										className="procedure-link"
										onClick={() => {
											setActiveScheme(scheme);
											procedure.current?.showModal();
										}}
									>
										了解法案通過程序
										<ArrowRightIcon size={16} aria-hidden="true" />
									</button>
								</>
							)}
							<SourceLinks ids={scheme.sourceIds} references={references} />
						</Disclosure>
					))}
				</section>

				<section className="policy-chapter" id="documents">
					<h3>相關文件</h3>
					{listed.map(({ number, doc }) => (
						<a className="surface document" key={doc.id} id={number ? "ref-" + number : undefined} href={doc.url} target="_blank" rel="noreferrer">
							<strong>
								{number && <span className="reference">{number}</span>}
								{doc.title}
							</strong>
							<span className="source-badge">
								<SourceLabel source={doc} />
							</span>
						</a>
					))}
				</section>

				{page.relatedPolicies.length > 0 && (
					<section className="policy-chapter" id="related">
						<h3>相關公共政策</h3>
						<div className="related-rail">
							{page.relatedPolicies.map(item => (
								<EditorialPolicyCard key={item.id} policy={item} />
							))}
						</div>
					</section>
				)}
				<ChapterLink className="secondary wide centered" id="contents">
					回到目錄
				</ChapterLink>
			</article>

			<dialog ref={procedure} className="popup" aria-labelledby="procedure-title">
				<div className="popup-title">
					<h2 id="procedure-title">法律通過程序</h2>
					<button className="icon-button" aria-label="關閉" type="button" onClick={() => procedure.current?.close()}>
						<Icon name="close" />
					</button>
				</div>
				{activeScheme && (
					<>
						<Timeline scheme={activeScheme} popup />
						{activeScheme.milestone && <p className="metadata">目前：{activeScheme.milestone.split(" · ").at(-1)}</p>}
						{activeScheme.steps.map(step => (
							<Disclosure key={step.title} initiallyOpen={step.current} title={<strong>{step.title}</strong>}>
								{step.detail && <p>{step.detail}</p>}
								{step.action && (
									<>
										<h4>我可以做什麼</h4>
										<p>{step.action}</p>
									</>
								)}
								{step.current && <SourceLinks ids={activeScheme.sourceIds} references={references} />}
							</Disclosure>
						))}
					</>
				)}
				<a href="https://www.ly.gov.tw/Pages/List.aspx?nodeid=161" target="_blank" rel="noreferrer">
					立法程序說明 ↗
				</a>
			</dialog>
		</>
	);
}

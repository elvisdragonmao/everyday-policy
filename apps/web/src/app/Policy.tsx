import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, type Models } from "./api";
import { Header, Icon, PolicyLink } from "./parts";

type Page = Models["PolicyPage"];
const reactions = { care: "在乎", indifferent: "不在乎" } satisfies Record<Models["PolicyReaction"], string>;
const chapters = [
	["background", "議題背景"],
	["schemes", "法規現狀"],
	["viewpoints", "大家看法"],
	["documents", "相關文件"],
	["related", "相關公共政策"]
] as const;

function SourceLinks({ ids, documents, label }: { ids: string[]; documents: Page["documents"]; label?: string }) {
	return (
		<div className="source-links">
			{ids.flatMap(id => {
				const doc = documents.find(item => item.id === id);
				return doc
					? [
							<a key={id} target="_blank" rel="noreferrer" href={doc.url}>
								{label ?? doc.referenceLabel ?? doc.title} ↗
							</a>
						]
					: [];
			})}
		</div>
	);
}

function Chart({ data, documents }: { data: Models["Chart"]; documents: Page["documents"] }) {
	const max = Math.max(1, ...data.points.map(point => point.value));
	return (
		<figure className="surface chart">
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
			{data.kind === "distribution" && (
				<div className="distribution" aria-hidden="true">
					{data.points.map(point => (
						<span key={point.label} style={{ flexGrow: Math.max(0, point.share ?? point.value) }} />
					))}
				</div>
			)}
			{data.kind === "distribution" && (
				<table>
					<tbody>
						{data.points.map(point => (
							<tr key={point.label}>
								<th scope="row">{point.label}</th>
								<td>{point.displayValue ?? point.value}</td>
								<td>{point.displayShare}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{data.kind === "bar" && (
				<div className="bars">
					{data.points.map(point => (
						<div key={point.label}>
							<span>{point.label}</span>
							<span className="bar-track" aria-hidden="true">
								<i style={{ width: `${Math.max(0, point.value / max) * 100}%` }} />
							</span>
							<span>{point.displayValue ?? point.value}</span>
						</div>
					))}
				</div>
			)}
			{[data.unit, data.period, data.scope].filter(Boolean).length > 0 && <p className="metadata">{[data.unit, data.period, data.scope].filter(Boolean).join(" · ")}</p>}
			<SourceLinks ids={data.sourceIds} documents={documents} />
		</figure>
	);
}

function Timeline({ scheme, popup = false }: { scheme: Models["Scheme"]; popup?: boolean }) {
	return (
		<ol className="timeline">
			{scheme.steps.map(step => (
				<li className={step.current ? "current" : ""} key={step.title} aria-current={step.current ? "step" : undefined}>
					{!popup && step.title === "公布與施行" ? "公布" : step.title}
				</li>
			))}
		</ol>
	);
}

export function Policy() {
	const { id = "" } = useParams();
	const navigate = useNavigate();
	const cache = useQueryClient();
	const procedure = useRef<HTMLDialogElement>(null);
	const [activeScheme, setActiveScheme] = useState<Models["Scheme"]>();
	const policyPath = { params: { path: { id } } };
	const pageQuery = useQuery({
		queryKey: ["policy", id],
		queryFn: async () => {
			const response = await api.GET("/api/policies/{id}", { params: { path: { id } } });
			if (!response.data) throw new Error(response.error?.message ?? "找不到這項政策");
			return response.data;
		}
	});
	const following = useQuery({
		queryKey: ["following", id],
		queryFn: async ({ signal }) => (await api.GET("/api/following/{id}", { params: { path: { id } }, signal })).data?.followed ?? false
	});
	const isFollowed = following.data ?? false;
	const reactionKey = ["policy-reaction", id];
	const reaction = useQuery({
		queryKey: reactionKey,
		queryFn: async ({ signal }) => (await api.GET("/api/policies/{id}/reaction", { ...policyPath, signal })).data?.reaction ?? null
	});
	const updateReaction = useMutation({
		mutationFn: async (value: Models["PolicyReaction"]) => {
			const { response } = await api.PUT("/api/policies/{id}/reaction", { ...policyPath, body: { reaction: reaction.data === value ? "clear" : value } });
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: "/policies/" + id } });
				return;
			}
			if (!response.ok) throw new Error("無法更新回應");
			await cache.invalidateQueries({ queryKey: reactionKey });
		}
	});
	const toggle = useMutation({
		mutationFn: async () => {
			const options = { params: { path: { id } } };
			const { response } = isFollowed ? await api.DELETE("/api/following/{id}", options) : await api.PUT("/api/following/{id}", options);
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: "/policies/" + id } });
				return;
			}
			if (!response.ok) throw new Error("無法更新追蹤");
		},
		onSuccess: () => cache.invalidateQueries({ queryKey: ["following"] })
	});

	const page = pageQuery.data;
	if (!page)
		return (
			<>
				<Header back>政策分析</Header>
				{pageQuery.isError && <p role="alert">{pageQuery.error.message}</p>}
			</>
		);
	const { documents, policy } = page;
	const titleParts = policy.title.includes("，") ? [policy.title.slice(0, policy.title.indexOf("，") + 1), policy.title.slice(policy.title.indexOf("，") + 1)] : [policy.title];
	return (
		<>
			<Header back>政策分析</Header>
			<article className="policy-page">
				<div className="policy-title">
					<h2>
						{titleParts.map(part => (
							<span key={part}>{part}</span>
						))}
					</h2>
					<button className="icon-button flag" type="button" aria-pressed={isFollowed} aria-label="追蹤" disabled={toggle.isPending} onClick={() => toggle.mutate()}>
						<Icon name="bookmark" />
					</button>
				</div>
				<p className="metadata">
					{policy.example && "示範資料 · "}
					{page.followerCount === undefined ? "" : `更新：${page.followerCount.toLocaleString("zh-TW")} 人追蹤 · `}
					{page.asOf.replaceAll("-", ".")} 更新
				</p>
				{toggle.isError && <p role="alert">{toggle.error.message}</p>}
				{page.summary.length > 0 && (
					<section className="summary">
						<h3>TL;DR</h3>
						<ul>
							{page.summary.map(item => (
								<li key={item.text}>{item.text}</li>
							))}
						</ul>
					</section>
				)}
				<div className="chips reactions">
					{(Object.keys(reactions) as Models["PolicyReaction"][]).map(value => (
						<button
							type="button"
							className="chip"
							key={value}
							aria-pressed={reaction.data === value}
							disabled={reaction.isPending || updateReaction.isPending}
							onClick={() => updateReaction.mutate(value)}
						>
							{reactions[value]}
						</button>
					))}
				</div>
				{updateReaction.isError && <p role="alert">{updateReaction.error.message}</p>}
				{page.cover && <img className="cover" src={page.cover.src} alt={page.cover.alt} />}
				<section className="contents" id="contents" aria-label="目錄">
					<h3>目錄</h3>
					<div>
						{chapters.map(([anchor, title]) => (
							<a key={anchor} href={"#" + anchor}>
								{title}
							</a>
						))}
					</div>
				</section>

				<section className="policy-chapter" id="background">
					<h3>議題背景</h3>
					{page.background.map((item, index) => (
						<div className={index ? "surface paragraph" : "paragraph"} key={item.text}>
							<p>{item.text}</p>
							<SourceLinks ids={item.sourceIds} documents={documents} />
						</div>
					))}
					{page.backgroundCharts.map(data => (
						<Chart key={data.title} data={data} documents={documents} />
					))}
				</section>

				<section className="policy-chapter" id="schemes">
					<h3>法規現狀</h3>
					{page.schemes.map((scheme, index) => (
						<details className="surface disclosure" key={scheme.title} open={index === 0 ? true : undefined}>
							<summary>
								<div>
									<span className="metadata">{scheme.state}</span>
									<strong>{scheme.title}</strong>
								</div>
								<Icon name="chevron" />
							</summary>
							{scheme.description && <p>{scheme.description}</p>}
							{scheme.steps.length > 0 && (
								<>
									<Timeline scheme={scheme} />
									{scheme.milestone && <p className="metadata">{scheme.milestone}</p>}
									<button
										type="button"
										className="secondary wide"
										onClick={() => {
											setActiveScheme(scheme);
											procedure.current?.showModal();
										}}
									>
										了解法律通過程序
									</button>
								</>
							)}
							<SourceLinks ids={scheme.sourceIds} documents={documents} label="查看原始文件" />
						</details>
					))}
				</section>

				<section className="policy-chapter" id="viewpoints">
					<h3>大家看法</h3>
					{page.viewpoints.map(view => (
						<div className="surface paragraph" key={view.title}>
							<h4>{view.title}</h4>
							<p className="metadata">{view.attribution}</p>
							<p>{view.text}</p>
							<SourceLinks ids={view.sourceIds} documents={documents} label="閱讀原始立場" />
						</div>
					))}
					{page.viewpointCharts.map(data => (
						<Chart key={data.title} data={data} documents={documents} />
					))}
				</section>

				<section className="policy-chapter" id="documents">
					<h3>相關文件</h3>
					{documents
						.filter(doc => doc.shownInDocuments !== false)
						.map(doc => (
							<a className="surface document" key={doc.id} href={doc.url} target="_blank" rel="noreferrer">
								<strong>{doc.title} ↗</strong>
								{doc.publisher && <span className="metadata">{doc.publisher}</span>}
							</a>
						))}
					{page.cover?.credit && (
						<a className="metadata" href={page.cover.creditUrl} target="_blank" rel="noreferrer">
							{page.cover.credit} ↗
						</a>
					)}
				</section>

				<section className="policy-chapter" id="related">
					<h3>相關公共政策</h3>
					{page.relatedPolicies.map(item => (
						<PolicyLink key={item.id} policy={item} />
					))}
				</section>
				<a className="secondary wide centered" href="#contents">
					回到目錄
				</a>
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
							<details key={step.title} className="surface disclosure" open={step.current}>
								<summary>
									<strong>{step.title}</strong>
									<Icon name="chevron" />
								</summary>
								{step.detail && <p>{step.detail}</p>}
								{step.action && (
									<>
										<h4>我可以做什麼</h4>
										<p>{step.action}</p>
									</>
								)}
								{step.current && <SourceLinks ids={activeScheme.sourceIds} documents={documents} label="查通過條文與表決" />}
							</details>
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

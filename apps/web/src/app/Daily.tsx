import { ArrowClockwiseIcon, ArrowRightIcon, CardsIcon, ClockCounterClockwiseIcon, QuestionIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type Ref } from "react";
import { Navigate, useParams } from "react-router-dom";
import { api, type Models } from "./api";
import { DailyArt } from "./DailyArt";
import { legalInsights } from "./legal-insights";
import { Link, transitionContent, useNavigate } from "./motion";
import { Button, cardPath, Header, SourceLink } from "./parts";

const experiences = {
	cards: { title: "人生慘局卡", action: "翻看今日慘局", icon: CardsIcon },
	quiz: { title: "每日一政策", action: "回答今日一題", icon: QuestionIcon },
	timeline: { title: "政策時光機", action: "看看歷史上的改變", icon: ClockCounterClockwiseIcon }
};
type Feature = keyof typeof experiences;
type Content = { feature: "cards"; data: Models["CrisisCard"] } | { feature: "quiz"; data: Models["QuizQuestion"] } | { feature: "timeline"; data: Models["TimelineCard"] };

async function load(feature: Feature, id: string, signal: AbortSignal): Promise<Content | null> {
	if (feature === "cards") {
		const result = id === "today" ? await api.GET("/api/cards/today", { signal }) : await api.GET("/api/cards/{id}", { signal, params: { path: { id } } });
		if (result.response.status === 404) return null;
		if (!result.data) throw Error("暫時無法載入慘局卡");
		return { feature, data: result.data };
	}
	if (feature === "quiz") {
		const result =
			id === "random"
				? await api.GET("/api/quiz/random", { signal })
				: id === "today"
					? await api.GET("/api/quiz/today", { signal })
					: await api.GET("/api/quiz/{id}", { signal, params: { path: { id } } });
		if (result.response.status === 404) return null;
		if (!result.data) throw Error("暫時無法載入題目");
		return { feature, data: result.data };
	}
	const result =
		id === "random"
			? await api.GET("/api/timeline/random", { signal })
			: id === "today"
				? await api.GET("/api/timeline/today", { signal })
				: await api.GET("/api/timeline/{id}", { signal, params: { path: { id } } });
	if (result.response.status === 404) return null;
	if (!result.data) throw Error("暫時無法載入時光機");
	return { feature, data: result.data };
}

function useDaily(feature: Feature, id = "today") {
	return useQuery({ queryKey: ["daily", feature, id], queryFn: ({ signal }) => load(feature, id, signal), refetchOnMount: id === "random" ? "always" : true });
}

function DailyEntry({ feature }: { feature: Feature }) {
	const query = useDaily(feature, feature === "cards" ? "today" : "random");
	const content = query.data;
	const { action, icon: Icon, title } = experiences[feature];
	const to = `/daily/${feature}${content ? "/" + content.data.id : ""}`;
	if (content?.feature === "quiz") return <QuizEntry question={content.data} to={to} />;
	if (content?.feature === "timeline") {
		const date = content.data.event.dates.effective ?? content.data.event.dates.promulgated;
		return (
			<article className="surface daily-edition">
				<p className="metadata">{title}</p>
				{date && <time dateTime={date}>{date.replaceAll("-", ".")}</time>}
				<h2>{content.data.home.title}</h2>
				<p>{content.data.home.summary}</p>
				<Link className="daily-more" to={to} aria-label={`${title}：${action}`}>
					{action} <ArrowRightIcon size={18} aria-hidden="true" />
				</Link>
			</article>
		);
	}
	return (
		<Link className={`surface daily-entry${feature === "cards" ? " daily-entry-crisis" : ""}`} to={to} aria-label={`${title}：${action}`}>
			<span>
				<span className="metadata">{title}</span>
				<strong>{feature === "cards" ? "本日抽卡" : action}</strong>
				{feature === "cards" && <span>抽開卡包，看看有哪些解方。</span>}
			</span>
			{feature === "cards" ? (
				<PackArt miniature />
			) : (
				<span className="daily-icon" aria-hidden="true">
					<Icon size={26} weight="duotone" />
				</span>
			)}
		</Link>
	);
}

function optionId(id: string) {
	return id === "A" || id === "B" || id === "C" || id === "D" ? id : undefined;
}

function voteKey(id: string) {
	return ["quiz-vote", id];
}

function useVote(id: string) {
	const cache = useQueryClient();
	return useMutation({
		mutationFn: async (choice: string) => {
			const selected = optionId(choice);
			if (!selected) throw new Error("找不到這個選項");
			await cache.cancelQueries({ queryKey: voteKey(id) });
			const result = await api.PUT("/api/quiz/{id}/vote", { params: { path: { id } }, body: { optionId: selected } });
			if (!result.data) throw new Error(result.error?.message ?? "暫時無法送出這一票");
			return result.data;
		},
		onSuccess: data => cache.setQueryData(voteKey(id), data)
	});
}

function QuizEntry({ question, to }: { question: Models["QuizQuestion"]; to: string }) {
	const navigate = useNavigate();
	const vote = useVote(question.id);
	return (
		<article className="surface daily-edition daily-edition-quiz">
			<p className="metadata">每日一政策 · {question.category.lifeDomain}</p>
			<Link to={to} aria-label={`每日一政策：${question.question}`}>
				<h2>{question.question}</h2>
			</Link>
			<p>{question.scenario}</p>
			<div className="daily-options" role="group" aria-label="投票選項">
				{question.options.map(option => (
					<Button variant="secondary" key={option.optionId} disabled={vote.isPending} onClick={() => vote.mutate(option.optionId, { onSuccess: () => void navigate(to) })}>
						<span>{option.optionId}</span> {option.text}
					</Button>
				))}
			</div>
			{vote.error && <p role="alert">{vote.error.message}</p>}
		</article>
	);
}

export function WaitingInsight() {
	const [index, setIndex] = useState(() => Math.floor(Math.random() * legalInsights.length));
	const { topic, question, answer, source, url } = legalInsights[index]!;
	return (
		<aside className="surface daily-edition waiting-insight" aria-label="你知道嗎？">
			<p className="metadata">你知道嗎？ · {topic}</p>
			<h3>{question}</h3>
			<p>{answer}</p>
			<div className="waiting-insight-actions">
				<SourceLink source={{ url, publisher: source }} />
				<button className="chip" type="button" onClick={() => setIndex(previous => (previous + 1) % legalInsights.length)}>
					換一則
				</button>
			</div>
		</aside>
	);
}

export function DailyEntries() {
	return (
		<section className="daily-section" aria-label="每日政策內容">
			<DailyEntry feature="quiz" />
			<DailyEntry feature="cards" />
			<DailyEntry feature="timeline" />
		</section>
	);
}

function References({ sources }: { sources: Models["Citation"][] }) {
	return (
		<div className="source-links">
			{sources.map(source => (
				<SourceLink key={source.id} source={source} />
			))}
		</div>
	);
}

function ReadAnalysis({ id }: { id?: string }) {
	return id ? (
		<Link className="primary daily-action" to={cardPath(id)}>
			閱讀完整分析 <ArrowRightIcon size={18} aria-hidden="true" />
		</Link>
	) : null;
}

function PackArt({ miniature = false, seal }: { miniature?: boolean; seal?: Ref<HTMLSpanElement> }) {
	return (
		<span className={miniature ? "pack-art pack-art-small" : "pack-art"} aria-hidden="true">
			<span className="pack-seal" ref={seal} />
			<span className="pack-masthead">DAILY POLICY / DESTINY</span>
			<strong>人生慘局卡</strong>
			<span className="pack-question">?</span>
			<span className="pack-imprint">天崩開局 政策救局</span>
		</span>
	);
}

function Crisis({ card }: { card: Models["CrisisCard"] }) {
	const [stage, setStage] = useState<"sealed" | "opening" | "front" | "back">("sealed");
	const pack = useRef<HTMLButtonElement>(null);
	const seal = useRef<HTMLSpanElement>(null);
	const drawnCard = useRef<HTMLDivElement>(null);
	const flipped = stage === "back";
	const frontHeading = useRef<HTMLHeadingElement>(null);
	const backHeading = useRef<HTMLHeadingElement>(null);
	const turn = (side: "front" | "back") => {
		setStage(side);
		requestAnimationFrame(() => (side === "back" ? backHeading : frontHeading).current?.focus({ preventScroll: true }));
	};
	useLayoutEffect(() => {
		const pocket = pack.current;
		const strip = seal.current;
		const drawn = drawnCard.current;
		if (stage !== "opening" || !pocket || !strip || !drawn) return;

		const packet = pocket.getBoundingClientRect();
		const full = drawn.getBoundingClientRect();
		const scale = Math.min((packet.width * 0.73) / full.width, (packet.height * 0.55) / full.height);
		const x = packet.left + (packet.width - full.width * scale) / 2 - full.left;
		const tuckedY = packet.top + 13 - full.top;
		const drop = 55;
		const liftedY = packet.top + drop - full.height * scale - 5 - full.top;
		const small = (y: number) => `translate(${x}px, ${y}px) scale(${scale})`;
		const animations: Animation[] = [];
		let cancelled = false;
		function move(element: Element, frames: Keyframe[], duration: number, easing: string) {
			const animation = element.animate(frames, { duration, easing, fill: "forwards" });
			animations.push(animation);
			return animation.finished;
		}

		const reveal = async () => {
			await move(
				strip,
				[
					{ transform: "none", opacity: 1 },
					{ transform: "translate(8px, -11px) rotate(-9deg)", opacity: 1, offset: 0.4 },
					{ transform: "translate(68px, -58px) rotate(-20deg)", opacity: 0 }
				],
				275,
				"cubic-bezier(.25,.72,.22,1)"
			);

			drawn.style.visibility = "visible";
			await Promise.all([
				move(pocket, [{ transform: "none" }, { transform: `translateY(${drop}px)` }], 380, "cubic-bezier(.26,.72,.25,1)"),
				move(drawn, [{ transform: small(tuckedY) }, { transform: small(liftedY) }], 380, "cubic-bezier(.24,.8,.28,1)")
			]);

			drawn.style.zIndex = "3";
			await Promise.all([
				move(
					pocket,
					[
						{ transform: `translateY(${drop}px)`, opacity: 1 },
						{ transform: `translateY(${drop + 31}px)`, opacity: 0 }
					],
					340,
					"ease-out"
				),
				move(drawn, [{ transform: small(liftedY) }, { transform: "none" }], 340, "cubic-bezier(.22,1,.36,1)")
			]);
			if (!cancelled) {
				setStage("front");
				requestAnimationFrame(() => frontHeading.current?.focus({ preventScroll: true }));
			}
		};

		void reveal().catch(() => {
			if (!cancelled) setStage("front");
		});
		return () => {
			cancelled = true;
			for (const animation of animations) animation.cancel();
			drawn.style.removeProperty("visibility");
			drawn.style.removeProperty("z-index");
		};
	}, [stage]);

	const open = () => {
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) turn("front");
		else setStage("opening");
	};
	const showingPack = stage === "sealed" || stage === "opening";
	return (
		<div className="daily-draw" data-stage={stage}>
			{showingPack && (
				<section className="daily-unseal">
					<h2>本日抽卡</h2>
					<p aria-live="polite">{stage === "opening" ? "正在拆封抽卡⋯" : "點擊卡包，拆開封口"}</p>
					<button ref={pack} className="daily-pack" type="button" aria-label="拆開今日卡包" disabled={stage === "opening"} onClick={open}>
						<PackArt seal={seal} />
					</button>
					<p className="metadata">今日隨機卡</p>
				</section>
			)}
			{stage !== "sealed" && (
				<div ref={drawnCard} className="collectible" data-flipped={flipped} inert={stage === "opening"}>
					<div className="collectible-turn">
						<article className="surface daily-story collectible-face" data-side="front" inert={flipped}>
							<p className="metadata">BAD ENDING / {card.category.crisisTypeLabel}</p>
							<div className="collectible-body">
								<h2 ref={frontHeading} tabIndex={-1}>
									{card.front.title}
								</h2>
								<DailyArt picture={card.front.illustration} kind="incident" />
								<p>{card.front.scenario}</p>
								<p>{card.front.coreProblem}</p>
								<div className="source-links">
									<SourceLink source={{ url: card.news.url, publisher: card.news.publisher, title: card.news.title }} />
									<time className="metadata" dateTime={card.news.publishedDate}>
										{card.news.publishedDate}
									</time>
								</div>
							</div>
							<Button onClick={() => turn("back")}>{card.front.cta}</Button>
						</article>
						<article className="surface daily-story collectible-face" data-side="back" inert={!flipped}>
							<p className="metadata">RESCUE / {card.category.crisisTypeLabel}</p>
							<div className="collectible-body">
								<h2 ref={backHeading} tabIndex={-1}>
									{card.back.title}
								</h2>
								<DailyArt picture={card.back.illustration} kind="rescue" />
								{card.back.solutions.map(solution => (
									<section className="daily-part" key={solution.policy.id + solution.problem}>
										<h3>{solution.policy.name}</h3>
										<p>{solution.action}</p>
										<p>{solution.eligibility}</p>
										<p>{solution.limitations}</p>
										<References sources={solution.sources} />
									</section>
								))}
							</div>
							<div className="daily-action-row">
								<ReadAnalysis id={card.analysisPageId} />
								<Button variant="secondary" onClick={() => turn("front")}>
									回到故事
								</Button>
							</div>
						</article>
					</div>
				</div>
			)}
		</div>
	);
}

const percentage = new Intl.NumberFormat("zh-TW", { style: "percent", maximumFractionDigits: 1 });

function Quiz({ question }: { question: Models["QuizQuestion"] }) {
	const [editing, setEditing] = useState(false);
	const vote = useVote(question.id);
	const result = useQuery({
		queryKey: voteKey(question.id),
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/quiz/{id}/vote", { params: { path: { id: question.id } }, signal });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法取得投票結果");
			return response.data;
		}
	});
	const hasResult = result.data?.selected && !editing;
	const explanation = (question.options.find(option => option.optionId === question.correctOptionId) ?? question.options[0])!.feedback;
	const firstSentence = explanation.policyExplanation.match(/^[^。！？]+[。！？]/u)?.[0];
	const note = explanation.policyExplanation.length > 140 && firstSentence && firstSentence.length >= 30 ? firstSentence : explanation.policyExplanation;
	return (
		<article className={hasResult ? "daily-story daily-feedback daily-feedback-result" : "surface daily-story daily-feedback"}>
			<p className="metadata">每日一政策 · {question.category.lifeDomain}</p>
			<h2>{question.question}</h2>
			{hasResult && result.data ? (
				<>
					<ul className="poll-results" aria-label="投票結果">
						{question.options.map(option => {
							const count = result.data!.options.find(item => item.optionId === option.optionId)?.count ?? 0;
							const share = result.data!.total ? count / result.data!.total : 0;
							return (
								<li key={option.optionId} data-selected={result.data!.selected === option.optionId}>
									<span>
										<strong>{option.optionId}</strong> {option.text}
									</span>
									<span className="poll-count">
										{percentage.format(share)}（{count.toLocaleString("zh-TW")}）
									</span>
									<progress aria-label={`${option.optionId} 得票比例`} max={1} value={share} />
								</li>
							);
						})}
					</ul>
					<div className="poll-note">
						<h3>簡短說明</h3>
						<p>{note}</p>
						<References sources={explanation.sources} />
					</div>
					<div className="daily-action-row">
						<ReadAnalysis id={question.analysisPageId} />
						<Button variant="secondary" onClick={() => transitionContent(() => setEditing(true), ".daily-feedback")}>
							回到選項
						</Button>
					</div>
				</>
			) : (
				<>
					<p>{question.scenario}</p>
					<div className="daily-options" role="group" aria-label="投票選項">
						{question.options.map(option => (
							<Button key={option.optionId} variant="secondary" disabled={vote.isPending || result.isPending} onClick={() => vote.mutate(option.optionId, { onSuccess: () => setEditing(false) })}>
								<span>{option.optionId}</span> {option.text}
							</Button>
						))}
					</div>
				</>
			)}
			{(vote.error || result.error) && <p role="alert">{(vote.error ?? result.error)?.message}</p>}
		</article>
	);
}

function Timeline({ card }: { card: Models["TimelineCard"] }) {
	const dates = [
		["三讀通過", card.event.dates.passed],
		["公布", card.event.dates.promulgated],
		["施行", card.event.dates.effective]
	];
	return (
		<article className="daily-story timeline-story">
			<p className="metadata">
				{card.category.lifeDomain} · {card.event.type}
			</p>
			<header className="surface timeline-heading">
				{(card.event.dates.effective ?? card.event.dates.promulgated) && <time>{(card.event.dates.effective ?? card.event.dates.promulgated)?.replaceAll("-", " / ")}</time>}
				<h2>{card.story.eventTitle}</h2>
			</header>
			<DailyArt picture={card.home.illustration} kind="timeline" />
			<p>{card.home.summary}</p>
			<dl className="daily-dates">
				{dates.map(
					([name, date]) =>
						date && (
							<div key={name}>
								<dt>{name}</dt>
								<dd>
									<time dateTime={date}>{date}</time>
								</dd>
							</div>
						)
				)}
			</dl>
			{(
				[
					["以前的生活", card.story.before],
					["歷史上的改變", card.story.change],
					["與現在的關係", card.story.now]
				] as const
			).map(([label, part]) => (
				<section className="daily-part" key={label}>
					<h3>{label}</h3>
					<p>{part.text}</p>
					<References sources={part.sources} />
				</section>
			))}
			<ReadAnalysis id={card.analysisPageId} />
		</article>
	);
}

function Experience({ feature, id }: { feature: Feature; id: string }) {
	const query = useDaily(feature, id);
	const content = query.data;
	return (
		<>
			<Header back>{experiences[feature].title}</Header>
			{query.isPending && <p role="status">載入中⋯</p>}
			{query.error && (
				<div role="alert" className="surface daily-story">
					<p>{query.error.message}</p>
					<Button variant="secondary" onClick={() => void query.refetch()}>
						<ArrowClockwiseIcon size={18} /> 重試
					</Button>
				</div>
			)}
			{content === null && (
				<section className="surface daily-story">
					<p>{id === "today" ? "今天的內容還未發布" : "找不到這筆內容"}</p>
					<Link to="/">回首頁</Link>
				</section>
			)}
			{content?.feature === "cards" && <Crisis key={content.data.id} card={content.data} />}
			{content?.feature === "quiz" && <Quiz key={content.data.id} question={content.data} />}
			{content?.feature === "timeline" && <Timeline card={content.data} />}
		</>
	);
}

export function Daily() {
	const { feature, id = "today" } = useParams();
	if (feature !== "cards" && feature !== "quiz" && feature !== "timeline") return <Navigate to="/" replace />;
	return <Experience feature={feature} id={id} />;
}

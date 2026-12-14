import { ArrowClockwiseIcon, ArrowRightIcon, CardsIcon, ClockCounterClockwiseIcon, QuestionIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { api, type Models } from "./api";
import { Button, cardPath, Header } from "./parts";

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
		const result = id === "today" ? await api.GET("/api/quiz/today", { signal }) : await api.GET("/api/quiz/{id}", { signal, params: { path: { id } } });
		if (result.response.status === 404) return null;
		if (!result.data) throw Error("暫時無法載入題目");
		return { feature, data: result.data };
	}
	const result = id === "today" ? await api.GET("/api/timeline/today", { signal }) : await api.GET("/api/timeline/{id}", { signal, params: { path: { id } } });
	if (result.response.status === 404) return null;
	if (!result.data) throw Error("暫時無法載入時光機");
	return { feature, data: result.data };
}

function useDaily(feature: Feature, id = "today") {
	return useQuery({ queryKey: ["daily", feature, id], queryFn: ({ signal }) => load(feature, id, signal) });
}

function DailyEntry({ feature }: { feature: Feature }) {
	const content = useDaily(feature).data;
	const { action, icon: Icon, title } = experiences[feature];
	const headline = content?.feature === "cards" ? content.data.front.title : content?.feature === "timeline" ? content.data.home.title : content?.data.question;
	return (
		<Link className="surface daily-entry" to={`/daily/${feature}${content ? "/" + content.data.id : ""}`}>
			<span className="daily-icon" aria-hidden="true">
				<Icon size={26} weight="duotone" />
			</span>
			<span>
				<strong>{title}</strong>
				<span>{headline ?? action}</span>
			</span>
			<ArrowRightIcon size={18} aria-hidden="true" />
		</Link>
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
		<ul className="daily-sources">
			{sources.map(source => (
				<li key={source.id}>
					<a href={source.url} target="_blank" rel="noreferrer">
						{source.title} ↗
					</a>
				</li>
			))}
		</ul>
	);
}

function ReadAnalysis({ id }: { id?: string }) {
	return id ? (
		<Link className="primary daily-action" to={cardPath(id)}>
			閱讀完整分析 <ArrowRightIcon size={18} aria-hidden="true" />
		</Link>
	) : null;
}

function Crisis({ card }: { card: Models["CrisisCard"] }) {
	const [stage, setStage] = useState<"sealed" | "front" | "back">("sealed");
	const flipped = stage === "back";
	if (stage === "sealed")
		return (
			<article className="surface daily-story daily-pack">
				<CardsIcon size={54} weight="duotone" aria-hidden="true" />
				<h2>本日抽卡</h2>
				<Button onClick={() => setStage("front")}>拆開今日卡包</Button>
			</article>
		);
	return (
		<>
			<article className="surface daily-story" aria-live="polite">
				<p className="metadata">
					{card.category.lifeDomain} · {card.category.crisisTypeLabel}
				</p>
				<h2>{flipped ? card.back.title : card.front.title}</h2>
				{flipped ? (
					card.back.solutions.map(solution => (
						<section className="daily-part" key={solution.policy.id + solution.problem}>
							<h3>{solution.policy.name}</h3>
							<p>{solution.action}</p>
							<p>{solution.eligibility}</p>
							<p>{solution.limitations}</p>
							<References sources={solution.sources} />
						</section>
					))
				) : (
					<>
						<p>{card.front.scenario}</p>
						<p>{card.front.coreProblem}</p>
						<a className="metadata" href={card.news.url} target="_blank" rel="noreferrer">
							{card.news.publisher} · {card.news.publishedDate} ↗
						</a>
					</>
				)}
				<Button variant={flipped ? "secondary" : "primary"} onClick={() => setStage(flipped ? "front" : "back")}>
					{flipped ? "回到故事" : card.front.cta}
				</Button>
			</article>
			{flipped && <ReadAnalysis id={card.analysisPageId} />}
		</>
	);
}

function Quiz({ question }: { question: Models["QuizQuestion"] }) {
	const [choice, setChoice] = useState<string>();
	const option = question.options.find(item => item.optionId === choice);
	return (
		<>
			<article className="surface daily-story">
				<p className="metadata">
					{question.category.lifeDomain} · {question.category.questionTypeLabel}
				</p>
				<h2>{question.question}</h2>
				<p>{question.scenario}</p>
				<div className="daily-options" role="group" aria-label="選擇回答">
					{question.options.map(item => (
						<Button key={item.optionId} variant="secondary" aria-pressed={item.optionId === choice} onClick={() => setChoice(item.optionId)}>
							<span>{item.optionId}</span> {item.text}
						</Button>
					))}
				</div>
			</article>
			{option && (
				<article className="surface daily-story" aria-live="polite">
					{question.hasCorrectAnswer && <p className="metadata">{choice === question.correctOptionId ? "答對了" : "看完說明，再試一次"}</p>}
					<h2>{option.feedback.title}</h2>
					<p>{option.feedback.policyExplanation}</p>
					<p>{option.feedback.everydayRelevance}</p>
					<p>{option.feedback.suggestedActionOrTradeoff}</p>
					<References sources={option.feedback.sources} />
					<ReadAnalysis id={question.analysisPageId} />
				</article>
			)}
		</>
	);
}

function Timeline({ card }: { card: Models["TimelineCard"] }) {
	const dates = [
		["三讀通過", card.event.dates.passed],
		["公布", card.event.dates.promulgated],
		["施行", card.event.dates.effective]
	];
	return (
		<article className="surface daily-story">
			<p className="metadata">
				{card.category.lifeDomain} · {card.event.type}
			</p>
			<h2>{card.home.title}</h2>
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

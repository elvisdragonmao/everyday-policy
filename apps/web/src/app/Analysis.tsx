import { MicrophoneIcon, StopIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { api, useAccount, type Models } from "./api";
import { CardCanvas } from "./CardCanvas";
import { DailyEntries, WaitingInsight } from "./Daily";
import wordmark from "./icons/wordmark.svg";
import { CurrentLocation, useCurrentPosition } from "./location";
import { Link, transitionContent, useNavigate } from "./motion";
import { cardPath, Header, Icon, PageRow, PolicyLink, SourceLink } from "./parts";
import { SaveButton } from "./Saved";

const examples = ["長輩健保費", "退休還要繳？", "補助差在哪？"];
const exampleText = "健保費真的好煩，為什麼有人不用繳，有人還要繳？我爸退休了還是要繳。";
const inputLabel = "說說發生什麼事";

export function Home() {
	return <AnalysisConversation home />;
}

function HomeExtras({ email }: { email: string | undefined }) {
	const history = useQuery({
		queryKey: ["account", "history", email],
		enabled: Boolean(email),
		queryFn: async ({ signal }) => (await api.GET("/api/account/history", { signal })).data ?? []
	});
	return (
		<>
			<DailyEntries />
			{history.data?.length ? (
				<section className="section-gap">
					<h2>過去對話</h2>
					<div className="cards">
						{history.data.map(item => (
							<Link key={item.id} className="surface policy-link" to={"/analysis?conversation=" + encodeURIComponent(item.id)}>
								<div>
									<strong>{item.title}</strong>
									{(item.branched || item.legacy) && <p className="policy-state">{item.legacy ? "舊分析紀錄" : "分支對話"}</p>}
								</div>
								<Icon name="next" />
							</Link>
						))}
					</div>
				</section>
			) : null}
		</>
	);
}

type Recognition = {
	lang: string;
	continuous: boolean;
	interimResults: boolean;
	onresult: ((event: { results: ArrayLike<[{ transcript: string }]> }) => void) | null;
	onerror: (() => void) | null;
	onend: (() => void) | null;
	start: () => void;
	stop: () => void;
	abort: () => void;
};
type SpeechWindow = Window & {
	SpeechRecognition?: new () => Recognition;
	webkitSpeechRecognition?: new () => Recognition;
};

const imageTypes = ["image/jpeg", "image/png", "image/webp"] as const;
function readImage(file: File): Promise<Models["AnalysisImage"]> {
	const contentType = imageTypes.find(type => type === file.type);
	if (!contentType || file.size > 1_572_864) {
		throw new Error("請選擇 1.5 MB 以下的 JPG、PNG 或 WebP 圖片");
	}
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(new Error("圖片無法讀取"));
		reader.onload = () => {
			const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
			if (!data) reject(new Error("圖片無法讀取"));
			else resolve({ contentType, base64: data });
		};
		reader.readAsDataURL(file);
	});
}

type Turn = Omit<Models["ConversationTurn"], "result"> & { image?: Models["AnalysisImage"]; result?: Models["AnalysisResult"] };

const conversationKey = (email: string | undefined, id: string | null) => ["account", "conversation", email, id] as const;
type Conversation = Models["Conversation"];
type Reference = { id: string; revision: number };

const generationSteps = [
	{ stage: "policies", label: "找到相關政策" },
	{ stage: "evidence", label: "追溯相關法規與統計數據" },
	{ stage: "writing", label: "生成分析頁" },
	{ stage: "photo", label: "尋找政策主題照片" }
] as const;
type FeedbackError = { message: string; errorId?: string };
/** What is being made for one turn: its answer cards, or a full analysis page. */
type Making = "digest" | "page";
type Generation = { making: Making; turn: number; percent: number; stage: Models["GenerationEvent"]["stage"]; message?: string; error?: FeedbackError };

function ErrorMessage({ error }: { error: FeedbackError }) {
	return (
		<p className="form-error" role="alert">
			{error.message}
			{error.errorId && (
				<span className="error-reference">
					錯誤編號 <code>{error.errorId}</code>
				</span>
			)}
		</p>
	);
}

/** POST a generation request and read its NDJSON progress stream to the end. Returns the HTTP status. */
async function streamGeneration(
	path: "/api/pages" | "/api/digests",
	body: Models["PageGenerationRequest"] | Models["DigestRequest"],
	signal: AbortSignal,
	onEvent: (event: Models["GenerationEvent"]) => void
) {
	const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal, credentials: "same-origin" });
	const errorId = response.headers.get("x-error-id") ?? response.headers.get("x-request-id") ?? undefined;
	if (!response.ok || !response.body) {
		const problem = (await response.json().catch(() => undefined)) as Models["Problem"] | undefined;
		onEvent({ type: "error", message: problem?.message ?? "暫時無法生成", errorId: problem?.errorId ?? errorId });
		return response.status;
	}
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = "";
	let terminal = false;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += value;
			let end;
			while ((end = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, end).trim();
				buffer = buffer.slice(end + 1);
				if (!line) continue;
				const event = JSON.parse(line) as Models["GenerationEvent"];
				terminal ||= event.type === "done" || event.type === "error";
				onEvent(event);
			}
		}
	} catch (error) {
		if (signal.aborted) throw error;
	} finally {
		reader.releaseLock();
	}
	if (!terminal) onEvent({ type: "error", message: "生成連線已中斷，請再試一次。", errorId });
	return response.status;
}

function DigestCards({ digest }: { digest: Models["Digest"] }) {
	if (!digest.cards.length) return <p className="conversation-answer">{digest.note}</p>;
	return (
		<ul className="digest-rail" aria-label="重點字卡" tabIndex={0}>
			{digest.cards.map((card, index) => (
				<li className={card.canvas ? "digest-card drawn" : "digest-card"} key={index}>
					{card.canvas ? (
						<CardCanvas canvas={card.canvas} label={`${card.title}：${card.text}`} />
					) : (
						<>
							<h3>{card.title}</h3>
							<p>{card.text}</p>
						</>
					)}
					<span className="source-links">
						{digest.documents
							.filter(doc => card.sourceIds.includes(doc.id))
							.slice(0, 2)
							.map(doc => (
								<SourceLink key={doc.id} source={doc} />
							))}
					</span>
				</li>
			))}
		</ul>
	);
}

/** Answer cards being written, or the reason they were not. */
function DigestProgress({ state, onRetry }: { state: Generation; onRetry: () => void }) {
	if (state.error) {
		return (
			<div className="conversation-answer digest-status">
				<ErrorMessage error={state.error} />
				<button className="secondary" type="button" onClick={onRetry}>
					再試一次
				</button>
			</div>
		);
	}
	return (
		<div className="digest-status">
			<p className="metadata" role="status">
				{state.message ?? "整理重點"}⋯ 可以先逛逛別的頁面
			</p>
			<div className="digest-rail digest-loading" aria-hidden="true">
				{[0, 1, 2].map(index => (
					<div className="digest-card" key={index} />
				))}
			</div>
		</div>
	);
}

function GenerationProgress({ state, onRetry }: { state: Generation; onRetry: () => void }) {
	const reached = generationSteps.findIndex(step => step.stage === state.stage);
	const current = state.stage === "checking" ? generationSteps.length : Math.max(0, reached);
	return (
		<section className="surface generation" aria-live="polite">
			<h2>{state.error ? "分析頁未生成" : "正在為你整理這個問題"}</h2>
			{!state.error && <p>我們正蒐集相關政策資料，並為你生成分析。可以先離開，完成後會留在這段對話。</p>}
			<div className="generation-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.percent} aria-label="生成進度">
				<span style={{ width: state.percent + "%" }} />
			</div>
			<p className="generation-status">
				<span>{state.error ? "沒有完成" : "生成中⋯"}</span>
				<span>{state.percent}%</span>
			</p>
			<ol className="generation-steps">
				{generationSteps.map((step, index) => (
					<li key={step.stage} data-state={index < current ? "done" : index === current && !state.error ? "current" : "pending"}>
						{step.label}
					</li>
				))}
			</ol>
			{!state.error && <WaitingInsight />}
			{state.error && (
				<>
					<ErrorMessage error={state.error} />
					<button className="secondary wide" type="button" onClick={onRetry}>
						再試一次
					</button>
				</>
			)}
		</section>
	);
}
/**
 * The page last opened from a conversation, so a later message can be answered from it. Forgotten once a
 * newer turn offers other pages; the server then uses those.
 */
const openedKey = (conversationId: string) => "opened-page:" + conversationId;
function rememberPage(conversationId: string, pageId: string, turns: number) {
	sessionStorage.setItem(openedKey(conversationId), JSON.stringify({ pageId, turns }));
}
function openedPage(conversationId: string, turns: Turn[]): string | undefined {
	const saved = sessionStorage.getItem(openedKey(conversationId));
	if (!saved) return;
	const { pageId, turns: seen } = JSON.parse(saved) as { pageId: string; turns: number };
	return turns.slice(seen).some(turn => turn.generatedPageId || turn.result?.policies.length) ? undefined : pageId;
}

/** A reply written from a page, each paragraph linking to the sections it came from. */
function Answer({ answer, onOpen }: { answer: Models["PageAnswer"]; onOpen: (pageId: string) => void }) {
	return (
		<section className="conversation-answer page-answer">
			<p className="metadata">根據「{answer.pageTitle}」</p>
			{answer.paragraphs.map(paragraph => (
				<div key={paragraph.text}>
					<p>{paragraph.text}</p>
					<p className="section-links">
						{paragraph.sections.map(section => (
							<Link
								key={section.anchor}
								className="chip"
								to={cardPath(answer.pageId) + "#" + section.anchor}
								state={{ backConversation: true, excerpt: section.excerpt }}
								onClick={() => onOpen(answer.pageId)}
							>
								{section.label}
							</Link>
						))}
					</p>
				</div>
			))}
			{answer.documents.length > 0 && (
				<p className="source-links">
					{answer.documents.map(doc => (
						<SourceLink key={doc.id} source={doc} />
					))}
				</p>
			)}
		</section>
	);
}

/** What a clear topic gets: answer cards, the full analysis on request, and existing pages about it. */
function TurnResult({
	result,
	digest,
	generatedPageId,
	generation,
	later,
	busy,
	onMake,
	onOpen
}: {
	result: Models["AnalysisResult"];
	digest?: Models["Digest"];
	generatedPageId?: string;
	generation?: Generation;
	/** Saves this turn to 稍後探索, also while its cards or page are being made. */
	later?: ReactNode;
	busy: boolean;
	onMake?: (making: Making) => void;
	onOpen: (pageId: string) => void;
}) {
	const exact = result.state === "results";
	const making = generation?.making;
	const existing = result.policies.filter(policy => policy.id !== generatedPageId);
	return (
		<>
			{digest ? (
				<DigestCards digest={digest} />
			) : making === "digest" ? (
				<DigestProgress state={generation!} onRetry={() => onMake?.("digest")} />
			) : (
				onMake && (
					<button className="secondary digest-request" type="button" disabled={busy} onClick={() => onMake("digest")}>
						整理重點字卡
					</button>
				)
			)}
			{generatedPageId ? (
				<section className="conversation-answer">
					<p>我整理好了。你可以打開分析，查看相關政策、適用條件與資料來源。</p>
					<PageRow page={{ id: generatedPageId, title: result.plan?.title ?? "閱讀完整分析" }} onOpen={() => onOpen(generatedPageId)} />
				</section>
			) : making === "page" ? (
				<div className="conversation-answer">
					<GenerationProgress state={generation!} onRetry={() => onMake?.("page")} />
				</div>
			) : (
				!exact &&
				onMake &&
				(making !== "digest" || generation?.error) && (
					<button className="primary digest-request" type="button" disabled={busy} onClick={() => onMake("page")}>
						生成深入分析頁面
					</button>
				)
			)}
			{later}
			{existing.length > 0 && (
				<section className="conversation-answer page-rows">
					<h3>{exact ? "這件事已經有完整分析" : "相關的分析頁"}</h3>
					{existing.map(policy => (
						<PageRow key={policy.id} page={policy} onOpen={() => onOpen(policy.id)} />
					))}
				</section>
			)}
		</>
	);
}

const noMatchText = "你可以補充最想處理的是哪件事，例如申請資格、費用或辦理方式。";

export function Analysis() {
	const account = useAccount();
	const { pathname, search } = useLocation();
	if (account.data) return <AnalysisConversation key={account.data.email} />;
	return (
		<>
			<Header back>新的分析</Header>
			{account.isPending ? (
				<p role="status">正在確認登入狀態…</p>
			) : account.isError ? (
				<section className="surface analysis-sign-in">
					<p role="alert">暫時無法確認登入狀態。</p>
					<button className="secondary" type="button" onClick={() => void account.refetch()}>
						重試
					</button>
				</section>
			) : (
				<section className="surface analysis-sign-in">
					<p>請先登入再開始分析。</p>
					<Link className="primary" to="/login" state={{ returnTo: pathname + search }}>
						登入
					</Link>
				</section>
			)}
		</>
	);
}

function AnalysisConversation({ home = false }: { home?: boolean }) {
	const account = useAccount();
	const cache = useQueryClient();
	const navigate = useNavigate();
	const location = useLocation();
	const [params] = useSearchParams();
	const [description, setDescription] = useState<string>(location.state?.draft?.description ?? params.get("description") ?? (params.has("example") ? exampleText : ""));
	const [input, setInput] = useState<Models["AnalysisRequest"]["input"]>(location.state?.draft?.input ?? "text");
	const email = account.data?.email;
	const conversationId = params.get("conversation");
	const conversation = useQuery({
		queryKey: conversationKey(email, conversationId),
		enabled: Boolean(email && conversationId),
		staleTime: 30_000,
		// Cards may have been finished, or still be in progress, since this conversation was left.
		refetchOnMount: "always",
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/account/conversations/{id}", { params: { path: { id: conversationId! } }, signal });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法開啟這段對話");
			return response.data;
		}
	});
	const active = conversation.data;
	const turns: Turn[] = active?.turns ?? [];
	const [pending, setPending] = useState<Turn & { forkAt?: number }>();
	const [failedTurn, setFailedTurn] = useState<Turn>();
	const [composing, setComposing] = useState(false);
	const started = Boolean(conversationId || composing);
	const [error, setError] = useState<FeedbackError>();
	const [recording, setRecording] = useState(false);
	const [seconds, setSeconds] = useState(0);
	const [image, setImage] = useState<Models["AnalysisImage"] | undefined>(location.state?.draft?.image ?? location.state?.image);
	const [readingImage, setReadingImage] = useState(false);
	const [finishing, setFinishing] = useState(false);
	const [generation, setGeneration] = useState<Generation>();
	const position = useCurrentPosition();
	const finalTranscript = useRef("");
	const keepOnEnd = useRef(false);
	const recorder = useRef<Recognition | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const messageLog = useRef<HTMLDivElement>(null);
	const messageList = useRef<HTMLDivElement>(null);
	const followLatest = useRef(true);
	const currentRequest = useRef<AbortController | null>(null);
	const composer = useRef<HTMLFormElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const previousComposerTop = useRef<number | undefined>(undefined);
	const openedConversation = useRef(conversationId);

	useEffect(() => {
		if (openedConversation.current === conversationId) return;
		openedConversation.current = conversationId;
		currentRequest.current?.abort();
		currentRequest.current = null;
		setComposing(false);
		setGeneration(undefined);
		setError(undefined);
		setPending(undefined);
		setFailedTurn(undefined);
		followLatest.current = true;
	}, [conversationId]);

	useEffect(() => {
		if (location.state?.image || location.state?.draft) navigate(location.pathname + location.search, { replace: true, state: null });
	}, [location.pathname, location.search, location.state, navigate]);

	useEffect(() => {
		return () => {
			currentRequest.current?.abort();
			currentRequest.current = null;
			if (recorder.current) {
				recorder.current.onend = null;
				recorder.current.onresult = null;
				recorder.current.onerror = null;
				recorder.current.abort();
			}
		};
	}, []);

	useLayoutEffect(() => {
		const log = messageLog.current;
		const list = messageList.current;
		if (!started || !log || !list) return;
		const scrollToLatest = () => {
			if (followLatest.current) log.scrollTop = log.scrollHeight;
		};
		const observer = new ResizeObserver(scrollToLatest);
		observer.observe(log);
		observer.observe(list);
		scrollToLatest();
		return () => observer.disconnect();
	}, [started]);

	useLayoutEffect(() => {
		const field = composer.current;
		const screen = field?.closest("main");
		const previousTop = previousComposerTop.current;
		previousComposerTop.current = undefined;
		if (!started || !field || !screen) return;

		const viewport = window.visualViewport;
		const updateHeight = () => {
			if (viewport && viewport.scale === 1) screen.style.setProperty("--conversation-viewport", `${viewport.height}px`);
			else screen.style.removeProperty("--conversation-viewport");
		};
		updateHeight();
		viewport?.addEventListener("resize", updateHeight);
		window.addEventListener("resize", updateHeight);
		window.scrollTo({ top: 0, behavior: "instant" });

		const movement =
			previousTop !== undefined && !matchMedia("(prefers-reduced-motion: reduce)").matches
				? field.animate([{ transform: `translateY(${previousTop - field.getBoundingClientRect().top}px)` }, { transform: "none" }], { duration: 360, easing: "cubic-bezier(.2,.75,.22,1)" })
				: undefined;
		return () => {
			viewport?.removeEventListener("resize", updateHeight);
			window.removeEventListener("resize", updateHeight);
			screen.style.removeProperty("--conversation-viewport");
			movement?.cancel();
		};
	}, [started]);

	useEffect(() => {
		if (!recording) return;
		const start = performance.now();
		const timer = setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 200);
		return () => clearInterval(timer);
	}, [recording]);

	function startVoice() {
		setError(undefined);
		const browser = window as SpeechWindow;
		const SpeechRecognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
		if (!SpeechRecognition) {
			setError({ message: "此瀏覽器無法使用語音輸入，請改用文字輸入。" });
			return;
		}
		const recognition = new SpeechRecognition();
		recorder.current = recognition;
		recognition.lang = "zh-TW";
		recognition.continuous = true;
		recognition.interimResults = true;
		recognition.onresult = event => {
			finalTranscript.current = Array.from(event.results)
				.map(item => item[0].transcript)
				.join("");
		};
		recognition.onend = () => {
			setRecording(false);
			if (keepOnEnd.current) finishVoice();
			recorder.current = null;
		};
		recognition.onerror = () => {
			keepOnEnd.current = false;
			setFinishing(false);
			setRecording(false);
			setError({ message: "無法取得語音，請確認麥克風權限。" });
		};
		finalTranscript.current = "";
		keepOnEnd.current = true;
		setSeconds(0);
		try {
			recognition.start();
			setRecording(true);
		} catch {
			setError({ message: "無法開始錄音。" });
		}
	}

	function finishVoice() {
		keepOnEnd.current = false;
		setFinishing(false);
		const captured = finalTranscript.current.trim();
		if (captured) {
			setDescription(previous => [previous.trim(), captured].filter(Boolean).join("\n").slice(0, 2000));
			setInput("voice");
		}
	}

	function stopVoice() {
		if (!recording) return;
		setFinishing(true);
		recorder.current?.stop();
	}

	async function make(making: Making, turn: number, plan: Models["PagePlan"], ref: Reference) {
		if (currentRequest.current) return;
		followLatest.current = turn === turns.length - 1 || making === "digest";
		const request = new AbortController();
		currentRequest.current = request;
		setError(undefined);
		setGeneration({ making, turn, percent: 0, stage: "policies" });
		const target = { conversationId: ref.id, revision: ref.revision, turn };
		const fail = (error: FeedbackError) => setGeneration(previous => ({ making, turn, percent: previous?.percent ?? 0, stage: previous?.stage, error }));
		let completed: Models["GenerationEvent"] | undefined;
		let failure: FeedbackError = { message: "這次沒有生成成功，請再試一次" };
		try {
			const status = await streamGeneration(making === "page" ? "/api/pages" : "/api/digests", making === "page" ? { ...plan, ...target } : target, request.signal, event => {
				if (event.type === "progress") setGeneration({ making, turn, percent: event.percent ?? 0, stage: event.stage, message: event.message });
				else if (event.type === "done") completed = event;
				else failure = { message: event.message ?? failure.message, errorId: event.errorId };
			});
			const { pageId, digest, revision } = completed ?? {};
			if (!revision || !(pageId || digest)) {
				if (status === 409) void cache.invalidateQueries({ queryKey: conversationKey(email, ref.id) });
				cache.setQueryData<Conversation>(conversationKey(email, ref.id), previous => previous && { ...previous, digestTurn: undefined, pageTurn: undefined });
				fail(failure);
				return;
			}
			cache.setQueryData<Conversation>(
				conversationKey(email, ref.id),
				previous =>
					previous && {
						...previous,
						revision,
						digestTurn: undefined,
						pageTurn: undefined,
						turns: previous.turns.map((item, index) => (index === turn ? { ...item, ...(pageId ? { generatedPageId: pageId } : { digest }) } : item))
					}
			);
			setGeneration(undefined);
			void cache.invalidateQueries({ queryKey: ["account", "history"] });
			void cache.invalidateQueries({ queryKey: ["following"] });
		} catch (error) {
			if (!request.signal.aborted) fail({ message: error instanceof Error ? error.message : "暫時無法生成" });
		} finally {
			if (currentRequest.current === request) currentRequest.current = null;
		}
	}

	// Back in a conversation whose cards or page are still being made: follow that job instead of starting another.
	// The cached conversation may be older than the job, so wait for the server's answer.
	const makingPage = active?.pageTurn !== undefined;
	const unfinished = conversation.isFetching ? undefined : (active?.pageTurn ?? active?.digestTurn);
	useEffect(() => {
		const turn = unfinished === undefined ? undefined : turns[unfinished];
		if (!active?.revision || !turn?.result?.plan || (makingPage ? turn.generatedPageId : turn.digest) || currentRequest.current) return;
		void make(makingPage ? "page" : "digest", unfinished!, turn.result.plan, { id: active.id, revision: active.revision });
	}, [active?.id, unfinished]);

	async function submit(choice?: Models["Choice"], forkAt?: number) {
		if (currentRequest.current || readingImage || recording || finishing || account.isPending) return;
		const text = choice?.label ?? description.trim();
		const attached = choice ? undefined : image;
		if (!text && !attached) {
			setError({ message: "請先輸入內容" });
			return;
		}
		if (!account.data) {
			navigate("/login", { state: { returnTo: location.pathname + location.search, draft: { description, image, input } } });
			return;
		}
		const turn = { text, image: attached };
		followLatest.current = true;
		setGeneration(undefined);
		const prefix = active?.turns.slice(0, forkAt) ?? [];
		const request = new AbortController();
		currentRequest.current = request;
		setError(undefined);
		if (!started) {
			previousComposerTop.current = composer.current?.getBoundingClientRect().top;
			setComposing(true);
		}
		setFailedTurn(undefined);
		setPending({ ...turn, forkAt });
		try {
			const response = await api.POST("/api/analysis", {
				signal: request.signal,
				body: {
					description: text,
					input: choice ? "text" : input,
					answers: choice ? [choice.id] : undefined,
					// The server reads an earlier picture back from the conversation.
					image: attached,
					conversationId: active?.revision ? active.id : undefined,
					revision: active?.revision,
					focusPageId: active?.revision && !forkAt ? openedPage(active.id, turns) : undefined,
					forkAt
				}
			});
			if (!response.data?.conversationId || !response.data.revision) {
				if (response.response.status === 401) {
					cache.setQueryData(["account"], null);
					navigate("/login", { state: { returnTo: location.pathname + location.search, draft: { description, image, input } } });
					return;
				}
				if (response.response.status === 409 && conversationId) void conversation.refetch();
				if (!forkAt) setFailedTurn(turn);
				setError({ message: response.error?.message ?? "暫時無法使用", errorId: response.error?.errorId ?? response.response.headers.get("x-error-id") ?? undefined });
				return;
			}
			const { conversationId: id, revision, ...result } = response.data;
			const first = (forkAt ? text : (prefix[0]?.text ?? text)).replace(/\s+/g, " ").trim().slice(0, 75);
			cache.setQueryData<Conversation>(conversationKey(email, id), {
				id,
				revision,
				title: forkAt || !active?.revision ? first || "政策對話" : active.title,
				branched: Boolean(forkAt || active?.branched),
				turns: [...prefix, { ...turn, result }]
			});
			if (id !== conversationId) {
				openedConversation.current = id;
				navigate(location.pathname + "?conversation=" + encodeURIComponent(id), { replace: !active });
			}
			void cache.invalidateQueries({ queryKey: ["account", "history"] });
			if (!choice) {
				setDescription("");
				setImage(undefined);
				setInput("text");
			}
			void cache.invalidateQueries({ queryKey: ["account"] });
			if ((result.state === "generate" || result.state === "results") && result.plan) {
				currentRequest.current = null;
				setPending(undefined);
				await make("digest", prefix.length, result.plan, { id, revision });
			}
		} catch {
			if (!request.signal.aborted) {
				if (!forkAt) setFailedTurn(turn);
				setError({ message: "暫時無法使用" });
			}
		} finally {
			currentRequest.current = null;
			setPending(undefined);
		}
	}

	const lastTurn = pending ?? failedTurn;
	const messages = lastTurn ? [...turns.slice(0, pending?.forkAt), lastTurn] : turns;
	const busy = Boolean(pending) || Boolean(generation && !generation.error);
	const sendDisabled = busy || readingImage || recording || finishing || account.isPending;
	function openPage(pageId: string) {
		if (active) rememberPage(active.id, pageId, turns.length);
	}
	const hasResult = turns.some(turn => turn.result && !["clarify", "no_match"].includes(turn.result.state));
	const label = started ? "補充說明" : inputLabel;
	function leaveConversation() {
		currentRequest.current?.abort();
		currentRequest.current = null;
		transitionContent(() => {
			setComposing(false);
			if (conversationId) navigate("/", { replace: true });
			setPending(undefined);
			setFailedTurn(undefined);
			setError(undefined);
			setGeneration(undefined);
			window.scrollTo(0, 0);
		}, ".analysis-layout");
	}
	if (conversationId && !composing && !active) {
		return (
			<>
				<Header back>政策對話</Header>
				{!email && !account.isPending ? (
					<Link className="primary" to="/login" state={{ returnTo: location.pathname + location.search }}>
						請先登入
					</Link>
				) : conversation.isError ? (
					<p role="alert">{conversation.error.message}</p>
				) : (
					<p role="status">正在開啟對話…</p>
				)}
			</>
		);
	}
	return (
		<div className={started ? "analysis-layout analysis-started" : "analysis-layout"}>
			{home && !started ? (
				<header className="home-brand">
					<h1>
						<img src={wordmark} width={129} height={43} alt="日常政策所" />
					</h1>
				</header>
			) : (
				<Header back backLabel={home ? "返回首頁" : undefined} onBack={home ? leaveConversation : undefined}>
					{pending || (generation && !generation.error) ? "分析中" : active?.branched ? "分支對話" : hasResult ? "分析結果" : active ? "政策對話" : "新的分析"}
				</Header>
			)}
			<div
				className={started ? "conversation" : "conversation conversation-empty"}
				ref={messageLog}
				role="log"
				aria-label="對話訊息"
				aria-live="polite"
				tabIndex={started ? 0 : undefined}
				onScroll={event => {
					const log = event.currentTarget;
					followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 72;
				}}
			>
				<div className="conversation-messages" ref={messageList}>
					{active?.legacyResult && (
						<section className="conversation-answer">
							<p>這筆舊紀錄保留了分析結果。當時的對話訊息未儲存。</p>
							<PolicyLink policy={active.legacyResult} conversation />
						</section>
					)}
					{messages.map(({ text, image, imageId, result, digest, generatedPageId }, index) => (
						<div className="conversation-turn" key={index}>
							<div className="surface conversation-user">
								{text && <p>{text}</p>}
								{(image || imageId) && (
									<img
										className="conversation-image"
										src={image ? `data:${image.contentType};base64,${image.base64}` : `/api/account/conversation-images/${encodeURIComponent(imageId!)}`}
										alt="已附上的圖片"
									/>
								)}
							</div>
							{pending && !result && index === messages.length - 1 && (
								<p className="conversation-answer thinking" role="status">
									思考中
									<span className="thinking-dots" aria-hidden="true">
										<span>.</span>
										<span>.</span>
										<span>.</span>
									</span>
								</p>
							)}
							{result?.reply && <p className="conversation-answer">{result.reply}</p>}
							{result?.state === "clarify" && result.question && (
								<section className="conversation-answer">
									<h2>{result.question.prompt}</h2>
									<div className="cards">
										{result.question.choices.map(choice => (
											<button
												className="surface choice"
												key={choice.id}
												type="button"
												disabled={busy || readingImage || turns[index + 1]?.text === choice.label}
												onClick={() => void submit(choice, index < turns.length - 1 ? index + 1 : undefined)}
											>
												{choice.label}
												<Icon name="next" />
											</button>
										))}
									</div>
								</section>
							)}
							{result?.answer && <Answer answer={result.answer} onOpen={openPage} />}
							{result?.state === "no_match" && <p className="conversation-answer">{noMatchText}</p>}
							{result && (result.state === "generate" || result.state === "results") && (
								<TurnResult
									result={result}
									digest={digest}
									generatedPageId={generatedPageId}
									generation={generation?.turn === index ? generation : undefined}
									later={
										result.plan &&
										active?.revision && (
											<SaveButton key={`${active.id}-${index}`} id={generatedPageId ?? (result.state === "results" ? result.policies[0]?.id : undefined) ?? `chat-${active.id}-${index}`} />
										)
									}
									busy={busy}
									onOpen={openPage}
									onMake={result.plan && active?.revision ? making => void make(making, index, result.plan!, { id: active.id, revision: active.revision! }) : undefined}
								/>
							)}
						</div>
					))}
				</div>
			</div>
			<form
				className={started ? "composer docked" : "composer"}
				ref={composer}
				onSubmit={event => {
					event.preventDefault();
					void submit();
				}}
			>
				{error && <ErrorMessage error={error} />}
				<div className="surface composer-field">
					{home && !started && <h2>今天，遇到了什麼事？</h2>}
					<textarea
						ref={inputRef}
						value={description}
						onChange={event => setDescription(event.target.value)}
						onKeyDown={event => {
							if (event.key !== "Enter" || (!event.metaKey && !event.shiftKey) || event.ctrlKey || event.altKey) return;
							// Safari can end composition before the Enter that confirms a candidate.
							if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
							event.preventDefault();
							if (!event.repeat && !sendDisabled) event.currentTarget.form?.requestSubmit();
						}}
						aria-label={label}
						placeholder={started ? "補充說明⋯" : inputLabel}
						maxLength={2000}
						rows={2}
						disabled={busy}
					/>
					{image && (
						<button className="chip" type="button" aria-label="移除圖片" disabled={busy || readingImage} onClick={() => setImage(undefined)}>
							已附上 1 張圖片
						</button>
					)}
					{home && !started && (
						<div className="composer-examples" aria-label="問題範例">
							{examples.map(text => (
								<button
									key={text}
									className="chip"
									type="button"
									onClick={() => {
										setDescription(text);
										inputRef.current?.focus();
									}}
								>
									{text}
								</button>
							))}
						</div>
					)}
					<CurrentLocation state={position.state} region={position.region} onRetry={position.retry} />
					<div className="form-actions">
						<button className="icon-button" type="button" aria-label="上傳圖片" disabled={busy || readingImage} onClick={() => fileInput.current?.click()}>
							<Icon name="camera" />
						</button>
						<button
							className="icon-button"
							type="button"
							aria-label={recording ? "停止錄音" : "語音輸入"}
							data-recording={recording}
							disabled={busy || finishing}
							onClick={recording ? stopVoice : startVoice}
						>
							{recording ? <StopIcon className="icon" weight="fill" aria-hidden="true" /> : <MicrophoneIcon className="icon" aria-hidden="true" />}
						</button>
						{recording && (
							<span className="recording-time" role="timer" aria-label="錄音時間">
								{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
							</span>
						)}
						<button className="primary icon-button send" aria-label="送出" aria-keyshortcuts="Meta+Enter Shift+Enter" disabled={sendDisabled}>
							<Icon name="send" />
						</button>
					</div>
				</div>
				<input
					hidden
					ref={fileInput}
					type="file"
					accept={imageTypes.join(",")}
					onChange={async event => {
						const file = event.currentTarget.files?.[0];
						event.currentTarget.value = "";
						if (!file) return;
						setReadingImage(true);
						try {
							setImage(await readImage(file));
							setError(undefined);
						} catch (error) {
							setError({ message: error instanceof Error ? error.message : "圖片無法讀取" });
						} finally {
							setReadingImage(false);
						}
					}}
				/>
			</form>
			{home && !started && <HomeExtras email={email} />}
		</div>
	);
}

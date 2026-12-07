import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api, type Models } from "./api";
import { Header, Icon, PolicyLink } from "./parts";

const examples = ["長輩健保費", "退休還要繳？", "補助差在哪？"];
const exampleText = "健保費真的好煩，為什麼有人不用繳，有人還要繳？我爸退休了還是要繳。";
const inputLabel = "說說發生了什麼事⋯";
export function Home() {
	const history = useQuery({
		queryKey: ["account", "history"],
		queryFn: async ({ signal }) => (await api.GET("/api/account/history", { signal })).data ?? []
	});
	return (
		<>
			<Header>日常政策所</Header>
			<section className="surface capture">
				<Link to="/analysis" className="input-start">
					{inputLabel}
				</Link>
				<div className="capture-actions">
					<Link className="round-button" to="/analysis?voice=1" aria-label="語音輸入">
						<Icon name="mic" />
					</Link>
					<Link className="icon-button camera" to="/analysis?image=1" aria-label="上傳圖片">
						<Icon name="camera" />
					</Link>
				</div>
			</section>
			<div className="chips">
				{examples.map((text, index) => (
					<Link key={text} className="chip" to={`/analysis?example=${index + 1}`}>
						{text}
					</Link>
				))}
			</div>
			{history.data?.length ? (
				<section className="section-gap">
					<h2>過去對話</h2>
					<div className="cards">
						{history.data.map(item => (
							<Link key={item.policyId ?? item.title} className="surface policy-link" to={item.policyId ? "/policies/" + item.policyId : "/analysis"}>
								<div>
									<strong>{item.title}</strong>
									<p>{item.tags.map(tag => "#" + tag).join(" ")}</p>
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

type Draft = Pick<Models["AnalysisRequest"], "description" | "input" | "image" | "answers"> & { supplement: string };
let loginDraft: Draft | undefined;

export function Analysis() {
	const cache = useQueryClient();
	const { pathname, search } = useLocation();
	const [params] = useSearchParams();
	const [description, setDescription] = useState(loginDraft?.description ?? params.get("description") ?? (params.has("example") ? exampleText : ""));
	const [input, setInput] = useState<Models["AnalysisRequest"]["input"]>(loginDraft?.input ?? "text");
	const [answers, setAnswers] = useState<string[]>(loginDraft?.answers ?? []);
	const [supplement, setSupplement] = useState(loginDraft?.supplement ?? "");
	const [result, setResult] = useState<Models["AnalysisResult"]>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [needsLogin, setNeedsLogin] = useState(false);
	const [voice, setVoice] = useState(params.has("voice"));
	const [recording, setRecording] = useState(false);
	const [transcript, setTranscript] = useState("");
	const [seconds, setSeconds] = useState(0);
	const [image, setImage] = useState<Models["AnalysisImage"] | undefined>(loginDraft?.image);
	const [readingImage, setReadingImage] = useState(false);
	const [finishing, setFinishing] = useState(false);
	const finalTranscript = useRef("");
	const keepOnEnd = useRef(false);
	const recorder = useRef<Recognition | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const imagePicker = useRef<HTMLDialogElement>(null);

	useEffect(() => {
		if (params.has("image") && !image && !imagePicker.current?.open) imagePicker.current?.showModal();
	}, [params, image]);

	useEffect(() => {
		loginDraft = undefined;
		return () => {
			if (recorder.current) {
				recorder.current.onend = null;
				recorder.current.onresult = null;
				recorder.current.onerror = null;
				recorder.current.abort();
			}
		};
	}, []);

	useEffect(() => {
		if (!recording) return;
		const timer = setInterval(() => setSeconds(value => value + 1), 1000);
		return () => clearInterval(timer);
	}, [recording]);

	function startVoice() {
		setError("");
		const browser = window as SpeechWindow;
		const SpeechRecognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
		if (!SpeechRecognition) {
			setError("此瀏覽器無法使用語音輸入，請改用文字輸入。");
			setVoice(false);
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
			setTranscript(finalTranscript.current);
		};
		recognition.onend = () => {
			setRecording(false);
			if (keepOnEnd.current) finishVoice();
		};
		recognition.onerror = () => {
			keepOnEnd.current = false;
			setFinishing(false);
			setRecording(false);
			setError("無法取得語音，請確認麥克風權限。");
		};
		finalTranscript.current = "";
		keepOnEnd.current = false;
		setTranscript("");
		setSeconds(0);
		setVoice(true);
		try {
			recognition.start();
			setRecording(true);
		} catch {
			setError("無法開始錄音。");
		}
	}

	function finishVoice() {
		keepOnEnd.current = false;
		setFinishing(false);
		const captured = finalTranscript.current.trim();
		if (captured) {
			setDescription(previous => [previous.trim(), captured].filter(Boolean).join("\n").slice(0, 2000));
			setInput("voice");
			setResult(undefined);
			setAnswers([]);
		}
		setVoice(false);
	}

	function endVoice(keep: boolean) {
		if (!keep) {
			keepOnEnd.current = false;
			recorder.current?.abort();
			setFinishing(false);
			setRecording(false);
			setVoice(false);
			return;
		}
		if (!recording) {
			finishVoice();
			return;
		}
		keepOnEnd.current = true;
		setFinishing(true);
		recorder.current?.stop();
	}

	async function analyze(choices = answers) {
		if (busy || readingImage) return;
		if (!description.trim() && !supplement.trim() && !image) {
			setError("請先輸入內容");
			return;
		}
		setError("");
		setNeedsLogin(false);
		setBusy(true);
		try {
			const combined = [description.trim(), supplement.trim()].filter(Boolean).join("\n");
			const response = await api.POST("/api/analysis", { body: { description: combined, input, answers: choices, image } });
			if (response.data) {
				setResult(response.data);
				setDescription(combined);
				setSupplement("");
				setAnswers(choices);
				void cache.invalidateQueries({ queryKey: ["account"] });
			} else {
				setNeedsLogin(response.response.status === 401);
				setError(response.error?.message ?? "暫時無法使用");
			}
		} catch {
			setError("暫時無法使用");
		} finally {
			setBusy(false);
		}
	}

	if (voice)
		return (
			<>
				<Header back>語音輸入</Header>
				<div className="surface voice-transcript" aria-live="polite">
					{transcript}
				</div>
				<div className="wave" aria-hidden="true">
					{[14, 23, 40, 56, 35, 49, 68, 40, 28, 54, 43, 29, 13, 30, 18].map((height, index) => (
						<span key={index} style={{ height }} />
					))}
				</div>
				<p className="timer">
					{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
				</p>
				{error && <p role="alert">{error}</p>}
				{recording || transcript ? (
					<button className="primary wide" type="button" disabled={finishing} onClick={() => endVoice(true)}>
						停止錄音
					</button>
				) : (
					<button className="primary wide" type="button" onClick={startVoice}>
						語音輸入
					</button>
				)}
				<button className="secondary wide" type="button" onClick={() => endVoice(false)}>
					取消
				</button>
			</>
		);

	function edit(next: string) {
		setDescription(next);
		setResult(undefined);
		setAnswers([]);
	}

	return (
		<>
			<Header back>{busy ? "分析中" : result?.state === "results" ? "分析結果" : "新的分析"}</Header>
			<form
				onSubmit={event => {
					event.preventDefault();
					void analyze();
				}}
			>
				{result ? (
					<div className="surface description-preview">{description}</div>
				) : (
					<div className="surface text-entry">
						<textarea disabled={busy} value={description} onChange={event => edit(event.target.value)} aria-label={inputLabel} placeholder={inputLabel} maxLength={2000} />
						{image && (
							<button className="chip" type="button" aria-label="移除圖片" disabled={busy || readingImage} onClick={() => setImage(undefined)}>
								已附上 1 張圖片
							</button>
						)}
					</div>
				)}
				{result?.state === "clarify" && result.question && (
					<section className="section-gap">
						<h2>{result.question.prompt}</h2>
						<div className="cards">
							{result.question.choices.map(choice => (
								<button className="surface choice" key={choice.id} type="button" disabled={busy} onClick={() => void analyze([...answers.slice(-2), choice.id])}>
									{choice.label}
									<Icon name="next" />
								</button>
							))}
						</div>
					</section>
				)}
				{result?.state === "results" && (
					<section className="section-gap">
						<h2>以下是你可能感興趣的公共政策</h2>
						<div className="cards">
							{result.policies.map(policy => (
								<PolicyLink key={policy.id} policy={policy} />
							))}
						</div>
					</section>
				)}
				{result?.state === "no_match" && (
					<p className="section-gap" role="status">
						找不到相關政策，請補充說明。
					</p>
				)}
				{error && (
					<p role="alert" className="form-error">
						{error}
					</p>
				)}
				{needsLogin && (
					<Link
						className="secondary"
						to="/login"
						state={{ returnTo: pathname + search }}
						onClick={() => {
							loginDraft = { description, supplement, input, image, answers };
						}}
					>
						登入
					</Link>
				)}
				{result && (
					<textarea
						disabled={busy}
						className="surface supplement"
						aria-label="補充說明"
						placeholder="補充說明⋯"
						maxLength={Math.max(0, 1999 - description.length)}
						value={supplement}
						onChange={event => setSupplement(event.target.value)}
					/>
				)}
				<div className="form-actions">
					<button className="icon-button" type="button" aria-label="語音輸入" disabled={busy} onClick={startVoice}>
						<Icon name="mic" />
					</button>
					<button className="icon-button" type="button" aria-label="上傳圖片" disabled={busy || readingImage} onClick={() => imagePicker.current?.showModal()}>
						<Icon name="camera" />
					</button>
					<button className="primary icon-button send" aria-label="送出" disabled={busy || readingImage}>
						<Icon name="send" />
					</button>
				</div>
			</form>
			<dialog ref={imagePicker} className="popup" aria-labelledby="image-source-title">
				<div className="popup-title">
					<h2 id="image-source-title">圖片來源</h2>
					<button className="icon-button" aria-label="關閉" type="button" onClick={() => imagePicker.current?.close()}>
						<Icon name="close" />
					</button>
				</div>
				<button className="secondary wide" type="button" onClick={() => fileInput.current?.click()}>
					選擇圖片
				</button>
				<input
					hidden
					ref={fileInput}
					type="file"
					accept={imageTypes.join(",")}
					onChange={async event => {
						const file = event.target.files?.[0];
						event.target.value = "";
						imagePicker.current?.close();
						if (!file) return;
						setReadingImage(true);
						try {
							setImage(await readImage(file));
							setResult(undefined);
							setAnswers([]);
							setError("");
						} catch (error) {
							setError(error instanceof Error ? error.message : "圖片無法讀取");
						} finally {
							setReadingImage(false);
						}
					}}
				/>
			</dialog>
		</>
	);
}

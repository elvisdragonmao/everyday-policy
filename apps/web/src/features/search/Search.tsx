import type { SearchHit, SearchMode } from "@everyday-policy/contracts";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/icons/MagnifyingGlass";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { postSearch } from "./api";

// The three modes the CLI exposes, shown side by side so each can be tried against the same query.
const MODES: Array<{ id: SearchMode; label: string; hint: string }> = [
	{ id: "keyword", label: "關鍵字", hint: "BM25（Jieba），不需模型" },
	{ id: "hybrid", label: "混合", hint: "BM25 ＋ 向量，倒數排名融合" },
	{ id: "policy", label: "政策", hint: "命中歸戶到相關政策" }
];

const OWNER_LABELS: Record<string, string> = { policy: "政策", law_article: "法條", source: "來源" };

// The owner types in the order their sections are shown. Each is retrieved as its own top-k before
// fusion, so grouping the results back by type shows what each type contributed.
const TYPE_ORDER = ["policy", "source", "law_article"] as const;

function RefLink({ item }: { item: { label: string; link: string | null } }) {
	return item.link ? (
		<a href={item.link} target="_blank" rel="noreferrer" className="link link-hover">
			{item.label}
		</a>
	) : (
		<span>{item.label}</span>
	);
}

function HitCard({ hit }: { hit: SearchHit }) {
	return (
		<article className="grid gap-1 rounded-lg border border-base-300 p-3">
			<div className="flex items-baseline gap-2">
				<span className="badge badge-sm badge-ghost">{OWNER_LABELS[hit.ownerType] ?? hit.ownerType}</span>
				{hit.link ? (
					<a href={hit.link} target="_blank" rel="noreferrer" className="link link-hover font-semibold">
						{hit.label}
					</a>
				) : (
					<span className="font-semibold">{hit.label}</span>
				)}
				<span className="ml-auto font-mono text-xs opacity-60">{hit.score.toFixed(3)}</span>
			</div>
			<p className="line-clamp-2 text-sm opacity-80">{hit.text}</p>
			{hit.evidence && (
				<p className="text-xs opacity-70">
					命中來源：
					{hit.evidence.link ? (
						<a href={hit.evidence.link} target="_blank" rel="noreferrer" className="link link-hover">
							{hit.evidence.label}
						</a>
					) : (
						hit.evidence.label
					)}
				</p>
			)}
			{hit.attribution && (hit.attribution.laws.length > 0 || hit.attribution.sources.length > 0) && (
				<div className="mt-1 grid gap-1 border-t border-base-200 pt-2 text-xs">
					{hit.attribution.laws.length > 0 && (
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<span className="opacity-60">相關法規：</span>
							{hit.attribution.laws.map((ref, i) => (
								<RefLink key={`law-${i}`} item={ref} />
							))}
						</div>
					)}
					{hit.attribution.sources.length > 0 && (
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<span className="opacity-60">相關來源：</span>
							{hit.attribution.sources.map((ref, i) => (
								<RefLink key={`src-${i}`} item={ref} />
							))}
						</div>
					)}
				</div>
			)}
		</article>
	);
}

export function Search() {
	const [query, setQuery] = useState("");
	const [mode, setMode] = useState<SearchMode>("keyword");
	const search = useMutation({ mutationFn: ({ query, mode }: { query: string; mode: SearchMode }) => postSearch(query, mode) });

	function submit(event: React.FormEvent) {
		event.preventDefault();
		const trimmed = query.trim();
		if (trimmed) {
			search.mutate({ query: trimmed, mode });
		}
	}

	// Group hits by owner type so each type's contribution (its own top-k before fusion) is visible,
	// rather than a single flat list where you cannot tell which type retrieved what.
	const groups = search.isSuccess ? TYPE_ORDER.map(type => ({ type, hits: search.data.hits.filter(hit => hit.ownerType === type) })).filter(group => group.hits.length > 0) : [];

	return (
		<section aria-label="政策檢索" className="grid gap-4 border-t border-base-300 pt-6">
			<form onSubmit={submit} className="grid gap-3">
				<div className="flex flex-wrap gap-2" role="radiogroup" aria-label="檢索模式">
					{MODES.map(option => (
						<button
							key={option.id}
							type="button"
							role="radio"
							aria-checked={mode === option.id}
							title={option.hint}
							className={`btn h-auto min-h-10 px-4 py-1.5 ${mode === option.id ? "btn-primary" : "btn-outline"}`}
							onClick={() => setMode(option.id)}
						>
							{option.label}
						</button>
					))}
				</div>
				<p className="text-sm opacity-70">{MODES.find(option => option.id === mode)?.hint}</p>
				<div className="flex gap-2">
					<input
						type="search"
						value={query}
						onChange={event => setQuery(event.target.value)}
						placeholder="輸入問題或關鍵字，例如：我爸退休還要繳健保"
						aria-label="檢索字詞"
						className="input input-bordered h-auto min-h-12 flex-1 text-lg"
					/>
					<button type="submit" className="btn btn-neutral h-auto min-h-12 px-5" disabled={search.isPending || !query.trim()}>
						<MagnifyingGlassIcon aria-hidden="true" size={20} />
						{search.isPending ? "檢索中…" : "檢索"}
					</button>
				</div>
			</form>

			<div role="status" aria-live="polite" className="grid gap-4">
				{search.isError && <p className="text-error">檢索失敗，請再試一次。</p>}
				{search.data?.degraded && <p className="text-warning text-sm">向量服務未啟動，已退回關鍵字檢索。</p>}
				{search.isSuccess && search.data.hits.length === 0 && <p className="opacity-70">沒有符合的結果。</p>}
				{groups.map(group => (
					<div key={group.type} className="grid gap-2">
						<h3 className="text-sm font-semibold opacity-60">
							{OWNER_LABELS[group.type] ?? group.type}
							<span className="ml-1 font-normal">（{group.hits.length}）</span>
						</h3>
						{group.hits.map((hit, index) => (
							<HitCard key={`${group.type}-${hit.ownerId}-${hit.seq}-${index}`} hit={hit} />
						))}
					</div>
				))}
			</div>
		</section>
	);
}

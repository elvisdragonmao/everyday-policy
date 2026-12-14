import { policyCategories } from "@everyday-policy/contracts";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { api } from "./api";
import { EditorialPolicyCard, Header } from "./parts";

const categories = ["全部", ...policyCategories];
export function Explore() {
	const [params, setParams] = useSearchParams();
	const { state } = useLocation();
	const query = params.get("q") ?? "";
	const category = params.get("category") ?? "";
	const [input, setInput] = useState(query);
	useEffect(() => {
		setInput(query);
	}, [query]);
	const policies = useQuery({
		placeholderData: keepPreviousData,
		queryKey: ["policies", query, category],
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/policies", { signal, params: { query: { q: query || undefined, category: category || undefined } } });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法使用");
			return response.data;
		}
	});
	const edition = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (!policies.data || policies.isPlaceholderData || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		edition.current?.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
	}, [category, policies.data, policies.isPlaceholderData, query]);
	const cards = policies.data ?? [];
	const lead = !query && !category ? cards.find(policy => policy.cover) : undefined;
	const others = cards.filter(policy => policy !== lead);
	return (
		<>
			<Header back={!!query} backLabel="返回探索" onBack={() => setParams({}, { replace: true, state })}>
				{query ? "搜尋" : "探索"}
			</Header>
			<form
				className="field search"
				role="search"
				onSubmit={event => {
					event.preventDefault();
					setParams(input.trim() ? { q: input.trim() } : {}, { replace: true, state });
				}}
			>
				<button type="submit" className="icon-button" aria-label="搜尋">
					<MagnifyingGlassIcon size={21} />
				</button>
				<input className="search-field" value={input} onChange={event => setInput(event.target.value)} maxLength={200} aria-label="搜尋政策、生活關鍵字" placeholder="搜尋政策、生活關鍵字" />
			</form>
			{query ? (
				<h2 className="section-gap">搜尋結果</h2>
			) : (
				<div className="chips">
					{categories.map((name, index) => (
						<button className="chip" type="button" key={name} aria-pressed={category === (index ? name : "")} onClick={() => setParams(index ? { category: name } : {}, { replace: true, state })}>
							{name}
						</button>
					))}
				</div>
			)}
			<div ref={edition} className="explore-edition" data-loading={policies.isPlaceholderData} aria-busy={policies.isFetching} aria-live="polite">
				{lead && (
					<div className="explore-headlines">
						<EditorialPolicyCard policy={lead} lead />
						{others.length > 0 && (
							<div className="explore-briefs">
								{others.slice(0, 2).map(policy => (
									<EditorialPolicyCard key={policy.id} policy={policy} />
								))}
							</div>
						)}
					</div>
				)}
				<div className="explore-grid">
					{(lead ? others.slice(2) : others).map(policy => (
						<EditorialPolicyCard key={policy.id} policy={policy} />
					))}
				</div>
			</div>
			{policies.isError && <p role="alert">{policies.error.message}</p>}
			{policies.data?.length === 0 && <p role="status">找不到相關政策</p>}
		</>
	);
}

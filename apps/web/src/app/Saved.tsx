import { ClockIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { api, useAccount, type Models } from "./api";
import { Link, useNavigate } from "./motion";
import { Header, Icon, PolicyLink } from "./parts";

function useReadLater() {
	const account = useAccount();
	return useQuery({
		queryKey: ["read-later"],
		enabled: Boolean(account.data),
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/read-later", { signal });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法使用");
			return response.data;
		},
		// Saved topics may still be in the making.
		refetchInterval: query => (query.state.data?.some(item => item.state === "generating") ? 5000 : false)
	});
}

function useSaveLater(id: string) {
	const cache = useQueryClient();
	const navigate = useNavigate();
	const { pathname, search } = useLocation();
	return useMutation({
		mutationFn: async (save: boolean) => {
			const options = { params: { path: { id } } };
			const { response } = save ? await api.PUT("/api/read-later/{id}", options) : await api.DELETE("/api/read-later/{id}", options);
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: pathname + search } });
				return false;
			}
			if (!response.ok) throw new Error("無法更新稍後探索");
			return save;
		},
		onSuccess: () => cache.invalidateQueries({ queryKey: ["read-later"] })
	});
}

/**
 * Save a page, or a conversation turn whose page is not finished, to 稍後探索.
 * Once saved, the button confirms it and fades out. Removing an item is done in the saved list.
 */
export function LaterButton({ id }: { id: string }) {
	const account = useAccount();
	const later = useReadLater();
	const save = useSaveLater(id);
	const [hidden, setHidden] = useState(false);
	const added = save.data === true;
	// Stay hidden when the item changes from the conversation turn to its finished page.
	if (!hidden && save.isIdle && later.data?.some(item => item.key === id)) setHidden(true);
	if (hidden || account.isPending || (account.data && later.isPending)) return null;
	if (added) {
		return (
			<span className="chip later-button later-added" role="status" onAnimationEnd={() => setHidden(true)}>
				<ClockIcon size={17} weight="fill" aria-hidden="true" />
				已加入稍後探索
			</span>
		);
	}
	return (
		<>
			<button className="chip later-button" type="button" disabled={save.isPending} onClick={() => save.mutate(true)}>
				<ClockIcon size={17} aria-hidden="true" />
				稍後探索
			</button>
			{save.isError && <p role="alert">{save.error.message}</p>}
		</>
	);
}

const laterStates: Record<Exclude<Models["ReadLaterItem"]["state"], "ready">, string> = {
	generating: "整理中",
	cards: "重點字卡已整理好，尚未生成分析頁",
	unfinished: "尚未整理完成，打開對話可再試一次"
};

function LaterItem({ item }: { item: Models["ReadLaterItem"] }) {
	const save = useSaveLater(item.key);
	return (
		<div className="later-item">
			{item.policy ? (
				<PolicyLink policy={item.policy} />
			) : (
				<Link className="surface policy-link" to={"/analysis?conversation=" + encodeURIComponent(item.conversationId ?? "")}>
					<div>
						<strong>{item.title}</strong>
						{item.state !== "ready" && (
							<p className="policy-state">
								{laterStates[item.state]}
								{item.state === "generating" && item.percent !== undefined && ` ${item.percent}%`}
							</p>
						)}
					</div>
					<Icon name="next" />
				</Link>
			)}
			<button className="icon-button" type="button" aria-label={`從稍後探索移除「${item.title}」`} disabled={save.isPending} onClick={() => save.mutate(false)}>
				<XIcon size={18} aria-hidden="true" />
			</button>
			{save.isError && <p role="alert">{save.error.message}</p>}
		</div>
	);
}

function Empty({ title, hint }: { title: string; hint: string }) {
	return (
		<div className="surface empty">
			<Icon name="bookmark" />
			<p>{title}</p>
			<p className="metadata">{hint}</p>
			<Link className="primary" to="/explore">
				探索政策
			</Link>
		</div>
	);
}

/** 收藏: topics to read when there is time, and topics already read and followed for the long term. */
export function Saved() {
	const account = useAccount();
	const [params] = useSearchParams();
	const following = useQuery({
		queryKey: ["following"],
		enabled: Boolean(account.data),
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/following", { signal });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法使用");
			return response.data;
		}
	});
	const later = useReadLater();
	const tracking = params.get("tab") === "tracking";
	const shown = tracking ? following : later;
	const tabs = [
		{ label: "稍後探索", to: "/following", current: !tracking, count: later.data?.length },
		{ label: "議題追蹤", to: "/following?tab=tracking", current: tracking, count: following.data?.length }
	];
	return (
		<>
			<Header>我的收藏</Header>
			{account.isError && <p role="alert">{account.error.message}</p>}
			{account.data === null && (
				<div className="surface empty">
					<Icon name="bookmark" />
					<p>請先登入</p>
					<Link className="primary" to="/login" state={{ returnTo: "/following" }}>
						登入
					</Link>
				</div>
			)}
			{account.data && (
				<>
					<nav className="saved-tabs" aria-label="收藏分類">
						{tabs.map(tab => (
							<Link key={tab.label} to={tab.to} replace aria-current={tab.current ? "page" : undefined}>
								{tab.label}
								{tab.count ? <span>{tab.count}</span> : null}
							</Link>
						))}
					</nav>
					{shown.isError && <p role="alert">{shown.error.message}</p>}
					{tracking
						? following.data &&
							(following.data.length ? (
								<div className="cards">
									{following.data.map(policy => (
										<PolicyLink policy={policy} key={policy.id} />
									))}
								</div>
							) : (
								<Empty title="還沒有追蹤的議題" hint="讀完後想持續關注的議題，按「追蹤議題」就會留在這裡。" />
							))
						: later.data &&
							(later.data.length ? (
								<div className="cards">
									{later.data.map(item => (
										<LaterItem item={item} key={item.key} />
									))}
								</div>
							) : (
								<Empty title="沒有待讀的議題" hint="有興趣但現在沒時間看，按「稍後探索」先存起來。" />
							))}
				</>
			)}
		</>
	);
}

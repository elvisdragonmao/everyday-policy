import { BookmarkSimpleIcon, ClockIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { api, useAccount, type Models } from "./api";
import { Link, useNavigate } from "./motion";
import { Header, Icon, PolicyLink } from "./parts";

function useSavedItems() {
	const account = useAccount();
	return useQuery({
		queryKey: ["following"],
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

function useSaveTopic(id: string) {
	const cache = useQueryClient();
	const navigate = useNavigate();
	const { pathname, search } = useLocation();
	return useMutation({
		mutationFn: async (save: boolean) => {
			const options = { params: { path: { id } } };
			const { response } = save ? await api.PUT("/api/following/{id}", options) : await api.DELETE("/api/following/{id}", options);
			if (response.status === 401) {
				navigate("/login", { state: { returnTo: pathname + search } });
				return false;
			}
			if (!response.ok) throw new Error("無法更新收藏");
			return save;
		},
		onSuccess: () => cache.invalidateQueries({ queryKey: ["following"] })
	});
}

/** The label follows the topic's stage. All buttons toggle the same membership. */
export function SaveButton({ id }: { id: string }) {
	const account = useAccount();
	const pending = id.startsWith("chat-");
	const status = useQuery({
		queryKey: ["following", id],
		enabled: Boolean(account.data),
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/following/{id}", { params: { path: { id } }, signal });
			if (!response.data) throw new Error("無法讀取收藏");
			return response.data.followed;
		}
	});
	const save = useSaveTopic(id);
	const saved = Boolean(account.data && status.data);
	const SaveIcon = pending ? ClockIcon : BookmarkSimpleIcon;
	if (account.data && status.isError)
		return (
			<button className="chip" type="button" onClick={() => void status.refetch()}>
				重新讀取收藏
			</button>
		);
	return (
		<>
			<button
				type="button"
				className="chip save-topic"
				aria-pressed={saved}
				disabled={account.isPending || Boolean(account.data && status.isPending) || save.isPending}
				onClick={() => save.mutate(!saved)}
			>
				<SaveIcon size={17} weight={saved ? "fill" : "regular"} aria-hidden="true" />
				{pending ? (saved ? "已加入稍後探索" : "稍後探索") : saved ? "追蹤中" : "追蹤議題"}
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

function SavedItem({ item }: { item: Models["ReadLaterItem"] }) {
	const save = useSaveTopic(item.key);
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
			<button className="icon-button" type="button" aria-label={`從收藏移除「${item.title}」`} disabled={save.isPending} onClick={() => save.mutate(false)}>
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

export function Saved() {
	const account = useAccount();
	const saved = useSavedItems();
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
			{account.data && saved.isError && <p role="alert">{saved.error.message}</p>}
			{account.data &&
				saved.data &&
				(saved.data.length ? (
					<div className="cards">
						{saved.data.map(item => (
							<SavedItem key={item.key} item={item} />
						))}
					</div>
				) : (
					<Empty title="還沒有收藏的議題" hint="在對話中按「稍後探索」，或在分析頁按「追蹤議題」，都會存到這裡。" />
				))}
		</>
	);
}

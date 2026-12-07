import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Models } from "./api";
import { Header } from "./parts";

const states: Record<Models["ProviderStatus"]["state"], string> = {
	unavailable: "未設定",
	ready: "可登入",
	authorizing: "等待授權",
	connected: "已登入",
	failed: "授權失敗",
	external: "請在終端機執行 claude auth login"
};

export function Admin() {
	const cache = useQueryClient();
	const providers = useQuery({
		queryKey: ["admin", "providers"],
		queryFn: async ({ signal }) => {
			const { data, response, error } = await api.GET("/api/admin/providers", { signal });
			if (response.status === 401) return null;
			if (!data) throw new Error(error?.message ?? "暫時無法使用");
			return data;
		},
		refetchInterval: query => (query.state.data?.some(provider => provider.state === "authorizing") ? 2000 : false)
	});
	const refresh = () => cache.invalidateQueries({ queryKey: ["admin", "providers"] });
	const unlock = useMutation({
		mutationFn: async (password: string) => {
			const { response, error } = await api.POST("/api/admin/session", { body: { password } });
			if (!response.ok) throw new Error(error?.message ?? "無法登入管理頁");
		},
		onSuccess: refresh
	});
	const connect = useMutation({
		mutationFn: async () => {
			const { response, error } = await api.POST("/api/admin/providers/{provider}/authorize", {
				params: { path: { provider: "codex" } }
			});
			if (!response.ok) throw new Error(error?.message ?? "無法啟動登入");
		},
		onSettled: refresh
	});
	const lock = useMutation({
		mutationFn: async () => {
			const { response } = await api.DELETE("/api/admin/session");
			if (!response.ok) throw new Error("無法登出");
		},
		onSuccess: async () => {
			await cache.cancelQueries({ queryKey: ["admin", "providers"] });
			cache.setQueryData(["admin", "providers"], null);
		}
	});

	return (
		<>
			<Header>管理</Header>
			{providers.isPending ? null : !providers.data ? (
				<form
					className="login-form"
					onSubmit={event => {
						event.preventDefault();
						const password = new FormData(event.currentTarget).get("password");
						if (typeof password === "string") unlock.mutate(password);
					}}
				>
					<label>
						管理密碼
						<span className="field">
							<input type="password" name="password" autoComplete="current-password" required maxLength={256} />
						</span>
					</label>
					<button className="primary wide" disabled={unlock.isPending}>
						登入
					</button>
				</form>
			) : (
				<>
					{providers.data.map(provider => (
						<section className="surface account-stats" key={provider.provider}>
							<h2>{provider.provider === "codex" ? "Codex" : "Claude Code"}</h2>
							<p>{states[provider.state]}</p>
							{provider.state === "external" && (
								<a className="secondary wide centered" href="https://code.claude.com/docs/en/authentication" target="_blank" rel="noreferrer">
									Claude Code 登入說明
								</a>
							)}
							{provider.provider === "codex" && ["ready", "failed"].includes(provider.state) && (
								<button className="primary wide" type="button" disabled={connect.isPending} onClick={() => connect.mutate()}>
									登入 Codex
								</button>
							)}
							{provider.verificationUrl && provider.userCode && (
								<>
									<code className="device-code">{provider.userCode}</code>
									<a className="secondary wide centered" href={provider.verificationUrl} target="_blank" rel="noreferrer">
										前往 OpenAI 授權
									</a>
								</>
							)}
						</section>
					))}
					<button className="secondary wide" type="button" disabled={lock.isPending} onClick={() => lock.mutate()}>
						登出
					</button>
				</>
			)}
			{(unlock.error || connect.error || lock.error || providers.error) && (
				<p className="form-error" role="alert">
					{(unlock.error || connect.error || lock.error || providers.error)?.message}
				</p>
			)}
		</>
	);
}

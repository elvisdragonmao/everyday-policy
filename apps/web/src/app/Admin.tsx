import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, type Models } from "./api";
import { Header } from "./parts";

type Provider = Models["ProviderStatus"]["provider"];
type Setting = Models["AiTaskSetting"];

const states: Record<Models["ProviderStatus"]["state"], string> = {
	unavailable: "伺服器尚未設定",
	ready: "可登入",
	authorizing: "等待授權",
	connected: "已登入",
	failed: "授權失敗",
	external: "請在終端機登入"
};
const names: Record<Provider, string> = { codex: "Codex（ChatGPT）", claude: "Claude" };
const tasks: Record<Setting["task"], { label: string; hint: string }> = {
	analysis: { label: "分析問題", hint: "判斷問題範圍、追問，需要快，例如 claude 的 haiku" },
	generation: { label: "生成分析頁", hint: "查資料並寫成一頁，例如 claude 的 sonnet" }
};

function ProviderCard({ provider, onChange }: { provider: Models["ProviderStatus"]; onChange: () => void }) {
	const [code, setCode] = useState("");
	const path = { params: { path: { provider: provider.provider } } };
	const connect = useMutation({
		mutationFn: async () => {
			const { response, error } = await api.POST("/api/admin/providers/{provider}/authorize", path);
			if (!response.ok) throw new Error(error?.message ?? "無法啟動登入");
		},
		onSettled: onChange
	});
	const submit = useMutation({
		mutationFn: async () => {
			const { response, error } = await api.POST("/api/admin/providers/{provider}/code", { ...path, body: { code: code.trim() } });
			if (!response.ok) throw new Error(error?.message ?? "授權碼無法使用");
			setCode("");
		},
		onSettled: onChange
	});
	const signOut = useMutation({
		mutationFn: async () => {
			const { response } = await api.DELETE("/api/admin/providers/{provider}/authorize", path);
			if (!response.ok) throw new Error("無法登出");
		},
		onSettled: onChange
	});
	const error = connect.error || submit.error || signOut.error;
	return (
		<section className="surface account-stats">
			<h2>{names[provider.provider]}</h2>
			<p>{states[provider.state]}</p>
			{provider.message && (
				<p className="form-error" role="alert">
					{provider.message}
				</p>
			)}
			{["ready", "failed"].includes(provider.state) && (
				<button className="primary wide" type="button" disabled={connect.isPending} onClick={() => connect.mutate()}>
					登入 {names[provider.provider]}
				</button>
			)}
			{provider.provider === "codex" && provider.verificationUrl && provider.userCode && (
				<>
					<code className="device-code">{provider.userCode}</code>
					<a className="secondary wide centered" href={provider.verificationUrl} target="_blank" rel="noreferrer">
						前往 OpenAI 授權
					</a>
				</>
			)}
			{provider.provider === "claude" && provider.verificationUrl && (
				<>
					<a className="secondary wide centered" href={provider.verificationUrl} target="_blank" rel="noreferrer">
						前往 Claude 授權
					</a>
					{provider.needsCode ? (
						<form
							className="admin-code"
							onSubmit={event => {
								event.preventDefault();
								if (code.trim()) submit.mutate();
							}}
						>
							<span className="field">
								<input
									value={code}
									onChange={event => setCode(event.target.value)}
									aria-label="授權碼"
									placeholder="貼上包含 # 的完整授權碼"
									maxLength={512}
									autoComplete="off"
									spellCheck={false}
									autoCapitalize="none"
								/>
							</span>
							<button className="primary" disabled={submit.isPending || !code.trim()}>
								送出
							</button>
						</form>
					) : (
						<p role="status">已送出授權碼，正在等待 Claude 確認⋯</p>
					)}
				</>
			)}
			{provider.state === "connected" && (
				<button className="secondary wide" type="button" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
					登出 {names[provider.provider]}
				</button>
			)}
			{error && (
				<p className="form-error" role="alert">
					{error.message}
				</p>
			)}
		</section>
	);
}

const serviceIds = ["claude", "codex"] as const;
const effortNames: Record<Models["ThinkingEffort"], string> = {
	none: "關閉",
	minimal: "極低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "超高",
	max: "最高"
};

function ModelSettings({ providers }: { providers: Models["ProviderStatus"][] }) {
	const cache = useQueryClient();
	const connected = providers.filter(item => item.state === "connected").map(item => item.provider);
	const catalogs = useQueries({
		queries: serviceIds.map(provider => ({
			queryKey: ["admin", "catalog", provider],
			enabled: connected.includes(provider),
			staleTime: 30_000,
			queryFn: async ({ signal }: { signal: AbortSignal }) => {
				const response = await api.GET("/api/admin/providers/{provider}/models", { params: { path: { provider } }, signal });
				if (!response.data) throw new Error(response.error?.message ?? "暫時無法取得模型清單");
				return response.data;
			}
		}))
	});
	const modelQuery = useQuery({
		queryKey: ["admin", "models"],
		queryFn: async ({ signal }) => {
			const { data, error } = await api.GET("/api/admin/models", { signal });
			if (!data) throw new Error(error?.message ?? "暫時無法使用");
			return data;
		}
	});
	const [draft, setDraft] = useState<Setting[]>([]);
	useEffect(() => {
		if (modelQuery.data) setDraft(modelQuery.data);
	}, [modelQuery.data]);

	const save = useMutation({
		mutationFn: async (body: Setting[]) => {
			const { data, error } = await api.PUT("/api/admin/models", { body });
			if (!data) throw new Error(error?.message ?? "無法儲存");
			cache.setQueryData(["admin", "models"], data);
		}
	});
	const modelsFor = (provider: Provider) => catalogs[serviceIds.indexOf(provider)]!;
	function choice(setting: Setting) {
		const models = modelsFor(setting.provider).data ?? [];
		return setting.model ? (models.find(item => !item.isDefault && item.id === setting.model) ?? models.find(item => item.id === setting.model)) : models.find(item => item.isDefault);
	}
	function usable(setting: Setting) {
		return (
			connected.includes(setting.provider) &&
			modelsFor(setting.provider).isSuccess &&
			(!setting.model || Boolean(choice(setting))) &&
			(!setting.effort || Boolean(choice(setting)?.efforts.includes(setting.effort)))
		);
	}
	const edited = draft.filter(item => {
		const previous = modelQuery.data?.find(value => value.task === item.task);
		return previous && (previous.provider !== item.provider || previous.model !== item.model || previous.effort !== item.effort);
	});
	const update = (task: Setting["task"], change: Partial<Setting>) => {
		save.reset();
		setDraft(previous => previous.map(item => (item.task === task ? { ...item, ...change } : item)));
	};
	return (
		<section className="surface admin-models">
			<h2>AI 任務</h2>
			{!connected.length && <p className="metadata">請先登入上方任一 AI 服務。</p>}
			{modelQuery.error && (
				<p className="form-error" role="alert">
					{modelQuery.error.message}
				</p>
			)}
			{draft.map(setting => {
				const query = modelsFor(setting.provider);
				const selected = connected.includes(setting.provider);
				const models = selected ? (query.data ?? []) : [];
				const currentModel = choice(setting);
				const defaultModel = models.find(model => model.isDefault && model.id !== "default");
				const label = tasks[setting.task].label;
				return (
					<div className="admin-task" key={setting.task}>
						<strong>{label}</strong>
						<div className="row admin-task-controls">
							<select
								value={setting.provider}
								disabled={!connected.length}
								onChange={event => update(setting.task, { provider: event.target.value as Provider, model: undefined, effort: undefined })}
								aria-label={label + "：服務"}
							>
								{serviceIds.map(provider => (
									<option key={provider} value={provider} disabled={!connected.includes(provider)}>
										{names[provider]}
									</option>
								))}
							</select>
							<select
								value={setting.model ?? ""}
								disabled={!selected || !query.isSuccess}
								onChange={event => update(setting.task, { model: event.target.value || undefined, effort: undefined })}
								aria-label={label + "：模型"}
							>
								<option value="">使用預設模型{defaultModel ? `（${defaultModel.name}）` : ""}</option>
								{setting.model && !models.some(model => model.id === setting.model) && (
									<option value={setting.model} disabled>
										{setting.model}
									</option>
								)}
								{models
									.filter(model => model.id !== "default" || model.id === setting.model)
									.map(model => (
										<option key={model.id} value={model.id}>
											{model.name}
										</option>
									))}
							</select>
							<select
								value={setting.effort ?? ""}
								disabled={!selected || !currentModel?.efforts.length}
								onChange={event => update(setting.task, { effort: (event.target.value || undefined) as Setting["effort"] })}
								aria-label={label + "：Thinking"}
							>
								<option value="">Thinking 預設</option>
								{setting.effort && !currentModel?.efforts.includes(setting.effort) && (
									<option value={setting.effort} disabled>
										{effortNames[setting.effort]}
									</option>
								)}
								{currentModel?.efforts.map(effort => (
									<option key={effort} value={effort}>
										Thinking：{effortNames[effort]}
									</option>
								))}
							</select>
						</div>
						{selected && query.isPending && (
							<p className="metadata" role="status">
								正在取得模型清單⋯
							</p>
						)}
						{selected && query.error && (
							<p role="alert">
								{query.error.message}{" "}
								<button type="button" className="secondary" onClick={() => void query.refetch()}>
									重試
								</button>
							</p>
						)}
						{selected && query.isSuccess && setting.model && !currentModel && <p className="metadata">原設定的模型已不在清單中，請重新選擇。</p>}
						<ModelTest key={JSON.stringify(setting)} setting={setting} enabled={usable(setting)} />
					</div>
				);
			})}
			<button className="primary wide" type="button" disabled={!edited.length || edited.some(item => !usable(item)) || save.isPending} onClick={() => save.mutate(edited)}>
				{save.isSuccess && !save.isPending ? "已儲存" : "儲存"}
			</button>
			{save.error && (
				<p className="form-error" role="alert">
					{save.error.message}
				</p>
			)}
		</section>
	);
}

function ModelTest({ setting, enabled }: { setting: Setting; enabled: boolean }) {
	const test = useMutation({
		mutationFn: async () => {
			const { data, error } = await api.POST("/api/admin/models/test", { body: setting });
			if (!data) throw new Error(error?.message ?? "測試失敗");
			return data;
		}
	});
	return (
		<div className="model-test">
			<button type="button" className="secondary" aria-label={tasks[setting.task].label + "：測試回覆"} disabled={!enabled || test.isPending} onClick={() => test.mutate()}>
				{test.isPending ? "測試中⋯" : "測試回覆"}
			</button>
			{test.data && (
				<p role="status">
					{test.data.reply}（{(test.data.elapsedMs / 1000).toFixed(1)} 秒）
				</p>
			)}
			{test.error && (
				<p className="form-error" role="alert">
					{test.error.message}
				</p>
			)}
		</div>
	);
}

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
	const refresh = async () => {
		await cache.invalidateQueries({ queryKey: ["admin", "providers"] });
		await cache.invalidateQueries({ queryKey: ["admin", "catalog"] });
	};
	const unlock = useMutation({
		mutationFn: async (password: string) => {
			const { response, error } = await api.POST("/api/admin/session", { body: { password } });
			if (!response.ok) throw new Error(error?.message ?? "無法登入管理頁");
		},
		onSuccess: refresh
	});
	const lock = useMutation({
		mutationFn: async () => {
			const { response } = await api.DELETE("/api/admin/session");
			if (!response.ok) throw new Error("無法登出");
		},
		onSuccess: async () => {
			await cache.cancelQueries({ queryKey: ["admin"] });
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
						<ProviderCard key={provider.provider} provider={provider} onChange={refresh} />
					))}
					<ModelSettings providers={providers.data} />
					<button className="secondary wide" type="button" disabled={lock.isPending} onClick={() => lock.mutate()}>
						登出管理頁
					</button>
				</>
			)}
			{(unlock.error || lock.error || providers.error) && (
				<p className="form-error" role="alert">
					{(unlock.error || lock.error || providers.error)?.message}
				</p>
			)}
		</>
	);
}

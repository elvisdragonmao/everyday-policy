import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { api, useAccount } from "./api";
import { Link, useNavigate } from "./motion";
import { Header, Icon, PolicyLink } from "./parts";

export function Login({ register = false }: { register?: boolean }) {
	const navigate = useNavigate();
	const location = useLocation();
	const cache = useQueryClient();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const label = register ? "註冊" : "登入";
	return (
		<>
			<Header brand>日常政策所</Header>
			<section className="login-screen">
				<h2>{label}</h2>
				<form
					className="login-form"
					onSubmit={async event => {
						event.preventDefault();
						const form = new FormData(event.currentTarget);
						const email = String(form.get("email") ?? "");
						const password = String(form.get("password") ?? "");
						setBusy(true);
						setError("");
						try {
							const result = await api.POST(register ? "/api/account/register" : "/api/account/login", { body: { email, password } });
							if (!result.data) {
								setError(result.error?.message ?? "暫時無法使用");
								return;
							}
							await cache.cancelQueries({ queryKey: ["account"], exact: true });
							cache.setQueryData(["account"], result.data);
							await Promise.all([
								cache.invalidateQueries({ queryKey: ["following"] }),
								cache.invalidateQueries({ queryKey: ["account", "history"] }),
								cache.invalidateQueries({ queryKey: ["policy-reaction"] })
							]);
							const returnTo: unknown = location.state?.returnTo;
							navigate(typeof returnTo === "string" && /^\/(?![/\\])/.test(returnTo) ? returnTo : "/", { replace: true, state: { draft: location.state?.draft } });
						} catch {
							setError("暫時無法使用");
						} finally {
							setBusy(false);
						}
					}}
				>
					<label>
						Email
						<span className="field">
							<Icon name="mail" />
							<input name="email" type="email" autoComplete="email" placeholder="name@example.com" maxLength={255} required />
						</span>
					</label>
					<label>
						密碼
						<span className="field">
							<Icon name="lock" />
							<input name="password" type="password" autoComplete={register ? "new-password" : "current-password"} placeholder="輸入密碼" minLength={8} maxLength={128} required />
						</span>
					</label>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<button className="primary wide" disabled={busy}>
						{label}
					</button>
					<p className="account-switch">
						{register ? "已有帳號嗎？" : "新用戶嗎？"}
						<Link to={register ? "/login" : "/register"} state={location.state}>
							{register ? "登入" : "註冊"}
						</Link>
					</p>
				</form>
			</section>
		</>
	);
}

export function Following() {
	const following = useQuery({
		queryKey: ["following"],
		queryFn: async () => {
			const response = await api.GET("/api/following");
			if (response.response.status === 401) return null;
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法使用");
			return response.data;
		}
	});
	return (
		<>
			<Header>我的追蹤</Header>
			{following.isError && <p role="alert">{following.error.message}</p>}
			{!following.isPending &&
				!following.isError &&
				(following.data === null ? (
					<div className="surface empty">
						<Icon name="bookmark" />
						<p>請先登入</p>
						<Link className="primary" to="/login" state={{ returnTo: "/following" }}>
							登入
						</Link>
					</div>
				) : following.data?.length ? (
					<div className="cards">
						{following.data.map(policy => (
							<PolicyLink policy={policy} key={policy.id} />
						))}
					</div>
				) : (
					<div className="surface empty">
						<Icon name="bookmark" />
						<p>尚無追蹤政策</p>
						<Link className="primary" to="/explore">
							探索政策
						</Link>
					</div>
				))}
		</>
	);
}

export function Profile() {
	const navigate = useNavigate();
	const cache = useQueryClient();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const account = useAccount();
	return (
		<>
			<Header>我的</Header>
			{account.isPending && <p role="status">正在確認登入狀態…</p>}
			{account.data && (
				<>
					<section className="surface account-identity" aria-label="目前帳號">
						<span className="account-avatar" aria-hidden="true">
							<Icon name="user" />
						</span>
						<div>
							<p className="metadata">目前登入帳號</p>
							<strong>{account.data.email}</strong>
						</div>
					</section>
					<section className="surface account-stats">
						<h2>使用統計</h2>
						<div className="account-metrics">
							<div>
								<span>分析次數</span>
								<strong>{account.data.analysisCount}</strong>
							</div>
							<div>
								<span>語音輸入次數</span>
								<strong>{account.data.voiceCount}</strong>
							</div>
						</div>
					</section>
				</>
			)}

			{(error || account.error) && <p role="alert">{error || account.error?.message}</p>}
			{account.data ? (
				<button
					className="secondary wide"
					type="button"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						try {
							const { response } = await api.POST("/api/account/logout");
							if (!response.ok) throw new Error();
							await cache.cancelQueries({ queryKey: ["account"] });
							cache.setQueryData(["account"], null);
							cache.setQueryData(["account", "history"], []);
							await Promise.all([cache.cancelQueries({ queryKey: ["following"] }), cache.cancelQueries({ queryKey: ["policy-reaction"] })]);
							cache.removeQueries({ queryKey: ["following"] });
							cache.removeQueries({ queryKey: ["policy-reaction"] });
							navigate("/login");
						} catch {
							setError("暫時無法登出");
						} finally {
							setBusy(false);
						}
					}}
				>
					登出
				</button>
			) : (
				!account.isPending && (
					<Link className="secondary wide centered" to="/login" state={{ returnTo: "/me" }}>
						登入
					</Link>
				)
			)}
		</>
	);
}

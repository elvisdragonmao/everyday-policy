import type { PropsWithChildren } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { Models } from "./api";

const icons = import.meta.glob<string>("./icons/*.svg", { query: "?inline", import: "default", eager: true });

export function Icon({ name }: { name: string }) {
	return <img className="icon" src={icons[`./icons/${name}.svg`]} alt="" aria-hidden="true" />;
}

export function Header({ children, back, brand }: PropsWithChildren<{ back?: boolean; brand?: boolean }>) {
	const navigate = useNavigate();
	return (
		<header className={back ? "screen-top compact" : brand ? "screen-top site-heading" : "screen-top"}>
			{back && (
				<button
					className="icon-button"
					type="button"
					aria-label="返回"
					onClick={() => {
						if ((window.history.state?.idx ?? 0) > 0) navigate(-1);
						else navigate("/");
					}}
				>
					<Icon name="back" />
				</button>
			)}
			<h1>{children}</h1>
		</header>
	);
}

const navigation = [
	{ path: "/", label: "首頁", icon: "house" },
	{ path: "/explore", label: "探索", icon: "compass" },
	{ path: "/following", label: "追蹤", icon: "bookmark" },
	{ path: "/me", label: "我的", icon: "user" }
];

export function Navigation({ desktopOnly }: { desktopOnly: boolean }) {
	const { pathname } = useLocation();
	const section = pathname === "/analysis" ? "/" : pathname.startsWith("/policies/") ? "/explore" : ["/login", "/register"].includes(pathname) ? "/me" : pathname;
	return (
		<header className={desktopOnly ? "site-navigation desktop-only" : "site-navigation"}>
			<div className="navigation-inner">
				<Link className="navigation-brand" to="/">
					日常政策所
				</Link>
				<nav className="tabbar" aria-label="主要導覽">
					{navigation.map(item => (
						<Link key={item.path} to={item.path} aria-current={section === item.path ? (pathname === item.path ? "page" : "location") : undefined}>
							<Icon name={item.icon} />
							<span>{item.label}</span>
						</Link>
					))}
				</nav>
			</div>
		</header>
	);
}

export function PolicyLink({ policy }: { policy: Models["PolicyCard"] }) {
	return (
		<Link className="surface policy-link" to={`/policies/${encodeURIComponent(policy.id)}`}>
			<div>
				<strong>{policy.title}</strong>
				{(policy.state || policy.example) && <p className="policy-state">{[policy.example ? "示範資料" : "", policy.state].filter(Boolean).join(" · ")}</p>}
				{policy.summary && <p>{policy.summary}</p>}
			</div>
			<Icon name="next" />
		</Link>
	);
}

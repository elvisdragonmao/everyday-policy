import { FileTextIcon } from "@phosphor-icons/react";
import type { ComponentPropsWithoutRef, PropsWithChildren } from "react";
import { useLocation } from "react-router-dom";
import type { Models } from "./api";
import wordmark from "./icons/wordmark.svg";
import { Link, useNavigate } from "./motion";

const icons = import.meta.glob<string>("./icons/*.svg", { query: "?inline", import: "default", eager: true });

export function Icon({ name }: { name: string }) {
	return <img className="icon" src={icons[`./icons/${name}.svg`]} alt="" aria-hidden="true" />;
}

export function Button({ variant = "primary", className, type = "button", ...props }: ComponentPropsWithoutRef<"button"> & { variant?: "primary" | "secondary" }) {
	return <button type={type} className={[variant, className].filter(Boolean).join(" ")} {...props} />;
}

export function Header({ children, back, brand, onBack }: PropsWithChildren<{ back?: boolean; brand?: boolean; onBack?: () => void }>) {
	const navigate = useNavigate();
	return (
		<header className={back ? "screen-top compact" : brand ? "screen-top site-heading" : "screen-top"}>
			{back && (
				<button
					className="icon-button"
					type="button"
					aria-label="返回"
					onClick={
						onBack ??
						(() => {
							if ((window.history.state?.idx ?? 0) > 0) navigate(-1);
							else navigate("/");
						})
					}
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
	const section = pathname === "/analysis" ? "/" : pathname.startsWith("/policies/") || pathname.startsWith("/pages/") ? "/explore" : ["/login", "/register"].includes(pathname) ? "/me" : pathname;
	return (
		<header className={desktopOnly ? "site-navigation desktop-only" : "site-navigation"}>
			<div className="navigation-inner">
				<Link className="navigation-brand" to="/" aria-label="日常政策所首頁">
					<img src={wordmark} width={129} height={43} alt="" />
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

/** Where a card leads: question pages ("page-<id>") live under /pages, policy pages under /policies. */
export function cardPath(id: string) {
	return id.startsWith("page-") ? `/pages/${encodeURIComponent(id.slice(5))}` : `/policies/${encodeURIComponent(id)}`;
}

export function PolicyLink({ policy }: { policy: Models["PolicyCard"] }) {
	const { pathname, search } = useLocation();
	return (
		<Link className="surface policy-link" to={cardPath(policy.id)} state={{ from: pathname + search }}>
			<div>
				<strong>{policy.title}</strong>
				{(policy.state || policy.example) && <p className="policy-state">{[policy.example ? "示範資料" : "", policy.state].filter(Boolean).join(" · ")}</p>}
				{policy.summary && <p>{policy.summary}</p>}
			</div>
			<Icon name="next" />
		</Link>
	);
}

export function EditorialPolicyCard({ policy, lead = false }: { policy: Models["PolicyCard"]; lead?: boolean }) {
	const { pathname, search } = useLocation();
	return (
		<Link className={lead ? "editorial-card editorial-lead" : "editorial-card"} to={cardPath(policy.id)} state={{ from: pathname + search }}>
			<div className="editorial-cover">
				{policy.cover ? <img src={policy.cover.src} alt={policy.cover.alt} loading={lead ? "eager" : "lazy"} decoding="async" /> : <FileTextIcon size={29} aria-hidden="true" />}
			</div>
			<div className="editorial-text">
				{(policy.state || policy.example) && <p className="metadata">{[policy.example ? "示範資料" : "", policy.state].filter(Boolean).join(" · ")}</p>}
				<strong>{policy.title}</strong>
				{policy.summary && <p>{policy.summary}</p>}
			</div>
		</Link>
	);
}

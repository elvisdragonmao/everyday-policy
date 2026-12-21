import { ArrowLeftIcon, ArrowUpRightIcon, FileTextIcon } from "@phosphor-icons/react";
import type { ComponentPropsWithoutRef, PropsWithChildren } from "react";
import { useLocation } from "react-router-dom";
import type { Models } from "./api";
import wordmark from "./icons/wordmark.svg";
import { Link, useBack } from "./motion";

const icons = import.meta.glob<string>("./icons/*.svg", { query: "?inline", import: "default", eager: true });

export function Icon({ name }: { name: string }) {
	return <img className="icon" src={icons[`./icons/${name}.svg`]} alt="" aria-hidden="true" />;
}

export function Button({ variant = "primary", className, type = "button", ...props }: ComponentPropsWithoutRef<"button"> & { variant?: "primary" | "secondary" }) {
	return <button type={type} className={[variant, className].filter(Boolean).join(" ")} {...props} />;
}

export function BackButton({ fallback = "/", onBack, label }: { fallback?: string; onBack?: () => void; label?: string }) {
	const back = useBack(fallback);
	return (
		<button type="button" className="back-button" onClick={onBack ?? back.goBack}>
			<ArrowLeftIcon size={19} aria-hidden="true" />
			<span>{label ?? back.label}</span>
		</button>
	);
}

export function Header({ children, back, brand, onBack, backLabel }: PropsWithChildren<{ back?: boolean; brand?: boolean; onBack?: () => void; backLabel?: string }>) {
	return (
		<header className={back ? "screen-top compact" : brand ? "screen-top site-heading" : "screen-top"}>
			{back && <BackButton onBack={onBack} label={backLabel} />}
			<h1>{children}</h1>
		</header>
	);
}

type Source = { url: string; publisher?: string; title?: string };

function sourceName({ publisher, url }: Source) {
	if (publisher) return publisher;
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

export function SourceLabel({ source }: { source: Source }) {
	return (
		<>
			{sourceName(source)} <ArrowUpRightIcon size={12} aria-hidden="true" />
		</>
	);
}

export function SourceLink({ source }: { source: Source }) {
	return (
		<a className="source-badge" href={source.url} title={source.title} target="_blank" rel="noreferrer">
			<SourceLabel source={source} />
		</a>
	);
}

const navigation = [
	{ path: "/", label: "首頁", icon: "house" },
	{ path: "/explore", label: "探索", icon: "compass" },
	{ path: "/following", label: "收藏", icon: "bookmark" },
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

export function PolicyLink({ policy, conversation, onClick }: { policy: Models["PolicyCard"]; conversation?: boolean; onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void }) {
	return (
		<Link className="surface policy-link" to={cardPath(policy.id)} state={conversation ? { backConversation: true } : undefined} onClick={onClick}>
			<div>
				<strong>{policy.title}</strong>
				{(policy.state || policy.example) && <p className="policy-state">{[policy.example ? "示範資料" : "", policy.state].filter(Boolean).join(" · ")}</p>}
				{policy.summary && <p>{policy.summary}</p>}
			</div>
			<Icon name="next" />
		</Link>
	);
}

/** A page offered in the conversation: small cover, title, arrow. */
export function PageRow({ page, onOpen }: { page: Pick<Models["PolicyCard"], "id" | "title" | "cover">; onOpen?: () => void }) {
	const { cover } = page;
	return (
		<div className="page-row">
			<Link className="surface policy-link" to={cardPath(page.id)} state={{ backConversation: true }} onClick={onOpen}>
				{cover && <img src={cover.src} alt="" width={42} height={42} loading="lazy" decoding="async" />}
				<strong>{page.title}</strong>
				<Icon name="next" />
			</Link>
			{cover?.provider === "unsplash" ? (
				<p className="metadata">
					照片 · <UnsplashCredit cover={cover} />
				</p>
			) : (
				cover?.credit && <p className="metadata">照片 · {cover.credit}</p>
			)}
		</div>
	);
}

export function UnsplashCredit({ cover }: { cover: NonNullable<Models["PolicyCover"]> }) {
	return (
		<>
			<a href={cover.creditUrl} target="_blank" rel="noreferrer">
				{cover.credit}
			</a>
			{" · "}
			<a href="https://unsplash.com/?utm_source=everyday_policy&utm_medium=referral" target="_blank" rel="noreferrer">
				Unsplash
			</a>
		</>
	);
}

export function EditorialPolicyCard({ policy, lead = false }: { policy: Models["PolicyCard"]; lead?: boolean }) {
	const card = (
		<Link className={lead ? "editorial-card editorial-lead" : "editorial-card"} to={cardPath(policy.id)}>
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
	if (policy.cover?.provider !== "unsplash") return card;
	return (
		<div className="editorial-with-credit">
			{card}
			<div className="metadata editorial-photo-credit">
				<UnsplashCredit cover={policy.cover} />
			</div>
		</div>
	);
}

import type { PropsWithChildren } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import type { Models } from "./api";

export function Icon({ name }: { name: string }) {
	return <img className="icon" src={`/figma/${name}.svg`} alt="" aria-hidden="true" />;
}

export function Header({ children, back }: PropsWithChildren<{ back?: boolean }>) {
	const navigate = useNavigate();
	return (
		<header className={back ? "screen-top compact" : "screen-top"}>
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

export function Navigation() {
	const items = [
		{ path: "/", label: "首頁", icon: "house" },
		{ path: "/explore", label: "探索", icon: "compass" },
		{ path: "/following", label: "追蹤", icon: "bookmark" },
		{ path: "/me", label: "我的", icon: "user" }
	];
	return (
		<nav className="tabbar" aria-label="主要導覽">
			{items.map(item => (
				<NavLink key={item.path} to={item.path} end={item.path === "/"}>
					<Icon name={item.icon} />
					<span>{item.label}</span>
				</NavLink>
			))}
		</nav>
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

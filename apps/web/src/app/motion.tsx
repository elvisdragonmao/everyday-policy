import { useCallback } from "react";
import { flushSync } from "react-dom";
import { Link as RouterLink, useLocation, useResolvedPath, useNavigate as useRouterNavigate, type LinkProps, type Location, type NavigateOptions, type To } from "react-router-dom";

type RouteState = { backIndex?: number; backPath?: string; backConversation?: boolean; [key: string]: unknown };

function navigationState(location: Location, target: string, state?: RouteState, replace?: boolean) {
	if (target === location.pathname) return { backIndex: location.state?.backIndex, backPath: location.state?.backPath, backConversation: location.state?.backConversation, ...state };
	const index: unknown = window.history.state?.idx;
	const track = !replace && typeof index === "number";
	return { ...state, backIndex: track ? index : undefined, backPath: track ? location.pathname : undefined };
}

export function Link({ to, state, replace, ...props }: LinkProps) {
	const location = useLocation();
	const target = useResolvedPath(to, { relative: props.relative });
	const same = target.pathname === location.pathname && target.search === location.search && target.hash === location.hash;
	return <RouterLink {...props} to={to} replace={replace ?? same} state={navigationState(location, target.pathname, state, replace)} viewTransition={false} />;
}

export function useNavigate() {
	const navigate = useRouterNavigate();
	const location = useLocation();
	return useCallback(
		(to: To | number, options?: NavigateOptions) => {
			if (typeof to === "number") return navigate(to);
			const target = (typeof to === "string" ? to.split(/[?#]/, 1)[0] : to.pathname) || location.pathname;
			return navigate(to, { ...options, viewTransition: false, state: navigationState(location, target, options?.state, options?.replace) });
		},
		[location, navigate]
	);
}

const backLabels: Record<string, string> = {
	"/": "返回首頁",
	"/explore": "返回探索",
	"/analysis": "返回對話",
	"/following": "返回追蹤",
	"/me": "返回我的",
	"/daily/cards": "返回人生慘局卡",
	"/daily/quiz": "返回每日一政策",
	"/daily/timeline": "返回政策時光機",
	"/policies": "返回政策",
	"/pages": "返回政策分析"
};

export function useBack(fallback: string) {
	const location = useLocation();
	const navigate = useNavigate();
	const index: unknown = window.history.state?.idx;
	const canPop = typeof index === "number" && index > 0 && location.state?.backIndex === index - 1;
	const from: string = (canPop && location.state?.backPath) || fallback;
	const section = from
		.split("/")
		.slice(0, from.startsWith("/daily/") ? 3 : 2)
		.join("/");
	return {
		label: canPop && location.state?.backConversation ? "返回對話" : (backLabels[from] ?? backLabels[section] ?? backLabels[fallback] ?? "返回首頁"),
		goBack: () => (canPop ? void navigate(-1) : void navigate(fallback, { replace: true }))
	};
}

export function fadeIn(element: Element | null, duration = 200) {
	if (!element || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	return element.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration, easing: "ease-out" });
}

export function transitionContent(update: () => void, selector: string) {
	flushSync(update);
	fadeIn(document.querySelector(selector));
}

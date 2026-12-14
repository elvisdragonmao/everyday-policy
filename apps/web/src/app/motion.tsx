import { useCallback } from "react";
import { flushSync } from "react-dom";
import { Link as RouterLink, useLocation, useResolvedPath, useNavigate as useRouterNavigate, type LinkProps, type Location, type NavigateOptions, type To } from "react-router-dom";

type RouteState = { backIndex?: number; [key: string]: unknown };

function navigationState(location: Location, target: string, state?: RouteState, replace?: boolean) {
	if (target === location.pathname) return { backIndex: location.state?.backIndex, ...state };
	const index: unknown = window.history.state?.idx;
	return { ...state, backIndex: !replace && typeof index === "number" ? index : undefined };
}

export function Link({ viewTransition = true, to, state, replace, ...props }: LinkProps) {
	const location = useLocation();
	const target = useResolvedPath(to, { relative: props.relative });
	const same = target.pathname === location.pathname && target.search === location.search && target.hash === location.hash;
	return <RouterLink {...props} to={to} replace={replace ?? same} state={navigationState(location, target.pathname, state, replace)} viewTransition={viewTransition && !same} />;
}

export function useNavigate() {
	const navigate = useRouterNavigate();
	const location = useLocation();
	return useCallback(
		(to: To | number, options?: NavigateOptions) => {
			if (typeof to === "number") return navigate(to);
			const target = (typeof to === "string" ? to.split(/[?#]/, 1)[0] : to.pathname) || location.pathname;
			return navigate(to, { viewTransition: true, ...options, state: navigationState(location, target, options?.state, options?.replace) });
		},
		[location, navigate]
	);
}

export function useBack(fallback: string) {
	const location = useLocation();
	const navigate = useNavigate();
	return () => {
		const index: unknown = window.history.state?.idx;
		if (typeof index === "number" && index > 0 && location.state?.backIndex === index - 1) void navigate(-1);
		else void navigate(fallback, { replace: true });
	};
}

export function transitionContent(update: () => void) {
	if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) {
		update();
		return;
	}
	document.startViewTransition(() => flushSync(update));
}

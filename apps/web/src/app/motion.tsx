import { flushSync } from "react-dom";

import { useCallback } from "react";
import { Link as RouterLink, useNavigate as useRouterNavigate, type LinkProps, type NavigateOptions, type To } from "react-router-dom";

export function Link({ viewTransition = true, ...props }: LinkProps) {
	return <RouterLink {...props} viewTransition={viewTransition} />;
}

export function useNavigate() {
	const navigate = useRouterNavigate();
	return useCallback(
		(to: To | number, options?: NavigateOptions) => {
			if (typeof to === "number") return navigate(to);
			return navigate(to, { viewTransition: true, ...options });
		},
		[navigate]
	);
}

export function transitionContent(update: () => void) {
	if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) {
		update();
		return;
	}
	document.startViewTransition(() => flushSync(update));
}

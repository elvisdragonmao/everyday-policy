import { useLayoutEffect } from "react";
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation } from "react-router-dom";
import { Following, Login, Profile } from "./Account";
import { Admin } from "./Admin";
import { Analysis, Home } from "./Analysis";
import { Daily } from "./Daily";
import { Explore } from "./Explore";
import { Policy } from "./Policy";
import { Navigation } from "./parts";

function Screens() {
	const { pathname } = useLocation();
	useLayoutEffect(() => {
		if (!window.location.hash) window.scrollTo({ top: 0, behavior: "instant" });
	}, [pathname]);
	const showNavigation = ["/", "/explore", "/following", "/me", "/login", "/register"].includes(pathname);
	const showDesktopNavigation = showNavigation || pathname === "/analysis" || pathname.startsWith("/policies/") || pathname.startsWith("/pages/") || pathname.startsWith("/daily/");
	const screenClass = ["screen", showNavigation && "with-navigation", showDesktopNavigation && "with-desktop-navigation", pathname === "/analysis" && "analysis-screen"].filter(Boolean).join(" ");
	return (
		<>
			{showDesktopNavigation && <Navigation desktopOnly={!showNavigation} />}
			<main className={screenClass}>
				<Outlet />
			</main>
		</>
	);
}

const router = createBrowserRouter([
	{
		element: <Screens />,
		children: [
			{ index: true, element: <Home /> },
			{ path: "analysis", element: <Analysis /> },
			{ path: "daily/:feature/:id?", element: <Daily /> },
			{ path: "explore", element: <Explore /> },
			{ path: "policies/:id", element: <Policy /> },
			{ path: "pages/:id", element: <Policy questionPage /> },
			{ path: "following", element: <Following /> },
			{ path: "me", element: <Profile /> },
			{ path: "admin", element: <Admin /> },
			{ path: "login", element: <Login key="login" /> },
			{ path: "register", element: <Login key="register" register /> },
			{ path: "*", element: <Navigate to="/" replace /> }
		]
	}
]);

export function App() {
	return <RouterProvider router={router} />;
}

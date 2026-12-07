import { useEffect } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Following, Login, Profile } from "./Account";
import { Admin } from "./Admin";
import { Analysis, Home } from "./Analysis";
import { Explore } from "./Explore";
import { Policy } from "./Policy";
import { Navigation } from "./parts";

function Screens() {
	const { pathname } = useLocation();
	useEffect(() => {
		window.scrollTo(0, 0);
	}, [pathname]);
	const showNavigation = ["/", "/explore", "/following", "/me"].includes(pathname);
	return (
		<>
			<main className={showNavigation ? "screen with-navigation" : "screen"}>
				<Routes>
					<Route index element={<Home />} />
					<Route path="/analysis" element={<Analysis />} />
					<Route path="/explore" element={<Explore />} />
					<Route path="/policies/:id" element={<Policy key={pathname} />} />
					<Route path="/following" element={<Following />} />
					<Route path="/me" element={<Profile />} />
					<Route path="/admin" element={<Admin />} />
					<Route path="/login" element={<Login key="login" />} />
					<Route path="/register" element={<Login key="register" register />} />
					<Route path="*" element={<Navigate to="/" replace />} />
				</Routes>
			</main>
			{showNavigation && <Navigation />}
		</>
	);
}

export function App() {
	return (
		<BrowserRouter>
			<Screens />
		</BrowserRouter>
	);
}

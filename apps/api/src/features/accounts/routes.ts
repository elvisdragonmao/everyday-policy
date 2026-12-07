import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, scrypt as derive, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";

function scrypt(password: string, salt: string) {
	return new Promise<Buffer>((resolve, reject) =>
		derive(password, salt, 64, (error, key) => {
			if (error) reject(error);
			else resolve(key);
		})
	);
}
const ttl = 60 * 60 * 24 * 30;
const sessionCookie = "policy_session";
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Account = {
	id: string;
	email: string;
	password_salt: string;
	password_hash: string;
	analysis_count: number;
	voice_count: number;
};

function profile(account: Account): ApiModels["Profile"] {
	return { email: account.email, analysisCount: account.analysis_count, voiceCount: account.voice_count };
}

export function tokenDigest(token: string) {
	return createHash("sha256").update(token).digest("hex");
}

export function sessionOptions(secure: boolean, maxAge: number) {
	return { httpOnly: true, secure, sameSite: "strict" as const, path: "/", maxAge };
}

export async function currentAccount(db: Pool, request: FastifyRequest) {
	const token = request.cookies[sessionCookie];
	if (!token) return;
	const { rows } = await db.query<Account>(
		`SELECT a.* FROM app_account a
		JOIN app_session s ON s.account_id = a.id
		WHERE s.token_hash = $1 AND s.expires_at > now()`,
		[tokenDigest(token)]
	);
	return rows[0];
}

async function establishSession(db: Pool, request: FastifyRequest, reply: FastifyReply, account: Account, secure: boolean) {
	const token = randomBytes(32).toString("base64url");
	const old = request.cookies[sessionCookie];
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		if (old) await client.query("DELETE FROM app_session WHERE token_hash = $1", [tokenDigest(old)]);
		await client.query("DELETE FROM app_session WHERE account_id = $1 AND expires_at <= now()", [account.id]);
		await client.query("INSERT INTO app_session (token_hash, account_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))", [tokenDigest(token), account.id, ttl]);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
	return reply.setCookie(sessionCookie, token, sessionOptions(secure, ttl)).send(profile(account));
}

export function registerAccountRoutes(app: FastifyInstance, db: Pool, secure: boolean) {
	const limits = { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } };

	app.post("/api/account/register", limits, async (request, reply) => {
		const input = readModel("Credentials", request.body);
		const email = input?.email.trim().toLowerCase();
		if (!input || !email || !emailPattern.test(email)) return problem(reply, 400, "bad_credentials", "請輸入有效 Email 與至少 8 字元的密碼");
		const salt = randomBytes(16).toString("hex");
		const hash = (await scrypt(input.password, salt)).toString("hex");
		const { rows } = await db.query<Account>(
			`INSERT INTO app_account (email, password_salt, password_hash)
			VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING *`,
			[email, salt, hash]
		);
		const account = rows[0];
		if (!account) return problem(reply, 409, "email_in_use", "這個 Email 已註冊");
		return establishSession(db, request, reply, account, secure);
	});

	app.post("/api/account/login", limits, async (request, reply) => {
		const input = readModel("Credentials", request.body);
		if (!input) return problem(reply, 400, "bad_credentials", "請輸入 Email 與密碼");
		const { rows } = await db.query<Account>("SELECT * FROM app_account WHERE email = $1", [input.email.trim().toLowerCase()]);
		const account = rows[0];
		const calculated = await scrypt(input.password, account?.password_salt ?? "0".repeat(32));
		const matches = timingSafeEqual(calculated, Buffer.from(account?.password_hash ?? "0".repeat(128), "hex"));
		if (!account || !matches) return problem(reply, 401, "invalid_login", "Email 或密碼不正確");
		return establishSession(db, request, reply, account, secure);
	});

	app.get("/api/account/me", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		return reply.send(profile(account));
	});

	app.get("/api/account/session", async request => {
		const account = await currentAccount(db, request);
		return account ? { account: profile(account) } : {};
	});

	app.post("/api/account/logout", async (request, reply) => {
		const token = request.cookies[sessionCookie];
		if (token) await db.query("DELETE FROM app_session WHERE token_hash = $1", [tokenDigest(token)]);
		return reply.clearCookie(sessionCookie, sessionOptions(secure, 0)).code(204).send();
	});
}

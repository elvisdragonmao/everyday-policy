// Applies db/migrations/*.sql in order with node-pg-migrate. Owned by the TS side so production
// migrations run in the same container Dokploy deploys (see PLAN.md section 2). Reuses the app's
// env convention: PGHOST / PGPORT / POSTGRES_PASSWORD, with the fixed everyday_policy role and db.
//
//   pnpm db:migrate        -> apply all pending migrations (up)
//   pnpm db:migrate:down   -> roll back the latest migration (down)

import runner from "node-pg-migrate";
import pg from "pg";

const direction = process.argv[2] === "down" ? "down" : "up";

const port = Number(process.env.PGPORT ?? 5432);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
	throw new Error(`Invalid PGPORT: ${process.env.PGPORT}`);
}

const password = process.env.POSTGRES_PASSWORD;
if (!password) {
	throw new Error("POSTGRES_PASSWORD is not set (copy .env.example to .env)");
}

// Migrations are ordered by their numeric 0001.. prefix, not by a timestamp, so node-pg-migrate's
// "Can't determine timestamp" notice is expected and only noise. Drop it; pass everything else on.
const logger = {
	debug: console.debug.bind(console),
	info: console.info.bind(console),
	warn: console.warn.bind(console),
	error: (message, ...rest) => {
		if (typeof message === "string" && message.startsWith("Can't determine timestamp")) {
			return;
		}
		console.error(message, ...rest);
	}
};

const databaseUrl = {
	host: process.env.PGHOST ?? "127.0.0.1",
	port,
	database: "everyday_policy",
	user: "everyday_policy",
	password
};

// Moving the PG17 volume from Debian bookworm to ParadeDB can change the
// collation version. Rebuild the user indexes before recording the new version.
if (direction === "up") {
	const client = new pg.Client(databaseUrl);
	await client.connect();
	try {
		await client.query("SELECT pg_advisory_lock(7241865325823965)");
		const { rows } = await client.query(`
			SELECT datcollversion <> pg_database_collation_actual_version(oid) AS changed
			FROM pg_database
			WHERE datname = current_database()
		`);
		if (rows[0]?.changed) {
			console.info("Rebuilding PostgreSQL indexes for the changed collation version");
			await client.query("REINDEX DATABASE everyday_policy");
			await client.query("ALTER DATABASE everyday_policy REFRESH COLLATION VERSION");
		}
	} finally {
		await client.end();
	}
}

await runner({
	databaseUrl,
	dir: "db/migrations",
	migrationsTable: "pgmigrations",
	direction,
	count: direction === "down" ? 1 : Infinity,
	logger
});

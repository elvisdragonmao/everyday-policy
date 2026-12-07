import type { Pool } from "pg";
import { demoPrefix } from "./catalog.js";
import { demoPages } from "./demo.js";
import { fingerprint, publish } from "./publication.js";

const keywords: Record<string, string[]> = {
	"senior-health": ["長輩", "退休", "健保費", "健保", "補助", "修法"],
	pension: ["退休", "長輩", "年金", "補助"],
	care: ["長輩", "照護", "長照"],
	"taipei-premium": ["健保費", "臺北", "補助"],
	"low-income-premium": ["健保費", "低收入", "補助"],
	"premium-debt": ["健保費", "欠費", "分期"]
};

export async function seedDemo(db: Pool) {
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT pg_advisory_xact_lock(8197193392483174)");
		const ids = new Map<string, string>();
		let writes = 0;
		for (const [key, page] of demoPages) {
			const marker = demoPrefix + key;
			const existing = await client.query<{ id: string }>("SELECT id FROM policy WHERE url=$1 AND region='示範' ORDER BY id LIMIT 1", [marker]);
			const created =
				existing.rows[0] ??
				(
					await client.query<{ id: string }>("INSERT INTO policy(name,region,url,plain_keywords) VALUES ($1,'示範',$2,$3) RETURNING id", [
						key === "senior-health" ? "65 歲以上長者健保費中央補助" : page.policy.title,
						marker,
						keywords[key] ?? []
					])
				).rows[0];
			if (!created) throw new Error("Demo policy insert returned no ID");
			ids.set(key, created.id);
		}
		for (const [key, template] of demoPages) {
			const id = ids.get(key)!;
			const policy = { ...template.policy, id };
			const page = {
				...template,
				policy,
				documents: template.documents.map(document => ({ ...document, url: new URL(document.url).href })),
				relatedPolicies: template.relatedPolicies.flatMap(related => {
					const relatedId = ids.get(related.id);
					return relatedId ? [{ ...related, id: relatedId }] : [];
				})
			};
			const write = await publish(client, id, page, { hash: fingerprint(page), model: "demo-fixture" });
			if (!write) continue;
			writes++;
			const indexText = [policy.title, ...(keywords[key] ?? []), ...page.summary.map(item => item.text)].join(" ");
			await client.query("DELETE FROM chunk WHERE owner_type='policy' AND owner_id=$1", [id]);
			await client.query("INSERT INTO chunk(owner_type, owner_id, seq, text) VALUES ('policy',$1,0,$2)", [id, indexText]);
		}
		await client.query("COMMIT");
		return { policies: ids.size, pagesWritten: writes };
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
}

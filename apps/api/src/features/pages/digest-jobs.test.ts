import { expect, test } from "vitest";
import { DigestJobs } from "./digest-jobs.js";

test("a job finishes after its reader leaves, and a later reader joins it", async () => {
	const jobs = new DigestJobs();
	let finish = (_: { revision: number }) => {};
	let stopped = false;
	const job = jobs.start(
		"a",
		"c",
		1,
		(signal, report) => {
			signal.addEventListener("abort", () => (stopped = true));
			report({ type: "progress", percent: 40 });
			return new Promise(resolve => (finish = resolve));
		},
		() => {}
	);
	const reader = new AbortController();
	const first = jobs.follow(job, reader.signal, () => {});
	reader.abort();
	expect(await first).toBeUndefined();
	expect(stopped).toBe(false);
	expect(jobs.turnOf("a", "c")).toBe(1);
	expect(jobs.turnOf("someone else", "c")).toBeUndefined();

	const seen: unknown[] = [];
	const second = jobs.follow(jobs.find("a", "c", 1)!, new AbortController().signal, event => seen.push(event.percent));
	expect(seen).toEqual([40]);
	finish({ revision: 2 });
	expect(await second).toEqual({ revision: 2 });
	expect(jobs.size).toBe(0);
});

test("a failed job is logged even when nobody is reading, and can be started again", async () => {
	const jobs = new DigestJobs();
	const failures: unknown[] = [];
	const job = jobs.start(
		"a",
		"c",
		0,
		() => Promise.reject(new Error("no answer")),
		error => failures.push(error)
	);
	await expect(job.result).rejects.toThrow("no answer");
	expect(failures).toHaveLength(1);
	expect(jobs.find("a", "c", 0)).toBeUndefined();
});

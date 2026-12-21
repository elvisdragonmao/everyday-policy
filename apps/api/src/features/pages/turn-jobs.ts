/**
 * Answer cards and analysis pages are made in the background: a job belongs to a conversation turn, not to the request that started
 * it, so it finishes when the user leaves the conversation. Requests only follow a job; a later request for the same
 * turn joins it. Jobs live in this process and end with it.
 */
import type { ApiModels } from "../../validation.js";

type Event = ApiModels["GenerationEvent"];
type Result = Partial<Event> | undefined;
type Job = { requestId?: string; accountId: string; conversationId: string; turn: number; last?: Event; followers: Set<(event: Event) => void>; result: Promise<Result>; controller: AbortController };

export class TurnJobs {
	readonly #jobs = new Map<string, Job>();

	get size() {
		return this.#jobs.size;
	}

	count(accountId: string) {
		return [...this.#jobs.values()].filter(job => job.accountId === accountId).length;
	}

	find(accountId: string, conversationId: string, turn: number) {
		const job = this.#jobs.get(`${conversationId}:${turn}`);
		return job?.accountId === accountId ? job : undefined;
	}

	/** The turn of this conversation being worked on now. */
	turnOf(accountId: string, conversationId: string) {
		return [...this.#jobs.values()].find(job => job.accountId === accountId && job.conversationId === conversationId)?.turn;
	}

	start(
		accountId: string,
		conversationId: string,
		turn: number,
		work: (signal: AbortSignal, report: (event: Event) => void) => Promise<Result>,
		failed?: (error: unknown) => void,
		requestId?: string
	) {
		const key = `${conversationId}:${turn}`;
		const controller = new AbortController();
		const followers: Job["followers"] = new Set();
		const job: Job = { requestId, accountId, conversationId, turn, followers, controller, result: Promise.resolve(undefined) };
		this.#jobs.set(key, job);
		job.result = work(controller.signal, event => {
			job.last = event;
			for (const follow of followers) follow(event);
		}).finally(() => this.#jobs.delete(key));
		job.result.catch(failed ?? (() => {}));
		return job;
	}

	/** Report a job's progress until it ends, or until `signal` says the reader left. Leaving does not stop the job. */
	async follow(job: Job, signal: AbortSignal, report: (event: Event) => void): Promise<Result> {
		if (job.last) report(job.last);
		job.followers.add(report);
		let leave = () => {};
		const left = new Promise<undefined>(resolve => {
			leave = () => resolve(undefined);
			if (signal.aborted) leave();
			signal.addEventListener("abort", leave, { once: true });
		});
		try {
			return await Promise.race([job.result, left]);
		} finally {
			signal.removeEventListener("abort", leave);
			job.followers.delete(report);
		}
	}

	/** Stop every job, when the server shuts down. */
	async stop() {
		const running = [...this.#jobs.values()];
		for (const job of running) job.controller.abort();
		await Promise.allSettled(running.map(job => job.result));
	}
}

export const digestJobs = new TurnJobs();
export const pageJobs = new TurnJobs();

/** The waits before the next attempts; the last one repeats. */
export const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000];

/** How long a message is tried that no shutdown puts an end to, such as a cancellation. */
export const MAX_RETRY_MS = 24 * 60 * 60_000;

export interface Attempt {
    error: string | null;
    /** Whether a failed attempt is worth another one. */
    retryable: boolean;
}

export interface Job {
    /** One attempt. */
    attempt: () => Promise<Attempt>;
    /** No further attempt from this time on, in ms since the epoch. */
    until: number;
    /** Called once, after a first attempt that failed and is going to be repeated. */
    onRetry?: (error: string) => void;
}

export interface Result {
    error: string | null;
    /** Why no further attempt was made at something that was worth one. */
    gaveUp: string | null;
}

/**
 * Runs deliveries one after another, so the target sees events in their order, and repeats one
 * that failed until it succeeds, its time is up or a newer one makes it obsolete. Every delivery
 * gets at least one attempt.
 */
export class RetryQueue {
    private tail: Promise<unknown> = Promise.resolve();
    private newest = 0;
    private stopping = false;
    /** Ends the wait before the next attempt early. */
    private wake: (() => void) | null = null;

    constructor(private readonly delaysMs: number[] = RETRY_DELAYS_MS) {}

    push(job: Job): Promise<Result> {
        const id = ++this.newest;
        this.wake?.();
        const result = this.tail.then(() => this.run(id, job));
        this.tail = result.catch(() => {});
        return result;
    }

    /** Resolves once everything handed over so far has been delivered or given up. */
    async idle(): Promise<void> {
        await this.tail;
    }

    /** No more waiting: what waits for its next attempt gets it now, and it is the last one. */
    stop(): void {
        this.stopping = true;
        this.wake?.();
    }

    private async run(id: number, job: Job): Promise<Result> {
        for (let failed = 0; ; failed++) {
            // Read before the attempt: one that a stop interrupts is not followed by another.
            const last = this.stopping;
            const { error, retryable } = await job.attempt();
            if (error === null || !retryable) return { error, gaveUp: null };
            if (last || this.stopping) return { error, gaveUp: "the notifier is stopping" };
            if (id !== this.newest) return { error, gaveUp: "a newer event took its place" };
            const delay = this.delaysMs[Math.min(failed, this.delaysMs.length - 1)];
            if (Date.now() + delay >= job.until) return { error, gaveUp: "its time is up" };
            if (failed === 0) job.onRetry?.(error);
            await this.pause(delay);
            if (id !== this.newest) return { error, gaveUp: "a newer event took its place" };
        }
    }

    private pause(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                this.wake = null;
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.wake = done;
        });
    }
}

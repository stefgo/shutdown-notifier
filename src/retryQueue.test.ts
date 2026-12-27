import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RETRY_MS, RetryQueue, type Attempt } from "./retryQueue.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const AWAY: Attempt = { error: "away", retryable: true };
const DONE: Attempt = { error: null, retryable: false };

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
});

afterEach(() => {
    vi.useRealTimers();
});

/** A target that is away until the given time and records when it was tried. */
function target(backAt = Infinity) {
    const tried: number[] = [];
    return {
        tried,
        attempt: async () => {
            tried.push(Date.now() / SECOND);
            return Date.now() >= backAt ? DONE : AWAY;
        },
    };
}

describe("RetryQueue", () => {
    it("waits longer from attempt to attempt, up to a minute", async () => {
        const { tried, attempt } = target(3 * MINUTE);
        const result = new RetryQueue().push({ attempt, until: MAX_RETRY_MS });
        await vi.runAllTimersAsync();
        expect(await result).toEqual({ error: null, gaveUp: null });
        expect(tried).toEqual([0, 1, 6, 21, 51, 111, 171, 231]);
    });

    it("gives up when the time is up", async () => {
        const { tried, attempt } = target();
        const result = new RetryQueue().push({ attempt, until: MINUTE });
        await vi.runAllTimersAsync();
        expect(await result).toEqual({ error: "away", gaveUp: "its time is up" });
        expect(tried).toEqual([0, 1, 6, 21, 51]);
    });

    it("tries once what is late already", async () => {
        const { tried, attempt } = target();
        const result = new RetryQueue().push({ attempt, until: -1 });
        await vi.runAllTimersAsync();
        await result;
        expect(tried).toEqual([0]);
    });

    it("drops what waits as soon as a newer one comes", async () => {
        const queue = new RetryQueue();
        const older = target();
        const newer = target(0);
        const first = queue.push({ attempt: older.attempt, until: MAX_RETRY_MS });
        await vi.advanceTimersByTimeAsync(30 * SECOND);
        const second = queue.push({ attempt: newer.attempt, until: MAX_RETRY_MS });
        await vi.advanceTimersByTimeAsync(0);
        expect(await first).toEqual({ error: "away", gaveUp: "a newer event took its place" });
        expect(await second).toEqual({ error: null, gaveUp: null });
        expect(older.tried).toEqual([0, 1, 6, 21]);
        expect(newer.tried).toEqual([30]);
    });

    it("says once that it is going to try again", async () => {
        const onRetry = vi.fn();
        void new RetryQueue().push({ attempt: target(MINUTE).attempt, until: MAX_RETRY_MS, onRetry });
        await vi.runAllTimersAsync();
        expect(onRetry).toHaveBeenCalledExactlyOnceWith("away");
    });

    it("makes one last attempt when it is stopped", async () => {
        const queue = new RetryQueue();
        const { tried, attempt } = target();
        const result = queue.push({ attempt, until: MAX_RETRY_MS });
        await vi.advanceTimersByTimeAsync(60 * SECOND);
        queue.stop();
        await vi.advanceTimersByTimeAsync(0);
        expect(await result).toEqual({ error: "away", gaveUp: "the notifier is stopping" });
        expect(tried).toEqual([0, 1, 6, 21, 51, 60]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("goes on with the next one after an attempt that threw", async () => {
        const queue = new RetryQueue();
        const thrown = queue.push({ attempt: () => Promise.reject(new Error("bug")), until: 0 });
        const next = queue.push({ attempt: target(0).attempt, until: 0 });
        await expect(thrown).rejects.toThrow("bug");
        expect(await next).toEqual({ error: null, gaveUp: null });
    });
});

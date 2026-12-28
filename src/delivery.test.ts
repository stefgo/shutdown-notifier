import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Notifier, type NotifierOptions } from "./delivery.js";
import { sampleEvent } from "./events.js";
import { logger } from "./logger.js";

logger.setLevel("error");

// Now, not a fixed day: a shutdown that has passed is not tried again.
const EVENT = sampleEvent("shutdown.scheduled");

type Answer = Response | Error;

/** A notifier whose target gives the answers listed, one per attempt. */
function setup(answers: Answer[], over: Partial<NotifierOptions> = {}) {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => {
        const answer = answers.shift() ?? new Response(null, { status: 204 });
        if (answer instanceof Error) throw answer;
        return answer;
    });
    const notifier = new Notifier({
        url: "https://example.org/hook/{{host.name}}",
        headers: { "X-Token": "t-{{event.kind}}" },
        timeoutMs: 1_000,
        template: { text: "{{event.title}}", seconds: "{{event.secondsUntil}}" },
        hostname: "zeus",
        retryDelaysMs: [0, 0],
        fetch: fetchMock as unknown as typeof fetch,
        ...over,
    });
    return { notifier, fetchMock };
}

describe("Notifier", () => {
    it("renders the URL, the headers and the body", () => {
        expect(setup([]).notifier.render(EVENT)).toEqual({
            url: "https://example.org/hook/zeus",
            headers: { "content-type": "application/json", "x-token": "t-shutdown.scheduled" },
            body: { text: "Shutdown scheduled", seconds: 600 },
        });
    });

    it("posts the body as JSON", async () => {
        const { notifier, fetchMock } = setup([]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledOnce();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://example.org/hook/zeus");
        expect(init).toMatchObject({ method: "POST", body: '{"text":"Shutdown scheduled","seconds":600}' });
    });

    it("tries again when nothing answers, the target fails or asks to slow down", async () => {
        const { notifier, fetchMock } = setup([new Error("connect ECONNREFUSED"), new Response("busy", { status: 503 })]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledTimes(3);

        const slow = setup([new Response(null, { status: 429 })]);
        slow.notifier.notify(EVENT);
        await slow.notifier.idle();
        expect(slow.fetchMock).toHaveBeenCalledTimes(2);
    });

    // Home Assistant opens its port before every integration has registered its address.
    it.each([404, 408])("tries again when a target that is starting up answers %i", async (status) => {
        const { notifier, fetchMock } = setup([new Response(null, { status }), new Response(null, { status })]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("outlasts a target that is away for longer than three attempts", async () => {
        const { notifier, fetchMock } = setup(Array.from({ length: 8 }, () => new Error("connect ECONNREFUSED")));
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledTimes(9);
    });

    it("sends the same body with every attempt, the id included", async () => {
        const { notifier, fetchMock } = setup([new Error("reset")], { template: "{{event.id}}" });
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock.mock.calls[1][1]?.body).toBe(fetchMock.mock.calls[0][1]?.body);
    });

    it("stops waiting for the next attempt when told to, and makes it the last", async () => {
        const { notifier, fetchMock } = setup([new Error("away"), new Error("away"), new Error("away")], {
            retryDelaysMs: [60_000],
        });
        notifier.notify(EVENT);
        await expect.poll(() => fetchMock.mock.calls.length).toBe(1);
        await new Promise((resolve) => setImmediate(resolve));
        notifier.stop();
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([400, 401, 403, 410])("does not try again what the target refused (%i)", async (status) => {
        const { notifier, fetchMock } = setup([new Response("refused", { status })]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([301, 302, 307, 308])("takes a redirect (%i) for a failure and does not follow it", async (status) => {
        const requests: string[] = [];
        const server = http.createServer((request, response) => {
            requests.push(`${request.method} ${request.url}`);
            if (request.url === "/login") return response.end("Welcome");
            response.writeHead(status, { location: "/login" }).end("Redirecting to /login");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
            const { notifier } = setup([], { url, fetch });
            expect(await notifier.send(notifier.render(EVENT))).toEqual({
                status,
                error: `HTTP ${status}: the target redirects, set the URL it redirects to`,
                response: null,
                location: "/login",
            });
            expect(requests).toEqual(["POST /hook"]);
        } finally {
            server.close();
        }
    });

    it("reports an attempt with the status and the start of the answer", async () => {
        const { notifier } = setup([new Response("x".repeat(600), { status: 400, statusText: "Bad Request" })]);
        const delivery = await notifier.send(notifier.render(EVENT));
        expect(delivery).toMatchObject({ status: 400, error: "HTTP 400 Bad Request" });
        expect(delivery.response).toHaveLength(500);
    });

    it("sends the events in their order", async () => {
        const { notifier, fetchMock } = setup([], { template: "{{event.kind}}" });
        notifier.notify(EVENT);
        notifier.notify(sampleEvent("shutdown.cancelled"));
        await notifier.idle();
        expect(fetchMock.mock.calls.map(([, init]) => init?.body)).toEqual([
            '"shutdown.scheduled"',
            '"shutdown.cancelled"',
        ]);
    });

    it("sends nothing without a URL", async () => {
        const { notifier, fetchMock } = setup([], { url: null });
        notifier.notify(EVENT);
        await notifier.idle();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

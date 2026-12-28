import { describe, expect, it, vi } from "vitest";
import { sampleEvent, type ShutdownEvent } from "./events.js";
import { logger } from "./logger.js";
import { MqttError, type publishMqtt } from "./mqtt.js";
import { MqttNotifier, topicError, type MqttNotifierOptions } from "./mqttDelivery.js";

logger.setLevel("error");

// Now, not a fixed day: a shutdown that has passed is not tried again.
const EVENT = sampleEvent("shutdown.scheduled");

/** A notifier whose broker fails with the errors listed, one per attempt, and then accepts. */
function setup(failures: Error[], over: Partial<MqttNotifierOptions> = {}) {
    const publishMock = vi.fn(async (..._args: Parameters<typeof publishMqtt>) => {
        const failure = failures.shift();
        if (failure) throw failure;
    });
    const notifier = new MqttNotifier({
        url: "mqtt://broker",
        topic: "shutdown/{{host.name}}/{{event.kind}}",
        clientId: "notifier",
        username: "u",
        password: "p",
        qos: 1,
        retain: false,
        timeoutMs: 1_000,
        template: { text: "{{event.title}}", seconds: "{{event.secondsUntil}}" },
        hostname: "zeus",
        retryDelaysMs: [0, 0],
        publish: publishMock,
        ...over,
    });
    return { notifier, publishMock };
}

describe("MqttNotifier", () => {
    it("renders the topic and the payload", () => {
        expect(setup([]).notifier.render(EVENT)).toEqual({
            topic: "shutdown/zeus/shutdown.scheduled",
            body: { text: "Shutdown scheduled", seconds: 600 },
        });
    });

    it("publishes the payload as JSON", async () => {
        const { notifier, publishMock } = setup([]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(publishMock).toHaveBeenCalledExactlyOnceWith(
            { url: "mqtt://broker", clientId: "notifier", username: "u", password: "p", timeoutMs: 1_000 },
            {
                topic: "shutdown/zeus/shutdown.scheduled",
                payload: '{"text":"Shutdown scheduled","seconds":600}',
                qos: 1,
                retain: false,
            },
        );
    });

    it("publishes a template that is a single text as that text", async () => {
        const { notifier, publishMock } = setup([], { template: "{{event.kind}}" });
        notifier.notify(EVENT);
        await notifier.idle();
        expect(publishMock.mock.calls[0][1].payload).toBe("shutdown.scheduled");
    });

    it("tries again when the broker could not be reached, for longer than three attempts", async () => {
        const once = setup([new MqttError("connect ECONNREFUSED", true)]);
        once.notifier.notify(EVENT);
        await once.notifier.idle();
        expect(once.publishMock).toHaveBeenCalledTimes(2);

        const longer = setup([1, 2, 3, 4].map(() => new MqttError("connect ECONNREFUSED", true)));
        longer.notifier.notify(EVENT);
        await longer.notifier.idle();
        expect(longer.publishMock).toHaveBeenCalledTimes(5);
    });

    it("does not try again what the broker refused", async () => {
        const { notifier, publishMock } = setup([new MqttError("not authorised", false)]);
        notifier.notify(EVENT);
        await notifier.idle();
        expect(publishMock).toHaveBeenCalledOnce();
    });

    it("reports an attempt with the reason it failed", async () => {
        const { notifier } = setup([new MqttError("not authorised", false)]);
        expect(await notifier.send(notifier.render(EVENT))).toEqual({ error: "not authorised", retryable: false });
        expect(await notifier.send(notifier.render(EVENT))).toEqual({ error: null, retryable: false });
    });

    it("publishes the events in their order", async () => {
        const { notifier, publishMock } = setup([]);
        notifier.notify(EVENT);
        notifier.notify(sampleEvent("shutdown.cancelled"));
        await notifier.idle();
        expect(publishMock.mock.calls.map(([, message]) => message.topic)).toEqual([
            "shutdown/zeus/shutdown.scheduled",
            "shutdown/zeus/shutdown.cancelled",
        ]);
    });

    it("publishes nothing to a topic that is none", async () => {
        const { notifier, publishMock } = setup([], { hostname: "zeus/#" });
        notifier.notify(EVENT);
        await notifier.idle();
        expect(publishMock).not.toHaveBeenCalled();
    });
});

describe("retained messages", () => {
    const sent = (mock: ReturnType<typeof setup>["publishMock"]) =>
        mock.mock.calls.map(([, { topic, payload }]) => [topic, payload]);
    const over = { retain: true, template: "{{event.kind}}" };

    it("are cleared at start-up, once per topic", async () => {
        const one = setup([], { ...over, topic: "shutdown/{{host.name}}" });
        one.notifier.clearRetained();
        await one.notifier.idle();
        expect(sent(one.publishMock)).toEqual([["shutdown/zeus", ""]]);
        expect(one.publishMock.mock.calls[0][1].retain).toBe(true);

        const each = setup([new MqttError("away", true)], over);
        each.notifier.clearRetained();
        await each.notifier.idle();
        expect(sent(each.publishMock)).toEqual([
            ["shutdown/zeus/shutdown.scheduled", ""],
            ["shutdown/zeus/shutdown.scheduled", ""],
            ["shutdown/zeus/shutdown.reminder", ""],
            ["shutdown/zeus/shutdown.cancelled", ""],
        ]);
    });

    it("are left alone without retain, and where the topic cannot be known", async () => {
        const off = setup([], { retain: false });
        off.notifier.clearRetained();
        await off.notifier.idle();
        expect(off.publishMock).not.toHaveBeenCalled();

        for (const topic of ["s/{{event.id}}", "s/{{event.occurredAt}}"]) {
            const { notifier, publishMock } = setup([], { ...over, topic });
            notifier.clearRetained();
            await notifier.idle();
            expect(publishMock).not.toHaveBeenCalled();
        }
    });

    it("of another kind are cleared once an event makes them untrue", async () => {
        const { notifier, publishMock } = setup([], over);
        for (const kind of ["shutdown.scheduled", "shutdown.reminder", "shutdown.cancelled"] as const) {
            notifier.notify(sampleEvent(kind));
        }
        await notifier.idle();
        expect(sent(publishMock)).toEqual([
            ["shutdown/zeus/shutdown.scheduled", "shutdown.scheduled"],
            ["shutdown/zeus/shutdown.reminder", ""],
            ["shutdown/zeus/shutdown.cancelled", ""],
            ["shutdown/zeus/shutdown.reminder", "shutdown.reminder"],
            ["shutdown/zeus/shutdown.cancelled", ""],
            ["shutdown/zeus/shutdown.cancelled", "shutdown.cancelled"],
            ["shutdown/zeus/shutdown.scheduled", ""],
            ["shutdown/zeus/shutdown.reminder", ""],
        ]);
    });

    /** What the broker keeps after an outage that began once the first shutdown was reported. */
    const keptAfterOutage = async (...missed: ShutdownEvent[]) => {
        const kept = new Map<string, string>();
        let away = false;
        const { notifier } = setup([], {
            ...over,
            template: "{{event.scheduledAt}}",
            publish: async (_connection, { topic, payload }) => {
                if (away) throw new MqttError("away", true);
                if (payload === "") kept.delete(topic);
                else kept.set(topic, payload);
            },
            retryDelaysMs: [20],
        });
        notifier.notify(EVENT);
        await notifier.idle();
        away = true;
        for (const event of missed) {
            notifier.notify(event);
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        away = false;
        await notifier.idle();
        return Object.fromEntries(kept);
    };

    it("of an earlier schedule go when the one that replaced it was never published", async () => {
        const later = new Date(Date.now() + 90 * 60_000);
        const moved = (kind: "shutdown.scheduled" | "shutdown.reminder") => {
            const event = sampleEvent(kind);
            return { ...event, state: { ...event.state, scheduledAt: later } };
        };
        expect(await keptAfterOutage(moved("shutdown.scheduled"), moved("shutdown.reminder"))).toEqual({
            "shutdown/zeus/shutdown.reminder": later.toISOString(),
        });
        expect(await keptAfterOutage(moved("shutdown.scheduled"))).toEqual({
            "shutdown/zeus/shutdown.scheduled": later.toISOString(),
        });
    });

    it("are not published again when only the clearing has to be repeated", async () => {
        const { notifier, publishMock } = setup([], over);
        publishMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new MqttError("away", true));
        notifier.notify(sampleEvent("shutdown.cancelled"));
        await notifier.idle();
        expect(sent(publishMock).filter(([, payload]) => payload !== "")).toHaveLength(1);
        expect(publishMock).toHaveBeenCalledTimes(4);
    });
});

describe("topicError", () => {
    it("refuses an empty topic and one with a wildcard", () => {
        expect(topicError("shutdown/zeus")).toBeNull();
        expect(topicError("")).toMatch(/empty/);
        expect(topicError("shutdown/+")).toMatch(/not a topic to publish to/);
        expect(topicError("shutdown/#")).toMatch(/not a topic to publish to/);
    });
});

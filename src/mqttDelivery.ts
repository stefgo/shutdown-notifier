import { buildContext, deliverUntil, EVENT_KINDS, sampleEvent, type EventKind, type ShutdownEvent } from "./events.js";
import { logger } from "./logger.js";
import { MqttError, publishMqtt } from "./mqtt.js";
import { MAX_RETRY_MS, RetryQueue, type Attempt } from "./retryQueue.js";
import { renderTemplate, renderTemplateText } from "./template.js";

export interface MqttRequest {
    topic: string;
    body: unknown;
}

export interface MqttNotifierOptions {
    url: string;
    /** May hold placeholders, filled in as text. */
    topic: string;
    clientId: string;
    username: string | null;
    password: string | null;
    qos: 0 | 1;
    retain: boolean;
    timeoutMs: number;
    /** The parsed payload template. */
    template: unknown;
    hostname: string;
    /** For tests. */
    retryDelaysMs?: number[];
    publish?: typeof publishMqtt;
}

/** Why a message cannot be published to a topic, or null. Wildcards are for subscribing only. */
export function topicError(topic: string): string | null {
    if (topic === "") return "The topic is empty";
    if (/[+#\0]/.test(topic)) return `"${topic}" is not a topic to publish to: it holds +, # or a NUL`;
    return null;
}

/** The kinds an event makes untrue. With a topic per kind, their retained messages have to go. */
const OUTDATED_BY: Record<EventKind, EventKind[]> = {
    "shutdown.scheduled": ["shutdown.reminder", "shutdown.cancelled"],
    "shutdown.reminder": ["shutdown.cancelled"],
    "shutdown.cancelled": ["shutdown.scheduled", "shutdown.reminder"],
};

/** Renders the template for an event and publishes the result to the broker. */
export class MqttNotifier {
    private readonly queue: RetryQueue;
    /** The kinds whose retained message is no longer true and has yet to be replaced or removed. */
    private readonly stale = new Set<EventKind>();

    constructor(private readonly options: MqttNotifierOptions) {
        this.queue = new RetryQueue(options.retryDelaysMs);
    }

    /** Renders one message. Throws on a template that does not compile -- start-up should have caught it. */
    render(event: ShutdownEvent): MqttRequest {
        const context = buildContext(event, this.options.hostname);
        return {
            topic: renderTemplateText(this.options.topic, context),
            body: renderTemplate(this.options.template, context),
        };
    }

    /** One attempt. */
    send(request: MqttRequest): Promise<Attempt> {
        // A template that is a single text is published as that text, without quotes.
        return this.publish(
            request.topic,
            typeof request.body === "string" ? request.body : JSON.stringify(request.body),
        );
    }

    private async publish(topic: string, payload: string): Promise<Attempt> {
        const { url, clientId, username, password, timeoutMs, qos, retain } = this.options;
        try {
            await (this.options.publish ?? publishMqtt)(
                { url, clientId, username, password, timeoutMs },
                { topic, payload, qos, retain },
            );
            return { error: null, retryable: false };
        } catch (err) {
            return { error: (err as Error).message, retryable: err instanceof MqttError && err.retryable };
        }
    }

    /** Hands an event over and returns at once; the publishing, retries included, runs behind it. */
    notify(event: ShutdownEvent): void {
        this.deliver(event).catch((err) =>
            logger.error("MQTT publish threw", { reason: (err as Error).message }),
        );
    }

    /** Resolves once every message handed over so far has been published or given up. */
    idle(): Promise<void> {
        return this.queue.idle();
    }

    /**
     * Removes what the broker still keeps from before: at start-up with nothing scheduled, a
     * retained "scheduled" is about a shutdown that has happened or was cancelled unseen.
     */
    clearRetained(): void {
        const topics = this.retainedTopics(EVENT_KINDS);
        if (topics.length === 0) return;
        this.queue
            .push({
                attempt: () => this.clear(topics),
                until: Date.now() + MAX_RETRY_MS,
                onRetry: (reason) => logger.warn("Clearing the retained message failed, trying again", { reason }),
            })
            .then(({ error, gaveUp }) => {
                if (error !== null) logger.warn("Clearing the retained message failed", { reason: error, gaveUp });
                else logger.info("Nothing is scheduled, retained message cleared");
            })
            .catch((err) => logger.error("MQTT publish threw", { reason: (err as Error).message }));
    }

    /**
     * The topics the events of these kinds are retained on. One that is different for every
     * event -- `{{event.id}}` -- cannot be known and is left out.
     */
    private retainedTopics(kinds: Iterable<EventKind>): string[] {
        const topics = [...kinds].map((kind) => this.retainedTopic(kind));
        return [...new Set(topics.filter((topic) => topic !== null))];
    }

    private retainedTopic(kind: EventKind): string | null {
        if (!this.options.retain) return null;
        const [one, another] = [sampleEvent(kind), sampleEvent(kind, new Date(0))];
        if (another.state.mode) another.state = { ...another.state, mode: "reboot", wallMessage: null };
        const topic = this.topic(one);
        return topic === this.topic(another) && topicError(topic) === null ? topic : null;
    }

    /** Removes the retained messages that are out of date, except on the topic just published to. */
    private async clearStale(current: string): Promise<Attempt> {
        for (const kind of [...this.stale]) {
            const topic = this.retainedTopic(kind);
            if (topic !== null && topic !== current) {
                const attempt = await this.publish(topic, "");
                if (attempt.error !== null) return attempt;
            }
            this.stale.delete(kind);
        }
        return { error: null, retryable: false };
    }

    private topic(event: ShutdownEvent): string {
        return renderTemplateText(this.options.topic, buildContext(event, this.options.hostname));
    }

    /** An empty retained message is how MQTT removes one. Takes off the list what is done. */
    private async clear(topics: string[]): Promise<Attempt> {
        while (topics.length > 0) {
            const attempt = await this.publish(topics[0], "");
            if (attempt.error !== null) return attempt;
            topics.shift();
        }
        return { error: null, retryable: false };
    }

    /** Ends the retries: what is still unpublished gets one last attempt. */
    stop(): void {
        this.queue.stop();
    }

    private async deliver(event: ShutdownEvent): Promise<void> {
        let request: MqttRequest;
        try {
            request = this.render(event);
        } catch (err) {
            logger.warn("MQTT message not published", {
                kind: event.kind,
                reason: `Template could not be rendered: ${(err as Error).message}`,
            });
            return;
        }
        const refused = topicError(request.topic);
        if (refused) {
            logger.warn("MQTT message not published", { kind: event.kind, reason: refused });
            return;
        }

        let published = false;
        const { error, gaveUp } = await this.queue.push({
            attempt: async () => {
                if (!published) {
                    // Remembered beyond this event: when it is never published, what the broker
                    // still holds of its kind is wrong, and the next one has to remove it.
                    for (const kind of [event.kind, ...OUTDATED_BY[event.kind]]) this.stale.add(kind);
                    const attempt = await this.send(request);
                    if (attempt.error !== null) return attempt;
                    published = true;
                    this.stale.delete(event.kind);
                    logger.info("MQTT message published", { kind: event.kind, topic: request.topic });
                }
                return this.clearStale(request.topic);
            },
            until: deliverUntil(event),
            onRetry: (reason) => logger.warn("MQTT publish failed, trying again", { kind: event.kind, reason }),
        });

        // Logged without the broker: its URL and the credentials stay out of the log.
        if (error !== null) {
            const what = published ? "Clearing the outdated retained message failed" : "MQTT publish failed";
            logger.warn(what, { kind: event.kind, reason: error, gaveUp });
        }
    }
}

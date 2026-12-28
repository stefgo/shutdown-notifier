import { buildContext, deliverUntil, type ShutdownEvent } from "./events.js";
import { logger } from "./logger.js";
import { RetryQueue } from "./retryQueue.js";
import { renderTemplate, renderTemplateText } from "./template.js";

/** How much of a target's answer is kept, to show why it refused. */
const RESPONSE_PREVIEW_CHARS = 500;

export interface Delivery {
    status: number | null;
    error: string | null;
    response: string | null;
    /** Where a target that redirects points to. Not for the log: it may carry a token. */
    location?: string | null;
}

export interface NotifyRequest {
    url: string;
    headers: Record<string, string>;
    body: unknown;
}

export interface NotifierOptions {
    /** Null renders and logs, but sends nothing. */
    url: string | null;
    headers: Record<string, string>;
    timeoutMs: number;
    /** The parsed body template. */
    template: unknown;
    hostname: string;
    /** For tests. */
    retryDelaysMs?: number[];
    fetch?: typeof fetch;
}

/**
 * Answers that pass: too slow, too many, and not found -- a target that is starting up answers
 * before it knows all of its addresses, and a proxy without its backend says the same.
 */
const PASSING_STATUS = [404, 408, 429];

/** Worth another try: nothing answered, the target failed, or its answer may be another one soon. */
function retryable({ status }: Delivery): boolean {
    return status === null || status >= 500 || PASSING_STATUS.includes(status);
}

/** Renders the template for an event and posts the result to the target. */
export class Notifier {
    private readonly queue: RetryQueue;

    constructor(private readonly options: NotifierOptions) {
        this.queue = new RetryQueue(options.retryDelaysMs);
    }

    /** Renders one delivery. Throws on a template that does not compile -- start-up should have caught it. */
    render(event: ShutdownEvent): NotifyRequest {
        const context = buildContext(event, this.options.hostname);
        const headers: Record<string, string> = { "content-type": "application/json" };
        for (const [name, value] of Object.entries(this.options.headers)) {
            headers[name.toLowerCase()] = renderTemplateText(value, context);
        }
        return {
            url: renderTemplateText(this.options.url ?? "", context),
            headers,
            body: renderTemplate(this.options.template, context),
        };
    }

    /** One attempt. */
    async send(request: NotifyRequest): Promise<Delivery> {
        try {
            const response = await (this.options.fetch ?? fetch)(request.url, {
                method: "POST",
                headers: request.headers,
                body: JSON.stringify(request.body),
                // Followed, a 301 or 302 turns the POST into a GET without a body, and whatever
                // answers that would count as delivered.
                redirect: "manual",
                signal: AbortSignal.timeout(this.options.timeoutMs),
            });
            if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel().catch(() => {});
                return {
                    status: response.status,
                    error: `HTTP ${response.status}: the target redirects, set the URL it redirects to`,
                    response: null,
                    location: response.headers.get("location"),
                };
            }
            const text = (await response.text().catch(() => "")).slice(0, RESPONSE_PREVIEW_CHARS);
            return {
                status: response.status,
                error: response.ok ? null : `HTTP ${response.status} ${response.statusText}`.trim(),
                response: text || null,
            };
        } catch (err) {
            const error = err as Error;
            // undici hides the actual cause one level down, and a refused connection to a name
            // with several addresses is an AggregateError whose own message is empty.
            const cause = error.cause as (Error & { code?: string; errors?: Error[] }) | undefined;
            const message =
                error.name === "TimeoutError"
                    ? `No answer within ${this.options.timeoutMs} ms`
                    : cause?.message || cause?.errors?.[0]?.message || cause?.code || error.message;
            return { status: null, error: message, response: null };
        }
    }

    /** Hands an event over and returns at once; the delivery, retries included, runs behind it. */
    notify(event: ShutdownEvent): void {
        this.deliver(event).catch((err) =>
            logger.error("Notification threw", { reason: (err as Error).message }),
        );
    }

    /** Resolves once every delivery handed over so far has ended. */
    idle(): Promise<void> {
        return this.queue.idle();
    }

    /** Ends the retries: what is still undelivered gets one last attempt. */
    stop(): void {
        this.queue.stop();
    }

    private async deliver(event: ShutdownEvent): Promise<void> {
        if (!this.options.url) {
            logger.debug("No HTTP URL, nothing sent", { kind: event.kind });
            return;
        }
        let request: NotifyRequest;
        try {
            request = this.render(event);
        } catch (err) {
            logger.warn("Notification not sent", {
                kind: event.kind,
                reason: `Template could not be rendered: ${(err as Error).message}`,
            });
            return;
        }

        let delivery: Delivery | undefined;
        const { error, gaveUp } = await this.queue.push({
            attempt: async () => {
                delivery = await this.send(request);
                return { error: delivery.error, retryable: retryable(delivery) };
            },
            until: deliverUntil(event),
            onRetry: (reason) => logger.warn("Notification failed, trying again", { kind: event.kind, reason }),
        });

        // Logged without the request: its URL and headers are where a token would be.
        if (error !== null) {
            logger.warn("Notification failed", {
                kind: event.kind,
                reason: error,
                response: delivery?.response ?? null,
                gaveUp,
            });
        } else {
            logger.info("Notification sent", { kind: event.kind, status: delivery?.status ?? null });
        }
    }
}

import { randomUUID } from "node:crypto";
import amqp from "amqplib";

// Event publishing. Envelope shape matches master/contracts/events/*.json:
// { eventId, eventType, occurredAt, version, producer, payload }.
// Consumers dedupe on eventId, so re-publishing an outbox row (relay retry)
// reuses the outbox row id as eventId and is safe.

export const EVENT_EXCHANGE = "platform.events";

export interface EventEnvelope {
  eventId: string;
  eventType: string;
  occurredAt: string; // ISO 8601 date-time
  version: 1;
  producer: string;
  payload: Record<string, unknown>;
}

export interface EventPublisher {
  publish(envelope: EventEnvelope): Promise<void>;
  close(): Promise<void>;
}

export function makeEnvelope(
  producer: string,
  eventType: string,
  payload: Record<string, unknown>,
  opts: { eventId?: string; occurredAt?: Date } = {},
): EventEnvelope {
  return {
    eventId: opts.eventId ?? randomUUID(),
    eventType,
    occurredAt: (opts.occurredAt ?? new Date()).toISOString(),
    version: 1,
    producer,
    payload,
  };
}

/** Test transport: keeps every envelope in memory for assertions. */
export class MemoryEventPublisher implements EventPublisher {
  readonly events: EventEnvelope[] = [];
  async publish(envelope: EventEnvelope): Promise<void> {
    this.events.push(envelope);
  }
  async close(): Promise<void> {}
}

/** Used when RABBITMQ_URL is unset: log and drop, service still boots. */
export class NoopEventPublisher implements EventPublisher {
  constructor(private readonly producer: string) {}
  async publish(envelope: EventEnvelope): Promise<void> {
    console.log(
      `[${this.producer}] event dropped (no RABBITMQ_URL): ${envelope.eventType} ${envelope.eventId}`,
    );
  }
  async close(): Promise<void> {}
}

/**
 * RabbitMQ publisher: lazy connection, topic exchange "platform.events",
 * routing key = event type, persistent JSON messages. The connection is
 * reset on error/close so the next publish reconnects.
 * NOTE: not verified against a live broker in the sandbox (no RabbitMQ).
 */
export class AmqpEventPublisher implements EventPublisher {
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.Channel | null = null;
  private connecting: Promise<amqp.Channel> | null = null;

  constructor(private readonly url: string) {}

  private async ensureChannel(): Promise<amqp.Channel> {
    if (this.channel) return this.channel;
    this.connecting ??= (async () => {
      const connection = await amqp.connect(this.url);
      const reset = () => {
        if (this.connection === connection) {
          this.connection = null;
          this.channel = null;
          this.connecting = null;
        }
      };
      connection.on("error", reset);
      connection.on("close", reset);
      const channel = await connection.createChannel();
      channel.on("error", reset);
      channel.on("close", reset);
      await channel.assertExchange(EVENT_EXCHANGE, "topic", { durable: true });
      this.connection = connection;
      this.channel = channel;
      return channel;
    })();
    try {
      return await this.connecting;
    } catch (err) {
      this.connecting = null;
      throw err;
    }
  }

  async publish(envelope: EventEnvelope): Promise<void> {
    const channel = await this.ensureChannel();
    const body = Buffer.from(JSON.stringify(envelope), "utf8");
    const accepted = channel.publish(EVENT_EXCHANGE, envelope.eventType, body, {
      persistent: true,
      contentType: "application/json",
      messageId: envelope.eventId,
      type: envelope.eventType,
      timestamp: Math.floor(Date.parse(envelope.occurredAt) / 1000),
    });
    if (!accepted) {
      // Write buffer full: wait for drain before reporting success.
      await new Promise<void>((resolve) => channel.once("drain", resolve));
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    this.channel = null;
    this.connecting = null;
    if (connection) await connection.close().catch(() => undefined);
  }
}

export function createEventPublisher(opts: {
  producer: string;
  rabbitmqUrl?: string;
  transport?: string;
}): EventPublisher {
  if (opts.transport === "memory") return new MemoryEventPublisher();
  if (opts.rabbitmqUrl) return new AmqpEventPublisher(opts.rabbitmqUrl);
  return new NoopEventPublisher(opts.producer);
}

export interface OutboxRow {
  id: string;
  eventType: string;
  payload: unknown;
  occurredAt?: Date | string | null;
}

/**
 * Outbox relay: polls unpublished rows, publishes each envelope, then marks
 * the row published. A publish failure leaves the row unpublished for the
 * next poll (at-least-once; consumers dedupe on eventId = outbox row id).
 */
export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly opts: {
      producer: string;
      publisher: EventPublisher;
      fetchUnpublished: (limit: number) => Promise<OutboxRow[]>;
      markPublished: (id: string) => Promise<void>;
      pollMs?: number;
      batchSize?: number;
      logger?: Pick<Console, "error" | "log">;
    },
  ) {}

  /** Publish one batch. Returns how many rows were published. */
  async pollOnce(): Promise<number> {
    const rows = await this.opts.fetchUnpublished(this.opts.batchSize ?? 100);
    let published = 0;
    for (const row of rows) {
      const occurredAt =
        row.occurredAt instanceof Date
          ? row.occurredAt
          : row.occurredAt
            ? new Date(row.occurredAt)
            : undefined;
      const payload =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : { value: row.payload };
      const envelope = makeEnvelope(this.opts.producer, row.eventType, payload, {
        eventId: row.id,
        occurredAt,
      });
      await this.opts.publisher.publish(envelope);
      await this.opts.markPublished(row.id);
      published += 1;
    }
    return published;
  }

  start(): void {
    if (this.timer) return;
    const pollMs = this.opts.pollMs ?? 2000;
    const tick = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        await this.pollOnce();
      } catch (err) {
        (this.opts.logger ?? console).error(
          `[${this.opts.producer}] outbox relay poll failed:`,
          err instanceof Error ? err.message : err,
        );
      } finally {
        this.polling = false;
      }
    };
    this.timer = setInterval(() => void tick(), pollMs);
    this.timer.unref?.();
    void tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

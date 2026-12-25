import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createEventPublisher,
  makeEnvelope,
  MemoryEventPublisher,
  NoopEventPublisher,
  OutboxRelay,
} from "../src/events/publisher.js";

describe("event publisher", () => {
  test("makeEnvelope matches the contract envelope shape", () => {
    const envelope = makeEnvelope("product-service", "store.created", { storeId: "s1" });
    assert.match(envelope.eventId, /^[0-9a-f-]{36}$/);
    assert.equal(envelope.eventType, "store.created");
    assert.equal(envelope.version, 1);
    assert.equal(envelope.producer, "product-service");
    assert.ok(!Number.isNaN(Date.parse(envelope.occurredAt)));
    assert.deepEqual(envelope.payload, { storeId: "s1" });
  });

  test("memory transport is selected by EVENT_TRANSPORT=memory", async () => {
    const publisher = createEventPublisher({ producer: "product-service", transport: "memory" });
    assert.ok(publisher instanceof MemoryEventPublisher);
    await publisher.publish(makeEnvelope("product-service", "x.y", {}));
    assert.equal((publisher as MemoryEventPublisher).events.length, 1);
  });

  test("no RABBITMQ_URL means no-op publisher (service still boots)", async () => {
    const publisher = createEventPublisher({ producer: "product-service" });
    assert.ok(publisher instanceof NoopEventPublisher);
    await publisher.publish(makeEnvelope("product-service", "x.y", {})); // must not throw
    await publisher.close();
  });
});

describe("outbox relay (fake transport, no live broker)", () => {
  test("publishes unpublished rows and marks them published", async () => {
    const publisher = new MemoryEventPublisher();
    const marked: string[] = [];
    const rows = [
      { id: "11111111-1111-4111-8111-111111111111", eventType: "a.created", payload: { id: 1 }, occurredAt: new Date("2026-12-25T10:00:00Z") },
      { id: "22222222-2222-4222-8222-222222222222", eventType: "a.updated", payload: { id: 2 }, occurredAt: new Date("2026-12-25T10:01:00Z") },
    ];
    const relay = new OutboxRelay({
      producer: "product-service",
      publisher,
      fetchUnpublished: async () => rows,
      markPublished: async (id) => void marked.push(id),
    });
    assert.equal(await relay.pollOnce(), 2);
    assert.deepEqual(marked, rows.map((r) => r.id));
    // eventId reuses the outbox row id so consumer dedupe works on retry.
    assert.equal(publisher.events[0]!.eventId, rows[0]!.id);
    assert.equal(publisher.events[0]!.occurredAt, "2026-12-25T10:00:00.000Z");
    assert.equal(publisher.events[1]!.eventType, "a.updated");
  });

  test("publish failure leaves the row unpublished for the next poll", async () => {
    const marked: string[] = [];
    const relay = new OutboxRelay({
      producer: "product-service",
      publisher: {
        publish: async () => { throw new Error("broker down"); },
        close: async () => {},
      },
      fetchUnpublished: async () => [
        { id: "33333333-3333-4333-8333-333333333333", eventType: "a.created", payload: {} },
      ],
      markPublished: async (id) => void marked.push(id),
    });
    await assert.rejects(() => relay.pollOnce(), /broker down/);
    assert.deepEqual(marked, []);
  });
});

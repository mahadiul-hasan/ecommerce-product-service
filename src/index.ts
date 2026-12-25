import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { fetchUnpublished, markPublished } from "./events/outbox.js";
import { createEventPublisher, OutboxRelay } from "./events/publisher.js";
import { createProductGrpcServer } from "./grpc/handlers.js";
import { bindGrpcServer, stopGrpcServer } from "./grpc/proto.js";
import { InMemoryProductRepository } from "./repository/in-memory-product-repository.js";
import { ProductRepository } from "./repository/product-repository.js";
import { ProductService } from "./service/product-service.js";

// product-service: gRPC (contracts/user.proto) for service-to-service calls,
// domain events via transactional outbox -> RabbitMQ relay (Postgres mode)
// or direct publish (in-memory mode). HTTP exists only for health probes.
// Without DATABASE_URL the service boots standalone in-memory (dev/test).
const config = loadConfig("product-service", 8084, 50054);
const pool = config.databaseUrl ? createPool(config.databaseUrl) : null;
const publisher = createEventPublisher({
  producer: config.serviceName,
  rabbitmqUrl: config.rabbitmqUrl,
  transport: config.eventTransport,
});
const service = new ProductService(
  pool ? new ProductRepository(pool) : new InMemoryProductRepository(),
  publisher,
  { producer: config.serviceName, publishDirect: !pool, defaultCurrency: config.defaultCurrency },
);
const relay = pool
  ? new OutboxRelay({
      producer: config.serviceName,
      publisher,
      fetchUnpublished: (limit) => fetchUnpublished(pool, limit),
      markPublished: (id) => markPublished(pool, id),
      pollMs: config.outboxPollMs,
    })
  : null;

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/healthz" || req.url === "/health") {
    return send(200, { status: "ok", service: config.serviceName });
  }
  if (req.url === "/readyz") {
    if (!pool) return send(200, { status: "ready", service: config.serviceName, mode: "in-memory" });
    try {
      await pool.query("SELECT 1");
      return send(200, { status: "ready", service: config.serviceName });
    } catch {
      return send(503, { status: "not-ready", service: config.serviceName });
    }
  }
  return send(404, { error: "not found" });
});

const grpcServer = createProductGrpcServer(service);
const boundGrpcPort = await bindGrpcServer(grpcServer, config.grpcPort);
relay?.start();
server.listen(config.port, () => {
  console.log(
    `${config.serviceName} health on :${config.port}, gRPC on :${boundGrpcPort}` +
      (pool ? " (postgres)" : " (in-memory, no DATABASE_URL)"),
  );
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    relay?.stop();
    server.close(() => {
      void stopGrpcServer(grpcServer)
        .then(() => publisher.close())
        .then(() => pool?.end())
        .then(() => process.exit(0));
    });
  });
}

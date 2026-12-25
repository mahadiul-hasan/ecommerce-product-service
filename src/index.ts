import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";

// product-service - Phase 1 skeleton.
// Transport plan: gRPC server (contracts from the master repo) for
// service-to-service calls + events via the outbox. The HTTP server here
// exists only for health/readiness probes; business traffic never arrives
// over public HTTP (frontend talks GraphQL to the API Gateway only).
// gRPC surface (planned): GetProduct, ListProducts, SearchProducts,
// CreateProduct, UpdateProduct, GetPrice (server-side price lookup).
const config = loadConfig("product-service", 8084);
const pool = createPool(config.databaseUrl);

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.url === "/healthz" || req.url === "/health") {
    // Liveness: process is up. Deliberately does not touch the database.
    return send(200, { status: "ok", service: config.serviceName });
  }
  if (req.url === "/readyz") {
    try {
      await pool.query("SELECT 1");
      return send(200, { status: "ready", service: config.serviceName });
    } catch {
      return send(503, { status: "not-ready", service: config.serviceName });
    }
  }
  return send(404, { error: "not found" });
});

server.listen(config.port, () => {
  console.log(`${config.serviceName} listening on :${config.port} (health: /healthz)`);
});

// TODO(phase-1): start the gRPC server here once the .proto contracts land
// in the master repo, and start the outbox relay worker (see src/events).

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => void pool.end().then(() => process.exit(0)));
  });
}

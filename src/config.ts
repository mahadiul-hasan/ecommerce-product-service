// Environment configuration. No secrets in code: every value comes from the
// environment (see .env.example). DATABASE_URL is optional: without it the
// service boots standalone with in-memory repositories (dev/test mode).
export interface Config {
  serviceName: string;
  /** HTTP health/readiness port. */
  port: number;
  /** gRPC port (master/docker-compose.yml assigns one per service). */
  grpcPort: number;
  databaseUrl?: string;
  rabbitmqUrl?: string;
  /** "memory" forces the in-memory event transport (tests). */
  eventTransport?: string;
  outboxPollMs: number;
  defaultCommissionBps: number;
  defaultCurrency: string;
}

function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`${name} must be a valid port number`);
  }
  return value;
}

export function loadConfig(
  serviceName: string,
  defaultPort: number,
  defaultGrpcPort: number,
): Config {
  const pollMs = Number(process.env.OUTBOX_POLL_MS ?? 2000);
  return {
    serviceName,
    port: portFromEnv("HEALTH_PORT", portFromEnv("PORT", defaultPort)),
    grpcPort: portFromEnv("GRPC_PORT", defaultGrpcPort),
    databaseUrl: process.env.DATABASE_URL || undefined,
    rabbitmqUrl: process.env.RABBITMQ_URL || undefined,
    eventTransport: process.env.EVENT_TRANSPORT || undefined,
    outboxPollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 2000,
    defaultCommissionBps: Number(process.env.DEFAULT_COMMISSION_BPS ?? 1000),
    defaultCurrency: process.env.DEFAULT_CURRENCY ?? "BDT",
  };
}

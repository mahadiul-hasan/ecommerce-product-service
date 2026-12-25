// Environment configuration. No secrets in code: every value comes from the
// environment (see .env.example). Fails fast on a missing required variable.
export interface Config {
  port: number;
  databaseUrl: string;
  serviceName: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function loadConfig(serviceName: string, defaultPort: number): Config {
  return {
    serviceName,
    port: Number(process.env.HEALTH_PORT ?? process.env.PORT ?? defaultPort),
    databaseUrl: required("DATABASE_URL"),
  };
}

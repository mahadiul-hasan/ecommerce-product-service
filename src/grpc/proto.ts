import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

// Vendored contracts live in <service>/contracts (see contracts/README.md).
// This file sits at src/grpc/ in dev and dist/grpc/ after build; both are
// two levels below the service root, so ../../contracts works for both.

export function loadProto(protoFile: string): Record<string, any> {
  const path = fileURLToPath(new URL(`../../contracts/${protoFile}`, import.meta.url));
  const packageDefinition = protoLoader.loadSync(path, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  return grpc.loadPackageDefinition(packageDefinition) as Record<string, any>;
}

/** Bind on 0.0.0.0:port (port 0 = ephemeral, used by tests). Returns bound port. */
export function bindGrpcServer(server: grpc.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => (err ? reject(err) : resolve(boundPort)),
    );
  });
}

export function stopGrpcServer(server: grpc.Server): Promise<void> {
  return new Promise((resolve) => {
    server.tryShutdown(() => resolve());
    // Do not hang shutdown on a stuck call.
    setTimeout(() => {
      server.forceShutdown();
      resolve();
    }, 2000).unref?.();
  });
}

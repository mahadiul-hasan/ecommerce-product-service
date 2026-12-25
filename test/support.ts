import * as grpc from "@grpc/grpc-js";
import { bindGrpcServer, loadProto, stopGrpcServer } from "../src/grpc/proto.js";

// Test support: in-process gRPC server on an ephemeral port + real client.

export interface TestClient {
  call: (method: string, request: unknown, metadata?: Record<string, string>) => Promise<any>;
  close: () => Promise<void>;
}

export async function startTestClient(
  server: grpc.Server,
  protoFile: string,
  serviceName: string,
): Promise<TestClient> {
  const port = await bindGrpcServer(server, 0);
  const definition = loadProto(protoFile).platform.v1[serviceName];
  const client = new definition(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  return {
    call: (method, request, metadata = {}) =>
      new Promise((resolve, reject) => {
        const md = new grpc.Metadata();
        for (const [key, value] of Object.entries(metadata)) md.set(key, value);
        client[method](request, md, (err: unknown, res: unknown) =>
          err ? reject(err) : resolve(res),
        );
      }),
    close: async () => {
      client.close();
      await stopGrpcServer(server);
    },
  };
}

export const asUser = (userId: string, extra: Record<string, string> = {}) => ({
  "x-user-id": userId,
  ...extra,
});

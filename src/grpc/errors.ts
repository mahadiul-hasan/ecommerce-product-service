import * as grpc from "@grpc/grpc-js";

// Domain errors carry a kind; handlers map kinds to gRPC status codes.
// Internal/DB errors never leak their message to callers.

export type DomainErrorKind =
  | "not_found"
  | "validation"
  | "forbidden"
  | "unauthenticated"
  | "conflict"
  | "failed_precondition";

export class DomainError extends Error {
  constructor(
    readonly kind: DomainErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export const notFound = (what: string) => new DomainError("not_found", `${what} not found`);
export const validation = (message: string) => new DomainError("validation", message);
export const forbidden = (message = "Forbidden") => new DomainError("forbidden", message);
export const unauthenticated = (message = "Missing caller identity (x-user-id)") =>
  new DomainError("unauthenticated", message);
export const conflict = (message: string) => new DomainError("conflict", message);
export const failedPrecondition = (message: string) =>
  new DomainError("failed_precondition", message);

const KIND_TO_STATUS: Record<DomainErrorKind, grpc.status> = {
  not_found: grpc.status.NOT_FOUND,
  validation: grpc.status.INVALID_ARGUMENT,
  forbidden: grpc.status.PERMISSION_DENIED,
  unauthenticated: grpc.status.UNAUTHENTICATED,
  conflict: grpc.status.ALREADY_EXISTS,
  failed_precondition: grpc.status.FAILED_PRECONDITION,
};

export function toGrpcError(err: unknown): grpc.ServiceError {
  if (err instanceof DomainError) {
    return { code: KIND_TO_STATUS[err.kind], message: err.message } as grpc.ServiceError;
  }
  // Existing RBAC helpers throw ForbiddenError with code "FORBIDDEN".
  if (err instanceof Error && (err as { code?: unknown }).code === "FORBIDDEN") {
    return { code: grpc.status.PERMISSION_DENIED, message: err.message } as grpc.ServiceError;
  }
  // Postgres SQLSTATEs, mapped without leaking DB detail.
  const pgCode = (err as { code?: unknown } | null)?.code;
  if (pgCode === "23505") {
    return { code: grpc.status.ALREADY_EXISTS, message: "Resource already exists" } as grpc.ServiceError;
  }
  if (pgCode === "23503") {
    return {
      code: grpc.status.FAILED_PRECONDITION,
      message: "Referenced resource does not exist",
    } as grpc.ServiceError;
  }
  if (pgCode === "22P02" || pgCode === "23514" || pgCode === "23502") {
    return { code: grpc.status.INVALID_ARGUMENT, message: "Invalid argument" } as grpc.ServiceError;
  }
  console.error("unhandled handler error:", err);
  return { code: grpc.status.INTERNAL, message: "Internal error" } as grpc.ServiceError;
}

/** Wrap an async handler function into a unary gRPC handler. */
export function unary<Req, Res>(
  fn: (request: Req, call: grpc.ServerUnaryCall<Req, Res>) => Promise<Res>,
): grpc.handleUnaryCall<Req, Res> {
  return (call, callback) => {
    fn(call.request, call).then(
      (res) => callback(null, res),
      (err: unknown) => callback(toGrpcError(err)),
    );
  };
}

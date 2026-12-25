import type * as grpc from "@grpc/grpc-js";
import { unauthenticated, validation } from "./errors.js";

// Caller identity arrives via gRPC metadata set by the gateway / calling
// service (never from request-body fields alone):
//   x-user-id, x-permissions (comma-separated "resource:action"),
//   x-store-ids (comma-separated), x-roles (comma-separated).

export interface CallerContext {
  userId: string;
  permissions: ReadonlySet<string>;
  storeIds: ReadonlySet<string>;
  roles: ReadonlySet<string>;
}

function csv(metadata: grpc.Metadata, key: string): Set<string> {
  const values = metadata.get(key);
  const out = new Set<string>();
  for (const value of values) {
    const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    for (const part of text.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return out;
}

export function callerFromMetadata(metadata: grpc.Metadata): CallerContext {
  const [userId] = [...csv(metadata, "x-user-id")];
  return {
    userId: userId ?? "",
    permissions: csv(metadata, "x-permissions"),
    storeIds: csv(metadata, "x-store-ids"),
    roles: csv(metadata, "x-roles"),
  };
}

export function requireCaller(caller: CallerContext): string {
  if (!caller.userId) throw unauthenticated();
  return caller.userId;
}

export function hasAnyPermission(caller: CallerContext, ...permissions: string[]): boolean {
  return permissions.some((p) => caller.permissions.has(p) || caller.permissions.has("*"));
}

export function isPlatformAdmin(caller: CallerContext): boolean {
  return (
    caller.roles.has("admin") ||
    caller.roles.has("super_admin") ||
    caller.roles.has("platform_admin") ||
    caller.roles.has("ROLE_ADMIN") ||
    caller.roles.has("ROLE_SUPER_ADMIN")
  );
}

export interface Page {
  page: number;
  pageSize: number;
  limit: number;
  offset: number;
}

/** Proto pagination: 1-based page, page_size default 10, capped at 100. */
export function parsePagination(
  pagination?: { page?: number; pageSize?: number } | null,
): Page {
  const page = pagination?.page ?? 0;
  const pageSize = pagination?.pageSize ?? 0;
  if (!Number.isInteger(page) || page < 0) throw validation("pagination.page must be >= 1");
  if (!Number.isInteger(pageSize) || pageSize < 0) {
    throw validation("pagination.page_size must be >= 1");
  }
  const effectivePage = page === 0 ? 1 : page;
  const effectiveSize = pageSize === 0 ? 10 : Math.min(pageSize, 100);
  return {
    page: effectivePage,
    pageSize: effectiveSize,
    limit: effectiveSize,
    offset: (effectivePage - 1) * effectiveSize,
  };
}

export function paginationResponse(page: Page, totalItems: number) {
  return {
    page: page.page,
    pageSize: page.pageSize,
    totalItems: String(totalItems),
    totalPages: totalItems === 0 ? 0 : Math.ceil(totalItems / page.pageSize),
  };
}

export function requireNonEmpty(value: string | undefined, field: string): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) throw validation(`${field} is required`);
  return trimmed;
}

export function unixSeconds(date: Date): string {
  return String(Math.floor(date.getTime() / 1000));
}

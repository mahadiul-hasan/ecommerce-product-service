// Product write authorization. The actor's store memberships are verified
// by store-service and carried as gateway-signed claims; this service
// re-checks scope locally before every write (defense in depth).
// Permissions are "resource:action" strings held by store roles.

export type StoreRole = "owner" | "manager" | "staff" | "delivery";

export interface StoreMembershipClaim {
  storeId: string;
  role: StoreRole;
}

export type ProductPermission = "product:create" | "product:update" | "product:delete";

const ROLE_PERMISSIONS: Record<StoreRole, readonly ProductPermission[]> = {
  owner: ["product:create", "product:update", "product:delete"],
  manager: ["product:create", "product:update", "product:delete"],
  staff: ["product:create", "product:update"],
  delivery: [],
};

export class ForbiddenError extends Error {
  readonly code = "FORBIDDEN";
  constructor(message = "Forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/**
 * Store-scope check for product writes: the actor must be a member of the
 * product's store with a role holding the permission. Platform admins use
 * a separate moderation path, never this one.
 */
export function assertCanManageStoreProducts(
  memberships: readonly StoreMembershipClaim[],
  storeId: string,
  permission: ProductPermission,
): void {
  const member = memberships.find((m) => m.storeId === storeId);
  if (!member) throw new ForbiddenError("Actor is not a member of this store");
  if (!ROLE_PERMISSIONS[member.role].includes(permission)) {
    throw new ForbiddenError(
      `Store role '${member.role}' lacks permission '${permission}'`,
    );
  }
}

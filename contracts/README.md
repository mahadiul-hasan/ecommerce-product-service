# Vendored contracts (product-service)

These `.proto` files are copies vendored from `master/contracts/` so this
service can load them at runtime from its own repo/image. The master repo is
the source of truth: when a contract changes there, re-copy the changed
files here (own service proto + `common.proto` + anything they import) in
the same change. Do not edit the copies directly.

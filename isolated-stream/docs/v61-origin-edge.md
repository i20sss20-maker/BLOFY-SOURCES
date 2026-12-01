# V6.1 Origin-Edge architecture — isolated first increment

Base: V6.0 candidate 39587cd8d7ac5660c3bd56f47117e839357e37e2. This is a draft, not a deployed transport.

- One active origin owns provider ingestion; edge engines distribute media from
  that origin, never independently open the same provider feed.
- Existing authenticated central ownership, ingress fence, durable holds and
  runtime lease remain authoritative. A fresh owner snapshot needs an atomic,
  monotonically increasing generation from the central authority.
- Implemented an internal HMAC-SHA256 grant contract binding the configured
  origin, edge, generation, stable opaque content identifier and short expiry.
  Reject stale, draining, malformed, tampered, wrong-recipient or old-generation
  grants. No provider URL, account, client code or credential in a grant.
- The key is dedicated to edge grants; do not reuse customer or relay tokens.
  Transport must authenticate the requesting edge independently, use TLS,
  disable redirects, map engine IDs to fixed trusted endpoints, and never trust
  ownership supplied by a request. Bearer grants are short-lived, not single-use.
- Integration still required: central generation API, stable ID mapping,
  authenticated edge media endpoint, shared origin fanout, in-flight revocation,
  edge egress limits and integration tests. This module does not start any
  network connection, modify current routes, enable failover, or prove provider
  slot release. Do not deploy until V6 final acceptance.

Tests: node --test test/origin-edge-grants.test.mjs from isolated-stream.

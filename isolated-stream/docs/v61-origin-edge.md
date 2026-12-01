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

## Increment 2: origin media adapter
Implemented an isolated internal HTTP origin handler with independent per-edge
credentials, grant validation, bounded central owner reads, fresh ownership
checks after catalog lookup, a capped session count and periodic epoch fencing
for in-flight media. It delegates to the EXISTING relay broker fanout (not a
second provider reader), retaining its ingress holds, URL policy and licensed
quota. Synthetic HTTP tests exercise two streams sharing one provider GET,
ownership revocation, bad credentials and unavailable authority. No public
route is mounted. The production central authority, stable catalog resolver,
TLS listener and edge-side distributor still require integration. Poll-based
revocation is bounded by polling and authority timeout, not an instantaneous
distributed fence; the existing runtime lease and central holds remain required.

## Increment 3: edge distributor
Added a separate internal edge distribution component. Each viewer requires a
trusted authorization callback and trusted route resolution. One HTTPS origin
request is shared by viewers of the same content and generation. Origins are
fixed in configuration, redirects denied, provider access never attempted.
Bounded admission, feed count, viewer count, write queue, recent in-memory
bootstrap and read deadlines protect the edge. A new generation cannot be
spliced into the previous stream. No customer route is mounted yet; the
production gateway, central authority contract, stable IDs and host TLS
configuration still require integration. Tests use synthetic data only.
Automatic reconnect/failover and measured decoder compatibility remain later
gates; the bootstrap is not TimeShift or a recording.

## Increment 4: edge transport regression and shutdown guards
The first 12-viewer test failed because it assumed a one-to-one mapping
between HTTP reads and origin writes. Verify complete byte sequences with
separate bootstrap and fresh-media markers instead. Retiring origin requests
remain reserved until their pump and reader cleanup settle; same-content
replacement and overall edge capacity respect those reservations. Pending
authorizations receive an explicit 503 when the edge closes. Add shutdown
and retirement regression cases. No production changes.

## Increment 5: actual central authority contract
Portal implementation draft: BLOFY-PLAYER-2.0 PR #1022, commit e591a91.
The engine now has a read-only client for the existing fixed /internal/legacy-ingress
endpoint with X-Blofy-V6-Owner: 1. This uses the distinct per-engine hold token,
not a customer credential. The central implementation exposes a durable generation
under the existing source lock; a separate migration must be explicitly applied
before enabling the read. Canonical owner IDs are hostbrr and linode; configure
origin/edge components using those IDs (the earlier synthetic test IDs are fixtures).
Reject missing, stale, future, unknown or malformed state. No fallback to the old
legacy response. No provider requests or mutation. Integration with the existing
customer authorization and content routing still pending, no production mount.

## Increment 6: composed engine runtime
Compose the actual central owner reader, signed peer grants, origin handler and
edge distributor under canonical hostbrr/linode IDs. The stream server exposes
an explicitly injected opt-in runtime only, default null, without an environment
switch or production bootstrap. The internal viewer path requires a trusted
authorization callback; stable catalog lookup remains a trusted adapter.
Shutdown closes V6 before draining the original relay broker. No provider
fallback from standby. A two-loopback-server synthetic test checks 24 viewers,
one inter-engine GET, one licensed upstream GET, unauthorized access and epoch
revocation. The test substitutes TLS transport and a central owner response;
real TLS, gateway-issued authorization/catalog integration, host deployment and
150-device acceptance are not proven by it. Existing ingress hold semantics remain.

## Increment 7: gateway catalog and viewer capability
Opt-in runtime can now use a bounded origin-only catalog registry and scoped
30-second gateway viewer capabilities, instead of synthetic callbacks.
The existing gateway must authorize the subscriber, catalog and licensed
rights first, then register the resolved source only at the current origin.
Stable public gateway IDs are retained; the internal content ID is a keyed
mapping of source scope, gateway ID and exact resolved upstream URL.
No customer credentials or provider URLs are sent to the edge. Mapping
registration uses a distinct gateway credential and existing public URL guard;
quota/redirect restrictions remain conservative within a generation.
Production gateway issuance, config and test integration are still pending.

## Increment 8: explicit engine startup configuration
Added an opt-in environment reader, disabled unless BLOFY_V6_ORIGIN_EDGE_ENABLED=1.
Requires current ownership/fence/hold/runtime lease flags, cleanup journal path,
shared fanout, separate secrets and fixed peer HTTPS origin. This is code only:
no live environment variables or keys have been changed. Portal pilot code is
in BLOFY-PLAYER-2.0 PR #1022 (535aa8d). Real journal permissions, TLS routing
and credential provisioning must be verified before any eventual pilot.

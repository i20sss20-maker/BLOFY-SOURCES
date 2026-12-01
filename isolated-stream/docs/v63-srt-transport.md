# V6.3 SRT advanced transport — first candidate
Stacked on tested V6.2 (696ae05). Native encrypted SRT live-mode loopback
test, message size 1316 (7 MPEG-TS packets), 32-byte key, enforced encryption,
120 ms latency; verifies exact bytes and rejects wrong passphrase. Test data
are synthetic, not media decoder evidence. Profile estimates bounded initial
latency from RTT/jitter and rejects poor candidates; thresholds are engineering
defaults, not measured host performance. No runtime transport route yet.
Reference: https://ffmpeg.org/ffmpeg-protocols.html#srt
SRT is UDP-based and may need a restricted host-to-host firewall rule and
private peer authentication; passphrase alone is not a complete control-plane
identity scheme. Existing TLS owner checks, licensed holds and HTTPS path remain
unchanged. No new service purchased, ports opened, secret provisioned or
production deployment. Next: authenticated transport session binding, loss/jitter
tests, bounded process lifetime, and verified same-owner fallback.

## Increment 2: deterministic local network impairment
Previous CI passed native SRT encryption, exact 210560 bytes, wrong key rejection,
and all regression jobs. Added a local UDP intermediary that drops one data
datagram and reverses one adjacent pair while leaving control messages intact.
With 400 ms latency, the SRT receiver must recover every one of 200 messages
byte-for-byte and the sender must report positive retransmissions. This is a
bounded laboratory test, not a claim about real network loss rates, burst
loss, host jitter or latency. No proxy or port is deployed to either host.

## Increment 3: authenticated SRT session lifecycle contract
Native impairment QA passed: 200/200 messages, 263200 exact bytes, one
injected loss, one reordered pair and two retransmissions. Added a private
session registry using the existing signed origin-edge grant and authoritative
owner epoch. Generates a random per-session passphrase, limits occupied
sessions, allows a single worker start, and aborts on ownership revocation.
Active/retiring slots are not freed by a timer: trusted worker closure
confirmation is required. This is a control-plane module, not yet a mounted
TLS endpoint or native SRT sender/receiver. Actual runtime must authenticate
peer first, periodically revalidate ownership, bound owner read/worker
deadlines, keep keys out of argv/logs, and retain original source holds.
No socket, port, service or production flag changed.

## Increment 4: native worker lifecycle supervisor contract
Previous session registry CI passed. A supervisor now polls authoritative
ownership, aborts revoked workers, and frees slots only when a trusted
native worker adapter confirms closure. Ambiguous start/close failures
quarantine the slot. Owner lookups are coalesced and time bounded (750 ms
default), fail closed. Tests cover revocation, pending closure, uncertain
factory/worker failure and a stalled authority. A factory must be synchronous,
return a stop/completed contract, and independently bound native startup and
shutdown. This is tested with simulated workers, not actual native media
transport. No TLS negotiation route, SRT media worker, or live configuration
has been mounted. Original source quota/hold enforcement remains separate.

## Increment 5: real native supervised pipe transport candidate
Previous supervisor CI passed. A native libsrt sender and receiver transfer
whole TS packet groups through pipes with per-session enforced encryption;
keys are passed via inherited fd 3, never argv/environment. Node wraps
native startup deadlines, cancellation and confirmed child close. CI
exercises registry -> supervisor -> native sender -> native receiver with
105280 exact synthetic bytes, then verifies slot closure. The native
candidate is deliberately loopback-only, not deployed or in the production
Docker image. Pending: cross-host trusted endpoint/port allocation, TLS
negotiation, existing authorized fanout binding, runtime read/egress
deadlines and real host tests. EOF drain is not yet a production guarantee.
No direct provider connection, provider credential, or customer data.

## Increment 6: authorized origin media into native SRT
Native pipe QA passed (105280 identical bytes, confirmed closure). New local
adapter waits for receiver readiness, then consumes the existing authenticated
origin media HTTP endpoint via loopback. Its TS framer and bounded read
deadlines feed the native sender; ownership revocation aborts the HTTP body
and child. Worker completion awaits both native closure and local HTTP cleanup.
Origin broker independently retains its source hold and release protections.
CI adds real native transport with a real origin handler and broker, synthetic
provider body, one upstream fetch, and epoch revocation. Not yet tested on
hosts or mounted in production; cross-host TLS negotiation, restricted UDP
endpoints, edge receiver distribution and safe HTTPS fallback still remain.

## Increment 7: edge receiver distribution candidate
Prior native authorized-origin test passed 105280 exact bytes, one upstream
fetch, revocation and closure. Added a receiver adapter matching the existing
edge distributor fetch contract; injected trusted negotiation supplies only
local SRT parameters. CI exercises two independently authorized HTTP viewers,
one native SRT session and one synthetic provider fetch. No direct provider
fallback. Production transport remains HTTPS; negotiation is in-process in
QA, not a mounted TLS endpoint, and sockets remain loopback-only. Cross-host
transport and release-safe fallback are outstanding.

## Increment 8: authenticated negotiation handler candidate
Native edge QA passed: two viewers received 105280 exact bytes each through
one SRT session and one synthetic upstream fetch; epoch revocation and worker
closure confirmed. Added an unmounted private HTTP handler for authenticated
peer reservation, bound-port response and stop. The production listener must
provide TLS and restricted routing. Per-session grant is retained only for the
trusted worker factory. No-store responses; no user-selected remote address.
Stop acknowledgement is explicitly not closure proof, and ambiguous errors
cannot justify HTTPS fallback. Still required: real TLS client, endpoint
wiring, restricted cross-host UDP, full source-release proof and tests.

## Increment 9: pinned HTTPS negotiation client
Previous negotiation-handler CI passed. Added strict HTTPS peer client with
no redirects, bounded JSON and deadlines, session expiry/field checks and
idempotent stop request. Unexpected responses with a known session ID trigger
best-effort stop; unknown or ambiguous failures do not authorize fallback.
No remote network address is accepted from the response. The stop receipt
explicitly does not prove native closure or provider release. Tests exercise
valid, malformed, stale and oversized responses. Runtime mounting, restricted
cross-host UDP and actual fallback proof are still outstanding; no deploy.

## Increment 10: optional runtime composition
Composes private negotiation, registry, native worker supervisor, authorized
origin sender and edge fetch into V6 runtime via explicit injected srtPilot.
The normal environment configuration does not supply srtPilot, so HTTPS
remains unchanged. Loopback-only pilot; no host UDP exposure or native binary
in production image. The retired-relay guard now also blocks V6 internal
routes. No automatic fallback on ambiguity. Remaining acceptance gates:
restricted cross-host native address/port configuration, real host ACL and
TLS tests, source-release proof, full V6 integration and final rollout.

## Increment 11: restricted network candidate
Native sender binds a configured literal IPv4 and port and checks the accepted
peer address before marking ready; receiver binds its own configured address
and connects only to its configured peer. Bounded port allocation is retained
until confirmed worker closure. Loopback defaults preserved. Operator must
supply actual addresses and firewall allowlist; no host configuration changed.
The peer address check is defense in depth, not a replacement for encryption
or firewall ACL. Network pilot still requires host-specific validation and
release-safe fallback; it is not enabled by default.

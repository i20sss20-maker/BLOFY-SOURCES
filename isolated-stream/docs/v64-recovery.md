# V6.4 recovery and failover
Based on V6.3 candidate 8e5170f, all CI jobs passed (46741932554).
The central production handoff coordinator already verifies fencing, coverage,
old owner stop, zero open holds, authoritative provider activeConnections=0,
approved source quota, fresh destination health and atomic commit. Do not
duplicate or bypass this logic. The new transport recovery layer limits
repeated failed SRT negotiation and can only fall back to HTTPS when a
trusted adapter proves exact native closure AND source admission release,
and the same authoritative owner epoch is still fresh. No proof adapter is
wired in production, so automatic fallback remains disabled. No retry after
a response has been returned or media has been delivered. The existing
HTTPS path stays default. This cooldown is process-wide and conservative;
further per-feed isolation and trusted proof integration are required.
No live flag, firewall, database or customer configuration changed.

## Bounded viewer failure and transport cleanup isolation
An edge first-byte or idle deadline now ends affected viewers immediately
even if an injected transport ignores abort. The retiring feed continues
to occupy its slot until the reader settles. A rejected nonterminal reader
cancellation quarantines the slot, rather than granting a replacement.
A terminal read (EOF/error) proves only local reader termination, not
provider-wide release. Tests exercise a hung channel alongside healthy
media and explicit failed cleanup. No source release authority bypass.

## Owner epoch and catalog capability isolation
Private V6 content IDs now include the monotonic owner epoch; an old viewer
capability cannot admit a newly registered mapping after ownership changes.
Public gateway/catalog IDs and subscription credentials remain unchanged.
Old generation registry rows are removed on current-authority registration.
Partial registration request bodies have a bounded absolute deadline.
Tests cover re-registration at capacity after epoch change, old signature
rejection against new mapping and incomplete body cleanup. Source admission
still uses the existing broker guards. No production changes.

# V6.0 Intelligent Source Core — increment 1
Baseline: 8690dcc1d6bd84e2a69fcd501a2811733bffd62c (V5.2 pacing isolation).
This candidate changes only process-local licensed live fanout admission. It
does not alter provider grants, customer codes, public hosts, media identifiers,
credentials, direct relays, VOD, transport pacing or TimeShift.

Retiring feeds retain one reservation until the existing local upstream release
confirmation resolves. A pending slot no longer blocks all authorized spare
slots in that source scope. Retiring grants retain the stricter quota; a
duplicate of a retiring channel cannot reopen. Idle feeds are reclaimed only
under pressure; active viewers remain protected. The admission snapshot is
recomputed after the bounded wait. Diagnostics expose counts without identities.

Local confirmation is not a provider-side quota read. No cross-process quota
guarantee, automatic failover, or increase in provider capacity is claimed.
Existing trusted grant and central owner fence remain mandatory. V6.1+ must
integrate distributed ownership before enabling concurrent origin instances.

Tests: synthetic HTTP fanout, pending cancellation, multiple retiring slots,
quota changes, same-channel duplicate prevention, and warm feed reuse.
Run npm test in isolated-stream, then CI including V5.2 regressions. Keep all
changes on the review branch; do not deploy or merge before the final gate.

Increment 2: wake bounded admission waits on any release in the source scope,
rather than the oldest stuck slot. Same-channel retirement still requires that
specific release. Use a monotonic 1.5-second total deadline and share one
notification per source set. A stricter trusted quota on an accepted shared
viewer now persists on the active feed until that reservation drains.
Regression tests exercise both cases without provider traffic.

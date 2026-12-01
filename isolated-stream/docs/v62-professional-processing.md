# V6.2 Professional Stream Processing — initial candidate
Stacked on V6.1 candidate 88f953e. V6.1 source CI passed core and Docker,
but the real-fixture job was cancelled; repeat before final approval.
Initial implementation: optional packet alignment on the edge, requiring
three valid TS packets for initial lock. At most 187 leading bytes may be
discarded. Partial input is bounded; complete valid packets are emitted
verbatim, with no timestamp or codec rewrite. A malformed established
stream terminates rather than silently resynchronizing. This can interrupt
a corrupt stream; automatic recovery and decoded-media verification remain
mandatory later gates. No production switch enabled. No TimeShift.
Tests cover arbitrary chunk boundaries, partial leading/trailing data,
malformed framing and transport error/discontinuity evidence.

## Increment 2: passive continuity and clock evidence
Previous candidate CI passed including Docker and real FFmpeg fixtures. Added
per-PID payload continuity counters (wrap, null PID, adaptation-only, reset,
TEI handling), reusing the existing passive PCR probe. A repeated counter is
not proof of repeated decoded frames; a gap is not a count of missing packets.
The edge exports bounded cumulative completed-session evidence and does not
change media based on these counters. Valid framed output, rather than raw
partial arrivals, renews the read deadline. Opt-in configuration uses
BLOFY_V6_TS_TRANSPORT_INTEGRITY=1, off by default. No live flags changed.
Real decoding, overhead and transport interruption behavior remain acceptance
gates; no claim of measured improvements on customer streams.

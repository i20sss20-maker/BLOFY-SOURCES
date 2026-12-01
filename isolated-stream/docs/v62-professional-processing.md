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

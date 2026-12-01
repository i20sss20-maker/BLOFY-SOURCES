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

## Increment 3: bounded packet-aligned join bootstrap
Previous CI passed core, Docker, synthetic decoder and real FFmpeg fixtures.
The opt-in framed edge now retains a contiguous whole-packet recent suffix
under both time and byte limits, rather than discarding whole oversized
chunks unnecessarily. Existing viewers receive only new bytes; late viewers
may receive a short contiguous bootstrap to current media. No rewind,
recording, timestamps changed or duplicate insertion for existing viewers.
Keyframe selection is only the existing TS hint; it is not decoder proof.
New unit tests cover trimming/expiry/backing-memory isolation and an HTTP
edge integration test exercises split chunks and late joins. No deployment.

## Increment 4: decoded-media acceptance gate
A dedicated CI job generates three-second H.264 and HEVC fixtures, each with
two distinct AAC audio tracks tagged Arabic and English. The actual framer,
continuity monitor, PCR probe and join cache process irregular split chunks.
Require byte-identical framed output, identical decoded frame hashes and
PCM hashes for both audio tracks, unchanged codec/track metadata, no counter
gaps, and a contiguous cached suffix. This is a generated-media test, not
an IPTV provider test, real television test, 4K load claim or proof of
decoder startup from the cached suffix alone. No production changes.

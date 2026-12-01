# V6.5/V6.6 first performance and control-plane increments
Passive counters on the existing edge distributor: time to first complete
media, average/max startup, first-media/idle deadline expiry, ingress bytes,
bytes queued to viewers, peak feeds/viewers and observed queue pressure.
No per-viewer identifiers, source URLs or secrets. Counters measure server
behavior, not player rendering. Authenticated on-demand /internal/v6-status
exposes V6 runtime and existing source capacity diagnostics (read-only).
No new external monitoring, timer or deployment. This endpoint is not yet
integrated into the central dashboard. Need sustained multi-channel 150-viewer
tests, device compatibility, UI, and production host validation before release.

## Process feed capacity regression
The previous global-eviction test expected an ordinary feed to open while
a licensed reader cancellation was still unresolved (503 versus expected
200 in jobs 143031756228 and 143031755241). V6's conservative process
budget now counts those licensed retirements. The regression checks that
no new upstream request occurs at the occupied process limit and retains
the existing same-source quota checks and post-release successful request.
This can cause a temporary retryable 503 during channel changes at the
process limit; no existing viewers are evicted. Actual provider-wide
release still requires authoritative evidence.

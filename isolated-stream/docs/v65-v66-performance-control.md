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

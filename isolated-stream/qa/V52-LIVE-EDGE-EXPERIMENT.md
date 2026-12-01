# V5.2 live-edge recovery experiment

Customer observation: an existing session became approximately two minutes late, then reopened approximately two minutes ahead of its former position. This suggests session drift but does not prove where it accumulated.

## Experiment design
- Keep production unchanged. Test only separately authorized sources or locally generated video; no production accounts or additional upstream connections.
- Compare a retained HTTP response (baseline) with an explicitly reopened response. The lab-only injection experimentalResetAfterRecoveryGapMs is not exposed through relay-broker or environment configuration. It measures accumulated transport gaps, NOT actual playback latency, and is not a production reset policy.
- Use a live generated video with a UTC timestamp burned into every frame and a continuous audio tone or time-coded audio. Synchronize clocks. Compare direct source, raw relay, retained response, manually reopened response and remux in separate, equivalent trials.
- Keep an old viewer and a newly joined viewer on the same feed concurrently. Confirm feed identity and source session count. Capture visible time, freeze duration, skipped/replayed frames and audio continuity at the screen, not merely bytes received.
- Test web, BLOFY Android, Hot Player and View Player independently. A closed HTTP response does not guarantee automatic reconnection; an app that exits playback fails the automatic reset acceptance gate.
- Inject short gaps, repeated gaps and timestamp resets independently. Do not equate PCR, PTS, HTTP queue size or cumulative outage with absolute live latency. Do not drop arbitrary TS bytes.
- Repeat on HostBrr and Linode with existing infrastructure. Use six independent synthetic feeds and 150 readers, measure NIC capacity, CPU, RSS and network retransmits. Keep 4 MiB viewer cap and existing deployed capacity.
- Verify remux separately including HEVC, all commentary/audio tracks, and decoded frame order. Preserve existing security, lease and source release fencing; no simultaneous unauthorized acquisitions.

## Promotion gates
1. Exact-head CI green, including existing regressions.
2. No accumulating live-edge drift during repeated recovery. Target added presentation delay below 5 seconds in stable conditions; report median, p95 and max versus direct reference, not absolute broadcast delay.
3. No unexplained disconnect, audio/video corruption or healthy-channel regression. Any reset policy must demonstrate recovery in each supported player.
4. Sustained 24-hour validation and measured 150-viewer capacity on real infrastructure within authorized sources and bandwidth.
5. Validate ownership handoff and rollback independently before failover promotion. No TimeShift, customer/account/host changes, capacity change, paid services or production rollout implied by this branch.

The lab's synthetic transport gap and byte delivery tests are not screen-time proof. Do not promote based on those alone.

## Automated paced decoder experiment
Run `node isolated-stream/qa/v52-wall-clock-decoder.mjs` with FFmpeg/libx264 available. It generates two independent H.264/AAC sessions with a visual binary source frame marker, paces TS against a monotonic wall clock, and joins a fresh viewer on the same feed after an induced gap. It compares retained HTTP to experimental response reset, records decoder-output arrival time for matched markers and confirms no additional simultaneous source connection. Nominal source timestamps are generated, not measured at a real provider. Decoder output arrival is not screen presentation; the manual player acceptance gates above remain mandatory.

## Recorded baseline — CI 46592124285 (b6041a7)
- Retained HTTP, one 2045 ms transport gap: old and fresh decoders shared 38 second-session markers, median old-minus-fresh arrival 0 ms, maximum 1 ms. No marker backtracks. Thus a single clean EOF with independent timestamp reset did NOT reproduce the reported two-minute drift in this FFmpeg decoder.
- Forced response reset, 2047 ms transport gap: old decoder stopped after the first 40 frames; new decoder decoded 38 second-session frames. The old decoder did not reconnect. A transport-gap-only reset is not an acceptable general default; keep experimental reset disabled and do not expose it to production configuration.
- The prior CI passed 686 isolated-stream tests in Docker; the paced fixture CI and exact-head package also passed. Existing 150-reader three-remux-worker test reported no slow disconnects and no audio/video DTS regressions, but is local and not a production capacity or screen presentation proof.
- Next discriminating experiment extends paced comparison to four sessions and three EOFs, with and without TS discontinuity signalling. Compare only matched visual markers on the same feed; missing decoded frames are not zero latency. Report actual results rather than assuming a benefit.
- Remaining blocker: reproduce the old-versus-new playback difference using actual Hot Player / View Player and a separately authorized stream, on the existing engines. No server restart, deployment or forced reset without that evidence. If old and new sessions on one feed differ only in player presentation, investigate decoder clock and client buffering before changing ingress or switching engines.

## Repeated EOF result — CI 46592933146 (c4c635f)
- All five CI jobs and native handoff passed. With four sessions and three approximately 2-second gaps, retained old decoder observed [40,40,40,38] markers, fresh decoder observed 38 final-session markers. Both with and without TS discontinuity signalling: no backwards markers, median old-minus-fresh decode arrival 0 ms, maximum 1 ms. This does not reproduce the customer drift, and does not prove signalling is unnecessary for other players.
- Forced reset control again stopped the old decoder. Do not enable forced reset or modify deployed reconnect policy solely from gap duration.
- Decision: freeze speculative production recovery changes. Use an on-demand paired-screen test with the existing deployment first. Test source must be authorized for the intended access and no extra origin feed should be opened for the two BLOFY viewers. Keep original viewer running; join the same feed with a second device, compare a visible clock or identifiable moment simultaneously, record UTC observation time, old/fresh delay and player names. Repeat after reconnect. Capture authenticated anonymous channel counters immediately before and after, including channel ordinal, sourceStarts, reconnects, transportClock and maxLocalDeliveryDelayMs, without recording source credentials.
- If old/fresh diverge on the same active feed while transport counters remain healthy, test another player and the actual player buffering/clock behavior. If both are late compared with an independently authorized reference, compare input/output freshness and network path. Do not use the isolated CI decoder as evidence of real screen presentation or deploy a forced disconnect as a remedy.

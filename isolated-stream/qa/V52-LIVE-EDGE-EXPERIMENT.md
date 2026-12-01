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

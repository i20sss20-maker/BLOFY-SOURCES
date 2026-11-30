# Continuity V5 acceptance gates

Baseline HostBrr source: 579c9588f6dc47749e8797c98cffa8e46dd943e6 (operator verified three source blobs). No production flag change is authorized by this document.

## Incident separation

- A PCR rollback across reconnect is transport evidence, not proof of repeated decoded frames.
- A customer reports external players work while STREAM stops; compare the same channel, account, device/network and format sequentially (never exceed the licensed source quota).
- Separate direct provider, protected BLOFY relay and app decoder behavior. Do not log URLs, account data, tokens, or raw customer media.
- V5 flags are independent and off by default: BLOFY_RELAY_TS_REPLAY_EVIDENCE, BLOFY_RELAY_ADAPTIVE_FLAP_PACING, BLOFY_RELAY_SMART_BOOTSTRAP.
- Replay evidence observes bounded exact payload windows. A positive match is not decoded-video proof; no match does not exclude repetition. Never delete arbitrary TS packets or rewrite PCR in production based on this signal.
- Smart bootstrap only trims an unaligned prefix for newly joining viewers. It preserves the live tail, and does not change continuing viewers' media.
- Adaptive flap pacing trades bounded extra recovery delay for reduced repeated reconnect pressure; it does not repair an upstream clean EOF or establish source capacity.

## Release gates

1. Confirm CI, then run isolated synthetic source sessions with intentional EOF, clock reset and repeated payload; inspect video/audio with FFmpeg/ffprobe.
2. Compare baseline and candidate on real Android 9/TV and current Android with the isolated APK; test EOF, stalled buffering, pause/resume, switch and exit.
3. Validate the authorized live source sequentially, compare restart rates and first-frame latency. If content repeats, establish whether it appears at ingress before implementing any decoded-safe remux or keyframe handling.
4. Test multi-feed and viewer churn to licensed capacity, target 150 viewers only when the real source/network supports it. Synthetic tests are not production guarantees.
5. Stage one flag at a time, verify exact server package and rollback path. No automatic failover or TimeShift. HostBrr remains primary, Linode standby; no customer account or host migration.
6. Publish signed app only after runtime acceptance. Isolated QA APK is not a production update.
7. Stop and revert candidate if authorization, continuity, audio/subtitles, reconnect frequency or first-frame latency regress. No scheduled monitors are introduced.

Production remains unchanged until the operator can access the external servers and the gates pass.

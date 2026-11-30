# V5.1 controlled rollout gates (operator runbook)

Status: development branch, not a production deployment. Keep V5 serving customers until all applicable gates pass.

## Evidence and limits
- Real-source isolated HostBrr run: 90 s, two readers, one source connection, one FFmpeg worker. Controlled EOF and reconnect succeeded; a later decode run reported 742 frames and exit 0. A separate run failed after temporary provider unavailability, despite successful decode of its captured prefix.
- Increased codec probe limits: 4 MiB and 5 s; output watchdog and process write timeout remain active. This is not a guaranteed five-second startup bound.
- Extended recovery is opt-in: five sequential retries, bounded temporary-failure backoff, no additional source quota, no retry of permanent HTTP rejection, and no bypass of pending source release.
- A loopback 150-reader load test is synthetic media and local HTTP, not proof of capacity across the public network. No assertion of real-time presentation or elimination of all freezes/replay.

## Gate 1 — immutable package
1. Require green native handoff, unit/Docker, real encoded fixture, synthetic decoder and package jobs for the exact commit.
2. Check archive SHA-256, embedded commit, syntax, Node/FFmpeg version, package path and service-user permissions on each engine. Use separate candidate directories and preserve prior packages and configuration.
3. Run candidate tests independently of the service. Confirm test source is a separately authorized account; one connection only. Do not store credentials in commands, logs or repo.

## Gate 2 — capacity and recovery
1. Run a sustained loopback load on each actual engine, with three independent licensed synthetic scopes and 150 local HTTP readers. Measure CPU, memory, child processes, network and output progress. No live customer traffic for the load generator.
2. Repeat real-source startup and deliberate EOF tests with the test account, decode both audio and video, and evaluate startup delay, recovery gap and timestamp warnings. A failed provider response must remain visible in diagnostic counters. Do not infer visual playback from transport PCR alone.
3. Use separately authorized distinct sources for real simultaneous channel tests, respecting each source's limit.
4. Any unexpected viewer termination, worker failure, decoder error, unexplained timeline regression or resource exhaustion blocks promotion.

## Gate 3 — scoped production canary
- Confirm the trusted backend licensedSourceId UUID of the dedicated test source. It is not a customer code, username or arbitrary UUID. Verify it is not shared by production customers.
- The current remux scope admits only one reserved worker for that source scope; different channels on that same scope can be rejected while the worker is busy. Never enable it for a shared production account.
- Keep feature flags off by default. Set BLOFY_RELAY_REMUX_CANARY=1, BLOFY_RELAY_REMUX_CANARY_SCOPE to the verified dedicated scope, BLOFY_RELAY_TS_DISCONTINUITY=1, and BLOFY_RELAY_OUTPUT_CLOCK_PROBE=1 only on the intended candidate canary. Extended recovery is a separate flag, BLOFY_RELAY_EXTENDED_RECOVERY=1, affecting eligible feeds on that process; do not silently enable it for all customers during the scoped remux trial.
- Retain authenticated grants, original source quota, service sandbox, runtime lease, ingress holds and existing capacity settings. Do not alter customer codes, hostnames, subscriptions, channel IDs, or source credentials.
- Check active fanout viewers, direct clients/downloads, ingress drain and lease ownership before any service change. Never restart simply because active feed count is zero. Require an approved change window and a verified rollback procedure. No automatic promotion or dual source acquisition.
- Test the dedicated account on actual web, external player and Android devices. Confirm actual video/audio presentation and switching; check other customers remain on their original path. A scoped canary is not a general production rollout.

## Gate 4 — rollback and promotion
- Capture exact previous executable path, working directory, drop-in files, configuration and capacity before a change. Store backups privately on the engine. Avoid printing service environment or tokens.
- Roll back to those exact previous settings if the canary fails; verify service health and authorized playback, and confirm previous ingress/source release before another engine takes the lease.
- Validate both HostBrr and Linode independently before production promotion. Cross-engine failover and 150 real external viewers remain separate evidence requirements.
- Only promote after reviewing results; record commit, package checksum, measured limits and approval. No claim of unrestricted simultaneous different channels on a one-slot source.

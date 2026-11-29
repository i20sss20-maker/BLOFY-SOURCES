# BLOFY Control Center — QA phase 1

Local, operator-only, read-only dashboard. No production deployment, scheduled polling, new inbound firewall rules or server-side source media requests. The optional browser lab makes an explicit, operator-initiated HTTPS media request.

Requirements: Python 3.10+, OpenSSH client, existing trusted known_hosts entries for both engine IPs, existing authorized SSH key loaded in ssh-agent. Never disable host-key verification. On Windows PowerShell:

```powershell
python .\control-center\app.py --key "$env:USERPROFILE\.ssh\blofy_engine_v2"
```

Open http://127.0.0.1:8765 on the operator's own computer. Click the scan button. Batch-mode SSH will fail safely if the key requires a passphrase but is not loaded. Do not expose this local-only application via a tunnel or reverse proxy; it uses the operator's current root SSH trust for read-only queries. A future hosted edition needs a dedicated least-privilege service account and authenticated access.

The dashboard compares cumulative metrics only within the same process instance. Local transport counters do not establish decoded-video stability or source-to-screen latency. The collector reads no source URLs or subscription data and does not return relay bearer tokens.

## Browser lab
- Up to four local video files, or one operator-authorized HTTPS media session. Local M3U import accepts up to 500 absolute HTTPS links from a file no larger than 1 MiB; it does not fetch a playlist or automatically open any link.
- Direct media uses the browser's native codecs and HLS support; it is not the BLOFY relay or an Xtream login. HTTP sources, full account login, multiple network sessions and automatic retries are not enabled.
- A session stops after five minutes while the page is active; browser throttling can delay timers, so use Stop All before leaving a test. No permanent credential storage or server-side media proxy. Direct browser requests reveal the operator's IP to the source, and the browser/media stack may make multiple HTTP requests for one playback. Verify entitlement and available source capacity before playback.
- Measures playing event latency, waiting events, approximate non-progress time, user/player seeks and browser frame counters. Not a decoded-frame freeze detector, network reconnect counter, or source-to-screen latency measurement.

## Synthetic capacity lab
Install Node.js 22 and use a full QA checkout (including isolated-stream). Click the 150-viewer button to run the repository's two fixed mock-origin scenarios (one and sixteen distinct synthetic feeds). This is a local loopback integration test, not a real-provider load test, production benchmark or decoded playback test. The runner strips inherited provider credentials and does not accept arbitrary commands or arguments. Only one run at a time. The dashboard stays loopback-only.

## Official web player lab
Optional prerequisites: `python -m pip install playwright` and `python -m playwright install chromium`. Use the local dashboard's Web Lab button to open the fixed official BLOFY site in a separate temporary Chromium context. Enter only dedicated test subscription credentials in the official player itself; activation may bind a code to a device. The dashboard does not receive them. Login modes and source playback depend on the currently deployed site. Manual login, channel selection and logout are operator actions. Close other account sessions first and stop the lab after testing. It samples video element state, resolution, playback position and frame counters for up to five minutes after browser launch, not decoded-frame content, audio continuity or full network diagnostics. The worker has no persistent browser profile, does not log URLs or page content, and does not automate playback. This is a single browser context, not a guarantee of one upstream socket. Close the actual browser if the stop request fails. Do not run a real provider load test with this mode.

## Security, network and failover observations
The on-demand collector reports UFW status, Fail2Ban service state, effective global sshd settings, failed unit count, host-wide TCP counters and relay flags/hold/lease status. Missing values mean unknown, not safe. No firewall rules, private keys, bearer tokens or provider addresses are exported. This is not a complete security audit, provider capacity proof, current source ownership proof or database replication check. No promotion, service restarts or routing changes are exposed.

Windows: from the QA checkout run `python .\control-center\app.py` or the included `start-windows.ps1` using existing SSH trust. Do not weaken PowerShell execution policy or SSH verification to launch it.

Pending: validate on real operator workstation, inspect issuer quota metadata against provider-approved capacity, design an isolated lab with bounded test runs, secure credentials, source allowlisting, single-account concurrency enforcement, code/Xtream/M3U adapters, actual decoder evidence, and synthetic 150-viewer load tests. No failover or update actions are enabled. A real-source load test must be explicitly scoped to authorized capacity.

## Database and release center
The collector now queries only the known migration-candidate PostgreSQL containers (HostBrr port 15432, Linode port 15434) through local Unix sockets using the container's postgres OS user, a read-only session and bounded statement timeout. It returns replication state, recovery mode and WAL lag, not customer records. Missing or failed checks remain unavailable. This pair is not proven to serve production subscriptions; asynchronous replication is not a zero-loss guarantee. No promotion or write operation is provided. Engine bundle fingerprints cover the named runtime directory's top-level JavaScript and package files on disk; they do not attest loaded memory or authorize a deployment.

## Comparison lab
Choose Code, Xtream, M3U, same-channel multiple viewers or distinct authorized channels. First establish the selected playback manually on a dedicated test account (never exceed approved upstream concurrency). Keep source, quality and playback unchanged over a 60, 120 or 180 second measurement. The comparison panel opens no media connections; it computes host-wide counter differences between two explicit snapshots only when instance/version match. A scenario label is operator input, not verified routing metadata. Other customer traffic can affect results. Up to 20 runs remain in page memory and can be exported as JSON. Audio Center reports declared codecs and transport packets/errors, not decoded-audio continuity. Source Center is available only if the running engine exposes the separate anonymous source-group diagnostic fields (PR #221); missing data does not imply zero or unlimited quota.

## Local QA acceptance
Before relying on the dashboard, launch it on the operator workstation, check both SSH snapshots against the actual servers, and verify the official player lab with a dedicated authorized test account. The dashboard never changes production services. CI uses synthetic fixtures and mocked SSH collectors, not live accounts. Actual multi-account network playback inside the dashboard, an external LLM assistant, live updates and failover writes remain outside this QA release.


## PowerShell-only batch QA (no dashboard required)

From the checked-out QA repo on Windows:

```powershell
git pull --ff-only
python -m pip install -r .\control-center\requirements-batch.txt
python -m playwright install chromium
.\control-center\run-batch.ps1

```

The first launcher invocation creates a **disabled template** outside the repository at %LOCALAPPDATA%\BLOFY-Control\accounts.json (15 Code entries, two Xtream entries, one M3U entry). Fill dedicated test credentials, set selected entries to enabled: true, and do not commit, upload or share this plaintext file. Optional channel_id is a string of digits; the channel must already be visible in the first live catalog page, otherwise the account is reported as inconclusive. If omitted the official player's initial selection is tested. All enabled entries (up to 30) are processed sequentially, not concurrently.

```powershell
.\control-center\run-batch.ps1 -ConfirmTestAccounts -Seconds 60

```

If script execution is restricted, do not weaken policy. Run Python directly:

```powershell
python .\control-center\batch_check.py --accounts "$env:LOCALAPPDATA\BLOFY-Control\accounts.json" --confirm-test-accounts --seconds 60

```

For server-only diagnostics use python .\control-center\batch_check.py. For visible browser testing add --headed (or -Headed via launcher). The account runner uses the official player UI, normal login and logout, and a stable local test-device key. New dedicated codes can bind to this device; existing device-bound codes may be rejected. Never use customer accounts. The source host must be the approved official BLOFY HTTPS host; arbitrary external Xtream providers are not supported by this release. The official site's available login modes and browser codec support determine which tests work. No account is provisioned or unbound. Do not exceed licensed upstream concurrency, and close other sessions on these accounts first.

The runner measures picture evidence, approximate frame progress, waiting, backward position, media HTTP status counts and failures, plus read-only server snapshots before and during each case and at the end. First picture timing includes opening the live page. No external LLM is called; server diagnoses are rule-based and host-wide. No source-to-screen latency or decoded audio quality claim. Failed or uncertain login/logout stops further accounts where session state may be ambiguous; successful logout does not establish provider-side release, so the operator must verify available entitlement. Reports are saved locally under %LOCALAPPDATA%\BLOFY-Control\reports, contain only numbered cases and measurements, and never include input passwords/codes or media URLs. The account file itself is plaintext; keep it in your private Windows profile. SSH uses your existing trusted key and agent; scans may be unavailable if the key is locked. Offline CI does not prove the actual deployed site's account login or server access.

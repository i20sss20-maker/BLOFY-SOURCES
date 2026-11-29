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

Pending: validate on real operator workstation, inspect issuer quota metadata against provider-approved capacity, design an isolated lab with bounded test runs, secure credentials, source allowlisting, single-account concurrency enforcement, code/Xtream/M3U adapters, actual decoder evidence, and synthetic 150-viewer load tests. No failover or update actions are enabled. A real-source load test must be explicitly scoped to authorized capacity.

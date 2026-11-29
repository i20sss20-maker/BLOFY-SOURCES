# BLOFY Control Center — QA phase 1

Local, operator-only, read-only dashboard. No production deployment, scheduled polling, new inbound firewall rules or source media requests.

Requirements: Python 3.10+, OpenSSH client, existing trusted known_hosts entries for both engine IPs, existing authorized SSH key loaded in ssh-agent. Never disable host-key verification. On Windows PowerShell:

```powershell
python .\control-center\app.py --key "$env:USERPROFILE\.ssh\blofy_engine_v2"
```

Open http://127.0.0.1:8765 on the operator's own computer. Click the scan button. Batch-mode SSH will fail safely if the key requires a passphrase but is not loaded. Do not expose this local-only application via a tunnel or reverse proxy; it uses the operator's current root SSH trust for read-only queries. A future hosted edition needs a dedicated least-privilege service account and authenticated access.

The dashboard compares cumulative metrics only within the same process instance. Local transport counters do not establish decoded-video stability or source-to-screen latency. The collector reads no source URLs or subscription data and does not return relay bearer tokens.

Pending: validate on real operator workstation, inspect issuer quota metadata against provider-approved capacity, design an isolated lab with bounded test runs, secure credentials, source allowlisting, single-account concurrency enforcement, code/Xtream/M3U adapters, actual decoder evidence, and synthetic 150-viewer load tests. No failover or update actions are enabled. A real-source load test must be explicitly scoped to authorized capacity.

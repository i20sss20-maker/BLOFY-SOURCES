# V6 release candidate: gates and rollback (not executed)
Default V5.2 service and standard Dockerfile unchanged. SRT pilot image is
separate. Explicit environment configuration validates the binary path,
literal peer IPv4s, narrow UDP range, session count, latency and local HTTP
port. Operator ACL review flag is an acknowledgement, not evidence of
actual firewall enforcement. No addresses or secrets are assigned here.

## Before a pilot
- Record actual deployed commits and rollback image/config for both hosts and
  the activation service; keep customer host, IDs and credentials unchanged.
- Verify independently authorized quota, source account, durable ingress
  holds and all-path coverage. Do not manufacture provider release proof.
- Verify central epoch migration on a disposable database before approved
  maintenance. Never reset its sequence during rollback.
- Confirm real host IPs and actual peer-only UDP firewall rules (both hosts);
  run encrypted SRT test with synthetic media, not customer traffic.
- Validate existing HTTPS origin/edge pilot with one authorized test account.
  Only then consider enabling SRT pilot for the same restricted account.
- Verify local and native worker closure; stop acknowledgement is not proof
  of provider release. Automatic SRT-to-HTTPS fallback remains disabled
  until an independently trusted exact release proof adapter is integrated.
- Run sustained 150-viewer tests within actual provider quota and physical
  playback/track tests (Android, iOS web, TV, desktop).
- Test HostBrr-to-Linode and return with authoritative provider release,
  zero open holds, coverage and stable destination. No automatic scheduling
  is introduced in this candidate.

## Rollback
Stop pilot admission; drain and verify all affected source holds/actual
provider release before changing owner or restoring a previous route.
Restore known-good configuration and artifacts only after authorized central
owner is established. Disable V6 viewer pilot and SRT pilot flags; do not
reset customer codes, catalog IDs, database epoch sequence or force quota.
If ownership/release is ambiguous, hold admission rather than opening an
extra provider feed. Never treat local zero viewers as provider release.

# V6.4 recovery and failover
Based on V6.3 candidate 8e5170f, all CI jobs passed (46741932554).
The central production handoff coordinator already verifies fencing, coverage,
old owner stop, zero open holds, authoritative provider activeConnections=0,
approved source quota, fresh destination health and atomic commit. Do not
duplicate or bypass this logic. The new transport recovery layer limits
repeated failed SRT negotiation and can only fall back to HTTPS when a
trusted adapter proves exact native closure AND source admission release,
and the same authoritative owner epoch is still fresh. No proof adapter is
wired in production, so automatic fallback remains disabled. No retry after
a response has been returned or media has been delivered. The existing
HTTPS path stays default. This cooldown is process-wide and conservative;
further per-feed isolation and trusted proof integration are required.
No live flag, firewall, database or customer configuration changed.

# V6.3 SRT advanced transport — first candidate
Stacked on tested V6.2 (696ae05). Native encrypted SRT live-mode loopback
test, message size 1316 (7 MPEG-TS packets), 32-byte key, enforced encryption,
120 ms latency; verifies exact bytes and rejects wrong passphrase. Test data
are synthetic, not media decoder evidence. Profile estimates bounded initial
latency from RTT/jitter and rejects poor candidates; thresholds are engineering
defaults, not measured host performance. No runtime transport route yet.
Reference: https://ffmpeg.org/ffmpeg-protocols.html#srt
SRT is UDP-based and may need a restricted host-to-host firewall rule and
private peer authentication; passphrase alone is not a complete control-plane
identity scheme. Existing TLS owner checks, licensed holds and HTTPS path remain
unchanged. No new service purchased, ports opened, secret provisioned or
production deployment. Next: authenticated transport session binding, loss/jitter
tests, bounded process lifetime, and verified same-owner fallback.

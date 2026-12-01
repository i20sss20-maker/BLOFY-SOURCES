# V6.7 acceptance gates
Synthetic edge CI adds 150 concurrent authorized HTTP clients across six
distinct channels, checks exact delivered TS bytes and one origin request
per channel. This is not a sustained throughput test, provider quota test,
native SRT load test, or physical device playback proof. Six channels would
require six authorized distinct upstream feeds in production; never exceed
actual source quota. Final release requires sustained load at target bitrate,
real host SRT/HTTPS connectivity, verified owner handoff with authoritative
provider release, iOS/Android/TV playback, unchanged codes/catalog/host,
and reviewed rollback. No production deployment or external services.

## Sustained synthetic load increment
The short 150-client test passed with six origin requests and 19,740,000 exact
bytes (job 142995135858). New paced 30-second test: 150 viewers, six channels,
3.008 Mbps per channel, nominal aggregate viewer rate 451.2 Mbps; expected
1,692,000,000 delivered bytes. Verifies incremental SHA-256 for each client
without retaining full media, six origin requests, zero slow-viewer
disconnects and records producer scheduling delay and peak process RSS.
Results must be read from CI; loopback synthetic delivery is not real host
bandwidth, native SRT performance, provider capacity, or device playback.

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

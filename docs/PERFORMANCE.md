# Performance measurements — pi-deltachat

Measured: 2026-12-30T22:28:35.707Z
Host: 16 × AMD Ryzen 7 PRO 8700GE w/ Radeon 780M Graphics (Ubuntu 24.04.3 LTS, linux 6.8.0-90-generic, x64), 63381 MiB RAM
Runtime: Node v25.4.0, Pi 1.12.0, Delta Chat Core v2.73.0, relay `https://nine.testrun.org/new`
Configuration: named profiles (N=1, N=10), each own Pi RPC process, agent directory and workspace; model: no model configured (`/dc` commands are local and need no agent turn)

## Measured values

| Metric | N=1 | N=10 |
| --- | ---: | ---: |
| Profiles sampled | 1 | 10 |
| Concurrent startup to `/dc status` ready, wall clock (ms) | 494 | 886 |
| Startup per profile, mean / max (ms) | 494 / 494 | 866.5 / 882 |
| Idle RSS, Pi + Core total (MiB) | 133.4 | 1418.6 |
| Idle RSS per profile, mean (MiB) | 133.4 | 141.9 |
| Core child processes | 1 | 10 |
| Idle CPU over ~10 s window, all processes (%) | 0.4 | 3.1 |
| Idle CPU per profile, mean (%) | 0.4 | 0.31 |
| Graceful stop → restart to ready, wall clock (ms) | 505 | 918 |
| Restart per profile, mean / max (ms) | 505 / 505 | 889.4 / 914 |
| Disposable profile provisioning total (s) | 1.5 | 11.6 |

Sample sizes: one concurrent run per configuration; per-profile startup, idle RSS/CPU and restart samples are N per configuration. No repeated trials.

## Message latency

Live message latency was not sampled by `scripts/perf-measure.mjs`. See `docs/live-acceptance-result.json` for measured request/reply/conclusion latencies from the separate live acceptance run (different setup and timing; not directly comparable).

Reference metrics currently in that file (3 agents + phone stand-in, deterministic mock model, real relay): requestLatencyMs=3349, replyLatencyMs=5861, conclusionLatencyMs=8878, offlineReplyMs=6611 (total live acceptance 71.4 s). These are end-to-end protocol latencies including debounce (2 s), relay delivery and real Pi tool turns; they are not Core RPC timings.

## Methodology

- `scripts/perf-measure.mjs` uses a temporary root under `/tmp` (removed unless `--keep`) and provisions disposable accounts on the real relay.
- Provisioning: each profile is initialized through the real extension `/dc init <relay>` in Pi RPC mode with an isolated `--agent-dir`, workspace, `--no-extensions`, `--no-mcp`, and `-e <repo>`. Provisioning processes are stopped before measurements.
- Startup: N Pi RPC processes are spawned concurrently. Per-profile time is spawn → `/dc status` output containing `profile: <name> (ready)`; wall clock is first spawn → last profile ready.
- Idle: after all profiles are ready, wait 10 s; read VmRSS from `/proc/<pid>/status` for each Pi process and its Core child; count Core children from per-profile `core.pid` files and cross-check against `/proc/<pid>/environ` `DC_ACCOUNTS_PATH` under the temp root; sample utime+stime from `/proc/<pid>/stat` over ~10 s (CLK_TCK=100) for aggregate and per-profile idle CPU percent.
- Restart: gracefully stop all profiles (close RPC stdin, wait for Pi and Core to exit), then restart all N concurrently and measure spawn → `/dc status` ready. This includes initial Core startup and the startup reconcile scan.
- All processes and the temporary directory are cleaned up at the end unless `--keep`.

## Limitations

- Single host: shared CPU, disk and page cache; not multi-host or fleet-wide. Values include Node/Pi startup baseline, not Delta Chat Core alone.
- Disposable test-relay profiles have no paired contacts, groups, or message history, so reconciliation scans a nearly empty profile; populated profiles may scan more.
- One run per configuration and no repeated trials or confidence intervals; idle CPU is quantized by the kernel tick resolution.
- No model is configured and no agent turns or messages are generated; live message latency is only the separate reference in `docs/live-acceptance-result.json`.
- Disposable accounts remain on the relay after the run (test relay); the local temp root is deleted unless `--keep`.
- **No performance improvement over agent-comms is claimed.** This document reports measured pi-deltachat values on this host only; no agent-comms benchmark or comparison was run.

# Noisy neighbour: one tenant's upload burst vs another tenant's small file

Local Compose stack (1 api, 1 worker with 2 ingestion slots, Postgres 17, Redis 7.4), k6 1.4.0,
2026-11-25. Tenant B uploads a 10-row courier_a file, waits until it is parsed, pauses 3 s, repeats
for 120 s. In the contention run, tenant A uploads 48 files of 10,000 rows (480k rows) at the start.
`load/run-noisy-neighbour.sh` reproduces it (`A_FILES=48 A_ROWS=10000 DURATION=120s`).

Time from B's upload to its file being parsed:

| | Baseline (B alone) | Burst, FIFO queue | Burst, priority by backlog |
|---|---|---|---|
| median | 239–244 ms | 238 ms | 639 ms |
| p95 | 252–272 ms | 26.6 s | 8.7 s |
| max | 349–391 ms | **75.4 s** | **10.4 s** |
| B files done in 120 s | 37–38 | 14 | 26 |

- **FIFO:** the ingestion queue served files in arrival order across tenants, so B's file waited for
  everything A had queued.
- **Priority by backlog:** each file's queue priority is the number of files its tenant already has
  queued, so B's single file goes ahead of A's backlog. The median rose because B now completes
  more files during the burst (26 vs 14) instead of a few very slow ones.
- **What is left (~10 s):** both worker slots are busy with A's 10k-row files, so B waits for a free
  slot, and A's 480k rows keep the database busy in matching. Removing it would take more worker
  slots or per-tenant slots, not queue order.
- A smaller burst (12 × 10k rows) drained in about 8 s: max 8.6 s, everything else unaffected.

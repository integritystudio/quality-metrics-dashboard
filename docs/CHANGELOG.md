# Quality Metrics Dashboard — Changelog

## Version History

| Version | Date | Summary |
|---------|------|---------|
| [v3.0.14](changelog/3.0.14/CHANGELOG.md) | 2026-11-22 | 1 completed (DASH-TEST-CLOSE-TO-DIGITS-SUPPORT) |
| [v3.0.13](changelog/3.0.13/CHANGELOG.md) | 2026-11-21 | 11 completed (DASH-JUDGE-CONTEXT-OLDEST-TOOL-RESULTS, DASH-UNDICI-OVERRIDE-MAJOR, DASH-TEST-QUALITY-AUDIT-JUDGE-SUITE, DASH-PERMISSION-LITERALS-FOUR-COPIES, DASH-API-ROUTER-SCAFFOLDING, DASH-WORKFLOW-GRAPH-REPEATS, DASH-DATA-TABLE-AND-STAT-TILE, DASH-JUDGE-CLIENT-OWN-HTTP1-FETCH, DASH-POPULATE-STAGE-WRAPPERS, DASH-JUDGE-RECORD-TWO-BUILDERS, DASH-USE-TRACE-OWN-FETCH) |
| [v3.0.12](changelog/3.0.12/CHANGELOG.md) | 2026-10-12 | KV bulk endpoint fixes (204 handling, SDK retry policy, transport tests). Workflow graph zero-position fix. Test infrastructure consolidations: parity-test coverage, worker CI inclusion, parent rebuild flake resilience, fixture deduplication (15 items). |
| [v3.0.11](changelog/3.0.11/CHANGELOG.md) | 2026-10-09 | Sync-to-kv refactors: single evaluations read per org, optional change-hash basis for dashboard keys, KV write via REST API (no wrangler), and per-concern split of the 430-line `computeOrgEntries`. Judge backfill documented and excluded from evidence; dev Worker secrets path added (10 items). |
| [v3.0.10](changelog/3.0.10/CHANGELOG.md) | 2026-10-08 | Session detail built once for the API and KV sync; agent step scoring aligned; sync-to-kv and its tests de-duplicated; judge failure classes see a thrown object's JSON |
| [v3.0.9](changelog/3.0.9/CHANGELOG.md) | 2026-10-05 | Backlog migration: the 29 items closed since v3.0.8 |
| [v3.0.8](changelog/3.0.8/CHANGELOG.md) | 2026-08-28 | `noUncheckedIndexedAccess` parity for `tsconfig.scripts.json`; scripts type-safety rules promoted to error (SCRIPTS-TSCONFIG-NUIA) |
| [v3.0.7](changelog/3.0.7/CHANGELOG.md) | 2026-08-17 | KV sync bigint serialization (SYNC-KV-BIGINT) and a derive lint cleanup (DERIVE-EVAL-LINT-STRINGIFY) |
| [v3.0.6](changelog/3.0.6/CHANGELOG.md) | 2026-07-13 | Backlog Clearance: Library optimizations, type safety, worker API validation, auth consolidation, workflow filters, degradation signals, admin mutations, test fixtures (28 items) |
| [v3.0.5](changelog/3.0.5/CHANGELOG.md) | 2026-03-26 | Code Review Follow-ups: Workflow visualization completion, worker API validation hardening, type safety fixes, E2E testing (40+ items) |
| [v3.0.4](changelog/3.0.4/CHANGELOG.md) | 2026-03-20 | Auth Hardening: Remove PII, consolidate types (AUTH-5, AUTH-10–11, AUTH-14, G5-WG4, G5-WG10, G5-L1–L2) |
| [v3.0.3](changelog/3.0.3/CHANGELOG.md) | 2026-03-16 | Follow-up Backlog: Regex polish, error logging (L4–L6) |
| [v3.0.2](changelog/3.0.2/CHANGELOG.md) | 2026-03-11 | Backlog Clearance: API UX, React strict-mode, security (L1–L3) |
| [v3.0.1](changelog/3.0.1/CHANGELOG.md) | 2026-03-06 | Backfill pre-filter fix (H1) + toxic-border test stabilization (M1) |
| [v2.30](changelog/2.30/CHANGELOG.md) | 2026-03-01 | Final Review Follow-ups (FR1–FR8) |
| [v2.29](changelog/2.29/CHANGELOG.md) | 2026-03-01 | DRY Backlog Completion (H1–L6) |
| [v2.28](changelog/2.28/CHANGELOG.md) | 2026-02-28 | Theme CSS DRY Completion |
| [v2.27](changelog/2.27/CHANGELOG.md) | 2026-02-27 | Cross-session Agent Stats |
| [v2.8](changelog/2.8/CHANGELOG.md) | 2026-02-27 | Agent-stats pipeline: backlog resolution, iterative code-review hardening, and `/agents` page |

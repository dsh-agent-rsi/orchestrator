# Changelog

## 0.1.0 - 2026-12-22

### Added
- Initial release of `@dsh-agent-rsi/orchestrator` speaking strictly JSON v1 to `dsh-replay`, `dsh-eval`, and `dsh-reader`.
- Declarative `version: 1` campaign config validation with deterministic SHA-256 `configHash`.
- Multi-agent target discovery (`discover`) joining `inspect --tree` with `record` `subagentCheckpoints`.
- Atomic filesystem archive (`state.json`, `events.jsonl`, per-candidate artifacts, per-round proposer logs, `summary.md`) with `--resume` support.
- Strict null-preserving Pareto frontier, admission gates (`pass`, `improve_or_maintain`, `pareto_non_dominated`), budget caps, and parent selection policies (`best`, `pareto`, `latest_admitted`, `explore_ucb`).
- CLI actions: `validate`, `discover`, `run`, `status`, `report`, and `--json`.

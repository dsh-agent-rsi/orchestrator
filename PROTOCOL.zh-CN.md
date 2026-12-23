# Orchestrator CLI · JSON v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

通过标准输入向 `dsh-orchestrator --json`（或 `dsh-rsi-orchestrator --json`）传入单个 UTF-8 JSON 对象，或使用子命令参数。成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/orchestrator"` 与 `action`。失败时退出码为 `1`，标准输出打印 `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`。

## 子命令

| action | 参数 / 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | 校验活动配置并返回确定性 `configHash`（不包含 `budget`，便于 `--resume` 时扩充预算） |
| `discover` | `--id <ID>`（可配 `--project <NAME>`）、`--record <FILE>` 或 `--project <NAME>`（批量模式；单目标模式可选 `--store <DIR>`，通用可选 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`、`--replay-timeout-ms N`） | 单目标模式调用 `dsh-replay inspect --tree` 并关联 `subagentCheckpoints`；批量模式（仅传 `--project`）通过 JSON v1 调用 `dsh-replay list --project`，隔离单条会话检查失败、按会话哈希大小写不敏感去重任务 ID，并输出 `recommendedTasks[]`（补全 `spec` 后即可运行） |
| `run` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 执行静态候选与多轮 proposer 循环，落盘 Archive 与 Reader 报告（变体自动继承 `parentId`/`seedVariant`；Reader 渲染失败仅记录 `reportError` 而不覆写准入结果） |
| `status` | `--archive <DIR>` | 读取 `state.json` 返回进度、前沿与候选列表 |
| `report` | `--archive <DIR>`（可选 `--out <FILE>`） | 根据 Archive 状态重新生成 `summary.md` |

## 活动配置格式（`version: 1`）

拒绝任何未知键。

- `version`：必须为 `1`
- `campaign`：匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` 的标识
- `project`：可选项目标识，匹配 `/^[a-z0-9][a-z0-9._-]{0,31}$/`（不能以 `.` 结尾或使用 Windows 保留设备名；启用时需配合 `dsh-replay >= 0.2.1`；未配置时省略以保持历史 `configHash` 与 `--resume` 兼容）
- `tasks`：非空数组，每项为 `{ id, sessionId, at | turn, spec, store?, maxSteps?, maxTreeSteps?, account?, targetMode?: "root" | "subagent" }`
- `repeats`：整数 `1..20`（默认 `1`）
- `seedVariant`：可选基线变体（`inject | prompt | system | patch | provider | model | reasoningEffort | maxSteps | maxTreeSteps | account`）
- `candidates`：可选静态候选列表 `[{ name, hypothesis?, parentId?, variant }]`
- `proposer`：可选 `{ command, timeoutMs?, env?, config?, maxProposalsPerRound? }`
- `selectionPolicy`：`"best" | "pareto" | "latest_admitted" | "explore_ucb"`（默认 `"pareto"`）
- `baselineMode`：`"seed" | "parent"`（默认 `"seed"`）
- `admission`：`{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, maxTreeSteps?, maxTreeOutputTokens? }`
- `aggregateConfig`：可选文件路径或内联 `dsh-eval aggregate` 配置对象
- `reports`：`{ enabled?: boolean, formats?: ("html" | "md")[] }`（默认 `{ enabled: true, formats: ["html", "md"] }`）
- `budget`：`{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors? }`

## 外部 Proposer 协议

- **Stdin**：`{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history }`
- **Stdout**：`{ proposals: [{ name, hypothesis?, variant }], stop?: boolean, reason?: string }`
- 候选名不能为 `"baseline"`；`prompt` 与 `inject` 互斥。

## Archive 目录结构

```text
<archive>/
  state.json
  events.jsonl
  summary.md
  wt/
    <hash>/
  candidates/<id>/
    candidate.json
    eval-aggregate.json
    tasks/<taskId>/
      replay-compare.json
      eval-compare.json
    reports/
      aggregate.html
      aggregate.md
  rounds/<round>/
    proposer-input.json
    proposer-output.json
```

`<hash>` 为 `sha256(JSON.stringify([candidateId, taskId])).slice(0, 12)`；每个 arm 的 checkout 路径记录在 `tasks/<taskId>/replay-compare.json` 中。

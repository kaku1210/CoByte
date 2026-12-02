# Night Guard & Morning Digest (`official.night-guard`)

Independent CoByte plugin providing timezone-aware quiet-hours notification gating, urgent breakthrough rules, and idempotent Morning Digest cards rendered with the frozen 12-primitive declarative `JsonNode` protocol.

- **Plugin ID**: `official.night-guard`
- **Default state**: Disabled (`defaultEnabled: false`)
- **Zero telemetry / zero plaintext secrets / zero hardcoded external network calls**
- **Storage**: Bounded plugin KV (`storage: "kv"`) or isolated plugin directory SQLite KV (`<pluginsDataDir>/official.night-guard/night-guard-kv.sqlite`)

## `plugins.yml` Configuration Example

```yaml
schemaVersion: 1
plugins:
  official.night-guard:
    enabled: true
    config:
      quietHours:
        enabled: true
        start: "23:00"
        end: "08:00"
        timezone: "Asia/Shanghai"
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6]
      breakthrough:
        allowCriticalErrors: true
        breakthroughErrorLevel: "critical"
        allowHighRiskApprovals: true
        keywordWhitelist:
          - "URGENT"
          - "SEV1"
          - "P0"
          - "SECURITY"
        projectWhitelist: []
      digest:
        autoEmitOnQuietEnd: true
        includeEmptyDigest: false
        maxItemsPerSection: 10
        maxArtifactHighlights: 8
        channels:
          - "surface:notify"
          - "surface:push"
          - "bot:builtin.channel-feishu"
      retention:
        maxQueuedEvents: 500
        maxDigestHistory: 30
```

> Only logical CoByte channel identifiers (`surface:notify`, `surface:push`, `bot:<channelPluginId>`) are permitted in `digest.channels`. Raw URLs and plaintext secrets are rejected during schema validation.

## RPC Capabilities (`plugins.official.night-guard.<method>`)

| Method              | Scope                   | Purpose                                                                                                                            |
| ------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `status`            | `orchestration:read`    | Returns enabled state, evaluated quiet window, queued counts, pending approvals, latest digest metadata, and config diagnostics.   |
| `getPanel`          | `orchestration:read`    | Returns the validated 12-primitive `JsonNode` panel tree for Control Center / Right Dock.                                          |
| `ingestEvent`       | `orchestration:operate` | Classifies an incoming event against quiet hours and breakthrough rules; folds routine events or routes urgent alerts immediately. |
| `digestNow`         | `orchestration:operate` | Aggregates queued overnight events into an idempotent Morning Digest card and routes it to enabled channels.                       |
| `acknowledgeDigest` | `orchestration:operate` | Marks a Morning Digest as acknowledged and updates its declarative card badge.                                                     |
| `getDigestHistory`  | `orchestration:read`    | Lists persisted Morning Digest snapshots (bounded by `retention.maxDigestHistory`).                                                |
| `toggleQuietNow`    | `orchestration:operate` | Sets or clears a manual quiet-mode override (with optional expiry `untilMs`).                                                      |
| `reloadConfig`      | `orchestration:operate` | Validates and hot-reloads config atomically, keeping the previous valid config on error.                                           |
| `resolveApproval`   | `orchestration:operate` | Marks a queued approval event as resolved so digest counts stay accurate.                                                          |

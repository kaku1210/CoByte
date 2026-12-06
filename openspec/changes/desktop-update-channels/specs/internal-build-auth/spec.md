# Internal 包鉴权规格

## Scope

本规格覆盖 Internal 包从设备登记到下载鉴权的全链路，确保未授权设备不可见、不可下载，且鉴权失败不回落到公开包。

## Definitions

| Term                | Definition                                                                       |
| ------------------- | -------------------------------------------------------------------------------- |
| Device Registration | 用户在一台设备上为 Internal 授权建立的登记记录，含最少非对称标识或高熵令牌。     |
| Device Token        | 可安全缓存的授权标识；仅存放在 `safeStorage` 或等效加密存储。                    |
| Protected Feed      | 对 Internal 包可见的 feed / proxy / manifest 路径；访问需带设备级鉴权信息。      |
| Public Fallback     | 不适用于 Internal 失败场景；`stable` / `beta` / `nightly` 必须显式选择才能访问。 |

## Requirements

1. 客户端在 Internal 模式下请求 feed 前读取 `safeStorage` 中的设备令牌；缺失或失效时停止并提示重新登记。
2. Internal feed / proxy / manifest 路由只接受设备令牌或短有效期 JWT；拒绝时返回 `401` / `403` 并记录审计事件。
3. Internal 包响应不得暴露公开 release 直链；只通过受保护下载代理提供字节流。
4. 设备令牌在跨域重定向、`Location`、`Set-Cookie` 或日志中不得明文泄露。
5. 下载代理校验 `GET` / `HEAD` / `Range`，校验 manifest 中哈希与 channel，校验失败直接中断并告警。
6. Internal 包体在代理层执行最小可见性：无目录列举、无公开索引、无 fallback。

## Acceptance Criteria

- 未登记设备访问 Internal feed 返回 `401` 或等效拒绝，无包体泄漏。
- 同一设备令牌失效后重新登记可恢复访问。
- 日志含审计字段，但不含明文设备令牌、密码或私钥。

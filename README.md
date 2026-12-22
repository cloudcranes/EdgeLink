# EdgeLink

本地面板，把「Lucky 反向代理」和「阿里云 ESA 加速」配好，实现域名免端口访问。

## 它做什么

把内网服务（如 `192.168.1.5:8080`）通过 Lucky 反代，对外暴露成 `https://app.nas.example.top`；再通过阿里云 ESA 给该域名加 CDN 加速，最终用户走 `https://app.cdn.example.top` 访问，无需记忆端口、不暴露内网 IP。

## 数据流

```
浏览器 → https://app.cdn.example.top
        → ESA 边缘节点（CNAME 解析）
        → 回源 follow：https:8443 TLS / http:8000 明文
        → Lucky 网关（按 Host 路由子规则）
        → 192.168.1.5:8080 内网服务
```

- **加速域名**：`*.cdn.example.top` 在阿里云 DNS 配 CNAME → ESA 节点（`*.cdn.example.top.a1.inittt.com`）
- **回源域名**：`*.nas.example.top` 由 Lucky DDNS 自动写 AAAA 到本机公网 IPv6
- **回源**：ESA 规则 `follow`——https 走 Lucky 8443（TLS），http 走 8000（明文）

## 功能

- **概览**：系统健康度（应用就绪率 / Lucky / ESA / 证书 / CDN 可达）+ 性能趋势折线图（1h/24h/7d）+ ESA CNAME 自愈诊断（一键修复）
- **应用管理**：2×4 应用卡（按分组分区、可折叠、多选批量操作）+ 侧边抽屉详情；外网域名 ↔ 内网服务映射；自定义域名与路径前缀（门控）；模板预设与单应用导入 / 导出；单应用重试 / 菜单 / 故障诊断（7 步只读诊断 + 确认修复）；连通自检；现存规则面板（手动 Lucky 子规则 + ESA 加速域名）
- **部署**：同步前可先预演差异（`POST /api/deploy/plan`），确认后按 `planHash` 批量执行（`POST /api/deploy`）；每次部署自动保存「部署前自动备份」快照，可开启部署后健康验证门禁与失败自动回滚，并支持 `POST /api/deploy/rollback` 手动一键回滚此次部署
- **DDNS**：Lucky 任务管理（白名单 ipv6/esa）+ 单条记录删除（dryRun 预览）
- **设置**：Lucky（OpenToken / 账号密码 / 安全入口）、ESA（AccessKey / 站点）、回源网关（监听 / 端口 / 回源协议 / TLS / 超时）、面板访问口令、分权 API Token、通知渠道、证书告警阈值、定时巡检、快照与一致性巡检、审计外送（Webhook / Syslog）、备份与恢复
- **可观测**：操作历史（oplog）、应用可用率历史（24h/7d）、Prometheus 指标、告警列表与确认
- **日志**：服务端 + 客户端执行日志

## PWA / 主屏安装

面板内置 `manifest.webmanifest`、本地图标与原生 Service Worker（`/sw.js`），可安装到手机或桌面主屏并离线打开应用壳。

- **HTTPS（推荐）**：通过 Lucky 反向代理域名以 HTTPS 访问时，浏览器视为安全上下文，主屏安装提示与 Service Worker 离线应用壳缓存均可用；应用壳静态资源（HTML / CSS / JS / 图标）会被预缓存，断网时仍可打开界面。
- **局域网明文 HTTP**：直接访问 `http://IP:8787` 属于非安全上下文，Service Worker 与安装提示不可用（浏览器不会注册 `/sw.js`）；iOS Safari 的「添加到主屏幕」在 HTTP 下部分生效，但无离线缓存。
- **缓存范围**：`/api` 与 `/api/*`（含 SSE 日志流 `text/event-stream`）一律不缓存，所有接口数据始终实时请求。

## 环境要求

- Node.js >= 22（推荐 24 LTS；Docker 镜像基于 node:22-alpine，CI 测试 Node 22/24）
- Lucky 后台（v2.27+ 或 v3）
- 阿里云 ESA 站点（已备案域名 + ESA 接入完成）
- 加速域名所在的权威 DNS 在阿里云 DNS（alidns）——「开通 ESA」自动写 CNAME 依赖它

## 启动

```bash
npm install
npm start
```

默认地址：<http://127.0.0.1:8787>，监听 `0.0.0.0`。

⚠️ **面板无登录鉴权**：默认开放，限可信网络使用。建议在「设置 → 面板访问」生成访问口令。凭据存于 `config.json`（已 `.gitignore`），API 返回时密码 / AccessKey / OpenToken 以 `********` 掩码。

## Lucky / ESA 凭据

- **Lucky**：优先 OpenToken（后台「设置 - 安全」生成，请求头 `OpenToken: <token>`），无则账号密码
- **ESA**：AccessKey（建议 `AliyunESAFullAccess`），首次进入面板后选站点
- **alidns**：用于「开通 ESA」自动写 CNAME，优先从 Lucky DDNS 任务（`alidns` provider）取 ID/Secret，回退到 ESA AccessKey

## 指标（Prometheus）

提供两个只读端点（所需最低作用域为 `metrics`；`metrics` 专用令牌仅可访问这两条路由，`read` / `ops` / `admin` 令牌与面板口令仍兼容访问）：

- `GET /api/metrics`：JSON 指标（`{ ok, generatedAt, metrics }`）
- `GET /api/metrics/prometheus`：Prometheus 文本格式（`text/plain; version=0.0.4`）

采集结果缓存在配置目录的 `metrics-cache.json`（TTL 60 秒，原子写），无样本的指标不输出样本行。指标族与标签：

- 应用健康：`edgelink_app_up{app,prefix}`、`edgelink_probe_latency_ms{app}`
- 应用可用率：`edgelink_app_uptime_ratio_24h{app}`（最近 24 小时可用率 0–1，仅输出有样本的应用）
- 证书：`edgelink_cert_days_left{kind,domain}`、`edgelink_cert_expiry_timestamp{kind,domain}`（到期 Unix 秒，只读本地证书缓存不触发外部请求）
- 告警：`edgelink_alerts_active{level,kind}`（当前活跃告警数）
- 巡检：`edgelink_audit_issues{level}`
- 调度器：`edgelink_scheduler_last_run_timestamp{task}`、`edgelink_scheduler_last_status{task,status}`（task 含 health/audit/cert/backup；status 含 ok/error/skipped/partial/failed/unknown）
- 部署：`edgelink_deploy_total{status}`（counter，status 仅 ok/partial/failed/unknown）与最近成功部署时间 `edgelink_last_deploy_success_timestamp`
- 健康检查时间：`edgelink_health_last_check_timestamp`
- 构建信息：`edgelink_build_info{version}`（值恒为 1）

默认开启，可在 `config.json` 中关闭：

```json
{ "metrics": { "enabled": false } }
```

关闭后两条路由返回 404。Prometheus 抓取示例（启用口令或分权 Token 时必须携带凭据）：

```yaml
scrape_configs:
  - job_name: edgelink
    metrics_path: /api/metrics/prometheus
    static_configs:
      - targets: ['127.0.0.1:8787']
    # 面板启用访问口令或 API Token 时必须携带凭据，建议创建 metrics 作用域只读令牌
    # authorization:
    #   type: Bearer
    #   credentials: '<metrics-token>'
```

使用 `metrics` 作用域只读令牌抓取（该令牌访问其它 API 均返回 403）：

```bash
# 1) 创建仅可抓取指标的令牌（管理端点，需 admin 或未启用口令时直接调用）
curl -sS -X POST http://127.0.0.1:8787/api/panel/tokens \
  -H 'Content-Type: application/json' \
  -d '{"label":"prometheus","scopes":["metrics"]}'
# 2) 携带返回的 token 抓取
curl -sS -H 'Authorization: Bearer <metrics-token>' http://127.0.0.1:8787/api/metrics/prometheus
```

## 分权 API Token

设置页「API Token」卡片可创建、查看与吊销分权令牌（`config.panel.tokens` 仅存 `hash` / `salt`，明文只在创建时返回一次）：

- **作用域**：`read`（只读查询）⊂ `ops`（运维写：部署、重试、修复、模板/导入、DDNS 写入等）⊂ `admin`（管理：配置导出/导入、Token 管理、快照恢复、删除应用、修改应用 prefix 等）。`metrics` 为独立只读作用域，仅可访问 `GET /api/metrics` 与 `GET /api/metrics/prometheus`（`read` / `ops` / `admin` 也可访问指标）。未登记路由默认要求 `admin`，作用域表见 `middleware/scopes.js`。`POST /api/lucky/ddns/nas-task` 与 `POST /api/lucky/ddns/txt` 会写入 Lucky/公网 DNS，要求 `ops` 且根域限定为配置的 `esa.rootDomain`。
- **应用范围与限流**：创建时可指定 `appIds`（字符串数组，须为当前已存在应用；省略或空数组表示全部应用）与 `rateLimitPerMin`（0–600 的整数，0 表示不限流，默认 0）。受限令牌（`appIds` 非空）只能读写授权范围内的应用：单应用写操作、批量写操作、自检/修复、ESA 加速域名与解析记录、Lucky 代理开关等会校验目标应用，越权返回 403；批量操作任一应用越权则整批拒绝且不写入。受限令牌执行 `POST /api/deploy` 与 `POST /api/deploy/plan` 时必须显式提供非空 `appIds` 且全部已授权，缺省/空数组（全量部署）返回 403「受限令牌须显式指定 appIds 且不得全量部署」；`POST /api/deploy/rollback` 为整包回滚操作，受限令牌一律返回 403。`rateLimitPerMin > 0` 时按 60 秒滑动窗口逐令牌限流，超限返回 429、`Retry-After`（秒）与中文错误，且不影响面板访问口令路径。
- **使用**：`Authorization: Bearer <token>`；也兼容 `X-Panel-Token: <token>`（该头优先级更高）。权限不足返回 403 `{ "ok": false, "error": "权限不足" }`。
- **有效期与使用记录**：创建时可选 `expiresInDays`（1–3650）；吊销后立即失效。使用记录写入配置目录的 `token-usage.json`，结构为 `{ "<id>": { "lastUsedAt", "lastIp", "count", "lastPath" } }`（`lastPath` 不含查询串，`lastIp` 沿用可信来源 IP 逻辑、默认不信任 `X-Forwarded-For`）；兼容旧版仅保存 ISO 时间字符串的条目（按 `{ "lastUsedAt": 旧值 }` 读取）。同一路径/IP 的文件写入按 60 秒节流，路径或 IP 变化时立即落盘；`GET /api/panel/tokens` 返回各令牌的 `appIds`、`rateLimitPerMin`、`lastUsedAt` 与 `usage`。
- **管理端点**（admin）：`GET /api/panel/tokens`、`POST /api/panel/tokens`、`DELETE /api/panel/tokens/:id`。
- **提权防护**：`ops` 令牌可保存普通配置与新增应用，但不能通过配置保存或 `POST /api/deploy` 的 `config` 修改面板访问口令、Token 表、删除应用或修改既有应用 prefix（403）；这些操作仅 `admin` 或专用管理端点可做。
- `/api/health` 始终免鉴权；未设置面板访问口令且没有任何有效 Token 时保持开放（向后兼容）。仅当存在面板访问口令，或至少一条未吊销、未过期且 `hash`/`salt` 完整的 Token 时才强制认证（只剩已吊销/过期记录时按未配置处理，避免锁死）。

## 审计外送与鉴权失败审计

- **配置**：`config.audit`（整块变更仅 `admin` 可保存）——`enabled`（默认 `false`）、`allowPrivateTargets`（默认 `false`）、`sink.type`（`webhook` / `syslog`）、Webhook `url` 与 `hmacSecret`、Syslog `host` / `port`（1–65535，默认 514）/ `protocol`（`udp` / `tcp`）。`GET /api/config` 返回时 `sink.hmacSecret` 以 `********` 掩码；仅同类型且同目标（Webhook URL / Syslog host+port+protocol）未变化时按掩码复用旧值，目标变更绝不复用旧密钥。
- **队列与外送**：`lib/audit.js` 使用上限 500 的有界异步队列，满时丢弃最旧事件并累计 `dropped`；`emitAuditEvent` 同步入队、非阻塞，未启用或目标不完整时静默丢弃（不计错误）。Webhook 以 `POST` 发送 JSON `{ time, level, action, status, actor: { ip, via, label }, summary }`，附带 `X-Edgelink-Timestamp` 与 `X-Edgelink-Signature: sha256=HMAC-SHA256(secret, timestamp + "." + body)`；Syslog 发送 RFC5424 风格消息（`<PRI>1 <time> <host> edgelink <pid> <msgid> - <JSON>`，支持 UDP/TCP）。单次失败最多重试 1 次后丢弃并写服务端日志（不打印密钥、原始请求头或完整 URL）；Webhook 超时 5 秒、Syslog 超时 3 秒。目标校验复用通知模块的 SSRF 安全解析（字面量与 DNS 解析出的本机/内网/保留地址默认拒绝），仅显式 `allowPrivateTargets: true` 才允许内网目标。
- **事件来源**：操作历史 `appendOperation` 写盘成功后外送审计事件（`ok/partial/failed` 映射 `info/warn/error`，仅携带白名单字段与摘要，不含 steps/detail 原文）；鉴权 401/403 调用 `recordAuthFailure` 写入配置目录的 `auth-failures.jsonl`（仅字段 `time` / `ip` / `method` / `path` / `reason`，`path` 去除查询串，不记录 Token/口令/原始请求头；单文件 2MB 轮转并保留 `.1`–`.3` 三份，可用 `AUTH_FAILURES_MAX_BYTES` 调整阈值）并外送 `auth_failed` / `forbidden`（`level: warn`）审计事件。
- **路由与作用域**：
  - `GET /api/audit/failures`（`read`）：查询最近鉴权失败记录，`limit` 默认 50、上限 200（非法/越界按默认或上限收敛），返回 `{ ok: true, failures: [...], total }`，最新在前，仅白名单字段。
  - `POST /api/audit/test`（`ops`）：按已保存配置立即投递一条 `action: "audit_test"` 测试事件（绕过 `enabled` 开关，不写配置）；未配置目标返回 400 中文错误，成功返回 `{ ok: true, message, results: [{ sink, ok, attempts }] }`，投递失败返回 502。`admin` 可附带 `{ config }` 或 `{ audit }` 候选配置测试未保存目标；`ops` 的候选审计配置一律被忽略。

## 备份与恢复

- **导出**：`GET /api/backup/export`（admin），下载附件 `edgelink-backup-<ts>.json`，包含 `config`、快照、健康历史与操作历史。加 `?encrypt=1` 时需请求头 `X-Backup-Passphrase`，使用 scrypt + aes-256-gcm 加密为信封格式。
- **导入**：`POST /api/backup/import`（admin），请求体 `{ bundle, passphrase?, dryRun?, confirm?, redeploy? }`（也可直接提交 bundle）。请求体上限 80MB（覆盖 50MB 明文 bundle 与加密信封 base64 膨胀），且在鉴权通过后才解析大体积 JSON。`dryRun: true` 只返回差异摘要不写盘；`confirm: true` 才落盘，写入前自动生成 `data/backups/pre-restore-<ts>.json`（保留最近 10 份）。
- 恢复会保留当前面板访问口令与当前 Token 表（bundle 中的 Token 一律不导入，防止旧备份回滚或复活已吊销凭据），不删除 bundle 之外的历史快照；操作历史会先清理现有 `operations.jsonl` 及轮转文件再按 bundle 写回。`redeploy: true` 在恢复后重新同步 Lucky / ESA（失败时返回 500 并说明已恢复的备份名）。

### 定时自动备份与保留策略

- **调度**：`scheduler.backupIntervalSec` 控制自动备份间隔（秒），默认 `86400`，允许 `0` 或 `300~2592000`；`0` 表示关闭自动备份任务（不创建定时器），但手动触发仍可用。`PATCH /api/scheduler/config` 对 `1~299` 或超过上限的值返回 400；`EDGELINK_SCHEDULER=0` 时调度器整体不启动，手动执行不受影响。
- **配置**：`config.backup`：
  - `keepCopies`：自动备份保留份数，默认 `7`（范围 `1~50`）。
  - `encrypt`：默认 `false`；启用后使用现有 scrypt + aes-256-gcm 信封加密，**口令只从环境变量 `EDGELINK_BACKUP_PASSPHRASE` 读取**，不写入 `config.json`、备份文件、日志、响应或 oplog。`encrypt=true` 且环境变量缺失/为空时任务失败：不写文件，oplog 记 `backup_auto`（`failed`），并触发 `backup_failed` 通知。
  - `remote`：远端异地导出配置，整块变更仅 `admin` 可保存；`GET /api/config` 返回时 `remote.password` 与 `remote.accessKeySecret` 均以 `********` 掩码，且仅当远端类型与目标地址（WebDAV `url` / S3 生效 `endpoint`）未变化时才复用已保存凭据。
- **本地文件与保留**：自动备份写入 `data/backups/auto-YYYYMMDD-HHmmss.json`（同目录临时文件 + rename 原子写，权限 `0600`）。本地成功后按 mtime 仅保留最新 `keepCopies` 份 `auto-*.json`；手动备份、`pre-restore-*.json` 与导入文件永不被自动清理。启用远端时，**必须先上传成功才执行保留清理**；上传失败不会删除任何旧自动备份，本地新文件保留，任务状态记为 `partial`（`lastError`/`lastRemoteError` 记录原因），oplog 记 `backup_auto`（`failed`），并触发 `backup_failed` 通知。
- **WebDAV 远端**（`remote.type = "webdav"`）：`url` 为 WebDAV 根地址，`username` + `password` 使用 HTTP Basic Auth；上传地址为 `url` 路径 + `pathPrefix` + 自动备份文件名（重复/首尾斜杠自动规范化），通过 `PUT` 上传。
- **S3 兼容远端**（`remote.type = "s3"`）：固定使用 **path-style** `endpoint/bucket/objectKey`，`objectKey = pathPrefix + 文件名`（如 `https://<endpoint>/<bucket>/<pathPrefix>/auto-YYYYMMDD-HHmmss.json`）；`endpoint` 留空时默认 `https://s3.<region>.amazonaws.com`，`region` 留空时默认 `us-east-1`；`accessKeyId` / `accessKeySecret` 请求头使用纯 Node `crypto` 实现的 AWS Signature V4（签名包含 `host`、`x-amz-date`、`x-amz-content-sha256` 与 payload SHA256），兼容 MinIO、Cloudflare R2、AWS S3 等 path-style 实现。
- **上传安全约束**：单文件上限 50MB（超限在上传前拒绝并记录错误）；请求超时 15 秒，网络错误/5xx 最多重试 1 次，不跟随 HTTP 重定向；`remote.allowPrivateTargets` 默认 `false`，上传与探测前复用通知模块的目标校验并固定 DNS 解析结果（连接层使用已校验的 IP，避免重绑定；字面量本机/内网 IP 与 DNS 解析结果均拒绝），仅 `admin` 可显式开启内网目标。`remote.pathPrefix` 拒绝 `.`/`..` 路径段（含 URL 编码变体与反斜杠分隔）与控制字符，保存配置时非法值返回 400。错误信息、日志、oplog 与响应均不包含密码、Secret、Authorization 或带凭据的 URL。
- **路由与作用域**：
  - `GET /api/backup/auto`（`read`）：返回 `{ ok, backups: [{ file, size, mtime }], state }`，仅列出 `auto-*.json` 并按 mtime 倒序；`state` 含调度器运行状态、`intervalSec`、`lastRunAt`、`lastStatus`、`error`/`lastError`、`lastFile`、`lastUploaded`、`lastRemoteError` 等最近执行信息。
  - `POST /api/backup/auto/run`（`ops`）：立即同步执行一次自动备份并与定时任务共用单飞锁，并发调用返回 409；成功返回 `{ ok, message, backup, uploaded, state }`，失败返回 `{ ok:false, error, state }`（远端失败带 `partial:true`，HTTP 502）。
  - `POST /api/backup/auto/test-remote`（`ops`）：按已保存配置探测远端连通性且不写任何备份数据（WebDAV 发 `OPTIONS`，S3 对 bucket 发 SigV4 签名 `HEAD`）；未启用或配置不全返回 400，远端失败返回 502 且错误信息不含凭据。

## 自定义域名与路径前缀

- 应用表单「高级」可填 `customDomain`（如 `git.example.com`）：设置后 Lucky 反代域名与 ESA 加速域名均使用该域名，CNAME 仍指向回源域名；未设置时沿用 `{prefix}.cdn.{root}`。
- 自定义域名位于根域内时自动写入相对 CNAME（如 `git`）；位于根域外时不自动写 CNAME，部署计划与诊断会提示手动配置。
- 冲突校验：自定义域名不得与其它应用域名冲突，不得为裸根域或泛域名。
- `pathPrefix`（如 `/git`）仅在 `config.features.luckyLocationPath` 为 `true` 时生效（默认 `false`，需实测 Lucky 路径匹配后开启）。

## 应用模板、导入导出与批量操作

- **预设**：`GET /api/apps/presets`（read）返回内置预设与自定义模板；`POST /api/apps/templates`、`PUT /api/apps/templates/:id`、`DELETE /api/apps/templates/:id`（ops）管理自定义模板（`config.appTemplates`，最多 50 条）。模板支持 `customDomain` 字段（合法域名或空串，自动 trim/小写/去尾点，泛域名与非法格式返回 400）；`PUT` 仅允许更新自定义模板（内置 `builtin:*` 预设不可编辑，返回 400；不存在返回 404），`id` 以路径为准，未传字段保留原值。
- **单应用导出 / 导入**：`GET /api/apps/:id/export`（read，白名单格式 `edgelink-app/v1`，不含 id、状态与凭据）；`POST /api/apps/import`（ops，强制生成新 id、不覆盖已有应用、冲突返回 400，可选 `deploy: true`）。
- **批量操作**（应用页多选后使用）：`POST /api/apps/status/recheck`（ops，`appIds` 批量或空 body 全量）、`POST /api/apps/batch-patch`（ops，仅 `group` / `luckyEnabled` / `esaEnabled` / `webAuth`）、`POST /api/apps/batch-delete`（admin，先 `dryRun` 取 `confirmToken` 再执行）、`POST /api/apps/export`（read）。批量同步沿用 `POST /api/deploy { appIds, parts, planHash, confirm: true }`。

## 主动通知渠道与投递历史

- **渠道类型**：除 `webhook` / `bark` / `telegram` / `serverchan` 外，新增 `smtp`、`wecom`（企业微信 webhook URL）、`dingtalk`（URL + 可选 `secret`）与 `feishu`（URL + 可选 `secret`）。企业微信/钉钉/飞书使用标准文本消息体 `msgtype`/`msg_type: "text"` 与标题+正文；钉钉加签将毫秒级 `timestamp` 与 `sign=Base64(HMAC-SHA256(secret, timestamp + "\n" + secret))` 作为查询参数追加到 webhook URL；飞书按官方自定义机器人规范在请求体携带秒级 `timestamp` 与 `sign=Base64(HMAC-SHA256(key=timestamp + "\n" + secret, data=""))`。
- **SMTP**：`config.notifications.channels` 中 `type: "smtp"` 字段为 `host` / `port`（1–65535，缺省按 `secure` 取 465 或 587）/ `secure` / `user` / `password` / `from` / `to`（字符串或数组，数组去空去重）。使用纯 Node `net`/`tls` 实现最小客户端：`secure: true` 直连 TLS；`secure: false` 强制 STARTTLS——服务器未通告 STARTTLS 或 TLS 升级失败时直接返回不可重试错误，绝不在明文连接发送 `AUTH LOGIN` 凭据；TLS 建立后执行 `AUTH LOGIN`、`MAIL FROM` / `RCPT TO` / `DATA`，邮件为 `Subject`/`From`/`To` + `Content-Type: text/plain; charset=UTF-8` + UTF-8 base64 正文；主机私网校验与 HTTP 通知共用 `notifications.allowPrivateTargets` 语义（字面量与 DNS 解析结果均默认拒绝本机/内网/保留地址），且含 IPv6 区域标识（`%`，如 `::ffff:127.0.0.1%eth0`、`::1%lo`）的主机一律拒绝。
- **配置与脱敏**：新增渠道字段按类型白名单规整；`GET /api/config` 返回时 `url` / `token` / `secret` / SMTP `password` 均以 `********` 掩码。回传 `MASK` 时，仅同 id、同类型且目标（URL，或 SMTP 的 host+port+secure+user）未变化才复用旧 `token`/`secret`/`password`；目标变更绝不复用旧凭据。通知配置整块变更仍仅 `admin` 可保存。
- **失败重试**：`emit` / `runEmit` 对每个渠道首次失败后最多重试 2 次（初始 + 2 次，指数退避 200ms → 600ms），总时长上限 3 秒；网络错误、超时与 5xx/可重试 SMTP 错误会重试，HTTP 3xx/4xx 与 SMTP 认证失败等业务/永久错误不重试。测试可通过 `emit(event, payload, { sleep, totalBudgetMs, retryDelays, maxRetries })` 注入等待函数。
- **投递历史**：每个渠道的最终结果写入配置目录 `notifications-history.json`（循环缓冲上限 100 条，条目 `{ time, event, channelId, channelType, ok, error }`，临时文件 + rename 原子写、权限 `0600`），`error` 脱敏去除 URL 路径/查询参数与 token/secret/密码等凭据。`GET /api/notify/history`（read）返回 `{ ok: true, history: [...] }`，最新在前，`limit` 默认 100、上限 100。`POST /api/notify/test`（ops）保持按渠道返回 `{ channelId, name, type, ok, error }`，响应不泄露凭据，并将 `event: "test"` 的投递结果写入历史。

## 部署后健康验证与自动回滚

- **配置**：`config.deploy = { autoRollback: false, verifyTimeoutSec: 60 }`。`autoRollback` 仅字面 `true` 开启，默认关闭时部署行为与旧版一致（仅新增 `snapshotFile` 字段）；`verifyTimeoutSec` 为 5–300 的整数（越界自动收敛，非法值回退默认/已有值）。`deploy` 为非敏感配置，`ops` 令牌可经配置保存修改；`GET /api/config` 与配置保存响应返回规整后的字段。
- **部署前快照**：每次部署（`deploy` / `deployBatch`，含 `POST /api/deploy` 单应用与批量路径）在改动远端前保存一份标签为「部署前自动备份」的旧配置快照；`POST /api/deploy` 在写入新配置前捕获磁盘上的当前（旧）配置并透传给部署流程，避免快照到新配置。部署结果新增 `snapshotFile`（文件名，旧字段 `snapshot` 保留同值）。部署前自动备份快照仅保留最近 20 份；清理时不触碰其它标签快照（其它标签保存时仍按原上限 10 份清理非部署前快照，且不影响「部署前自动备份」标签）。快照保存失败不阻断部署：响应带 `warning`、`snapshotFile` 为空，步骤日志记「配置快照」`warn`；后续自动回滚因无快照会明确报告失败原因。
- **自动回滚**：`autoRollback === true` 时，部署完成后对本次受影响且启用 ESA 的应用做有界健康验证：轮询配置状态与后台 `live` 探测，等待收敛到 `live` / `failed` 或超时（`verifyTimeoutSec` 秒；测试可用选项 `verifyTimeoutMs` 或环境变量 `EDGELINK_DEPLOY_VERIFY_TIMEOUT_MS`（毫秒）缩短等待，上限 5 分钟）。部署步骤存在错误（`hasError` / 部分失败）、任一受影响应用最终 `failed`，或超时仍非 `live`（例如 `building` / `pending` / `down`）均判定失败并触发自动回滚；批量部署先整体验证，失败则回滚整批。
- **回滚过程**：读取部署前快照，经 `buildRestoredConfig` 合并并保留当前面板访问口令与 Token 表，`assertNoHostConflicts` 校验，保存「恢复前自动备份」快照，写回配置并 `clearLiveCheckState`，随后对旧配置执行 `planDeploy` + 内部 `deployBatch`（禁用自动回滚，避免递归重试）。成功记 oplog `action=deploy_rollback`（`status=ok`）并发送通知事件 `deploy_rollback`；回滚自身失败只尝试一次，记 `status=failed` 并发送 `deploy_rollback_failed`，停止并明确报告。
- **响应字段**：自动回滚后部署响应（单应用与批量）增加 `rolledBack`（boolean）与 `rollback: { ok, snapshotFile, backup, logs, deployed, error? }`，其中 `backup` 为回滚前自动备份文件名；部署/验证失败且回滚失败时返回 `rolledBack: false`、`rollback.ok: false` 与中文 `rollback.error`。`lib/deploy.js` 的 `deploy` / `deployBatch` 返回值同样携带上述字段。
- **手动一键回滚**：`POST /api/deploy/rollback`（`ops` 作用域），请求体 `{ snapshotFile? }`：缺省选取最近一份标签为「部署前自动备份」的快照（无可用快照返回 404 中文错误）；显式文件名须匹配 `snapshot-*.json` 且不得含 `..`（无效返回 400），快照不存在 404、内容无效 400。恢复指定快照并重新同步 Lucky / ESA，成功返回 `{ ok: true, backup, deployed: { items, status, logs }, logs, snapshotFile, config }`（`config` 为脱敏后的最新配置，供前端刷新状态），失败返回 HTTP 500 `{ ok: false, error, backup, deployed, logs, snapshotFile, config }`；oplog 记 `action=deploy_rollback`。受限令牌（绑定 `appIds`）禁止整包回滚，返回 403；非管理员仅允许回滚标签为「部署前自动备份」的快照，且快照恢复会修改特权配置（Lucky/ESA/网关/通知/审计/备份远端、删除应用或修改应用 prefix）时返回 403（仅管理员可执行）。
- **通知事件**：`NOTIFY_EVENTS` 新增 `deploy_rollback`（回滚成功）与 `deploy_rollback_failed`（回滚失败），可在通知渠道事件订阅中选择。

## 测试

```bash
npm test
```

全量测试（`npm test`）覆盖核心业务逻辑（部署配置、证书 SAN 校验、访问口令与限速、快照恢复、ESA 记录编辑 dryRun、DDNS 记录删除、自愈诊断状态机等），测试数量以 `npm test` 输出为准。

## Docker

```bash
docker run -d \
  --name edgelink \
  -p 8787:8787 \
  -v $(pwd)/data:/app/data \
  -e PORT=8787 \
  -e HOST=0.0.0.0 \
  -e EDGELINK_BACKUP_PASSPHRASE='<自动备份加密口令（仅 backup.encrypt=true 时需要）>' \
  --restart unless-stopped \
  ghcr.io/cloudcranes/edgelink:latest
```

数据卷 `/app/data` 存放 `config.json`（凭据）+ 快照/历史/`backups/auto-*.json`。容器内有 `wget` healthcheck，调 `/api/health`。容器以非 root 用户 `node`（uid 1000）运行；挂载宿主数据目录时需确保归属 uid 1000（`deploy.sh` 会自动 `chown`）。仅当 `config.backup.encrypt=true` 时才需要 `EDGELINK_BACKUP_PASSPHRASE`（通过 `-e`、Docker secrets 或 compose 环境注入，不要写入 `config.json`）；定时自动备份与 WebDAV / S3 远端配置说明见上文「备份与恢复」。

镜像在 GitHub Actions 推 master/main/tag 时自动构建并发布到 `ghcr.io/cloudcranes/edgelink`，支持 `linux/amd64` + `linux/arm64`。

## CI

`.github/workflows/ci.yml`：
- `test`：Node 22/24 矩阵跑全量测试
- `docker`：依赖 test 通过；登录 ghcr.io → docker/metadata-action 算 tag（`latest` / branch / semver / sha）→ docker/build-push-action 推 multi-arch

## 项目结构

```
server.js                  Express 入口
routes/                    业务路由（apps/lucky/esa/ddns/diagnostics/deploy/history/alerts/notify/scheduler/metrics/backup/templates/...）
lib/                       工具层（lucky/esa/alidns/deploy/health/normalize/oplog/scheduler/certs/alerts/notify/metrics/backup/templates/...）
middleware/                鉴权（auth.js 面板口令 + API Token）与作用域表（scopes.js）
public/                    静态前端（HTML/CSS/JS ESM、manifest、sw.js、icons）
test/                      node:test 测试
```

## 安全模型

- 不硬编码任何凭据
- 阿里云 SDK 调用走参数化请求，无 SQL / 命令拼接
- 用户输入在 normalize/validate 处边界校验
- 面板访问口令可选开启（口令保存在浏览器 sessionStorage：刷新保留，关闭标签页后需重新输入）
- 分权 API Token 仅存 `sha256(salt + 明文)` 与随机 salt，明文只在创建时返回一次；按 `read` / `ops` / `admin` / `metrics` 作用域逐路由强制，未登记路由默认拒绝为 `admin`；可按 `appIds` 限定应用范围并设置每令牌 60 秒滑动窗口限流（`rateLimitPerMin`，0–600），使用审计仅记录时间/IP/次数/路径，不记录凭据或查询串
- 配置导出/导入与快照恢复/部署回滚保留当前面板访问口令与 Token 表，避免旧数据回滚凭据；部署前快照同样剔除面板口令且凭据仅落盘于配置目录；备份加密使用 scrypt + aes-256-gcm；自动备份加密口令仅读自环境变量 `EDGELINK_BACKUP_PASSPHRASE`，不落盘
- 主动通知默认拒绝本机/内网/保留地址：除字面量 IP 检查外，发送前解析 DNS 并拒绝任一私网解析结果，且不跟随 HTTP 重定向（`redirect: 'manual'`）；自动备份远端上传/探测与审计外送复用同一目标地址校验（`backup.remote.allowPrivateTargets`、`audit.allowPrivateTargets` 默认均为 `false`，仅 admin 可改）
- 备份远端凭据（`backup.remote.password`、`accessKeySecret`）与审计 Webhook 密钥（`audit.sink.hmacSecret`）在配置响应中掩码为 `********`，仅同类型同目标地址时复用旧值；通知渠道的 `secret` 与 SMTP `password` 同样掩码并按相同目标规则复用；不会进入日志、oplog、鉴权失败文件或错误响应

## 许可证

MIT

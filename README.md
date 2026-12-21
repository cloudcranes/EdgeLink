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
- **部署**：同步前可先预演差异（`POST /api/deploy/plan`），确认后按 `planHash` 批量执行（`POST /api/deploy`）
- **DDNS**：Lucky 任务管理（白名单 ipv6/esa）+ 单条记录删除（dryRun 预览）
- **设置**：Lucky（OpenToken / 账号密码 / 安全入口）、ESA（AccessKey / 站点）、回源网关（监听 / 端口 / 回源协议 / TLS / 超时）、面板访问口令、分权 API Token、通知渠道、证书告警阈值、定时巡检、快照与一致性巡检、备份与恢复
- **可观测**：操作历史（oplog）、应用可用率历史（24h/7d）、Prometheus 指标、告警列表与确认
- **日志**：服务端 + 客户端执行日志

## PWA / 主屏安装

面板内置 `manifest.webmanifest`、本地图标与原生 Service Worker（`/sw.js`），可安装到手机或桌面主屏并离线打开应用壳。

- **HTTPS（推荐）**：通过 Lucky 反向代理域名以 HTTPS 访问时，浏览器视为安全上下文，主屏安装提示与 Service Worker 离线应用壳缓存均可用；应用壳静态资源（HTML / CSS / JS / 图标）会被预缓存，断网时仍可打开界面。
- **局域网明文 HTTP**：直接访问 `http://IP:8787` 属于非安全上下文，Service Worker 与安装提示不可用（浏览器不会注册 `/sw.js`）；iOS Safari 的「添加到主屏幕」在 HTTP 下部分生效，但无离线缓存。
- **缓存范围**：`/api` 与 `/api/*`（含 SSE 日志流 `text/event-stream`）一律不缓存，所有接口数据始终实时请求。

## 环境要求

- Node.js >= 20（推荐 22 LTS；Docker 镜像基于 node:22-alpine，CI 测试 Node 22/24）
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

提供两个只读端点（作用域均为 `read`，可使用分权 API Token 的只读令牌访问）：

- `GET /api/metrics`：JSON 指标（`{ ok, generatedAt, metrics }`）
- `GET /api/metrics/prometheus`：Prometheus 文本格式（`text/plain; version=0.0.4`）

采集结果缓存在配置目录的 `metrics-cache.json`（TTL 60 秒，原子写），无样本的指标不输出样本行。指标包含应用健康（`edgelink_app_up` / `edgelink_probe_latency_ms`）、证书剩余天数（`edgelink_cert_days_left`）、巡检问题数（`edgelink_audit_issues`）、最近成功部署时间与最近健康检查时间。默认开启，可在 `config.json` 中关闭：

```json
{ "metrics": { "enabled": false } }
```

关闭后两条路由返回 404。Prometheus 抓取示例（启用口令或分权 Token 时改用只读令牌）：

```yaml
scrape_configs:
  - job_name: edgelink
    metrics_path: /api/metrics/prometheus
    static_configs:
      - targets: ['127.0.0.1:8787']
    # 面板启用访问口令或 API Token 时必须携带凭据，建议创建 read 作用域令牌
    # authorization:
    #   credentials: '<read-token>'
```

## 分权 API Token

设置页「API Token」卡片可创建、查看与吊销分权令牌（`config.panel.tokens` 仅存 `hash` / `salt`，明文只在创建时返回一次）：

- **作用域**：`read`（只读查询）⊂ `ops`（运维写：部署、重试、修复、模板/导入、DDNS 写入等）⊂ `admin`（管理：配置导出/导入、Token 管理、快照恢复、删除应用、修改应用 prefix 等）。未登记路由默认要求 `admin`，作用域表见 `middleware/scopes.js`。`POST /api/lucky/ddns/nas-task` 与 `POST /api/lucky/ddns/txt` 会写入 Lucky/公网 DNS，要求 `ops` 且根域限定为配置的 `esa.rootDomain`。
- **使用**：`Authorization: Bearer <token>`；也兼容 `X-Panel-Token: <token>`（该头优先级更高）。权限不足返回 403 `{ "ok": false, "error": "权限不足" }`。
- **有效期**：创建时可选 `expiresInDays`（1–3650）；吊销后立即失效。最近使用时间按 60 秒节流写入配置目录的 `token-usage.json`。
- **管理端点**（admin）：`GET /api/panel/tokens`、`POST /api/panel/tokens`、`DELETE /api/panel/tokens/:id`。
- **提权防护**：`ops` 令牌可保存普通配置与新增应用，但不能通过配置保存或 `POST /api/deploy` 的 `config` 修改面板访问口令、Token 表、删除应用或修改既有应用 prefix（403）；这些操作仅 `admin` 或专用管理端点可做。
- `/api/health` 始终免鉴权；未设置面板访问口令且没有任何有效 Token 时保持开放（向后兼容）。仅当存在面板访问口令，或至少一条未吊销、未过期且 `hash`/`salt` 完整的 Token 时才强制认证（只剩已吊销/过期记录时按未配置处理，避免锁死）。

## 备份与恢复

- **导出**：`GET /api/backup/export`（admin），下载附件 `edgelink-backup-<ts>.json`，包含 `config`、快照、健康历史与操作历史。加 `?encrypt=1` 时需请求头 `X-Backup-Passphrase`，使用 scrypt + aes-256-gcm 加密为信封格式。
- **导入**：`POST /api/backup/import`（admin），请求体 `{ bundle, passphrase?, dryRun?, confirm?, redeploy? }`（也可直接提交 bundle）。请求体上限 80MB（覆盖 50MB 明文 bundle 与加密信封 base64 膨胀），且在鉴权通过后才解析大体积 JSON。`dryRun: true` 只返回差异摘要不写盘；`confirm: true` 才落盘，写入前自动生成 `data/backups/pre-restore-<ts>.json`（保留最近 10 份）。
- 恢复会保留当前面板访问口令与当前 Token 表（bundle 中的 Token 一律不导入，防止旧备份回滚或复活已吊销凭据），不删除 bundle 之外的历史快照；操作历史会先清理现有 `operations.jsonl` 及轮转文件再按 bundle 写回。`redeploy: true` 在恢复后重新同步 Lucky / ESA（失败时返回 500 并说明已恢复的备份名）。

## 自定义域名与路径前缀

- 应用表单「高级」可填 `customDomain`（如 `git.example.com`）：设置后 Lucky 反代域名与 ESA 加速域名均使用该域名，CNAME 仍指向回源域名；未设置时沿用 `{prefix}.cdn.{root}`。
- 自定义域名位于根域内时自动写入相对 CNAME（如 `git`）；位于根域外时不自动写 CNAME，部署计划与诊断会提示手动配置。
- 冲突校验：自定义域名不得与其它应用域名冲突，不得为裸根域或泛域名。
- `pathPrefix`（如 `/git`）仅在 `config.features.luckyLocationPath` 为 `true` 时生效（默认 `false`，需实测 Lucky 路径匹配后开启）。

## 应用模板、导入导出与批量操作

- **预设**：`GET /api/apps/presets`（read）返回内置预设与自定义模板；`POST /api/apps/templates`、`DELETE /api/apps/templates/:id`（ops）管理自定义模板（`config.appTemplates`，最多 50 条）。
- **单应用导出 / 导入**：`GET /api/apps/:id/export`（read，白名单格式 `edgelink-app/v1`，不含 id、状态与凭据）；`POST /api/apps/import`（ops，强制生成新 id、不覆盖已有应用、冲突返回 400，可选 `deploy: true`）。
- **批量操作**（应用页多选后使用）：`POST /api/apps/status/recheck`（ops，`appIds` 批量或空 body 全量）、`POST /api/apps/batch-patch`（ops，仅 `group` / `luckyEnabled` / `esaEnabled` / `webAuth`）、`POST /api/apps/batch-delete`（admin，先 `dryRun` 取 `confirmToken` 再执行）、`POST /api/apps/export`（read）。批量同步沿用 `POST /api/deploy { appIds, parts, planHash, confirm: true }`。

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
  --restart unless-stopped \
  ghcr.io/cloudcranes/edgelink:latest
```

数据卷 `/app/data` 存放 `config.json`（凭据）+ 快照/历史。容器内有 `wget` healthcheck，调 `/api/health`。容器以非 root 用户 `node`（uid 1000）运行；挂载宿主数据目录时需确保归属 uid 1000（`deploy.sh` 会自动 `chown`）。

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
- 分权 API Token 仅存 `sha256(salt + 明文)` 与随机 salt，明文只在创建时返回一次；按 `read` / `ops` / `admin` 作用域逐路由强制，未登记路由默认拒绝为 `admin`
- 配置导出/导入与快照恢复保留当前面板访问口令与 Token 表，避免旧数据回滚凭据；备份加密使用 scrypt + aes-256-gcm
- 主动通知默认拒绝本机/内网/保留地址：除字面量 IP 检查外，发送前解析 DNS 并拒绝任一私网解析结果，且不跟随 HTTP 重定向（`redirect: 'manual'`）

## 许可证

MIT

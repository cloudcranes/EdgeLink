# EdgeLink Docker 部署（107）

## 一次性操作（在 192.168.1.107 上）

```bash
# 1. 把 deploy.sh 拷到 107 并以普通用户执行（脚本内部按需 sudo docker，无需 root 登录）
# 方式 A：在本机仓库根目录 scp（user 替换为 107 登录用户）
scp deploy.sh user@192.168.1.107:~/deploy.sh
ssh user@192.168.1.107 "chmod +x ~/deploy.sh && ~/deploy.sh"
# 方式 B：在 107 上 git 获取仓库后，在仓库根目录执行
git clone <仓库地址> edgelink && cd edgelink && ./deploy.sh
```

容器会：
- 拉 `ghcr.io/cloudcranes/edgelink:latest`
- 启动 `edgelink` 容器，端口 `8787`，重启策略 `unless-stopped`
- 数据卷 `~/edgelink-data` → 容器 `/app/data`
- 容器以非 root 用户 `node`（uid 1000）运行；`deploy.sh` 启动前会 `sudo chown -R 1000:1000` 数据目录
- 健康检查 `/api/health`，30s 内就绪后输出面板地址

## 安全提示

面板默认通过**明文 HTTP** 监听 `0.0.0.0:8787`，局域网内访问口令与导出的 `config.json` 凭据可被嗅探。建议前置 HTTPS 反向代理；或执行 `PANEL_BIND=127.0.0.1 ./deploy.sh` 仅监听本机，再通过 SSH 隧道访问（`ssh -L 8787:127.0.0.1:8787 user@192.168.1.107`）。`deploy.sh` 在 `PANEL_BIND` 为空或 `0.0.0.0` 时会打印安全警告。

## 同步 config.json（本机 → 107）

**方式 A：scp（推荐）**

```powershell
# 在本机 Windows PowerShell（已启用 OpenSSH）
$env:CONFIG = "C:\Users\Master\Documents\code\lucky-esa\config.json"
if (-not (Test-Path $env:CONFIG)) {
  Write-Error "config.json 不存在，先在 8787 面板「设置 → 导出配置」得到一份"
  exit 1
}

# 上传到 107 的 ~/edgelink-data/config.json
scp $env:CONFIG "user@192.168.1.107:~/edgelink-data/config.json"
```

**方式 B：用面板自带导出/导入 API**

```powershell
# 本机导出
curl -s -H "X-Panel-Token: <面板访问口令>" http://127.0.0.1:8787/api/config/export -o config-export.json

# 上传到 107
scp config-export.json user@192.168.1.107:~/edgelink-data/

# 在 107 上通过面板导入（或直接 rename 为 config.json）
ssh user@192.168.1.107 "mv ~/edgelink-data/config-export.json ~/edgelink-data/config.json"
```

## 验证

```bash
# 107 上：先验免鉴权的健康检查，再带口令头查看摘要
curl -fsS http://192.168.1.107:8787/api/health
echo ""
curl -fsS -H "X-Panel-Token: <面板访问口令>" http://192.168.1.107:8787/api/summary | head -c 200
echo ""
docker logs --tail 20 edgelink
```

开启面板访问口令后，除 `/api/health` 外所有 API 都需带 `X-Panel-Token` 头，`<面板访问口令>` 替换为设置页生成的口令。

## 重启 / 更新

```bash
# 重启容器（不改镜像）
docker restart edgelink

# 拉新镜像 + 重启（用 deploy.sh 即可）
./deploy.sh
```

`deploy.sh` 更新时会先把旧容器停掉并改名为 `edgelink-old` 保留，启动新容器并通过 `/api/health` 检查后才删除备份；若新容器 30s 内未就绪，脚本会删除新容器、把 `edgelink-old` 改回 `edgelink` 并重新启动，然后以非零退出码结束（已回滚）。无旧容器可回滚时保留新容器现场供 `docker logs edgelink` 排查。

## 数据卷内容

```
~/edgelink-data/
├── config.json              # 凭据 + 应用 + 设置
├── snapshots/               # 配置快照（标签「部署前自动备份」保留最近 20 份，其它标签快照单独保留）
├── backups/                 # 恢复前自动备份（pre-restore-*.json，保留最近 10 份）与定时自动备份（auto-*.json，按 backup.keepCopies 保留）
├── health-history.json      # 健康检查历史
├── operations.jsonl         # 操作历史（按大小轮转 .1/.2...）
├── auth-failures.jsonl      # 鉴权失败审计（按 2MB 轮转保留 .1-.3，权限 0600）
├── alerts.json              # 告警记录
├── notifications-state.json # 通知冷却状态
├── scheduler-state.json     # 定时巡检状态
├── metrics-cache.json       # Prometheus 指标缓存（TTL 60s）
└── token-usage.json         # API Token 使用记录（lastUsedAt/lastIp/count/lastPath，兼容旧版时间字符串）
```

容器删除后数据仍保留在宿主机的 bind mount 目录（默认 `~/edgelink-data`，可用 `DATA_DIR=/path ./deploy.sh` 覆盖）；`docker rm -v edgelink` 的 `-v` 只删除匿名卷，对 bind mount 挂载的宿主目录无效，需手动 `rm -rf ~/edgelink-data` 才会清除数据。整体备份可用设置页「备份与恢复」或 `GET /api/backup/export`（admin 作用域）。

## 定时自动备份与 WebDAV / S3 异地导出

- **定时**：`config.scheduler.backupIntervalSec` 默认 `86400` 秒（24 小时），可设 `300~2592000`，`0` 关闭自动备份；每次执行生成 `data/backups/auto-YYYYMMDD-HHmmss.json`，成功后按 mtime 仅保留最近 `config.backup.keepCopies`（默认 7，范围 1~50）份 `auto-*.json`，不影响 `pre-restore-*.json` 等手动备份。
- **加密**：`config.backup.encrypt=true` 时由环境变量 `EDGELINK_BACKUP_PASSPHRASE` 提供口令（scrypt + aes-256-gcm 信封格式）。docker 启动时通过 `-e EDGELINK_BACKUP_PASSPHRASE='<口令>'` 注入（或使用 compose/secrets），**不要**把口令写入 `config.json` 或镜像；容器启动时未提供该变量而开启了加密，自动备份会失败且不会写出文件，同时触发 `backup_failed` 通知。
- **WebDAV**：`config.backup.remote` 填 `enabled: true`、`type: "webdav"`、`url`、`username`、`password`、`pathPrefix`；PUT 到 `url + pathPrefix + 文件名`，使用 HTTP Basic Auth。
- **S3 兼容**：`type: "s3"`、`bucket`、`accessKeyId`、`accessKeySecret`、`region`（默认 `us-east-1`）、`endpoint`（留空默认 `https://s3.<region>.amazonaws.com`）、`pathPrefix`。固定 **path-style** 路径 `endpoint/bucket/objectKey`，对象键为 `pathPrefix + / + 文件名`；使用 AWS SigV4 签名（纯 Node `crypto`，无需额外 SDK/依赖），可对接 MinIO、R2 等兼容服务。
- **安全与失败行为**：上传单文件上限 50MB、超时 15 秒、最多重试 1 次；默认拒绝本机/内网目标（含 DNS 解析结果），需 `admin` 才能设置 `allowPrivateTargets: true`。远端上传失败时**不会**清理旧自动备份，本地新文件保留，任务记为 `partial` 并触发 `backup_failed`；成功上传后才执行保留清理。
- **接口**：`GET /api/backup/auto`（read）查看列表与最近状态；`POST /api/backup/auto/run`（ops）立即执行（并发返回 409）；`POST /api/backup/auto/test-remote`（ops）仅做连通性探测不写备份数据。远端配置变更（含凭据）仅 `admin` 可保存，响应中的密码与 `accessKeySecret` 均以 `********` 掩码返回。

容器以 `node`（uid 1000）非 root 运行；`deploy.sh` 会 `chown` 数据目录归属 `1000:1000`，手工建目录或直接 `docker run` 时请自行保证权限。

## 部署后健康验证与自动回滚

- `config.deploy.autoRollback`（默认 `false`）开启后，每次 `POST /api/deploy`（含批量）会保存标签为「部署前自动备份」的旧配置快照（仅保留最近 20 份），部署后在 `verifyTimeoutSec`（5–300 秒，默认 60）内等待受影响应用的 `live` 探测；部署部分失败、探测 `failed` 或超时仍非 `live` 时自动回滚旧配置并重新同步 Lucky/ESA，成功/失败分别记 oplog `deploy_rollback` 并通知 `deploy_rollback` / `deploy_rollback_failed`。
- 单次部署可经 `POST /api/deploy/rollback`（ops，body `{ snapshotFile? }`，缺省取最近部署前快照）手动回滚并重新同步；受限令牌禁止整包回滚。快照恢复保留当前面板口令与 Token 表。详见主 README「部署后健康验证与自动回滚」。

## 审计外送与鉴权失败审计

- **配置**：设置页「审计外送」或 `config.audit`（整块仅 `admin` 可保存）——`enabled`（默认 `false`）、`allowPrivateTargets`（默认 `false`）、`sink.type`（`webhook` / `syslog`）、Webhook `url` 与 `hmacSecret`、Syslog `host` / `port`（1–65535，默认 514）/ `protocol`（`udp` / `tcp`）。配置响应中 `sink.hmacSecret` 以 `********` 掩码，仅同类型同目标未变化时复用旧值。
- **外送**：有界异步队列（上限 500，满时丢弃最旧并累计 `dropped`），Webhook 发送 JSON 并带 `X-Edgelink-Timestamp` 与 `X-Edgelink-Signature`（`sha256=HMAC-SHA256(secret, timestamp + "." + body)`），Syslog 发送 RFC5424 风格消息；失败重试 1 次后丢弃并写服务端日志（不含密钥/原始请求头）。默认拒绝本机/内网目标（含 DNS 解析结果），仅 `admin` 可开启 `allowPrivateTargets`。
- **鉴权失败记录**：401/403 写入 `/app/data/auth-failures.jsonl`（仅 `time` / `ip` / `method` / `path` / `reason`，`path` 去掉查询串；2MB 轮转保留 `.1`–`.3`，可用环境变量 `AUTH_FAILURES_MAX_BYTES` 调整）并外送审计事件。`GET /api/audit/failures`（`read`）查询，`POST /api/audit/test`（`ops`）测试当前/候选目标。
- **测试环境**：`node --test` 下不会自动向真实网络发送审计事件（mock `fetch` 或注入 transport 除外）；离线测试使用临时 `LUCKY_ESA_CONFIG_PATH`。

## 常见问题

- **端口占用**：`sudo lsof -i :8787` 查谁在用，停掉后重试
- **权限问题**：用 sudo docker，或把自己加入 docker 组：`sudo usermod -aG docker $USER && newgrp docker`
- **镜像拉不到**：检查 107 能访问 ghcr.io；如在公司代理后设 `HTTP_PROXY=http://proxy:port`

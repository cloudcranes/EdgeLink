# EdgeLink Docker 部署（107）

## 一次性操作（在 192.168.1.107 上）

```bash
# 1. 把 deploy.sh 拷到 107 并执行
curl -fsSL http://192.168.1.x:PORT/deploy.sh -o deploy.sh   # 或 scp / git pull
chmod +x deploy.sh
./deploy.sh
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
├── snapshots/               # 配置快照
├── backups/                 # 恢复前自动备份（pre-restore-*.json，保留最近 10 份）
├── health-history.json      # 健康检查历史
├── operations.jsonl         # 操作历史（按大小轮转 .1/.2...）
├── alerts.json              # 告警记录
├── notifications-state.json # 通知冷却状态
├── scheduler-state.json     # 定时巡检状态
├── metrics-cache.json       # Prometheus 指标缓存（TTL 60s）
└── token-usage.json         # API Token 最近使用时间
```

容器删除后数据保留在卷里；`docker rm -v edgelink` 会**连数据一起删**，慎用。整体备份可用设置页「备份与恢复」或 `GET /api/backup/export`（admin 作用域）。

容器以 `node`（uid 1000）非 root 运行；`deploy.sh` 会 `chown` 数据目录归属 `1000:1000`，手工建目录或直接 `docker run` 时请自行保证权限。

## 常见问题

- **端口占用**：`sudo lsof -i :8787` 查谁在用，停掉后重试
- **权限问题**：用 sudo docker，或把自己加入 docker 组：`sudo usermod -aG docker $USER && newgrp docker`
- **镜像拉不到**：检查 107 能访问 ghcr.io；如在公司代理后设 `HTTP_PROXY=http://proxy:port`

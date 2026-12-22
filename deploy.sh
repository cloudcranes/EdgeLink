#!/bin/bash
# EdgeLink Docker 部署脚本（Ubuntu/Debian 适用）
# 在 192.168.1.107 上以普通用户执行，需要 sudo 权限

set -e

IMAGE="ghcr.io/cloudcranes/edgelink:latest"
CONTAINER="edgelink"
OLD_CONTAINER="edgelink-old"
PORT=8787
DATA_DIR="${DATA_DIR:-$HOME/edgelink-data}"
# 面板绑定地址：默认 0.0.0.0（局域网可访问）；可设 PANEL_BIND=127.0.0.1 仅本机监听
PANEL_BIND="${PANEL_BIND:-0.0.0.0}"
HEALTH_HOST="$PANEL_BIND"
if [ "$HEALTH_HOST" = "0.0.0.0" ]; then
  HEALTH_HOST="127.0.0.1"
fi

HAS_OLD=0
OLD_STOPPED=0

# 回滚到旧容器（返回 1 表示旧容器不可用/不存在，调用方统一以非零退出）：
# - 旧容器已改名为 edgelink-old：删除可能创建的新容器、改回原名并启动；
# - 旧容器改名失败（仍为原名且已停止）：直接重新启动原容器；
# - 无旧容器：保留新容器现场供排查。
rollback_to_old() {
  if [ "$HAS_OLD" = "1" ]; then
    echo "↩ 回滚到旧容器 $OLD_CONTAINER..."
    sudo docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    if ! sudo docker rename "$OLD_CONTAINER" "$CONTAINER"; then
      echo "⚠ 回滚失败：无法将 $OLD_CONTAINER 改回 $CONTAINER"
      return 1
    fi
    sudo docker start "$CONTAINER" >/dev/null 2>&1 || true
  elif [ "$OLD_STOPPED" = "1" ]; then
    echo "↩ 旧容器尚未改名，重新启动原容器 $CONTAINER..."
    sudo docker start "$CONTAINER" >/dev/null 2>&1 || true
  else
    echo "⚠ 无旧容器可回滚；新容器保留用于排查：sudo docker logs --tail 50 $CONTAINER"
    return 1
  fi
  for i in {1..15}; do
    sleep 2
    if curl -fsS --max-time 3 "http://${HEALTH_HOST}:${PORT}/api/health" >/dev/null 2>&1; then
      echo "✓ 已回滚到旧容器 $CONTAINER"
      sudo docker ps --filter "name=$CONTAINER" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}" || true
      return 0
    fi
  done
  echo "⚠ 旧容器已重新启动但尚未通过健康检查，请检查日志：sudo docker logs --tail 50 $CONTAINER"
  return 1
}

echo "=== EdgeLink Docker 部署 ==="

# 安全警告：面板以明文 HTTP 暴露时，口令与导出凭据可被嗅探
if [ -z "$PANEL_BIND" ] || [ "$PANEL_BIND" = "0.0.0.0" ]; then
  echo "⚠ 安全警告：面板以明文 HTTP 暴露在 ${PANEL_BIND:-0.0.0.0}:${PORT}，局域网内访问口令与导出的 config.json 凭据可能被嗅探。"
  echo "   建议前置 HTTPS 反向代理；或设 PANEL_BIND=127.0.0.1 配合 SSH 隧道访问。"
fi

# 1. 准备数据目录
mkdir -p "$DATA_DIR"
# 容器以非 root 用户 node（uid/gid 1000）运行，先修正宿主数据目录归属
sudo chown -R 1000:1000 "$DATA_DIR"

# 2. 拉取最新镜像
echo "[1/4] 拉取镜像 $IMAGE..."
sudo docker pull "$IMAGE"

# 3. 停止旧容器但保留为回滚备份（改名为 edgelink-old），新容器健康后再删除
if sudo docker ps -a --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
  echo "[2/4] 停止旧容器并保留为回滚备份 $CONTAINER -> $OLD_CONTAINER..."
  sudo docker stop "$CONTAINER" 2>/dev/null || true
  OLD_STOPPED=1
  # 上次部署遗留的备份容器先清掉，避免改名冲突
  if sudo docker ps -a --format '{{.Names}}' | grep -q "^${OLD_CONTAINER}$"; then
    sudo docker rm -f "$OLD_CONTAINER" >/dev/null 2>&1 || true
  fi
  if sudo docker rename "$CONTAINER" "$OLD_CONTAINER"; then
    HAS_OLD=1
  else
    # 旧容器改名失败：停止旧容器后的步骤统一纳入回滚，尝试恢复原容器
    echo "⚠ 旧容器改名失败，准备恢复旧容器..."
    rollback_to_old || true
    exit 1
  fi
else
  echo "[2/4] 跳过（无旧容器）"
fi

# 4. 启动新容器（--init 回收子进程信号；log-opt 限制 json-file 日志增长；
#    收紧权限：禁止提权且丢弃全部 capability，应用写盘均在 /app/data 卷内）
echo "[3/4] 启动容器 $CONTAINER..."
if ! sudo docker run -d \
  --name "$CONTAINER" \
  --init \
  --security-opt=no-new-privileges:true \
  --cap-drop=ALL \
  --restart unless-stopped \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -p "${PANEL_BIND}:${PORT}:8787" \
  -v "${DATA_DIR}:/app/data" \
  "$IMAGE"; then
  echo "⚠ 新容器启动失败，准备回滚..."
  rollback_to_old || true
  exit 1
fi

# 5. 健康检查；失败则回滚到旧容器
echo "[4/4] 等待容器就绪..."
HEALTHY=0
for i in {1..15}; do
  sleep 2
  if curl -fsS --max-time 3 "http://${HEALTH_HOST}:${PORT}/api/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
done

if [ "$HEALTHY" = "1" ]; then
  # 新容器健康：删除回滚备份（旧容器已 stop，--restart unless-stopped 不会自启）
  if [ "$HAS_OLD" = "1" ]; then
    sudo docker rm "$OLD_CONTAINER" >/dev/null 2>&1 || true
  fi
  echo "✓ 容器健康"
  sudo docker ps --filter "name=$CONTAINER" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo ""
  echo "面板地址: http://${PANEL_BIND}:${PORT}"
  echo "数据卷:   $DATA_DIR"
  echo ""
  echo "下一步：在本地 8787 面板导出 config.json，scp 到 107 的 $DATA_DIR/config.json"
  exit 0
fi

echo "⚠ 新容器未在 30s 内就绪，日志如下："
sudo docker logs --tail 50 "$CONTAINER" || true
rollback_to_old || true
exit 1

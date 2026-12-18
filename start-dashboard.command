#!/bin/bash
# 头条运营控制面板 - 双击启动
cd "$(dirname "$0")" || exit 1

# 已在运行则不重复启动（用状态接口判断，不用 pgrep，避免误杀同名进程）
if curl -s --max-time 2 http://127.0.0.1:18765/api/status > /dev/null 2>&1; then
  open "http://127.0.0.1:18765"
  exit 0
fi

# 显式 HOME/USER，避免 nohup/detached 下 os.homedir() 解析到错误路径导致会话状态读空
REAL_HOME="${HOME:-/Users/lixiaohong}"
nohup env HOME="$REAL_HOME" USER="${USER:-lixiaohong}" /usr/bin/env node server.mjs > /tmp/tt-dashboard.log 2>&1 &
echo "$!" > "$REAL_HOME/.toutiao-ops/dashboard.pid"

# 等服务起来
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 0.5
  if curl -s --max-time 2 http://127.0.0.1:18765/api/status > /dev/null 2>&1; then
    open "http://127.0.0.1:18765"
    exit 0
  fi
done

echo "启动失败，请查看日志：/tmp/tt-dashboard.log"
open /tmp/tt-dashboard.log

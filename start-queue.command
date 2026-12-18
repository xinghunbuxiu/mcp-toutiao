#!/bin/zsh
# 双击启动：头条草稿箱排队发布服务（静默无头，3~8 分钟一条）
cd "$(dirname "$0")" || exit 1

if pgrep -f "draft-queue.mjs" > /dev/null 2>&1; then
  echo "队列已经在运行中，无需重复启动。"
  echo "日志：~/.toutiao-ops/publish-queue.log"
  exit 0
fi

echo "启动排队发布服务（3~8 分钟一条，可关闭此窗口，进程会继续运行）..."
nohup node draft-queue.mjs --min 3 --max-gap 8 --idle 5 >> ~/.toutiao-ops/queue.out.log 2>&1 &
echo "已启动，PID=$!"
echo "查看日志：tail -f ~/.toutiao-ops/publish-queue.log"

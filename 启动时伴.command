#!/bin/zsh
set -eu
cd "${0:A:h}"
port="${PORT:-4317}"
url="http://127.0.0.1:$port"
ready() {
  curl --noproxy '*' -fsS --max-time 1 "$url/api/health" 2>/dev/null | /usr/bin/grep -q '"app":"viki"'
}
if ready; then
  open "$url"
  exit 0
fi
runtime="$(command -v node || true)"
if [[ -z "$runtime" && -x '/Applications/ChatGPT.app/Contents/Resources/node' ]]; then
  runtime='/Applications/ChatGPT.app/Contents/Resources/node'
fi
if [[ -z "$runtime" ]]; then
  echo '启动时伴需要 Node.js 24 或更高版本。'
  exit 1
fi
"$runtime" --env-file-if-exists=.env server/main.ts &
child=$!
trap 'kill "$child" 2>/dev/null || true' EXIT
for attempt in {1..50}; do
  if ready; then
    open "$url"
    echo '时伴已打开。保持此窗口开启，按 Ctrl+C 结束服务。'
    wait "$child"
    exit $?
  fi
  if ! kill -0 "$child" 2>/dev/null; then wait "$child"; exit $?; fi
  sleep 0.2
done
echo '启动超时，请查看上方服务输出。'
exit 1

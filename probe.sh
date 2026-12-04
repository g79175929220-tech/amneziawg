#!/usr/bin/env bash
# Проверочный сервер в России для панели AmneziaWG.
#
# Панель раз в 5 минут спрашивает этот сервер, открываются ли отсюда её серверы, и пишет
# в Telegram, если какой-то адрес перестал открываться (заблокирован). Здесь ставится только
# маленький агент /usr/local/sbin/awg-probe; ключ панели ограничен вызовом агента —
# ни shell, ни проброса портов он не даёт. Ничего, кроме authorized_keys, не меняется.
#
#   sudo bash probe.sh "ssh-ed25519 AAAA... awg-panel"   ключ — в панели: Настройки → Проверка из России
#   sudo bash probe.sh --remove                          убрать агент и ключ панели
set -euo pipefail

AGENT=/usr/local/sbin/awg-probe
AUTH=/root/.ssh/authorized_keys
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() { echo -e "\e[1;32m==>\e[0m $*"; }
die() { echo -e "\e[1;31m!!\e[0m $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "Запустите от имени root"

drop_key_lines() {    # убрать строки authorized_keys с агентом проверки
  [[ -f $AUTH ]] || return 0
  grep -vF "command=\"$AGENT\"" "$AUTH" > "$AUTH.new" || true
  cat "$AUTH.new" > "$AUTH"; rm -f "$AUTH.new"
}

if [[ "${1:-}" == "--remove" ]]; then
  drop_key_lines
  rm -f "$AGENT"
  log "Агент проверки и ключ панели убраны"
  exit 0
fi

KEY=$(echo "${1:-}" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
[[ "$KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+ ]] && ssh-keygen -lf <(echo "$KEY") >/dev/null 2>&1 \
  || die "Укажите ключ панели: sudo bash probe.sh \"ssh-ed25519 AAAA... awg-panel\" (Настройки → Проверка из России)"
BODY=$(echo "$KEY" | awk '{print $2}')
# Тот же ключ уже стоит здесь для другого (например, это ещё и сервер панели) — не перезаписываем.
if [[ -f $AUTH ]] && grep -F "$BODY" "$AUTH" | grep -vqF "command=\"$AGENT\""; then
  die "Этот ключ панели уже есть в $AUTH для другой команды (сервер панели?) — выберите для проверки другой сервер"
fi
command -v ssh-keyscan >/dev/null || die "Нет ssh-keyscan — поставьте openssh-client"

install -m 0755 "$SRC_DIR/node/awg-probe" "$AGENT"
sed -i 's/\r$//' "$AGENT"
install -d -m 700 /root/.ssh; touch "$AUTH"; chmod 600 "$AUTH"
drop_key_lines
echo "command=\"$AGENT\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $KEY" >> "$AUTH"
"$AGENT" version >/dev/null

IP=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')
echo
log "Готово! В панели: Настройки → Проверка из России → сервер root@$IP → «Проверить сейчас»."

#!/usr/bin/env bash
# Наблюдение за панелью, которая стоит в другом месте (например, дома): если она не отвечает
# 10 минут подряд — сообщение в Telegram, когда снова отвечает — ещё одно. Ставится на
# VPN-сервер (там, где panel-proxy.sh). Сама панель о своём отключении сообщить не может.
#
#   printf '%s\n%s\n' ТОКЕН_БОТА CHAT_ID | sudo bash panel-watch.sh https://127.0.0.1:8443/login
#   sudo bash panel-watch.sh               — обновить скрипт, токен и чат прежние
#   sudo bash panel-watch.sh --remove
# Токен и чат — те же, что в панели (Настройки → Telegram); читаются из stdin, чтобы не
# попадать в историю команд и список процессов (curl получает адрес с токеном тоже из stdin).
#
# Проверка (её запускает таймер): panel-watch.sh check
set -euo pipefail

CONF=/etc/awg-panel-watch.conf
STATE=/var/lib/awg-panel-watch
BIN=/usr/local/sbin/awg-panel-watch
EVERY=60            # секунд между проверками
FAILS=${PANEL_WATCH_FAILS:-10}   # подряд неудачных проверок до сообщения (~10 минут)

send() {
  if [[ -n "${PANEL_WATCH_DRY:-}" ]]; then echo "[сообщение] $1"; return 0; fi
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TOKEN" |
    curl -fsS -m 20 -o /dev/null -K - \
    --data-urlencode "chat_id=$CHAT" --data-urlencode "parse_mode=HTML" \
    --data-urlencode "text=$1"
}

mins() { local m=$(( $1 / 60 )); if (( m >= 120 )); then echo "$(( m / 60 )) ч $(( m % 60 )) мин"; else echo "$m мин"; fi; }

check() {
  . "$CONF"
  mkdir -p "$STATE"
  local fails=0 down=0 since=0
  [[ -f $STATE/state ]] && . "$STATE/state"
  local code ok=0
  # Ответ считается, только если запрос завершился целиком (curl без ошибки).
  code=$(curl -sk -m 15 -o /dev/null -w '%{http_code}' -H "Host: ${HOST:-localhost}" "$URL") && ok=1 || true
  if (( ok )) && [[ "$code" =~ ^(200|302)$ ]]; then
    if (( down )); then
      send "🟢 <b>Панель снова отвечает</b> (${HOST:-$URL}). Не отвечала $(mins $(( $(date +%s) - since )))." || return 0
    fi
    fails=0 down=0 since=0
  else
    (( fails == 0 )) && since=$(date +%s)
    fails=$(( fails + 1 ))
    if (( fails >= FAILS && ! down )); then
      send "🔴 <b>Панель не отвечает</b> уже $(mins $(( $(date +%s) - since ))) (${HOST:-$URL}, ответ: ${code:-нет}).
VPN у клиентов работает, недоступна только панель. Возможные причины: дома нет света или интернета, выключена виртуальная машина, оборвался служебный туннель." \
        && down=1
    fi
  fi
  printf 'fails=%s\ndown=%s\nsince=%s\n' "$fails" "$down" "$since" > "$STATE/state"
}

if [[ "${1:-}" == "check" ]]; then
  check
  exit 0
fi
if [[ "${1:-}" == "test" ]]; then
  . "$CONF"
  send "✅ Наблюдение за панелью включено (${HOST:-$URL}): если она перестанет отвечать дольше $FAILS минут, придёт сообщение."
  exit 0
fi

[[ $EUID -eq 0 ]] || { echo "Запустите от имени root"; exit 1; }

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now awg-panel-watch.timer 2>/dev/null || true
  rm -f /etc/systemd/system/awg-panel-watch.{service,timer} "$BIN" "$CONF"
  rm -rf "$STATE"
  systemctl daemon-reload
  echo "Наблюдение за панелью убрано"
  exit 0
fi

TOKEN="" CHAT=""
if [[ ! -t 0 ]]; then read -r TOKEN || true; read -r CHAT || true; fi
if [[ -z $TOKEN && -f $CONF ]]; then            # обновление: токен и чат — из прежней настройки
  OLD_URL=$(. "$CONF"; echo "$URL"); TOKEN=$(. "$CONF"; echo "$TOKEN"); CHAT=$(. "$CONF"; echo "$CHAT")
fi
URL=${1:-${OLD_URL:-https://127.0.0.1:8443/login}}
[[ "$URL" =~ ^https?:// ]] || { echo "Укажите адрес панели, например https://127.0.0.1:8443/login"; exit 1; }
[[ "$TOKEN" =~ ^[0-9]{5,}:[A-Za-z0-9_-]{20,}$ ]] || { echo "Токен бота не прочитан из stdin (первая строка)"; exit 1; }
[[ "$CHAT" =~ ^-?[0-9]+$|^@[A-Za-z0-9_]+$ ]] || { echo "chat_id не прочитан из stdin (вторая строка)"; exit 1; }
# Домен сертификата панели — для заголовка Host и текста сообщений.
HOST=$(openssl x509 -in /etc/awg-panel/tls.crt -noout -subject 2>/dev/null | sed -n 's/.*CN *= *//p' || true)

umask 077
tmp=$(mktemp "$CONF.XXXXXX")
printf 'URL=%q\nTOKEN=%q\nCHAT=%q\nHOST=%q\n' "$URL" "$TOKEN" "$CHAT" "$HOST" > "$tmp"
chmod 600 "$tmp"; chown root:root "$tmp"; mv -f "$tmp" "$CONF"
install -m 755 "$0" "$BIN"
cat > /etc/systemd/system/awg-panel-watch.service <<UNIT
[Unit]
Description=Проверка, что панель AmneziaWG отвечает
After=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN check
UNIT
cat > /etc/systemd/system/awg-panel-watch.timer <<UNIT
[Unit]
Description=Проверка панели AmneziaWG раз в минуту

[Timer]
OnBootSec=2min
OnUnitActiveSec=${EVERY}s

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable -q --now awg-panel-watch.timer
TOKEN=x CHAT=x
echo "Готово: панель $URL проверяется раз в минуту; сообщение — если она не отвечает $FAILS минут"

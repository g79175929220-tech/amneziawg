#!/usr/bin/env bash
# Вход в панель, которая стоит в другом месте (например, дома), через этот сервер.
# Ставится на VPN-сервер с внешним адресом: nginx принимает https на порту панели с
# сертификатом этого сервера (/etc/awg-panel/tls.*, его ставит cert.sh) и передаёт запросы
# по туннелю на панель. Настоящий адрес посетителя панель получает в X-Forwarded-For —
# ограничение попыток входа работает по нему, а не по адресу прокси.
#
#   sudo bash panel-proxy.sh 10.9.0.20:8443 [--port 8443]
#   sudo bash panel-proxy.sh --remove
set -euo pipefail

PORT=8443
TARGET=""
REMOVE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --remove) REMOVE=1; shift ;;
    *) TARGET="$1"; shift ;;
  esac
done

log() { echo -e "\e[1;32m==>\e[0m $*"; }
die() { echo -e "\e[1;31m!!\e[0m $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "Запустите от имени root"

CONF=/etc/nginx/conf.d/awg-panel-proxy.conf
HOOK=/etc/letsencrypt/renewal-hooks/deploy/awg-panel-proxy.sh
MARK=/etc/nginx/.installed-by-awg-panel-proxy

if [[ $REMOVE == 1 ]]; then
  rm -f "$CONF" "$HOOK"
  # nginx не останавливаем: на нём могли появиться и другие сайты.
  if systemctl is-active -q nginx; then
    nginx -t && systemctl reload nginx
  fi
  log "Вход в панель через этот сервер убран"
  [[ -f $MARK ]] && log "nginx ставил этот скрипт. Если на нём нет других сайтов и он не нужен:" \
    "systemctl disable --now nginx; apt-get purge nginx; rm $MARK"
  exit 0
fi

[[ "$TARGET" =~ ^[0-9.]+:[0-9]{1,5}$ ]] || die "Укажите адрес панели: IP:порт, например 10.9.0.20:8443"
timeout 5 bash -c "</dev/tcp/${TARGET%:*}/${TARGET#*:}" 2>/dev/null \
  || die "Панель $TARGET отсюда не отвечает — проверьте туннель до неё"

if ss -Htlnp "sport = :$PORT" | grep -q . && ! ss -Htlnp "sport = :$PORT" | grep -q nginx; then
  die "Порт $PORT/tcp занят: $(ss -Htlnp "sport = :$PORT" | head -1)"
fi
# Порт занят nginx — только если это наш же вход, а не другой сайт.
others=$(grep -rlsE "^[[:space:]]*listen[[:space:]]+([^[:space:];]*:)?$PORT([[:space:];]|$)" \
           /etc/nginx/conf.d /etc/nginx/sites-enabled 2>/dev/null | grep -vxF "$CONF" || true)
[[ -z $others ]] || die "Порт $PORT уже занят другим сайтом nginx: $others"

FRESH=0
if ! command -v nginx >/dev/null; then
  log "Установка nginx"
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends nginx >/dev/null
  touch "$MARK"
  FRESH=1
  # Сайт по умолчанию занимает порт 80, а он нужен certbot для продления сертификата.
  rm -f /etc/nginx/sites-enabled/default
fi

CRT=/etc/awg-panel/tls.crt KEY=/etc/awg-panel/tls.key
if [[ ! -e $CRT || ! -e $KEY ]]; then
  log "Сертификата панели нет — делаю самоподписанный"
  install -d -m 700 /etc/awg-panel
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=awg-panel" \
    -keyout "$KEY" -out "$CRT" 2>/dev/null
  chmod 600 "$KEY"
fi

cat > "$CONF" <<NGINX
# Управляется panel-proxy.sh: вход в панель AmneziaWG, которая стоит на $TARGET.
# В журнал — без одноразовых ссылок на конфиги (/s/<код>): по ним скачивают конфиг.
map \$request_uri \$awg_panel_uri {
    ~^/s/   "/s/***";
    default \$uri;
}
log_format awg_panel '\$remote_addr [\$time_local] "\$request_method \$awg_panel_uri" \$status \$body_bytes_sent';

server {
    listen $PORT ssl;
    listen [::]:$PORT ssl;
    server_name _;
    ssl_certificate     $CRT;
    ssl_certificate_key $KEY;
    ssl_protocols TLSv1.2 TLSv1.3;
    access_log /var/log/nginx/access.log awg_panel;
    client_max_body_size 50m;          # загрузка резервной копии в панель
    # Браузер, пришедший по http на https-порт, — на https.
    error_page 497 =301 https://\$host:\$server_port\$request_uri;

    location / {
        proxy_pass https://$TARGET;
        proxy_ssl_verify off;          # до панели — внутри туннеля, сертификат у неё свой
        proxy_set_header Host \$http_host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 300s;
        proxy_buffering off;
    }
}
NGINX
nginx -t
systemctl enable -q nginx
# Только что поставленный nginx — перезапуск: при reload он не отпускает порт 80 удалённого
# сайта по умолчанию, и certbot не смог бы продлить сертификат.
if [[ $FRESH == 1 ]]; then systemctl restart nginx; else systemctl reload nginx 2>/dev/null || systemctl restart nginx; fi

if [[ -d /etc/letsencrypt ]]; then
  mkdir -p "$(dirname "$HOOK")"
  printf '#!/bin/sh\n# Новый сертификат — в nginx (вход в панель через этот сервер).\nsystemctl reload nginx\n' > "$HOOK"
  chmod 755 "$HOOK"
fi

log "Готово: https://<адрес этого сервера>:$PORT → панель $TARGET"

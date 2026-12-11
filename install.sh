#!/usr/bin/env bash
# Установщик сервера AmneziaWG 3.1 и веб-панели (Ubuntu 20.04+ / Debian 11+).
# Запуск: sudo bash install.sh [--port 51820] [--panel-port 8443] [--endpoint IP]
#                              [--proto 3|2|1] [--iface awg3] [--subnet 10.9.0.0/24]
#                              [--restore awg-backup-....tar.gz]   перенос с другого сервера
#        sudo bash install.sh --node "ssh-ed25519 AAAA... awg-panel"
#                              дополнительный сервер без своей панели: им управляет панель,
#                              чей ключ указан (Настройки → Серверы). Если здесь уже стоит
#                              панель — её VPN остаётся (те же ключи, порт, клиенты), а сама
#                              панель останавливается: дальше этим сервером управляет другая
#        sudo bash install.sh --restore копия.tar.gz --remote-main root@IP
#                              только панель (например, дома): основной VPN-сервер из копии
#                              остаётся на своей машине, панель управляет им по SSH
#
# AmneziaWG 3.1 ставится изолированно в /opt/awg3 (userspace amneziawg-go + awg-tools 3.1),
# конфиги — в /etc/awg3, юнит — awg3-quick@. Системные awg/awg-quick, модуль ядра и уже
# работающие туннели (например, AmneziaWG 2.0 на хосте или в Docker) не затрагиваются.
# Если интерфейс, порт или подсеть заняты, скрипт сам подберёт свободные.
set -euo pipefail

AWG_GO_TAG=v3.1.20260828
AWG_TOOLS_TAG=v3.1.20260812
PREFIX=/opt/awg3
CONF_DIR=/etc/awg3

AWG_PORT=51820
PANEL_PORT=8443
ENDPOINT=""
PROTO=3
IFACE=""
SUBNET=""
RESTORE=""
NODE_KEY=""
REMOTE_MAIN=""
BUILD_ONLY=0
USER_PORT=0
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) AWG_PORT="$2"; USER_PORT=1; shift 2 ;;
    --panel-port) PANEL_PORT="$2"; shift 2 ;;
    --endpoint) ENDPOINT="$2"; shift 2 ;;
    --proto) PROTO="$2"; shift 2 ;;
    --iface) IFACE="$2"; shift 2 ;;
    --subnet) SUBNET="$2"; shift 2 ;;
    --restore) RESTORE="$(realpath "$2")"; shift 2 ;;
    --node) NODE_KEY="$2"; shift 2 ;;
    --remote-main) REMOTE_MAIN="$2"; shift 2 ;;
    --build-only) BUILD_ONLY=1; shift ;;   # только AmneziaWG 3.1 и юнит awg3-quick@ (для wg-simple.sh --awg)
    *) echo "Неизвестный параметр: $1"; exit 1 ;;
  esac
done

log() { echo -e "\e[1;32m==>\e[0m $*"; }
warn() { echo -e "\e[1;33m!!\e[0m $*"; }
[[ $EUID -eq 0 ]] || { echo "Запустите от имени root"; exit 1; }
[[ -c /dev/net/tun ]] || { echo "Нет /dev/net/tun — включите TUN/TAP в панели хостинга"; exit 1; }

export DEBIAN_FRONTEND=noninteractive
# needrestart в Ubuntu 22.04+ после apt сам перезапускает службы с обновлёнными
# библиотеками — в т.ч. Docker с контейнерами AmneziaWG 2.0. Только выводим список.
export NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1
STATE=/etc/awg-panel/state.json

log "Установка базовых пакетов"
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl iptables iproute2 openssl \
  python3 python3-venv python3-pip git make gcc libc6-dev

# ---------------------------------------------------------------- AmneziaWG 3.1
install_go() {
  if command -v go >/dev/null && go version | grep -qE 'go1\.(2[5-9]|[3-9][0-9])'; then return; fi
  if [[ -x /usr/local/go/bin/go ]] && /usr/local/go/bin/go version | grep -qE 'go1\.(2[5-9]|[3-9][0-9])'; then
    export PATH=/usr/local/go/bin:$PATH; return
  fi
  log "Установка Go (нужен для сборки amneziawg-go)"
  local arch gover base ok=0
  arch=$(dpkg --print-architecture)
  # Сайты Google (go.dev, dl.google.com) из части российских сетей не открываются —
  # поэтому таймауты и зеркала: golang.google.cn, mirrors.aliyun.com.
  gover=$(curl -fsSL --connect-timeout 10 --max-time 20 "https://go.dev/VERSION?m=text" 2>/dev/null | head -1 \
       || curl -fsSL --connect-timeout 10 --max-time 20 "https://golang.google.cn/VERSION?m=text" 2>/dev/null | head -1 || true)
  [[ "$gover" =~ ^go1\.[0-9]+(\.[0-9]+)?$ ]] || gover=go1.25.0
  for base in https://go.dev/dl https://golang.google.cn/dl https://mirrors.aliyun.com/golang; do
    log "Скачиваю $gover с ${base%%/dl}"
    if curl -fL --connect-timeout 10 --speed-limit 51200 --speed-time 20 -o /tmp/go.tgz "$base/${gover}.linux-${arch}.tar.gz" 2>/dev/null \
       && tar -tzf /tmp/go.tgz >/dev/null 2>&1; then ok=1; break; fi
    warn "Не получилось, пробую другое зеркало"
  done
  [[ $ok == 1 ]] || { echo "Не удалось скачать Go ни с одного зеркала — проверьте доступ сервера в интернет"; exit 1; }
  rm -rf /usr/local/go
  tar -C /usr/local -xzf /tmp/go.tgz; rm -f /tmp/go.tgz
  export PATH=/usr/local/go/bin:$PATH
}

# Сборка Go на сервере с 1 ГБ памяти без подкачки может быть убита OOM-killer'ом.
# На время сборки добавляем временный swap-файл и потом убираем его.
TMP_SWAP=/swapfile-awg-build
add_build_swap() {
  local mem_kb swap_kb
  mem_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo)
  swap_kb=$(awk '/^SwapTotal:/{print $2}' /proc/meminfo)
  if (( mem_kb < 1600000 && swap_kb < 512000 )) && [[ ! -e $TMP_SWAP ]]; then
    log "Мало памяти ($((mem_kb / 1024)) МБ) — временный файл подкачки 1 ГБ на время сборки"
    if fallocate -l 1G "$TMP_SWAP" 2>/dev/null || dd if=/dev/zero of="$TMP_SWAP" bs=1M count=1024 status=none; then
      chmod 600 "$TMP_SWAP" && mkswap "$TMP_SWAP" >/dev/null && swapon "$TMP_SWAP" \
        || { warn "Не удалось включить подкачку — пробую собрать без неё"; rm -f "$TMP_SWAP"; }
    fi
  fi
}
remove_build_swap() {
  if [[ -e $TMP_SWAP ]]; then swapoff "$TMP_SWAP" 2>/dev/null || true; rm -f "$TMP_SWAP"; fi
}

build_awg3() {
  local build; build=$(mktemp -d)
  add_build_swap
  trap remove_build_swap EXIT
  install_go
  export GOPROXY="https://proxy.golang.org|https://goproxy.cn|https://goproxy.io|direct" GOSUMDB=sum.golang.org
  log "Сборка amneziawg-go $AWG_GO_TAG"
  git clone -q --depth 1 -b "$AWG_GO_TAG" https://github.com/amnezia-vpn/amneziawg-go "$build/go"
  make -C "$build/go" >/dev/null
  log "Сборка amneziawg-tools $AWG_TOOLS_TAG"
  git clone -q --depth 1 -b "$AWG_TOOLS_TAG" https://github.com/amnezia-vpn/amneziawg-tools "$build/tools"
  make -C "$build/tools/src" >/dev/null

  install -d "$PREFIX/bin"
  install -m 0755 "$build/go/amneziawg-go" "$PREFIX/bin/amneziawg-go"
  install -m 0755 "$build/tools/src/wg" "$PREFIX/bin/awg"
  install -m 0755 "$build/tools/src/wg-quick/linux.bash" "$PREFIX/bin/awg-quick"
  # Всегда используем userspace amneziawg-go 3.1: модуль ядра на хосте может быть
  # старой версии (2.0) и не понимает параметры 3.x.
  python3 - "$PREFIX/bin/awg-quick" <<'PY'
import re, sys
p = sys.argv[1]
s = open(p).read()
s, n = re.subn(r"add_if\(\) \{.*?\n\}\n",
               'add_if() {\n\tcmd amneziawg-go "$INTERFACE"\n}\n', s, count=1, flags=re.S)
if n != 1:
    sys.exit("не удалось пропатчить awg-quick")
open(p, "w").write(s)
PY
  echo "$AWG_GO_TAG $AWG_TOOLS_TAG" > "$PREFIX/VERSION"
  rm -rf "$build"
  remove_build_swap
  trap - EXIT
}

if [[ "$(cat "$PREFIX/VERSION" 2>/dev/null)" == "$AWG_GO_TAG $AWG_TOOLS_TAG" ]]; then
  log "AmneziaWG 3.1 уже собран в $PREFIX"
else
  build_awg3
fi
"$PREFIX/bin/awg" --version || true

cat > /etc/systemd/system/awg3-quick@.service <<UNIT
[Unit]
Description=AmneziaWG 3.1 (userspace) для %I
After=network-online.target nss-lookup.target
Wants=network-online.target nss-lookup.target

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=PATH=$PREFIX/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=WG_ENDPOINT_RESOLUTION_RETRIES=infinity
ExecStart=$PREFIX/bin/awg-quick up $CONF_DIR/%i.conf
ExecStop=$PREFIX/bin/awg-quick down $CONF_DIR/%i.conf

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
if [[ $BUILD_ONLY == 1 ]]; then
  log "AmneziaWG 3.1 установлен в $PREFIX, юнит awg3-quick@"
  exit 0
fi

# ---------------------------------------------------- соседство с другими туннелями
# Порт занят, если его слушает процесс или его публикует Docker (контейнеры Amnezia):
# правило DNAT Docker есть, даже когда docker-proxy отключён и ss порт не видит.
udp_busy() {
  ss -Huln "sport = :$1" | grep -q . && return 0
  iptables -t nat -S DOCKER 2>/dev/null | grep -E -- "-p udp" | grep -qE -- "--dport $1( |\$)"
}
tcp_busy() { ss -Htln "sport = :$1" | grep -q .; }
iface_taken() {
  ip link show "$1" >/dev/null 2>&1 || [[ -f "/etc/amnezia/amneziawg/$1.conf" ]] \
    || [[ -f "/etc/wireguard/$1.conf" ]]
}

# ------------------------------------------- дополнительный сервер под управлением панели
if [[ -n "$NODE_KEY" ]]; then
  NODE_KEY=$(echo "$NODE_KEY" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  [[ "$NODE_KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+ ]] && ssh-keygen -lf <(echo "$NODE_KEY") >/dev/null 2>&1 \
    || { echo "Ключ панели не похож на ssh-ed25519 ... — скопируйте его целиком из Настройки → Серверы"; exit 1; }
  NODE_CONF=/etc/awg-node.conf
  if [[ -f $NODE_CONF ]]; then
    . $NODE_CONF; AWG_PORT=$PORT
    log "Сервер уже подключался к панели: интерфейс $IFACE, порт $AWG_PORT"
  elif [[ -f $STATE ]]; then
    # Здесь работала панель: её VPN становится сервером под управлением другой панели
    # (перенесённой из копии) — интерфейс, порт и конфиг те же, клиенты не замечают.
    IFACE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["iface"])' "$STATE")
    AWG_PORT=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["port"])' "$STATE")
    log "Здесь работала панель: её туннель $IFACE (порт $AWG_PORT) остаётся, панель останавливается"
    systemctl disable --now awg-panel 2>/dev/null || true
  else
    if [[ -z "$IFACE" ]]; then
      i=3; while iface_taken "awg$i"; do i=$((i+1)); done; IFACE="awg$i"
    elif iface_taken "$IFACE"; then
      echo "Интерфейс $IFACE уже занят. Укажите другой, например --iface awg4"; exit 1
    fi
    if udp_busy "$AWG_PORT"; then
      if [[ $USER_PORT == 1 ]]; then echo "UDP-порт $AWG_PORT уже занят"; exit 1; fi
      while udp_busy "$AWG_PORT"; do AWG_PORT=$((AWG_PORT+1)); done
      warn "UDP-порт занят, беру свободный: $AWG_PORT"
    fi
  fi
  echo "net.ipv4.ip_forward = 1" > /etc/sysctl.d/99-amneziawg.conf
  sysctl -qw net.ipv4.ip_forward=1
  WAN=$(ip -4 route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')
  install -d -m 700 "$CONF_DIR"
  printf 'IFACE=%s\nPORT=%s\nWAN=%s\n' "$IFACE" "$AWG_PORT" "$WAN" > $NODE_CONF
  install -m 0755 "$SRC_DIR/node/awg-node" /usr/local/sbin/awg-node
  # Ключ панели: только вызов агента — без shell, проброса портов и т.п.
  install -d -m 700 /root/.ssh; touch /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys
  BODY=$(echo "$NODE_KEY" | awk '{print $2}')
  grep -vF "$BODY" /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.new || true
  echo "command=\"/usr/local/sbin/awg-node\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $NODE_KEY" \
    >> /root/.ssh/authorized_keys.new
  mv /root/.ssh/authorized_keys.new /root/.ssh/authorized_keys
  if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow "$AWG_PORT/udp"; fi
  IP=$(curl -4 -fsS --max-time 5 https://api.ipify.org || ip -4 addr show "$WAN" | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}')
  echo
  log "Готово! Сервер ждёт панель."
  echo "  AmneziaWG 3.1: интерфейс $IFACE, UDP-порт $AWG_PORT (откройте его в файрволе хостинга)"
  echo "  В панели: Настройки → Серверы → Добавить, адрес: $IP"
  echo "  Туннель поднимется, когда панель пришлёт конфиг. Своей панели здесь нет."
  exit 0
fi

if [[ -n "$RESTORE" ]]; then
  [[ -f "$RESTORE" ]] || { echo "Файл копии не найден: $RESTORE"; exit 1; }
  log "Восстановление из копии $(basename "$RESTORE")"
  if [[ -f "$STATE" ]]; then
    # Здесь уже есть панель — сначала сохраняем её текущее состояние.
    log "На сервере уже есть клиенты — сохраняю их копию перед восстановлением"
    AWG_PANEL_DIR=/etc/awg-panel python3 "$SRC_DIR/panel/jobs.py" backup
  fi
  AWG_PANEL_DIR=/etc/awg-panel python3 "$SRC_DIR/panel/jobs.py" restore "$RESTORE"
fi

if [[ -n "$REMOTE_MAIN" ]]; then
  [[ -f "$STATE" ]] || { echo "--remote-main — только вместе с --restore копия.tar.gz (или поверх уже перенесённой панели)"; exit 1; }
  [[ "$REMOTE_MAIN" =~ ^([a-z_][a-z0-9_-]*@)?[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "--remote-main: укажите root@IP или root@IP:порт"; exit 1; }
  python3 - "$STATE" "$REMOTE_MAIN" <<'PY'
import json, os, sys
p, ssh = sys.argv[1], sys.argv[2]
st = json.load(open(p))
st["server"]["ssh"] = ssh
tmp = p + ".tmp"
with open(tmp, "w") as f:
    json.dump(st, f, indent=2, ensure_ascii=False)
os.chmod(tmp, 0o600)
os.replace(tmp, p)
PY
fi
# Основной VPN-сервер на другой машине — здесь только панель: свой туннель не поднимаем.
REMOTE=""
[[ -f "$STATE" ]] && REMOTE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"].get("ssh",""))' "$STATE")
[[ -n "$REMOTE" ]] && log "Основной VPN-сервер — $REMOTE (по SSH), здесь только панель"

log "Проверка, что не мешаем существующим туннелям"
if command -v docker >/dev/null && docker ps --format '{{.Names}}' 2>/dev/null | grep -qi amnezia; then
  warn "Найдены Docker-контейнеры Amnezia: $(docker ps --format '{{.Names}}' | grep -i amnezia | tr '\n' ' ')— они продолжат работать"
fi
for ifc in $(ip -o link show | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -E '^(awg|wg|amn)' || true); do
  warn "Уже есть интерфейс $ifc — его не трогаю"
done

if [[ -f "$STATE" ]]; then
  # Повторный запуск: оставляем прежние интерфейс/порт/подсеть.
  IFACE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["iface"])' "$STATE")
else
  if [[ -z "$IFACE" ]]; then
    i=3; while iface_taken "awg$i"; do i=$((i+1)); done
    IFACE="awg$i"
  elif iface_taken "$IFACE"; then
    echo "Интерфейс $IFACE уже занят другим туннелем. Укажите другой, например --iface awg4"; exit 1
  fi
  if udp_busy "$AWG_PORT"; then
    if [[ $USER_PORT == 1 ]]; then echo "UDP-порт $AWG_PORT уже занят"; exit 1; fi
    while udp_busy "$AWG_PORT"; do AWG_PORT=$((AWG_PORT+1)); done
    warn "UDP-порт занят, беру свободный: $AWG_PORT"
  fi
  # Подсеть, не пересекающаяся с адресами и маршрутами сервера.
  SUBNET=$(python3 - "$SUBNET" <<'PY'
import ipaddress, subprocess, sys
used = []
for cmd in (["ip", "-4", "-o", "addr"], ["ip", "-4", "route"]):
    for tok in subprocess.run(cmd, capture_output=True, text=True).stdout.split():
        try:
            used.append(ipaddress.ip_network(tok, strict=False))
        except ValueError:
            pass
used = [n for n in used if n.prefixlen > 0]
want = sys.argv[1]
cands = [want] if want else [f"10.{i}.0.0/24" for i in range(9, 250)]
for c in cands:
    net = ipaddress.ip_network(c, strict=False)
    if not any(net.overlaps(u) for u in used):
        print(net); break
else:
    sys.exit("Подсеть %s пересекается с существующей" % want if want else "Нет свободной подсети")
PY
)
fi
if ! systemctl is-active -q awg-panel; then
  while tcp_busy "$PANEL_PORT"; do PANEL_PORT=$((PANEL_PORT+1)); done
fi

WAN=$(ip -4 route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')
if [[ -n "$REMOTE" ]]; then
  # Адрес панели — в локальной сети этой машины.
  ENDPOINT=$(ip -4 addr show "$WAN" | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}')
else
log "Включение пересылки IP-пакетов"
cat > /etc/sysctl.d/99-amneziawg.conf <<SYSCTL
net.ipv4.ip_forward = 1
SYSCTL
# Только этот параметр: sysctl --system перечитал бы все файлы и мог сбросить значения,
# выставленные Docker на лету.
sysctl -qw net.ipv4.ip_forward=1
fi

[[ -n "$ENDPOINT" ]] || ENDPOINT=$(curl -4 -fsS --max-time 5 https://api.ipify.org || ip -4 addr show "$WAN" | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}')
log "Внешний интерфейс: $WAN, адрес сервера: $ENDPOINT"

# ------------------------------------------------------------------------ панель
log "Установка панели в /opt/awg-panel"
install -d /opt/awg-panel /etc/awg-panel "$CONF_DIR"
chmod 700 /etc/awg-panel "$CONF_DIR"
cp -r "$SRC_DIR/panel/." /opt/awg-panel/
python3 -m venv /opt/awg-panel/venv
/opt/awg-panel/venv/bin/pip install -q --upgrade pip
/opt/awg-panel/venv/bin/pip install -q -r /opt/awg-panel/requirements.txt

# XRay (VLESS + Reality) — включается в панели (Настройки → XRay) для мобильных сетей, где
# режут UDP. Здесь только программа и юнит; не скачался — панель работает без XRay.
install_xray() {
  if [[ ! -x /usr/local/bin/xray ]]; then
    log "Загрузка XRay"
    local t u want got; t=$(mktemp -d)
    case "$(uname -m)" in aarch64|arm64) u=Xray-linux-arm64-v8a.zip ;; *) u=Xray-linux-64.zip ;; esac
    u=https://github.com/XTLS/Xray-core/releases/latest/download/$u
    if curl -fsSL --connect-timeout 10 --max-time 180 --retry 2 -o "$t/x.zip" "$u" \
       && curl -fsSL --connect-timeout 10 --max-time 30 -o "$t/x.dgst" "$u.dgst"; then
      want=$(awk -F'= ' '/^SHA2-256/{print $2}' "$t/x.dgst"); got=$(sha256sum "$t/x.zip" | awk '{print $1}')
      if [[ -n "$want" && "$want" == "$got" ]] \
         && python3 -c "import zipfile,sys;zipfile.ZipFile(sys.argv[1]).extract('xray',sys.argv[2])" "$t/x.zip" "$t"; then
        install -m 755 "$t/xray" /usr/local/bin/xray
      else
        warn "XRay: архив повреждён — пропускаю (панель работает без XRay)"
      fi
    else
      warn "XRay: не удалось скачать с GitHub — пропускаю (панель работает без XRay)"
    fi
    rm -rf "$t"
  fi
  if [[ -x /usr/local/bin/xray ]]; then
    [[ -d /usr/local/etc/xray ]] || install -d -m 750 -g nogroup /usr/local/etc/xray
    # Юнит XRay, поставленного не панелью (свой конфиг, свои пользователи), не перезаписываем.
    local unit=/etc/systemd/system/xray.service
    if [[ ! -f $unit ]] || grep -q "awg-panel" $unit; then
      install -m 0644 "$SRC_DIR/systemd/xray.service" $unit
      systemctl daemon-reload
    fi
  fi
}
[[ -n "$REMOTE" ]] || install_xray

export PATH="$PREFIX/bin:$PATH" AWG_CONF_DIR="$CONF_DIR" AWG_SERVICE="awg3-quick@{iface}"
PANEL_PY="/opt/awg-panel/venv/bin/python /opt/awg-panel/app.py"

if [[ -n "$REMOTE" ]]; then
  log "Свой туннель здесь не нужен: конфиг основного сервера панель отправит на $REMOTE"
else
if [[ -n "$RESTORE" ]]; then
  # Новый сервер: другой внешний интерфейс и, возможно, IP (если Endpoint был IP, а не домен).
  /opt/awg-panel/venv/bin/python /opt/awg-panel/jobs.py fixup --public-ip "$ENDPOINT" --wan "$WAN"
fi

$PANEL_PY init --endpoint "$ENDPOINT" --port "$AWG_PORT" --wan "$WAN" --proto "$PROTO" \
  --iface "$IFACE" ${SUBNET:+--subnet "$SUBNET"}
AWG_PORT=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["port"])' "$STATE")
SUBNET=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["subnet"])' "$STATE")
PROTO=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"]["proto"])' "$STATE")

systemctl enable "awg3-quick@$IFACE" >/dev/null 2>&1
if systemctl is-active -q "awg3-quick@$IFACE" && [[ -z "$RESTORE" ]]; then
  # Повторный запуск (обновление): применяем конфиг без перезапуска — клиенты не отключаются.
  log "Туннель awg3-quick@$IFACE уже работает — применяю конфиг без перезапуска"
  $PANEL_PY apply || systemctl restart "awg3-quick@$IFACE"
else
  log "Запуск awg3-quick@$IFACE"
  if ! systemctl restart "awg3-quick@$IFACE"; then
    journalctl -u "awg3-quick@$IFACE" --no-pager -n 30; exit 1
  fi
fi
fi

if [[ ! -f /etc/awg-panel/panel.json ]]; then
  PANEL_PASS=$(openssl rand -base64 18 | tr -d '/+=' | head -c 20)
  $PANEL_PY set-password --username admin "$PANEL_PASS"
else
  PANEL_PASS="(не изменён — используйте прежний)"
fi

if [[ ! -f /etc/awg-panel/tls.crt ]]; then
  log "Генерация самоподписанного TLS-сертификата"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$ENDPOINT" \
    -addext "subjectAltName=IP:$ENDPOINT" \
    -keyout /etc/awg-panel/tls.key -out /etc/awg-panel/tls.crt 2>/dev/null \
  || openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$ENDPOINT" \
    -keyout /etc/awg-panel/tls.key -out /etc/awg-panel/tls.crt 2>/dev/null
  chmod 600 /etc/awg-panel/tls.key
fi

if [[ -f /etc/awg-panel/panel.env ]] && systemctl is-active -q awg-panel; then
  PANEL_PORT=$(sed -n 's/^PANEL_BIND=.*://p' /etc/awg-panel/panel.env)
fi
cat > /etc/awg-panel/panel.env <<ENV
PANEL_BIND=0.0.0.0:$PANEL_PORT
PATH=$PREFIX/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
AWG_CONF_DIR=$CONF_DIR
AWG_SERVICE=awg3-quick@{iface}
ENV
install -m 0644 "$SRC_DIR/systemd/awg-panel.service" /etc/systemd/system/awg-panel.service
systemctl daemon-reload
systemctl enable awg-panel >/dev/null 2>&1
systemctl restart awg-panel

if command -v ufw >/dev/null && ufw status | grep -q active; then
  [[ -n "$REMOTE" ]] || ufw allow "$AWG_PORT/udp"
  ufw allow "$PANEL_PORT/tcp"
fi

echo
log "Готово!"
if [[ -n "$REMOTE" ]]; then
  echo "  AmneziaWG:  на $REMOTE (управляется отсюда по SSH)"
else
  echo "  AmneziaWG:  $ENDPOINT:$AWG_PORT/udp (протокол $PROTO.x, интерфейс $IFACE, подсеть $SUBNET)"
fi
echo "  Панель:     https://$ENDPOINT:$PANEL_PORT"
echo "  Логин:      admin"
echo "  Пароль:     $PANEL_PASS"
echo "  (сертификат самоподписанный — браузер покажет предупреждение)"

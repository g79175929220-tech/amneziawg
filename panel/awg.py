"""Управление AmneziaWG: ключи, конфиги, параметры обфускации, текущий статус."""
import fcntl
import hashlib
import ipaddress
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import uuid

STATE_DIR = os.environ.get("AWG_PANEL_DIR", "/etc/awg-panel")
STATE_FILE = os.path.join(STATE_DIR, "state.json")
CONF_DIR = os.environ.get("AWG_CONF_DIR", "/etc/awg3")
# Шаблон systemd-юнита, поднимающего интерфейс ({iface} подставляется).
SERVICE = os.environ.get("AWG_SERVICE", "awg3-quick@{iface}")

class _StateLock:
    """Блокировка state.json: между потоками (RLock) и между процессами (flock),
    чтобы фоновый учёт трафика и консольные команды не затирали изменения друг друга."""

    def __init__(self):
        self._rlock = threading.RLock()
        self._depth = 0
        self._fd = None

    def __enter__(self):
        self._rlock.acquire()
        if self._depth == 0:
            os.makedirs(STATE_DIR, exist_ok=True)
            self._fd = os.open(os.path.join(STATE_DIR, ".lock"), os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(self._fd, fcntl.LOCK_EX)
        self._depth += 1
        return self

    def __exit__(self, *exc):
        self._depth -= 1
        if self._depth == 0:
            fcntl.flock(self._fd, fcntl.LOCK_UN)
            os.close(self._fd)
            self._fd = None
        self._rlock.release()


_lock = _StateLock()

# Параметры, которые понимает каждая версия протокола.
#   1 -> AmneziaWG 1.x: Jc/Jmin/Jmax, S1/S2, H1-H4 (одиночные значения)
#   2 -> AmneziaWG 2.x: + S3/S4, H1-H4 как диапазоны, I1-I5 сигнатурные пакеты
PARAMS_V1 = ["Jc", "Jmin", "Jmax", "S1", "S2", "H1", "H2", "H3", "H4"]
#   3 -> AmneziaWG 3.x: + HeaderProtectionKey (шифрование заголовков, S1-S4 >= 12),
#        ContentPaddingAddition, RandomTrailers (3.1), DisableCookies (3.1)
PARAMS_V2 = PARAMS_V1 + ["S3", "S4", "I1", "I2", "I3", "I4", "I5"]
PARAMS_V3 = PARAMS_V2 + ["HeaderProtectionKey", "ContentPaddingAddition",
                         "RandomTrailers", "DisableCookies"]
# Параметры только для сервера — в клиентский конфиг не попадают.
SERVER_ONLY = {"DisableCookies"}
# Только для клиента: сигнатурные пакеты I1-I5 шлёт тот, кто начинает рукопожатие.
# В конфиге сервера их не пишем — так же делает AmneziaVPN.
CLIENT_ONLY = {"I1", "I2", "I3", "I4", "I5"}

# Первый пакет перед рукопожатием — под видом ответа DNS (как в AmneziaVPN 2.0).
# С ним и мелким «мусором» (Jmin/Jmax 10–60 байт) AmneziaWG проходит мобильный интернет МТС,
# где большой мусор (до 1000 байт) и пустой I1 глушатся (проверено 27.11.2026).
DNS_I1 = ("<r 2><b 0x858000010001000000000669636c6f756403636f6d0000010001"
          "c00c000100010000105a00044d583737>")


def small_junk(p, proto):
    """Мелкий мусор и I1 в параметрах обфускации p. Эти параметры клиентские: сервер их
    не проверяет, менять можно без перевыдачи конфигов остальным."""
    jmin = _rand(10, 20)
    p.update({"Jc": _rand(4, 8), "Jmin": jmin, "Jmax": _rand(jmin + 20, 60)})
    if proto >= 2:
        p["I1"] = DNS_I1
    return p


def params_for(proto):
    return {1: PARAMS_V1, 2: PARAMS_V2}.get(proto, PARAMS_V3)


# Таймаут внешних команд: зависший awg не должен навсегда занять блокировку state.json.
CMD_TIMEOUT = 30


def run(cmd, inp=None, check=True):
    try:
        res = subprocess.run(cmd, input=inp, capture_output=True, text=True, timeout=CMD_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{' '.join(cmd)}: не ответил за {CMD_TIMEOUT} с") from None
    if check and res.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)}: {res.stderr.strip() or res.stdout.strip()}")
    return res.stdout.strip()


def genkey():
    priv = run(["awg", "genkey"])
    pub = run(["awg", "pubkey"], inp=priv + "\n")
    return priv, pub


def genpsk():
    return run(["awg", "genpsk"])


def _rand(lo, hi):
    return lo + secrets.randbelow(hi - lo + 1)


def gen_obfuscation(proto):
    p = {}
    # S1 + 56 не должно равняться S2, иначе пакеты init и response будут одного размера.
    # Для защиты заголовков в 3.x все S1-S4 должны быть не меньше 12.
    while True:
        s1, s2 = _rand(15, 150), _rand(15, 150)
        if s1 + 56 != s2:
            break
    p["S1"], p["S2"] = s1, s2
    if proto >= 2:
        p["S3"] = _rand(12 if proto >= 3 else 8, 64)
        p["S4"] = _rand(12, 32) if proto >= 3 else _rand(1, 16)
        # Четыре непересекающихся диапазона заголовков в 32-битном пространстве.
        span = (2**31 - 1000) // 4
        for i in range(4):
            base = 1000 + i * span
            lo = base + secrets.randbelow(span // 2)
            hi = lo + _rand(1000, span // 4)
            p[f"H{i + 1}"] = f"{lo}-{hi}"
        for i in range(1, 6):
            p[f"I{i}"] = ""
        if proto >= 3:
            p["HeaderProtectionKey"] = genkey()[0]
            p["ContentPaddingAddition"] = "0-64"
            p["RandomTrailers"] = "on"
            p["DisableCookies"] = "off"
    else:
        hs = set()
        while len(hs) < 4:
            hs.add(_rand(5, 2**31 - 1))
        for i, h in enumerate(sorted(hs)):
            p[f"H{i + 1}"] = h
    return small_junk(p, proto)


def load():
    with _lock:
        with open(STATE_FILE) as f:
            return json.load(f)


def save(state):
    with _lock:
        os.makedirs(STATE_DIR, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=STATE_DIR)
        with os.fdopen(fd, "w") as f:
            json.dump(state, f, indent=2, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE_FILE)


def init_state(endpoint, port, wan, subnet="10.8.0.0/24", dns="1.1.1.1, 1.0.0.1",
               proto=3, iface="awg3", mtu=1280):
    net = ipaddress.ip_network(subnet, strict=False)
    priv, pub = genkey()
    state = {
        "server": {
            "iface": iface,
            "private_key": priv,
            "public_key": pub,
            "subnet": str(net),
            "address": f"{next(net.hosts())}/{net.prefixlen}",
            "port": int(port),
            "endpoint": endpoint,
            "wan": wan,
            "dns": dns,
            "mtu": int(mtu),
            "keepalive": 25,
            "proto": int(proto),
            "obfs": gen_obfuscation(int(proto)),
        },
        "clients": [],
    }
    save(state)
    return state


LOCAL = "local"


def node_of(state, c):
    """Сервер, на котором клиент: state["server"] (этот) или запись из state["nodes"]."""
    nid = c.get("node") or LOCAL
    if nid != LOCAL:
        for n in state.get("nodes", []):
            if n["id"] == nid:
                return n
    return state["server"]


def node_id(c):
    return c.get("node") or LOCAL


def remote(state):
    """Основной сервер на другой машине (панель дома, VPN за границей): панель управляет им
    по SSH через агент awg-node — так же, как дополнительными серверами."""
    return bool(state["server"].get("ssh"))


def main_node(state):
    """Основной сервер в виде записи для nodes.call/push/dump."""
    return dict(state["server"], id=LOCAL, name=server_name(state, LOCAL))


def server_by_id(state, nid):
    if nid == LOCAL:
        return state["server"]
    for n in state.get("nodes", []):
        if n["id"] == nid:
            return n
    raise KeyError(nid)


def server_name(state, nid):
    if nid == LOCAL:
        return state["server"].get("name") or "Основной"
    return server_by_id(state, nid)["name"]


def obfs_lines(srv, client=False):
    out = []
    for k in params_for(srv["proto"]):
        if (client and k in SERVER_ONLY) or (not client and k in CLIENT_ONLY):
            continue
        v = srv["obfs"].get(k)
        if v is None or v == "":
            continue
        out.append(f"{k} = {v}")
    return out


def server_conf(state, nid=LOCAL):
    """Конфиг сервера nid (этот или дополнительный) с его клиентами."""
    s = server_by_id(state, nid)
    sub, wan, ifc = s["subnet"], s["wan"], s["iface"]
    # Правила FORWARD вставляются в начало цепочки (-I): Docker ставит политику DROP
    # и держит свои цепочки сверху, правила в конце могут не сработать.
    lines = [
        "# Управляется awg-panel. Ручные правки будут перезаписаны.",
        "[Interface]",
        f"PrivateKey = {s['private_key']}",
        f"Address = {s['address']}",
        f"ListenPort = {s['port']}",
        f"MTU = {s['mtu']}",
        *obfs_lines(s),
        f"PostUp = iptables -t nat -A POSTROUTING -s {sub} -o {wan} -j MASQUERADE; "
        f"iptables -I FORWARD -i {ifc} -j ACCEPT; iptables -I FORWARD -o {ifc} -j ACCEPT; "
        + "; ".join("iptables " + " ".join(r) for r in mss_rules(ifc, "-A")),
        f"PostDown = iptables -t nat -D POSTROUTING -s {sub} -o {wan} -j MASQUERADE; "
        f"iptables -D FORWARD -i {ifc} -j ACCEPT; iptables -D FORWARD -o {ifc} -j ACCEPT; "
        + "; ".join("iptables " + " ".join(r) for r in mss_rules(ifc, "-D")),
    ]
    for c in state["clients"]:
        if not c["enabled"] or node_id(c) != nid:
            continue
        lines += ["", f"# {c['name']}", "[Peer]",
                  f"PublicKey = {c['public_key']}",
                  f"PresharedKey = {c['psk']}",
                  f"AllowedIPs = {c['ip']}/32"]
    return "\n".join(lines) + "\n"


def mss_rules(ifc, op):
    """TCP MSS под MTU туннеля в обе стороны: без этого крупные TCP-пакеты (видео, загрузки)
    теряются там, где путь уже, чем MTU, и загрузка «зависает»."""
    return [["-t", "mangle", op, "FORWARD", d, ifc, "-p", "tcp", "--tcp-flags", "SYN,RST", "SYN",
             "-j", "TCPMSS", "--clamp-mss-to-pmtu"] for d in ("-o", "-i")]


def apply_live_net(state):
    """MTU и MSS-правила для уже работающего интерфейса — без перезапуска, клиенты не отключаются."""
    s = state["server"]
    ifc = s["iface"]
    try:
        with open(f"/sys/class/net/{ifc}/mtu") as f:
            cur = int(f.read())
    except OSError:
        return
    if cur != int(s["mtu"]):
        run(["ip", "link", "set", "dev", ifc, "mtu", str(s["mtu"])])
    for r in mss_rules(ifc, "-C"):
        if subprocess.run(["iptables", *r], capture_output=True).returncode != 0:
            run(["iptables", *[("-A" if x == "-C" else x) for x in r]])


def client_endpoint(state, c):
    """Адрес, к которому подключается клиент: напрямую или через входной сервер каскада."""
    s = node_of(state, c)
    if c.get("via") == "cascade" and s.get("cascade"):
        return s["cascade"]
    return f"{s['endpoint']}:{s['port']}"


def mark_issued(cid, kind="awg"):
    """Запомнить, с каким адресом клиенту выдан конфиг (QR, файл, ссылка): если адрес потом
    сменится, в списке будет видно, кому конфиг нужно выдать заново.
    kind="xray" — выдана ссылка XRay: клиент перешёл на неё, «старый конфиг» AmneziaWG
    больше не показываем, пока не изменятся адрес/ключи XRay или не выдадут конфиг AmneziaWG."""
    import xray
    with _lock:
        state = load()
        c = next((c for c in state["clients"] if c["id"] == cid), None)
        if not c:
            return
        before = (c.get("issued"), c.get("xray_issued"), c.get("issued_last"))
        if kind == "xray":
            c["xray_issued"], c["issued_last"] = xray.signature(state), "xray"
        else:
            c["issued"], c["issued_last"] = client_endpoint(state, c), "awg"
        if (c.get("issued"), c.get("xray_issued"), c.get("issued_last")) != before:
            save(state)


def stale(state, c):
    """Конфиг на устройстве устарел — его нужно выдать заново (по последнему выданному виду)."""
    import xray
    if c.get("issued_last") == "xray" and xray.enabled(state):
        return c.get("xray_issued") != xray.signature(state)
    return bool(c.get("issued")) and c["issued"] != client_endpoint(state, c)


def remember_issued(state):
    """Перед сменой адреса сервера/каскада: клиентам, выданным до появления учёта,
    записать прежний адрес — у них на устройствах конфиг с ним."""
    for c in state["clients"]:
        c.setdefault("issued", client_endpoint(state, c))


def client_conf(state, c):
    s = node_of(state, c)
    lines = [
        "[Interface]",
        f"PrivateKey = {c['private_key']}",
        f"Address = {c['ip']}/32",
        f"DNS = {s['dns']}",
        f"MTU = {s['mtu']}",
        *obfs_lines(s, client=True),
        "",
        "[Peer]",
        f"PublicKey = {s['public_key']}",
        f"PresharedKey = {c['psk']}",
        f"Endpoint = {client_endpoint(state, c)}",
        "AllowedIPs = 0.0.0.0/0, ::/0",
        f"PersistentKeepalive = {s['keepalive']}",
    ]
    return "\n".join(lines) + "\n"


def conf_path(state):
    return os.path.join(CONF_DIR, f"{state['server']['iface']}.conf")


def write_conf(state):
    os.makedirs(CONF_DIR, exist_ok=True)
    path = conf_path(state)
    fd, tmp = tempfile.mkstemp(dir=CONF_DIR)
    with os.fdopen(fd, "w") as f:
        f.write(server_conf(state))
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def iface_up(state):
    try:
        return subprocess.run(["awg", "show", state["server"]["iface"]],
                              capture_output=True, timeout=CMD_TIMEOUT).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def apply(state, restart=False):
    """Записать конфиг и применить его к работающему интерфейсу."""
    with _lock:
        if remote(state):
            _apply_remote(state, restart)
            return
        write_conf(state)
        ifc = state["server"]["iface"]
        if restart or not iface_up(state):
            run(["systemctl", "restart", SERVICE.format(iface=ifc)])
            push_nodes(state)
            sync_xray(state)
            return
        stripped = run(["awg-quick", "strip", conf_path(state)])
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write(stripped + "\n")
            tmp = f.name
        try:
            run(["awg", "syncconf", ifc, tmp])
        finally:
            os.unlink(tmp)
        apply_live_net(state)
        push_nodes(state)
        sync_xray(state)


def _apply_remote(state, restart):
    """Основной сервер на другой машине: конфиг уходит агенту по SSH. Его недоступность не
    мешает дополнительным серверам; ошибка — после их обновления."""
    import nodes
    err = None
    try:
        nodes.push(state, main_node(state), force=restart)
    except Exception as e:  # noqa: BLE001
        err = e
    push_nodes(state)
    if err:
        raise err


def sync_xray(state):
    """XRay (VLESS) — те же клиенты; его сбой не должен мешать AmneziaWG."""
    if remote(state):
        return                      # XRay работает только там, где панель, а здесь нет VPN
    import xray
    if not xray.settings(state).get("enabled"):
        # Остановить, только если XRay включали в панели: чужой XRay на сервере не трогаем.
        if xray.settings(state) and xray.installed():
            xray.sync(state, log=_log)
        return
    try:
        if xray.ensure_ids(state):
            save(state)
        xray.sync(state, log=_log)
    except Exception as e:  # noqa: BLE001
        _log(f"XRay: {e}")


def push_nodes(state):
    if state.get("nodes"):
        import nodes
        nodes.push_all(state, log=_log)


def _log(msg):
    print(msg, file=sys.stderr, flush=True)


def next_ip(state, nid=LOCAL):
    srv = server_by_id(state, nid)
    net = ipaddress.ip_network(srv["subnet"])
    used = {srv["address"].split("/")[0]} | {c["ip"] for c in state["clients"] if node_id(c) == nid}
    for h in net.hosts():
        if str(h) not in used:
            return str(h)
    raise RuntimeError("Подсеть заполнена")


def add_client(name, expires=None, limit_bytes=None, limit_period="total", via="direct",
               trial=False, note="", node=LOCAL, email="", device=""):
    with _lock:
        state = load()
        server_by_id(state, node)            # KeyError, если такого сервера нет
        priv, pub = genkey()
        c = {
            "id": uuid.uuid4().hex[:12],
            "name": name,
            "private_key": priv,
            "public_key": pub,
            "psk": genpsk(),
            "xray_id": str(uuid.uuid4()),   # VLESS (XRay) — для сетей, где режут UDP
            "ip": next_ip(state, node),
            "node": node,
            "enabled": True,
            "created": int(time.time()),
            "expires": expires,
            "limit_bytes": limit_bytes,
            "limit_period": limit_period,
            "via": via,
            "trial": bool(trial),       # тестовый доступ
            "note": note,               # контакт, оплата и т.п. — для поиска
            "email": email,             # для писем: конфиг, напоминание об оплате
            "device": device,           # phone / tablet / pc / tv / car / server — пометка для списка
        }
        state["clients"].append(c)
        save(state)
        apply(state)
        return c


# ------------------------------------------------------------ учёт трафика
# Счётчики `awg show` обнуляются при перезапуске интерфейса и при отключении
# клиента (пир удаляется), поэтому трафик копится в state: usage += прирост.

def _period():
    return time.strftime("%Y-%m")


def _delta(cur, last):
    return cur - last if cur >= last else cur      # счётчик сбросился


def live_usage(c, live):
    """Накопленный трафик клиента с учётом ещё не сохранённого прироста."""
    u = c.get("usage", {"rx": 0, "tx": 0})
    rx, tx = u["rx"], u["tx"]
    st =(live or {}).get(c["public_key"])
    if st:
        last = c.get("last", {"rx": 0, "tx": 0})
        rx, tx = rx + _delta(st["rx"], last["rx"]), tx + _delta(st["tx"], last["tx"])
    xs = (getattr(live, "xray", None) or {}).get(c["id"])
    if xs:
        last = c.get("xlast", {"rx": 0, "tx": 0})
        rx, tx = rx + _delta(xs["rx"], last["rx"]), tx + _delta(xs["tx"], last["tx"])
    return rx, tx


def over_limit(c):
    u = c.get("usage", {"rx": 0, "tx": 0})
    return bool(c.get("limit_bytes")) and u["rx"] + u["tx"] >= c["limit_bytes"]


def _account(state, live, events=None):
    """Перенести прирост счётчиков в usage, применить срок и лимит.
    Возвращает True, если поменялся набор включённых клиентов. Автоотключения
    дописываются в events (для уведомлений)."""
    now = time.time()
    period = _period()
    changed = False
    down = getattr(live, "down", ())
    ts = getattr(live, "ts", {})
    for c in state["clients"]:
        u = c.setdefault("usage", {"rx": 0, "tx": 0})
        nid = node_id(c)
        # Сервер клиента недоступен — счётчики неизвестны, last не сбрасываем,
        # иначе после восстановления связи трафик посчитался бы второй раз.
        # Данные старее уже учтённых (их прочитали до другого обновления) — тоже пропускаем:
        # меньшее значение счётчика иначе выглядело бы как его сброс.
        if live is not None and nid not in down and ts.get(nid, 0) >= c.get("last_ts", 0):
            st = live.get(c["public_key"])
            last = c.get("last", {"rx": 0, "tx": 0})
            if st:
                drx, dtx = _delta(st["rx"], last["rx"]), _delta(st["tx"], last["tx"])
                u["rx"] += drx
                u["tx"] += dtx
                c["last"] = {"rx": st["rx"], "tx": st["tx"]}
                if drx or dtx:
                    add_traffic(state, c, period, drx, dtx)
            else:
                c["last"] = {"rx": 0, "tx": 0}
            if nid in ts:
                c["last_ts"] = ts[nid]
        # XRay работает на этом сервере, его счётчики — по id клиента (с запуска XRay).
        # Как и выше: данные старее уже учтённых пропускаем, иначе меньшее значение счётчика
        # выглядело бы как его сброс и трафик посчитался бы дважды.
        xs = getattr(live, "xray", None) if live is not None else None
        xts = getattr(live, "xray_ts", 0)
        if xs is not None and c.get("xray_id") and xts >= c.get("xlast_ts", 0):
            c["xlast_ts"] = xts
            st = xs.get(c["id"])
            last = c.get("xlast", {"rx": 0, "tx": 0})
            if st:
                drx, dtx = _delta(st["rx"], last["rx"]), _delta(st["tx"], last["tx"])
                u["rx"] += drx
                u["tx"] += dtx
                c["xlast"] = {"rx": st["rx"], "tx": st["tx"]}
                if drx or dtx:
                    add_traffic(state, c, period, drx, dtx, nid=LOCAL)
            elif last != {"rx": 0, "tx": 0}:
                c["xlast"] = {"rx": 0, "tx": 0}
        # Месячный лимит: в новом месяце счётчик обнуляется.
        if c.get("limit_period") == "month" and c.get("period") != period:
            if c.get("period"):
                c["usage"] = u = {"rx": 0, "tx": 0}
                if not c["enabled"] and c.get("disabled_reason") == "limit":
                    c["enabled"], c["disabled_reason"] = True, None
                    changed = True
            c["period"] = period
        reason = None
        if c["enabled"] and c.get("expires") and c["expires"] < now:
            reason = "expired"
        elif c["enabled"] and over_limit(c):
            reason = "limit"
        if reason:
            c["enabled"], c["disabled_reason"], c["disabled_at"] = False, reason, int(now)
            changed = True
            if events is not None:
                events.append({"type": reason, "id": c["id"], "name": c["name"]})
    return changed


# ------------------------------------------------------------ трафик по месяцам
# state["traffic"]["2026-10"][сервер] = {"rx", "tx"} — клиенты VPN (rx — от клиентов,
# tx — к клиентам), "if_rx"/"if_tx" — весь трафик сетевой карты сервера (его считает хостинг).
# У клиента — c["monthly"]["2026-10"] = [rx, tx]. Хранится 24 месяца.
KEEP_MONTHS = 24


def add_traffic(state, c, period, drx, dtx, nid=None):
    m = c.setdefault("monthly", {})
    cur = m.setdefault(period, [0, 0])
    cur[0] += drx
    cur[1] += dtx
    for k in sorted(m)[:-KEEP_MONTHS]:
        del m[k]
    t = _traffic_cell(state, period, nid or node_id(c))
    t["rx"] += drx
    t["tx"] += dtx


def _traffic_cell(state, period, nid):
    tr = state.setdefault("traffic", {})
    for k in sorted(tr)[:-KEEP_MONTHS]:
        del tr[k]
    cell = tr.setdefault(period, {}).setdefault(nid, {})
    for k in ("rx", "tx", "if_rx", "if_tx"):
        cell.setdefault(k, 0)
    return cell


def _account_if(state, live):
    """Прирост счётчиков сетевой карты серверов (весь трафик: VPN 3.1, 2.0, обновления…)."""
    period = _period()
    last_all = state.setdefault("ifstat", {})
    for nid, (rx, tx, t) in getattr(live, "ifstat", {}).items():
        last = last_all.get(nid)
        if last and t <= last["ts"]:
            continue
        if last:
            cell = _traffic_cell(state, period, nid)
            cell["if_rx"] += _delta(rx, last["rx"])
            cell["if_tx"] += _delta(tx, last["tx"])
        else:
            state.setdefault("traffic_since", {})[nid] = int(t)   # учёт начат с этого момента
        last_all[nid] = {"rx": rx, "tx": tx, "ts": t}


def wan_counters(wan):
    try:
        with open(f"/sys/class/net/{wan}/statistics/rx_bytes") as f:
            rx = int(f.read())
        with open(f"/sys/class/net/{wan}/statistics/tx_bytes") as f:
            tx = int(f.read())
        return rx, tx
    except (OSError, ValueError):
        return None


def check():
    """Периодическая проверка: учёт трафика, сроки, лимиты.
    Возвращает (события автоотключения, серверы без ответа)."""
    # Опрос серверов — до блокировки: недоступный сервер не должен задерживать панель.
    live = status(load(), max_age=1)
    with _lock:
        state = load()
        events = []
        changed = _account(state, live, events)
        _account_if(state, live)
        save(state)
        if changed:
            try:
                apply(state)
            except Exception as e:  # noqa: BLE001
                _log(f"применение конфига: {e}")     # повтор — при следующей проверке
        elif state.get("nodes") or remote(state):
            # Сервер был недоступен, панель перезапустилась или клиентов меняли из командной
            # строки — отправить конфиг (push сравнивает его с отправленным и без изменений
            # ничего не делает).
            import nodes
            for n in ([main_node(state)] if remote(state) else []) + state.get("nodes", []):
                try:
                    nodes.push(state, n)
                except Exception as e:  # noqa: BLE001
                    _log(f"сервер {n['name']}: {e}")
        return events, live.down


def update_client(cid, **fields):
    with _lock:
        state = load()
        # Сначала учесть трафик: при отключении пир удаляется вместе со счётчиками.
        _account(state, status(state))
        for c in state["clients"]:
            if c["id"] == cid:
                if fields.pop("reset_usage", False):
                    c["usage"] = {"rx": 0, "tx": 0}
                if "via" in fields or "node" in fields:
                    c.setdefault("issued", client_endpoint(state, c))
                new_node = fields.pop("node", None)
                if new_node and new_node != node_id(c):
                    server_by_id(state, new_node)
                    c["ip"] = next_ip(state, new_node)
                    c["node"] = new_node
                    c["last"] = {"rx": 0, "tx": 0}     # на новом сервере счётчики с нуля
                c.update(fields)
                if "enabled" in fields:
                    c["disabled_reason"] = None if c["enabled"] else "manual"
                    if not c["enabled"]:
                        c["disabled_at"] = int(time.time())
                elif (not c["enabled"] and c.get("disabled_reason") in ("expired", "limit")
                      and not over_limit(c)
                      and not (c.get("expires") and c["expires"] < time.time())):
                    # Ограничение сняли (продлили срок, подняли лимит, сбросили счётчик).
                    c["enabled"], c["disabled_reason"] = True, None
                # Отказываем только при явном включении; если лимит или срок просто
                # ужесточили, клиент отключится ниже в _account().
                if fields.get("enabled") and over_limit(c):
                    raise ValueError("Лимит трафика исчерпан — увеличьте лимит или сбросьте счётчик")
                if fields.get("enabled") and c.get("expires") and c["expires"] < time.time():
                    raise ValueError("Срок действия истёк — продлите его")
                break
        else:
            raise KeyError(cid)
        _account(state, None)
        save(state)
        apply(state)


def extend_expiry(ts, days, now=None):
    """Срок ts (конец дня) + days дней. Если срок уже прошёл — от сегодняшнего дня,
    как кнопки «+N» в окне клиента: компенсация не должна сгорать в прошлом."""
    now = time.time() if now is None else now
    base = time.localtime(max(ts, now))
    day_end = time.mktime((base.tm_year, base.tm_mon, base.tm_mday + int(days), 23, 59, 59, 0, 0, -1))
    return int(day_end)


def extend_clients(ids, days):
    """+days дней всем клиентам из ids, у которых есть срок. Отключённые по сроку
    включаются снова. Возвращает число продлённых."""
    with _lock:
        state = load()
        _account(state, status(state))
        ids, now, n = set(ids), time.time(), 0
        for c in state["clients"]:
            if c["id"] not in ids or not c.get("expires"):
                continue
            c["expires"] = extend_expiry(c["expires"], days, now)
            n += 1
            if (not c["enabled"] and c.get("disabled_reason") == "expired"
                    and c["expires"] >= now and not over_limit(c)):
                c["enabled"], c["disabled_reason"] = True, None
        if n:
            _account(state, None)
            save(state)
            apply(state)
        return n


def delete_client(cid):
    with _lock:
        state = load()
        state["clients"] = [c for c in state["clients"] if c["id"] != cid]
        state["shares"] = {k: v for k, v in state.get("shares", {}).items() if v["cid"] != cid}
        save(state)
        apply(state)


# ------------------------------------------------------------ одноразовые ссылки
# В state хранится только SHA-256 токена, сам токен знает лишь получатель ссылки.

def _token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def create_share(cid, ttl):
    with _lock:
        state = load()
        if not any(c["id"] == cid for c in state["clients"]):
            raise KeyError(cid)
        now = int(time.time())
        # Новая ссылка отменяет прежние для этого клиента; заодно чистим просроченные.
        shares = {k: v for k, v in state.get("shares", {}).items()
                  if v["cid"] != cid and v["expires"] > now}
        token = secrets.token_urlsafe(24)
        shares[_token_hash(token)] = {"cid": cid, "created": now, "expires": now + int(ttl)}
        state["shares"] = shares
        save(state)
        return token, now + int(ttl)


def share_info(token):
    """Клиент по действующей ссылке (без погашения) или None."""
    state = load()
    sh = state.get("shares", {}).get(_token_hash(token))
    if not sh or sh["expires"] < time.time():
        return None
    return next((c for c in state["clients"] if c["id"] == sh["cid"]), None)


def redeem_share(token):
    """Погасить ссылку и вернуть (state, client) либо None."""
    with _lock:
        state = load()
        sh = state.get("shares", {}).pop(_token_hash(token), None)
        if not sh or sh["expires"] < time.time():
            return None
        save(state)
        c = next((c for c in state["clients"] if c["id"] == sh["cid"]), None)
        return (state, c) if c else None


def active_shares(state):
    now = time.time()
    return {v["cid"]: v["expires"] for v in state.get("shares", {}).values() if v["expires"] > now}


class Live(dict):
    """{public_key: {...}} по всем серверам; down — серверы, о которых данных нет;
    ts — когда прочитаны данные каждого сервера; ifstat — {сервер: (rx, tx, ts)}
    счётчики его сетевой карты."""
    down = frozenset()
    ts = {}
    ifstat = {}
    xray = None         # {id клиента: {"rx", "tx"}} — счётчики XRay; None — не работает/выключен
    xray_ts = 0


def status(state, max_age=None):
    """Пиры всех серверов из `awg show <iface> dump`."""
    live = Live()
    down = set()
    live.ts, live.ifstat = {}, {}
    now = time.time()
    far = [main_node(state)] if remote(state) else []
    if not far:
        try:
            res = subprocess.run(["awg", "show", state["server"]["iface"], "dump"],
                                 capture_output=True, text=True, timeout=CMD_TIMEOUT)
            if res.returncode == 0:
                live.update(parse_dump(res.stdout))
                live.ts[LOCAL] = now
            else:
                down.add(LOCAL)
        except subprocess.TimeoutExpired:
            down.add(LOCAL)
        w = wan_counters(state["server"]["wan"])
        if w:
            live.ifstat[LOCAL] = (*w, now)
    far += state.get("nodes", [])
    if far:
        import nodes
        for n in far:
            peers = nodes.dump(n, **({"max_age": max_age} if max_age is not None else {}))
            if peers is None:
                down.add(n["id"])
            else:
                live.update(peers)
                live.ts[n["id"]] = nodes.fetched_at(n["id"])
                ifs = nodes.ifstat(n["id"])
                if ifs:
                    live.ifstat[n["id"]] = ifs
    import xray
    if xray.enabled(state) and not remote(state):
        live.xray, live.xray_ts = xray.stats(), time.time()
    live.down = frozenset(down)
    return live


def parse_dump(out):
    peers = {}
    for line in out.strip().splitlines()[1:]:
        if line.startswith("#"):
            continue
        f = line.split("\t")
        if len(f) < 8:
            continue
        peers[f[0]] = {
            "endpoint": "" if f[2] == "(none)" else f[2],
            "handshake": int(f[4]),
            "rx": int(f[5]),
            "tx": int(f[6]),
        }
    return peers

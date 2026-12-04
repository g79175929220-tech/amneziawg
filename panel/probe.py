"""Проверка из России: открываются ли серверы панели из российской сети.

Блокировки в России ставят на адрес сервера: пинг до него проходит, а соединения — нет
(или открываются, но данные не идут). Поэтому панель раз в EVERY секунд просит сервер
в России (агент node/awg-probe, ставится probe.sh) проверить её адреса обменом данными
по SSH и, если адрес не открывается FAILS проверок подряд, пишет в Telegram.

Что проверяется: адрес сервера панели и дополнительных серверов, входы каскада,
адрес в ссылках XRay и «ещё адреса» из настроек. Блокировку только UDP или только
протокола AmneziaWG так не увидеть — только блокировку адреса целиком.
"""
import re
import threading
import time

import awg
import nodes

EVERY = 300             # секунд между проверками
FAILS = 2               # столько неудачных проверок подряд — тревога (~10 минут)
VIA_FAILS = 3           # проверочный сервер не отвечает столько раз — сообщить об этом
TIMEOUT = 120
DEFAULTS = {"via": "", "extra": ""}
TARGET_RE = re.compile(r"[A-Za-z0-9.-]{1,253}(?::\d{1,5})?")
BAD = {"tcp": "соединение не открывается",
       "data": "соединение открывается, но данные не проходят",
       "dns": "домен не определяется"}

_lock = threading.Lock()
_run = {"running": False, "checked": 0.0, "results": [], "error": "", "via_fails": 0, "via_down": False}
_targets = {}           # "host:port" -> {"fails": n, "down": bool, "since": время}


def settings(state=None):
    state = state if state is not None else awg.load()
    return {**DEFAULTS, **state.get("probe", {})}


def parse_extra(text):
    """«1.2.3.4, site.ru:2222» -> ["1.2.3.4", "site.ru:2222"]; ValueError при ошибке."""
    out = []
    for t in re.split(r"[\s,;]+", text or ""):
        if not t:
            continue
        if not TARGET_RE.fullmatch(t):
            raise ValueError(f"Неверный адрес «{t}»: нужен IP или домен, при необходимости :порт SSH")
        out.append(t)
    return out


def _host(addr):
    """'root@host:2222' / 'host:51820' -> 'host'."""
    return (addr or "").split("@")[-1].rsplit(":", 1)[0].strip().lower()


def targets(state):
    """[(подпись, "host:порт SSH")] — без повторов, в порядке важности."""
    out, seen = [], set()

    def add(label, host, port=22):
        host = _host(host)
        if not host or not TARGET_RE.fullmatch(host) or host in seen:
            return
        seen.add(host)
        out.append((label, host if port == 22 else f"{host}:{port}"))

    s = state["server"]
    name = s.get("name") or "Сервер панели"
    add(name, s.get("endpoint"))
    for n in state.get("nodes", []):
        try:
            port = nodes.parse_host(n.get("ssh", ""))[1]
        except ValueError:
            port = 22
        add(n.get("name") or n["endpoint"], n.get("endpoint"), port)
    if s.get("cascade"):
        add(f"{name} — вход каскада", s["cascade"])
    for n in state.get("nodes", []):
        if n.get("cascade"):
            add(f"{n.get('name')} — вход каскада", n["cascade"])
    x = state.get("xray") or {}
    if x.get("enabled") and x.get("link"):
        add("XRay — адрес в ссылках", x["link"])
    for t in parse_extra(settings(state)["extra"]):
        h, _, p = t.partition(":")
        add(h, h, int(p) if p else 22)
    return out


def check(state):
    """Спросить проверочный сервер. [{label, target, status, ip}]; RuntimeError, если он не ответил."""
    via = settings(state)["via"]
    if not via:
        raise RuntimeError("Не указан сервер в России для проверки")
    ts = targets(state)
    if not ts:
        return []
    out = nodes.call({"ssh": via}, "check " + " ".join(t for _, t in ts), timeout=TIMEOUT)
    got = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 3:
            got[parts[0]] = (parts[1], parts[2])
    if "@net" not in got:
        raise RuntimeError("проверочный сервер ответил непонятно — обновите на нём probe.sh")
    if got["@net"][0] != "ok":
        raise RuntimeError("у проверочного сервера нет интернета (не открываются даже ya.ru и vk.com)")
    res = []
    for label, t in ts:
        st, ip = got.get(t, ("none", "-"))
        res.append({"label": label, "target": t, "status": st, "ip": ip})
    return res


def remember(res):
    """Результат ручной проверки — в таблицу на странице настроек (тревоги не трогает)."""
    with _lock:
        _run["results"], _run["error"] = res, ""


def status():
    """Для страницы настроек: последняя проверка."""
    with _lock:
        return {"checked": _run["checked"], "results": list(_run["results"]), "error": _run["error"],
                "by_target": {r["target"]: r for r in _run["results"]},
                "running": _run["running"], "down": {t for t, v in _targets.items() if v["down"]}}


def _ago(sec):
    m = int(sec // 60)
    return f"{m} мин" if m < 120 else f"{m // 60} ч {m % 60} мин"


def evaluate(state, res, err, send, now=None):
    """Учесть результат проверки (res или err) и отправить нужные сообщения через send(text)."""
    from jobs import _h
    now = now or time.time()
    via = _host(settings(state)["via"])
    msgs = []
    with _lock:
        _run["checked"] = now
        if err is not None:
            _run["error"] = str(err)
            _run["via_fails"] += 1
            if _run["via_fails"] >= VIA_FAILS and not _run["via_down"]:
                _run["via_down"] = True
                msgs.append(f"⚠️ <b>Проверка из России не работает</b> ({_h(via)})\n<i>{_h(err)}</i>\n"
                            "О блокировках серверов панель сейчас не узнает.")
        else:
            _run["results"], _run["error"], _run["via_fails"] = res, "", 0
            if _run["via_down"]:
                _run["via_down"] = False
                msgs.append(f"✅ Проверка из России снова работает ({_h(via)})")
            for r in res:
                t = _targets.setdefault(r["target"], {"fails": 0, "down": False, "since": now})
                bad = r["status"] in BAD
                t["fails"] = t["fails"] + 1 if bad else 0
                where = f"{_h(r['label'])} · {_h(r['target'].split(':')[0])}"
                if bad and t["fails"] >= FAILS and not t["down"]:
                    t["down"], t["since"] = True, now
                    msgs.append(f"🔴 <b>Не открывается из России</b>: {where}\n"
                                f"С сервера в России ({_h(via)}): {BAD[r['status']]}. Похоже на блокировку "
                                "адреса — клиенты из России, скорее всего, не подключатся.")
                elif not bad and t["down"] and r["status"] != "none":
                    t["down"] = False
                    msgs.append(f"🟢 <b>Снова открывается из России</b>: {where}\n"
                                f"(не открывался {_ago(now - t['since'])})")
            for k in [k for k in _targets if k not in {r["target"] for r in res}]:
                _targets.pop(k)               # адрес убрали из панели — забыть
    for m in msgs:
        if send:
            send(m)
    return msgs


def run_once(send=None, log=print):
    try:
        state = awg.load()
        try:
            res, err = check(state), None
        except Exception as e:  # noqa: BLE001
            res, err = None, e
        evaluate(state, res, err, send)
    except Exception as e:  # noqa: BLE001
        log(f"probe: {e}")
    finally:
        with _lock:
            _run["running"] = False


def tick(state, send=None, log=print, now=None):
    """Из jobs.tick (раз в 15 секунд): пора — запустить проверку в отдельном потоке
    (она идёт до пары минут и не должна задерживать учёт трафика)."""
    if not settings(state)["via"]:
        return False
    now = now or time.time()
    with _lock:
        if _run["running"] or now - _run["checked"] < EVERY:
            return False
        _run["running"], _run["checked"] = True, now
    threading.Thread(target=run_once, args=(send, log), daemon=True).start()
    return True

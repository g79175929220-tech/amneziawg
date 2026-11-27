"""Письма клиентам: новый конфиг и напоминание об оплате (только стандартная библиотека).

Настройки — state["mail"]: host, port (465 — SSL, 587/25 — STARTTLS), user, password,
from_addr, from_name, signature, remind_subject, remind_text.
"""
import re
import smtplib
import ssl
import time
from datetime import date as date_cls
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

import awg

TIMEOUT = 20
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

DEFAULT_REMIND_SUBJECT = "Напоминание об оплате VPN"
DEFAULT_REMIND_TEXT = (
    "Здравствуйте!\n\n"
    "Доступ к VPN действует до {date}. Чтобы продолжить пользоваться, "
    "оплатите, пожалуйста, следующий период.\n\n"
    "Если вы уже оплатили — не обращайте внимания на это письмо.")

DEFAULTS = {"host": "", "port": 465, "user": "", "password": "", "from_addr": "", "from_name": "",
            "signature": "", "remind_subject": DEFAULT_REMIND_SUBJECT, "remind_text": DEFAULT_REMIND_TEXT}

CONFIG_TEXT = (
    "Здравствуйте!\n\n"
    "Во вложении — новый конфиг VPN «{name}».\n\n"
    "Как подключить:\n"
    "1. Установите приложение AmneziaVPN (Google Play, App Store или amnezia.org).\n"
    "2. Откройте файл {fname}.vpn из письма — подключение добавится в AmneziaVPN.\n"
    "   Или в приложении: «+» → «Файл с настройками подключения» → выберите этот файл.\n"
    "3. Нажмите «Подключиться». Прежнее подключение можно удалить.\n\n"
    "Файл {cname}.conf — для приложения AmneziaWG, если пользуетесь им.\n"
    "{until}")


def settings(state=None):
    state = state or awg.load()
    return {**DEFAULTS, **state.get("mail", {})}


def configured(cfg):
    return bool(cfg["host"] and cfg["from_addr"])


def valid_email(addr):
    return bool(EMAIL_RE.match(addr or ""))


def _day(ts):
    return time.strftime("%d.%m.%Y", time.localtime(ts))


def send(cfg, to, subject, body, attachments=()):
    """attachments: [(имя файла, bytes)]. Ошибки — RuntimeError с понятным текстом."""
    if not configured(cfg):
        raise RuntimeError("Почта не настроена: Настройки → Почта")
    if not valid_email(to):
        raise RuntimeError(f"Неверный e-mail: {to or 'не указан'}")
    msg = EmailMessage()
    msg["From"] = formataddr((cfg["from_name"], cfg["from_addr"])) if cfg["from_name"] else cfg["from_addr"]
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid(domain=cfg["from_addr"].split("@")[-1])
    if cfg["signature"].strip():
        body = body.rstrip() + "\n\n--\n" + cfg["signature"].strip()
    msg.set_content(body + "\n")
    for fname, data in attachments:
        msg.add_attachment(data, maintype="application", subtype="octet-stream", filename=fname)
    port = int(cfg["port"] or 465)
    ctx = ssl.create_default_context()
    try:
        if port == 465:
            srv = smtplib.SMTP_SSL(cfg["host"], port, timeout=TIMEOUT, context=ctx)
        else:
            srv = smtplib.SMTP(cfg["host"], port, timeout=TIMEOUT)
        with srv:
            if port != 465:
                srv.starttls(context=ctx)
            if cfg["user"]:
                srv.login(cfg["user"], cfg["password"])
            srv.send_message(msg)
    except smtplib.SMTPAuthenticationError:
        raise RuntimeError("Почтовый сервер не принял логин или пароль. Для Яндекса, Mail.ru и Gmail "
                           "нужен пароль приложения, а не обычный пароль от ящика") from None
    except smtplib.SMTPRecipientsRefused:
        raise RuntimeError(f"Почтовый сервер не принял адрес {to}") from None
    except (OSError, smtplib.SMTPException) as e:
        raise RuntimeError(f"Не удалось отправить письмо через {cfg['host']}:{port}: {e}") from None


def config_mail(state, c, fname, cname):
    """(тема, текст, вложения) письма с конфигом клиента."""
    conf = awg.client_conf(state, c).encode()
    until = f"\nДоступ действует до {_day(c['expires'])} включительно.\n" if c.get("expires") else ""
    title = c.get("config_name") or c["name"]
    body = CONFIG_TEXT.format(name=title, fname=fname, cname=cname, until=until)
    return f"VPN: новый конфиг «{title}»", body, [(f"{fname}.vpn", conf), (f"{cname}.conf", conf)]


def remind_mail(cfg, c):
    """(тема, текст) напоминания об оплате. В шаблоне: {name}, {date}, {days}."""
    if c.get("expires"):
        date = _day(c["expires"])
        # Календарных дней до даты окончания — как в подсказке у даты в панели.
        days = max(0, (date_cls.fromtimestamp(c["expires"]) - date_cls.today()).days)
    else:
        date, days = "без ограничения срока", ""
    fields = {"name": c.get("config_name") or c["name"], "date": date, "days": days}
    try:
        subject = cfg["remind_subject"].format(**fields)
        body = cfg["remind_text"].format(**fields)
    except (KeyError, IndexError, ValueError) as e:
        raise RuntimeError(f"Ошибка в шаблоне напоминания ({e}). Можно использовать "
                           "{name}, {date} и {days}") from None
    return subject, body

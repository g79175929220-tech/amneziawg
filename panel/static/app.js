// Одностраничный интерфейс панели: список клиентов с живой статистикой.
"use strict";

const CSRF = document.querySelector('meta[name="csrf-token"]').content;
const HISTORY = 60;          // точек на графике (секунд)
const POLL_MS = 1000;

const $ = (sel, root = document) => root.querySelector(sel);
const listEl = $("#clients");
const rows = new Map();      // id -> {el, prev, hist}
let clients = [];
let cascade = null;          // адрес входного сервера каскада, если настроен
let servers = [];            // [{id, name, endpoint, cascade, up}] — этот и дополнительные
let xrayAddr = null;         // адрес в ссылках XRay, если XRay включён
let mailOn = false;          // почта для писем клиентам настроена
let serverFilter = "";
try { serverFilter = localStorage.getItem("server") || ""; } catch {}
let deviceFilter = "";
try { deviceFilter = localStorage.getItem("device") || ""; } catch {}
const srvOf = (c) => servers.find((s) => s.id === c.node) || servers[0] || {};
let filter = "";

// ---------------------------------------------------------------- утилиты
function fmtBytes(n) {
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(n < 10 ? 2 : 1)) + " " + u[i];
}
const fmtRate = (n) => fmtBytes(n) + "/s";

function fmtAgo(ts, now) {
  if (!ts) return "ещё не подключался";
  const d = Math.max(0, now - ts);
  if (d < 60) return `${d} с назад`;
  if (d < 3600) return `${Math.floor(d / 60)} мин назад`;
  if (d < 86400) return `${Math.floor(d / 3600)} ч назад`;
  return `${Math.floor(d / 86400)} д назад`;
}

function fmtDay(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" });
}

function initials(name) {
  const parts = name.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/);
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] || "?").slice(0, 2);
  return s.toUpperCase();
}
function hue(str) {
  let h = 0;
  for (const ch of str) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function toast(msg, err = false) {
  const t = $("#toast");
  // Открытое модальное окно лежит в «верхнем слое» над всей страницей: уведомление,
  // оставшееся в body, оказалось бы под его размытым фоном. Переносим его в окно.
  const host = document.querySelector("dialog[open]") || document.body;
  if (t.parentNode !== host) host.appendChild(t);
  t.textContent = msg;
  t.className = "toast show" + (err ? " err" : "");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => (t.className = "toast"), err ? 8000 : 2500);
}

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
  } catch {
    throw new Error("Нет связи с панелью — проверьте интернет или перезапуск панели");
  }
  if (res.status === 401) { location.href = "/login"; throw new Error("auth"); }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    // Не JSON — ответил не сам обработчик панели. Показываем, что именно пришло.
    let raw = "";
    if (typeof data === "string") {
      const title = data.match(/<title>([^<]*)<\/title>/i);
      raw = (title ? title[1] : data.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 120);
    }
    const msg = (data && data.error) ||
      `Ошибка ${res.status}${res.statusText ? " " + res.statusText : ""}${raw ? ": " + raw : ""}`;
    // Устаревшая сессия: обновляем страницу сами, чтобы получить свежий токен.
    if (data && data.reload) setTimeout(() => location.reload(), 2500);
    throw new Error(msg);
  }
  return data;
}

function svg(tag, attrs = {}) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}
function icon(path) {
  const s = svg("svg", { viewBox: "0 0 24 24" });
  s.appendChild(svg("path", { d: path, fill: "currentColor" }));
  return s;
}
const ICONS = {
  qr: "M3 3h8v8H3zm2 2v4h4V5zm8-2h8v8h-8zm2 2v4h4V5zM3 13h8v8H3zm2 2v4h4v-4zm8-2h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm4 0h2v2h-2zm2-4h2v2h-2zm0 4h2v4h-4v-2h2z",
  download: "M5 20h14v-2H5zm7-3 6-6-1.4-1.4L13 13.2V4h-2v9.2L7.4 9.6 6 11z",
  limits: "M3 17v2h6v-2zm0-12v2h10V5zm10 16v-2h8v-2h-8v-2h-2v6zM7 9v2H3v2h4v2h2V9zm14 4v-2H11v2zm-6-4h2V7h4V5h-4V3h-2z",
  link: "M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4a5 5 0 0 0 0-10z",
  trash: "M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z",
  mail: "M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 4-8 5-8-5V6l8 5 8-5z",
};
// Тип устройства клиента: значок в кружке вместо инициалов.
const DEVICES = {
  phone: ["Телефон", "M16 1H8a3 3 0 0 0-3 3v16a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V4a3 3 0 0 0-3-3zm-2 20h-4v-1h4zm3-3H7V4h10z"],
  tablet: ["Планшет", "M18.5 0h-14A2.5 2.5 0 0 0 2 2.5v19A2.5 2.5 0 0 0 4.5 24h14a2.5 2.5 0 0 0 2.5-2.5v-19A2.5 2.5 0 0 0 18.5 0zm-7 23c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm7.5-4H4V3h15z"],
  pc: ["Компьютер", "M20 18c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2H0v2h24v-2zM4 6h16v10H4z"],
  tv: ["Телевизор / приставка", "M21 3H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h5v2h8v-2h5c1.1 0 1.99-.9 1.99-2L23 5c0-1.1-.9-2-2-2zm0 14H3V5h18z"],
  car: ["Автомобиль", "M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11z"],
  server: ["Сервер / служебный", "M20 13H4c-.55 0-1 .45-1 1v6c0 .55.45 1 1 1h16c.55 0 1-.45 1-1v-6c0-.55-.45-1-1-1zM7 19c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zM20 3H4c-.55 0-1 .45-1 1v6c0 .55.45 1 1 1h16c.55 0 1-.45 1-1V4c0-.55-.45-1-1-1zM7 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z"],
};
function deviceGroup(d) {
  return !d ? "none" : d === "phone" || d === "tablet" ? "mobile" : d === "pc" ? "pc" : "other";
}

// ---------------------------------------------------------------- график
function sparkPath(values, max, w, h) {
  if (!values.length) return "";
  const step = w / (HISTORY - 1);
  const off = (HISTORY - values.length) * step;
  let d = `M${off},${h}`;
  values.forEach((v, i) => { d += ` L${(off + i * step).toFixed(1)},${(h - (v / max) * (h - 4)).toFixed(1)}`; });
  return d + ` L${w},${h} Z`;
}

function drawSpark(row) {
  const { down, up } = row.hist;
  const max = Math.max(1024, ...down, ...up);
  row.pDown.setAttribute("d", sparkPath(down, max, 300, 60));
  row.pUp.setAttribute("d", sparkPath(up, max, 300, 60));
}

// ---------------------------------------------------------------- строка клиента
function buildRow(c) {
  const li = document.createElement("li");
  li.className = "client";

  const spark = svg("svg", { class: "spark", viewBox: "0 0 300 60", preserveAspectRatio: "none" });
  const pDown = svg("path", { class: "down" });
  const pUp = svg("path", { class: "up" });
  spark.append(pDown, pUp);

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  const avText = document.createElement("span");
  const avIcon = svg("svg", { viewBox: "0 0 24 24", class: "dev" });
  const avPath = svg("path", { fill: "currentColor" });
  avIcon.appendChild(avPath);
  const dot = document.createElement("i");
  dot.className = "dot";
  avatar.append(avText, avIcon, dot);

  const info = document.createElement("div");
  info.className = "info";
  const name = document.createElement("div");
  name.className = "name";
  name.title = "Нажмите, чтобы переименовать";
  name.addEventListener("click", () => startRename(c.id, name));
  const title = document.createElement("div");
  title.className = "title";
  const trial = document.createElement("span");
  trial.className = "badge-trial";
  trial.textContent = "ТЕСТ";
  const stale = document.createElement("span");
  stale.className = "badge-stale";
  stale.textContent = "старый конфиг";
  stale.title = "На устройстве конфиг с прежним адресом сервера: выдайте его заново " +
    "(QR AmneziaWG или XRay, файл или ссылка)";
  title.append(name, trial, stale);
  const note = document.createElement("div");
  note.className = "note";
  const meta = document.createElement("div");
  meta.className = "meta";
  const ip = document.createElement("code");
  ip.className = "ip";
  ip.title = "Скопировать IP";
  ip.addEventListener("click", () => copy(ip.textContent, "IP скопирован"));
  const seen = document.createElement("span");
  const exp = document.createElement("span");
  exp.className = "exp";
  const link = document.createElement("span");
  link.className = "link";
  meta.append(ip, seen, exp, link);
  const quota = document.createElement("div");
  quota.className = "quota";
  const bar = document.createElement("span");
  bar.className = "bar";
  const barFill = document.createElement("i");
  bar.appendChild(barFill);
  const quotaText = document.createElement("span");
  quota.append(bar, quotaText);
  info.append(title, meta, note, quota);

  const traffic = document.createElement("div");
  traffic.className = "traffic";
  const tDown = document.createElement("div");
  const tUp = document.createElement("div");
  tDown.className = "t-down";
  tUp.className = "t-up";
  traffic.append(tDown, tUp);

  const actions = document.createElement("div");
  actions.className = "actions";
  const sw = document.createElement("label");
  sw.className = "switch";
  sw.title = "Включить / отключить";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.addEventListener("change", () => toggle(c.id, cb));
  sw.append(cb, document.createElement("span"));

  const mk = (ic, title, fn) => {
    const b = document.createElement("button");
    b.className = "icon-btn";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.appendChild(icon(ICONS[ic]));
    b.addEventListener("click", fn);
    return b;
  };
  actions.append(
    sw,
    mk("qr", "QR-код", () => openQR(c.id)),
    mk("download", "Скачать .vpn (AmneziaVPN)", () => (location.href = `/clients/${c.id}/download`)),
    mk("link", "Одноразовая ссылка", () => openShare(c.id)),
    mk("mail", "Письмо: новый конфиг или напоминание об оплате", () => openMail(c.id)),
    mk("limits", "Настройки: срок, трафик, заметка", () => openLimits(c.id)),
    mk("trash", "Удалить", () => openDelete(c.id)),
  );

  li.append(spark, avatar, info, traffic, actions);
  return { el: li, avatar, avText, avIcon, avPath, dot, name, trial, stale, note, ip, seen, exp, link, quota, barFill, quotaText,
           tDown, tUp, cb, pDown, pUp,
           prev: null, hist: { down: [], up: [] } };
}

function updateRow(row, c, now) {
  row.el.classList.toggle("disabled", !c.enabled);
  row.el.classList.toggle("online", c.online);
  row.avatar.style.setProperty("--h", hue(c.name));
  row.avText.textContent = initials(c.name);
  const dev = DEVICES[c.device];
  row.avText.hidden = !!dev;
  row.avIcon.style.display = dev ? "" : "none";
  if (dev) row.avPath.setAttribute("d", dev[1]);
  row.avatar.title = dev ? dev[0] : "Устройство не указано — можно выбрать в настройках клиента";
  if (!row.renaming) row.name.textContent = c.name;
  row.trial.hidden = !c.trial;
  row.stale.hidden = !c.stale;
  row.note.textContent = c.note || "";
  row.note.hidden = !c.note;
  row.ip.textContent = c.ip;
  const REASONS = { limit: "лимит исчерпан", expired: "срок истёк" };
  row.seen.textContent = c.enabled ? (c.online ? "в сети" : fmtAgo(c.handshake, now))
                                   : (REASONS[c.disabled_reason] || "отключён");
  row.seen.className = c.online ? "on" : (REASONS[c.disabled_reason] ? "reason" : "");
  row.link.textContent = (servers.length > 1 ? `▣ ${srvOf(c).name}  ` : "") +
                         (c.via === "cascade" && srvOf(c).cascade ? "⇄ каскад  " : "") +
                         (c.share_expires ? "🔗 ссылка активна" : "");
  row.link.title = c.share_expires ? `Одноразовая ссылка действует до ${new Date(c.share_expires * 1000).toLocaleString("ru-RU")}` : "";

  row.quota.hidden = !c.limit_bytes;
  if (c.limit_bytes) {
    const used = c.rx + c.tx, pct = Math.min(100, (used / c.limit_bytes) * 100);
    row.barFill.style.width = pct.toFixed(1) + "%";
    row.quota.classList.toggle("warn", pct >= 80 && pct < 100);
    row.quota.classList.toggle("over", pct >= 100);
    row.quotaText.textContent = `${fmtBytes(used)} из ${fmtBytes(c.limit_bytes)}` +
                                (c.limit_period === "month" ? " в месяц" : "");
  }

  row.exp.textContent = "";
  row.exp.classList.remove("warn", "over");
  if (c.expires) {
    const left = c.expires - now;
    // Календарные дни до даты окончания — так же, как в калькуляторе дат.
    const days = Math.round((parseISO(c.expires_date) - today()) / DAY);
    row.exp.textContent = left <= 0 ? `истёк ${fmtDay(c.expires_date)}`
      : days <= 0 ? `до ${fmtDay(c.expires_date)} · последний день`
      : `до ${fmtDay(c.expires_date)} · ${days} ${plural(days, "день", "дня", "дней")}`;
    if (left <= 0) row.exp.classList.add("over");
    else if (left < 3 * 86400) row.exp.classList.add("warn");
  }
  if (document.activeElement !== row.cb) row.cb.checked = c.enabled;

  // Скорость: rx сервера = отдача клиента, tx сервера = загрузка клиента.
  let down = 0, up = 0;
  const t = performance.now() / 1000;
  if (row.prev) {
    const dt = t - row.prev.t;
    if (dt > 0) {
      down = Math.max(0, (c.tx - row.prev.tx) / dt);
      up = Math.max(0, (c.rx - row.prev.rx) / dt);
    }
  }
  row.prev = { rx: c.rx, tx: c.tx, t };
  row.hist.down.push(down);
  row.hist.up.push(up);
  if (row.hist.down.length > HISTORY) { row.hist.down.shift(); row.hist.up.shift(); }
  drawSpark(row);

  row.tDown.textContent = `↓ ${fmtRate(down)}`;
  row.tDown.title = `Всего скачано: ${fmtBytes(c.tx)}`;
  row.tDown.dataset.total = fmtBytes(c.tx);
  row.tUp.textContent = `↑ ${fmtRate(up)}`;
  row.tUp.title = `Всего отправлено: ${fmtBytes(c.rx)}`;
  row.tUp.dataset.total = fmtBytes(c.rx);
}

// ---------------------------------------------------------------- группы
const SOON_DAYS = 7;
let tab = "all";
try { tab = localStorage.getItem("tab") || "all"; } catch {}

function inGroup(c, g, now) {
  const soon = c.enabled && c.expires && c.expires > now && c.expires - now <= SOON_DAYS * 86400;
  return g === "all" ? true
    : g === "paid" ? c.enabled && !c.trial
    : g === "trial" ? !!c.trial
    : g === "soon" ? !!soon
    : g === "off" ? !c.enabled
    : g === "stale" ? !!c.stale
    : true;
}

function matches(c) {
  if (lastData && !inGroup(c, tab, lastData.now)) return false;
  if (serverFilter && servers.length > 1 && c.node !== serverFilter) return false;
  if (deviceFilter && deviceGroup(c.device) !== deviceFilter) return false;
  if (!filter) return true;
  return c.name.toLowerCase().includes(filter) || c.ip.includes(filter) ||
         (c.note || "").toLowerCase().includes(filter) || (c.email || "").toLowerCase().includes(filter);
}

function renderTabs(list, now) {
  document.querySelectorAll("#tabs button").forEach((b) => {
    const g = b.dataset.tab;
    b.classList.toggle("active", g === tab);
    const n = list.filter((c) => inGroup(c, g, now)).length;
    b.querySelector("span").textContent = n;
    if (g === "stale") b.hidden = !n && tab !== "stale";   // вкладка видна, только когда есть кому
  });
  const visible = list.some((c) => { const r = rows.get(c.id); return r && !r.el.hidden; });
  $("#tab-empty").hidden = !list.length || visible;
}

// ---------------------------------------------------------------- сортировка
let sortBy = "created";
try { sortBy = localStorage.getItem("sort") || "created"; } catch {}
const collator = new Intl.Collator("ru", { sensitivity: "base", numeric: true });

function sortClients(list) {
  const arr = list.slice();     // исходный порядок с сервера — по дате создания
  if (sortBy === "expires") {
    // Ближайшие отключения сверху (истёкшие — первыми), бессрочные — в конце.
    arr.sort((a, b) => (a.expires || Infinity) - (b.expires || Infinity) || collator.compare(a.name, b.name));
  } else if (sortBy === "name") {
    arr.sort((a, b) => collator.compare(a.name, b.name));
  } else if (sortBy === "traffic") {
    arr.sort((a, b) => (b.rx + b.tx) - (a.rx + a.tx));
  }
  return arr;
}

let lastData = null;
function render(data) {
  lastData = data;
  const now = data.now;
  const seen = new Set();
  let online = 0, rx = 0, tx = 0;
  for (const c of data.clients) {
    seen.add(c.id);
    let row = rows.get(c.id);
    if (!row) { row = buildRow(c); rows.set(c.id, row); }
    updateRow(row, c, now);
    row.el.hidden = !matches(c);
    if (c.online) online++;
    rx += c.rx; tx += c.tx;
  }
  for (const [id, row] of rows) {
    if (!seen.has(id)) { row.el.remove(); rows.delete(id); }
  }
  // Порядок — по выбранной сортировке. Узлы двигаем, только если порядок
  // изменился: лишняя перестановка сбивает фокус (переименование) и hover.
  sortClients(data.clients).forEach((c, i) => {
    const el = rows.get(c.id).el;
    if (listEl.children[i] !== el) listEl.insertBefore(el, listEl.children[i] || null);
  });

  $("#empty").hidden = data.clients.length > 0;
  renderTabs(data.clients, now);
  $("#st-total").textContent = data.clients.length;
  $("#st-online").textContent = online;
  $("#st-tx").textContent = fmtBytes(tx);
  $("#st-rx").textContent = fmtBytes(rx);
  const st = $("#srv-status");
  const down = servers.filter((s) => s.up === false);
  if (servers.length > 1) {
    st.textContent = down.length ? `не отвечает: ${down.map((s) => s.name).join(", ")}` : `серверы работают (${servers.length})`;
    st.className = "chip " + (down.length ? "bad" : "ok");
    st.title = down.map((s) => `${s.name}: ${s.error || "нет ответа"}`).join("\n");
  } else {
    st.textContent = data.up ? "работает" : "остановлен";
    st.className = "chip " + (data.up ? "ok" : "bad");
  }
}

// Списки серверов в фильтре и модалках — по данным с сервера.
function syncServers(data) {
  const sig = JSON.stringify((data.servers || []).map((s) => [s.id, s.name, s.endpoint, s.cascade]));
  servers = data.servers || [];
  if (sig === syncServers.sig) return;
  syncServers.sig = sig;
  const sf = $("#server-filter");
  sf.hidden = servers.length < 2;
  sf.replaceChildren(new Option("Все серверы", ""), ...servers.map((s) => new Option(s.name, s.id)));
  if (!servers.some((s) => s.id === serverFilter)) serverFilter = "";
  sf.value = serverFilter;
  const conn = $("#form-create").conn;
  const opts = [];
  for (const s of servers) {
    const who = servers.length > 1 ? `${s.name} — ` : "";
    opts.push(new Option(`${who}напрямую (${s.endpoint})`, `${s.id}|direct`));
    if (s.cascade) opts.push(new Option(`${who}через каскад (${s.cascade})`, `${s.id}|cascade`));
  }
  conn.replaceChildren(...opts);
  $("#form-create .conn-field").hidden = opts.length < 2;
  const nf = $("#form-limits").node;
  nf.replaceChildren(...servers.map((s) => new Option(`${s.name} (${s.endpoint})`, s.id)));
  $("#form-limits .node-field").hidden = servers.length < 2;
}

async function poll() {
  try {
    const data = await api("GET", "/api/clients");
    clients = data.clients;
    cascade = data.cascade;
    xrayAddr = data.xray;
    mailOn = !!data.mail;
    syncServers(data);
    render(data);
  } catch (e) {
    if (e.message !== "auth") $("#srv-status").textContent = "нет связи";
  }
  setTimeout(poll, document.hidden ? POLL_MS * 5 : POLL_MS);
}

// ---------------------------------------------------------------- действия
async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch { toast("Не удалось скопировать (нужен HTTPS)", true); }
}

async function toggle(id, cb) {
  try {
    await api("PATCH", `/api/clients/${id}`, { enabled: cb.checked });
    toast(cb.checked ? "Клиент включён" : "Клиент отключён");
  } catch (e) { cb.checked = !cb.checked; toast(e.message, true); refresh(); }
}

function startRename(id, el) {
  const row = rows.get(id);
  if (row.renaming) return;
  row.renaming = true;
  const old = el.textContent;
  const input = document.createElement("input");
  input.className = "rename";
  input.value = old;
  input.maxLength = 64;
  el.textContent = "";
  el.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    row.renaming = false;
    el.textContent = save && val ? val : old;
    if (save && val && val !== old) {
      try { await api("PATCH", `/api/clients/${id}`, { name: val }); toast("Переименовано"); }
      catch (e) { el.textContent = old; toast(e.message, true); }
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

// ---------------------------------------------------------------- калькулятор дат
const DEFAULT_MONTHS = +($("#cfg") ? $("#cfg").dataset.defaultMonths : 6);
const DAY = 86400000;

function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function parseISO(v) { const [y, m, d] = v.split("-").map(Number); return new Date(y, m - 1, d); }
function toISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
// +N месяцев с поправкой на конец месяца: 31 авг + 6 мес = 28 (29) фев, а не 3 марта.
function addMonths(d, n) {
  const r = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
  r.setDate(Math.min(d.getDate(), last));
  return r;
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many;
}

function updateDateHint(form) {
  const v = form.expires.value, hint = form.querySelector(".date-hint");
  form.querySelectorAll(".presets button").forEach((b) => b.classList.remove("active"));
  if (!v) { hint.textContent = "Бессрочно"; return; }
  const d = parseISO(v), days = Math.round((d - today()) / DAY);
  const when = d.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
  hint.textContent = days < 0 ? `${when} — уже прошло (${-days} ${plural(-days, "день", "дня", "дней")} назад)`
    : days === 0 ? `${when} — сегодня последний день`
    : `до ${when} включительно · ${days} ${plural(days, "день", "дня", "дней")}`;
}

// Кнопки-пресеты: «новый» — от сегодня; «продлить» — от текущего окончания,
// если оно ещё не прошло (оплатил заранее — оставшиеся дни не теряются).
document.querySelectorAll(".presets").forEach((box) => {
  const form = box.closest("form");
  box.addEventListener("click", (e) => {
    const { months, days } = (e.target.dataset || {});
    if (months === undefined && days === undefined) return;
    if (months !== undefined && +months === 0) { form.expires.value = ""; updateDateHint(form); return; }
    let base = today();
    if (box.dataset.mode === "extend" && form.dataset.base) {
      const cur = parseISO(form.dataset.base);
      if (cur > base) base = cur;
    }
    // Дни (тестовый доступ) или месяцы (оплаченный период).
    // «Тест · 5 дн» ставит отметку теста, оплата на месяцы — снимает;
    // «+1 дн» (компенсация, data-keep-trial) её не трогает.
    if (form.trial && e.target.dataset.keepTrial === undefined) form.trial.checked = days !== undefined;
    form.expires.value = toISO(days !== undefined
      ? new Date(base.getFullYear(), base.getMonth(), base.getDate() + +days)
      : addMonths(base, +months));
    updateDateHint(form);
    e.target.classList.add("active");
  });
  form.expires.addEventListener("input", () => updateDateHint(form));
});

function openCreate() {
  const f = $("#form-create");
  f.reset();
  f.expires.value = DEFAULT_MONTHS ? toISO(addMonths(today(), DEFAULT_MONTHS)) : "";
  updateDateHint(f);
  const def = f.querySelector(`.presets button[data-months="${DEFAULT_MONTHS}"]`);
  if (def) def.classList.add("active");
  let last = ""; try { last = localStorage.getItem("conn") || ""; } catch {}
  if ([...f.conn.options].some((o) => o.value === last)) f.conn.value = last;
  $("#dlg-create").showModal();
  f.name.focus();
}

$("#form-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const [node, via] = (f.conn.value || "local|direct").split("|");
  try { localStorage.setItem("conn", f.conn.value); } catch {}
  try {
    const { id } = await api("POST", "/api/clients", {
      name: f.name.value, expires: f.expires.value, node, via,
      limit_gb: f.limit_gb.value, limit_period: f.limit_period.value,
      trial: f.trial.checked, note: f.note.value, email: f.email.value, device: f.device.value,
    });
    $("#dlg-create").close();
    toast("Клиент создан");
    await refresh();
    openQR(id);
  } catch (err) { toast(err.message, true); }
});

let qrId = null;
function showRoute(via) {
  const c = clients.find((x) => x.id === qrId);
  const srv = c ? srvOf(c) : {};
  $("#qr-route").hidden = !srv.cascade;
  // Куда подключится этот конфиг — сервер и адрес.
  const qn = $("#qr-node");
  qn.replaceChildren(...servers.map((s) => new Option(`${s.name} (${s.endpoint})`, s.id)));
  qn.value = srv.id || "";
  qn.closest("label").hidden = servers.length < 2;
  $("#qr-endpoint").textContent = srv.endpoint ? `Подключение: ${servers.length > 1 ? srv.name + " · " : ""}` +
    (via === "cascade" && srv.cascade ? `через каскад ${srv.cascade}` : `напрямую ${srv.endpoint}`) : "";
  $("#qr-route").querySelectorAll("button").forEach((b) =>
    b.classList.toggle("active", b.dataset.via === via));
}
$("#qr-route").addEventListener("click", async (e) => {
  const via = e.target.dataset && e.target.dataset.via;
  if (!via) return;
  try {
    await api("PATCH", `/api/clients/${qrId}`, { via });
    showRoute(via);
    $("#qr-img").src = `/api/clients/${qrId}/qr.svg?t=${Date.now()}`;
    toast(via === "cascade" ? "Маршрут: через каскад. Обновите конфиг на устройстве"
                            : "Маршрут: напрямую. Обновите конфиг на устройстве");
    refresh();
  } catch (err) { toast(err.message, true); }
});
$("#qr-node").addEventListener("change", async (e) => {
  try {
    await api("PATCH", `/api/clients/${qrId}`, { node: e.target.value });
    await refresh();
    const c = clients.find((x) => x.id === qrId);
    showRoute(c && c.via === "cascade" ? "cascade" : "direct");
    $("#qr-img").src = `/api/clients/${qrId}/qr.svg?t=${Date.now()}`;
    toast(`Клиент перенесён на «${srvOf(c).name}». Импортируйте этот конфиг на устройстве`);
  } catch (err) { toast(err.message, true); }
});
// Вкладки окна QR: AmneziaWG (конфиг) или XRay (vless-ссылка для мобильных сетей).
let qrKind = "awg";
function setKind(kind) {
  qrKind = kind === "xray" && xrayAddr ? "xray" : "awg";
  $("#qr-kind").hidden = !xrayAddr;
  $("#qr-kind").querySelectorAll("button").forEach((b) =>
    b.classList.toggle("active", b.dataset.kind === qrKind));
  document.querySelectorAll("#dlg-qr .awg-only").forEach((e) => { e.hidden = qrKind !== "awg"; });
  document.querySelectorAll("#dlg-qr .xray-only").forEach((e) => { e.hidden = qrKind !== "xray"; });
  $("#qr-copy").textContent = qrKind === "xray" ? "Копировать ссылку" : "Копировать конфиг";
  if (qrKind === "xray") {
    $("#qr-endpoint").textContent = `XRay: подключение через ${xrayAddr} (TCP)`;
    $("#qr-img").src = `/api/clients/${qrId}/xray.svg?t=${Date.now()}`;
  } else {
    const c = clients.find((x) => x.id === qrId);
    showRoute(c && c.via === "cascade" ? "cascade" : "direct");
    $("#qr-img").src = `/api/clients/${qrId}/qr.svg?t=${Date.now()}`;
  }
  try { localStorage.setItem("qrKind", qrKind); } catch {}
}
$("#qr-kind").addEventListener("click", (e) => {
  const k = e.target.dataset && e.target.dataset.kind;
  if (k) setKind(k);
});
function openQR(id) {
  const c = clients.find((x) => x.id === id);
  qrId = id;
  $("#qr-title").textContent = c ? c.name : "";
  // nomark: из окна выдачу засчитывает кнопка «Готово», а не скачивание
  $("#qr-download").href = `/clients/${id}/download?nomark=1`;
  $("#qr-download-conf").href = `/clients/${id}/download?format=conf&nomark=1`;
  let kind = "awg"; try { kind = localStorage.getItem("qrKind") || "awg"; } catch {}
  setKind(kind);
  $("#dlg-qr").showModal();
}
// «Готово» — конфиг (или ссылка XRay, если открыта эта вкладка) выдан: снять «старый конфиг».
// Закрытие окна по Esc выдачей не считается.
$("#qr-done").addEventListener("click", async () => {
  $("#dlg-qr").close();
  try {
    await api("POST", `/api/clients/${qrId}/issued`, { kind: qrKind });
    refresh();
  } catch (e) { toast(e.message, true); }
});
$("#qr-copy").addEventListener("click", async () => {
  try {
    if (qrKind === "xray") copy(await api("GET", `/api/clients/${qrId}/xray`), "Ссылка XRay скопирована");
    else copy(await api("GET", `/api/clients/${qrId}/config`), "Конфигурация скопирована");
  } catch (e) { toast(e.message, true); }
});

function updateFname(f) {
  const n = translit(f.config_name.value.trim() || f.config_name.placeholder);
  $("#limits-fname").textContent = `Файл: ${n}.vpn · для AmneziaWG: ${n.slice(0, 15).replace(/[_-]+$/, "")}.conf`;
}
$("#form-limits").config_name.addEventListener("input", (e) => updateFname(e.target.form));

let limId = null;
function openLimits(id) {
  const c = clients.find((x) => x.id === id);
  const f = $("#form-limits");
  limId = id;
  f.reset();
  $("#limits-name").textContent = c.name;
  f.expires.value = c.expires_date || "";
  f.dataset.base = c.expires_date || "";       // от неё считается «+N мес»
  updateDateHint(f);
  f.limit_gb.value = c.limit_bytes ? +(c.limit_bytes / 1024 ** 3).toFixed(2) : "";
  f.limit_period.value = c.limit_bytes ? c.limit_period : "month";
  f.note.value = c.note || "";
  f.email.value = c.email || "";
  f.device.value = c.device || "";
  f.config_name.value = c.config_name || "";
  f.config_name.placeholder = c.name;
  updateFname(f);
  f.trial.checked = !!c.trial;
  f.node.value = c.node;
  f.dataset.node = c.node;
  $("#limits-usage").textContent = `Израсходовано: ${fmtBytes(c.rx + c.tx)} ` +
    `(↓ ${fmtBytes(c.tx)}, ↑ ${fmtBytes(c.rx)})`;
  $("#dlg-limits").showModal();
}
$("#form-limits").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api("PATCH", `/api/clients/${limId}`, {
      expires: f.expires.value, limit_gb: f.limit_gb.value,
      limit_period: f.limit_period.value, reset_usage: f.reset_usage.checked,
      trial: f.trial.checked, note: f.note.value, email: f.email.value, config_name: f.config_name.value,
      device: f.device.value,
      ...(f.node.value && f.node.value !== f.dataset.node ? { node: f.node.value } : {}),
    });
    $("#dlg-limits").close();
    toast(f.node.value !== f.dataset.node ? "Клиент перенесён — выдайте ему новый конфиг" : "Сохранено");
    refresh();
  } catch (err) { toast(err.message, true); }
});

// ---------------------------------------------------------------- письмо клиенту
let mailId = null;
function openMail(id) {
  const c = clients.find((x) => x.id === id);
  const f = $("#form-mail");
  mailId = id;
  f.reset();
  f.email.value = c.email || "";
  $("#mail-name").textContent = c.name + (c.expires_date ? ` · действует до ${fmtDay(c.expires_date)}` : " · бессрочно");
  const srv = srvOf(c);
  $("#mail-hint").textContent = !mailOn ? "Сначала настройте почту: Настройки → Почта для клиентов."
    : `Конфиг AmneziaWG (${c.via === "cascade" && srv.cascade ? "через каскад " + srv.cascade : "напрямую " + (srv.endpoint || "")})` +
      " придёт файлами .vpn и .conf с инструкцией.";
  f.querySelectorAll(".mail-actions button").forEach((b) => { b.disabled = !mailOn; });
  $("#dlg-mail").showModal();
  if (!f.email.value) f.email.focus();
}
$("#form-mail").addEventListener("submit", (e) => e.preventDefault());   // Enter не закрывает окно
$("#form-mail").addEventListener("click", async (e) => {
  const kind = e.target.dataset && e.target.dataset.kind;
  if (!kind) return;
  const f = $("#form-mail");
  if (!f.email.reportValidity()) return;
  const btns = f.querySelectorAll(".mail-actions button");
  btns.forEach((b) => { b.disabled = true; });
  const was = e.target.textContent;
  e.target.textContent = "Отправляю…";
  try {
    const r = await api("POST", `/api/clients/${mailId}/email`, { kind, email: f.email.value });
    $("#dlg-mail").close();
    toast(kind === "config" ? `Конфиг отправлен на ${r.to}` : `Напоминание отправлено на ${r.to}`);
    refresh();
  } catch (err) { toast(err.message, true); }
  finally { e.target.textContent = was; btns.forEach((b) => { b.disabled = !mailOn; }); }
});

// ---------------------------------------------------------------- +1 день видимым
function extendTargets() {
  return clients.filter((c) => { const r = rows.get(c.id); return c.expires && r && !r.el.hidden; });
}
$("#btn-extend-all").addEventListener("click", () => {
  const list = extendTargets();
  if (!list.length) { toast("В списке нет клиентов со сроком", true); return; }
  const scope = [];
  if (tab !== "all") scope.push(`вкладка «${$(`#tabs button[data-tab="${tab}"]`).firstChild.textContent.trim()}»`);
  if (serverFilter && servers.length > 1) scope.push(`сервер «${(servers.find((s) => s.id === serverFilter) || {}).name}»`);
  if (deviceFilter) scope.push(`устройства «${$("#device-filter").selectedOptions[0].textContent}»`);
  if (filter) scope.push(`поиск «${filter}»`);
  $("#extend-text").textContent = `Клиентов со сроком в списке: ${list.length}` +
    (scope.length ? ` (${scope.join(", ")})` : " — все") + ".";
  $("#dlg-extend").showModal();
});
$("#extend-confirm").addEventListener("click", async () => {
  const ids = extendTargets().map((c) => c.id);
  $("#dlg-extend").close();
  try {
    const r = await api("POST", "/api/clients/extend", { ids, days: 1 });
    toast(`Продлено на 1 день: ${r.extended} ${plural(r.extended, "клиент", "клиента", "клиентов")}`);
    refresh();
  } catch (err) { toast(err.message, true); }
});

let shareId = null;
function openShare(id) {
  const c = clients.find((x) => x.id === id);
  shareId = id;
  $("#share-name").textContent = c.name;
  $("#share-form").hidden = false;
  $("#share-result").hidden = true;
  $("#share-create").hidden = false;
  $("#dlg-share").showModal();
}
// Картинка для отправки клиенту: имя, QR-код ссылки, подсказка и срок действия.
let shareCard = null;     // {name, svg, expires}

function loadSvg(svg) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
}

function fitText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  while (text.length > 1 && ctx.measureText(text + "…").width > maxW) text = text.slice(0, -1);
  return text + "…";
}

async function shareCardBlob() {
  const { name, svg, expires } = shareCard;
  const W = 720, H = 930, Q = 600;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.textAlign = "center";
  ctx.fillStyle = "#161a23";
  ctx.font = "700 34px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  ctx.fillText(fitText(ctx, `VPN · ${name}`, W - 80), W / 2, 66);
  ctx.imageSmoothingEnabled = false;          // чёткие края модулей QR
  ctx.drawImage(await loadSvg(svg), (W - Q) / 2, 100, Q, Q);
  ctx.font = "600 28px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  ctx.fillText("Наведите камеру телефона на код", W / 2, 760);
  ctx.fillStyle = "#6b7280";
  ctx.font = "22px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  const until = new Date(expires * 1000).toLocaleString("ru-RU",
    { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
  ctx.fillText("Ссылка одноразовая: откроется только один раз", W / 2, 812);
  ctx.fillText(`Действует до ${until}`, W / 2, 848);
  return new Promise((resolve) => c.toBlob(resolve, "image/png"));
}

// Имя файла латиницей: Chromium отбрасывает кириллицу в имени скачиваемого файла.
const TR = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h",
  ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya" };
function translit(str) {
  const out = [...str].map((ch) => {
    const t = TR[ch.toLowerCase()];
    if (t === undefined) return ch;
    return ch === ch.toLowerCase() ? t : t.charAt(0).toUpperCase() + t.slice(1);
  }).join("");
  return out.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "client";
}

$("#share-img-save").addEventListener("click", async () => {
  try {
    const blob = await shareCardBlob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `vpn-${translit(shareCard.name)}.png`;
    document.body.appendChild(a);    // иначе часть браузеров игнорирует имя файла
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { toast("Не удалось сохранить картинку", true); }
});

$("#share-img-copy").addEventListener("click", async () => {
  try {
    // Promise внутри ClipboardItem — так копирование работает и в Safari.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": shareCardBlob() })]);
    toast("Картинка скопирована — вставьте её в чат (Ctrl+V)");
  } catch (e) {
    toast("Браузер не дал скопировать картинку — нажмите «Скачать PNG»", true);
  }
});

$("#share-create").addEventListener("click", async () => {
  try {
    const r = await api("POST", `/api/clients/${shareId}/share`, { ttl: $("#share-ttl").value });
    shareCard = { name: clients.find((x) => x.id === shareId).name, svg: r.qr_svg, expires: r.expires };
    $("#share-qr").src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(r.qr_svg);
    $("#share-url").value = r.url;
    $("#share-exp").textContent = `Действует до ${new Date(r.expires * 1000).toLocaleString("ru-RU")} ` +
      "или до первого открытия. Сертификат панели самоподписанный — браузер получателя покажет предупреждение.";
    $("#share-form").hidden = true;
    $("#share-create").hidden = true;
    $("#share-result").hidden = false;
    toast("Ссылка создана");
    refresh();
  } catch (e) { toast(e.message, true); }
});
$("#share-copy").addEventListener("click", () => copy($("#share-url").value, "Ссылка скопирована"));

let delId = null;
function openDelete(id) {
  const c = clients.find((x) => x.id === id);
  delId = id;
  $("#del-name").textContent = c.name;
  $("#dlg-delete").showModal();
}
$("#del-confirm").addEventListener("click", async () => {
  try {
    await api("DELETE", `/api/clients/${delId}`);
    $("#dlg-delete").close();
    toast("Клиент удалён");
    refresh();
  } catch (e) { toast(e.message, true); }
});

async function refresh() {
  const data = await api("GET", "/api/clients");
  clients = data.clients;
  cascade = data.cascade;
  syncServers(data);
  render(data);
}

$("#btn-new").addEventListener("click", openCreate);
$("#sort").value = sortBy;
$("#sort").addEventListener("change", (e) => {
  sortBy = e.target.value;
  try { localStorage.setItem("sort", sortBy); } catch {}
  if (lastData) render(lastData);
});
$("#server-filter").addEventListener("change", (e) => {
  serverFilter = e.target.value;
  try { localStorage.setItem("server", serverFilter); } catch {}
  if (lastData) render(lastData);
});
$("#device-filter").value = deviceFilter;
$("#device-filter").addEventListener("change", (e) => {
  deviceFilter = e.target.value;
  try { localStorage.setItem("device", deviceFilter); } catch {}
  if (lastData) render(lastData);
});
$("#search").addEventListener("input", (e) => {
  filter = e.target.value.trim().toLowerCase();
  if (lastData) render(lastData);
});
$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  tab = b.dataset.tab;
  try { localStorage.setItem("tab", tab); } catch {}
  if (lastData) render(lastData);
});
// Закрытие модалок кликом по фону.
document.querySelectorAll("dialog").forEach((d) =>
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));

poll();

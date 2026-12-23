// Бот входящих барбершопа (тест на синтетическом расписании).
// Вход: обновление Telegram (из barber-summary), сообщение WhatsApp (из wa-webhook) или Instagram (из ig-webhook), тестовый запрос {source:"test"}.
// Всё, что про деньги и время (окна, цены, записи), считает база; модель только разбирает свободный текст.
import { db, tg, modelEnabled, callModel } from "./env.ts";
import { waPayloads, waSend } from "./wa.ts";
import { igPayload, igSend } from "./ig.ts";

type Btn = { text: string; data: string };
type Out = { text: string; buttons?: Btn[][] };
type Svc = { code: string; name: string; duration_min: number; price_junior: number; price_barber: number; price_old: number; keywords: string[] };
type Staff = { id: number; name: string; grade: string; stems: string[] };
type Slot = { staff_id: number; staff_name: string; grade: string; starts_at: string; price: number };
type State = {
  flow?: "book" | "cancel" | "move"; service?: string; staff?: number; from?: string; to?: string;
  slots?: Slot[]; pick?: number; move_from?: number; move_at?: string; move_staff?: number; asked_master?: boolean;
};
type Parsed = { intent: string; service?: string; staff?: number; day?: string; from?: string; to?: string; by?: string };

// ---------- время салона (UTC+5), всё как «наивные» строки YYYY-MM-DDTHH:MM ----------
const nowL = () => new Date(Date.now() + 5 * 3600e3);
const iso = (d: Date) => d.toISOString().slice(0, 16);
const dayIso = (d: Date) => d.toISOString().slice(0, 10);
const P = (s: string) => new Date(s.slice(0, 16) + ":00Z");
const addMin = (s: string, m: number) => iso(new Date(P(s).getTime() + m * 60e3));
const DOW = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const MONG = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const MONS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
function whenLong(s: string) {
  const d = P(s), t = s.slice(11, 16), today = dayIso(nowL()), tm = dayIso(new Date(nowL().getTime() + 864e5));
  const dd = s.slice(0, 10), rel = dd === today ? "сегодня, " : dd === tm ? "завтра, " : "";
  return `${rel}${DOW[d.getUTCDay()]}, ${d.getUTCDate()} ${MONG[d.getUTCMonth()]} в ${t}`;
}
function whenShort(s: string) {
  const d = P(s), dd = s.slice(0, 10), today = dayIso(nowL()), tm = dayIso(new Date(nowL().getTime() + 864e5));
  const day = dd === today ? "сегодня" : dd === tm ? "завтра" : `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MONS[d.getUTCMonth()]}`;
  return `${day} · ${s.slice(11, 16)}`;
}
const money = (v: number) => Math.round(v).toLocaleString("ru-RU").replace(/\s/g, " ") + " ₸";

// ---------- справочники и шаблоны ----------
let SVC: Svc[] = [], STAFF: Staff[] = [], TPL: Record<string, string> = {};
async function loadRefs() {
  const [s, st, t] = await Promise.all([
    db.from("sal_services").select("*").order("sort"),
    db.from("sal_staff").select("id,name,grade,stems").eq("active", true).order("id"),
    db.from("inbox_templates").select("key,text"),
  ]);
  SVC = s.data ?? []; STAFF = st.data ?? [];
  TPL = Object.fromEntries((t.data ?? []).map((r: { key: string; text: string }) => [r.key, r.text]));
}
const tpl = (k: string, v: Record<string, string | number> = {}) =>
  (TPL[k] ?? k).replace(/\{(\w+)\}/g, (_, x) => (x in v ? String(v[x]) : x === "address" ? (TPL.info_address ?? "") : ""));
const svcName = (c?: string) => SVC.find((s) => s.code === c)?.name ?? "";
const staffName = (id?: number) => STAFF.find((s) => s.id === id)?.name ?? "";
const minPrice = (s: Svc) => Math.min(s.price_junior, s.price_barber, s.price_old);

// ---------- разбор текста: правила ----------
const NUMW: Record<string, number> = { "час": 1, "двух": 2, "два": 2, "трёх": 3, "трех": 3, "три": 3, "четырёх": 4, "четырех": 4, "четыре": 4, "пяти": 5, "пять": 5, "шести": 6, "шесть": 6, "семи": 7, "семь": 7, "восьми": 8, "восемь": 8, "девяти": 9, "девять": 9, "десяти": 10, "десять": 10, "одиннадцати": 11, "одиннадцать": 11, "двенадцати": 12, "двенадцать": 12 };
const WD: [RegExp, number][] = [[/понедельн/, 1], [/вторн/, 2], [/сред[ауые]/, 3], [/четверг/, 4], [/пятниц/, 5], [/суббот/, 6], [/воскресен/, 0]];
const MONR = ["январ", "феврал", "март", "апрел", "ма[йя]", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];
const has = (t: string, re: RegExp) => re.test(t);

function rules(raw: string): Parsed {
  let t = " " + raw.toLowerCase().replace(/ё/g, "е").replace(/[!?,;()«»"]/g, " ").replace(/\.(?!\d)|(?<!\d)\./g, " ").replace(/\s+/g, " ") + " ";
  const p: Parsed = { intent: "unknown", by: "rules" };
  // услуга
  const beard = has(t, /бород|борад|бри[тц]/), cut = has(t, /стриж|стрич|подстри|постри/);
  if (has(t, /фарш|комплекс|полный|все сразу/)) p.service = "full";
  else if (has(t, /детск|ребен|сына|сыну|малыш|сын /)) p.service = "kid";
  else if (beard && cut) p.service = "combo";
  else if (beard) p.service = "beard";
  else if (cut) p.service = "cut";
  // мастер
  for (const s of STAFF) if (s.stems.some((st) => t.includes(" " + st))) { p.staff = s.id; break; }
  if (has(t, /любо[йм]у? мастер|к любому|без разницы|все равно/)) p.staff = 0;
  // день
  const now = nowL(); let day: Date | undefined;
  if (has(t, /послезавтра/)) day = new Date(now.getTime() + 2 * 864e5);
  else if (has(t, /завтра/)) day = new Date(now.getTime() + 864e5);
  else if (has(t, /сегодня/)) day = now;
  else {
    for (const [re, w] of WD) if (re.test(t)) { const d = new Date(now); d.setUTCDate(d.getUTCDate() + ((w - now.getUTCDay() + 7) % 7)); day = d; break; }
    const m1 = t.match(/ (\d{1,2})[.\/](0?[1-9]|1[0-2]) /);
    const m2 = t.match(new RegExp(" (\\d{1,2}) (" + MONR.join("|") + ")"));
    if (m1 || m2) {
      const dn = +(m1 ? m1[1] : m2![1]); const mn = m1 ? +m1[2] - 1 : MONR.findIndex((r) => new RegExp("^" + r).test(m2![2]));
      t = t.replace((m1 ?? m2)![0], " ");
      if (mn >= 0 && dn >= 1 && dn <= 31) { let d = new Date(Date.UTC(now.getUTCFullYear(), mn, dn)); if (d.getTime() < now.getTime() - 864e5) d = new Date(Date.UTC(now.getUTCFullYear() + 1, mn, dn)); day = d; }
    }
  }
  if (day) p.day = dayIso(day);
  // время
  const hr = (h: number) => (h >= 1 && h <= 9 ? h + 12 : h);
  const hh = (h: number, mm = "00") => `${String(hr(h)).padStart(2, "0")}:${mm}`;
  const num = (x: string) => (/^\d+$/.test(x) ? +x : NUMW[x]);
  const MONLA = "(?! (?:" + MONR.join("|") + "))";
  for (const m of t.matchAll(new RegExp(" (после|позже|с|от) (\\d{1,2}|[а-я]+)(?:[:.](\\d{2}))?" + MONLA + "(?= )", "g"))) {
    const h = num(m[2]); if (h && h <= 23) { p.from = hh(h, m[3]); p.to = "21:00"; break; }
  }
  if (!p.from) for (const m of t.matchAll(new RegExp(" до (\\d{1,2}|[а-я]+)(?:[:.](\\d{2}))?" + MONLA + "(?= )", "g"))) {
    const h = num(m[1]); if (h && h <= 23) { p.from = "10:00"; p.to = hh(h, m[2]); break; }
  }
  if (!p.from) {
    const m = t.match(new RegExp(" (?:в|к|на) (\\d{1,2})(?:[:.](\\d{2}))?" + MONLA + "(?= )")) || t.match(/ (\d{1,2}):(\d{2}) /) || t.match(/ (?:в|к|на) ([а-я]+) (?:час|вечер|утр|дн)/);
    if (m) { const h = num(m[1]); if (h && h <= 23) { const H = hr(h); p.from = hh(h, m[2]); p.to = `${String(Math.min(21, H + 2)).padStart(2, "0")}:00`; } }
  }
  if (!p.from) {
    if (has(t, /утр/)) { p.from = "10:00"; p.to = "12:30"; }
    else if (has(t, /обед|днем/)) { p.from = "12:00"; p.to = "17:00"; }
    else if (has(t, /вечер/)) { p.from = "17:00"; p.to = "21:00"; }
  }
  // намерение
  if (has(t, /жалоб|недовол|ужасн|отвратит|испорт|верните деньги|хамств|кошмар|плохо постриг/)) p.intent = "complaint";
  else if (has(t, /администратор|менеджер|оператор|живой|человек|позвоните|перезвоните/)) p.intent = "admin";
  else if (has(t, /отмен|не смогу|не приду|не получится прийти/)) p.intent = "cancel";
  else if (has(t, /перенес|перенест|другое время|сдвин/)) p.intent = "move";
  else if (has(t, /цен|сколько стоит|стоимост|прайс|почем|по чем/)) p.intent = "price";
  else if (has(t, /адрес|где вы|как добраться|находитесь|до скольки|график работы|часы работы|режим работы/)) p.intent = "address";
  else if (has(t, /записа|запиши|запись|свободн|окошк|окно|можно к|можно на|хочу|есть время/) || p.service || p.staff !== undefined || p.day || p.from) p.intent = "book";
  else if (has(t, /спасибо|благодар|рахмет/)) p.intent = "thanks";
  else if (has(t, /привет|здравств|салам|добрый|хай|hello|hi /)) p.intent = "greet";
  else if (has(t, / меню /)) p.intent = "menu";
  return p;
}

// ---------- разбор текста: модель (по желанию) ----------
async function llm(text: string, st: State): Promise<Parsed | null> {
  if (!modelEnabled()) return null;
  const now = nowL();
  const sys = `Ты разбираешь сообщения гостей барбершопа. Сегодня ${dayIso(now)} (${DOW[now.getUTCDay()]}), время ${iso(now).slice(11)}. ` +
    `Услуги: ${SVC.map((s) => `${s.code} — ${s.name}`).join("; ")}. Мастера: ${STAFF.map((s) => `${s.id} — ${s.name}`).join("; ")}. ` +
    `Салон работает 10:00–21:00, «в 6» значит 18:00. Текущий шаг диалога: ${st.flow ?? "нет"}. Верни только то, что есть в сообщении.`;
  try {
    const j = await callModel({
        max_tokens: 300, system: sys, tool_choice: { type: "tool", name: "parse" },
        tools: [{ name: "parse", description: "Разбор сообщения гостя", input_schema: { type: "object", properties: {
          intent: { type: "string", enum: ["book", "move", "cancel", "price", "address", "admin", "complaint", "thanks", "greet", "menu", "unknown"] },
          service: { type: "string", enum: SVC.map((s) => s.code) }, staff_id: { type: "integer", description: "0 — любой мастер" },
          day: { type: "string", description: "YYYY-MM-DD" }, time_from: { type: "string", description: "HH:MM" }, time_to: { type: "string", description: "HH:MM" },
        }, required: ["intent"] } }],
        messages: [{ role: "user", content: text }],
    });
    const u = j?.content?.find((c: { type: string }) => c.type === "tool_use")?.input;
    if (!u) return null;
    return { intent: u.intent, service: u.service, staff: u.staff_id, day: u.day, from: u.time_from, to: u.time_from ? (u.time_to ?? "21:00") : undefined, by: "llm" };
  } catch { return null; }
}

// ---------- каналы ----------
type Ctx = { channel: string; chat: string; name: string; test: boolean; outs: { to: string; text: string; buttons?: Btn[][]; wa?: unknown }[] };
async function send(c: Ctx, o: Out, dir: "out" | "admin" = "out", to = c.chat) {
  const meta: Record<string, unknown> | null = o.buttons ? { buttons: o.buttons.flat().map((b) => b.text) } : null;
  const row = { chat_id: c.chat, channel: c.channel, dir, actor: dir === "out" ? "bot" : "system", text: o.text, meta } as Record<string, unknown>;
  // WhatsApp и Instagram: ответ гостю уходит через API Meta, админам — в Telegram, как раньше
  if ((c.channel === "whatsapp" || c.channel === "instagram") && dir === "out") {
    const wa = c.channel === "whatsapp";
    c.outs.push({ to, text: o.text, buttons: o.buttons, wa: wa ? waPayloads(to, o.text, o.buttons) : igPayload(to, o.text, o.buttons) } as Ctx["outs"][number]);
    if (!c.test) {
      const r = wa ? await waSend(to, o.text, o.buttons) : await igSend(to, o.text, o.buttons);
      row.ext_id = r.id ?? null; row.status = r.id ? "sent" : "failed"; row.status_at = new Date().toISOString();
      if (r.error) row.meta = { ...(meta ?? {}), error: r.error };
    }
    await db.from("inbox_messages").insert(row);
    return;
  }
  c.outs.push({ to, text: o.text, buttons: o.buttons });
  await db.from("inbox_messages").insert(row);
  if (c.test) return;
  if (c.channel === "telegram" || dir === "admin") {
    await tg("sendMessage", { chat_id: to, text: o.text, reply_markup: o.buttons ? { inline_keyboard: o.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined });
  }
}
async function notifyAdmins(c: Ctx, text: string) {
  const { data } = await db.from("barber_chats").select("chat_id");
  const admins = (data ?? []).map((r: { chat_id: number | string }) => String(r.chat_id));
  if (c.test || !admins.length) { await send(c, { text }, "admin", "admin"); return; }
  for (const a of admins) await send(c, { text }, "admin", a);
}

// ---------- кнопки ----------
const MENU: Btn[][] = [
  [{ text: "Записаться", data: "menu:book" }, { text: "Перенести", data: "menu:move" }],
  [{ text: "Отменить", data: "menu:cancel" }, { text: "Цены", data: "menu:price" }],
  [{ text: "Адрес и часы", data: "menu:addr" }, { text: "Администратор", data: "menu:admin" }],
];
const BACK: Btn[] = [{ text: "Меню", data: "menu" }];

// ---------- сценарии ----------
async function saveState(c: Ctx, st: State, extra: Record<string, unknown> = {}) {
  await db.from("inbox_dialogs").update({ state: st, updated_at: new Date().toISOString(), ...extra }).eq("chat_id", c.chat);
}

async function bookStep(c: Ctx, st: State, note = "") {
  if (!st.service) {
    st.flow = st.flow === "move" ? "move" : "book";
    await saveState(c, st);
    const rows: Btn[][] = SVC.map((s) => [{ text: `${s.name} · от ${money(minPrice(s))}`, data: `s:${s.code}` }]);
    await send(c, { text: (note ? note + "\n\n" : "") + tpl("ask_service"), buttons: [...rows, BACK] });
    return;
  }
  if (st.staff === undefined && !st.asked_master && !st.from) {
    st.asked_master = true; await saveState(c, st);
    const rows: Btn[][] = [[{ text: "Любой — ближайшее время", data: "m:0" }]];
    for (let i = 0; i < STAFF.length; i += 2) rows.push(STAFF.slice(i, i + 2).map((s) => ({ text: `${s.name} · ${s.grade}`, data: `m:${s.id}` })));
    rows.push(BACK);
    await send(c, { text: (note ? note + "\n\n" : "") + tpl("ask_master"), buttons: rows });
    return;
  }
  await offerSlots(c, st, note);
}

async function freeSlots(service: string, staff: number | undefined, from?: string, to?: string, limit = 3, exclude?: number): Promise<Slot[]> {
  const { data } = await db.rpc("sal_free_slots", { p_service: service, p_staff: staff || null, p_from: from ?? null, p_to: to ?? null, p_limit: limit, p_exclude: exclude ?? null });
  return (data ?? []) as Slot[];
}

async function offerSlots(c: Ctx, st: State, note = "") {
  const svc = st.service!;
  // при переносе не предлагаем то же самое время
  const notSame = (x: Slot[]) => x.filter((s) => !(st.move_at && s.starts_at.slice(0, 16) === st.move_at.slice(0, 16) && s.staff_id === st.move_staff));
  const get = async (staff: number | undefined, from?: string, to?: string, n = 3) => notSame(await freeSlots(svc, staff, from, to, n + 1, st.move_from)).slice(0, n);
  let slots = await get(st.staff, st.from, st.to);
  let key = "offer_slots";
  if (!slots.length && (st.from || st.to)) {
    key = "no_slots";
    // сначала другие мастера в то же время, потом этот мастер позже
    if (st.staff) slots = [...(await get(undefined, st.from, st.to, 2)), ...(await get(st.staff, st.from, undefined, 2))];
    else slots = await get(undefined, st.from, undefined);
  }
  if (!slots.length && st.from) { slots = await get(undefined, st.from); key = "no_slots"; }
  if (!slots.length) { slots = await get(undefined); key = "no_slots"; }
  if (!slots.length) {
    await send(c, { text: tpl("no_slots_at_all") });
    await handoff(c, "нет свободных окон", `${svcName(svc)}${st.staff ? ", мастер " + staffName(st.staff) : ""}`, true);
    await saveState(c, {}); return;
  }
  st.slots = slots; await saveState(c, st);
  const anyMaster = !st.staff || slots.some((s) => s.staff_id !== st.staff);
  const masterPart = st.staff ? `, мастер ${staffName(st.staff)}` : "";
  const rows: Btn[][] = slots.map((s, i) => [{ text: `${whenShort(s.starts_at)}${anyMaster ? " · " + s.staff_name : ""} · ${money(s.price)}`, data: `t:${i}` }]);
  rows.push([{ text: "Позже", data: "more" }, { text: "Другой день", data: "days" }]);
  rows.push([{ text: "Другой мастер", data: "masters" }, ...BACK]);
  await send(c, { text: (note ? note + "\n\n" : "") + tpl(key, { service: svcName(svc), master_part: masterPart }), buttons: rows });
}

async function offerDays(c: Ctx, st: State) {
  const all = await freeSlots(st.service!, st.staff, undefined, undefined, 400, st.move_from);
  const days = [...new Set(all.map((s) => s.starts_at.slice(0, 10)))].slice(0, 8);
  if (!days.length) return offerSlots(c, st);
  const rows: Btn[][] = [];
  for (let i = 0; i < days.length; i += 2) rows.push(days.slice(i, i + 2).map((d) => ({ text: whenShort(d + "T10:00").split(" · ")[0], data: `d:${d}` })));
  rows.push(BACK);
  await send(c, { text: "Выберите день — здесь только дни со свободным временем:", buttons: rows });
}

async function confirm(c: Ctx, st: State, i: number) {
  const s = st.slots?.[i];
  if (!s) return bookStep(c, st);
  st.pick = i; await saveState(c, st);
  await send(c, {
    text: tpl("confirm", { service: svcName(st.service), master: s.staff_name, when: whenLong(s.starts_at), price: money(s.price) }),
    buttons: [[{ text: st.move_from ? "Да, перенести" : "Да, записать", data: "ok" }], [{ text: "Другое время", data: "slots" }, ...BACK]],
  });
}

async function doBook(c: Ctx, st: State) {
  const s = st.pick !== undefined ? st.slots?.[st.pick] : undefined;
  if (!s || !st.service) return send(c, { text: tpl("menu"), buttons: MENU });
  let old: Record<string, unknown> | null = null;
  if (st.move_from) old = (await db.from("sal_bookings").select("starts_at").eq("id", st.move_from).maybeSingle()).data;
  const { data: r } = await db.rpc("sal_book", { p_staff: s.staff_id, p_service: st.service, p_starts: s.starts_at, p_guest: c.name, p_chat: c.chat, p_channel: c.channel, p_move_from: st.move_from ?? null });
  if (!r?.ok) { st.pick = undefined; return offerSlots(c, st, tpl("taken")); }
  const v = { service: svcName(st.service), master: s.staff_name, when: whenLong(s.starts_at), price: money(r.price), guest: c.name };
  if (st.move_from) {
    await send(c, { text: tpl("moved", v) });
    await notifyAdmins(c, tpl("admin_move", { ...v, old_when: old ? whenLong(String(old.starts_at)) : "—" }));
  } else {
    await send(c, { text: tpl("booked", v) });
    await notifyAdmins(c, tpl("admin_new", v));
  }
  await saveState(c, {});
}

async function upcoming(c: Ctx) {
  const { data } = await db.from("sal_bookings").select("id,staff_id,service_code,starts_at,price").eq("chat_id", c.chat).eq("status", "booked").gt("starts_at", iso(nowL())).order("starts_at");
  return (data ?? []) as { id: number; staff_id: number; service_code: string; starts_at: string; price: number }[];
}
async function pickBooking(c: Ctx, action: "cancel" | "move") {
  const list = await upcoming(c);
  if (!list.length) return send(c, { text: tpl("no_bookings"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
  if (list.length === 1) return action === "cancel" ? askCancel(c, list[0].id) : startMove(c, list[0].id);
  await saveState(c, { flow: action });
  await send(c, {
    text: tpl("pick_booking", { action: action === "cancel" ? "отменить" : "перенести" }),
    buttons: [...list.slice(0, 6).map((b) => [{ text: `${whenShort(b.starts_at)} · ${svcName(b.service_code)} · ${staffName(b.staff_id)}`, data: `${action === "cancel" ? "cx" : "mv"}:${b.id}` }]), BACK],
  });
}
async function askCancel(c: Ctx, id: number) {
  const b = (await upcoming(c)).find((x) => x.id === id);
  if (!b) return send(c, { text: tpl("no_bookings"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
  await saveState(c, { flow: "cancel" });
  await send(c, {
    text: tpl("cancel_ask", { service: svcName(b.service_code), master: staffName(b.staff_id), when: whenLong(b.starts_at) }),
    buttons: [[{ text: "Да, отменить", data: `cxok:${id}` }, { text: "Перенести", data: `mv:${id}` }], BACK],
  });
}
async function doCancel(c: Ctx, id: number) {
  const b = (await upcoming(c)).find((x) => x.id === id);
  const { data: r } = await db.rpc("sal_cancel", { p_id: id, p_chat: c.chat });
  if (!r?.ok || !b) return send(c, { text: tpl("no_bookings"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
  await send(c, { text: tpl("cancelled"), buttons: [[{ text: "Записаться на другое время", data: "menu:book" }]] });
  await notifyAdmins(c, tpl("admin_cancel", { guest: c.name, service: svcName(b.service_code), master: staffName(b.staff_id), when: whenLong(b.starts_at) }));
  await saveState(c, {});
}
async function startMove(c: Ctx, id: number, p?: Parsed) {
  const b = (await upcoming(c)).find((x) => x.id === id);
  if (!b) return send(c, { text: tpl("no_bookings"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
  const st: State = { flow: "move", move_from: id, move_at: b.starts_at, move_staff: b.staff_id, service: b.service_code, staff: b.staff_id, asked_master: true };
  if (p) applyParsed(st, p);
  await offerSlots(c, st, `Переносим: ${svcName(b.service_code)} — ${staffName(b.staff_id)}, ${whenLong(b.starts_at)}.`);
}

async function handoff(c: Ctx, reason: string, text: string, silent = false) {
  if (reason === "бот не понял вопрос") {
    const { data } = await db.from("inbox_messages").select("text").eq("chat_id", c.chat).eq("dir", "in").not("text", "like", "[кнопка]%").order("id", { ascending: false }).limit(3);
    text = (data ?? []).map((r: { text: string }) => r.text).reverse().join(" / ") || text;
  }
  await db.from("inbox_handoffs").insert({ chat_id: c.chat, channel: c.channel, guest_name: c.name, reason, text });
  if (!silent) await send(c, { text: tpl(reason === "жалоба" ? "complaint" : "handoff") });
  await notifyAdmins(c, tpl("admin_handoff", { guest: c.name, reason, text }));
  await saveState(c, {}, { unknown_count: 0 });
}

function applyParsed(st: State, p: Parsed) {
  if (p.service) st.service = p.service;
  if (p.staff !== undefined) { st.staff = p.staff || undefined; st.asked_master = true; }
  if (p.day || p.from) {
    let day = p.day ?? (st.from ? st.from.slice(0, 10) : dayIso(nowL()));
    const from = p.from ?? "10:00", to = p.from ? (p.to ?? "21:00") : "21:00";
    if (!p.day && p.from && `${day}T${to}` < iso(nowL())) day = dayIso(new Date(nowL().getTime() + 864e5));
    st.from = `${day}T${from}`; st.to = `${day}T${to}`;
  }
}

async function prices(c: Ctx, service?: string) {
  const one = SVC.find((s) => s.code === service);
  if (one) return send(c, {
    text: `${one.name} (${one.duration_min} мин):\nJunior — ${money(one.price_junior)}\nBarber — ${money(one.price_barber)}\nOld Barber — ${money(one.price_old)}`,
    buttons: [[{ text: `Записаться: ${one.name}`, data: `s:${one.code}` }], [{ text: "Все цены", data: "menu:price" }, ...BACK]],
  });
  const list = SVC.map((s) => `${s.name} (${s.duration_min} мин): ${money(s.price_junior)} / ${money(s.price_barber)} / ${money(s.price_old)}`).join("\n");
  await send(c, { text: tpl("prices", { list }), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
}

// ---------- главный обработчик ----------
async function onText(c: Ctx, text: string, st: State, unknown: number, msgId?: number) {
  const p = (await llm(text, st)) ?? rules(text);
  if (msgId) await db.from("inbox_messages").update({ intent: p.intent, meta: p }).eq("id", msgId);
  if (p.intent !== "unknown" && unknown) { unknown = 0; await db.from("inbox_dialogs").update({ unknown_count: 0 }).eq("chat_id", c.chat); }
  // внутри записи уточнения идут в текущий сценарий
  if ((st.flow === "book" || st.flow === "move") && (p.intent === "book" || p.intent === "unknown") && (p.service || p.staff !== undefined || p.day || p.from)) {
    applyParsed(st, p); st.slots = undefined; st.pick = undefined;
    return bookStep(c, st);
  }
  switch (p.intent) {
    case "book": { const n: State = { flow: "book" }; applyParsed(n, p); return bookStep(c, n); }
    case "move": { const list = await upcoming(c); if (list.length === 1) return startMove(c, list[0].id, p); return pickBooking(c, "move"); }
    case "cancel": return pickBooking(c, "cancel");
    case "price": return prices(c, p.service);
    case "address": return send(c, { text: tpl("address"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
    case "admin": return handoff(c, "просит администратора", text);
    case "complaint": return handoff(c, "жалоба", text);
    case "thanks": await saveState(c, {}); return send(c, { text: tpl("thanks") });
    case "greet": case "menu": await saveState(c, {}, { unknown_count: 0 }); return send(c, { text: tpl("greet", { name_comma: c.name ? ", " + c.name : "" }) + "\n\n" + tpl("menu"), buttons: MENU });
    default:
      if (unknown + 1 >= 2) return handoff(c, "бот не понял вопрос", text);
      await saveState(c, st, { unknown_count: unknown + 1 });
      return send(c, { text: tpl("unknown"), buttons: MENU });
  }
}

async function onButton(c: Ctx, data: string, st: State) {
  const [k, v] = data.split(":");
  if (data === "menu") { await saveState(c, {}); return send(c, { text: tpl("menu"), buttons: MENU }); }
  if (k === "menu") {
    if (v === "book") return bookStep(c, { flow: "book" });
    if (v === "move") return pickBooking(c, "move");
    if (v === "cancel") return pickBooking(c, "cancel");
    if (v === "price") return prices(c);
    if (v === "addr") return send(c, { text: tpl("address"), buttons: [[{ text: "Записаться", data: "menu:book" }], BACK] });
    if (v === "admin") return handoff(c, "просит администратора", "нажал «Администратор»");
  }
  if (k === "s") { st.service = v; st.slots = undefined; return bookStep(c, st); }
  if (k === "m") { st.staff = +v || undefined; st.asked_master = true; st.slots = undefined; return offerSlots(c, st); }
  if (data === "masters") { st.staff = undefined; st.asked_master = false; return bookStep(c, st); }
  if (k === "t") return confirm(c, st, +v);
  if (data === "slots") { st.pick = undefined; return offerSlots(c, st); }
  if (data === "more") { const last = st.slots?.[st.slots.length - 1]; st.from = last ? addMin(last.starts_at, 1) : st.from; st.to = undefined; return offerSlots(c, st); }
  if (data === "days") return offerDays(c, st);
  if (k === "d") { st.from = `${data.slice(2)}T10:00`; st.to = `${data.slice(2)}T21:00`; return offerSlots(c, st); }
  if (data === "ok") return doBook(c, st);
  if (k === "cx") return askCancel(c, +v);
  if (k === "cxok") return doCancel(c, +v);
  if (k === "mv") return startMove(c, +v);
  return send(c, { text: tpl("menu"), buttons: MENU });
}

async function handle(c: Ctx, input: { text?: string; data?: string; id?: string }) {
  await loadRefs();
  let { data: dlg } = await db.from("inbox_dialogs").select("*").eq("chat_id", c.chat).maybeSingle();
  const first = !dlg;
  if (!dlg) { dlg = { chat_id: c.chat, channel: c.channel, guest_name: c.name, state: {}, unknown_count: 0 }; await db.from("inbox_dialogs").insert(dlg); }
  const { data: im } = await db.from("inbox_messages").insert({ chat_id: c.chat, channel: c.channel, dir: "in", actor: "guest", ext_id: input.id ?? null, text: input.text ?? `[кнопка] ${input.data}` }).select("id").single();
  const st = (dlg.state ?? {}) as State;
  if (input.data) return onButton(c, input.data, st);
  const text = (input.text ?? "").trim();
  if (!text) return;
  if (first) {
    const p = rules(text);
    if (p.intent === "greet" || p.intent === "unknown") { if (im?.id) await db.from("inbox_messages").update({ intent: p.intent, meta: p }).eq("id", im.id); return send(c, { text: tpl("greet", { name_comma: c.name ? ", " + c.name : "" }) + "\n\n" + tpl("menu"), buttons: MENU }); }
  }
  return onText(c, text, st, dlg.unknown_count ?? 0, im?.id);
}

Deno.serve(async (req) => {
  const { data: k } = await db.from("barber_state").select("value").eq("key", "cron_key").maybeSingle();
  if (!k?.value || req.headers.get("x-cron-key") !== k.value) return new Response("forbidden", { status: 403 });
  const body = await req.json().catch(() => ({}));
  try {
    if (body.source === "test") {
      const c: Ctx = { channel: "test", chat: String(body.chat_id ?? "test-1"), name: body.name ?? "Тестовый гость", test: true, outs: [] };
      if (body.reset) {
        await db.from("sal_bookings").update({ status: "cancelled" }).eq("chat_id", c.chat).eq("status", "booked");
        await db.from("inbox_dialogs").delete().eq("chat_id", c.chat);
        return Response.json({ ok: true, reset: c.chat });
      }
      await handle(c, { text: body.text, data: body.data });
      return Response.json({ ok: true, outs: c.outs });
    }
    // WhatsApp и Instagram: сообщение, пересланное из wa-webhook / ig-webhook (подпись Meta проверена там). dry=true — ничего не отправлять, только показать ответ
    if (body.source === "whatsapp" || body.source === "instagram") {
      const m = body.msg ?? {};
      const re = body.source === "whatsapp" ? /^\d{6,16}$/ : /^\d{5,25}$/;
      if (!m.from || !re.test(String(m.from))) return Response.json({ ok: false, error: "bad from" }, { status: 400 });
      const c: Ctx = { channel: body.source, chat: String(m.from), name: m.name ?? "", test: !!body.dry, outs: [] };
      if (body.reset && body.dry) {
        await db.from("sal_bookings").update({ status: "cancelled" }).eq("chat_id", c.chat).eq("status", "booked");
        await db.from("inbox_dialogs").delete().eq("chat_id", c.chat);
        await db.from("inbox_messages").delete().eq("chat_id", c.chat);
        await db.from("inbox_handoffs").delete().eq("chat_id", c.chat);
        return Response.json({ ok: true, reset: c.chat });
      }
      await handle(c, m.data ? { data: String(m.data), id: m.id } : { text: String(m.text ?? ""), id: m.id });
      return Response.json({ ok: true, outs: c.outs });
    }
    if (body.source === "telegram") {
      const u = body.update ?? {};
      if (u.callback_query) {
        const q = u.callback_query, m = q.message;
        const c: Ctx = { channel: "telegram", chat: String(m.chat.id), name: q.from?.first_name ?? "", test: false, outs: [] };
        await tg("answerCallbackQuery", { callback_query_id: q.id });
        if (m?.message_id) await tg("editMessageReplyMarkup", { chat_id: m.chat.id, message_id: m.message_id, reply_markup: { inline_keyboard: [] } });
        await handle(c, { data: q.data });
      } else if (u.message?.text) {
        const m = u.message;
        const c: Ctx = { channel: "telegram", chat: String(m.chat.id), name: m.from?.first_name ?? "", test: false, outs: [] };
        await handle(c, { text: m.text });
      }
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false, error: "unknown source" }, { status: 400 });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});

// для локальных тестов разбора
export const __test = { rules, applyParsed, setRefs: (s: Svc[], st: Staff[]) => { SVC = s; STAFF = st; } };


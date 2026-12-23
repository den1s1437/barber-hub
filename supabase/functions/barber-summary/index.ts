// Утренняя сводка владельцу барбершопа (демо на тестовой базе).
// Сообщения приходят вебхуком Telegram; mode=setup — поставить вебхук; mode=send — разослать сводку.
// Команды /start и /summary — сводка; остальные сообщения и нажатия кнопок уходят в бота входящих (inbox-bot).
// Видео от мастеров, команда /clip и кнопки clip:* уходят в функцию соцсетей (social).
import { db, tg, hasBot } from "./env.ts";

const DASH = "https://barber-hub.den1s1437.workers.dev/";

const esc = (s: unknown) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const n = (v: number) => Math.round(v).toLocaleString("ru-RU").replace(/\s/g, " ");
const tgm = (v: number) => n(v) + " ₸";
const pct = (v: number) => Math.round(v * 100) + "%";
const delta = (a: number, b: number) => { if (!b) return ""; const d = (a - b) / b; return (d >= 0 ? "▲ +" : "▼ −") + Math.abs(Math.round(d * 100)) + "%"; };
const pl = (k: number, a: string, b: string, c: string) => { const m10 = k % 10, m100 = k % 100; return m10 === 1 && m100 !== 11 ? a : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? b : c; };
const DOW = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const DOWF = ["воскресенью", "понедельнику", "вторнику", "среде", "четвергу", "пятнице", "субботе"];
const MON = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

type S = { blocks: string[]; detail: string; cmp: string };
// deno-lint-ignore no-explicit-any
function build(day: string, D: any, s: S) {
  const [y, m, d] = day.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const full = s.detail === "full";
  // deno-lint-ignore no-explicit-any
  const B: Record<string, () => string> = {
    rev: () => { const base = s.cmp === "week" ? D.revenue_prev_week : D.revenue_avg4;
      const lbl = s.cmp === "week" ? `к ${[3, 5, 6].includes(wd) ? "прошлой" : "прошлому"} ${DOWF[wd]}` : "к среднему за 4 недели";
      return `<b>Выручка: ${tgm(D.revenue)}</b> ${delta(D.revenue, base)} ${lbl}` + (full ? `\nНеделю назад ${tgm(D.revenue_prev_week)}, в среднем ${tgm(D.revenue_avg4)}` : ""); },
    visits: () => `<b>Визиты: ${D.visits}</b> (неделю назад ${D.visits_prev_week})\nСредний чек ${tgm(D.avg_check)} ${delta(D.avg_check, D.avg_check_prev_week)}` + (full ? `\nС допродажей ${pct(D.upsell_share)} визитов — уход или товар` : ""),
    noshow: () => D.noshow + D.cancel === 0 ? "<b>Неявок и отмен не было</b>" :
      `<b>Неявки и отмены: ${D.noshow} и ${D.cancel}</b>\nНе дошло до кассы ~${tgm(D.noshow_lost + D.cancel_lost)}` + (full ? "\nАдминистратор предложит перезапись сегодня" : ""),
    goods: () => D.goods_units ? `<b>Товары: ${D.goods_units} шт. на ${tgm(D.goods_rev)}</b>` + (full && D.goods_top ? `\nЧаще всего: ${esc(D.goods_top)}` : "") :
      "<b>Товары вчера не продавали</b>" + (full ? "\nКарточка мастера подскажет, кому предложить" : ""),
    masters: () => { const ms = D.masters;
      if (!full) { const lo = [...ms].sort((a, b) => a.load - b.load)[0]; return `<b>Мастера</b>\nЛучший день: ${esc(ms[0].name)} — ${tgm(ms[0].rev)}\nМеньше всех загружен: ${esc(lo.name)} — ${pct(lo.load)}`; }
      // deno-lint-ignore no-explicit-any
      return "<b>Мастера</b>\n" + ms.map((x: any) => `${esc(x.name)} — ${pct(Math.min(1, x.load))}, ${x.visits} ${pl(x.visits, "визит", "визита", "визитов")}, ${tgm(x.rev)}`).join("\n"); },
    today: () => { // deno-lint-ignore no-explicit-any
      const f = D.today_free.filter((x: any) => x.free_slots >= 2);
      // deno-lint-ignore no-explicit-any
      return `<b>Сегодня: ${D.today_records} ${pl(D.today_records, "запись", "записи", "записей")}</b>, загрузка ${pct(Math.min(1, D.today_load))}` + (f.length ? `\nСвободнее всего: ${f.slice(0, full ? 3 : 1).map((x: any) => `${esc(x.name)} (${String(x.free_slots / 2).replace(".", ",")} ч, с ${x.first})`).join(", ")}` : "") + (full && f.length ? "\nТуда и зовём гостей по ритму" : ""); },
    new: () => { const e = Object.entries(D.new_sources ?? {});
      return `<b>Новых гостей: ${D.new_guests}</b>` + (full && e.length ? "\n" + e.map(([k, v]) => `${esc(k)} — ${v}`).join(", ") : "") + (full && D.new_guests ? "\nНапомним им о себе через 25–35 дней" : ""); },
    guests: () => `<b>Вернулись после долгой паузы: ${D.returned}</b>\nПод риском ${D.risk_guests} ${pl(D.risk_guests, "гость", "гостя", "гостей")}` + (full ? `, с согласием на сообщения ${D.risk_consent} — список в кабинете` : ""),
  };
  const order = ["rev", "visits", "noshow", "goods", "masters", "today", "new", "guests"];
  const parts = order.filter((k) => s.blocks.includes(k)).map((k) => B[k]());
  return `<b>Сводка за ${DOW[wd]}, ${d} ${MON[m - 1]}</b>\n<i>тестовый салон</i>\n\n` + parts.join("\n\n");
}

// deno-lint-ignore no-explicit-any
async function handle(msg: any) {
  if (!msg?.chat?.id || typeof msg.text !== "string") return;
  if (msg.text.startsWith("/start")) {
    const name = [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(" ") || msg.chat.title || "";
    await db.from("barber_chats").upsert({ chat_id: msg.chat.id, name });
    await tg("sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML",
      text: "Привет! Это хаб барбершопа.\nКаждое утро в 8:30 буду присылать сводку за вчера. Пока — на данных тестового салона.\n\nНапиши /summary, чтобы получить её прямо сейчас." });
  } else if (msg.text.startsWith("/summary")) {
    await sendTo([msg.chat.id]);
  } else {
    await toInbox({ message: msg });
  }
}

// Передать обновление в бота входящих
// deno-lint-ignore no-explicit-any
async function toInbox(update: any) {
  const { data: k } = await db.from("barber_state").select("value").eq("key", "cron_key").maybeSingle();
  if (!k?.value) return;
  await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/inbox-bot", {
    method: "POST", headers: { "content-type": "application/json", "x-cron-key": k.value },
    body: JSON.stringify({ source: "telegram", update }),
  }).catch(() => null);
}

// Передать в функцию соцсетей
// deno-lint-ignore no-explicit-any
async function toSocial(body: any) {
  const { data: k } = await db.from("barber_state").select("value").eq("key", "cron_key").maybeSingle();
  if (!k?.value) return;
  await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/social", {
    method: "POST", headers: { "content-type": "application/json", "x-cron-key": k.value }, body: JSON.stringify(body),
  }).catch(() => null);
}

async function setup() {
  const { data: t } = await db.from("barber_state").select("value").eq("key", "tg_secret").maybeSingle();
  if (!t) return { ok: false, error: "no tg_secret" };
  const url = Deno.env.get("SUPABASE_URL") + "/functions/v1/barber-summary";
  const r = await tg("setWebhook", { url, secret_token: t.value, allowed_updates: ["message", "callback_query"] });
  await tg("setMyCommands", { commands: [{ command: "start", description: "Подписаться на сводку" }, { command: "summary", description: "Сводка дня по барбершопу" }, { command: "menu", description: "Записаться, перенести, отменить" }, { command: "clip", description: "Чек-лист съёмки ролика" }] });
  return { ok: !!r.ok, info: r.description };
}

async function sendTo(chats: number[]) {
  const { data: days } = await db.from("barber_daily").select("day,data").order("day");
  const { data: s } = await db.from("barber_settings").select("blocks,detail,cmp").eq("id", 1).single();
  if (!days?.length || !s) return { ok: false, error: "no data" };
  const idx = Math.floor(Date.now() / 86400000) % days.length;
  const { day, data } = days[idx];
  const text = build(day, data, s as S);
  const out = [];
  for (const chat_id of chats) {
    const r = await tg("sendMessage", { chat_id, text, parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "Подробнее в кабинете", url: DASH }, { text: "Кому написать", url: DASH + "#return" }]] } });
    await db.from("barber_log").insert({ day, chat_id, ok: !!r.ok, info: r.ok ? null : String(r.description ?? "") });
    out.push({ chat_id, ok: r.ok });
  }
  return { ok: true, day, sent: out };
}

Deno.serve(async (req) => {
  const tgSecret = req.headers.get("x-telegram-bot-api-secret-token");
  if (tgSecret) {
    const { data: t } = await db.from("barber_state").select("value").eq("key", "tg_secret").maybeSingle();
    if (!t || tgSecret !== t.value) return new Response("forbidden", { status: 403 });
    const up = await req.json().catch(() => ({}));
    const m = up.message;
    if (up.callback_query && String(up.callback_query.data ?? "").startsWith("clip:")) await toSocial({ mode: "button", cb: up.callback_query });
    else if (m && (m.video || m.video_note || String(m.document?.mime_type ?? "").startsWith("video/"))) await toSocial({ mode: "intake", msg: m });
    else if (m?.text?.startsWith("/clip")) await toSocial({ mode: "checklist", chat_id: m.chat.id });
    else if (up.callback_query) await toInbox(up);
    else if (up.message?.text?.startsWith("/menu")) await toInbox({ message: { ...up.message, text: "меню" } });
    else await handle(up.message);
    return new Response("ok");
  }
  const key = req.headers.get("x-cron-key");
  const { data: k, error } = await db.from("barber_state").select("value").eq("key", "cron_key").maybeSingle();
  if (error) return Response.json({ ok: false, error: "db: " + error.message }, { status: 500 });
  if (!k || key !== k.value) return new Response("forbidden", { status: 403 });
  if (!hasBot()) return Response.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not set" }, { status: 500 });
  const body = await req.json().catch(() => ({}));
  if (body.mode === "setup") return Response.json(await setup());
  const { data: chats } = await db.from("barber_chats").select("chat_id");
  return Response.json(await sendTo((chats ?? []).map((c) => Number(c.chat_id))));
});


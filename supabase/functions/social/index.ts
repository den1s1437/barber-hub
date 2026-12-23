// Соцсети и отзывы для хаба барбершопа.
//  intake   — мастер прислал видео боту хаба в Telegram (пересылает barber-summary): проверка формата, карточка владельцу;
//  button   — кнопки владельца clip:go / clip:no / clip:pub / clip:now / clip:redo;
//  tick     — раз в 10 минут (pg_cron): опрос монтажа, публикация по расписанию в Instagram и Threads, просьбы об отзывах;
//  demo     — из хаба: открытое видео (Mixkit) проходит тот же путь, решения владельца — кнопками в хабе, без Telegram;
//  hub      — кнопки владельца из хаба (go/no/pub/now/redo/cap);
//  ?render= — вебхук Creatomate о готовом монтаже (секрет в barber_state.render_secret).
// Без ключей всё работает в «сухом» режиме: ролик доходит до одобрения, публикация ждёт подключения, отзывы пишутся в журнал.
// Секреты: TELEGRAM_BOT_TOKEN; CREATOMATE_API_KEY, CREATOMATE_TEMPLATE_ID (+ CREATOMATE_VIDEO_EL, CREATOMATE_TEXT_EL);
//          IG_USER_ID, IG_TOKEN (+ IG_HOST, IG_API_VERSION); THREADS_USER_ID, THREADS_TOKEN;
//          WA_TOKEN, WA_PHONE_ID, WA_REVIEW_TEMPLATE (шаблон Meta с параметрами {{1}} имя, {{2}} мастер).
import { createClient } from "npm:@supabase/supabase-js@2";

const K = (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default; } catch { return undefined; } })() ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, K, { auth: { persistSession: false } });
const E = (k: string, d = "") => Deno.env.get(k) ?? d;
const BOT = E("TELEGRAM_BOT_TOKEN");
const CM = { key: E("CREATOMATE_API_KEY"), tpl: E("CREATOMATE_TEMPLATE_ID"), video: E("CREATOMATE_VIDEO_EL", "Video"), text: E("CREATOMATE_TEXT_EL", "Caption") };
const IG = { user: E("IG_USER_ID"), token: E("IG_TOKEN"), host: E("IG_HOST", "graph.instagram.com"), ver: E("IG_API_VERSION", "v25.0") };
const TH = { user: E("THREADS_USER_ID"), token: E("THREADS_TOKEN") };
const WA = { token: E("WA_TOKEN"), phone: E("WA_PHONE_ID"), ver: E("WA_API_VERSION", "v25.0"), review: E("WA_REVIEW_TEMPLATE") };
const AI = { key: E("ANTHROPIC_API_KEY"), model: E("SOCIAL_MODEL", E("INBOX_MODEL", "claude-haiku-5-5")) };
const has = { creatomate: !!(CM.key && CM.tpl), instagram: !!(IG.user && IG.token), threads: !!(TH.user && TH.token), whatsapp: !!(WA.token && WA.phone), telegram: !!BOT };
const BUCKET = "social-clips";
const MAX_TG = 20 * 1024 * 1024; // больше бот Telegram скачать не может

// deno-lint-ignore no-explicit-any
type Any = any;
async function tg(method: string, body: Record<string, unknown>): Promise<Any> {
  if (!BOT) return { ok: false, description: "нет TELEGRAM_BOT_TOKEN" };
  const r = await fetch(`https://api.telegram.org/bot${BOT}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return await r.json().catch(() => ({}));
}
const state = async (k: string) => (await db.from("barber_state").select("value").eq("key", k).maybeSingle()).data?.value as string | undefined;
async function tpl(key: string, v: Record<string, string | number> = {}) {
  const { data } = await db.from("inbox_templates").select("key,text").in("key", [key, "info_booking_url", "info_2gis", "info_google"]);
  const T = Object.fromEntries((data ?? []).map((r: Any) => [r.key, r.text]));
  const all: Record<string, string | number> = { booking_url: T.info_booking_url || "по ссылке в профиле", link_2gis: T.info_2gis || "", link_google: T.info_google || "", ...v };
  return String(T[key] ?? key).replace(/\{(\w+)\}/g, (_, x) => (x in all ? String(all[x]) : "")).replace(/\n{3,}/g, "\n\n").trim();
}
async function owners(): Promise<string[]> {
  const { data } = await db.from("barber_chats").select("chat_id");
  return (data ?? []).map((r: Any) => String(r.chat_id));
}
async function setConn() {
  const rows = Object.entries(has).map(([k, v]) => ({ key: "conn_" + k, value: v ? "1" : "0" }));
  await db.from("barber_state").upsert(rows, { onConflict: "key" });
}
const upd = (id: number, patch: Record<string, unknown>) => db.from("social_clips").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
// журнал шагов ролика — его показывает хаб на странице «Как работают ролики»
const ev = (id: number | undefined, stage: string, text: string, actor = "система") => id ? db.from("social_events").insert({ clip_id: id, stage, text, actor }) : Promise.resolve();
const isDemo = (c: Any) => c?.source === "demo";

// ---------- ближайший слот публикации (время салона UTC+5) ----------
async function nextSlot(): Promise<string> {
  const slots = ((await state("social_slots")) ?? "12:00,19:00").split(",").map((s) => s.trim()).filter((s) => /^\d{1,2}:\d{2}$/.test(s)).sort();
  const nowL = new Date(Date.now() + 5 * 3600e3);
  for (let d = 0; d < 3; d++) for (const s of slots) {
    const [h, m] = s.split(":").map(Number);
    const t = Date.UTC(nowL.getUTCFullYear(), nowL.getUTCMonth(), nowL.getUTCDate() + d, h, m) - 5 * 3600e3;
    if (t > Date.now() + 5 * 60e3) return new Date(t).toISOString();
  }
  return new Date(Date.now() + 3600e3).toISOString();
}
const whenL = (iso: string) => new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Almaty", weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

// ---------- 1. приём ролика ----------
async function intake(msg: Any) {
  const v = msg.video ?? msg.video_note ?? (String(msg.document?.mime_type ?? "").startsWith("video/") ? msg.document : null);
  if (!v) return { ok: false, error: "not a video" };
  const author = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || "мастер";
  const w = v.width ?? v.length ?? 0, h = v.height ?? v.length ?? 0, dur = v.duration ?? 0, size = v.file_size ?? 0;
  const issues: string[] = [];
  if (w && h && w > h) issues.push("снято горизонтально, для Reels нужно вертикально");
  if (dur && dur < 5) issues.push("короче 5 секунд");
  if (dur > 90) issues.push("длиннее 90 секунд");
  const tooBig = size > MAX_TG;
  if (tooBig) issues.push("файл больше 20 МБ — пришлите покороче или в меньшем качестве");
  const caption = String(msg.caption ?? "").slice(0, 300);
  const { data: row } = await db.from("social_clips").insert({
    chat_id: String(msg.chat.id), author, kind: msg.video ? "video" : msg.video_note ? "video_note" : "document", file_id: v.file_id, file_unique_id: v.file_unique_id,
    duration: dur, width: w, height: h, size_bytes: size, caption, issues, status: tooBig ? "rejected" : "new", note: tooBig ? "файл больше 20 МБ" : null,
  }).select("id").single();
  await ev(row?.id, "shot", `${author} прислал видео боту: ${dur} сек, ${w}×${h}`, author);
  await ev(row?.id, "check", issues.length ? "Проверка формата: " + issues.join("; ") : "Проверка формата: всё в порядке");
  if (tooBig) { await ev(row?.id, "check", "Не принят: файл больше 20 МБ, мастеру ушло объяснение"); await tg("sendMessage", { chat_id: msg.chat.id, text: "Не смог принять ролик: " + issues.join("; ") + "." }); return { ok: true, id: row?.id, rejected: true }; }
  await tg("sendMessage", { chat_id: msg.chat.id, text: await tpl("clip_received", { issues: issues.length ? ", но есть замечания: " + issues.join("; ") : "" }) });
  const text = await tpl("clip_owner", { author, issues: issues.length ? ` (замечания: ${issues.join("; ")})` : "", caption: caption ? "Подпись мастера: " + caption : "" });
  for (const o of await owners()) await tg("sendVideo", { chat_id: o, video: v.file_id, caption: text.slice(0, 1024),
    reply_markup: { inline_keyboard: [[{ text: "В монтаж", callback_data: `clip:go:${row?.id}` }, { text: "Отклонить", callback_data: `clip:no:${row?.id}` }]] } });
  await ev(row?.id, "owner", "Карточка ушла владельцу в Telegram: «В монтаж» или «Отклонить»");
  return { ok: true, id: row?.id, issues };
}

// ---------- 1б. демо: открытое видео вместо ролика мастера ----------
async function demo(b: Any) {
  const w = Number(b.w) || 0, h = Number(b.h) || 0, dur = Number(b.dur) || 0;
  const issues: string[] = [];
  if (w && h && w > h) issues.push("снято горизонтально, для Reels нужно вертикально");
  if (dur && dur < 5) issues.push("короче 5 секунд");
  if (dur > 90) issues.push("длиннее 90 секунд");
  const { data: row, error } = await db.from("social_clips").insert({
    source: "demo", source_url: b.url, source_credit: b.credit, author: "Демо-мастер", kind: "video", file_id: "demo",
    duration: dur, width: w, height: h, caption: String(b.title ?? "").slice(0, 300), issues, status: "new",
  }).select("id").single();
  if (error || !row) return { ok: false, error: error?.message };
  await ev(row.id, "shot", `Демо: вместо мастера взяли открытое видео «${b.title}» (${b.credit}), ${dur} сек, ${w}×${h}`, "демо");
  await ev(row.id, "check", issues.length ? "Проверка формата: " + issues.join("; ") + ". Мастер получил бы это замечание сразу" : "Проверка формата: всё в порядке");
  await ev(row.id, "owner", "Ждёт решения владельца. В жизни — карточка в Telegram, в демо — кнопки здесь, в хабе");
  return { ok: true, id: row.id, issues };
}

// ---------- 2. монтаж ----------
async function sourceUrl(c: Any): Promise<string | null> {
  if (!c.storage_path && c.source_url) {
    const r = await fetch(c.source_url);
    if (!r.ok) { await upd(c.id, { status: "failed", error: "не скачалось видео по ссылке: HTTP " + r.status }); return null; }
    const path = `raw/${c.id}.mp4`;
    const up = await db.storage.from(BUCKET).upload(path, new Uint8Array(await r.arrayBuffer()), { contentType: "video/mp4", upsert: true });
    if (up.error) { await upd(c.id, { status: "failed", error: "хранилище: " + up.error.message }); return null; }
    c.storage_path = path; await upd(c.id, { storage_path: path });
  }
  if (!c.storage_path) {
    const f = await tg("getFile", { file_id: c.file_id });
    if (!f.ok) { await upd(c.id, { status: "failed", error: "Telegram не отдал файл: " + (f.description ?? "") }); return null; }
    const r = await fetch(`https://api.telegram.org/file/bot${BOT}/${f.result.file_path}`);
    if (!r.ok) { await upd(c.id, { status: "failed", error: "не скачался файл из Telegram" }); return null; }
    const path = `raw/${c.id}.mp4`;
    const up = await db.storage.from(BUCKET).upload(path, new Uint8Array(await r.arrayBuffer()), { contentType: "video/mp4", upsert: true });
    if (up.error) { await upd(c.id, { status: "failed", error: "хранилище: " + up.error.message }); return null; }
    c.storage_path = path; await upd(c.id, { storage_path: path });
  }
  const { data } = await db.storage.from(BUCKET).createSignedUrl(c.storage_path, 60 * 60 * 24 * 7);
  return data?.signedUrl ?? null;
}

// ---------- подписи: 3 варианта голосом салона ----------
async function captions(c: Any): Promise<{ list: string[]; by: string }> {
  const T = Object.fromEntries(((await db.from("inbox_templates").select("key,text").in("key", ["social_voice", "social_examples", "social_caption"])).data ?? []).map((r: Any) => [r.key, r.text]));
  const base = await tpl("social_caption", { service: c.caption || "Стрижка", author: c.author || "мастер" });
  if (AI.key) {
    try {
      const prompt = `Ты пишешь подписи к Reels барбершопа.\n\nПравила голоса:\n${T.social_voice ?? ""}\n\nПримеры подписей салона (подражай тону, не копируй):\n${T.social_examples ?? ""}\n\nО ролике: ${c.caption || "стрижка"}; мастер: ${c.author || "мастер"}; длительность ${c.duration || "?"} сек.\nОбязательная концовка или смысл: ${base}\n\nНапиши 3 разных варианта подписи (до 300 знаков каждый): 1) коротко и дерзко, 2) про результат и мастера, 3) с вопросом к зрителю. Ответ — только JSON-массив из 3 строк.`;
      const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": AI.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: AI.model, max_tokens: 700, messages: [{ role: "user", content: prompt }] }) });
      const j = await r.json();
      const txt = String(j?.content?.[0]?.text ?? ""), m = txt.match(/\[[\s\S]*\]/);
      const list = m ? (JSON.parse(m[0]) as string[]).map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : [];
      if (list.length) return { list, by: "ИИ (" + AI.model + ")" };
    } catch (e) { console.error("captions", e); }
  }
  // без ИИ: 3 случайных шаблона из банка (правится в хабе, через строку ---)
  const bank = String(await tpl("social_caption_bank", { service: c.caption || "Стрижка", author: c.author || "мастер" })).split(/\n\s*-{3,}\s*\n/).map((x) => x.trim()).filter((x) => x && x !== "social_caption_bank");
  for (let i = bank.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [bank[i], bank[j]] = [bank[j], bank[i]]; }
  const list = bank.length ? bank.slice(0, 3) : [base];
  return { by: `шаблоны: 3 случайных из ${bank.length || 1} (ИИ не подключён)`, list };
}

async function startRender(c: Any, chat?: string) {
  const src = await sourceUrl(c);
  if (!src) { if (chat) await tg("sendMessage", { chat_id: chat, text: "Не получилось взять видео в работу. Причина — в хабе, раздел «Соцсети»." }); return; }
  const cap = await captions(c);
  const post_caption = cap.list[0];
  await ev(c.id, "caption", `Подписи: ${cap.list.length} варианта, писал ${cap.by}. По умолчанию — первый`);
  if (!has.creatomate) {
    await upd(c.id, { status: "review", render_url: src, post_caption, captions: cap.list, caption_by: cap.by, error: null, note: "монтаж не подключён: на одобрение ушёл исходник" });
    await ev(c.id, "edit", "Монтаж (Creatomate) не подключён — дальше идёт исходник без титров и обрезки под 9:16");
    return askApprove(c.id);
  }
  const secret = await state("render_secret");
  const r = await fetch("https://api.creatomate.com/v2/renders", {
    method: "POST", headers: { authorization: `Bearer ${CM.key}`, "content-type": "application/json" },
    body: JSON.stringify({ template_id: CM.tpl, modifications: { [CM.video]: src, [CM.text]: c.caption || "" }, webhook_url: `${URL_}/functions/v1/social?render=${secret}&clip=${c.id}` }),
  });
  const j = await r.json().catch(() => ({}));
  const rend = Array.isArray(j) ? j[0] : j;
  if (!r.ok || !rend?.id) { await upd(c.id, { status: "failed", error: "Creatomate: " + (rend?.message ?? r.status) }); await ev(c.id, "edit", "Монтаж не запустился: " + (rend?.message ?? r.status)); return; }
  await upd(c.id, { status: "rendering", render_id: rend.id, post_caption, captions: cap.list, caption_by: cap.by, error: null });
  await ev(c.id, "edit", "Монтаж запущен в Creatomate по шаблону бренда: обрезка 9:16, титры, логотип");
  if (chat) await tg("sendMessage", { chat_id: chat, text: "Монтирую. Пришлю на одобрение через 1–2 минуты." });
}

async function renderDone(id: number, rend: Any) {
  const { data: c } = await db.from("social_clips").select("*").eq("id", id).maybeSingle();
  if (!c || c.status !== "rendering") return;
  if (rend?.status === "succeeded" && rend.url) { await upd(id, { status: "review", render_url: rend.url, note: null }); await ev(id, "edit", "Монтаж готов"); return askApprove(id); }
  if (rend?.status === "failed") {
    await upd(id, { status: "failed", error: "монтаж не удался: " + (rend.error_message ?? "") });
    await ev(id, "edit", "Монтаж не удался: " + (rend.error_message ?? ""));
    if (isDemo(c)) return;
    for (const o of await owners()) await tg("sendMessage", { chat_id: o, text: `Монтаж ролика №${id} не удался. Причина — в хабе, раздел «Соцсети».` });
  }
}

async function askApprove(id: number) {
  const { data: c } = await db.from("social_clips").select("*").eq("id", id).maybeSingle();
  if (!c) return;
  await ev(id, "approve", isDemo(c) ? "Готовый ролик и подпись ждут одобрения владельца (в демо — кнопки в хабе)" : "Готовый ролик и подпись ушли владельцу в Telegram на одобрение");
  if (isDemo(c)) return;
  const caption = (await tpl("clip_ready", { post_caption: c.post_caption ?? "" })) + (c.note ? `\n\n(${c.note})` : "");
  const kb = { inline_keyboard: [[{ text: "Опубликовать в ближайший слот", callback_data: `clip:pub:${id}` }], [{ text: "Сейчас", callback_data: `clip:now:${id}` }, { text: "Переделать", callback_data: `clip:redo:${id}` }, { text: "Отклонить", callback_data: `clip:no:${id}` }]] };
  for (const o of await owners()) {
    const r = await tg("sendVideo", { chat_id: o, video: c.render_url, caption: caption.slice(0, 1024), reply_markup: kb });
    if (!r.ok) await tg("sendMessage", { chat_id: o, text: caption + "\n\nВидео: " + c.render_url, reply_markup: kb });
  }
}

// ---------- 3. кнопки владельца ----------
async function button(q: Any) {
  const [, act, idS] = String(q.data).split(":");
  const id = Number(idS), chat = String(q.message?.chat?.id ?? "");
  await tg("answerCallbackQuery", { callback_query_id: q.id });
  if (q.message?.message_id) await tg("editMessageReplyMarkup", { chat_id: chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
  return await doAct(id, act, chat, "владелец (Telegram)");
}

async function doAct(id: number, act: string, chat: string, who: string, arg?: number) {
  const { data: c } = await db.from("social_clips").select("*").eq("id", id).maybeSingle();
  if (!c) return { ok: false };
  const say = (text: string) => chat ? tg("sendMessage", { chat_id: chat, text }) : Promise.resolve();
  if (act === "cap") {
    const list = (c.captions ?? []) as string[];
    if (arg == null || !list[arg]) return { ok: false };
    await upd(id, { post_caption: list[arg] });
    await ev(id, "caption", `Выбран вариант подписи №${arg + 1}`, who);
    return { ok: true };
  }
  if (act === "no") {
    await ev(id, "owner", "Отклонил", who);
    await upd(id, { status: "declined" });
    await say(`Ролик №${id} отклонён.`);
    if (c.chat_id && c.chat_id !== chat && !isDemo(c)) await tg("sendMessage", { chat_id: c.chat_id, text: "Этот ролик не пойдёт в публикацию. Посмотрите чек-лист съёмки: /clip" });
  } else if (act === "go" || act === "redo") {
    await ev(id, "owner", act === "redo" ? "Попросил переделать монтаж" : "Отправил в монтаж", who);
    if (act === "redo") await upd(id, { render_url: null, render_id: null });
    await startRender({ ...c, render_url: null }, chat || undefined);
  } else if (act === "pub" || act === "now") {
    const at = act === "now" ? new Date().toISOString() : await nextSlot();
    await upd(id, { status: "scheduled", scheduled_at: at, error: null });
    await ev(id, "queue", act === "now" ? "Одобрил: публиковать сейчас" : `Одобрил: в очередь на ближайший слот — ${whenL(at)}`, who);
    const wait = !has.instagram && !has.threads ? "\nInstagram и Threads пока не подключены — ролик дождётся подключения в очереди." : "";
    await say((act === "now" ? "Публикую сейчас." : `Поставил на ${whenL(at)}.`) + wait);
    if (act === "now") await publishDue();
  }
  return { ok: true };
}

// ---------- 4. публикация ----------
async function igCall(path: string, params: Record<string, string>, method = "POST") {
  const u = new URL(`https://${IG.host}/${IG.ver}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: IG.token });
  const r = method === "GET" ? await fetch(u + "?" + body) : await fetch(u, { method, body });
  return await r.json().catch(() => ({}));
}
async function thCall(path: string, params: Record<string, string>, method = "POST") {
  const u = new URL(`https://graph.threads.net/v1.0/${path}`);
  const body = new URLSearchParams({ ...params, access_token: TH.token });
  const r = method === "GET" ? await fetch(u + "?" + body) : await fetch(u, { method, body });
  return await r.json().catch(() => ({}));
}

async function publishDue() {
  const out: Any[] = [];
  const { data: due } = await db.from("social_clips").select("*").eq("status", "scheduled").lte("scheduled_at", new Date().toISOString()).limit(5);
  const demoOk = (await state("social_demo_publish")) === "1";
  for (const c of due ?? []) {
    if (!has.instagram && !has.threads) {
      if (c.note !== "ждёт подключения Instagram и Threads") { await upd(c.id, { note: "ждёт подключения Instagram и Threads" }); await ev(c.id, "publish", "Время слота пришло, но Instagram и Threads не подключены — ролик ждёт в очереди"); }
      out.push({ id: c.id, waiting: true }); continue;
    }
    if (isDemo(c) && !demoOk) {
      if (c.note !== "демо не публикуется в боевые аккаунты") { await upd(c.id, { note: "демо не публикуется в боевые аккаунты" }); await ev(c.id, "publish", "Демо-ролик не уходит в аккаунты, пока не включён тестовый режим публикации (social_demo_publish)"); }
      out.push({ id: c.id, demo_blocked: true }); continue;
    }
    // ссылка на видео живёт 7 дней — освежаем перед отправкой
    const video = c.storage_path && !has.creatomate ? await sourceUrl(c) : c.render_url;
    const patch: Record<string, unknown> = { status: "uploading", note: null };
    if (has.instagram && !c.ig_container) {
      const j = await igCall(`${IG.user}/media`, { media_type: "REELS", video_url: video, caption: (c.post_caption ?? "").slice(0, 2200), share_to_feed: "true" });
      if (j.id) patch.ig_container = j.id; else patch.error = "Instagram: " + (j.error?.message ?? "не принял видео");
    }
    if (has.threads && !c.threads_container) {
      const j = await thCall(`${TH.user}/threads`, { media_type: "VIDEO", video_url: video, text: (c.post_caption ?? "").slice(0, 500) });
      if (j.id) patch.threads_container = j.id; else patch.error = ((patch.error ?? "") + " Threads: " + (j.error?.message ?? "не принял видео")).trim();
    }
    if (!patch.ig_container && !patch.threads_container && !c.ig_container && !c.threads_container) patch.status = "failed";
    await ev(c.id, "publish", patch.status === "failed" ? "Публикация не удалась: " + (patch.error ?? "") : "Видео загружается в Instagram/Threads, Meta его обрабатывает" + (patch.error ? ". " + patch.error : ""));
    await upd(c.id, patch); out.push({ id: c.id, ...patch });
  }
  // контейнеры, которые Meta ещё обрабатывает
  const { data: up } = await db.from("social_clips").select("*").eq("status", "uploading").limit(10);
  for (const c of up ?? []) {
    const patch: Record<string, unknown> = {};
    if (c.ig_container && !c.ig_media_id) {
      const s = await igCall(c.ig_container, { fields: "status_code" }, "GET");
      if (s.status_code === "FINISHED") { const p = await igCall(`${IG.user}/media_publish`, { creation_id: c.ig_container }); if (p.id) patch.ig_media_id = p.id; else patch.error = "Instagram: " + (p.error?.message ?? "не опубликовал"); }
      else if (s.status_code === "ERROR" || s.status_code === "EXPIRED") patch.error = "Instagram отклонил видео (" + s.status_code + ")";
    }
    if (c.threads_container && !c.threads_id) {
      const s = await thCall(c.threads_container, { fields: "status,error_message" }, "GET");
      if (s.status === "FINISHED") { const p = await thCall(`${TH.user}/threads_publish`, { creation_id: c.threads_container }); if (p.id) patch.threads_id = p.id; else patch.error = "Threads: " + (p.error?.message ?? "не опубликовал"); }
      else if (s.status === "ERROR" || s.status === "EXPIRED") patch.error = "Threads отклонил видео: " + (s.error_message ?? s.status);
    }
    const igDone = !c.ig_container || c.ig_media_id || patch.ig_media_id, thDone = !c.threads_container || c.threads_id || patch.threads_id;
    if (igDone && thDone) {
      patch.status = "published"; patch.published_at = new Date().toISOString();
      await ev(c.id, "publish", "Опубликован" + (c.ig_container ? " в Instagram" : "") + (c.threads_container ? " и в Threads" : "") + ". Дальше комментарии и директ разбирает бот");
      if (!isDemo(c)) for (const o of await owners()) await tg("sendMessage", { chat_id: o, text: `Ролик №${c.id} опубликован${c.ig_container ? " в Instagram" : ""}${c.ig_container && c.threads_container ? " и" : ""}${c.threads_container ? " в Threads" : ""}.` });
    } else if (patch.error && String(patch.error).includes("отклонил")) patch.status = "failed";
    if (Object.keys(patch).length) await upd(c.id, patch);
    out.push({ id: c.id, ...patch });
  }
  return out;
}

// ---------- 5. просьбы об отзывах ----------
// Через 2–6 часов после визита, одному гостю не чаще раза в 90 дней, всем одинаково (без бонусов и без отбора довольных).
async function reviewsDue(dry = false) {
  const { data: links } = await db.from("inbox_templates").select("key,text").in("key", ["info_2gis", "info_google"]);
  const L = Object.fromEntries((links ?? []).map((r: Any) => [r.key, r.text]));
  if (!L.info_2gis && !L.info_google) return { skipped: "нет ссылок на 2ГИС и Google" };
  const nowL = new Date(Date.now() + 5 * 3600e3);
  const fromS = new Date(nowL.getTime() - 6 * 3600e3).toISOString().slice(0, 16), toS = new Date(nowL.getTime() - 2 * 3600e3).toISOString().slice(0, 16);
  const { data: bks } = await db.from("sal_bookings").select("id,chat_id,channel,guest_name,staff_id,starts_at,duration_min").eq("status", "booked").in("channel", ["whatsapp", "telegram"]).gte("starts_at", fromS).lte("starts_at", toS);
  const out: Any[] = [];
  for (const b of bks ?? []) {
    const end = new Date(new Date(b.starts_at + "Z").getTime() + (b.duration_min ?? 60) * 60e3);
    if (end.getTime() > nowL.getTime() - 2 * 3600e3) continue;
    const { data: prev } = await db.from("review_requests").select("id").eq("chat_id", b.chat_id).gt("sent_at", new Date(Date.now() - 90 * 864e5).toISOString()).limit(1);
    if (prev?.length) continue;
    const master = (await db.from("sal_staff").select("name").eq("id", b.staff_id).maybeSingle()).data?.name ?? "";
    const text = await tpl("review_ask", { name_comma: b.guest_name ? ", " + b.guest_name : "", master });
    let status = "dry", error: string | null = null;
    if (!dry && b.channel === "telegram" && has.telegram) {
      const r = await tg("sendMessage", { chat_id: b.chat_id, text, disable_web_page_preview: true }); status = r.ok ? "sent" : "failed"; error = r.ok ? null : r.description;
    } else if (!dry && b.channel === "whatsapp" && has.whatsapp) {
      // вне 24-часового окна WhatsApp разрешает только одобренный шаблон
      const { data: lastIn } = await db.from("inbox_messages").select("created_at").eq("chat_id", b.chat_id).eq("dir", "in").order("id", { ascending: false }).limit(1);
      const open = lastIn?.[0] && Date.now() - new Date(lastIn[0].created_at).getTime() < 23.5 * 3600e3;
      const body = open ? { type: "text", text: { body: text, preview_url: false } }
        : WA.review ? { type: "template", template: { name: WA.review, language: { code: "ru" }, components: [{ type: "body", parameters: [{ type: "text", text: b.guest_name || "гость" }, { type: "text", text: master || "мастер" }] }] } } : null;
      if (!body) { error = "нет одобренного шаблона WhatsApp (WA_REVIEW_TEMPLATE)"; }
      else {
        const r = await fetch(`https://graph.facebook.com/${WA.ver}/${WA.phone}/messages`, { method: "POST", headers: { authorization: `Bearer ${WA.token}`, "content-type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: b.chat_id, ...body }) });
        const j = await r.json().catch(() => ({})); status = r.ok ? "sent" : "failed"; error = r.ok ? null : (j.error?.message ?? `HTTP ${r.status}`);
      }
    } else if (!dry) error = b.channel === "whatsapp" ? "WhatsApp не подключён" : "Telegram не подключён";
    await db.from("review_requests").insert({ chat_id: b.chat_id, channel: b.channel, booking_id: b.id, guest_name: b.guest_name, status, error });
    out.push({ booking: b.id, status, error, text: dry ? text : undefined });
  }
  return out;
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  // вебхук Creatomate: секрет в адресе
  if (u.searchParams.get("render")) {
    const sec = await state("render_secret");
    if (!sec || u.searchParams.get("render") !== sec) return new Response("forbidden", { status: 403 });
    const rend = await req.json().catch(() => ({}));
    await renderDone(Number(u.searchParams.get("clip")), Array.isArray(rend) ? rend[0] : rend);
    return new Response("ok");
  }
  const key = await state("cron_key");
  if (!key || req.headers.get("x-cron-key") !== key) return new Response("forbidden", { status: 403 });
  const body = await req.json().catch(() => ({}));
  try {
    await setConn();
    if (body.mode === "intake") return Response.json(await intake(body.msg ?? {}));
    if (body.mode === "button") return Response.json(await button(body.cb ?? {}));
    if (body.mode === "demo") return Response.json(await demo(body));
    if (body.mode === "hub") {
      return Response.json(await doAct(Number(body.id), String(body.act), "", "владелец (хаб)", body.arg == null ? undefined : Number(body.arg)));
    }
    if (body.mode === "checklist") { const r = await tg("sendMessage", { chat_id: body.chat_id, text: await tpl("clip_checklist") }); return Response.json({ ok: !!r.ok }); }
    if (body.mode === "tick") {
      // монтаж, который не вернулся вебхуком, проверяем сами
      if (has.creatomate) {
        const { data: rs } = await db.from("social_clips").select("id,render_id").eq("status", "rendering").lt("updated_at", new Date(Date.now() - 3 * 60e3).toISOString()).limit(5);
        for (const c of rs ?? []) { const r = await fetch(`https://api.creatomate.com/v2/renders/${c.render_id}`, { headers: { authorization: `Bearer ${CM.key}` } }); await renderDone(c.id, await r.json().catch(() => ({}))); }
      }
      return Response.json({ ok: true, conn: has, published: await publishDue(), reviews: await reviewsDue(!!body.dry) });
    }
    if (body.mode === "reviews") return Response.json({ ok: true, reviews: await reviewsDue(!!body.dry) });
    return Response.json({ ok: false, error: "unknown mode" }, { status: 400 });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});

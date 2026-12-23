// Вебхук Instagram для хаба барбершопа: директ и комментарии.
// GET  — проверка вебхука Meta: hub.verify_token сверяется с barber_state.ig_verify.
// POST — события Meta, подпись X-Hub-Signature-256 проверяется секретом приложения IG_APP_SECRET.
//   messaging (директ)  → гость написал или нажал быстрый ответ: передаём в inbox-bot (канал instagram);
//                         сообщение с is_echo — ответил сам аккаунт (администратор из приложения): пишем в ленту как ответ администратора;
//   changes / comments  → спам скрываем, негатив сразу администратору в Telegram, на вопрос — ответ в директ и короткий ответ под комментарием.
// Без IG_TOKEN комментарии только разбираются и пишутся в журнал (action = dry).
import { createClient } from "npm:@supabase/supabase-js@2";

const K = (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default; } catch { return undefined; } })() ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, K, { auth: { persistSession: false } });
const E = (k: string, d = "") => Deno.env.get(k) ?? d;
const SECRET = E("IG_APP_SECRET");
const IG = { user: E("IG_USER_ID"), token: E("IG_TOKEN"), host: E("IG_HOST", "graph.instagram.com"), ver: E("IG_API_VERSION", "v25.0") };
const BOT = E("TELEGRAM_BOT_TOKEN");
// deno-lint-ignore no-explicit-any
type Any = any;

const state = async (k: string) => (await db.from("barber_state").select("value").eq("key", k).maybeSingle()).data?.value as string | undefined;
const tplText = async (k: string) => (await db.from("inbox_templates").select("text").eq("key", k).maybeSingle()).data?.text as string | undefined;

async function validSig(raw: string, header: string | null): Promise<boolean> {
  if (!SECRET || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const got = header.slice(7);
  if (got.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function ig(path: string, init: { method?: string; json?: unknown; form?: Record<string, string> } = {}) {
  const u = `https://${IG.host}/${IG.ver}/${path}`;
  const r = init.json
    ? await fetch(u, { method: "POST", headers: { authorization: `Bearer ${IG.token}`, "content-type": "application/json" }, body: JSON.stringify(init.json) })
    : await fetch(u + (init.method === "GET" ? "?" + new URLSearchParams({ ...(init.form ?? {}), access_token: IG.token }) : ""),
      init.method === "GET" ? {} : { method: "POST", body: new URLSearchParams({ ...(init.form ?? {}), access_token: IG.token }) });
  return await r.json().catch(() => ({}));
}

async function notifyAdmins(text: string) {
  if (!BOT) return;
  const { data } = await db.from("barber_chats").select("chat_id");
  for (const r of data ?? []) await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: r.chat_id, text }) }).catch(() => null);
}

const SPAM = /(https?:\/\/|t\.me\/|wa\.me\/|заработ|крипт|инвест|казино|ставк|подпишись|взаимн|promo|18\+)/i;
const NEG = /(ужас|плохо|отврат|не совету|хамств|хамил|испорт|кошмар|разочар|жалоб|обман|верните)/i;
const ASK = /(цен|сколько|стоит|стоимост|запис|свободн|окошк|адрес|где вы|прайс|работаете|\?)/i;
export const classify = (t: string) => (SPAM.test(t) ? "spam" : NEG.test(t) ? "negative" : ASK.test(t) ? "question" : "other");

async function onComment(v: Any) {
  if (!v?.id || (IG.user && String(v.from?.id) === IG.user)) return; // свои ответы не трогаем
  const dup = await db.from("social_comments").select("id").eq("id", String(v.id)).maybeSingle();
  if (dup.data) return;
  const text = String(v.text ?? ""), kind = classify(text), author = v.from?.username ?? "";
  let action = "none";
  const live = !!(IG.user && IG.token);
  if (kind === "spam") {
    if (live) { const r = await ig(String(v.id), { form: { hide: "true" } }); action = r.success ? "hidden" : "hide_failed"; } else action = "dry";
  } else if (kind === "negative") {
    await notifyAdmins(`Негативный комментарий в Instagram от @${author}:\n«${text}»\nОтветьте лично — бот такие комментарии не трогает.`);
    action = "admin";
  } else if (kind === "question") {
    if (live) {
      const dm = await ig(`${IG.user}/messages`, { json: { recipient: { comment_id: v.id }, message: { text: (await tplText("ig_comment_dm")) ?? "Здравствуйте! Помогу записаться." } } });
      const pub = await ig(`${v.id}/replies`, { form: { message: (await tplText("ig_comment_reply")) ?? "Ответили в директ" } });
      action = dm.message_id ? (pub.id ? "dm+reply" : "dm") : "dm_failed";
    } else action = "dry";
  }
  await db.from("social_comments").insert({ id: String(v.id), platform: "instagram", media_id: v.media?.id ?? null, author, text, kind, action });
}

async function onMessaging(ev: Any, cron: string) {
  const m = ev.message;
  if (m?.is_deleted || ev.read || ev.reaction) return;
  if (m?.is_echo) {
    // ответ самого аккаунта. Если это наш бот — запись уже есть (по mid или по тексту за последние 30 секунд)
    const to = String(ev.recipient?.id ?? "");
    const dup = await db.from("inbox_messages").select("id").eq("ext_id", m.mid).limit(1);
    if (dup.data?.length) return;
    const recent = await db.from("inbox_messages").select("id").eq("chat_id", to).eq("dir", "out").eq("text", m.text ?? "").gt("created_at", new Date(Date.now() - 30e3).toISOString()).limit(1);
    if (recent.data?.length) { await db.from("inbox_messages").update({ ext_id: m.mid }).eq("id", recent.data[0].id); return; }
    await db.from("inbox_messages").insert({ chat_id: to, channel: "instagram", dir: "staff", actor: "admin", ext_id: m.mid, text: m.text ?? "[вложение]", status: "sent", status_at: new Date(ev.timestamp ?? Date.now()).toISOString() });
    return;
  }
  const from = String(ev.sender?.id ?? "");
  if (!from || from === IG.user) return;
  const data = m?.quick_reply?.payload ?? ev.postback?.payload;
  const text = m?.text ?? (m?.attachments?.length ? "[вложение]" : undefined);
  if (!data && text === undefined) return;
  if (m?.mid) { const dup = await db.from("inbox_messages").select("id").eq("ext_id", m.mid).limit(1); if (dup.data?.length) return; }
  let name = "";
  if (IG.token) { const p = await ig(from, { method: "GET", form: { fields: "name,username" } }); name = p.name || p.username || ""; }
  await fetch(URL_ + "/functions/v1/inbox-bot", {
    method: "POST", headers: { "content-type": "application/json", "x-cron-key": cron },
    body: JSON.stringify({ source: "instagram", msg: { from, name, id: m?.mid ?? null, ...(data ? { data } : { text }) } }),
  }).catch((e) => console.error("inbox-bot", e));
}

async function process(body: Any) {
  if (body.object !== "instagram") return;
  const cron = (await state("cron_key")) ?? "";
  for (const entry of body.entry ?? []) {
    for (const ev of entry.messaging ?? []) await onMessaging(ev, cron);
    for (const ch of entry.changes ?? []) if (ch.field === "comments") await onComment(ch.value);
  }
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  if (req.method === "GET") {
    const tok = await state("ig_verify");
    if (u.searchParams.get("hub.mode") === "subscribe" && tok && u.searchParams.get("hub.verify_token") === tok)
      return new Response(u.searchParams.get("hub.challenge") ?? "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  // тест разбора комментариев без Meta: x-cron-key и {test_comment:{...}}
  const cron = await state("cron_key");
  if (cron && req.headers.get("x-cron-key") === cron) {
    const b = JSON.parse(raw || "{}");
    if (b.test_comment) { await onComment(b.test_comment); return Response.json({ ok: true, kind: classify(String(b.test_comment.text ?? "")) }); }
    return Response.json({ ok: false }, { status: 400 });
  }
  if (!(await validSig(raw, req.headers.get("x-hub-signature-256")))) return new Response("forbidden", { status: 403 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  const work = process(body).catch((e) => console.error(e));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(work); else await work;
  return new Response("ok");
});

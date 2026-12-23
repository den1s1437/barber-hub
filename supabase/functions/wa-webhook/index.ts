// Вебхук WhatsApp Cloud API для хаба барбершопа.
// GET  — проверка вебхука Meta: hub.verify_token сверяется с barber_state.wa_verify.
// POST — события Meta, подпись X-Hub-Signature-256 проверяется секретом приложения WA_APP_SECRET:
//   messages            → гость написал или нажал кнопку: отметить «прочитано» и передать в inbox-bot;
//   statuses            → отправлено / доставлено / прочитано / ошибка по нашим сообщениям;
//   smb_message_echoes  → администратор ответил с телефона (номер в совместной работе с приложением):
//                         пишем в ленту как ответ администратора, чтобы было видно, кто и когда ответил.
import { createClient } from "npm:@supabase/supabase-js@2";

const K = (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default; } catch { return undefined; } })() ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, K, { auth: { persistSession: false } });
const SECRET = Deno.env.get("WA_APP_SECRET") ?? "";
const TOKEN = Deno.env.get("WA_TOKEN") ?? "";
const PHONE = Deno.env.get("WA_PHONE_ID") ?? "";
const VER = Deno.env.get("WA_API_VERSION") ?? "v25.0";

const state = async (key: string) => (await db.from("barber_state").select("value").eq("key", key).maybeSingle()).data?.value as string | undefined;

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

async function markRead(id: string) {
  if (!TOKEN || !PHONE) return;
  await fetch(`https://graph.facebook.com/${VER}/${PHONE}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: id }),
  }).catch(() => null);
}

// deno-lint-ignore no-explicit-any
function readMessage(m: any): { text?: string; data?: string } {
  if (m.type === "text") return { text: m.text?.body ?? "" };
  if (m.type === "interactive") return { data: m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id };
  if (m.type === "button") { const p = String(m.button?.payload ?? ""); return /^(menu|menu:\w+)$/.test(p) ? { data: p } : { text: m.button?.text ?? p }; }
  const kind: Record<string, string> = { image: "фото", video: "видео", audio: "голосовое", document: "файл", sticker: "стикер", location: "геометка", contacts: "контакт", reaction: "реакция" };
  return { text: `[${kind[m.type] ?? m.type}]` };
}

// deno-lint-ignore no-explicit-any
async function process(body: any) {
  const cron = await state("cron_key");
  for (const entry of body.entry ?? []) for (const ch of entry.changes ?? []) {
    const v = ch.value ?? {};
    if (ch.field === "messages") {
      const names = Object.fromEntries((v.contacts ?? []).map((c: { wa_id: string; profile?: { name?: string } }) => [c.wa_id, c.profile?.name ?? ""]));
      for (const m of v.messages ?? []) {
        if (m.type === "reaction") continue;
        const dup = await db.from("inbox_messages").select("id").eq("ext_id", m.id).limit(1);
        if (dup.data?.length) continue; // Meta повторяет доставку — второй раз не обрабатываем
        await markRead(m.id);
        await fetch(URL_ + "/functions/v1/inbox-bot", {
          method: "POST", headers: { "content-type": "application/json", "x-cron-key": cron ?? "" },
          body: JSON.stringify({ source: "whatsapp", msg: { from: m.from, name: names[m.from] ?? "", id: m.id, ...readMessage(m) } }),
        }).catch((e) => console.error("inbox-bot", e));
      }
      for (const s of v.statuses ?? []) {
        const patch: Record<string, unknown> = { status: s.status, status_at: new Date(Number(s.timestamp) * 1000).toISOString() };
        await db.from("inbox_messages").update(patch).eq("ext_id", s.id);
        if (s.status === "failed") console.error("wa failed", s.id, JSON.stringify(s.errors ?? []));
      }
    }
    if (ch.field === "smb_message_echoes") {
      for (const e of v.message_echoes ?? []) {
        const dup = await db.from("inbox_messages").select("id").eq("ext_id", e.id).limit(1);
        if (dup.data?.length) continue;
        await db.from("inbox_messages").insert({ chat_id: String(e.to), channel: "whatsapp", dir: "staff", actor: "admin", ext_id: e.id,
          text: e.type === "text" ? e.text?.body ?? "" : `[${e.type}]`, status: "sent", status_at: new Date(Number(e.timestamp) * 1000).toISOString() });
        await db.from("inbox_dialogs").update({ updated_at: new Date().toISOString() }).eq("chat_id", String(e.to));
      }
    }
  }
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  if (req.method === "GET") {
    const tok = await state("wa_verify");
    if (u.searchParams.get("hub.mode") === "subscribe" && tok && u.searchParams.get("hub.verify_token") === tok)
      return new Response(u.searchParams.get("hub.challenge") ?? "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  if (!(await validSig(raw, req.headers.get("x-hub-signature-256")))) return new Response("forbidden", { status: 403 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  // Meta ждёт ответ быстро: обработку доводим в фоне
  const work = process(body).catch((e) => console.error(e));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(work); else await work;
  return new Response("ok");
});

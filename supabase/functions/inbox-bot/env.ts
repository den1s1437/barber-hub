// Подключения: база, Telegram, модель (по желанию). Значения — из секретов Supabase.
import { createClient } from "npm:@supabase/supabase-js@2";

const K = (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default; } catch { return undefined; } })() ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
export const db = createClient(Deno.env.get("SUPABASE_URL")!, K, { auth: { persistSession: false } });

const BOT = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
export const hasBot = () => !!BOT;
export async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${BOT}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return await r.json().catch(() => ({}));
}

// Модель включается секретами INBOX_NLU=anthropic и ANTHROPIC_API_KEY; модель — INBOX_MODEL.
const MODE = Deno.env.get("INBOX_NLU") ?? "rules";
const AK = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = Deno.env.get("INBOX_MODEL") ?? "claude-haiku-5-5";
export const modelEnabled = () => MODE === "anthropic" && !!AK;
export async function callModel(body: Record<string, unknown>) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": AK, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, ...body }),
  });
  return await r.json();
}


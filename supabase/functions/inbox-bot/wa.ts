// WhatsApp Cloud API: как ответ бота превращается в сообщение WhatsApp.
// Кнопки Telegram (до 10 на сообщение) в WhatsApp становятся:
//   до 3 коротких кнопок (до 20 символов) — обычными кнопками ответа;
//   больше — списком «Выбрать» до 10 строк (заголовок до 24 символов, остальное — в подпись строки).
// Секреты: WA_TOKEN (постоянный токен системного пользователя), WA_PHONE_ID (ID номера), WA_API_VERSION (по желанию).

export type Btn = { text: string; data: string };

const TOKEN = Deno.env.get("WA_TOKEN") ?? "";
const PHONE = Deno.env.get("WA_PHONE_ID") ?? "";
const VER = Deno.env.get("WA_API_VERSION") ?? "v25.0";
export const hasWA = () => !!TOKEN && !!PHONE;

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + "…");

// Разбить «сб 27 дек · 12:00 · Арман · 9 000 ₸» на заголовок до 24 символов и подпись
export function split24(s: string): [string, string] {
  if (s.length <= 24) return [s, ""];
  const parts = s.split(" · ");
  let t = "", i = 0;
  while (i < parts.length) {
    const next = t ? t + " · " + parts[i] : parts[i];
    if (next.length > 24) break;
    t = next; i++;
  }
  if (!t) return [cut(s, 24), s];
  return [t, parts.slice(i).join(" · ")];
}

// Одно или два сообщения WhatsApp на один ответ бота
// deno-lint-ignore no-explicit-any
export function waPayloads(to: string, text: string, buttons?: Btn[][]): any[] {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  const flat = (buttons ?? []).flat();
  if (!flat.length) return [{ ...base, type: "text", text: { body: cut(text, 4096), preview_url: false } }];
  const out = [];
  let body = text;
  if (body.length > 1024) { out.push({ ...base, type: "text", text: { body: cut(body, 4096), preview_url: false } }); body = "Выберите:"; }
  if (flat.length <= 3 && flat.every((b) => b.text.length <= 20)) {
    out.push({ ...base, type: "interactive", interactive: { type: "button", body: { text: body },
      action: { buttons: flat.map((b) => ({ type: "reply", reply: { id: b.data.slice(0, 256), title: b.text } })) } } });
    return out;
  }
  // Больше 10 строк WhatsApp не покажет: оставляем первые 9 и «Меню», если оно было
  let list = flat;
  if (list.length > 10) { const menu = list.find((b) => b.data === "menu"); list = [...list.filter((b) => b.data !== "menu").slice(0, menu ? 9 : 10), ...(menu ? [menu] : [])]; }
  const seen = new Set<string>();
  const rows = list.filter((b) => !seen.has(b.data) && seen.add(b.data)).map((b) => {
    const [title, desc] = split24(b.text);
    return { id: b.data.slice(0, 200), title, ...(desc ? { description: cut(desc, 72) } : {}) };
  });
  out.push({ ...base, type: "interactive", interactive: { type: "list", body: { text: body },
    action: { button: "Выбрать", sections: [{ title: "Варианты", rows }] } } });
  return out;
}

// Отправить; вернуть ID последнего сообщения или ошибку
export async function waSend(to: string, text: string, buttons?: Btn[][]): Promise<{ id?: string; error?: string }> {
  if (!hasWA()) return { error: "WA_TOKEN или WA_PHONE_ID не заданы" };
  let id: string | undefined, error: string | undefined;
  for (const p of waPayloads(to, text, buttons)) {
    const r = await fetch(`https://graph.facebook.com/${VER}/${PHONE}/messages`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(p),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j?.messages?.[0]?.id) id = j.messages[0].id;
    else { error = j?.error?.message ?? `HTTP ${r.status}`; break; }
  }
  return { id, error };
}

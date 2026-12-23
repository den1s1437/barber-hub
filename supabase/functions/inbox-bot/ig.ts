// Instagram Direct: ответ бота → сообщение в директ.
// Кнопки становятся быстрыми ответами (до 13, заголовок до 20 символов), текст — до 1000 символов.
// Секреты: IG_USER_ID, IG_TOKEN (+ IG_HOST: graph.instagram.com для входа через Instagram, graph.facebook.com — через Facebook; IG_API_VERSION).
export type Btn = { text: string; data: string };

const TOKEN = Deno.env.get("IG_TOKEN") ?? "";
const USER = Deno.env.get("IG_USER_ID") ?? "";
const HOST = Deno.env.get("IG_HOST") ?? "graph.instagram.com";
const VER = Deno.env.get("IG_API_VERSION") ?? "v25.0";
export const hasIG = () => !!TOKEN && !!USER;

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + "…");
export function short20(s: string) {
  if (s.length <= 20) return s;
  const parts = s.split(" · ");
  let t = "";
  for (const p of parts) { const nx = t ? t + " · " + p : p; if (nx.length > 20) break; t = nx; }
  return t || cut(s, 20);
}

export function igPayload(to: string, text: string, buttons?: Btn[][]) {
  const flat = (buttons ?? []).flat().slice(0, 13);
  const message: Record<string, unknown> = { text: cut(text, 1000) };
  if (flat.length) message.quick_replies = flat.map((b) => ({ content_type: "text", title: short20(b.text), payload: b.data.slice(0, 1000) }));
  return { recipient: { id: to }, message };
}

export async function igSend(to: string, text: string, buttons?: Btn[][]): Promise<{ id?: string; error?: string }> {
  if (!hasIG()) return { error: "IG_TOKEN или IG_USER_ID не заданы" };
  const r = await fetch(`https://${HOST}/${VER}/${USER}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(igPayload(to, text, buttons)),
  });
  const j = await r.json().catch(() => ({}));
  return r.ok && j.message_id ? { id: j.message_id } : { error: j?.error?.message ?? `HTTP ${r.status}` };
}

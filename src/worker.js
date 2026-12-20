// Worker хаба: закрывает весь сайт кодом доступа и отдаёт статику из public/.
// Код проверяется в Supabase (функция hub_check), поэтому в Cloudflare не нужно хранить никаких секретов.
const SB = "https://ibfmopvsgyknlysypuaf.supabase.co";
const KEY = "sb_publishable_EfvqwT9OcPbbNPuoeCSHjA_OkwEg9UM"; // публичный ключ, им можно только вызывать hub_* функции
const COOKIE = "hub";

async function valid(code) {
  if (!code || code.length > 100) return false;
  try {
    const r = await fetch(`${SB}/rest/v1/rpc/hub_check`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: KEY },
      body: JSON.stringify({ p_code: code }),
    });
    return r.ok && (await r.json()) === true;
  } catch {
    return false;
  }
}

const html = (body, extra = {}) =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", ...extra },
  });

function loginPage(msg = "") {
  return html(`<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Хаб барбершопа — вход</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eef0f4;color:#0f1222;font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;padding:20px}
form{background:#fff;border-radius:16px;padding:28px;width:100%;max-width:380px;box-shadow:0 1px 2px rgba(15,18,34,.06)}
h1{font-size:22px;margin:0 0 6px}p{margin:0 0 18px;color:#5d6377}
input{width:100%;min-height:46px;border:1px solid #e3e6ee;border-radius:10px;padding:0 12px;font:inherit;margin-bottom:12px}
button{width:100%;min-height:46px;border:0;border-radius:99px;background:#2f6bff;color:#fff;font:600 15px inherit;cursor:pointer}
.err{color:#e0413a;margin:10px 0 0;min-height:1.5em}
</style></head><body>
<form method="post" action="/__login">
<h1>Хаб барбершопа</h1><p>Введите код доступа.</p>
<input name="code" type="password" autocomplete="current-password" aria-label="Код доступа" autofocus required>
<button type="submit">Войти</button>
<p class="err" role="alert">${msg}</p>
</form></body></html>`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/__logout") {
      return new Response(null, { status: 302, headers: { location: "/", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
    }

    if (url.pathname === "/__login" && req.method === "POST") {
      const form = await req.formData();
      const code = String(form.get("code") || "").trim();
      if (!(await valid(code))) return loginPage("Код не подошёл");
      const js = JSON.stringify(code).replace(/</g, "\\u003c");
      return html(`<!DOCTYPE html><meta charset="utf-8"><script>try{localStorage.setItem("hub_code",${js})}catch(e){}location.replace("/")</script>`, {
        "set-cookie": `${COOKIE}=${encodeURIComponent(code)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
      });
    }

    const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)hub=([^;]+)/);
    const code = m ? decodeURIComponent(m[1]) : "";
    if (!(await valid(code))) return loginPage();

    const res = await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    out.headers.set("cache-control", "private, no-store");
    out.headers.set("x-robots-tag", "noindex");
    return out;
  },
};

// Teacher Azimjon Telegram bot. Supabase Edge Function "tg" (Verify JWT: OFF).
// Secrets: TG_TOKEN (from @BotFather). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// Open  https://<project>.supabase.co/functions/v1/tg?setup=1  once after setting TG_TOKEN (connects the webhook).
// POST {"job":"send"}  → sends queued messages from public.tg_outbox (called by the database).
// Telegram updates      → /start <code> links the account, /stop unlinks.
const TOKEN = Deno.env.get("TG_TOKEN") ?? "";
const SB = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SITE = "https://teacherazimjon.uz/";

async function hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers ?? {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}
const say = (chat: number, text: string) => tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true });
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });

async function sendQueue() {
  let sent = 0;
  for (let round = 0; round < 6; round++) {
    const rows = await db("rpc/tg_claim", { method: "POST", body: JSON.stringify({ n: 40 }) });
    if (!rows?.length) break;
    const ids = [...new Set(rows.map((r: any) => r.user_id).filter(Boolean))];
    const links = ids.length ? await db(`tg_links?select=user_id,chat_id&user_id=in.(${ids.join(",")})`) : [];
    const chat = new Map(links.map((l: any) => [l.user_id, l.chat_id]));
    for (const r of rows) {
      const c = chat.get(r.user_id);
      let patch: Record<string, unknown> | null = null;
      if (!c) patch = { err: "not linked" };
      else {
        const res = await say(c as number, r.text);
        if (res.status === 200) sent++;
        else if (res.status === 403) { patch = { err: "blocked" }; await db(`tg_links?user_id=eq.${r.user_id}`, { method: "DELETE" }); }
        else if (res.status === 429) { await new Promise((ok) => setTimeout(ok, 3000)); patch = { sent_at: null, tries: r.tries + 1, err: "429" }; }
        else patch = { sent_at: null, tries: r.tries + 1, err: String(res.json?.description ?? res.status).slice(0, 200) };
        await new Promise((ok) => setTimeout(ok, 45));
      }
      if (patch) await db(`tg_outbox?id=eq.${r.id}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=minimal" } });
    }
  }
  return sent;
}

async function onMessage(m: any) {
  const chat = m?.chat?.id, text = String(m?.text ?? "").trim();
  if (!chat || m.chat.type !== "private") return;
  const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ") || m.from?.username || "";
  const start = text.match(/^\/start(?:\s+([a-f0-9]{16}))?$/);
  if (start && start[1]) {
    const c = await db(`tg_codes?select=user_id,created_at&code=eq.${start[1]}`);
    if (!c?.length || Date.now() - Date.parse(c[0].created_at) > 864e5) {
      await say(chat, "⚠️ Bu havola eskirgan. Saytda <b>Hisobim → Telegram’ni ulash</b> tugmasini qayta bosing.\n" + SITE); return;
    }
    const uid = c[0].user_id;
    await db(`tg_links?chat_id=eq.${chat}`, { method: "DELETE" });
    await db("tg_links?on_conflict=user_id", { method: "POST", body: JSON.stringify({ user_id: uid, chat_id: chat, tg_name: who.slice(0, 60), linked_at: new Date().toISOString() }), headers: { Prefer: "resolution=merge-duplicates,return=minimal" } });
    await db(`tg_codes?code=eq.${start[1]}`, { method: "DELETE" });
    const p = await db(`profiles?select=name,student_no&id=eq.${uid}`);
    await say(chat, "✅ Hisobingiz ulandi" + (p?.length ? `: <b>${String(p[0].name).replace(/[<>&]/g, "")}</b> (ID ${String(p[0].student_no).padStart(6, "0")})` : "") +
      ".\nEndi yangi topshiriqlar, e’lonlar, writing natijalari va eslatmalar shu yerga keladi.\n\nO‘chirish uchun: /stop");
    return;
  }
  if (text === "/stop") {
    await db(`tg_links?chat_id=eq.${chat}`, { method: "DELETE" });
    await say(chat, "🔕 Bot o‘chirildi, endi xabar kelmaydi. Qayta ulash: saytda <b>Hisobim → Telegram’ni ulash</b>.");
    return;
  }
  const l = await db(`tg_links?select=user_id&chat_id=eq.${chat}`);
  await say(chat, l?.length
    ? "👋 Salom! Hisobingiz ulangan. Yangi topshiriqlar, e’lonlar va eslatmalar shu yerga keladi.\nMashq qilish: " + SITE + "\nO‘chirish: /stop"
    : "👋 Salom! Bu Teacher Azimjon platformasining boti.\nUlash uchun saytga kiring: <b>Hisobim → Telegram’ni ulash</b>.\n" + SITE);
}

Deno.serve(async (req) => {
  try {
    if (!TOKEN) return json({ error: "TG_TOKEN secret is not set" }, 500);
    const url = new URL(req.url);
    const secret = await hex(TOKEN);
    if (req.method === "GET" && url.searchParams.get("setup") === "1") {
      const me = await tg("getMe", {});
      const user = me.json?.result?.username;
      if (!user) return json({ error: "Bad TG_TOKEN", tg: me.json }, 400);
      await db("tg_conf?on_conflict=k", { method: "POST", body: JSON.stringify({ k: "bot", v: user }), headers: { Prefer: "resolution=merge-duplicates,return=minimal" } });
      const hook = `${SB}/functions/v1/tg`;
      const w = await tg("setWebhook", { url: hook, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true });
      await tg("setMyCommands", { commands: [{ command: "start", description: "Boshlash" }, { command: "stop", description: "Xabarlarni o‘chirish" }] });
      return json({ ok: w.json?.ok === true, bot: "@" + user, webhook: hook });
    }
    if (req.method !== "POST") return json({ ok: true });
    const body = await req.json().catch(() => ({}));
    if (body?.job === "send") return json({ sent: await sendQueue() });
    if (req.headers.get("x-telegram-bot-api-secret-token") !== secret) return json({ error: "forbidden" }, 403);
    if (body?.message) await onMessage(body.message);
    return json({ ok: true });
  } catch (e) {
    console.error(e);
    return json({ error: String(e).slice(0, 300) }, 500);
  }
});

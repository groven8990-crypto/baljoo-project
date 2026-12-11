// 자동 발주 — 발주 자동화 앱(샵마인 PC)과 폰 앱 사이의 승인 · Gmail 서버 연결.
// 헤더 x-sync-key 가 연동 키(BALJOO_SYNC_KEY)와 같아야 합니다(발주 앱 전용). 폰 앱은 po_approvals 를 직접 읽고 고칩니다(담당자 권한).
//   { action: "gmail_status" }                                   → { connected, has_secret }
//   { action: "set_client_secret", client_id, secret }          → Gmail OAuth 클라이언트 비밀번호 저장(서버에만)
//   { action: "gmail_connect", code }                            → 로그인 코드로 재발급 토큰 받아 저장(한 번만)
//   { action: "gmail_token" }                                    → 발송용 1시간짜리 토큰
//   { action: "request", vendor, slot_date, slot_time, summary, order_keys } → 승인 요청 + 폰 알림
//   { action: "status", ids }                                    → [{ id, status, message }]
//   { action: "result", id, ok, message }                        → 발송 결과 기록 + 폰 알림
//   { action: "notify", title, body }                            → 폰 알림(경고 등)
//   { action: "collect_request" | "collect_poll" | "collect_done" } → 샵마인 "지금 수집" 요청(발주 앱) · 확인/완료(샵마인 알리미)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { pushToMembers } from "../_shared/push.ts";
import { secret, syncKey } from "../_shared/types.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-sync-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: CORS });
const str = (v: unknown, max: number) => (v == null || v === "" ? null : String(v).slice(0, max));

// deno-lint-ignore no-explicit-any
async function getSecret(db: any, name: string): Promise<string | null> {
  const { data } = await db.from("app_secrets").select("value").eq("name", name).maybeSingle();
  return data?.value ?? null;
}
// deno-lint-ignore no-explicit-any
async function putSecret(db: any, name: string, value: string) {
  const { error } = await db.from("app_secrets").upsert({ name, value }, { onConflict: "name" });
  if (error) throw error;
}

async function googleToken(params: Record<string, string>) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`구글 토큰 오류 ${res.status}: ${body.error_description ?? body.error ?? ""}`);
  return body as { access_token: string; expires_in: number; refresh_token?: string; scope?: string };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: CORS });
  const db = createClient(secret("SUPABASE_URL"), secret("SUPABASE_SERVICE_ROLE_KEY"));
  if (req.headers.get("x-sync-key") !== await syncKey(db)) return new Response("forbidden", { status: 403, headers: CORS });
  const b = await req.json().catch(() => ({})) as Record<string, unknown>;

  try {
    if (b.action === "gmail_status") {
      const [refresh, sec] = await Promise.all([getSecret(db, "GMAIL_REFRESH_TOKEN"), getSecret(db, "GMAIL_CLIENT_SECRET")]);
      return json({ connected: !!refresh, has_secret: !!sec });
    }

    if (b.action === "set_client_secret") {
      const cid = str(b.client_id, 300), sec = str(b.secret, 300);
      if (!cid || !sec) return json({ error: "클라이언트 ID와 비밀번호를 넣어 주세요" }, 400);
      await putSecret(db, "GMAIL_CLIENT_ID", cid.trim());
      await putSecret(db, "GMAIL_CLIENT_SECRET", sec.trim());
      return json({ ok: true });
    }

    if (b.action === "gmail_connect") {
      const code = str(b.code, 2000);
      const [cid, sec] = await Promise.all([getSecret(db, "GMAIL_CLIENT_ID"), getSecret(db, "GMAIL_CLIENT_SECRET")]);
      if (!code) return json({ error: "로그인 코드가 없습니다" }, 400);
      if (!cid || !sec) return json({ error: "먼저 클라이언트 비밀번호를 저장해 주세요" }, 400);
      const t = await googleToken({ code, client_id: cid, client_secret: sec, redirect_uri: "postmessage", grant_type: "authorization_code" });
      if (!t.refresh_token) return json({ error: "재발급 토큰을 못 받았어요 — 구글 계정 → 보안 → 서드파티 앱에서 이 앱 접근을 지운 뒤 다시 연결해 주세요" }, 400);
      await putSecret(db, "GMAIL_REFRESH_TOKEN", t.refresh_token);
      return json({ ok: true, scope: t.scope ?? "" });
    }

    if (b.action === "gmail_token") {
      const [cid, sec, refresh] = await Promise.all([
        getSecret(db, "GMAIL_CLIENT_ID"), getSecret(db, "GMAIL_CLIENT_SECRET"), getSecret(db, "GMAIL_REFRESH_TOKEN"),
      ]);
      if (!cid || !sec || !refresh) return json({ error: "Gmail 서버 연결이 안 돼 있어요" }, 400);
      const t = await googleToken({ client_id: cid, client_secret: sec, refresh_token: refresh, grant_type: "refresh_token" });
      return json({ access_token: t.access_token, expires_in: t.expires_in, scope: t.scope ?? "" });
    }

    if (b.action === "request") {
      const vendor = str(b.vendor, 60), slot_date = str(b.slot_date, 10), slot_time = str(b.slot_time, 10) ?? "";
      if (!vendor || !slot_date || !/^\d{4}-\d{2}-\d{2}$/.test(slot_date)) return json({ error: "발주처 · 날짜가 없습니다" }, 400);
      const summary = (b.summary && typeof b.summary === "object") ? b.summary as Record<string, unknown> : {};
      const order_keys = Array.isArray(b.order_keys) ? (b.order_keys as unknown[]).slice(0, 2000).map((k) => String(k).slice(0, 200)) : [];
      const { data: existing } = await db.from("po_approvals").select("id, status").eq("vendor", vendor).eq("slot_date", slot_date).eq("slot_time", slot_time).maybeSingle();
      if (existing) return json({ id: existing.id, status: existing.status, existed: true });
      const { data, error } = await db.from("po_approvals").insert({ vendor, slot_date, slot_time, summary, order_keys }).select("id").single();
      if (error) throw error;
      const cnt = Number(summary.count) || order_keys.length;
      const warn = Array.isArray(summary.warnings) && summary.warnings.length ? ` · ⚠️ ${summary.warnings.length}건 확인` : "";
      const lines = Array.isArray(summary.lines) ? (summary.lines as { name: string; qty: number }[]).slice(0, 3).map((l) => `${l.name} ${l.qty}`).join(", ") : "";
      const pushed = await pushToMembers(db, "order", {
        title: `[발주 승인] ${vendor} ${cnt}건${warn}`,
        body: `${lines}${lines ? " · " : ""}눌러서 보내기/보류`,
        url: "./#po",
        tag: `po-${data.id}`,
      }).catch(() => 0);
      return json({ id: data.id, status: "pending", pushed });
    }

    if (b.action === "status") {
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter((n) => Number.isFinite(n)).slice(0, 200);
      if (!ids.length) return json([]);
      const { data, error } = await db.from("po_approvals").select("id, vendor, status, message, decided_by").in("id", ids);
      if (error) throw error;
      return json(data ?? []);
    }

    if (b.action === "result") {
      const id = Number(b.id);
      const ok = b.ok === true;
      const message = str(b.message, 500);
      const { data: row } = await db.from("po_approvals").update({ status: ok ? "sent" : "failed", message, done_at: new Date().toISOString() })
        .eq("id", id).select("vendor, summary").maybeSingle();
      if (row) {
        const cnt = Number((row.summary as Record<string, unknown> | null)?.count) || 0;
        await pushToMembers(db, "order", {
          title: ok ? `✅ ${row.vendor} 발주 메일 보냄 (${cnt}건)` : `⚠️ ${row.vendor} 발주 메일 실패`,
          body: message ?? (ok ? "발주처에 메일을 보냈어요" : "발주 앱에서 확인해 주세요"),
          url: "./#po",
          tag: `po-${id}`,
        }).catch(() => 0);
      }
      return json({ ok: true });
    }

    // 샵마인 "지금 수집" — 발주 앱이 발주 시각에 요청하면, 샵마인 PC의 알리미 프로그램이 20초 안에 [수집하기]→[엑셀파일생성]을 누름
    if (b.action === "collect_request") {
      const value = { requested_at: new Date().toISOString(), done_at: null, by: str(b.by, 40) ?? "발주 앱" };
      const { error } = await db.from("kv_store").upsert({ key: "shopmine_collect", value }, { onConflict: "key" });
      if (error) throw error;
      return json(value);
    }
    if (b.action === "collect_poll") {
      const { data } = await db.from("kv_store").select("value").eq("key", "shopmine_collect").maybeSingle();
      const v = data?.value as { requested_at?: string; done_at?: string | null } | undefined;
      // 10분 지난 요청은 무시(그 사이 정기 수집이 돌았을 것)
      const pending = !!(v?.requested_at && !v.done_at && Date.now() - Date.parse(v.requested_at) < 10 * 60_000);
      return json({ pending, requested_at: v?.requested_at ?? null, done_at: v?.done_at ?? null });
    }
    if (b.action === "collect_done") {
      const { data } = await db.from("kv_store").select("value").eq("key", "shopmine_collect").maybeSingle();
      const value = { ...((data?.value as Record<string, unknown>) ?? {}), done_at: new Date().toISOString(), result: str(b.result, 200) };
      await db.from("kv_store").upsert({ key: "shopmine_collect", value }, { onConflict: "key" });
      return json({ ok: true });
    }

    if (b.action === "notify") {
      const pushed = await pushToMembers(db, "order", {
        title: str(b.title, 120) ?? "자동 발주 알림",
        body: str(b.body, 300) ?? "",
        url: "./#po",
        tag: str(b.tag, 60) ?? "po-notice",
      }).catch(() => 0);
      return json({ pushed });
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
  return json({ error: "알 수 없는 요청" }, 400);
});

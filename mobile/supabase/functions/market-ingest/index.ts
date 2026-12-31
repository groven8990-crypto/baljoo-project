// 오라클 무료 서버(고정 IP)의 주문 수집 프로그램(tools/order-collector)이 부르는 곳.
// 쿠팡 · 네이버는 등록한 IP 에서만 API 를 열어 주므로, 조회는 그 서버가 하고 여기서는 저장 · 알림만 합니다.
// 헤더 x-sync-key 가 연동 키(BALJOO_SYNC_KEY)와 같아야 합니다.
//   { action: "state", accounts: [{ id, platform, store_name, business }] } → 계정을 등록하고 { id: last_synced_at } 반환
//   { action: "orders", account_id, orders: NormalizedOrder[] }            → 저장 + 새 주문 알림
//   { action: "stock", account_id, stock: RgStock[] }                     → 로켓그로스 재고 알림 (하루 2번)
//   { action: "error", account_id, error }                                 → 조회 실패 기록 (설정 화면 표시용)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { saveOrders, stockMessage } from "../_shared/ingest.ts";
import { pushToMembers } from "../_shared/push.ts";
import { ChannelAccount, maskName, NormalizedOrder, regionOf, secret, syncKey } from "../_shared/types.ts";

const PLATFORMS = ["coupang", "naver", "11st", "esm"];
const BUSINESS: Record<string, string> = { 로또상회: "그로븐", 자꾸가게: "옐로우브릿지" };

const str = (v: unknown, max: number) => (v == null || v === "" ? null : String(v).slice(0, max));

// 서버에서 한 번 더 개인정보를 줄이고 모양을 맞춥니다 (수집 프로그램이 바뀌어도 이름 · 주소 원문은 저장되지 않게)
function clean(o: Record<string, unknown>): NormalizedOrder | null {
  const orderId = str(o.external_order_id, 100);
  if (!orderId) return null;
  return {
    external_order_id: orderId,
    external_item_id: str(o.external_item_id, 300) ?? orderId,
    status: str(o.status, 40),
    ordered_at: str(o.ordered_at, 40),
    paid_at: str(o.paid_at, 40),
    product_name: str(o.product_name, 300),
    option_name: str(o.option_name, 300),
    qty: Math.max(1, Math.round(Number(o.qty) || 1)),
    amount: Math.max(0, Math.round(Number(o.amount) || 0)),
    buyer_masked: maskName(str(o.buyer_masked, 40)),
    receiver_region: regionOf(str(o.receiver_region, 200)),
    discount: Math.max(0, Math.round(Number(o.discount) || 0)),
    price_detail: detail(o.price_detail),
  };
}

// 금액 원본은 숫자 칸만, 최대 30개
function detail(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object") return null;
  const out: Record<string, number> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 30)) {
    if (/^[A-Za-z0-9_]{1,60}$/.test(k) && Number.isFinite(Number(x))) out[k] = Number(x);
  }
  return Object.keys(out).length ? out : null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const db = createClient(secret("SUPABASE_URL"), secret("SUPABASE_SERVICE_ROLE_KEY"));
  if (req.headers.get("x-sync-key") !== await syncKey(db)) return new Response("forbidden", { status: 403 });
  const b = await req.json().catch(() => ({})) as Record<string, unknown>;

  if (b.action === "state") {
    const list = (Array.isArray(b.accounts) ? b.accounts : []) as Record<string, string>[];
    const rows = list
      .filter((a) => /^[a-z0-9-]{3,40}$/.test(a.id ?? "") && PLATFORMS.includes(a.platform))
      .map((a) => ({
        id: a.id,
        platform: a.platform,
        store_name: String(a.store_name ?? "").slice(0, 40) || a.id,
        business: BUSINESS[a.store_name] ?? (String(a.business ?? "").slice(0, 40) || "-"),
        secret_ref: "VM",
        enabled: true,
      }));
    if (rows.length) {
      // 이미 있는 계정은 last_synced_at 을 건드리지 않음
      const { error } = await db.from("channel_accounts").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
      if (error) return Response.json({ error: error.message }, { status: 500 });
    }
    const [{ data }, { count }] = await Promise.all([
      db.from("channel_accounts").select("id, last_synced_at").in("id", rows.map((r) => r.id)),
      db.from("rg_stock_requests").select("id", { count: "exact", head: true }).is("done_at", null),
    ]);
    const out: Record<string, unknown> = Object.fromEntries((data ?? []).map((r) => [r.id, r.last_synced_at]));
    if (count) out._stock_now = true; // "지금 재고 보기" 요청이 남아 있음
    // 로켓그로스 지난 주문 한 번 채우기 요청(kv_store 'rg_backfill' = { from: "YYYY-MM-DD", done: false })
    const { data: bf } = await db.from("kv_store").select("value").eq("key", "rg_backfill").maybeSingle();
    if (bf?.value?.from && !bf.value.done) out._rg_backfill = bf.value.from;
    // 매출내역(정산) 지금 받기 요청(kv_store 'revenue_fetch' = { done: false })
    const { data: rf } = await db.from("kv_store").select("value").eq("key", "revenue_fetch").maybeSingle();
    if (rf?.value && !rf.value.done) out._revenue_now = true;
    return Response.json(out);
  }

  const { data: account } = await db.from("channel_accounts").select("*").eq("id", String(b.account_id ?? "")).maybeSingle();
  if (!account || !PLATFORMS.includes(account.platform)) return Response.json({ error: "등록되지 않은 계정" }, { status: 400 });

  if (b.action === "error") {
    await db.from("channel_accounts").update({ last_error: String(b.error ?? "").slice(0, 500) }).eq("id", account.id);
    return Response.json({ ok: true });
  }

  if (b.action === "stock") {
    // 요청은 성공 · 실패와 상관없이 처리 완료로 (실패가 계속돼도 5분마다 재시도하지 않게)
    await db.from("rg_stock_requests").update({ done_at: new Date().toISOString() }).is("done_at", null);
    if (b.error) {
      console.error("stock error", account.id, String(b.error).slice(0, 500));
      return Response.json({ ok: true });
    }
    const keyword = str(b.keyword, 20) ?? "마그네슘";
    const rows = (Array.isArray(b.stock) ? b.stock : []).slice(0, 50) as Record<string, unknown>[];
    // 이 계정에 해당 로켓그로스 상품이 없으면 0개 — 진단용으로만 남김
    if (!rows.length) { console.log("stock empty", account.id, keyword); return Response.json({ pushed: 0 }); }
    await db.from("rg_stock").upsert(rows.map((r) => ({
      vendor_item_id: String(r.vendorItemId), account_id: account.id, name: str(r.name, 200), item: str(r.item, 100), keyword,
      qty: Math.round(Number(r.qty) || 0), sold30: Math.round(Number(r.sold30) || 0), updated_at: new Date().toISOString(),
    })), { onConflict: "vendor_item_id" });
    return Response.json({ pushed: await pushToMembers(db, "stock", stockMessage(account.store_name, rows, keyword)) });
  }

  if (b.action === "revenue") {
    const n = (v: unknown) => Math.round(Number(v) || 0);
    const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 1000).map((r) => r as Record<string, unknown>)
      .filter((r) => str(r.order_id, 100))
      .map((r) => ({
        platform: "coupang", account_id: account.id,
        order_id: str(r.order_id, 100)!, item_key: str(r.item_key, 100) ?? "0", sale_type: str(r.sale_type, 40) ?? "",
        recognition_date: day(r.recognition_date), settlement_date: day(r.settlement_date),
        product_name: str(r.product_name, 300), qty: n(r.qty), sale_amount: n(r.sale_amount),
        service_fee: n(r.service_fee), settlement_amount: n(r.settlement_amount),
        detail: detail(r.detail), updated_at: new Date().toISOString(),
      }));
    // 한 주문에 같은 옵션 줄이 두 번 오면(드묾) 한 번에 저장할 때 충돌하므로 금액을 합쳐 한 줄로
    const merged = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const k = `${r.order_id}|${r.item_key}|${r.sale_type}`;
      const m = merged.get(k);
      if (!m) { merged.set(k, r); continue; }
      m.qty += r.qty; m.sale_amount += r.sale_amount; m.service_fee += r.service_fee; m.settlement_amount += r.settlement_amount;
    }
    rows.splice(0, rows.length, ...merged.values());
    if (rows.length) {
      const { error } = await db.from("settlements").upsert(rows, { onConflict: "platform,account_id,order_id,item_key,sale_type" });
      if (error) return Response.json({ error: error.message }, { status: 500 });
    }
    return Response.json({ saved: rows.length });
  }

  if (b.action === "revenue_done") {
    const { data: rf } = await db.from("kv_store").select("value").eq("key", "revenue_fetch").maybeSingle();
    await db.from("kv_store").upsert({ key: "revenue_fetch", value: { ...(rf?.value ?? {}), done: true, done_at: new Date().toISOString(), result: { ...(rf?.value?.result ?? {}), ...((b.info as Record<string, unknown>) ?? {}) } } }, { onConflict: "key" });
    return Response.json({ ok: true });
  }

  if (b.action === "rg_backfill_done") {
    const { data: bf } = await db.from("kv_store").select("value").eq("key", "rg_backfill").maybeSingle();
    await db.from("kv_store").upsert({ key: "rg_backfill", value: { ...(bf?.value ?? {}), done: true, done_at: new Date().toISOString(), result: { ...(bf?.value?.result ?? {}), ...((b.info as Record<string, unknown>) ?? {}) } } }, { onConflict: "key" });
    return Response.json({ ok: true });
  }

  if (b.action === "diag") {
    // 함수 로그에만 남김 (상태별 건수 · 연결된 스토어 이름 — 주문 내용은 없음)
    console.log("diag", account.id, JSON.stringify(b.info ?? {}).slice(0, 2000));
    return Response.json({ ok: true });
  }

  if (b.action === "orders") {
    const orders = (Array.isArray(b.orders) ? b.orders : []).slice(0, 2000)
      .map((o) => clean(o as Record<string, unknown>)).filter((o): o is NormalizedOrder => !!o);
    // 로켓그로스 주문에 상품명이 없으면 재고 조회 때 저장해 둔 옵션 이름(rg_stock)으로 채움 (알림 문구용)
    const noName = orders.filter((o) => o.status === "RG" && !o.product_name && o.external_item_id.startsWith("rg-"));
    if (noName.length) {
      const { data: names } = await db.from("rg_stock").select("vendor_item_id, name")
        .in("vendor_item_id", noName.map((o) => o.external_item_id.slice(3)));
      const byId = new Map((names ?? []).map((n) => [String(n.vendor_item_id), n.name as string]));
      for (const o of noName) o.product_name = byId.get(o.external_item_id.slice(3)) ?? "로켓그로스 상품";
    }
    try {
      return Response.json(await saveOrders(db, account as ChannelAccount, orders, new Date(), b.quiet === true));
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  }
  return Response.json({ error: "알 수 없는 요청" }, { status: 400 });
});

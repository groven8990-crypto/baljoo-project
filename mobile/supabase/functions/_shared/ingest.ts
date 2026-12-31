// 쇼핑몰 API 로 가져온 주문을 저장하고, 처음 보는 주문만 팀원 폰으로 알립니다.
// collect-orders(서버에서 직접 조회)와 market-ingest(오라클 서버가 조회해서 보냄)가 같이 씁니다.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { pushToMembers } from "./push.ts";
import { ChannelAccount, NormalizedOrder } from "./types.ts";

export const PLATFORM_LABEL: Record<string, string> = { coupang: "쿠팡", naver: "네이버", "11st": "11번가", esm: "지마켓/옥션" };

const won = (n: number) => n.toLocaleString("ko-KR");

export function orderMessage(account: Pick<ChannelAccount, "platform" | "store_name">, rows: NormalizedOrder[]) {
  // 로켓그로스(쿠팡 창고 출고) 주문은 따로 표시 — 발주 안 넣어도 되는 주문이라 구분이 필요함
  const rg = rows.length > 0 && rows.every((r) => r.status === "RG");
  const head = `[${PLATFORM_LABEL[account.platform] ?? account.platform}${rg ? " 로켓그로스" : ""}-${account.store_name}]`;
  const total = rows.reduce((a, r) => a + r.amount, 0);
  const first = rows[0];
  const item = [first.product_name, first.option_name !== first.product_name ? first.option_name : null].filter(Boolean).join(" ");
  return rows.length === 1
    ? { title: `${head} 신규 주문`, body: `${item} ${first.qty}개 · ${won(total)}원` }
    : { title: `${head} 신규 주문 ${rows.length}건`, body: `${item} 외 ${rows.length - 1}건 · 합계 ${won(total)}원` };
}

// 이미 저장된 주문은 건너뛰고(on conflict do nothing) 새로 들어간 것만 알림.
// 처음 켠 계정(last_synced_at 없음)은 과거 주문이 한꺼번에 울리지 않도록 저장만 합니다.
// quiet: 지난 주문을 한꺼번에 채워 넣을 때(로켓그로스 과거분 등) — 저장만 하고 폰 알림은 안 보냄
export async function saveOrders(db: SupabaseClient, account: ChannelAccount, fetched: NormalizedOrder[], now: Date, quiet = false) {
  const { data: inserted, error } = fetched.length
    ? await db
      .from("orders")
      .upsert(fetched.map((o) => ({ ...o, account_id: account.id, platform: account.platform })), {
        onConflict: "platform,external_order_id,external_item_id",
        ignoreDuplicates: true,
      })
      .select()
    : { data: [], error: null };
  if (error) throw error;
  const fresh = (inserted ?? []) as NormalizedOrder[];

  // 이미 저장된 주문도 쿠폰 할인액 · 금액 원본은 최신 값으로 채움 (예전엔 안 받던 칸이라 비어 있음)
  const freshKey = new Set(fresh.map((o) => `${o.external_order_id}|${o.external_item_id}`));
  const fill = fetched.filter((o) => o.price_detail && !freshKey.has(`${o.external_order_id}|${o.external_item_id}`));
  if (fill.length) {
    const { error: e2 } = await db.from("orders").upsert(
      fill.map((o) => ({ ...o, account_id: account.id, platform: account.platform })),
      { onConflict: "platform,external_order_id,external_item_id" },
    );
    if (e2) console.error("쿠폰 할인액 갱신 실패", e2.message);
  }

  let pushed = 0;
  if (fresh.length && account.last_synced_at && !quiet) {
    pushed = await pushToMembers(db, "order", { ...orderMessage(account, fresh), url: "./#orders", tag: `order-${account.id}` });
  }
  await db.from("channel_accounts").update({ last_synced_at: now.toISOString(), last_error: null }).eq("id", account.id);
  return { fetched: fetched.length, new: fresh.length, pushed };
}

// 재고 알림 문구 (짧게): "LNH 마그네슘 재고 100개" / "1개 100 · 2개 0 · 3개 0"
// 옵션 이름은 옵션명(없으면 상품명) 끝의 "N개"(묶음 수)로 줄이고, 브랜드는 상품명 첫 단어를 씁니다.
export function stockLabel(name: string): string {
  const m = [...String(name).matchAll(/(\d+)\s*개/g)].pop();
  return m ? `${m[1]}개` : String(name).trim().slice(0, 14);
}
const byLabel = (a: { label: string }, b: { label: string }) =>
  (parseInt(a.label) || 0) - (parseInt(b.label) || 0) || a.label.localeCompare(b.label, "ko");
export function stockMessage(store: string, rows: Record<string, unknown>[], keyword = "마그네슘") {
  const list = rows.map((r) => {
    const qty = Math.max(0, Math.round(Number(r.qty) || 0));
    const perDay = (Number(r.sold30) || 0) / 30;
    return { label: stockLabel(String(r.item || r.name || "")), qty, low: perDay > 0 && qty / perDay < 7 };
  }).sort(byLabel);
  const brand = String(rows[0]?.name ?? "").trim().split(/\s+/)[0] || store;
  const total = list.reduce((a, r) => a + r.qty, 0);
  const low = list.filter((r) => r.low).length;
  return {
    title: `${brand === keyword ? "" : brand + " "}${keyword} 재고 ${total.toLocaleString("ko-KR")}개${low ? ` · 품절 임박 ${low}` : ""}`,
    body: list.map((r) => `${r.label} ${r.qty.toLocaleString("ko-KR")}${r.low ? "⚠️" : ""}`).join(" · "),
    url: "./#stock",
    tag: `stock-${store}-${keyword}`,
  };
}

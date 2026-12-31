// 쿠팡 Wing Open API — 발주서(주문) 목록 조회
// 필요한 비밀값: COUPANG_<ref>_ACCESS_KEY, COUPANG_<ref>_SECRET_KEY, COUPANG_<ref>_VENDOR_ID
import { Adapter, maskName, NormalizedOrder, regionOf, secret } from "./types.ts";

const HOST = "https://api-gateway.coupang.com";
// 결제완료(ACCEPT) · 상품준비중(INSTRUCT) 을 새 주문으로 봅니다
const STATUSES = ["ACCEPT", "INSTRUCT"];

function pad(n: number) {
  return String(n).padStart(2, "0");
}

// 서명 시각: yyMMdd'T'HHmmss'Z' (UTC)
export function signedDate(d: Date): string {
  return `${String(d.getUTCFullYear()).slice(2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function authorization(accessKey: string, secretKey: string, method: string, path: string, query: string, now = new Date()) {
  const dt = signedDate(now);
  const signature = await hmacHex(secretKey, dt + method + path + query);
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${dt}, signature=${signature}`;
}

// 판매자가 부담하는 쿠폰 할인액 = 즉시할인 쿠폰 + 다운로드 쿠폰. 두 칸이 없으면 전체 할인액 − 쿠팡 부담 할인액.
// (쿠팡 부담 할인은 정산금에서 안 빠지므로 제외) orderPrice 는 쿠폰 빼기 전 금액이라 매출 = orderPrice − 이 값
// deno-lint-ignore no-explicit-any
function sellerDiscount(item: any): number {
  const n = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
  const coupons = n(item.instantCouponDiscount) + n(item.downloadableCouponDiscount);
  if (coupons > 0) return coupons;
  return Math.max(0, n(item.discountPrice) - n(item.coupangDiscount));
}
// deno-lint-ignore no-explicit-any
function priceDetail(item: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(item ?? {})) {
    if (/price|discount|coupon|amount/i.test(k) && v != null && v !== "" && Number.isFinite(Number(v))) out[k] = Number(v);
  }
  return out;
}

// KST 날짜 yyyy-MM-dd
function kstDay(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

export const fetchCoupang: Adapter = async (account, since, now) => {
  const ref = account.secret_ref;
  const accessKey = secret(`COUPANG_${ref}_ACCESS_KEY`);
  const secretKey = secret(`COUPANG_${ref}_SECRET_KEY`);
  const vendorId = secret(`COUPANG_${ref}_VENDOR_ID`);
  const path = `/v2/providers/openapi/apis/api/v4/vendors/${vendorId}/ordersheets`;
  const out: NormalizedOrder[] = [];

  for (const status of STATUSES) {
    let nextToken = "";
    do {
      const params = new URLSearchParams({
        createdAtFrom: kstDay(since),
        createdAtTo: kstDay(now),
        status,
        maxPerPage: "50",
      });
      if (nextToken) params.set("nextToken", nextToken);
      const query = params.toString();
      const res = await fetch(`${HOST}${path}?${query}`, {
        headers: {
          Authorization: await authorization(accessKey, secretKey, "GET", path, query),
          "Content-Type": "application/json;charset=UTF-8",
        },
      });
      if (!res.ok) throw new Error(`쿠팡 ${status} 조회 실패 ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = await res.json();
      for (const sheet of body.data ?? []) {
        for (const item of sheet.orderItems ?? []) {
          out.push({
            external_order_id: String(sheet.orderId),
            external_item_id: String(item.vendorItemId ?? item.vendorItemPackageId ?? sheet.shipmentBoxId),
            status: sheet.status ?? status,
            ordered_at: sheet.orderedAt ? `${sheet.orderedAt}+09:00` : null,
            paid_at: sheet.paidAt ? `${sheet.paidAt}+09:00` : null,
            product_name: item.sellerProductName ?? item.vendorItemName ?? null,
            option_name: item.sellerProductItemName ?? null,
            qty: Number(item.shippingCount ?? 1),
            amount: Number(item.orderPrice ?? 0),
            discount: sellerDiscount(item),
            price_detail: priceDetail(item),
            buyer_masked: maskName(sheet.receiver?.name ?? sheet.orderer?.name),
            receiver_region: regionOf(sheet.receiver?.addr1),
          });
        }
      }
      nextToken = body.nextToken ?? "";
    } while (nextToken);
  }
  return out;
};

// ── 로켓그로스 재고 ─────────────────────────────────────────
// 상품명에 keyword 가 들어간 로켓그로스 옵션의 주문 가능 재고 · 최근 30일 판매량.
//  1) seller-products (businessTypes=rocketGrowth, sellerProductName) 로 옵션ID · 이름 찾기
//  2) rg/inventory/summaries?vendorItemId= 로 옵션별 재고 (분당 50회 제한 — 옵션 수가 적어 문제 없음)
export interface RgStock { vendorItemId: string; name: string; item?: string; qty: number; sold30: number }

async function cpGet(ref: string, path: string, params: URLSearchParams) {
  const query = params.toString();
  const res = await fetch(`${HOST}${path}?${query}`, {
    headers: {
      Authorization: await authorization(secret(`COUPANG_${ref}_ACCESS_KEY`), secret(`COUPANG_${ref}_SECRET_KEY`), "GET", path, query),
      "Content-Type": "application/json;charset=UTF-8",
    },
  });
  if (!res.ok) throw new Error(`쿠팡 ${path.split("/").slice(-2).join("/")} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return await res.json();
}

export async function fetchRgStock(account: { secret_ref: string }, keyword: string): Promise<RgStock[]> {
  const ref = account.secret_ref;
  const vendorId = secret(`COUPANG_${ref}_VENDOR_ID`);
  const items = new Map<string, { name: string; item: string }>();
  let nextToken = "";
  do {
    const p = new URLSearchParams({ vendorId, maxPerPage: "100", sellerProductName: keyword, businessTypes: "rocketGrowth" });
    if (nextToken) p.set("nextToken", nextToken);
    const body = await cpGet(ref, "/v2/providers/seller_api/apis/api/v1/marketplace/seller-products", p);
    for (const prod of body.data ?? []) {
      if (prod.statusName === "상품삭제" || !String(prod.sellerProductName ?? "").includes(keyword)) continue;
      for (const it of prod.items ?? []) {
        // 문서 표와 예시의 필드 이름이 달라 둘 다 봄 (rocketGrowthItemData / rocketGrowthItem)
        const vid = (it.rocketGrowthItemData ?? it.rocketGrowthItem)?.vendorItemId;
        if (vid) items.set(String(vid), { name: [prod.sellerProductName, it.itemName].filter(Boolean).join(" "), item: String(it.itemName ?? "") });
      }
    }
    nextToken = String(body.nextToken ?? "").trim();
  } while (nextToken);

  const out: RgStock[] = [];
  for (const [vid, { name, item }] of items) {
    const body = await cpGet(ref, `/v2/providers/rg_open_api/apis/api/v1/vendors/${vendorId}/rg/inventory/summaries`, new URLSearchParams({ vendorItemId: vid }));
    const d = (body.data ?? [])[0];
    out.push({
      vendorItemId: vid,
      name,
      item,
      qty: Number(d?.inventoryDetails?.totalOrderableQuantity ?? 0),
      sold30: Number(d?.salesCountMap?.SALES_COUNT_LAST_THIRTY_DAYS ?? 0),
    });
  }
  return out;
}

// ── 로켓그로스 주문 ─────────────────────────────────────────
// 로켓그로스는 쿠팡 창고에서 바로 나가서 일반 발주서 조회(ordersheets)에 안 잡힘 → 전용 주문 API(결제일 기준)로 조회.
// 응답 칸 이름이 문서·버전마다 조금씩 달라 후보를 여러 개 보고, 금액·수량 원본 숫자는 price_detail 에 그대로 남겨 검증에 씀.
// 저장할 때 status 는 "RG", external_item_id 는 "rg-<옵션ID>" 로 일반 주문과 구분합니다.
function kstYmd(d: Date): string {
  const k = new Date(d.getTime() + 9 * 3600_000);
  return `${k.getUTCFullYear()}${pad(k.getUTCMonth() + 1)}${pad(k.getUTCDate())}`;
}
// 결제 시각: 숫자(밀리초) · "2026-12-08T10:11:12" · "2026-12-08 10:11:12" 모두 받음 (시간대 없으면 한국 시간)
function toIso(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (typeof v === "number" || /^\d{10,13}$/.test(String(v))) {
    const n = Number(v);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const s = String(v).trim().replace(" ", "T");
  return /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}+09:00`;
}
// deno-lint-ignore no-explicit-any
function rgDetail(item: any, order: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const src of [order, item]) {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (typeof v === "object" || v == null || v === "" || !Number.isFinite(Number(v))) continue;
      if (/id$|Id$|date|Date|At$/.test(k)) continue;
      out[k] = Number(v);
    }
  }
  return out;
}

export const fetchRgOrders: Adapter = async (account, since, now) => {
  const ref = account.secret_ref;
  const vendorId = secret(`COUPANG_${ref}_VENDOR_ID`);
  const path = `/v2/providers/rg_open_api/apis/api/v1/vendors/${vendorId}/rg/orders`;
  const out: NormalizedOrder[] = [];
  let nextToken = "";
  let guard = 0;
  do {
    const p = new URLSearchParams({ paidDateFrom: kstYmd(since), paidDateTo: kstYmd(now) });
    if (nextToken) p.set("nextToken", nextToken);
    const body = await cpGet(ref, path, p);
    // 응답 모양이 예상과 다르면(목록이 data 배열이 아님) 조용히 0건으로 넘어가지 않게 오류로 알림 → 수집기가 진단 기록을 남김
    if (body?.data != null && !Array.isArray(body.data)) {
      throw new Error(`로켓그로스 주문 응답 형식 확인 필요: data 안 칸 = ${Object.keys(body.data).slice(0, 10).join(",")}`);
    }
    for (const o of body.data ?? []) {
      if (o?.orderId == null && o?.id == null) continue;
      const items = Array.isArray(o.orderItems) && o.orderItems.length ? o.orderItems : [o];
      items.forEach((it: Record<string, unknown>, i: number) => {
        const qty = Math.max(1, Math.round(Number(it.salesQuantity ?? it.quantity ?? it.shippingCount ?? it.orderQuantity ?? 1) || 1));
        const unit = Number(it.unitSalesPrice ?? it.salesPrice ?? 0);
        const amount = Number(it.orderPrice ?? it.totalPrice ?? 0) || unit * qty;
        const vid = it.vendorItemId ?? it.vendorItemPackageId ?? `${i}`;
        const paid = toIso(o.paidAt ?? o.paidDate ?? o.orderedAt ?? it.paidAt);
        out.push({
          external_order_id: String(o.orderId ?? o.id),
          external_item_id: `rg-${vid}`,
          status: "RG",
          ordered_at: toIso(o.orderedAt) ?? paid,
          paid_at: paid,
          product_name: (it.productName ?? it.vendorItemName ?? it.sellerProductName ?? it.itemName ?? null) as string | null,
          option_name: (it.vendorItemName ?? it.itemName ?? null) as string | null,
          qty,
          amount: Math.round(amount),
          buyer_masked: null,
          receiver_region: null,
          discount: sellerDiscount(it),
          price_detail: rgDetail(it, o),
        });
      });
    }
    nextToken = String(body.nextToken ?? "").trim();
  } while (nextToken && ++guard < 50);
  return out;
};

// ── 매출내역(정산) ─────────────────────────────────────────
// 배송이 끝나 매출로 잡힌(매출인식일) 주문별 실제 판매금액 · 판매수수료 · 정산금액. 인식일은 어제까지만 조회 가능,
// 한 번에 1달 미만("Date range period must be less than 1 months"). 칸 이름이 문서마다 조금씩 달라 후보를 여러 개 보고, 숫자 원본은 detail 로 남겨 검증에 씀.
export interface Settlement {
  order_id: string;
  item_key: string;
  sale_type: string;
  recognition_date: string | null;
  settlement_date: string | null;
  product_name: string | null;
  qty: number;
  sale_amount: number;
  service_fee: number;
  settlement_amount: number;
  detail: Record<string, number>;
}
function ymdDash(d: Date): string {
  const k = new Date(d.getTime() + 9 * 3600_000);
  return `${k.getUTCFullYear()}-${pad(k.getUTCMonth() + 1)}-${pad(k.getUTCDate())}`;
}
// deno-lint-ignore no-explicit-any
function numDetail(...srcs: any[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const src of srcs) {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (typeof v === "object" || v == null || v === "" || !Number.isFinite(Number(v))) continue;
      if (/id$|Id$|date|Date|At$/.test(k)) continue;
      out[k] = Number(v);
    }
  }
  return out;
}
export async function fetchRevenue(account: { secret_ref: string }, from: Date, to: Date): Promise<Settlement[]> {
  const ref = account.secret_ref;
  const vendorId = secret(`COUPANG_${ref}_VENDOR_ID`);
  const path = "/v2/providers/openapi/apis/api/v1/revenue-history";
  const out: Settlement[] = [];
  let token = "";
  let guard = 0;
  do {
    const p = new URLSearchParams({ vendorId, recognitionDateFrom: ymdDash(from), recognitionDateTo: ymdDash(to), token, maxPerPage: "50" });
    const body = await cpGet(ref, path, p);
    if (body?.data != null && !Array.isArray(body.data)) {
      throw new Error(`매출내역 응답 형식 확인 필요: data 안 칸 = ${Object.keys(body.data).slice(0, 10).join(",")}`);
    }
    for (const o of body.data ?? []) {
      if (o?.orderId == null) continue;
      const items = Array.isArray(o.items) && o.items.length ? o.items : (Array.isArray(o.orderItems) && o.orderItems.length ? o.orderItems : [o]);
      items.forEach((it: Record<string, unknown>, i: number) => {
        const n = (v: unknown) => Math.round(Number(v) || 0);
        out.push({
          order_id: String(o.orderId),
          item_key: String(it.vendorItemId ?? it.productId ?? i),
          sale_type: String(o.saleType ?? it.saleType ?? ""),
          recognition_date: (o.recognitionDate ?? null) as string | null,
          settlement_date: (o.settlementDate ?? o.finalSettlementDate ?? null) as string | null,
          product_name: ([it.productName, it.vendorItemName].filter(Boolean).join(" ") || null) as string | null,
          qty: Math.max(0, n(it.quantity ?? it.salesQuantity ?? 1)),
          sale_amount: n(it.saleAmount ?? it.salePrice),
          service_fee: n(it.serviceFee) + n(it.serviceFeeVat),
          settlement_amount: n(it.settlementAmount),
          detail: numDetail(it),
        });
      });
    }
    token = String(body.nextToken ?? "").trim();
    if (body.hasNext === false) token = "";
  } while (token && ++guard < 100);
  return out;
}

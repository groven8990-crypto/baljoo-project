// 오라클 무료 서버(고정 IP)에서 5분마다 실행: 쿠팡 · 네이버 새 주문을 조회해 발주 알리미 서버로 보냅니다.
// 저장 · 중복 제거 · 폰 알림은 서버(market-ingest)가 합니다.
// 설정: /etc/baljoo/accounts.json (계정 목록), /etc/baljoo/env (연동 키 · 쇼핑몰 키, systemd 가 환경변수로 넣어 줌)
import { fetchCoupang, fetchRevenue, fetchRgOrders, fetchRgStock } from "./shared/coupang.ts";
import { fetchNaver } from "./shared/naver.ts";
import { Adapter, ChannelAccount, secret } from "./shared/types.ts";

const INGEST = "https://byanyksnvrqfrkeylvll.supabase.co/functions/v1/market-ingest";
const ADAPTERS: Partial<Record<string, Adapter>> = { coupang: fetchCoupang, naver: fetchNaver };
const OVERLAP_MS = 10 * 60_000;    // 지난 조회와 10분 겹쳐서 누락 방지
const FIRST_RUN_MS = 2 * 3600_000; // 처음 켠 계정은 최근 2시간만 (알림 없이 저장)

interface LocalAccount { id: string; platform: string; store_name: string; ref: string }

async function ingest(body: unknown) {
  const res = await fetch(INGEST, {
    method: "POST",
    headers: { "x-sync-key": secret("BALJOO_SYNC_KEY"), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`발주 알리미 서버 ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const accounts: LocalAccount[] = JSON.parse(await Deno.readTextFile(Deno.env.get("BALJOO_ACCOUNTS") ?? "/etc/baljoo/accounts.json"));
const state: Record<string, string | null> = await ingest({ action: "state", accounts });
const now = new Date();

for (const a of accounts) {
  const adapter = ADAPTERS[a.platform];
  if (!adapter) continue;
  const last = state[a.id];
  const since = last ? new Date(Date.parse(last) - OVERLAP_MS) : new Date(now.getTime() - FIRST_RUN_MS);
  const account = { id: a.id, platform: a.platform, store_name: a.store_name, business: "", secret_ref: a.ref, last_synced_at: last } as ChannelAccount;
  try {
    const orders = await adapter(account, since, now);
    const r = await ingest({ action: "orders", account_id: a.id, orders });
    console.log(`✅ ${a.id}: 조회 ${r.fetched}건 · 새 주문 ${r.new}건 · 알림 ${r.pushed}명${last ? "" : " (첫 연결: 알림 없이 저장)"}`);
  } catch (e) {
    const msg = (e as Error).message;
    console.log(`⚠️ ${a.id}: ${msg}`);
    await ingest({ action: "error", account_id: a.id, error: msg }).catch(() => {});
  }
  // 로켓그로스 주문: 쿠팡 창고에서 바로 나가는 주문이라 위 조회에 안 잡힘 → 전용 API 로 5분마다 조회해
  // 새 주문이면 폰 알림 + 매출 보고(로켓그로스 카드)에 쓰도록 저장. 실패해도 일반 주문 수집엔 영향 없음
  // 로켓그로스 지난 주문 한 번 채우기(서버가 요청했을 때만): 7일씩 나눠 조회 → 알림 없이 저장
  if (a.platform === "coupang" && typeof state._rg_backfill === "string") {
    const info: Record<string, unknown> = {};
    try {
      let from = new Date(`${state._rg_backfill}T00:00:00+09:00`);
      let total = 0;
      while (from < now) {
        const to = new Date(Math.min(from.getTime() + 6 * 86400_000, now.getTime()));
        const rows = await fetchRgOrders(account, from, to);
        if (rows.length) await ingest({ action: "orders", account_id: a.id, orders: rows, quiet: true });
        total += rows.length;
        from = new Date(to.getTime() + 86400_000);
      }
      info[a.id] = total;
      console.log(`🚀 ${a.id}: 로켓그로스 지난 주문 ${total}건 채움`);
    } catch (e) {
      info[a.id] = `오류: ${(e as Error).message.slice(0, 200)}`;
      console.log(`⚠️ ${a.id} 로켓그로스 지난 주문: ${(e as Error).message}`);
    }
    await ingest({ action: "rg_backfill_done", account_id: a.id, info }).catch(() => {});
  }
  if (a.platform === "coupang") {
    try {
      const rg = await fetchRgOrders(account, since, now);
      // 하루 2번(오전 9시 · 오후 5시 회차) 조회 건수를 진단 기록으로 남김 — 판매가 없어서 0건인지 확인용
      const kstH = new Date(now.getTime() + 9 * 3600_000);
      if ([9, 17].includes(kstH.getUTCHours()) && kstH.getUTCMinutes() < 5) {
        await ingest({ action: "diag", account_id: a.id, info: { rg_orders_today: rg.length } }).catch(() => {});
      }
      if (rg.length) {
        const r = await ingest({ action: "orders", account_id: a.id, orders: rg });
        console.log(`🚀 ${a.id}: 로켓그로스 조회 ${r.fetched}건 · 새 주문 ${r.new}건 · 알림 ${r.pushed}명`);
      }
    } catch (e) {
      console.log(`⚠️ ${a.id} 로켓그로스 주문: ${(e as Error).message}`);
      await ingest({ action: "diag", account_id: a.id, info: { rg_orders_error: (e as Error).message.slice(0, 300) } }).catch(() => {});
    }
  }
  // 쿠팡 매출내역(정산): 매일 오전 6시 회차 + 서버가 요청했을 때(_revenue_now) — 최근 28일(어제까지)을 받아 저장(같은 건은 덮어씀).
  // 실제 판매수수료·정산금액을 매출 보고(로켓그로스 등)에 쓰기 위함
  {
    const kstR = new Date(now.getTime() + 9 * 3600_000);
    if (a.platform === "coupang" && (state._revenue_now || (kstR.getUTCHours() === 6 && kstR.getUTCMinutes() < 5))) {
      const info: Record<string, unknown> = {};
      try {
        const to = new Date(now.getTime() - 86400_000);
        const from = new Date(now.getTime() - 28 * 86400_000); // 쿠팡 제한: 조회 기간 1달 미만
        const rows = await fetchRevenue(account, from, to);
        for (let i = 0; i < rows.length; i += 500) {
          await ingest({ action: "revenue", account_id: a.id, rows: rows.slice(i, i + 500) });
        }
        info[a.id] = rows.length;
        console.log(`💰 ${a.id}: 매출내역 ${rows.length}건 저장`);
      } catch (e) {
        info[a.id] = `오류: ${(e as Error).message.slice(0, 200)}`;
        console.log(`⚠️ ${a.id} 매출내역: ${(e as Error).message}`);
      }
      if (state._revenue_now) await ingest({ action: "revenue_done", account_id: a.id, info }).catch(() => {});
    }
  }
  // 로켓그로스 재고(마그네슘 · 뻥튀기): 매일 오전 9시 · 오후 5시(한국 시간) 회차에만 폰으로 보냄 — 상품마다 알림 1개
  const kst = new Date(now.getTime() + 9 * 3600_000);
  // 앱에서 "지금 재고 보기"를 누르면 서버가 _stock_now 를 켜서 다음 회차(5분 안)에 바로 보냄
  if (a.platform === "coupang" && (state._stock_now || ([9, 17].includes(kst.getUTCHours()) && kst.getUTCMinutes() < 5))) {
    for (const keyword of ["마그네슘", "뻥튀기"]) {
      try {
        const stock = await fetchRgStock(account, keyword);
        const r = await ingest({ action: "stock", account_id: a.id, keyword, stock });
        console.log(`📦 ${a.id}: 로켓그로스 ${keyword} ${stock.length}개 옵션 · 알림 ${r.pushed}명`);
      } catch (e) {
        console.log(`⚠️ ${a.id} ${keyword} 재고: ${(e as Error).message}`);
        await ingest({ action: "stock", account_id: a.id, keyword, error: (e as Error).message }).catch(() => {});
      }
    }
  }
}

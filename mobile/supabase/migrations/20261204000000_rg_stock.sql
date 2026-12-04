-- 로켓그로스 재고: 오라클 수집기가 하루 2번(또는 요청 시) 올리는 옵션별 최신 재고
create table if not exists public.rg_stock (
  vendor_item_id text primary key,
  account_id     text not null references public.channel_accounts (id),
  name           text,
  qty            integer not null default 0,
  sold30         integer not null default 0,
  updated_at     timestamptz not null default now()
);
alter table public.rg_stock enable row level security;
create policy rg_stock_read on public.rg_stock for select using (public.my_role() is not null);

-- "지금 재고 보기" 요청: 수집기가 다음 회차(5분 안)에 바로 조회해서 보냄
create table if not exists public.rg_stock_requests (
  id           bigint generated always as identity primary key,
  requested_at timestamptz not null default now(),
  done_at      timestamptz
);
alter table public.rg_stock_requests enable row level security;
create policy rg_stock_req_admin on public.rg_stock_requests for all
  using (public.my_role() = 'admin') with check (public.my_role() = 'admin');

-- 로켓그로스 재고: 상품 구분(마그네슘 · 뻥튀기)과 옵션명을 따로 저장 — 앱 재고 카드를 상품별로 나눠 보여 줌
alter table public.rg_stock add column if not exists keyword text not null default '마그네슘';
alter table public.rg_stock add column if not exists item text;

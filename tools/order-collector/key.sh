#!/usr/bin/env bash
# 쿠팡 API 키를 재발급한 뒤, 오라클 서버에 새 키만 바꿔 넣습니다 (다른 키는 그대로).
#   curl -fsSL https://groven8990-crypto.github.io/baljoo-project/vm/key.sh -o k.sh && sudo bash k.sh
set -euo pipefail
ENVF=/etc/baljoo/env
[ "$(id -u)" = 0 ] || { echo "sudo 로 실행해 주세요"; exit 1; }
[ -s "$ENVF" ] || { echo "설치가 안 되어 있습니다. install.sh 부터 실행해 주세요"; exit 1; }
exec 3</dev/tty

ask() {     # ask 변수 "질문" [숨김]
  local v
  if [ "${3:-}" = hide ]; then read -r -s -u 3 -p "$2" v; echo; else read -r -u 3 -p "$2" v; fi
  v="${v//[[:space:]\']/}"
  printf -v "$1" '%s' "$v"
}

echo "어느 스토어의 쿠팡 키를 바꿀까요?  1) 로또상회(그로븐)   2) 자꾸가게(옐로우브릿지)"
ask PICK "번호: "
case "$PICK" in 1) REF=LOTTO ;; 2) REF=JAKKU ;; *) echo "1 또는 2 를 입력해 주세요"; exit 1 ;; esac
grep -q "^COUPANG_${REF}_ACCESS_KEY=" "$ENVF" || { echo "이 스토어의 쿠팡 키가 서버에 없습니다. sudo baljoo-setup 으로 처음부터 입력해 주세요"; exit 1; }

ask AK "새 Access Key: " hide
ask SK "새 Secret Key: " hide
[ -n "$AK" ] && [ -n "$SK" ] || { echo "키가 비었습니다. 다시 실행해 주세요"; exit 1; }

cp "$ENVF" "$ENVF.bak"
grep -v -e "^COUPANG_${REF}_ACCESS_KEY=" -e "^COUPANG_${REF}_SECRET_KEY=" "$ENVF.bak" > "$ENVF" || true
printf "COUPANG_%s_ACCESS_KEY='%s'\nCOUPANG_%s_SECRET_KEY='%s'\n" "$REF" "$AK" "$REF" "$SK" >> "$ENVF"
chmod 600 "$ENVF" "$ENVF.bak"

echo "새 키로 주문 조회를 한 번 해 봅니다 (1분 정도)..."
systemctl start baljoo-collector.service || true
if journalctl -u baljoo-collector -n 20 --no-pager -o cat | grep -q "✅ coupang-$( [ "$REF" = LOTTO ] && echo lotto || echo jakku )"; then
  echo "완료! 새 키로 정상 조회됩니다. 창을 닫아도 됩니다."
else
  journalctl -u baljoo-collector -n 20 --no-pager -o cat | grep -E "coupang" || true
  echo "⚠️ 새 키로 조회가 안 됩니다. 키를 다시 확인해 주세요. (이전 키로 되돌리기: sudo cp $ENVF.bak $ENVF)"
fi

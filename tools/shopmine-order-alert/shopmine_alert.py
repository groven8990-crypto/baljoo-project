# -*- coding: utf-8 -*-
"""
샵마인 자동수집 (Windows) — 샵마인 버튼을 대신 눌러 주문 엑셀 저장 · 서버로 전송 · 자동 발주 "지금 수집" 요청 처리
(폰 앱 '발주 알리미'와는 다른 PC 프로그램)

샵마인을 켜 둔 PC 에서 실행합니다.
  1) 정해진 간격마다 샵마인 화면에서 [수집하기] → [엑셀파일생성] 을 자동으로 누르고 (setup 에서 기록한 순서대로)
  2) 저장 폴더에 새 샵마인 엑셀이 생기면 서버(shopmine-sync)로 올립니다.
     서버가 처음 보는 주문만 골라 담당자 폰으로 알림을 보냅니다. 파일은 서버에 저장되지 않습니다.

사용법:
  python shopmine_alert.py --setup   처음 1회: 연동 키 · 저장 폴더 · 버튼 위치 기록
  python shopmine_alert.py           감시 시작
  python shopmine_alert.py --test    저장 폴더의 가장 최근 엑셀 1개만 올려 보기

주의:
  - 자동 클릭 중(몇 초)에는 마우스/키보드를 건드리지 마세요
  - 마우스를 화면 왼쪽 위 모서리로 확 움직이면 긴급 중단됩니다 (pyautogui failsafe)
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
CONFIG_FILE = BASE_DIR / "config.json"
SENT_LOG = BASE_DIR / "sent_log.json"

FUNCTION_URL = "https://byanyksnvrqfrkeylvll.supabase.co/functions/v1/shopmine-sync"
PO_URL = "https://byanyksnvrqfrkeylvll.supabase.co/functions/v1/po-auto"   # 자동 발주의 "지금 수집" 요청 확인
UPDATE_EVERY = 3 * 3600   # 켜 둔 채로도 3시간마다 새 버전 확인
EXTS = (".xls", ".xlsx")
FILE_MAX_AGE = 1800   # 이 시간(초) 이내에 저장된 파일만 올림 (기본 30분)
POLL_SEC = 20         # 폴더 확인 주기

DEFAULTS = {
    "sync_key": "",
    "watch_dir": str(Path.home() / "Downloads"),
    "window_title": "ShopMine",  # 샵마인 창 제목: "ShopMine::쇼핑몰 통합관리 솔루션[…]"
    "window_proc": "",           # 샵마인 프로그램 파일 이름 (설정 3번에서 창을 클릭해 기록)
    "interval_min": 10,       # 자동 클릭 간격
    "hours": [7, 23],         # 이 시간대에만 자동 클릭 (폴더 감시는 항상)
    "steps": [],              # [{"key": "f5"} | {"click": [x, y]}, ... ] + 각 단계 뒤 "wait" 초
}


def load_config():
    cfg = dict(DEFAULTS)
    if CONFIG_FILE.exists():
        with open(CONFIG_FILE, encoding="utf-8") as f:
            cfg.update(json.load(f))
    return cfg


def save_config(cfg):
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


def load_sent():
    try:
        with open(SENT_LOG, encoding="utf-8") as f:
            return set(json.load(f))
    except Exception:
        return set()


def save_sent(sent):
    with open(SENT_LOG, "w", encoding="utf-8") as f:
        json.dump(sorted(sent)[-500:], f, ensure_ascii=False, indent=1)


def log(msg):
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


# ── 서버로 올리기 ─────────────────────────────────────────
def upload(path: Path, key: str):
    req = urllib.request.Request(
        FUNCTION_URL, data=path.read_bytes(), method="POST",
        headers={"x-sync-key": key, "content-type": "application/octet-stream"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if e.code == 403:
            raise RuntimeError("연동 키가 맞지 않습니다 — python shopmine_alert.py --setup 으로 다시 입력하세요")
        raise RuntimeError(f"서버 오류 {e.code}: {body[:200]}")


def po_call(key, action, extra=None):
    """자동 발주 서버와 주고받기(실패하면 None) — 발주 시각에 발주 앱이 '지금 수집'을 요청하면 여기서 확인"""
    body = json.dumps({"action": action, **(extra or {})}).encode("utf-8")
    req = urllib.request.Request(PO_URL, data=body, method="POST",
                                 headers={"x-sync-key": key, "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def report(path: Path, res: dict):
    if res.get("first_run"):
        log(f"✅ {path.name}: 처음 연결 — 주문 {res['rows']}건 저장 (기존 주문이라 알림은 보내지 않음)")
    else:
        log(f"✅ {path.name}: 주문 {res['rows']}건 중 신규 {res['new']}건 · 폰 알림 {res['pushed']}대")


def recent_files(folder: Path):
    # 샵마인이 날짜별 하위 폴더에 저장하는 경우도 있어 두 단계 아래 폴더까지 봄
    now = time.time()
    files = []
    for p in [*folder.glob("*"), *folder.glob("*/*"), *folder.glob("*/*/*")]:
        try:
            if p.suffix.lower() in EXTS and not p.name.startswith("~$") and now - p.stat().st_mtime <= FILE_MAX_AGE:
                files.append(p)
        except OSError:
            pass
    return sorted(files, key=lambda p: p.stat().st_mtime)


def scan_and_upload(cfg, sent):
    folder = Path(cfg["watch_dir"])
    if not folder.exists():
        log(f"⚠ 저장 폴더가 없습니다: {folder}")
        return
    for p in recent_files(folder):
        tag = f"{p.name}|{int(p.stat().st_mtime)}"
        if tag in sent:
            continue
        if time.time() - p.stat().st_mtime < 3:
            continue  # 아직 저장 중일 수 있음 — 다음 확인 때
        try:
            report(p, upload(p, cfg["sync_key"]))
        except RuntimeError as e:
            log(f"⚠ {p.name}: {e}")
            if "연동 키" in str(e):
                return
        sent.add(tag)  # 샵마인 양식이 아닌 엑셀도 다시 올리지 않도록 기록
        save_sent(sent)


# ── 샵마인 자동 클릭 ──────────────────────────────────────
def gui():
    try:
        import pyautogui
        import win32con
        import win32gui
    except ImportError:
        print("자동 클릭에 필요한 패키지가 없습니다. 먼저 실행하세요:")
        print("  pip install pyautogui pywin32")
        sys.exit(1)
    pyautogui.FAILSAFE = True
    pyautogui.PAUSE = 0.3
    return pyautogui, win32con, win32gui


APP_VERSION = "2026-12-11c"


def proc_name(hwnd):
    """창을 띄운 프로그램 파일 이름 (예: ShopMine.exe). 관리자 권한으로 켜진 프로그램도 읽히도록 최소 권한으로 엶"""
    import ctypes
    import win32process
    try:
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = ctypes.c_ulong(1024)
            if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return os.path.basename(buf.value)
        finally:
            k32.CloseHandle(h)
    except Exception:
        pass
    return ""


def visible_windows():
    _, _, win32gui = gui()
    out = []

    def cb(hwnd, _):
        if win32gui.IsWindowVisible(hwnd) and win32gui.GetWindowText(hwnd).strip():
            out.append((hwnd, win32gui.GetWindowText(hwnd), proc_name(hwnd)))
    win32gui.EnumWindows(cb, None)
    return out


def find_shopmine(cfg):
    # 창 제목 · 프로그램 이름 중 하나라도 맞으면 샵마인으로 봄 (제목이 프로그램 안에서 따로 그려지는 경우 대비)
    names = [n.lower() for n in (cfg.get("window_title"), "ShopMine", "샵마인") if n]
    procs = [p.lower() for p in (cfg.get("window_proc"), "shopmine") if p]
    # 이 프로그램을 띄운 검은 창(제목에 "...shopmine_alert.py" 가 들어감)은 제외
    skip = ("cmd.exe", "windowsterminal.exe", "conhost.exe", "powershell.exe", "pwsh.exe",
            "openconsole.exe", "python.exe", "pythonw.exe", "explorer.exe")
    wins = [w for w in visible_windows() if w[2].lower() not in skip and "shopmine_alert" not in w[1].lower()]
    for hwnd, title, proc in wins:  # 프로그램 이름이 맞는 창을 먼저
        if any(p in proc.lower() for p in procs):
            return hwnd
    for hwnd, title, proc in wins:
        if any(n in title.lower() for n in names):
            return hwnd
    return None


def focus_shopmine(cfg):
    """샵마인 창을 찾아 최대화해서 맨 앞으로. 창 왼쪽 위 좌표를 돌려줌 (못 찾으면 None)
    — 버튼 위치는 창 기준으로 기록하므로, 창이 어디로 옮겨져 있어도 같은 버튼을 누름"""
    _, win32con, win32gui = gui()
    hwnd = find_shopmine(cfg)
    if not hwnd:
        return None
    win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
    try:
        win32gui.SetForegroundWindow(hwnd)
    except Exception:
        pass
    time.sleep(1.0)
    left, top, _, _ = win32gui.GetWindowRect(hwnd)
    return left, top


def report_windows():
    log("   지금 열려 있는 창 (제목 | 프로그램) — 이 화면을 캡처해서 보내주세요:")
    for _, title, proc in visible_windows()[:20]:
        log(f"     {title[:50]} | {proc}")


def run_steps(cfg):
    pyautogui, _, _ = gui()
    origin = focus_shopmine(cfg)
    if not origin:
        log("⚠ 샵마인 창을 못 찾았습니다 — 샵마인이 켜져 있는지 확인하세요")
        report_windows()
        return False
    log("🖱 샵마인 자동 수집 중 — 마우스를 잠시 건드리지 마세요")
    for s in cfg["steps"]:
        if "key" in s:
            k = str(s["key"]).lower()
            if "+" in k:
                pyautogui.hotkey(*[x.strip() for x in k.split("+") if x.strip()])  # 예: ctrl+a
            else:
                pyautogui.press(k)
        elif "click_rel" in s:
            pyautogui.click(origin[0] + s["click_rel"][0], origin[1] + s["click_rel"][1])
        elif "click" in s:  # 예전 설정(화면 절대 좌표)
            pyautogui.click(*s["click"])
        time.sleep(s.get("wait", 3))
    return True


def setup():
    self_update()
    cfg = load_config()
    print("=== 샵마인 자동수집 설정 ===\n")
    k = input(f"1) 연동 키 (발주 자동화와 같은 키){' [그대로 두려면 Enter]' if cfg['sync_key'] else ''}: ").strip()
    if k:
        cfg["sync_key"] = k
    d = input(f"2) 샵마인 엑셀이 저장되는 폴더 [{cfg['watch_dir']}]: ").strip().strip('"')
    if d:
        cfg["watch_dir"] = d
    if input("3) 샵마인 창을 지금 지정할까요? (y/n) [y]: ").strip().lower() in ("", "y"):
        _, _, win32gui = gui()
        print("   5초 안에 샵마인 창을 마우스로 한 번 클릭해서 맨 앞으로 두세요...")
        for i in range(5, 0, -1):
            print(f"   {i}...", flush=True)
            time.sleep(1)
        hwnd = win32gui.GetForegroundWindow()
        title, proc = win32gui.GetWindowText(hwnd), proc_name(hwnd)
        print(f"   기록: {title[:40]} | {proc}")
        if proc and proc.lower() not in ("cmd.exe", "windowsterminal.exe", "conhost.exe", "powershell.exe"):
            cfg["window_proc"] = proc
            cfg["window_title"] = title[:20] or cfg["window_title"]
        else:
            print("   ⚠ 이 검은 창이 기록됐습니다. 샵마인 창을 클릭하지 않은 것 같아요 — 기본값으로 둡니다")

    record_steps(cfg)
    save_config(cfg)
    print(f"\n저장했습니다: {CONFIG_FILE}")
    print("이제 python shopmine_alert.py 로 시작하세요.")


ROUTE_GUIDE = """
   ── 샵마인 자동 수집 순서 (사장님 샵마인 흐름) ──────────────────────
    1. [신규주문] 탭 클릭
    2. 주문 전체선택 칸 클릭 (필요하면)
    3. [발송처리] 버튼 클릭            → 기다릴 초 5
    4. 확인 창이 뜨면: 키보드 enter    → 기다릴 초 3   (주문이 없을 때 뜨는 안내 창도 enter 로 닫힘)
    5. [발송대기] 탭 클릭
    6. [수집하기] 버튼 클릭 (또는 키 f5) → 기다릴 초 60 (수집이 끝날 때까지)
    7. [엑셀파일생성] 버튼 클릭        → 기다릴 초 5
    8. 저장 창: 키보드 enter (또는 [저장] 버튼) → 기다릴 초 5
   ※ 새 주문은 [신규주문]에서 발송처리를 해야 [발송대기]로 넘어가 엑셀에 들어갑니다 — 3~4번을 꼭 넣어 주세요.
   ※ 발송처리를 하면 쇼핑몰 주문 상태도 '상품준비중'으로 바뀝니다(평소 하시던 그대로).
   ─────────────────────────────────────────────────────────────────
"""


def record_steps(cfg):
    """샵마인에서 누를 버튼 · 키를 순서대로 기록 (마우스 위치 + Enter = 버튼, 키 이름 입력 = 키보드)"""
    if input("\n4) 샵마인 버튼을 자동으로 누르게 할까요? (y/n) [y]: ").strip().lower() not in ("", "y"):
        cfg["steps"] = []
        return
    if True:
        pyautogui, _, _ = gui()
        steps = []
        print(ROUTE_GUIDE)
        _, _, win32gui = gui()
        me = win32gui.GetForegroundWindow()  # 이 검은 창 — 샵마인을 키운 뒤 다시 앞으로 가져와 Enter 를 받기 위해
        origin = focus_shopmine(cfg)
        if not origin:
            print("   ⚠ 샵마인 창을 못 찾았습니다. 샵마인을 켠 뒤 설정을 다시 실행해 주세요.")
            report_windows()
            return
        try:
            win32gui.SetForegroundWindow(me)
        except Exception:
            pass
        print("   샵마인 창을 화면 가득 키웠습니다 (자동 수집 때도 똑같이 키운 뒤 누릅니다).")
        print("   · 버튼: 샵마인 버튼 위에 마우스를 올려 두고(클릭 X) 이 창에서 그냥 Enter")
        print("   · 키보드 키: 키 이름을 쓰고 Enter (예: enter, esc, f5, tab, ctrl+a)")
        print("   · 다 했으면 q")
        keys_ok = ("enter", "esc", "tab", "space", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
                   "up", "down", "left", "right", "home", "end", "delete", "backspace")
        while True:
            a = input(f"   [{len(steps) + 1}번째] 버튼이면 Enter · 키면 키 이름 · 끝이면 q: ").strip().lower()
            if a == "q":
                break
            if a:
                parts = [x.strip() for x in a.split("+")]
                if not all(p in keys_ok or p in ("ctrl", "alt", "shift") or (len(p) == 1 and p.isalnum()) for p in parts):
                    print("     ⚠ 모르는 키예요 — enter, esc, f5, tab, ctrl+a 처럼 써 주세요")
                    continue
                w = input(f"     키 [{a}] 기록 — 누른 뒤 기다릴 초 [3]: ").strip()
                steps.append({"key": a, "wait": int(w or 3)})
                continue
            x, y = pyautogui.position()
            w = input(f"     버튼 ({x}, {y}) 기록 — 누른 뒤 기다릴 초 [5]: ").strip()
            steps.append({"click_rel": [x - origin[0], y - origin[1]], "wait": int(w or 5)})
        print("\n   기록한 순서:")
        for i, st in enumerate(steps, 1):
            print(f"    {i}. " + (f"키 {st['key']}" if "key" in st else f"버튼 {st['click_rel']}") + f" → {st['wait']}초")
        cfg["steps"] = steps
        m = input(f"\n5) 몇 분마다 자동으로 누를까요? [{cfg['interval_min']}]: ").strip()
        if m:
            cfg["interval_min"] = int(m)


UPDATE_URL = "https://groven8990-crypto.github.io/baljoo-project/pc/shopmine_alert.py"


def self_update():
    """켤 때마다 최신 프로그램을 받아 보고, 바뀌었으면 자기 파일을 바꾸고 다시 시작 (다시 설치할 필요 없게)"""
    try:
        import random
        req = urllib.request.Request(f"{UPDATE_URL}?v={random.randint(1, 10**9)}", headers={"Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=15) as r:
            new = r.read()
        me = Path(__file__).resolve()
        if b"def watch()" in new and new != me.read_bytes():
            me.write_bytes(new)
            log("⬆ 새 버전을 받았습니다 — 다시 시작합니다")
            import subprocess
            sys.exit(subprocess.call([sys.executable, str(me)] + sys.argv[1:]))
    except Exception as e:
        log(f"   (업데이트 확인 건너뜀: {e})")


def ensure_autostart():
    """윈도우를 켜면 알림이 자동으로 시작되도록 '시작프로그램'에 바로가기를 한 번 만들어 둠"""
    try:
        import win32com.client
        startup = Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs/Startup"
        old = startup / "발주 알리미.lnk"   # 예전 이름 — 폰 앱 이름과 같아 헷갈려서 바꿈
        if old.exists():
            old.unlink()
        lnk = startup / "샵마인 자동수집.lnk"
        if lnk.exists():
            return
        sc = win32com.client.Dispatch("WScript.Shell").CreateShortcut(str(lnk))
        sc.TargetPath = str(Path(os.environ["SystemRoot"]) / "System32/cmd.exe")
        sc.Arguments = f'/k ""{sys.executable}" "{Path(__file__).resolve()}""'
        sc.WorkingDirectory = str(BASE_DIR)
        sc.WindowStyle = 7  # 최소화한 채로 시작
        sc.Save()
        log("   윈도우를 켜면 자동으로 시작되도록 등록했습니다")
    except Exception as e:
        log(f"   (자동 시작 등록 건너뜀: {e})")


def watch():
    self_update()
    ensure_autostart()
    cfg = load_config()
    if not cfg["sync_key"]:
        print("먼저 설정하세요:  python shopmine_alert.py --setup")
        sys.exit(1)
    sent = load_sent()
    log(f"👀 시작 ({APP_VERSION}) — 저장 폴더: {cfg['watch_dir']}")
    if cfg["steps"]:
        log(f"   샵마인 자동 수집: {cfg['interval_min']}분마다 ({cfg['hours'][0]}시~{cfg['hours'][1]}시)")
    else:
        log("   자동 클릭 없음 — 샵마인에서 엑셀을 저장할 때마다 알림이 갑니다")
    log("   (종료: Ctrl+C / 긴급중단: 마우스를 화면 왼쪽 위 모서리로)")
    next_run = 0.0
    next_update = time.time() + UPDATE_EVERY
    handled_req = None
    while True:
        try:
            h = datetime.now().hour
            # 자동 발주가 발주 시각에 "지금 수집"을 요청했으면 정기 간격과 상관없이 바로 수집(빠진 주문 없이 발주하려고)
            req = po_call(cfg["sync_key"], "collect_poll") if cfg["steps"] else None
            if req and req.get("pending") and req.get("requested_at") != handled_req:
                handled_req = req.get("requested_at")
                log("📥 자동 발주 요청 — 샵마인 바로 수집")
                ok = run_steps(cfg)
                next_run = time.time() + cfg["interval_min"] * 60
                po_call(cfg["sync_key"], "collect_done", {"result": "ok" if ok else "샵마인 창 없음"})
            elif cfg["steps"] and time.time() >= next_run and cfg["hours"][0] <= h < cfg["hours"][1]:
                run_steps(cfg)
                next_run = time.time() + cfg["interval_min"] * 60
            scan_and_upload(cfg, sent)
            if time.time() >= next_update:
                next_update = time.time() + UPDATE_EVERY
                self_update()
        except KeyboardInterrupt:
            log("종료")
            return
        except Exception as e:
            if type(e).__name__ == "FailSafeException":
                log("🛑 긴급 중단됨 (failsafe)")
                return
            log(f"⚠ 오류: {e}")
        time.sleep(POLL_SEC)


def test():
    cfg = load_config()
    folder = Path(cfg["watch_dir"])
    files = sorted((p for p in folder.iterdir() if p.suffix.lower() in EXTS), key=lambda p: p.stat().st_mtime)
    if not files:
        print(f"엑셀 파일이 없습니다: {folder}")
        return
    p = files[-1]
    print(f"올리는 파일: {p}")
    report(p, upload(p, cfg["sync_key"]))


if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 else ""
    if arg == "--setup":
        setup()
    elif arg == "--steps":
        # 샵마인 누르는 순서만 다시 기록 (연동 키 · 폴더는 그대로)
        self_update()
        c = load_config()
        record_steps(c)
        save_config(c)
        print(f"\n저장했습니다: {CONFIG_FILE} — 알리미를 껐다 켜면 새 순서로 돌아요")
    elif arg == "--test":
        test()
    elif arg == "--windows":
        report_windows()
    else:
        watch()

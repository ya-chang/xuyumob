#!/usr/bin/env bash
# 修复版草案（勿直接覆盖仓库前先人工过一遍）：scripts/emulator-smoke.sh
# 用法（android-emulator-runner script 里，模拟器已开机，mock-provider 已在宿主机 18080 监听）:
#   bash scripts/emulator-smoke.sh dist/xuyu-test.apk
# 原理：adb + uiautomator dump 按 text/content-desc（=前端 aria-label）定位，零新依赖。
# 修复要点（对照 1.0.11 源码核对，见同目录 REPORT.md）:
#   1. 首启是引导页（无底栏）：先点「先添加模型服务」直达 P12，不再 tap「我的/服务商」。
#   2. 入口真文案：模型服务/添加服务商/选择服务商模板/自定义中转站（OpenAI 兼容）/
#      通讯录（不是联系人）/主题外观（不是外观）/数据备份（不是备份）/导出备份包/发表（不是发布）。
#   3. 补齐输入：baseUrl=http://10.0.2.2:18080/v1、Key=sk-mock，并勾选
#      「允许局域网 http 明文连接」（10.* 私网 http 不勾选后端必拒）。
#   4. 建朋友走 空白新建 -> Alice -> 创建并编辑人设 -> 保存 -> 详情绑定模型 mock-fast -> 保存绑定。
#   5. 聊天发 hello 断言 mock 中文回复；动态填内容点「发表」断言内容回流。
#   6. 精确匹配优先（防「保存」误点「保存并测试连接」、「动态」误点封面文案等子串首命中），
#      失败不中断全流程，末尾汇总 FAILS 并以非 0 退出；每步 shot（png+xml）。
# 中文输入 adb input text 打不了 -> 测试数据用英文，中文渲染靠 mock 回复验。
set -uo pipefail
APK="${1:?usage: emulator-smoke.sh <apk>}"
PKG="app.xuyu.mobile"
OUT="screenshots"; mkdir -p "$OUT"
STEP=0; FAILS=()

# ---------- 基础工具 ----------
shot() { # shot <名称>：截图 + 同名 UI 树 xml（排障用）
  STEP=$((STEP+1))
  local name; name=$(printf "%03d-%s" "$STEP" "$1")
  adb exec-out screencap -p > "$OUT/$name.png" 2>/dev/null
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
  adb pull /sdcard/ui.xml "$OUT/$name.xml" >/dev/null 2>&1
  echo "shot $name"
}
# dump 当前 UI 树到 stdout（find_* 共用）
dump_ui() {
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
  adb exec-out cat /sdcard/ui.xml
}
# find_xy <关键词> [exact|substr]：text/content-desc 匹配，打印中心坐标。
# 排序：精确 > 子串、clickable > 不可点、面积小 > 大（按钮优先于整行容器）。
find_xy() {
  dump_ui | python3 -c '
import sys, re, xml.etree.ElementTree as ET
kw, mode = sys.argv[1], sys.argv[2]
root = ET.fromstring(sys.stdin.buffer.read())
cands = []
for n in root.iter("node"):
    if n.get("visible-to-user") == "false":
        continue
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
    if not m:
        continue
    x1, y1, x2, y2 = map(int, m.groups())
    if x2 <= x1 or y2 <= y1 or x1 < 0 or y1 < 0 or x2 > 1170 or y2 > 2532:
        continue
    for attr in ("text", "content-desc"):
        v = " ".join((n.get(attr) or "").split())
        if not v:
            continue
        exact = v == kw
        if exact or (mode == "substr" and kw in v):
            cands.append((0 if exact else 1,
                          0 if n.get("clickable") == "true" else 1,
                          (x2-x1)*(y2-y1), (x1+x2)//2, (y1+y2)//2))
            break
if not cands:
    sys.exit(1)
cands.sort()
print(cands[0][3], cands[0][4])' "$1" "${2:-exact}"
}
# find_tab_xy <中文> <英文>：底栏 Tab（同名文案页面里也有，取 y 最大者）
find_tab_xy() {
  dump_ui | python3 -c '
import sys, re, xml.etree.ElementTree as ET
kws = sys.argv[1:]
root = ET.fromstring(sys.stdin.buffer.read())
best = None
for n in root.iter("node"):
    if n.get("visible-to-user") == "false":
        continue
    vals = [" ".join((n.get(a) or "").split()) for a in ("text", "content-desc")]
    if not any(v in kws for v in vals):
        continue
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
    if not m:
        continue
    x1, y1, x2, y2 = map(int, m.groups())
    if y1 < 2000:  # 底栏在 2532 高屏幕底部
        continue
    if best is None or y1 > best[0]:
        best = (y1, (x1+x2)//2, (y1+y2)//2)
if best is None:
    sys.exit(1)
print(best[1], best[2])' "$1" "$2"
}
# find_input_near <标签文案>：标签下方最近的 EditText（服务商表单输入框无 aria-label 时用）
find_input_near() {
  dump_ui | python3 -c '
import sys, re, xml.etree.ElementTree as ET
kw = sys.argv[1]
root = ET.fromstring(sys.stdin.buffer.read())
def bounds(n):
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
    return tuple(map(int, m.groups())) if m else None
labels, edits = [], []
for n in root.iter("node"):
    if n.get("visible-to-user") == "false":
        continue
    b = bounds(n)
    if not b or b[2] <= b[0] or b[3] <= b[1] or b[2] > 1170 or b[3] > 2532:
        continue
    vals = [" ".join((n.get(a) or "").split()) for a in ("text", "content-desc")]
    if any(kw in v for v in vals) and "EditText" not in (n.get("class") or ""):
        labels.append(b)
    if "EditText" in (n.get("class") or ""):
        edits.append(b)
best = None
for lx1, ly1, lx2, ly2 in labels:
    for ex1, ey1, ex2, ey2 in edits:
        dy = ey1 - ly2
        if -20 <= dy <= 260:  # 标签正下方（容忍同行/紧贴）
            score = (abs(dy), abs(ex1 - lx1))
            if best is None or score < best[0]:
                best = (score, (ex1+ex2)//2, (ey1+ey2)//2)
if best is None:
    sys.exit(1)
print(best[1], best[2])' "$1"
}
# find_checkbox_near <文案>：文案附近的 CheckBox（私网放行勾选框本身无文案）
find_checkbox_near() {
  dump_ui | python3 -c '
import sys, re, xml.etree.ElementTree as ET
kw = sys.argv[1]
root = ET.fromstring(sys.stdin.buffer.read())
def bounds(n):
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
    return tuple(map(int, m.groups())) if m else None
labels, boxes = [], []
for n in root.iter("node"):
    if n.get("visible-to-user") == "false":
        continue
    b = bounds(n)
    if not b or b[2] > 1170 or b[3] > 2532:
        continue
    vals = [" ".join((n.get(a) or "").split()) for a in ("text", "content-desc")]
    if any(kw in v for v in vals):
        labels.append(b)
    if "CheckBox" in (n.get("class") or "") or n.get("checkable") == "true":
        boxes.append((b, n.get("checked")))
best = None
for lx1, ly1, lx2, ly2 in labels:
    for (bx1, by1, bx2, by2), checked in boxes:
        dy = abs((by1+by2)//2 - (ly1+ly2)//2)
        if dy <= 160 and (best is None or dy < best[0]):
            best = (dy, (bx1+bx2)//2, (by1+by2)//2, checked)
if best is None:
    sys.exit(1)
print(best[1], best[2], best[3])' "$1"
}
tap_xy() { adb shell input tap "$1" "$2"; sleep 1; }
tap_text() { # tap_text <文本> [超时秒=10]：精确匹配优先，找不到再子串
  local kw="$1" timeout="${2:-10}" xy i
  for ((i=0; i<timeout; i++)); do
    if xy=$(find_xy "$kw" exact) || xy=$(find_xy "$kw" substr); then tap_xy $xy; return 0; fi
    sleep 1
  done
  echo "FAIL tap_text not found: $kw"; FAILS+=("tap:$kw"); shot "FAIL-tap-$kw"; return 1
}
tap_tab() { # tap_tab <中文> <英文>：底栏（模拟器英文系统时 Tab/设置页是英文，其余页写死中文）
  local xy i
  for ((i=0; i<10; i++)); do
    if xy=$(find_tab_xy "$1" "$2"); then tap_xy $xy; return 0; fi
    sleep 1
  done
  echo "FAIL tap_tab not found: $1/$2"; FAILS+=("tab:$1"); shot "FAIL-tab-$1"; return 1
}
tap_text_scroll() { # tap_text_scroll <文本>：找不到就上滑（预设列表/表单下半截），最多 6 次
  local kw="$1" xy i
  for ((i=0; i<6; i++)); do
    if xy=$(find_xy "$kw" exact) || xy=$(find_xy "$kw" substr); then tap_xy $xy; return 0; fi
    adb shell input swipe 585 1900 585 900 300; sleep 1
  done
  echo "FAIL tap_text_scroll not found: $kw"; FAILS+=("tap-scroll:$kw"); shot "FAIL-tap-scroll-$kw"; return 1
}
assert_text() { # assert_text <文本> [超时秒=10]
  local kw="$1" timeout="${2:-10}" i
  for ((i=0; i<timeout; i++)); do
    if find_xy "$kw" exact >/dev/null || find_xy "$kw" substr >/dev/null; then return 0; fi
    sleep 1
  done
  echo "FAIL assert_text not found: $kw"; FAILS+=("assert:$kw"); shot "FAIL-assert-$kw"; return 1
}
assert_gone() { # assert_gone <文本> [超时秒=5]：等它消失（验 toast 不消失/一直转圈）
  local kw="$1" timeout="${2:-5}" i
  for ((i=0; i<timeout; i++)); do
    if ! find_xy "$kw" substr >/dev/null; then return 0; fi
    sleep 1
  done
  echo "FAIL assert_gone still present: $kw"; FAILS+=("gone:$kw"); shot "FAIL-gone-$kw"; return 1
}
type_text() { adb shell input text "$1"; sleep 0.5; }        # 仅 ASCII；空格写 %s
hide_keyboard() { # 只在键盘确实弹起时按返回收键盘，避免误关抽屉/退页
  if adb shell dumpsys input_method 2>/dev/null | grep -q "mInputShown=true"; then
    adb shell input keyevent 4; sleep 1
  fi
}
fill_near() { # fill_near <标签文案> <内容>：点标签下方输入框并输入
  local xy i
  for ((i=0; i<10; i++)); do
    if xy=$(find_input_near "$1"); then tap_xy $xy; type_text "$2"; hide_keyboard; return 0; fi
    sleep 1
  done
  echo "FAIL fill_near not found: $1"; FAILS+=("fill:$1"); shot "FAIL-fill-$1"; return 1
}
fill_desc() { # fill_desc <aria-label> <内容>：按 content-desc 精确点输入框
  local xy i
  for ((i=0; i<10; i++)); do
    if xy=$(find_xy "$1" exact); then tap_xy $xy; type_text "$2"; hide_keyboard; return 0; fi
    sleep 1
  done
  echo "FAIL fill_desc not found: $1"; FAILS+=("fill-desc:$1"); shot "FAIL-fill-desc-$1"; return 1
}
check_near() { # check_near <文案>：勾选文案旁的复选框（已勾选则跳过）
  local res i
  for ((i=0; i<10; i++)); do
    if res=$(find_checkbox_near "$1"); then
      set -- $res
      [ "$3" = "true" ] || tap_xy "$1" "$2"
      return 0
    fi
    sleep 1
  done
  echo "FAIL check_near not found: $1"; FAILS+=("check:$1"); shot "FAIL-check-$1"; return 1
}
back()      { adb shell input keyevent 4; sleep 1; }
swipe_up()  { adb shell input swipe 585 1800 585 700 300; sleep 1; }
alive() { # App 还活着 + logcat 无崩溃（不中断流程，只记 FAIL）
  adb shell pidof "$PKG" >/dev/null || { echo "FAIL app died at step $STEP"; FAILS+=("died@$STEP"); return 1; }
  if adb logcat -d | grep -E "FATAL EXCEPTION|panic.*$PKG|Process $PKG.*died" >/dev/null; then
    echo "FAIL crash in logcat at step $STEP"; FAILS+=("crash@$STEP"); return 1
  fi
}

# ---------- 环境准备 ----------
adb wait-for-device
# 屏幕对齐定版 demo 390x844dp：1170x2532 @480dpi，截图可直接同尺寸对照
adb shell wm size 1170x2532; adb shell wm density 480
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell dumpsys package com.google.android.webview 2>/dev/null | grep -m1 versionName | tee "$OUT/000-webview-version.txt"
# 预置头像图（文件选择器里按文件名点选，后续头像流程用）
python3 -c "import base64;open('/tmp/avatar.png','wb').write(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='))"
adb push /tmp/avatar.png /sdcard/Pictures/avatar-test.png >/dev/null
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/avatar-test.png >/dev/null

adb install -r -g "$APK" || { echo "FAIL install"; exit 1; }   # -g 预授全部权限，省权限弹窗
# 全新数据起步：清掉上次残留（引导标记/旧朋友/旧服务商），保证流程可重复
adb shell pm clear "$PKG" >/dev/null
adb logcat -c
adb shell am start -n "$PKG/.MainActivity"; sleep 4
alive; shot "launch"
# 第一跑关键验证：WebView 内容是否进无障碍树。找不到任何 App 文本 -> 文本定位全失效，先看 xml
grep -q "欢迎来到絮语\|絮语\|朋友" "$OUT"/*-launch.xml \
  || { echo "FAIL: WebView 文本未进 UI 树，tap_text 将失效"; FAILS+=("webview-a11y"); }

# ---------- P0-1 首次启动引导 -> 直达模型服务 ----------
assert_text "欢迎来到絮语" 15; shot "onboarding"
tap_text "先添加模型服务"; shot "provider-list"
assert_text "模型服务" 10

# ---------- P0-2 服务商：自定义中转站 -> 填 mock -> 测试 -> 更新模型 -> 保存 ----------
tap_text "添加服务商"; shot "provider-presets"
assert_text "选择服务商模板" 10
tap_text_scroll "自定义中转站（OpenAI 兼容）"; shot "provider-edit"
assert_text "接口地址 baseUrl" 10
fill_near "接口地址 baseUrl" "http://10.0.2.2:18080/v1"; shot "provider-url-filled"
# 10.* 私网 http 必须显式勾选放行，否则测试/拉模型/保存全被后端拒
check_near "允许局域网 http 明文连接"; shot "provider-private-checked"
fill_near "API Key" "sk-mock"; shot "provider-key-filled"
tap_text_scroll "测试连接"
assert_text "连接成功" 20 || assert_gone "测试中" 5   # 必须有结果，不许无限转圈
shot "provider-test-result"
tap_text_scroll "更新可用模型"
assert_text "已更新" 20                               # toast：已更新 N 个可用模型
assert_text "mock-fast" 10                            # 模型框已回填 mock /v1/models 首个
shot "provider-models"
tap_text_scroll "保存并测试连接"                      # 新建时按钮是这个，不是「保存」
assert_text "已保存，连接成功" 20; shot "provider-saved"
assert_gone "已保存，连接成功" 6                      # toast 2.6s 必须自己消失
assert_text "已连接" 10; shot "provider-list-saved"

# ---------- P0-3 新建朋友 Alice（默认未分组）-> 绑 mock-fast ----------
back; shot "back-to-me"                               # 二级页返回落「我的」
tap_tab "通讯录" "Contacts"; shot "contacts"
tap_text "添加朋友"                                    # 顶栏 + 的 aria-label（已有示例朋友，无空态按钮）
shot "contacts-plus-sheet"
tap_text "新建朋友"; shot "friend-new-template"        # P08 默认停在「从模板」段
tap_text "空白新建"; shot "friend-new-blank"
fill_near "网名" "Alice"; shot "friend-name-filled"
tap_text "创建并编辑人设"; shot "friend-edit"
assert_text "Alice" 10
tap_text "保存"; shot "friend-detail"                  # 保存后落朋友详情（G6B）
assert_text "未绑定" 10
tap_text "绑定模型"; shot "friend-bind-sheet"
assert_text "mock-fast" 10
tap_text "mock-fast"                                   # 绑定列表行：点选服务商+模型
tap_text_scroll "保存绑定"; shot "friend-bound"
assert_text "mock-fast" 10

# ---------- P0-4 聊天：发 hello -> mock 中文回复 ----------
tap_text "发消息"; shot "chat-empty"
fill_desc "发消息给Alice" "hello"; shot "chat-typed"
tap_text "发送"                                        # 发送钮 aria-label（图标钮，无可见文字）
assert_text "hello" 10
assert_text "模拟回复" 30; shot "chat-reply"           # mock 中文回复出现 = 全链路通
alive

# ---------- P0-5 动态：发布 -> 回流可见 ----------
back; shot "back-to-detail"
back; shot "back-to-contacts"
tap_tab "动态" "Moments"; shot "moments"
tap_text "发布动态"; shot "moment-publish"             # 顶栏相机钮 aria-label
fill_desc "动态内容" "hello-moments"; shot "moment-typed"
tap_text "发表"                                        # 发布页按钮是「发表」，不是「发布」
assert_text "hello-moments" 15; shot "moments-published"

# ---------- P0-6 外观 / 设置 ----------
tap_tab "我的" "Me"; shot "tab-me"
tap_text "主题外观"; shot "appearance"
assert_text "主题外观" 10
back; shot "back-to-me-2"
tap_text "设置" || tap_text "Settings"; shot "settings"  # 英文系统设置页走 i18n
swipe_up; shot "settings-scrolled"
back; shot "back-to-me-3"

# ---------- P0-7 备份导出 -> 文件真的落盘（应用私有目录 exports/，不在 Download） ----------
tap_text "数据备份"; shot "backup"
assert_text "数据备份" 10
tap_text_scroll "导出备份包"; shot "backup-exporting"
assert_text "已生成" 20 || assert_text "备份已导出" 5
shot "backup-exported"
# debug 包可 run-as 查私有目录；release 包查不了就只留 Download 清单作旁证
adb shell run-as "$PKG" ls -lt files/exports 2>/dev/null | head -5 | tee "$OUT/backup-exports-listing.txt" || true
adb shell ls -t /sdcard/Download/ 2>/dev/null | head -3 | tee "$OUT/backup-download-listing.txt" || true
[ -s "$OUT/backup-exports-listing.txt" ] || { echo "WARN: exports/ 清单为空（release 包 run-as 不可用时属正常，看截图「已生成」）"; }

# P0-8 应用锁 / P0-9 清空数据：破坏性段仍留注释，单独一跑再开
# （应用锁走系统指纹/PIN，模拟器需先设锁屏 PIN；清空后示例朋友会重新预置）

alive
adb logcat -d > "$OUT/logcat.txt"
echo "==== SUMMARY: steps=$STEP fails=${#FAILS[@]} ${FAILS[*]:-} ===="
[ "${#FAILS[@]}" -eq 0 ]

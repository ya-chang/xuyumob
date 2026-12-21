#!/usr/bin/env bash
# 草稿：落仓位置 scripts/emulator-smoke.sh
# 用法（在 android-emulator-runner 的 script 里，模拟器已开机）:
#   bash scripts/emulator-smoke.sh dist/xuyu-test.apk
# 原理：adb + uiautomator dump 按文本/content-desc（=前端 aria-label）定位点击，零新依赖。
# 中文输入 adb input text 打不了 -> 测试数据用英文/拼音，中文渲染靠 mock 回复 + 备份种子文件验。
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
# 在 UI 树里找文本/content-desc 包含 $1 的节点，打印中心坐标；找不到返回非 0
find_xy() {
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
  adb exec-out cat /sdcard/ui.xml | python3 -c '
import sys, re, xml.etree.ElementTree as ET
kw = sys.argv[1]
root = ET.fromstring(sys.stdin.buffer.read())
for n in root.iter("node"):
    if kw in (n.get("text") or "") or kw in (n.get("content-desc") or ""):
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
        if m:
            x1,y1,x2,y2 = map(int, m.groups())
            if x2 > x1 and y2 > y1:
                print((x1+x2)//2, (y1+y2)//2); sys.exit(0)
sys.exit(1)' "$1"
}
tap_text() { # tap_text <文本> [超时秒=10]
  local kw="$1" timeout="${2:-10}" xy i
  for ((i=0; i<timeout; i++)); do
    if xy=$(find_xy "$kw"); then adb shell input tap $xy; sleep 1; return 0; fi
    sleep 1
  done
  echo "FAIL tap_text not found: $kw"; FAILS+=("tap:$kw"); shot "FAIL-tap-$kw"; return 1
}
assert_text() { # assert_text <文本> [超时秒=10]：等它出现
  local kw="$1" timeout="${2:-10}" i
  for ((i=0; i<timeout; i++)); do find_xy "$kw" >/dev/null && return 0; sleep 1; done
  echo "FAIL assert_text not found: $kw"; FAILS+=("assert:$kw"); shot "FAIL-assert-$kw"; return 1
}
assert_gone() { # assert_gone <文本> [超时秒=5]：等它消失（验 toast 不消失/一直转圈类 bug）
  local kw="$1" timeout="${2:-5}" i
  for ((i=0; i<timeout; i++)); do find_xy "$kw" >/dev/null || return 0; sleep 1; done
  echo "FAIL assert_gone still present: $kw"; FAILS+=("gone:$kw"); shot "FAIL-gone-$kw"; return 1
}
type_text() { adb shell input text "$1"; sleep 0.5; }        # 仅 ASCII；空格写 %s
back()      { adb shell input keyevent 4; sleep 1; }
swipe_up()  { adb shell input swipe 585 1800 585 700 300; sleep 1; }
alive() { # App 还活着 + logcat 无崩溃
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
# 预置文件：头像图 + 含中文种子的备份（文件选择器里按文件名点选）
python3 -c "import base64;open('/tmp/avatar.png','wb').write(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='))"
adb push /tmp/avatar.png /sdcard/Pictures/avatar-test.png >/dev/null
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/avatar-test.png >/dev/null

adb install -r -g "$APK" || { echo "FAIL install"; exit 1; }   # -g 预授全部权限，省权限弹窗
adb logcat -c
adb shell am start -n "$PKG/.MainActivity"; sleep 4
alive; shot "launch"
# 第一跑关键验证：WebView 内容是否进无障碍树。dump 里找不到任何 App 文本 -> 按方案 §1.2 降级坐标脚本
grep -q "絮语\|朋友\|消息" "$OUT"/*-launch.xml || echo "WARN: WebView 文本未进 UI 树，tap_text 将失效，见方案降级路径"

# ---------- 流程（每段：操作 -> assert -> shot；文本以定版 demo/源码为准，落地时逐个核对） ----------
# P0-1 首次启动/引导
assert_text "朋友" 15; shot "home-first-launch"

# P0-2 服务商：填 mock 中转站 -> 测试连接 -> 更新模型（1.0.1 转圈 bug 回归点）
tap_text "我的"; shot "tab-me"
tap_text "服务商"; shot "provider-list"
tap_text "添加" || tap_text "新建"
shot "provider-edit"
# 输入框定位：先 tap 标签附近的 EditText——落地时按 dump 里 class=EditText 顺序填，见方案 §2.3
# type_text "http://10.0.2.2:18080/v1" / type_text "sk-mock"
tap_text "测试连接"
assert_text "成功" 15 || assert_gone "测试中" 15     # 15 秒内必须有结果，不许无限转圈
shot "provider-test-result"
tap_text "更新可用模型"
assert_text "mock-fast" 15                          # mock /v1/models 必须被拉到并展示
shot "provider-models"
tap_text "保存"; assert_gone "保存成功" 5; shot "provider-saved"   # toast 必须自己消失

# P0-3 新建朋友（默认无分组）-> 绑模型
back; tap_text "联系人" || tap_text "朋友"
tap_text "新建朋友"; shot "friend-new"
# type 名字 Alice -> 选服务商/模型 mock-fast -> 保存
tap_text "保存"; assert_text "Alice" 10; shot "friend-created"

# P0-4 聊天：发消息 -> 流式回复 -> Token 用量
tap_text "Alice"; shot "chat-empty"
# tap 输入框 -> type_text "hello" -> tap 发送
assert_text "模拟回复" 20; shot "chat-reply"        # mock 中文回复出现 = 全链路通
alive

# P0-5 动态：发布 -> 点赞/评论
back; tap_text "动态"; shot "moments"
tap_text "发布动态" || tap_text "发布"
# type 内容 -> 发布
shot "moments-published"

# P0-6 外观/主题切换、设置逐行点开（清单由源码枚举生成，见方案 §2.1）
tap_text "我的"; tap_text "外观"; shot "appearance"
back; tap_text "设置"; shot "settings"
swipe_up; shot "settings-scrolled"

# P0-7 备份导出 -> 文件真的落盘
back; tap_text "备份"; shot "backup"
tap_text "导出"
sleep 2; adb shell ls -t /sdcard/Download/ | head -3 | tee "$OUT/backup-export-listing.txt"
shot "backup-exported"

# P0-8 应用锁（放最后段：锁错会挡住后续流程）
# tap_text "应用锁" -> 设 PIN 1234 -> 退后台重进 -> 输错一次 -> 输对解锁；每步 shot

# P0-9 破坏性（最末）：清空数据 -> 回到首次启动态
# tap_text "清空" -> 确认 -> assert 引导/空态出现

alive
adb logcat -d > "$OUT/logcat.txt"
echo "==== SUMMARY: steps=$STEP fails=${#FAILS[@]} ${FAILS[*]:-} ===="
[ "${#FAILS[@]}" -eq 0 ]

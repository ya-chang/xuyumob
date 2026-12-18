# 修复 Android WebView「整体放大/缩小」缩放问题。
#
# 根因：Tauri 生成的 RustWebView.kt 没有开 useWideViewPort / loadWithOverviewMode，
# Android WebView 默认忽略 <meta name="viewport" content="width=device-width">，
# 把页面塞进 ~980px 的虚拟视口再整体缩放到屏幕 → 全局等比偏大/偏小；
# 且系统「字体大小」会通过 textZoom 放大文字。
#
# 本脚本在 `tauri android init` 生成 RustWebView.kt 之后，注入正确设置：
#   useWideViewPort / loadWithOverviewMode  → 让 width=device-width 生效（1 CSS px = 1 独立像素）
#   textZoom = 100                          → 不跟随系统字体缩放
#   关闭缩放控件                             → 避免手势误触改变缩放
#
# RustWebView.kt 是自动生成文件，重新 init 会被覆盖，所以必须在每次 init 后跑本脚本。
# 用法：pwsh -NoProfile -File scripts/patch-android-webview.ps1

[CmdletBinding()]
param([string]$RepoRoot = (Split-Path -Parent $PSScriptRoot))

$ErrorActionPreference = 'Stop'

$genDir = Join-Path $RepoRoot 'src-tauri\gen\android'
if (-not (Test-Path -LiteralPath $genDir)) {
    Write-Error "未找到 $genDir —— 请先运行 'npm run tauri -- android init'。"
}
$kt = Get-ChildItem -LiteralPath $genDir -Recurse -Filter 'RustWebView.kt' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $kt) { Write-Error "未在 $genDir 下找到 RustWebView.kt。" }

$content = Get-Content -LiteralPath $kt.FullName -Raw

if ($content -match 'useWideViewPort') {
    Write-Output "已注入过缩放设置，跳过：$($kt.FullName)"
    exit 0
}

$inject = @'
        // ---- 修复整体缩放（scripts/patch-android-webview.ps1 注入）----
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.textZoom = 100
'@

# 在 databaseEnabled 行后插入（该行一定存在且在 init 块内）
$pattern = '(?m)^(\s*settings\.databaseEnabled = true\s*)$'
if ($content -notmatch $pattern) {
    Write-Error "锚点 settings.databaseEnabled = true 未找到，注入失败。"
}
$content = [regex]::Replace($content, $pattern, "`$1`n$inject", 1)

Set-Content -LiteralPath $kt.FullName -Value $content -NoNewline
Write-Output "已注入缩放设置：$($kt.FullName)"

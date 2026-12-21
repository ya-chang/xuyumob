# 修复 Android WebView「整体放大/缩小」缩放问题。
#
# 根因：Tauri 生成的 RustWebView.kt 没有开 useWideViewPort / loadWithOverviewMode，
# Android WebView 默认忽略 <meta name="viewport" content="width=device-width">，
# 把页面塞进 ~980px 的虚拟视口再整体缩放到屏幕 → 全局等比偏大/偏小；
# 系统「字体大小」通过 textZoom 放大文字属预期行为（与应用内 --font-scale 叠加），不禁用。
#
# 本脚本在 `tauri android init` 生成 RustWebView.kt 之后，注入正确设置：
#   useWideViewPort / loadWithOverviewMode  → 让 width=device-width 生效（1 CSS px = 1 独立像素）
#   （不写 textZoom）                       → 跟随系统字体缩放（WebView 默认）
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
    if ($content -match '(?m)^\s*settings\.textZoom\s*=\s*100\s*$') {
        $content = [regex]::Replace($content, '(?m)^\s*settings\.textZoom\s*=\s*100\r?\n', '')
        Set-Content -LiteralPath $kt.FullName -Value $content -NoNewline
        Write-Output "已移除旧版写死的 textZoom 固定值（改为跟随系统）：$($kt.FullName)"
    } else {
        Write-Output "已注入过缩放设置，跳过：$($kt.FullName)"
    }
    exit 0
}

$inject = @'
        // ---- 修复整体缩放（scripts/patch-android-webview.ps1 注入）----
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        // 不设置 textZoom：跟随系统「字体大小」，与应用内 --font-scale 叠加
'@

# 在 databaseEnabled 行后插入（该行一定存在且在 init 块内）
$pattern = '(?m)^(\s*settings\.databaseEnabled = true\s*)$'
if ($content -notmatch $pattern) {
    Write-Error "锚点 settings.databaseEnabled = true 未找到，注入失败。"
}
$content = [regex]::Replace($content, $pattern, "`$1`n$inject", 1)

Set-Content -LiteralPath $kt.FullName -Value $content -NoNewline
Write-Output "已注入缩放设置：$($kt.FullName)"

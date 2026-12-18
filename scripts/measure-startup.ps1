# 实测安卓冷启动时间与内存（需要已连接的 Android 10+ 真机或模拟器，adb 可用）。
#
# 用法：
#   pwsh -NoProfile -File scripts/measure-startup.ps1
#   pwsh -NoProfile -File scripts/measure-startup.ps1 -Apk dist/android/xuyu-1.0.0-arm64-release.apk -Runs 3
#
# 口径（对齐 docs/MOBILE-BASELINE.md）：
#   冷启动：`adb shell am force-stop` 后 `am start -W` 的 TotalTime（系统口径：进程启动 → 首帧显示）；
#           连测 3 次取中位数。应用内可交互打点：前端在四 Tab 可交互时写入
#           `performance.mark("xuyu:interactive")` 与 `window.__XUYU_READY__ = true`，
#           可用 chrome://inspect / WebView 远程调试读取做补充验证。
#   内存：  启动预热 8s 后 `adb shell dumpsys meminfo <package>` 的 TOTAL PSS / TOTAL RSS。

[CmdletBinding()]
param(
    [string]$Apk = '',
    [string]$Package = 'app.xuyu.mobile',
    [string]$Activity = 'app.xuyu.mobile/.MainActivity',
    [int]$Runs = 3,
    [int]$WarmupSeconds = 8,
    [string]$Serial = '',
    [string]$Toolchain = 'D:\toolchain'
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$adb = Join-Path $Toolchain 'android-sdk\platform-tools\adb.exe'
if (-not $Apk) {
    $version = (Get-Content (Join-Path $RepoRoot 'version.json') -Raw | ConvertFrom-Json).versionName
    $Apk = Join-Path $RepoRoot "dist\android\xuyu-$version-arm64-release.apk"
}
if (-not (Test-Path -LiteralPath $Apk)) { throw "APK 不存在：$Apk" }
$adbArgs = @()
if ($Serial) { $adbArgs = @('-s', $Serial) }

function Invoke-Adb {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Args)
    & $adb @adbArgs @Args 2>&1
}
function Assert-AdbOk([string]$What) {
    if ($LASTEXITCODE -ne 0) { throw "adb $What 失败（exit=$LASTEXITCODE）。请确认已连接 Android 10+ 设备并开启 USB 调试。" }
}

$devices = (Invoke-Adb devices) | Where-Object { $_ -match '\tdevice$' }
if (-not $devices) {
    Write-Error "未检测到已连接的 Android 设备/模拟器（adb devices 为空）。连接设备后重跑本脚本。"
}
$model = ((Invoke-Adb shell getprop ro.product.model) -join '').Trim()
$release = ((Invoke-Adb shell getprop ro.build.version.release) -join '').Trim()
$sdk = ((Invoke-Adb shell getprop ro.build.version.sdk) -join '').Trim()
Write-Output "设备：$model  Android $release (API $sdk)"
Write-Output "安装：$Apk"
Invoke-Adb install -r $Apk | Out-Host
Assert-AdbOk 'install'

$times = @()
for ($i = 1; $i -le $Runs; $i++) {
    Invoke-Adb shell am force-stop $Package | Out-Null
    Start-Sleep -Seconds 2
    $out = Invoke-Adb shell am start -W -n $Activity
    $totalLine = $out | Where-Object { $_ -match '^TotalTime:' } | Select-Object -First 1
    $total = if ($totalLine) { [int]($totalLine -replace '\D', '') } else { $null }
    $waitLine = $out | Where-Object { $_ -match '^WaitTime:' } | Select-Object -First 1
    Write-Output ("第 {0} 次：TotalTime={1} ms  {2}" -f $i, $total, $waitLine)
    if ($null -ne $total) { $times += $total }
    if ($i -lt $Runs) { Start-Sleep -Seconds 3 }
}
if ($times.Count -eq 0) { throw '未从 am start -W 输出解析到 TotalTime' }
$sorted = $times | Sort-Object
$median = $sorted[[int][math]::Floor($sorted.Count / 2)]
Write-Output ("冷启动 TotalTime 3 次：{0} ms → 中位 {1} ms（{2:N2} s）" -f ($times -join ' / '), $median, ($median / 1000.0))

Start-Sleep -Seconds $WarmupSeconds
$mem = Invoke-Adb shell dumpsys meminfo $Package
$mem | Where-Object { $_ -match 'TOTAL PSS|TOTAL RSS|^\s+TOTAL\s' } | Select-Object -Last 3 | ForEach-Object { Write-Output ("内存：{0}" -f $_.Trim()) }

Write-Output ''
Write-Output '| 指标 | 实测值 | 设备 |'
Write-Output "| --- | --- | --- |"
Write-Output ("| 冷启动（am start -W TotalTime，{0} 次中位） | {1} ms | {2} / Android {3} (API {4}) |" -f $Runs, $median, $model, $release, $sdk)
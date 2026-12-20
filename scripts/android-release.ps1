# 构建絮语 Xuyu M0 安卓正式签名 APK（arm64 单架构包 + universal 兜底包）。
#
# 为什么不用 `tauri android build`：本机 tauri 往 jniLibs 建符号链接时稳定报
# 「句柄无效 (os error 6)」，APK 产不出来。这里沿用已验证路径：
#   cargo 直接产出 release .so → llvm-strip → 复制进 jniLibs → gradle 组装
#   （-x 跳过 tauri 的 rustBuild 钩子，正式签名由 app/build.gradle.kts 读取仓库外密钥配置）。
#
# 前置：
#   1. 正式签名配置在仓库外（路径不入库），通过环境变量 XUYU_KEYSTORE_PROPERTIES
#      或 -ReleaseProps 指定 keystore.properties 的位置。
#   2. gen/android 已存在（npm run tauri -- android init）且已包含 Tauri 生成的
#      tauri.build.gradle.kts / generated Kotlin（缺失时脚本会调用 android-studio-script 补生成）。
#
# 用法：
#   pwsh -NoProfile -File scripts/android-release.ps1                 # 构建 arm64 + universal 两个正式包
#   pwsh -NoProfile -File scripts/android-release.ps1 -Variant arm64
#   pwsh -NoProfile -File scripts/android-release.ps1 -Variant universal -SkipRust
#
# 产物：dist/android/xuyu-<versionName>-<variant>-release.apk

[CmdletBinding()]
param(
    [ValidateSet('all', 'arm64', 'universal')]
    [string]$Variant = 'all',
    [switch]$SkipRust,
    [switch]$SkipFrontend,
    [string]$Toolchain = 'D:\toolchain',
    [string]$CargoTarget = 'D:\moli-cargo-target',
    [string]$AndroidApi = '29',
    [string]$ReleaseProps = ''
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$genDir = Join-Path $RepoRoot 'src-tauri\gen\android'

if (-not $ReleaseProps) {
    $ReleaseProps = $env:XUYU_KEYSTORE_PROPERTIES
}
if (-not $ReleaseProps) {
    throw "缺少正式签名配置：请设置环境变量 XUYU_KEYSTORE_PROPERTIES 或传 -ReleaseProps（密钥文件不入库、路径不入库，也不要退化为 debug 签名）"
}

# ---- 环境 ----
$env:JAVA_HOME = Join-Path $Toolchain 'jdk-17'
$env:ANDROID_HOME = Join-Path $Toolchain 'android-sdk'
$env:NDK_HOME = Join-Path $Toolchain 'android-sdk\ndk\27.2.12479018'
$env:ANDROID_NDK_HOME = $env:NDK_HOME
$env:GRADLE_USER_HOME = Join-Path $Toolchain 'gradle'
$env:CARGO_TARGET_DIR = $CargoTarget
$gradle = Join-Path $Toolchain 'gradle-9.9.2\bin\gradle.bat'
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
$platformTools = Join-Path $Toolchain 'android-sdk\platform-tools'
$buildTools = Join-Path $Toolchain 'android-sdk\build-tools\36.0.0'
$env:Path = "$cargoBin;$platformTools;$buildTools;$($env:JAVA_HOME)\bin;$env:Path"

# ---- 版本号：以仓库根 version.json 为唯一真源，写入 app/tauri.properties 供 gradle 读取 ----
$version = Get-Content (Join-Path $RepoRoot 'version.json') -Raw | ConvertFrom-Json
$versionName = [string]$version.versionName
$versionCode = [string]$version.versionCode
@"
tauri.android.versionCode=$versionCode
tauri.android.versionName=$versionName
"@ | Set-Content (Join-Path $genDir 'app\tauri.properties') -Encoding ASCII
Write-Output "== 版本 versionName=$versionName versionCode=$versionCode =="

# ---- 前端产物 ----
if (-not $SkipFrontend) {
    Write-Output '== 前端产物 =='
    npm run build:renderer | Out-Null
}

# ---- M3 审计〇.0：前端产物必须真实打进 APK assets（正式包不走 devUrl）----
$rendererDir = Join-Path $RepoRoot 'out\renderer'
if (-not (Test-Path (Join-Path $rendererDir 'index.html'))) { throw "前端产物缺失：$rendererDir\index.html" }
$assetsDir = Join-Path $genDir 'app\src\main\assets'
if (Test-Path $assetsDir) { Remove-Item $assetsDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
Copy-Item (Join-Path $rendererDir '*') $assetsDir -Recurse -Force
$assetCount = (Get-ChildItem $assetsDir -Recurse -File).Count
Write-Output "== 前端资源已拷入 APK assets（$assetCount 个文件） =="

# ---- 确保 Tauri 生成的 Kotlin / tauri.build.gradle.kts 存在 ----
$hasKotlin = Test-Path (Join-Path $genDir 'app\src\main\java\app\xuyu\mobile\generated\RustWebView.kt')
$hasBuildKts = Test-Path (Join-Path $genDir 'app\tauri.build.gradle.kts')
if (-not ($hasKotlin -and $hasBuildKts)) {
    Write-Output '== 补生成 Tauri Kotlin（android-studio-script）=='
    npx tauri android android-studio-script --target aarch64 --release 2>&1 | Select-Object -Last 6
}

# ---- WebView 缩放修复（RustWebView.kt 是生成文件，每次生成后都要重新注入）----
& pwsh -NoProfile -File (Join-Path $RepoRoot 'scripts\patch-android-webview.ps1')

# ---- tauri.settings.gradle：本机生成文件（gitignore 内，路径不入库）。
# 脱敏工具会把其中的用户目录替换为占位符导致 gradle 配置失败，构建前按本机
# cargo registry 实际位置重写。 ----
$templateDir = Get-ChildItem "$env:USERPROFILE\.cargo\registry\src\*\tauri-2.13.1\mobile\android" -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $templateDir) { throw "未找到 tauri android 模板目录（cargo registry）" }
$templatePath = $templateDir.FullName -replace '\\', '/'
@(
    "include ':tauri-android'"
    "project(':tauri-android').projectDir = new File('$templatePath')"
) | Set-Content (Join-Path $genDir 'tauri.settings.gradle') -Encoding ASCII
Write-Output "== tauri.settings.gradle -> $templatePath =="

# ---- ABI 表 ----
$abiInfo = @{
    aarch64 = @{ triple = 'aarch64-linux-android'; jni = 'arm64-v8a'; flavor = 'Arm64'; clang = 'aarch64-linux-android' }
    armv7   = @{ triple = 'armv7-linux-androideabi'; jni = 'armeabi-v7a'; flavor = 'Arm'; clang = 'armv7a-linux-androideabi' }
    x86_64  = @{ triple = 'x86_64-linux-android'; jni = 'x86_64'; flavor = 'X86_64'; clang = 'x86_64-linux-android' }
}
$variants = @{
    arm64     = @{ flavor = 'Arm64'; abis = @('aarch64'); abiList = '' }
    universal = @{ flavor = 'Universal'; abis = @('aarch64', 'armv7', 'x86_64'); abiList = 'arm64-v8a,armeabi-v7a,x86_64' }
}
$order = @('arm64', 'universal') | Where-Object { $Variant -eq 'all' -or $_ -eq $Variant }

$ndkBin = Join-Path $env:NDK_HOME 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$strip = Join-Path $ndkBin 'llvm-strip.exe'
$allNeededAbis = @()
foreach ($name in $order) { $allNeededAbis += $variants[$name].abis }
$allNeededAbis = $allNeededAbis | Select-Object -Unique

# ---- 交叉编译 release .so ----
if (-not $SkipRust) {
    foreach ($abiKey in $allNeededAbis) {
        $info = $abiInfo[$abiKey]
        $cc = Join-Path $ndkBin "$($info.clang)$AndroidApi-clang.cmd"
        $cxx = Join-Path $ndkBin "$($info.clang)$AndroidApi-clang++.cmd"
        if (-not (Test-Path $cc)) { throw "NDK 编译器缺失：$cc" }
        $targetEnv = $info.triple.ToUpper().Replace('-', '_')
        $under = $info.triple.Replace('-', '_')
        Set-Item -Path "env:CARGO_TARGET_${targetEnv}_LINKER" -Value $cc
        Set-Item -Path "env:CC_${info.triple}" -Value $cc
        Set-Item -Path "env:CC_${under}" -Value $cc
        Set-Item -Path "env:CXX_${info.triple}" -Value $cxx
        Set-Item -Path "env:CXX_${under}" -Value $cxx
        Set-Item -Path "env:AR_${under}" -Value (Join-Path $ndkBin 'llvm-ar.exe')

        Write-Output "== 交叉编译 xuyu-engine + 壳 ($abiKey) =="
        & cargo build --release --manifest-path (Join-Path $RepoRoot 'src-tauri\Cargo.toml') --target $info.triple 2>&1 | Select-Object -Last 4
        if ($LASTEXITCODE -ne 0) { throw "cargo build 失败（$($info.triple)）" }
        $so = Join-Path $CargoTarget "$($info.triple)\release\libxuyumob_lib.so"
        if (-not (Test-Path $so)) { throw "Rust 产物缺失：$so" }
        $jni = Join-Path $genDir "app\src\main\jniLibs\$($info.jni)"
        New-Item -ItemType Directory -Force -Path $jni | Out-Null
        # 先清掉 tauri 遗留的符号链接/同名文件（Copy-Item 遇到自引用 symlink 会报"不能覆盖自身"）
        $dst = Join-Path $jni 'libxuyumob_lib.so'
        if (Test-Path $dst) {
            $item = Get-Item $dst -Force
            if ($item.LinkType) { Remove-Item $dst -Force }
            elseif ($item.Length -eq 0) { Remove-Item $dst -Force }
        }
        Copy-Item $so $dst -Force
        if (Test-Path $strip) {
            & $strip --strip-unneeded (Join-Path $jni 'libxuyumob_lib.so') 2>&1 | Out-Null
        }
        $mb = [math]::Round((Get-Item (Join-Path $jni 'libxuyumob_lib.so')).Length / 1MB, 2)
        Write-Output "  -> jniLibs\$($info.jni)\libxuyumob_lib.so  $mb MB"
    }
}

# ---- Gradle 组装 + 校验 ----
$distDir = Join-Path $RepoRoot 'dist\android'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
# ---- 发布门禁（M6U-C）：签名证书指纹必须与台账一致（硬断言，防止换机/换证书静默漂移）----
# 台账：DN CN=Xuyu Mobile, OU=Xuyu, O=Xuyu, L=Hangzhou, ST=Zhejiang, C=CN
$expectedCertSha256 = '1316D13FAAC12A78B4F384714134A46ECC79F0BC32458BAD11B7F52AB36C6F98'

foreach ($name in $order) {
    $v = $variants[$name]
    Write-Output "== Gradle 组装 $($v.flavor) Release =="
    Push-Location $genDir
    try {
        # 签名配置走环境变量传入（-P 带盘符路径会被 PowerShell 拆断成任务名）
        $env:XUYU_KEYSTORE_PROPERTIES = (Resolve-Path -LiteralPath $ReleaseProps).Path
        $gradleArgs = @(
            "assemble$($v.flavor)Release",
            '-x', "rustBuild$($v.flavor)Release",
            '-x', 'rustBuildUniversalRelease',
            '-x', 'rustBuildArm64Release',
            '-x', 'rustBuildArmRelease',
            '-x', 'rustBuildX86_64Release',
            '--console=plain'
        )
        if ($v.abiList) { $gradleArgs += "-PabiList=$($v.abiList)" }
        # 完整输出落盘便于排障，控制台只看尾部
        $gradleLog = Join-Path $RepoRoot "tmp\gradle-$name.log"
        New-Item -ItemType Directory -Force -Path (Split-Path $gradleLog) | Out-Null
        & $gradle @gradleArgs 2>&1 | Tee-Object -FilePath $gradleLog | Select-Object -Last 12
        if ($LASTEXITCODE -ne 0) { throw "gradle 失败（$name），完整日志：$gradleLog" }
    } finally { Pop-Location }

    $apkDir = Join-Path $genDir "app\build\outputs\apk\$($v.flavor.ToLower())\release"
    $apk = Get-ChildItem $apkDir -Filter '*.apk' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $apk) { throw "未找到 APK 产物：$apkDir" }
    $outApk = Join-Path $distDir "xuyu-$versionName-$name-release.apk"
    Copy-Item $apk.FullName $outApk -Force

    Write-Output "-- 校验 $name --"
    Write-Output ("  APK: {0}  ({1} MB)" -f $outApk, [math]::Round((Get-Item $outApk).Length / 1MB, 2))
    $apksigner = Join-Path $buildTools 'apksigner.bat'
    $verifyOut = & $apksigner verify --verbose --print-certs $outApk 2>&1
    if ($LASTEXITCODE -ne 0) { throw "apksigner 校验失败（$name）`n$($verifyOut -join "`n")" }
    $verifyOut | Where-Object { $_ -match 'Verified using|Signer #1 certificate (DN|SHA-256)' } | ForEach-Object { "  $_" }

    # ---- 发布门禁（M6U-C）硬断言①：签名指纹与台账比对 ----
    $certLine = $verifyOut | Where-Object { $_ -match 'Signer #1 certificate SHA-256 digest:' } | Select-Object -First 1
    $actualSha256 = if ($certLine -match 'digest:\s*([0-9a-fA-F:]+)') { $Matches[1].Replace(':', '').ToUpperInvariant() } else { '' }
    if ($actualSha256 -ne $expectedCertSha256) {
        throw "签名证书指纹与台账不一致（$name）：实际 $actualSha256，台账 $expectedCertSha256"
    }
    Write-Output "  签名指纹: $actualSha256 ✓（与台账一致）"

    $aapt2 = Join-Path $buildTools 'aapt2.exe'
    $badging = & $aapt2 dump badging $outApk 2>&1
    $badging | Where-Object { $_ -match '^package:|^sdkVersion:|^targetSdkVersion:|^uses-permission:|^native-code:' } | ForEach-Object { "  $_" }
    if (-not ($badging -match "versionName='$versionName'")) { throw "APK versionName 与 version.json 不一致（$name）" }

    # ---- 发布门禁（M6U-C）硬断言②：versionCode 与 version.json 一致 ----
    $vcLine = $badging | Where-Object { $_ -match '^package:' } | Select-Object -First 1
    if ($vcLine -notmatch "versionCode='$versionCode'") { throw "APK versionCode 与 version.json 不一致（$name）：$vcLine" }
    Write-Output "  versionCode: $versionCode ✓"

    # ---- 发布门禁（M6U-C）硬断言③：native-code 与 variant 的 ABI 集匹配 ----
    $expectedAbis = ($variants[$name].abis | ForEach-Object { $abiInfo[$_].jni } | Sort-Object)
    $nativeLine = ($badging | Where-Object { $_ -match '^native-code:' } | Select-Object -First 1) ?? ''
    $actualAbis = ([regex]::Matches($nativeLine, "'([^']+)'") | ForEach-Object { $_.Groups[1].Value } | Sort-Object)
    if (($actualAbis -join ',') -ne ($expectedAbis -join ',')) {
        throw "APK ABI 与 variant 不匹配（$name）：实际 [$($actualAbis -join ',')]，期望 [$($expectedAbis -join ',')]"
    }
    Write-Output "  ABI 集: $($actualAbis -join ',') ✓（与 $name variant 匹配）"

    if (-not ($badging -match 'debuggable')) {
        # 非 debuggable 正常
    } else {
        throw "APK 带 debuggable 标记，不是正式发布包（$name）"
    }

    # ---- 发布门禁（M6U-C）硬断言④：16KB 页对齐（Google Play 上架要求；共享库 .so 必须对齐）----
    $zipalign = Join-Path $buildTools 'zipalign.exe'
    if (-not (Test-Path $zipalign)) { throw "zipalign 缺失：$zipalign（build-tools 需 ≥35 才支持 -P 16）" }
    & $zipalign -c -P 16 4 $outApk | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "APK 未通过 16KB 页对齐校验（zipalign -c -P 16 4）：$outApk" }
    Write-Output "  16KB 页对齐: zipalign -c -P 16 4 ✓"

    # ---- M3 审计〇.0：APK 内前端资源清单校验（白屏根因回归防线）----
    # ---- 发布门禁（M6U-C）硬断言⑤：前端产物单份进包去重 ----
    # 说明：assets/index.html + assets/assets/<hash>.js|css 是 vite 相对路径布局（单份），
    # 不是双份副本；此处断言哈希 bundle 唯一，若出现旧哈希残留副本直接失败。
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($outApk)
    try {
        $hasIndex = [bool]($zip.Entries | Where-Object { $_.FullName -eq 'assets/index.html' })
        $jsEntries = @($zip.Entries | Where-Object { $_.FullName -match '^assets/.*\.(js|css)$' })
        $jsCount = $jsEntries.Count
        $jsNames = $jsEntries | ForEach-Object { Split-Path $_.FullName -Leaf }
        $dupBundles = $jsNames | Group-Object { ($_ -replace '-[A-Za-z0-9_-]{8}\.', '.') } | Where-Object { $_.Count -gt 1 }
    } finally { $zip.Dispose() }
    if (-not $hasIndex -or $jsCount -lt 1) { throw "APK 缺前端资源（index.html=$hasIndex, js/css=$jsCount），正式包会白屏：$outApk" }
    if ($dupBundles) {
        throw "前端产物存在重复 bundle（旧哈希残留/双份进包）：$(($dupBundles | ForEach-Object { $_.Group -join ' & ' }) -join '；')"
    }
    Write-Output "  前端资源校验: assets/index.html ✓, js/css $jsCount 个（单份无重复 bundle）✓"

    # ---- 安装冒烟测试（有真机/模拟器连接时自动执行；无设备时跳过并提示）----
    $adb = Join-Path $platformTools 'adb.exe'
    $devices = (& $adb devices) -match '\tdevice$'
    if ($devices) {
        Write-Output "  == 安装冒烟（检测到设备）=="
        & $adb install -r $outApk | Select-Object -Last 1
        & $adb shell am force-stop app.xuyu.mobile
        & $adb shell am start -n app.xuyu.mobile/.MainActivity | Select-Object -Last 1
        Start-Sleep -Seconds 4
        $focus = & $adb shell dumpsys window 2>&1 | Select-String 'mCurrentFocus' | Select-Object -First 1
        Write-Output "  冒烟窗口焦点: $focus"
    } else {
        Write-Output "  [未实测] 无 adb 设备：安装冒烟（装上打开到四 Tab）需真机复核，步骤见 MOBILE-BASELINE"
    }
}
Write-Output '== DONE =='
# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# C 组审计：自研 Kotlin 插件由 Tauri 反射按类名/@Command 方法名调用，
# InvokeArg 字段由反射填充；R8 混淆/裁剪会让 release 包插件命令找不到。
# Tauri 生成的 proguard-tauri.pro 只保 Tauri 自身，这里保自研插件面。
-keep class app.xuyu.mobile.** { *; }
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault

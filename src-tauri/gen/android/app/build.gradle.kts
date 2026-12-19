import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// 正式签名：密钥与密码都在仓库外，通过 -PxuyuReleaseProps=<path> 或环境变量 XUYU_KEYSTORE_PROPERTIES 传入。
val releasePropsPath = (project.findProperty("xuyuReleaseProps") as String?)
    ?: System.getenv("XUYU_KEYSTORE_PROPERTIES")
val releaseProps = Properties().apply {
    if (!releasePropsPath.isNullOrBlank()) {
        val propsFile = file(releasePropsPath)
        if (propsFile.exists()) {
            propsFile.inputStream().use { load(it) }
        }
    }
}
val hasReleaseKeystore = !releaseProps.getProperty("storeFile").isNullOrBlank()

android {
    compileSdk = 37
    namespace = "app.xuyu.mobile"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "app.xuyu.mobile"
        minSdk = 29
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                val storePath = releaseProps.getProperty("storeFile")
                // 相对路径以 keystore.properties 所在目录为基准（密钥目录不入库、可整体搬移）；
                // 绝对路径原样使用。
                val propsDir = releasePropsPath?.let { file(it).parentFile }
                val storeAbs = propsDir?.resolve(storePath)
                storeFile = if (storeAbs != null && storeAbs.exists()) storeAbs else file(storePath)
                storePassword = releaseProps.getProperty("storePassword")
                keyAlias = releaseProps.getProperty("keyAlias")
                keyPassword = releaseProps.getProperty("keyPassword")
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
                jniLibs.useLegacyPackaging = true
            }
        }
        getByName("release") {
            isDebuggable = false
            isJniDebuggable = false
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
            if (hasReleaseKeystore) {
                signingConfig = signingConfigs.getByName("release")
            }
            packaging {
                // 压缩存储原生库，避免 APK 因页对齐膨胀（空壳 arm64 包体积门禁 ≤20MB）
                jniLibs.useLegacyPackaging = true
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    // M4 审计① P1：应用锁 BiometricPrompt（指纹 / 设备凭据）
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

// 正式包门禁：Release 打包任务缺少正式签名配置直接失败，绝不退化为 debug 签名。
tasks.matching { it.name.matches(Regex("^(assemble|bundle|package).*Release$")) }.configureEach {
    doFirst {
        if (!hasReleaseKeystore) {
            throw GradleException("Release 构建缺少正式签名配置：请通过 -PxuyuReleaseProps=<keystore.properties> 或环境变量 XUYU_KEYSTORE_PROPERTIES 提供（密钥文件不得入库）")
        }
    }
}

apply(from = file("tauri.build.gradle.kts"))
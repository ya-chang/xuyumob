use std::path::PathBuf;

fn main() {
    // 版本号单一事实来源：仓库根 version.json → 编译期环境变量
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let version_json = manifest_dir.join("..").join("version.json");
    println!("cargo:rerun-if-changed={}", version_json.display());
    if let Ok(raw) = std::fs::read_to_string(&version_json) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let code = v
                .get("versionCode")
                .and_then(|c| c.as_u64())
                .unwrap_or(1_000_000);
            println!("cargo:rustc-env=XUYU_VERSION_CODE={code}");
        }
    } else {
        println!("cargo:rustc-env=XUYU_VERSION_CODE=1000000");
    }

    tauri_build::build()
}
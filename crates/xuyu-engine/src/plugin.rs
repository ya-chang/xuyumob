//! 插件包（.xuyu-plugin）解析、校验与安装（M3 P11）。
//!
//! 包格式：zip；仅允许 主题 / 提示词 / 表情 三类（S2/P11 + S3 插件包规范）。
//! 校验与桌面版同口径：manifest 必填字段、zip-slip 路径穿越防护、条目数/单文件/总包
//! 大小上限、类型白名单（主题包只有样式变量白名单、无脚本无网络权限）。
//! zip 解析为最小实现（仅 stored/deflate，手写中央目录读取，避免引入新依赖）。

use std::io::Read;
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use flate2::read::DeflateDecoder;
use serde::{Deserialize, Serialize};

use crate::error::EngineError;

type DbError = EngineError;

const MAX_PACKAGE_BYTES: usize = 50 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_ENTRIES: usize = 512;
/// M5 修复轮 P1-23：zip 炸弹防护——解压总量上限（单文件 10MB×条目数可堆到 GB 级）。
const MAX_TOTAL_UNCOMPRESSED: usize = 200 * 1024 * 1024;

/// zip 读取限额（插件包严、备份/桌面包宽：messages.json 单文件可远超 10MB，
/// 动态图片可远超 512 张——旧实现备份共用插件限额，大备份导出后无法导入）。
#[derive(Debug, Clone, Copy)]
pub struct ZipLimits {
    pub max_entries: usize,
    pub max_single_file: usize,
    pub max_total_uncompressed: usize,
    /// 高压缩比炸弹启发式（仅插件包；备份 JSON 高压缩比属正常）。
    pub ratio_guard: bool,
}

pub const PLUGIN_ZIP_LIMITS: ZipLimits = ZipLimits {
    max_entries: MAX_ENTRIES,
    max_single_file: MAX_SINGLE_FILE_BYTES,
    max_total_uncompressed: MAX_TOTAL_UNCOMPRESSED,
    ratio_guard: true,
};

/// 备份/单朋友包/桌面包限额：仍封顶防炸弹，但容纳真实大数据量。
pub const BACKUP_ZIP_LIMITS: ZipLimits = ZipLimits {
    max_entries: 100_000,
    max_single_file: 512 * 1024 * 1024,
    max_total_uncompressed: 1024 * 1024 * 1024,
    ratio_guard: false,
};

/// 主题包样式变量白名单（桌面五段）：只允许这五段设计变量，且不允许脚本/网络/外链。
const THEME_VAR_PREFIXES: [&str; 5] = ["--color-", "--radius-", "--shadow-", "--font-", "--space-"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    /// theme | prompt | emoji
    pub kind: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    /// 展示用权限说明（详情页先看权限再装）。
    #[serde(default)]
    pub permissions: Vec<String>,
    /// 提示词包生效范围："global" 或 "friend:<friendId>"（防人设串联）。
    #[serde(default)]
    pub scope: String,
    /// M9⑫：声明式 UI 扩展位条目（PluginSlot 注入消费者消费；无脚本，动作白名单）。
    #[serde(default)]
    pub ui: Vec<PluginUiEntry>,
    /// M9⑫：完整性签名 = 除 manifest.json 外全部条目的 SHA-256；空 = 未签名（隔离运行）。
    #[serde(default)]
    pub signature: String,
}

/// M9⑫：插件声明式 UI 条目（纯数据；动作仅为白名单动词，绝不执行脚本/联网）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUiEntry {
    /// 挂点 id（定版 12 个之一）
    pub slot: String,
    /// 按钮文字（纯文本，1-20 字）
    pub label: String,
    /// 图标名（1-24 位 [a-z0-9-]，由前端 Icon 白名单解析，未知则不渲染图标）
    #[serde(default)]
    pub icon: String,
    /// 动作动词："open:<route>"（路由白名单）或 "prompt:<文本>"（插入输入框，仅聊天挂点）
    #[serde(default)]
    pub action: String,
}

fn err(msg: impl Into<String>) -> DbError {
    DbError::InvalidInput(msg.into())
}

/// 最小 zip 读取（插件包限额）：返回（文件名, 解压内容）列表。仅支持 stored(0)/deflate(8)。
pub fn read_zip_entries(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, DbError> {
    read_zip_entries_with_limits(bytes, &PLUGIN_ZIP_LIMITS)
}

/// 最小 zip 读取（可指定限额，备份/桌面包走 BACKUP_ZIP_LIMITS）。
/// 中央目录字段全部做边界检查：恶意 zip 的 name_len/偏移不得触发切片 panic；
/// deflate 解压用 take 封顶，声明大小造假也不能在校验前耗尽内存；
/// 重名条目整包拒绝（manifest/表文件同名双份会让校验与落盘读到不同内容）。
pub fn read_zip_entries_with_limits(
    bytes: &[u8],
    limits: &ZipLimits,
) -> Result<Vec<(String, Vec<u8>)>, DbError> {
    // 定位 EOCD（0x06054b50）：从尾部回扫最多 64KB+22。
    let n = bytes.len();
    if n < 22 {
        return Err(err("插件包不是合法 zip（过短）"));
    }
    let scan_from = n.saturating_sub(66_560);
    let mut eocd = None;
    let mut i = n - 22;
    loop {
        if &bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd = Some(i);
            break;
        }
        if i == scan_from {
            break;
        }
        i -= 1;
    }
    let eocd = eocd.ok_or_else(|| err("插件包不是合法 zip（缺中央目录尾）"))?;
    let total_entries = u16::from_le_bytes([bytes[eocd + 10], bytes[eocd + 11]]) as usize;
    let cd_offset = u32::from_le_bytes([bytes[eocd + 16], bytes[eocd + 17], bytes[eocd + 18], bytes[eocd + 19]]) as usize;
    if total_entries > limits.max_entries {
        return Err(err(format!("zip 条目数超上限（{}）", limits.max_entries)));
    }
    if cd_offset > n {
        return Err(err("插件包中央目录损坏（偏移越界）"));
    }

    let mut out: Vec<(String, Vec<u8>)> = Vec::with_capacity(total_entries);
    let mut total_uncompressed: usize = 0;
    let mut p = cd_offset;
    for _ in 0..total_entries {
        if p + 46 > n || &bytes[p..p + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(err("插件包中央目录损坏"));
        }
        let method = u16::from_le_bytes([bytes[p + 10], bytes[p + 11]]);
        let csize = u32::from_le_bytes([bytes[p + 20], bytes[p + 21], bytes[p + 22], bytes[p + 23]]) as usize;
        let usize_ = u32::from_le_bytes([bytes[p + 24], bytes[p + 25], bytes[p + 26], bytes[p + 27]]) as usize;
        let name_len = u16::from_le_bytes([bytes[p + 28], bytes[p + 29]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[p + 30], bytes[p + 31]]) as usize;
        let comment_len = u16::from_le_bytes([bytes[p + 32], bytes[p + 33]]) as usize;
        let local_off = u32::from_le_bytes([bytes[p + 42], bytes[p + 43], bytes[p + 44], bytes[p + 45]]) as usize;
        let name_end = p
            .checked_add(46 + name_len)
            .filter(|e| *e <= n)
            .ok_or_else(|| err("插件包中央目录损坏（文件名越界）"))?;
        let name_bytes = &bytes[p + 46..name_end];
        let name = String::from_utf8_lossy(name_bytes).to_string();
        if out.iter().any(|(existing, _)| existing == &name) {
            return Err(err(format!("zip 含重名条目：{name}")));
        }

        if usize_ > limits.max_single_file {
            return Err(err(format!("zip 内文件过大：{name}")));
        }
        // M5 修复轮 P1-23：zip 炸弹防护——高压缩比（>100x）且体量大的条目直接拒绝，
        // 防止小包解出超大文件耗尽内存；解压总量另有限额（见解压后累计）。
        if limits.ratio_guard && usize_ > 1024 * 1024 && csize > 0 && usize_ / csize.max(1) > 100 {
            return Err(err(format!("插件包疑似压缩炸弹：{name}")));
        }
        // 只收集文件（目录名以 / 结尾）；解压内容在 local header 之后。
        if !name.ends_with('/') {
            let lp = local_off;
            if lp + 30 > n || &bytes[lp..lp + 4] != [0x50, 0x4b, 0x03, 0x04] {
                return Err(err(format!("插件包文件头损坏：{name}")));
            }
            let l_name_len = u16::from_le_bytes([bytes[lp + 26], bytes[lp + 27]]) as usize;
            let l_extra_len = u16::from_le_bytes([bytes[lp + 28], bytes[lp + 29]]) as usize;
            let data_start = lp
                .checked_add(30 + l_name_len + l_extra_len)
                .ok_or_else(|| err(format!("插件包数据越界：{name}")))?;
            let data_end = data_start
                .checked_add(csize)
                .filter(|e| *e <= n)
                .ok_or_else(|| err(format!("插件包数据越界：{name}")))?;
            let raw = &bytes[data_start..data_end];
            let data = match method {
                0 => raw.to_vec(),
                8 => {
                    // take 封顶：声明 usize_ 可造假，解压过程本身不得先把内存吃满再校验。
                    let mut buf = Vec::with_capacity(usize_.min(1 << 20));
                    DeflateDecoder::new(raw)
                        .take(limits.max_single_file as u64 + 1)
                        .read_to_end(&mut buf)
                        .map_err(|_| err(format!("插件包解压失败：{name}")))?;
                    buf
                }
                _ => return Err(err(format!("插件包使用不支持的压缩方式：{name}"))),
            };
            if data.len() > limits.max_single_file {
                return Err(err(format!("zip 解压后文件过大：{name}")));
            }
            if data.len() != usize_ {
                return Err(err(format!("zip 条目大小与声明不符：{name}")));
            }
            total_uncompressed += data.len();
            // M5 修复轮 P1-23：解压总量限额——多条目各 10MB 可堆到 GB 级（zip 炸弹）。
            if total_uncompressed > limits.max_total_uncompressed {
                return Err(err("zip 解压总量超上限（疑似压缩炸弹）"));
            }
            out.push((name, data));
        }
        p = p
            .checked_add(46 + name_len + extra_len + comment_len)
            .filter(|e| *e <= n)
            .ok_or_else(|| err("插件包中央目录损坏（条目越界）"))?;
    }
    Ok(out)
}

/// zip-slip 与路径规范校验：拒绝绝对路径、`..` 穿越、盘符与反斜杠写法。
fn check_entry_name(name: &str) -> Result<(), DbError> {
    if name.is_empty()
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.contains("..")
        || name.contains('\\')
        || name.contains(':')
    {
        return Err(err(format!("插件包含非法路径：{name}")));
    }
    for comp in Path::new(name).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(err(format!("插件包含非法路径：{name}")));
        }
    }
    Ok(())
}

/// M4 审计③：插件 id 统一白名单校验（install_root.join(id) 防路径穿越）。
fn check_plugin_id(id: &str) -> Result<(), DbError> {
    if id.is_empty()
        || id.len() > 64
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(err("插件 id 须为 1-64 位字母/数字/-/_（防路径穿越）"));
    }
    Ok(())
}

/// 主题包变量白名单校验：变量名必须落在五段前缀内；值禁止脚本/外链/规则注入。
fn check_theme_variables(json_text: &str) -> Result<serde_json::Value, DbError> {
    let value: serde_json::Value =
        serde_json::from_str(json_text).map_err(|_| err("主题包 variables.json 不是合法 JSON"))?;
    let obj = value.as_object().ok_or_else(|| err("主题包 variables.json 必须是对象"))?;
    for (k, v) in obj {
        if !THEME_VAR_PREFIXES.iter().any(|p| k.starts_with(p)) {
            return Err(err(format!("主题包含越权变量：{k}（只允许五段设计变量）")));
        }
        let s = v.as_str().ok_or_else(|| err(format!("主题变量 {k} 的值必须是字符串")))?;
        let lower = s.to_ascii_lowercase();
        if s.len() > 200
            || lower.contains("url(")
            || lower.contains("@import")
            || lower.contains("expression")
            || s.contains([';', '<', '>', '{', '}', '\\'])
        {
            return Err(err(format!("主题变量 {k} 的值不安全")));
        }
    }
    Ok(value)
}

/// 插件生效范围格式：""（未声明=全局）/ "global" / "friend:<friendId>"（id 非空）。
pub fn valid_plugin_scope(scope: &str) -> bool {
    scope.is_empty()
        || scope == "global"
        || scope
            .strip_prefix("friend:")
            .map(|id| !id.trim().is_empty() && id.len() <= 128 && !id.contains(char::is_whitespace))
            .unwrap_or(false)
}

/// 插件对某朋友是否生效：用户在详情里切换的范围存 settings `plugin.scope.<id>`
/// （随备份往返），覆盖 manifest.scope——此前只有前端 UI 挂点认覆盖，
/// 后端提示词包自动注入仍按 manifest，用户改成「仅某朋友」后其他朋友仍被注入。
/// 覆盖值非法（导入包篡改等）时 fail-closed：不生效，绝不回落全局放大范围。
pub fn plugin_scope_allows(
    conn: &rusqlite::Connection,
    plugin_id: &str,
    manifest_scope: &str,
    friend_id: &str,
) -> bool {
    let override_scope = crate::db::ops::get_setting(conn, &format!("plugin.scope.{plugin_id}"))
        .ok()
        .flatten();
    let scope = match override_scope.as_deref() {
        Some(s) if valid_plugin_scope(s) && !s.is_empty() => s,
        Some(_) => return false,
        None => manifest_scope,
    };
    scope.is_empty() || scope == "global" || scope == format!("friend:{friend_id}")
}

/// M9⑫：定版 12 个插件挂点 id（06-定版Demo 权威）。
const PLUGIN_UI_SLOTS: [&str; 12] = [
    "chat.attach",
    "chat.emoji",
    "message.actions",
    "chat.settings",
    "friend.detail",
    "moments.compose",
    "mine.entries",
    "settings.plugins",
    "tabbar.slot",
    "topbar.slot",
    "market.theme-packs",
    "market.prompt-packs",
];

/// M9⑫：open: 动作的路由白名单（只允许打开既有页面，不能拼任意路径）。
const PLUGIN_UI_ROUTES: [&str; 8] = [
    "/moments",
    "/me",
    "/settings",
    "/plugins",
    "/backup",
    "/about",
    "/tokenspec",
    "/market",
];

/// M9⑫：声明式 UI 条目校验（安装前审核的一部分）：挂点/文字/图标/动作白名单，
/// 拒绝脚本与任意指令。失败整包拒装。
fn check_ui_entries(manifest: &PluginManifest) -> Result<(), DbError> {
    if manifest.ui.len() > 24 {
        return Err(err("插件 UI 条目超过 24 个"));
    }
    for e in &manifest.ui {
        if !PLUGIN_UI_SLOTS.contains(&e.slot.as_str()) {
            return Err(err(format!("插件 UI 挂点不在定版 12 个内：{}", e.slot)));
        }
        let lchars = e.label.chars().count();
        if lchars == 0 || lchars > 20
            || e.label.chars().any(|c| "<>&\"\x60".contains(c))
        {
            return Err(err("插件 UI 文字须为 1-20 字纯文本"));
        }
        if !e.icon.is_empty()
            && (e.icon.len() > 24
                || !e.icon.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
        {
            return Err(err("插件 UI 图标名不合法"));
        }
        if e.action.starts_with("open:") {
            let route = &e.action[5..];
            if !PLUGIN_UI_ROUTES.contains(&route) {
                return Err(err(format!("插件 UI 路由不在白名单：{route}")));
            }
        } else if e.action.starts_with("prompt:") {
            let text = &e.action[7..];
            let chat_slot = e.slot.starts_with("chat.");
            if !chat_slot {
                return Err(err("prompt: 动作只允许出现在聊天挂点"));
            }
            if text.is_empty() || text.chars().count() > 40 || text.chars().any(|c| matches!(c, '<' | '>' | '{' | '}')) {
                return Err(err("prompt: 动作文本须为 1-40 字纯文本"));
            }
        } else {
            return Err(err("插件 UI 动作只允许 open: / prompt: 两种动词"));
        }
    }
    Ok(())
}

/// M9⑫：包完整性签名 = SHA-256(按名字排序的「名字 + 0 + 内容」拼接，不含 manifest.json)。
pub fn package_signature(entries: &[(String, Vec<u8>)]) -> String {
    let mut items: Vec<&(String, Vec<u8>)> = entries
        .iter()
        .filter(|(n, _)| n != "manifest.json")
        .collect();
    items.sort_by(|a, b| a.0.cmp(&b.0));
    // 流式哈希：旧实现先把全部条目拼成一份大 buf 再哈希，内存翻倍。
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    for (name, data) in items {
        hasher.update(name.as_bytes());
        hasher.update([0u8]);
        hasher.update(data);
        hasher.update([0u8]);
    }
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// M9⑫：安装时签名是否有效（空签名 = 未签名包，不拒装但隔离运行）。
pub fn verify_signature(manifest: &PluginManifest, entries: &[(String, Vec<u8>)]) -> bool {
    !manifest.signature.is_empty() && manifest.signature == package_signature(entries)
}

/// M9⑫：从落盘目录重算签名（list 时校验，防安装后篡改）。
fn disk_signature(install_root: &Path, id: &str) -> Option<String> {
    let dir = install_root.join(id);
    if !dir.is_dir() {
        return None;
    }
    let mut files = Vec::new();
    collect_files_recursive(&dir, 3, &mut files);
    let mut items: Vec<(String, Vec<u8>)> = Vec::new();
    for f in files {
        let rel = f.strip_prefix(&dir).ok()?.to_string_lossy().replace('\\', "/");
        if rel == "manifest.json" {
            continue;
        }
        let data = std::fs::read(&f).ok()?;
        items.push((rel, data));
    }
    Some(package_signature(&items))
}

/// 解析 + 全量校验。返回 manifest、条目（含 manifest.json 本身）。
pub fn validate_package(bytes: &[u8]) -> Result<(PluginManifest, Vec<(String, Vec<u8>)>), DbError> {
    if bytes.len() > MAX_PACKAGE_BYTES {
        return Err(err("插件包超过 50MB 上限"));
    }
    let entries = read_zip_entries(bytes)?;
    let mut total: usize = 0;
    for (name, data) in &entries {
        check_entry_name(name)?;
        total += data.len();
        if total > MAX_PACKAGE_BYTES {
            return Err(err("插件包解压后总大小超上限（50MB）"));
        }
    }
    let manifest_raw = entries
        .iter()
        .find(|(n, _)| n == "manifest.json")
        .map(|(_, d)| d.clone())
        .ok_or_else(|| err("插件包缺少 manifest.json"))?;
    let manifest: PluginManifest =
        serde_json::from_slice(&manifest_raw).map_err(|_| err("manifest.json 格式错误"))?;
    check_plugin_id(&manifest.id)?;
    if manifest.name.is_empty() || manifest.version.is_empty() {
        return Err(err("manifest 缺少 name / version"));
    }
    if manifest.name.chars().count() > 80
        || manifest.version.len() > 32
        || manifest.author.chars().count() > 80
        || manifest.description.chars().count() > 500
        || manifest.permissions.len() > 20
        || manifest.permissions.iter().any(|p| p.chars().count() > 100)
    {
        return Err(err("manifest 字段超出长度上限"));
    }
    if !valid_plugin_scope(&manifest.scope) {
        return Err(err("插件 scope 须为 global 或 friend:<friendId>"));
    }
    match manifest.kind.as_str() {
        "theme" => {
            let vars = entries
                .iter()
                .find(|(n, _)| n == "variables.json")
                .map(|(_, d)| d.clone())
                .ok_or_else(|| err("主题包缺少 variables.json"))?;
            check_theme_variables(&String::from_utf8_lossy(&vars))?;
            for (name, _) in &entries {
                let lower = name.to_ascii_lowercase();
                let ok = name == "manifest.json"
                    || name == "variables.json"
                    || lower.ends_with(".png")
                    || lower.ends_with(".jpg")
                    || lower.ends_with(".jpeg")
                    || lower.ends_with(".webp");
                if !ok {
                    return Err(err(format!("主题包不允许携带文件：{name}（无脚本/网络权限）")));
                }
            }
        }
        "prompt" => {
            let scope_ok = manifest.scope == "global"
                || manifest
                    .scope
                    .strip_prefix("friend:")
                    .map(|id| !id.trim().is_empty())
                    .unwrap_or(false);
            if !scope_ok {
                return Err(err("提示词包 scope 须为 global 或 friend:<friendId>"));
            }
            for (name, _) in &entries {
                let lower = name.to_ascii_lowercase();
                let ok = name == "manifest.json" || lower.ends_with(".txt") || lower.ends_with(".md");
                if !ok {
                    return Err(err(format!("提示词包只允许文本文件：{name}")));
                }
            }
        }
        "emoji" => {
            for (name, _) in &entries {
                let lower = name.to_ascii_lowercase();
                let ok = name == "manifest.json"
                    || lower.ends_with(".png")
                    || lower.ends_with(".jpg")
                    || lower.ends_with(".jpeg")
                    || lower.ends_with(".webp")
                    || lower.ends_with(".gif");
                if !ok {
                    return Err(err(format!("表情包只允许图片：{name}")));
                }
            }
        }
        other => return Err(err(format!("不支持的插件类型：{other}（只允许主题/提示词/表情）"))),
    }
    // M9⑫：声明式 UI 扩展位白名单审核（挂点/文字/图标/动作动词），失败整包拒装。
    check_ui_entries(&manifest)?;
    Ok((manifest, entries))
}

/// 解压落盘（install_root/<id>/）+ 写 plugins 表。
/// M4 审计③：临时目录解压 → 校验后原子替换旧版；DB 事务失败整体回滚（文件恢复旧版）。
pub fn install(
    conn: &rusqlite::Connection,
    install_root: &Path,
    bytes: &[u8],
) -> Result<PluginManifest, DbError> {
    let (manifest, entries) = validate_package(bytes)?;
    check_plugin_id(&manifest.id)?;
    let dest = install_root.join(&manifest.id);
    let tmp = install_root.join(format!(".tmp-{}", manifest.id));
    let bak = install_root.join(format!(".bak-{}", manifest.id));
    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_dir_all(&bak);

    // 1) 全部解压到临时目录（校验通过后才可能触达正式目录）
    std::fs::create_dir_all(&tmp).map_err(|e| err(format!("创建临时安装目录失败：{e}")))?;
    for (name, data) in &entries {
        let path = safe_join(&tmp, name)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| err(format!("创建子目录失败：{e}")))?;
        }
        std::fs::write(&path, data).map_err(|e| err(format!("写入插件文件失败：{e}")))?;
    }

    // 2) 原子替换：旧版改名 .bak，临时目录改名正式；失败恢复旧版
    if dest.exists() {
        std::fs::rename(&dest, &bak).map_err(|e| err(format!("旧版本暂存失败：{e}")))?;
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        if bak.exists() {
            let _ = std::fs::rename(&bak, &dest);
        }
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(err(format!("安装目录替换失败：{e}")));
    }

    // 3) DB 事务写入；失败回滚文件（恢复旧版）
    let now = crate::time::now_ms();
    let rollback_files = || {
        let _ = std::fs::remove_dir_all(&dest);
        if bak.exists() {
            let _ = std::fs::rename(&bak, &dest);
        }
    };
    conn.execute("BEGIN IMMEDIATE", [])?;
    let upsert = conn.execute(
        "INSERT INTO plugins (id, plugin_id, name, version, kind, enabled, install_path, manifest, installed_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, ?8)
         ON CONFLICT(id) DO UPDATE SET name=?3, version=?4, kind=?5, install_path=?6,
           manifest=?7, updated_at=?8, deleted_at=NULL",
        rusqlite::params![
            manifest.id,
            manifest.id,
            manifest.name,
            manifest.version,
            manifest.kind,
            dest.to_string_lossy(),
            serde_json::to_string(&manifest).map_err(|e| err(format!("manifest 序列化失败：{e}")))?,
            now,
        ],
    );
    match upsert {
        Ok(_) => {
            conn.execute("COMMIT", [])?;
            let _ = std::fs::remove_dir_all(&bak);
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            rollback_files();
            return Err(err(format!("插件登记失败，已回滚：{e}")));
        }
    }
    Ok(manifest)
}

fn safe_join(base: &Path, name: &str) -> Result<PathBuf, DbError> {
    check_entry_name(name)?;
    Ok(base.join(name))
}

pub fn uninstall(conn: &rusqlite::Connection, install_root: &Path, id: &str) -> Result<(), DbError> {
    check_plugin_id(id)?;
    // 先删登记再删文件：旧序文件先删、DB 失败时插件仍在列表但资产已没（假安装）。
    let n = conn.execute("DELETE FROM plugins WHERE id = ?1", rusqlite::params![id])?;
    if n == 0 {
        return Err(err("插件不存在或已卸载"));
    }
    // 范围/底栏覆盖随插件一并清，防重装同 id 时旧范围幽灵复活。
    let _ = conn.execute(
        "DELETE FROM settings WHERE key IN (?1, ?2)",
        rusqlite::params![format!("plugin.scope.{id}"), format!("plugin.tabbar.{id}")],
    );
    let dest = install_root.join(id);
    if dest.exists() {
        std::fs::remove_dir_all(&dest)
            .map_err(|e| err(format!("插件已卸载登记，但目录删除失败（可手动清理）：{e}")))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPlugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub kind: String,
    pub enabled: bool,
    pub manifest: PluginManifest,
    /// M9⑫：签名有效（manifest.signature 非空且与落盘内容一致）。未签名 = false，隔离运行。
    pub verified: bool,
}

pub fn list_installed(
    conn: &rusqlite::Connection,
    install_root: &Path,
) -> Result<Vec<InstalledPlugin>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, version, kind, enabled, manifest, install_path FROM plugins WHERE deleted_at IS NULL ORDER BY installed_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, version, kind, enabled, manifest_raw, _install_path) = row?;
        let manifest: PluginManifest =
            serde_json::from_str(&manifest_raw).unwrap_or(PluginManifest {
                id: id.clone(),
                name: name.clone(),
                version: version.clone(),
                kind: kind.clone(),
                author: String::new(),
                description: String::new(),
                permissions: Vec::new(),
                scope: String::new(),
                ui: Vec::new(),
                signature: String::new(),
            });
        // M9⑫：每次列出都按落盘内容重算签名（防安装后篡改）；未签名/不一致 = 隔离运行。
        let verified = !manifest.signature.is_empty()
            && disk_signature(install_root, &id).as_deref() == Some(manifest.signature.as_str());
        out.push(InstalledPlugin {
            id,
            name,
            version,
            kind,
            enabled: enabled != 0,
            manifest,
            verified,
        });
    }
    Ok(out)
}

pub fn set_enabled(conn: &rusqlite::Connection, id: &str, enabled: bool) -> Result<(), DbError> {
    check_plugin_id(id)?;
    let n = conn.execute(
        "UPDATE plugins SET enabled = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL",
        rusqlite::params![id, enabled as i64, crate::time::now_ms()],
    )?;
    if n == 0 {
        return Err(err("插件不存在"));
    }
    Ok(())
}

/// M5 修复轮 P1-33：递归收集插件目录文件（嵌套子目录可读；深度≤3、条目≤2000 防爆）。
fn collect_files_recursive(dir: &Path, depth: u32, out: &mut Vec<std::path::PathBuf>) {
    if depth == 0 || out.len() >= 2000 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd
        .filter_map(|e| e.ok())
        // 不跟随符号链接：插件目录内链接指向目录外时，签名/表情读取不得越界读文件。
        .filter(|e| e.file_type().map(|t| !t.is_symlink()).unwrap_or(false))
        .map(|e| e.path())
        .collect();
    entries.sort();
    for p in entries {
        if p.is_file() {
            if out.len() < 2000 {
                out.push(p);
            }
        } else if p.is_dir() {
            collect_files_recursive(&p, depth - 1, out);
        }
    }
}

/// 封顶读文件：先看 metadata 再读，篡改/导入的大文件不整份进内存。
fn read_file_capped(path: &Path, max: u64) -> Result<Vec<u8>, DbError> {
    let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if len > max {
        return Err(err(format!("插件文件过大：{}", path.display())));
    }
    let mut buf = Vec::with_capacity(len as usize);
    std::fs::File::open(path)
        .and_then(|f| f.take(max + 1).read_to_end(&mut buf))
        .map_err(|e| err(format!("读取插件文件失败：{e}")))?;
    if buf.len() as u64 > max {
        return Err(err(format!("插件文件过大：{}", path.display())));
    }
    Ok(buf)
}

/// 表情包图片水合为 data URL（P05 表情面板真实可用）。
pub fn emoji_images(install_root: &Path, id: &str) -> Result<Vec<(String, String)>, DbError> {
    check_plugin_id(id)?;
    let dir = install_root.join(id);
    let mut out = Vec::new();
    let mut total_bytes = 0usize;
    let mut files: Vec<_> = Vec::new();
    collect_files_recursive(&dir, 3, &mut files);
    files.sort();
    for path in files {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        let mime = if lower.ends_with(".png") {
            "image/png"
        } else if lower.ends_with(".gif") {
            "image/gif"
        } else if lower.ends_with(".webp") {
            "image/webp"
        } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
            "image/jpeg"
        } else {
            continue;
        };
        // 单张 10MB、总量 32MB、最多 512 张：旧实现全量 base64 回前端无总量封顶。
        if out.len() >= 512 {
            break;
        }
        let Ok(data) = read_file_capped(&path, MAX_SINGLE_FILE_BYTES as u64) else {
            continue;
        };
        total_bytes += data.len();
        if total_bytes > 32 * 1024 * 1024 {
            break;
        }
        let name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        out.push((
            name,
            format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&data)),
        ));
    }
    Ok(out)
}

/// 提示词包条目文本（*.txt/*.md 拼接；文件名作标题；M5 修复轮 P1-33 嵌套目录可读）。
pub fn prompt_entries(install_root: &Path, id: &str) -> Result<Vec<(String, String)>, DbError> {
    check_plugin_id(id)?;
    let dir = install_root.join(id);
    let mut out = Vec::new();
    let mut total_bytes = 0usize;
    let mut files: Vec<_> = Vec::new();
    collect_files_recursive(&dir, 3, &mut files);
    files.sort();
    for path in files {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        if !(lower.ends_with(".txt") || lower.ends_with(".md")) {
            continue;
        }
        // 提示词总量 4MB 封顶：注入文本无上限会直接爆上下文与 Token。
        let data = read_file_capped(&path, MAX_SINGLE_FILE_BYTES as u64)?;
        total_bytes += data.len();
        if total_bytes > 4 * 1024 * 1024 {
            return Err(err("提示词包文本总量超上限（4MB）"));
        }
        let text = String::from_utf8_lossy(&data).to_string();
        let name = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        out.push((name, text));
    }
    Ok(out)
}

/// 主题包变量（variables.json 原样返回；已通过白名单校验）。
pub fn theme_variables(install_root: &Path, id: &str) -> Result<serde_json::Value, DbError> {
    check_plugin_id(id)?;
    let path = install_root.join(id).join("variables.json");
    let data = read_file_capped(&path, 1024 * 1024)?;
    check_theme_variables(&String::from_utf8_lossy(&data))
}

/// M4 审计③：registry 条目 schema 校验（字段/类型/https/哈希格式），不合法视同该源失败。
fn check_registry_items(items: &serde_json::Value) -> Result<(), DbError> {
    let arr = items.as_array().ok_or_else(|| err("市场数据须为 JSON 数组"))?;
    if arr.len() > 500 {
        return Err(err("市场条目数超上限（500）"));
    }
    for (i, item) in arr.iter().enumerate() {
        let o = item
            .as_object()
            .ok_or_else(|| err(format!("市场条目 #{i} 不是对象")))?;
        let need = |k: &str| -> Result<String, DbError> {
            o.get(k)
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .ok_or_else(|| err(format!("市场条目 #{i} 缺少字段 {k}")))
        };
        let id = need("id")?;
        check_plugin_id(&id)?;
        need("name")?;
        let version = need("version")?;
        if version.len() > 32 {
            return Err(err(format!("市场条目 #{i} version 过长")));
        }
        match need("kind")?.as_str() {
            "theme" | "prompt" | "emoji" => {}
            other => return Err(err(format!("市场条目 #{i} kind 非法：{other}"))),
        }
        let url = need("downloadUrl")?;
        if !url.starts_with("https://") {
            return Err(err(format!("市场条目 #{i} 下载地址必须为 https")));
        }
        let sha = need("sha256")?;
        if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(err(format!("市场条目 #{i} sha256 格式非法")));
        }
    }
    Ok(())
}

/// registry 三源降级（M3 P11）：仅允许 https，按序请求，首个 200 且 JSON 合法者胜出。
pub async fn fetch_registry(urls: &[String]) -> Result<(String, serde_json::Value), DbError> {
    let mut last_err = "无可用市场源".to_string();
    for url in urls.iter().take(3) {
        if !url.starts_with("https://") {
            last_err = format!("{url}: 市场源必须为 https");
            continue;
        }
        // M5 修复轮 P1-29：重定向仅同 host https（防 302 绕过源校验）+ 清单 2MB 限流。
        let client = crate::providers::http_client(
            std::time::Duration::from_secs(8),
            Some(crate::providers::same_host_redirect_policy(url)),
        )
        .map_err(|e| err(format!("网络初始化失败: {e}")))?;
        match client.get(url).send().await {
            Ok(resp) if resp.status().is_success() => {
                // 流式封顶读：无 Content-Length 的 chunked 响应旧实现整份进内存后才校验。
                let body = match crate::providers::read_body_capped(resp, 2 * 1024 * 1024).await {
                    Ok(b) => b,
                    Err(e) => {
                        last_err = format!("{url}: {e}");
                        continue;
                    }
                };
                match serde_json::from_slice::<serde_json::Value>(&body) {
                    Ok(items) => match check_registry_items(&items) {
                        Ok(()) => return Ok((url.clone(), items)),
                        Err(e) => last_err = format!("{url}: 市场数据校验失败 {e}"),
                    },
                    Err(e) => last_err = format!("{url}: 市场数据解析失败 {e}"),
                }
            }
            Ok(resp) => last_err = format!("{url}: HTTP {}", resp.status()),
            Err(e) => last_err = format!("{url}: {e}"),
        }
    }
    Err(err(last_err))
}

/// 市场下载 + SHA-256 校验：不一致立即拒绝（不落盘、不安装）。
pub async fn download_verified(url: &str, expect_sha256: &str) -> Result<Vec<u8>, DbError> {
    if !url.starts_with("https://") {
        return Err(err("下载源必须为 https"));
    }
    if expect_sha256.len() != 64 || !expect_sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(err("期望 sha256 必须是 64 位十六进制"));
    }
    // M5 修复轮 P1-29：重定向仅同 host https + 下载体积上限。
    // 上限与安装校验同口径 50MB：更大的包下载完也装不了，不白耗流量与内存。
    const MAX_PLUGIN_ZIP_BYTES: u64 = MAX_PACKAGE_BYTES as u64;
    let client = crate::providers::http_client(
        std::time::Duration::from_secs(120),
        Some(crate::providers::same_host_redirect_policy(url)),
    )
    .map_err(|e| err(format!("网络初始化失败: {e}")))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| err(format!("下载失败: {e}")))?
        .error_for_status()
        .map_err(|e| err(format!("下载失败: {e}")))?;
    let bytes = crate::providers::read_body_capped(resp, MAX_PLUGIN_ZIP_BYTES as usize)
        .await
        .map_err(|e| err(format!("下载读取失败: {e}")))?;
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(&bytes);
    let actual_hex: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if actual_hex.to_lowercase() != expect_sha256.trim().to_lowercase() {
        return Err(err(format!(
            "安全校验未通过，已拒绝安装（期望 {}…，实际 {}…）",
            &expect_sha256[..12],
            &actual_hex[..12]
        )));
    }
    Ok(bytes.to_vec())
}

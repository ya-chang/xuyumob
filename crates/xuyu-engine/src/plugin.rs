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

/// 主题包样式变量白名单：桌面五段 + 1.0.22 玻璃/气泡段（--glass-/--bubble-），
/// 另加基础色与 --glass 本体的精确名单（见 THEME_VAR_EXACT）；
/// 不允许脚本/网络/外链（值校验见 check_theme_variables）。
const THEME_VAR_PREFIXES: [&str; 7] = [
    "--color-",
    "--radius-",
    "--shadow-",
    "--font-",
    "--space-",
    "--glass-",
    "--bubble-",
];
/// 精确变量名（无段前缀的基础 token + --glass 本体，--glass- 前缀盖不住它；
/// 1.0.24 加 --bg-ambient 环境渐变，--glass-saturate/rim/edge/topbar
/// 已被 --glass- 前缀覆盖，不必逐个登记）。
// 颜色类精确名须与 tokens.css 对齐：漏 --accent-ink 时液态玻璃 v1.2.0
// 整包拒装（真包校验才发现）。布局/动效/字号 token 不开放（本体口径）。
const THEME_VAR_EXACT: [&str; 30] = [
    "--glass",
    "--bg-ambient",
    "--bg",
    "--surface",
    "--surface-2",
    "--surface-3",
    "--ink",
    "--ink-2",
    "--ink-3",
    "--text",
    "--text-2",
    "--text-3",
    "--text-4",
    "--accent",
    "--accent-soft",
    "--accent-ink",
    "--accent-2",
    "--accent-2-soft",
    "--on-accent",
    "--line",
    "--line-2",
    "--danger",
    "--danger-soft",
    "--warn",
    "--warning",
    "--warning-soft",
    "--ok",
    "--ok-soft",
    "--badge-bg",
    "--mask",
];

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
    /// 主题包多样式：一个包内多套气泡/主题变体，详情页切换。
    #[serde(default)]
    pub variants: Vec<PluginVariant>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginVariant {
    pub id: String,
    pub name: String,
    /// 包内图片相对路径（assets/*.webp 等），引擎读为 data URI 注入 --bubble-bg-image。
    pub asset: String,
    #[serde(default)]
    pub text_color: String,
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
    // EOCD 造假校验：comment 必须恰好到文件尾（尾随垃圾/拼接包拒绝）、
    // 不支持多磁盘、中央目录区间必须恰好落在 EOCD 之前。
    let disk_no = u16::from_le_bytes([bytes[eocd + 4], bytes[eocd + 5]]);
    let cd_disk = u16::from_le_bytes([bytes[eocd + 6], bytes[eocd + 7]]);
    let entries_this_disk = u16::from_le_bytes([bytes[eocd + 8], bytes[eocd + 9]]) as u64;
    let mut total_entries = u16::from_le_bytes([bytes[eocd + 10], bytes[eocd + 11]]) as u64;
    let mut cd_size = u32::from_le_bytes([bytes[eocd + 12], bytes[eocd + 13], bytes[eocd + 14], bytes[eocd + 15]]) as u64;
    let mut cd_offset = u32::from_le_bytes([bytes[eocd + 16], bytes[eocd + 17], bytes[eocd + 18], bytes[eocd + 19]]) as u64;
    let comment_len = u16::from_le_bytes([bytes[eocd + 20], bytes[eocd + 21]]) as usize;
    if disk_no != 0 || cd_disk != 0 {
        return Err(err("插件包不是合法 zip（多磁盘包不支持）"));
    }
    if eocd.checked_add(22 + comment_len) != Some(n) {
        return Err(err("插件包不是合法 zip（尾部数据与声明不符）"));
    }
    // 压测 B8 zip64：EOCD 前若有 ZIP64 locator（20B）+ ZIP64 EOCD（56B），
    // 条目数/中央目录尺寸/偏移以 64 位记录为准，EOCD 对应字段为饱和值。
    let mut cd_end = eocd;
    if eocd >= 20 && &bytes[eocd - 20..eocd - 16] == [0x50, 0x4b, 0x06, 0x07] {
        let loc = eocd - 20;
        let eocd64_disk = u32::from_le_bytes(bytes[loc + 4..loc + 8].try_into().unwrap());
        let eocd64_off = u64::from_le_bytes(bytes[loc + 8..loc + 16].try_into().unwrap());
        let total_disks = u32::from_le_bytes(bytes[loc + 16..loc + 20].try_into().unwrap());
        if eocd64_disk != 0 || total_disks != 1 {
            return Err(err("插件包不是合法 zip（多磁盘包不支持）"));
        }
        let e64 = usize::try_from(eocd64_off)
            .ok()
            .filter(|off| off.checked_add(56) == Some(loc))
            .ok_or_else(|| err("插件包 ZIP64 中央目录尾损坏"))?;
        if &bytes[e64..e64 + 4] != [0x50, 0x4b, 0x06, 0x06] {
            return Err(err("插件包 ZIP64 中央目录尾损坏"));
        }
        let rec_size = u64::from_le_bytes(bytes[e64 + 4..e64 + 12].try_into().unwrap());
        let disk64 = u32::from_le_bytes(bytes[e64 + 16..e64 + 20].try_into().unwrap());
        let cd_disk64 = u32::from_le_bytes(bytes[e64 + 20..e64 + 24].try_into().unwrap());
        let entries_disk64 = u64::from_le_bytes(bytes[e64 + 24..e64 + 32].try_into().unwrap());
        total_entries = u64::from_le_bytes(bytes[e64 + 32..e64 + 40].try_into().unwrap());
        cd_size = u64::from_le_bytes(bytes[e64 + 40..e64 + 48].try_into().unwrap());
        cd_offset = u64::from_le_bytes(bytes[e64 + 48..e64 + 56].try_into().unwrap());
        if rec_size < 44 || disk64 != 0 || cd_disk64 != 0 || entries_disk64 != total_entries {
            return Err(err("插件包不是合法 zip（多磁盘包不支持）"));
        }
        cd_end = e64;
    } else if entries_this_disk != total_entries {
        return Err(err("插件包不是合法 zip（多磁盘包不支持）"));
    }
    if total_entries > limits.max_entries as u64 {
        return Err(err(format!("zip 条目数超上限（{}）", limits.max_entries)));
    }
    let total_entries = total_entries as usize;
    let cd_size = usize::try_from(cd_size)
        .map_err(|_| err("插件包中央目录损坏（区间与声明不符）"))?;
    let cd_offset = usize::try_from(cd_offset)
        .map_err(|_| err("插件包中央目录损坏（区间与声明不符）"))?;
    if cd_offset.checked_add(cd_size) != Some(cd_end) {
        return Err(err("插件包中央目录损坏（区间与声明不符）"));
    }

    let mut out: Vec<(String, Vec<u8>)> = Vec::with_capacity(total_entries);
    let mut ranges: Vec<(usize, usize)> = Vec::with_capacity(total_entries);
    let mut total_uncompressed: usize = 0;
    let mut p = cd_offset;
    for _ in 0..total_entries {
        if p + 46 > n || &bytes[p..p + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(err("插件包中央目录损坏"));
        }
        let flags = u16::from_le_bytes([bytes[p + 8], bytes[p + 9]]);
        let method = u16::from_le_bytes([bytes[p + 10], bytes[p + 11]]);
        let crc = u32::from_le_bytes([bytes[p + 16], bytes[p + 17], bytes[p + 18], bytes[p + 19]]);
        let mut csize = u32::from_le_bytes([bytes[p + 20], bytes[p + 21], bytes[p + 22], bytes[p + 23]]) as u64;
        let mut usize_ = u32::from_le_bytes([bytes[p + 24], bytes[p + 25], bytes[p + 26], bytes[p + 27]]) as u64;
        let name_len = u16::from_le_bytes([bytes[p + 28], bytes[p + 29]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[p + 30], bytes[p + 31]]) as usize;
        let comment_len = u16::from_le_bytes([bytes[p + 32], bytes[p + 33]]) as usize;
        let mut local_off = u32::from_le_bytes([bytes[p + 42], bytes[p + 43], bytes[p + 44], bytes[p + 45]]) as u64;
        let name_end = p
            .checked_add(46 + name_len)
            .filter(|e| *e <= n)
            .ok_or_else(|| err("插件包中央目录损坏（文件名越界）"))?;
        let name_bytes = &bytes[p + 46..name_end];
        // 文件名必须严格 UTF-8 且无控制字符：lossy 转换会让不同字节名规范化碰撞，
        // 校验与落盘可能读到不同条目。
        if name_len == 0 || name_len > 1024 || name_bytes.iter().any(|b| *b < 0x20 || *b == 0x7f) {
            return Err(err("插件包中央目录损坏（文件名不合法）"));
        }
        let name = String::from_utf8(name_bytes.to_vec())
            .map_err(|_| err("插件包中央目录损坏（文件名非 UTF-8）"))?;
        if flags & 0x1 != 0 {
            return Err(err(format!("zip 条目已加密，不支持：{name}")));
        }
        // 压测 B8 zip64 extra（0x0001）：饱和字段按 usize/csize/offset
        // 顺序在 extra 中给 64 位真值；缺失/截断即损坏包。
        if usize_ == 0xffff_ffff || csize == 0xffff_ffff || local_off == 0xffff_ffff {
            let extra_start = name_end;
            let extra_end = extra_start
                .checked_add(extra_len)
                .filter(|e| *e <= cd_end)
                .ok_or_else(|| err("插件包中央目录损坏（extra 越界）"))?;
            let mut q = extra_start;
            let mut found = false;
            while q + 4 <= extra_end {
                let id = u16::from_le_bytes([bytes[q], bytes[q + 1]]);
                let len = u16::from_le_bytes([bytes[q + 2], bytes[q + 3]]) as usize;
                let body = q + 4;
                if body.checked_add(len).filter(|e| *e <= extra_end).is_none() {
                    return Err(err("插件包中央目录损坏（extra 越界）"));
                }
                if id == 0x0001 {
                    let mut r = body;
                    let take64 = |r: &mut usize| -> Result<u64, DbError> {
                        if *r + 8 > body + len {
                            return Err(err("插件包 ZIP64 extra 损坏"));
                        }
                        let v = u64::from_le_bytes(bytes[*r..*r + 8].try_into().unwrap());
                        *r += 8;
                        Ok(v)
                    };
                    if usize_ == 0xffff_ffff {
                        usize_ = take64(&mut r)?;
                    }
                    if csize == 0xffff_ffff {
                        csize = take64(&mut r)?;
                    }
                    if local_off == 0xffff_ffff {
                        local_off = take64(&mut r)?;
                    }
                    found = true;
                }
                q = body + len;
            }
            if !found {
                return Err(err(format!("zip64 条目缺 extra：{name}")));
            }
        }
        let csize = usize::try_from(csize)
            .map_err(|_| err(format!("zip 内文件过大：{name}")))?;
        let usize_ = usize::try_from(usize_)
            .map_err(|_| err(format!("zip 内文件过大：{name}")))?;
        let local_off = usize::try_from(local_off)
            .map_err(|_| err(format!("插件包文件头损坏：{name}")))?;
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
        if name.ends_with('/') {
            if csize != 0 || usize_ != 0 {
                return Err(err(format!("zip 目录条目带数据：{name}")));
            }
        } else {
            if csize > limits.max_single_file.saturating_add(1024 * 1024) {
                return Err(err(format!("zip 内文件压缩数据过大：{name}")));
            }
            let lp = local_off;
            if lp + 30 > cd_offset || &bytes[lp..lp + 4] != [0x50, 0x4b, 0x03, 0x04] {
                return Err(err(format!("插件包文件头损坏：{name}")));
            }
            // 本地头必须与中央目录一致（文件名/方式/flags；无 data descriptor 时
            // crc 与大小也必须一致）——两处不一致是造假包让不同解析器读到不同内容的经典手法。
            let l_flags = u16::from_le_bytes([bytes[lp + 6], bytes[lp + 7]]);
            let l_method = u16::from_le_bytes([bytes[lp + 8], bytes[lp + 9]]);
            let l_crc = u32::from_le_bytes([bytes[lp + 14], bytes[lp + 15], bytes[lp + 16], bytes[lp + 17]]);
            let l_csize = u32::from_le_bytes([bytes[lp + 18], bytes[lp + 19], bytes[lp + 20], bytes[lp + 21]]) as usize;
            let l_usize = u32::from_le_bytes([bytes[lp + 22], bytes[lp + 23], bytes[lp + 24], bytes[lp + 25]]) as usize;
            let l_name_len = u16::from_le_bytes([bytes[lp + 26], bytes[lp + 27]]) as usize;
            let l_extra_len = u16::from_le_bytes([bytes[lp + 28], bytes[lp + 29]]) as usize;
            if l_flags != flags || l_method != method {
                return Err(err(format!("zip 本地头与中央目录不符：{name}")));
            }
            if flags & 0x8 == 0 && (l_crc != crc || l_csize != csize || l_usize != usize_) {
                return Err(err(format!("zip 本地头与中央目录不符：{name}")));
            }
            let l_name_start = lp + 30;
            let l_name_end = l_name_start
                .checked_add(l_name_len)
                .filter(|e| *e <= cd_offset)
                .ok_or_else(|| err(format!("插件包文件头损坏：{name}")))?;
            if &bytes[l_name_start..l_name_end] != name_bytes {
                return Err(err(format!("zip 本地头与中央目录文件名不符：{name}")));
            }
            let data_start = l_name_end
                .checked_add(l_extra_len)
                .ok_or_else(|| err(format!("插件包数据越界：{name}")))?;
            let data_end = data_start
                .checked_add(csize)
                .filter(|e| *e <= cd_offset)
                .ok_or_else(|| err(format!("插件包数据越界：{name}")))?;
            // 条目区间（本地头+数据）不得与其它条目重叠：重叠是多义解析的造假面。
            if ranges.iter().any(|(a, b)| lp < *b && *a < data_end) {
                return Err(err(format!("zip 条目数据区间重叠：{name}")));
            }
            ranges.push((lp, data_end));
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
            // CRC32 校验：大小不变的内容篡改（stored 直改/deflate 同长替换）在此拦截。
            let mut crc_calc = flate2::Crc::new();
            crc_calc.update(&data);
            if crc_calc.sum() != crc {
                return Err(err(format!("zip 条目 CRC 校验失败（内容被篡改）：{name}")));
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
            .filter(|e| *e <= cd_end)
            .ok_or_else(|| err("插件包中央目录损坏（条目越界）"))?;
    }
    if p != cd_end {
        return Err(err("插件包中央目录损坏（长度与声明不符）"));
    }
    // 文件/目录路径冲突（a 与 a/b 并存）整包拒绝：落盘时写一半才失败会留残缺目录。
    {
        let names: std::collections::HashSet<&str> =
            out.iter().map(|(n, _)| n.as_str()).collect();
        for (name, _) in &out {
            let mut anc = name.as_str();
            while let Some(idx) = anc.rfind('/') {
                anc = &anc[..idx];
                if names.contains(anc) {
                    return Err(err(format!("zip 含文件/目录路径冲突：{name}")));
                }
            }
        }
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
pub(crate) fn check_plugin_id(id: &str) -> Result<(), DbError> {
    if id.is_empty()
        || id.len() > 64
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(err("插件 id 须为 1-64 位字母/数字/-/_（防路径穿越）"));
    }
    Ok(())
}

/// 主题包变量白名单校验：变量名必须落在前缀段或精确名单内；值禁止脚本/外链/规则注入。
fn check_theme_variables(json_text: &str) -> Result<serde_json::Value, DbError> {
    let value: serde_json::Value =
        serde_json::from_str(json_text).map_err(|_| err("主题包 variables.json 不是合法 JSON"))?;
    let obj = value.as_object().ok_or_else(|| err("主题包 variables.json 必须是对象"))?;
    for (k, v) in obj {
        // --bubble-bg-image 是引擎变体注入的保留名：variables.json 自带会冒充
        // 包内图 data URI / 覆盖变体语义，一律拒绝（变体图只走 variants.asset）。
        if k == "--bubble-bg-image"
            || !k.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            || (!THEME_VAR_PREFIXES.iter().any(|p| k.starts_with(p))
                && !THEME_VAR_EXACT.contains(&k.as_str()))
        {
            return Err(err(format!("主题包含越权变量：{k}（只允许设计变量白名单）")));
        }
        let s = v.as_str().ok_or_else(|| err(format!("主题变量 {k} 的值必须是字符串")))?;
        let lower = s.to_ascii_lowercase();
        // 防空白绕过：url ( / u r l ( 等去空白后仍须命中；image-set/cross-fade
        // 可内嵌外链图（--bg-ambient 渐变值尤其要防），一并拒。渐变本身合法。
        let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
        // 值长上限 400（审计：真玻璃 ambient 多光斑渐变约 340 字符，
        // 200 装不下；url/image-set 等外链仍全拒，上限只防滥用体积）
        if s.len() > 400
            || compact.contains("url(")
            || compact.contains("image-set(")
            || compact.contains("cross-fade(")
            || compact.contains("element(")
            || compact.contains("image(")
            || s.chars().any(|c| c.is_control())
            || lower.contains("@import")
            || lower.contains("expression")
            || lower.contains("javascript:")
            || s.contains([';', '<', '>', '{', '}', '\\', '@', '`', '"', '\''])
            || s.contains("/*")
        {
            return Err(err(format!("主题变量 {k} 的值不安全")));
        }
    }
    Ok(value)
}

/// 主题变体校验（洒金气泡）：id 唯一且合规、asset 必须在包内且为图片、
/// textColor 只认 #hex。装包时拒坏变体，避免启用时 theme_variables 才报错。
fn check_theme_variants(
    manifest: &PluginManifest,
    entries: &[(String, Vec<u8>)],
) -> Result<(), DbError> {
    if manifest.variants.len() > 32 {
        return Err(err("主题变体过多（上限 32）"));
    }
    let mut seen = std::collections::HashSet::new();
    for v in &manifest.variants {
        check_plugin_id(&v.id)?;
        if !seen.insert(v.id.as_str()) || v.name.is_empty() || v.name.chars().count() > 40 {
            return Err(err("主题变体 id 重复或 name 不合规"));
        }
        let lower = v.asset.to_ascii_lowercase();
        let img_ok = lower.ends_with(".webp")
            || lower.ends_with(".png")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg");
        // 路径口径与 zip 条目一致（拒 .. / 盘符 / 反斜杠 / 空段 / ./ 前缀），
        // 且扩展名须与文件魔数一致（html 改名 .webp 不得冒充图片注入 data URI）。
        let entry = entries.iter().find(|(n, _)| n == &v.asset);
        if !img_ok
            || check_entry_name(&v.asset).is_err()
            || v.asset.split('/').any(|seg| seg.is_empty() || seg == ".")
            || v.name.chars().any(|c| c.is_control())
            || !matches!(entry, Some((_, d)) if d.len() <= 512 * 1024 && image_magic_ok(&lower, d))
        {
            return Err(err(format!("主题变体图片不合规：{}", v.asset)));
        }
        if !v.text_color.is_empty() && !valid_hex_color(&v.text_color) {
            return Err(err("主题变体 textColor 只允许 #hex"));
        }
    }
    Ok(())
}

/// 图片魔数与扩展名一致性（webp=RIFF....WEBP、png 签名、jpg=FFD8FF）。
fn image_magic_ok(lower_name: &str, data: &[u8]) -> bool {
    if lower_name.ends_with(".webp") {
        data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP"
    } else if lower_name.ends_with(".png") {
        data.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a])
    } else if lower_name.ends_with(".jpg") || lower_name.ends_with(".jpeg") {
        data.starts_with(&[0xff, 0xd8, 0xff])
    } else {
        false
    }
}

fn valid_hex_color(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|h| {
        matches!(h.len(), 3 | 4 | 6 | 8) && h.chars().all(|c| c.is_ascii_hexdigit())
    })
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
const PLUGIN_UI_ROUTES: [&str; 7] = [
    "/moments",
    "/me",
    "/settings",
    "/plugins",
    "/backup",
    "/about",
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

// —— 插件治理：官方签名信任分级 + 受限模式 ——
//
// 三级（后端唯一口径，前端只展示/执行，不自行提升）：
// - official：完整性签名有效，且官方签名摘要命中 App 内置钉扎表。
//   manifest 的 author/name 等自声明、市场清单字段永不提升等级——
//   任何人都能自算内容哈希并自称「官方」，自声明不构成信任。
// - verified：完整性签名有效（内容与签名一致、防篡改），但非官方。
// - unverified：未签名、签名无效或落盘内容已被篡改。
// 受限模式（非 official 一律受限）：禁高风险挂点、禁自动/批量更新；
// unverified 更严，全部 UI 挂点不注入（沿用 M9⑫ 隔离，不放松）。
// 手动单包安装/更新仍允许（用户逐包确认），受限只拦自动通道与高风险面。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginTrust {
    Official,
    Verified,
    Unverified,
}

/// 官方签名钉扎表：官方插件发布时，把 `official_digest(manifest)` 写入此表
/// 随 App 发版。摘要覆盖全部 manifest 字段（含 ui 声明）+ 内容签名，
/// 改名/改挂点/换内容任一处即不再命中、降为 verified。
/// 1.0.24 起两官方包已签名并钉扎：液态玻璃 v1.2.2、洒金气泡 v1.0.1。
/// 旧状态两包未签名、表为空 → trust 恒 unverified：详情页不显官方徽标、
/// 一键更新被受限拦截、落盘篡改无从发现。改包内容/manifest（含 variants）
/// 必须重算 signature + 此处摘要，并同步 registry size/sha256 与 Release 附件。
pub const OFFICIAL_SIGNATURE_PINS: &[&str] = &[
    // liquid-glass 1.2.2
    "2fca02da251ff717c50ce4df7c9c64328c1fd8f4d9dcecedf836a25b078dfce5",
    // gold-bubbles 1.0.1
    "43a262a16817678ce830f17d25786b8ac81dc4e978068dd58a67f0ac56970da3",
];

/// 高风险挂点：常驻全局导航/顶栏（可冒充 App 本体）、消息级动作、
/// 设置与市场等可信面入口。非 official 一律不注入这些位置。
pub const HIGH_RISK_SLOTS: [&str; 6] = [
    "tabbar.slot",
    "topbar.slot",
    "message.actions",
    "settings.plugins",
    "market.theme-packs",
    "market.prompt-packs",
];

pub fn is_high_risk_slot(slot: &str) -> bool {
    HIGH_RISK_SLOTS.contains(&slot)
}

/// 官方签名摘要：SHA-256(全部 manifest 字段 + 内容签名)，字段以 0 分隔防拼接歧义。
pub fn official_digest(manifest: &PluginManifest) -> String {
    use sha2::Digest;
    let mut h = sha2::Sha256::new();
    fn field(h: &mut sha2::Sha256, v: &str) {
        use sha2::Digest;
        h.update(v.as_bytes());
        h.update([0u8]);
    }
    field(&mut h, &manifest.id);
    field(&mut h, &manifest.name);
    field(&mut h, &manifest.version);
    field(&mut h, &manifest.kind);
    field(&mut h, &manifest.author);
    field(&mut h, &manifest.description);
    field(&mut h, &manifest.scope);
    field(&mut h, &manifest.signature);
    for perm in &manifest.permissions {
        field(&mut h, perm);
    }
    h.update([1u8]);
    for e in &manifest.ui {
        field(&mut h, &e.slot);
        field(&mut h, &e.label);
        field(&mut h, &e.icon);
        field(&mut h, &e.action);
    }
    h.update([2u8]);
    // 变体声明不在内容签名覆盖内（manifest 被排除），必须进官方摘要：
    // 否则改 asset 指向/textColor 不降级，钉扎形同虚设。
    for v in &manifest.variants {
        field(&mut h, &v.id);
        field(&mut h, &v.name);
        field(&mut h, &v.asset);
        field(&mut h, &v.text_color);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 信任分级（pins 可注入以便测试官方路径；生产传 OFFICIAL_SIGNATURE_PINS）。
pub fn classify_trust_with_pins(
    manifest: &PluginManifest,
    signature_valid: bool,
    pins: &[&str],
) -> PluginTrust {
    if !signature_valid {
        return PluginTrust::Unverified;
    }
    if pins.contains(&official_digest(manifest).as_str()) {
        PluginTrust::Official
    } else {
        PluginTrust::Verified
    }
}

pub fn classify_trust(manifest: &PluginManifest, signature_valid: bool) -> PluginTrust {
    classify_trust_with_pins(manifest, signature_valid, OFFICIAL_SIGNATURE_PINS)
}

/// 受限模式：非 official 即受限。
pub fn is_restricted(trust: PluginTrust) -> bool {
    trust != PluginTrust::Official
}

/// 自动/批量更新仅 official；非 official 只能用户逐包手动更新。
pub fn auto_update_allowed(trust: PluginTrust) -> bool {
    trust == PluginTrust::Official
}

/// 该等级下被拦截的已声明挂点（去重、保声明序）：official 无拦截；
/// verified 只拦高风险；unverified 全部不注入。
pub fn blocked_slots(manifest: &PluginManifest, trust: PluginTrust) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in &manifest.ui {
        let blocked = match trust {
            PluginTrust::Official => false,
            PluginTrust::Verified => is_high_risk_slot(&e.slot),
            PluginTrust::Unverified => true,
        };
        if blocked && !out.contains(&e.slot) {
            out.push(e.slot.clone());
        }
    }
    out
}

/// 挂点是否允许注入（前端 PluginSlot 同口径镜像）。
pub fn slot_allowed(trust: PluginTrust, slot: &str) -> bool {
    match trust {
        PluginTrust::Official => true,
        PluginTrust::Verified => !is_high_risk_slot(slot),
        PluginTrust::Unverified => false,
    }
}

/// 安装前预览（本地导入详情）：manifest + 信任分级，确认前先明示受限面。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInspect {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    pub trust: PluginTrust,
    pub restricted: bool,
    pub auto_update_allowed: bool,
    pub blocked_slots: Vec<String>,
}

pub fn inspect_package(bytes: &[u8]) -> Result<PluginInspect, DbError> {
    let (manifest, entries) = validate_package(bytes)?;
    let trust = classify_trust(&manifest, verify_signature(&manifest, &entries));
    Ok(PluginInspect {
        blocked_slots: blocked_slots(&manifest, trust),
        restricted: is_restricted(trust),
        auto_update_allowed: auto_update_allowed(trust),
        manifest,
        trust,
    })
}

/// M9⑫：从落盘目录重算签名（list 时校验，防安装后篡改）。
fn disk_signature(install_root: &Path, id: &str) -> Option<String> {
    if check_plugin_id(id).is_err() {
        return None;
    }
    let dir = install_root.join(id);
    // 根目录是 symlink 时不跟随：签名不得读到插件目录外的内容。
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    let mut files = Vec::new();
    collect_files_recursive(&dir, 8, &mut files);
    let mut items: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total: u64 = 0;
    for f in files {
        let rel = f.strip_prefix(&dir).ok()?.to_string_lossy().replace('\\', "/");
        if rel == "manifest.json" {
            continue;
        }
        let len = std::fs::metadata(&f).ok()?.len();
        total = total.checked_add(len)?;
        if len > MAX_SINGLE_FILE_BYTES as u64 || total > MAX_PACKAGE_BYTES as u64 {
            return None;
        }
        let data = read_file_capped(&f, MAX_SINGLE_FILE_BYTES as u64).ok()?;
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
    if manifest.name.trim().is_empty() || manifest.version.trim().is_empty() {
        return Err(err("manifest 缺少 name / version"));
    }
    // version 进更新比较与展示：只认 semver 字符集；文本字段拒控制字符
    // （换行/方向控制符冒充作者名、撑破详情排版）。
    let text_ok = |t: &str| !t.chars().any(|c| c.is_control());
    if manifest.version.len() > 32
        || !manifest
            .version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
        || !text_ok(&manifest.name)
        || !text_ok(&manifest.author)
        || !text_ok(&manifest.description)
        || manifest.permissions.iter().any(|p| !text_ok(p))
        || (!manifest.signature.is_empty()
            && !(manifest.signature.len() == 64
                && manifest.signature.chars().all(|c| c.is_ascii_hexdigit())))
    {
        return Err(err("manifest 字段格式不合规（version/文本/签名）"));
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
            check_theme_variants(&manifest, &entries)?;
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
    if manifest.kind != "theme" && !manifest.variants.is_empty() {
        return Err(err("只有主题包可以声明 variants"));
    }
    // M9⑫：声明式 UI 扩展位白名单审核（挂点/文字/图标/动作动词），失败整包拒装。
    check_ui_entries(&manifest)?;
    // 签名非空却验不过 = 内容与签名不一致（篡改/损坏），整包拒装；
    // 旧实现只在 list 时标 verified=false，篡改包仍可安装并被主题/表情路径消费。
    if !manifest.signature.is_empty() && !verify_signature(&manifest, &entries) {
        return Err(err("插件包签名校验失败（内容与签名不符，疑似篡改）"));
    }
    Ok((manifest, entries))
}

/// 解压落盘（install_root/<id>/）+ 写 plugins 表。
/// M4 审计③：临时目录解压 → 校验后原子替换旧版；DB 事务失败整体回滚（文件恢复旧版）。
pub fn install(
    conn: &rusqlite::Connection,
    install_root: &Path,
    bytes: &[u8],
) -> Result<PluginManifest, DbError> {
    install_governed(conn, install_root, bytes, false, OFFICIAL_SIGNATURE_PINS)
}

/// 治理版安装：`auto=true` 为自动/批量更新通道，仅 official 放行，
/// 非 official（verified/unverified）在落盘前拒绝；手动逐包安装不受此限。
pub fn install_governed(
    conn: &rusqlite::Connection,
    install_root: &Path,
    bytes: &[u8],
    auto: bool,
    pins: &[&str],
) -> Result<PluginManifest, DbError> {
    let (manifest, entries) = validate_package(bytes)?;
    if auto {
        let trust =
            classify_trust_with_pins(&manifest, verify_signature(&manifest, &entries), pins);
        if !auto_update_allowed(trust) {
            return Err(err(
                "受限模式：非官方插件禁止自动/批量更新，请在插件详情里逐包手动更新",
            ));
        }
    }
    check_plugin_id(&manifest.id)?;
    if std::fs::symlink_metadata(install_root)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(err("插件安装根目录是符号链接，拒绝安装"));
    }
    std::fs::create_dir_all(install_root)
        .map_err(|e| err(format!("创建插件安装目录失败：{e}")))?;
    let dest = install_root.join(&manifest.id);
    let tmp = install_root.join(format!(".tmp-{}", manifest.id));
    let bak = install_root.join(format!(".bak-{}", manifest.id));
    // 可预测的 tmp/bak 路径若被预置 symlink，remove_dir_all/rename 语义不可控：
    // 先按 symlink_metadata 清理（链接只删链接本身，绝不跟随删目标）。
    remove_path_no_follow(&tmp);
    remove_path_no_follow(&bak);
    if std::fs::symlink_metadata(&dest)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(err("插件安装目录是符号链接，拒绝安装（请手动清理）"));
    }

    // 1) 全部解压到临时目录（校验通过后才可能触达正式目录）
    std::fs::create_dir(&tmp).map_err(|e| err(format!("创建临时安装目录失败：{e}")))?;
    let write_tmp = (|| -> Result<(), DbError> {
        for (name, data) in &entries {
            let path = safe_join(&tmp, name)?;
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| err(format!("创建子目录失败：{e}")))?;
            }
            std::fs::write(&path, data).map_err(|e| err(format!("写入插件文件失败：{e}")))?;
        }
        Ok(())
    })();
    if let Err(e) = write_tmp {
        remove_path_no_follow(&tmp);
        return Err(e);
    }

    // 2) 原子替换：旧版改名 .bak，临时目录改名正式；失败恢复旧版
    if std::fs::symlink_metadata(&dest).is_ok() {
        std::fs::rename(&dest, &bak).map_err(|e| {
            remove_path_no_follow(&tmp);
            err(format!("旧版本暂存失败：{e}"))
        })?;
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        if std::fs::symlink_metadata(&bak).is_ok() {
            let _ = std::fs::rename(&bak, &dest);
        }
        remove_path_no_follow(&tmp);
        return Err(err(format!("安装目录替换失败：{e}")));
    }

    // 3) DB 事务写入；失败回滚文件（恢复旧版）
    let now = crate::time::now_ms();
    let rollback_files = || {
        remove_path_no_follow(&dest);
        if std::fs::symlink_metadata(&bak).is_ok() {
            let _ = std::fs::rename(&bak, &dest);
        }
    };
    // BEGIN 失败（如连接已在事务中）时文件已替换：必须回滚文件再报错，
    // 否则 DB 仍是旧版登记、磁盘已是新版，版本与内容长期不一致。
    if let Err(e) = conn.execute("BEGIN IMMEDIATE", []) {
        rollback_files();
        return Err(err(format!("插件登记事务开启失败，已回滚：{e}")));
    }
    // 启停态口径（1.0.27）：新装默认启用；已装包重装/更新（手动、重装修复、
    // 自动通道一律）保原启停态——停用中的旧包点「重装修复」只修签名，
    // 不顺带启用应用主题。前端文案明示「保持停用，需要时手动启用」。
    let upsert = conn.execute(
        "INSERT INTO plugins (id, plugin_id, name, version, kind, enabled, install_path, manifest, installed_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, ?8)
         ON CONFLICT(id) DO UPDATE SET name=?3, version=?4, kind=?5, install_path=?6,
           manifest=?7, updated_at=?8, deleted_at=NULL,
           enabled=plugins.enabled",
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
            // COMMIT 本身失败时事务可能仍悬空：必须尝试 ROLLBACK 并回滚文件，
            // 否则后续无关写操作提交时会把本次登记一并带上。
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                rollback_files();
                return Err(err(format!("插件登记提交失败，已回滚：{e}")));
            }
            remove_path_no_follow(&bak);
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            rollback_files();
            return Err(err(format!("插件登记失败，已回滚：{e}")));
        }
    }
    Ok(manifest)
}

/// 删除路径但不跟随 symlink：链接只删链接本身，目录才递归删。
pub(crate) fn remove_path_no_follow(path: &Path) {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            let _ = std::fs::remove_file(path);
        }
        Ok(_) => {
            let _ = std::fs::remove_dir_all(path);
        }
        Err(_) => {}
    }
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
    // 安装残留一并清（崩溃/回滚失败可能留 .tmp/.bak），卸载不留数据。
    remove_path_no_follow(&install_root.join(format!(".tmp-{id}")));
    remove_path_no_follow(&install_root.join(format!(".bak-{id}")));
    let dest = install_root.join(id);
    if std::fs::symlink_metadata(&dest).is_ok() {
        // dest 若被换成 symlink，只删链接本身，绝不递归删链接目标。
        let r = if std::fs::symlink_metadata(&dest)
            .map(|m| m.is_dir() && !m.file_type().is_symlink())
            .unwrap_or(false)
        {
            std::fs::remove_dir_all(&dest)
        } else {
            std::fs::remove_file(&dest)
        };
        r.map_err(|e| err(format!("插件已卸载登记，但目录删除失败（可手动清理）：{e}")))?;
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
    /// 插件治理：信任分级 official/verified/unverified（后端唯一口径）。
    pub trust: PluginTrust,
    /// 受限模式（非 official）：禁高风险挂点、禁自动/批量更新。
    pub restricted: bool,
    pub auto_update_allowed: bool,
    /// 已声明但被受限模式拦截的挂点（详情明示，不静默消失）。
    pub blocked_slots: Vec<String>,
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
        let parsed_manifest: Option<PluginManifest> = serde_json::from_str(&manifest_raw).ok();
        let manifest_ok = parsed_manifest
            .as_ref()
            .map(|m| {
                m.id == id
                    && m.kind == kind
                    && m.name == name
                    && m.version == version
                    && check_plugin_id(&id).is_ok()
                    && valid_plugin_scope(&m.scope)
            })
            .unwrap_or(false);
        let mut manifest: PluginManifest =
            parsed_manifest.unwrap_or(PluginManifest {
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
                variants: Vec::new(),
            });
        // 变体声明形状复核（DB manifest 被导入包污染时不把坏变体摆上详情页）
        if manifest.variants.len() > 32
            || manifest.variants.iter().any(|v| {
                check_plugin_id(&v.id).is_err()
                    || v.name.is_empty()
                    || check_entry_name(&v.asset).is_err()
                    || (!v.text_color.is_empty() && !valid_hex_color(&v.text_color))
            })
            || {
                let mut seen = std::collections::HashSet::new();
                manifest.variants.iter().any(|v| !seen.insert(v.id.clone()))
            }
        {
            manifest.variants.clear();
        }
        if !manifest_ok {
            // DB 行被导入包污染（id 穿越/manifest 与行不一致/scope 非法）：
            // fail-closed——范围改非法值、签名改非空无效值，注入与挂点一律不生效，
            // 且绝不拿非法 id 拼路径读盘。
            manifest.scope = "invalid".to_string();
            manifest.ui.clear();
            manifest.variants.clear();
            manifest.signature = "invalid".to_string();
        }
        // M9⑫：每次列出都按落盘内容重算签名（防安装后篡改）；未签名/不一致 = 隔离运行。
        let verified = manifest_ok
            && !manifest.signature.is_empty()
            && disk_signature(install_root, &id).as_deref() == Some(manifest.signature.as_str());
        let trust = classify_trust(&manifest, verified);
        out.push(InstalledPlugin {
            id,
            name,
            version,
            kind,
            enabled: enabled != 0,
            blocked_slots: blocked_slots(&manifest, trust),
            restricted: is_restricted(trust),
            auto_update_allowed: auto_update_allowed(trust),
            manifest,
            verified,
            trust,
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
    // 根目录本身是 symlink 时不跟随（子项过滤挡不住根）。
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
        _ => return,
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
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| err(format!("读取插件文件失败：{e}")))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(err(format!("插件文件不是普通文件：{}", path.display())));
    }
    let len = meta.len();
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
    theme_variables_variant(install_root, id, None)
}

/// 带变体：读 manifest.variants 选中项，图片内嵌为 data URI 注入
/// --bubble-bg-image / --bubble-self-text / --bubble-other-text。
/// 图片只来自包内 assets（路径穿越拒绝、单图 ≤512KB、仅图片扩展名）。
/// 消费前查签名（1.0.27）：manifest 带签名时按落盘内容重算，
/// 不一致（variables/变体图被改）拒绝返回变量，不让篡改值进主题；
/// 未签名包是用户手动装的受限包，变量照常（信任等级另行明示）。
pub fn theme_variables_variant(
    install_root: &Path,
    id: &str,
    variant: Option<&str>,
) -> Result<serde_json::Value, DbError> {
    theme_variables_variant_checked(install_root, id, variant, None)
}

/// 同上，但以 DB 登记的 manifest 为准复核落盘 manifest：
/// signature 本身不覆盖 manifest.json，落盘改 variants 的 asset/textColor
/// 不会让签名失效——桥层传入登记 manifest 后逐字段比对，不一致拒绝。
pub fn theme_variables_variant_checked(
    install_root: &Path,
    id: &str,
    variant: Option<&str>,
    expected: Option<&PluginManifest>,
) -> Result<serde_json::Value, DbError> {
    check_plugin_id(id)?;
    let root = install_root.join(id);
    // 根目录/中间目录 symlink 不跟随：read_file_capped 只查末段，
    // assets 被换成链接指向目录外时旧实现会把外部文件读成 data URI。
    match std::fs::symlink_metadata(&root) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
        _ => return Err(err("插件目录不存在或不合法")),
    }
    let data = read_file_capped(&root.join("variables.json"), 1024 * 1024)?;
    let mut vars = check_theme_variables(&String::from_utf8_lossy(&data))?;
    let manifest_raw = read_file_capped(&root.join("manifest.json"), 1024 * 1024)?;
    let manifest: PluginManifest =
        serde_json::from_slice(&manifest_raw).map_err(|_| err("manifest.json 格式错误"))?;
    // 落盘 manifest 须与请求 id/类型一致（目录被换包时不串读别包变体）
    if manifest.id != id || manifest.kind != "theme" {
        return Err(err("插件目录内容与登记不一致"));
    }
    if let Some(exp) = expected {
        let variants_match = exp.variants.len() == manifest.variants.len()
            && exp.variants.iter().zip(&manifest.variants).all(|(a, b)| {
                a.id == b.id && a.name == b.name && a.asset == b.asset
                    && a.text_color == b.text_color
            });
        if exp.id != manifest.id || exp.kind != manifest.kind
            || exp.version != manifest.version || exp.signature != manifest.signature
            || !variants_match
        {
            return Err(err("插件签名校验失败：落盘清单与登记不一致，已拒绝加载主题变量"));
        }
    }
    // 带签名包消费前验签：variables.json/变体图任一被改即拒绝，
    // 与 list 的 unverified 判定同口径（disk_signature 重算）。
    if !manifest.signature.is_empty()
        && disk_signature(install_root, id).as_deref() != Some(manifest.signature.as_str())
    {
        return Err(err("插件签名校验失败：主题文件可能被改动，已拒绝加载主题变量"));
    }
    if manifest.variants.is_empty() {
        return Ok(vars);
    }
    // 空串 variant（旧 localStorage 残留）按缺省自愈，不报错卡死主题应用
    let chosen = match variant {
        Some(v) if !v.is_empty() => manifest.variants.iter().find(|x| x.id == v),
        _ => manifest.variants.first(),
    }
    .ok_or_else(|| err("主题变体不存在"))?;
    check_plugin_id(&chosen.id)?;
    if check_entry_name(&chosen.asset).is_err()
        || chosen.asset.split('/').any(|seg| seg.is_empty() || seg == ".")
    {
        return Err(err("变体图片路径非法"));
    }
    let lower = chosen.asset.to_ascii_lowercase();
    let mime = if lower.ends_with(".webp") { "image/webp" }
        else if lower.ends_with(".png") { "image/png" }
        else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") { "image/jpeg" }
        else { return Err(err("变体图片只允许 webp/png/jpg")); };
    // 中间目录逐段查 symlink + 规范路径必须仍在插件目录内
    {
        let mut cur = root.clone();
        let segs: Vec<&str> = chosen.asset.split('/').collect();
        for seg in &segs[..segs.len().saturating_sub(1)] {
            cur.push(seg);
            match std::fs::symlink_metadata(&cur) {
                Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
                _ => return Err(err("变体图片路径非法")),
            }
        }
    }
    let img = read_file_capped(&root.join(&chosen.asset), 512 * 1024)?;
    if !image_magic_ok(&lower, &img) {
        return Err(err("变体图片内容与扩展名不符"));
    }
    let obj = vars.as_object_mut().ok_or_else(|| err("主题变量不是对象"))?;
    obj.insert("--bubble-bg-image".into(),
        serde_json::Value::String(format!(
            "url(data:{mime};base64,{})",
            base64::engine::general_purpose::STANDARD.encode(&img)
        )));
    if valid_hex_color(&chosen.text_color) {
        obj.insert("--bubble-self-text".into(), chosen.text_color.clone().into());
        obj.insert("--bubble-other-text".into(), chosen.text_color.clone().into());
    }
    Ok(vars)
}


/// 市场/下载 URL 严格校验：必须 https、带主机、无 userinfo（https://可信名@evil
/// 这类前缀蒙混拒绝）、无片段、长度封顶。
fn check_https_url(url: &str) -> Result<(), DbError> {
    if url.len() > 2048 || url.chars().any(|c| c.is_control()) {
        return Err(err("URL 过长或含控制字符"));
    }
    let parsed = url::Url::parse(url).map_err(|_| err("URL 非法"))?;
    if parsed.scheme() != "https"
        || parsed.host_str().map(|h| h.is_empty()).unwrap_or(true)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(err("URL 必须为带主机的 https 且不带认证串/片段"));
    }
    Ok(())
}

/// M4 审计③：registry 条目 schema 校验（字段/类型/https/哈希格式），不合法视同该源失败。
/// 可选字段（author/description/permissions/size/previewUrl/icon/scope）同样校验：
/// 旧实现只查必填，author 缺失/类型错的条目能进前端，搜索/详情直接崩或
/// previewUrl 任意串被当图片加载。重复 id 拒绝（更新匹配会串包）。
pub fn check_registry_items(items: &serde_json::Value) -> Result<(), DbError> {
    let arr = items.as_array().ok_or_else(|| err("市场数据须为 JSON 数组"))?;
    if arr.len() > 500 {
        return Err(err("市场条目数超上限（500）"));
    }
    let mut seen_ids = std::collections::HashSet::new();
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
        let opt_text = |k: &str, max: usize| -> Result<(), DbError> {
            match o.get(k) {
                None | Some(serde_json::Value::Null) => Ok(()),
                Some(v) => {
                    let t = v.as_str().ok_or_else(|| err(format!("市场条目 #{i} {k} 须为文本")))?;
                    if t.chars().count() > max || t.chars().any(|c| c.is_control()) {
                        return Err(err(format!("市场条目 #{i} {k} 不合规")));
                    }
                    Ok(())
                }
            }
        };
        let id = need("id")?;
        check_plugin_id(&id)?;
        if !seen_ids.insert(id) {
            return Err(err(format!("市场条目 #{i} id 重复")));
        }
        if need("name")?.chars().count() > 80 {
            return Err(err(format!("市场条目 #{i} name 过长")));
        }
        let version = need("version")?;
        if version.len() > 32
            || !version
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
        {
            return Err(err(format!("市场条目 #{i} version 不合规")));
        }
        match need("kind")?.as_str() {
            "theme" | "prompt" | "emoji" => {}
            other => return Err(err(format!("市场条目 #{i} kind 非法：{other}"))),
        }
        let url = need("downloadUrl")?;
        check_https_url(&url).map_err(|_| err(format!("市场条目 #{i} 下载地址必须为 https")))?;
        let sha = need("sha256")?;
        if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(err(format!("市场条目 #{i} sha256 格式非法")));
        }
        opt_text("author", 80)?;
        opt_text("description", 500)?;
        opt_text("icon", 8)?;
        if let Some(scope) = o.get("scope") {
            let scope = scope
                .as_str()
                .ok_or_else(|| err(format!("市场条目 #{i} scope 须为文本")))?;
            if !valid_plugin_scope(scope) {
                return Err(err(format!("市场条目 #{i} scope 不合规")));
            }
        }
        if let Some(perms) = o.get("permissions") {
            let perms = perms
                .as_array()
                .ok_or_else(|| err(format!("市场条目 #{i} permissions 须为数组")))?;
            if perms.len() > 20
                || perms.iter().any(|x| {
                    x.as_str()
                        .map(|t| t.chars().count() > 100 || t.chars().any(|c| c.is_control()))
                        .unwrap_or(true)
                })
            {
                return Err(err(format!("市场条目 #{i} permissions 不合规")));
            }
        }
        if let Some(size) = o.get("size") {
            let size = size
                .as_u64()
                .ok_or_else(|| err(format!("市场条目 #{i} size 须为非负整数")))?;
            if size > MAX_PACKAGE_BYTES as u64 {
                return Err(err(format!("市场条目 #{i} size 超插件包上限")));
            }
        }
        if let Some(preview) = o.get("previewUrl") {
            if !preview.is_null() {
                let preview = preview
                    .as_str()
                    .ok_or_else(|| err(format!("市场条目 #{i} previewUrl 须为文本")))?;
                check_https_url(preview)
                    .map_err(|_| err(format!("市场条目 #{i} previewUrl 必须为 https")))?;
            }
        }
    }
    Ok(())
}

/// registry 三源降级（M3 P11）：仅允许 https，按序请求，首个 200 且 JSON 合法者胜出。
pub async fn fetch_registry(urls: &[String]) -> Result<(String, serde_json::Value), DbError> {
    let mut last_err = "无可用市场源".to_string();
    for url in urls.iter().take(3) {
        if check_https_url(url).is_err() {
            last_err = "市场源必须为 https".to_string();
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
    check_https_url(url).map_err(|_| err("下载源必须为 https"))?;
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

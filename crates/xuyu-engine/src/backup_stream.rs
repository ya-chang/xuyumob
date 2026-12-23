//! 备份流式导入（>1GB 包不全量进内存）：文件版预览/导入。
//!
//! 与旧字节版（parse_and_verify + import_backup）的校验口径一致：
//! manifest 格式/版本/sections、未知条目拒绝、逐文件 sha256、zip CRC、
//! 表行语义校验、插件文件整包校验、导入前快照、事务回滚、文件资产规则。
//! 区别只在内存形态：
//!   * zip 只读中央目录元数据，条目逐个 Seek + 流式解压（stored/deflate，含 zip64）；
//!   * 表 JSON 用增量扫描器逐行解析、千行一批校验/落库，行集不驻留；
//!   * 跨批主键去重走 SQLite TEMP 表，不用内存 HashSet 堆百万 id；
//!   * 图片/背景文件流式拷贝落盘；插件文件有总量封顶（校验需整包重组）；
//!   * XUYUENC3 分块加密逐块解密到临时明文文件；v1/v2 整包格式无法流式，
//!     超过 LEGACY_ENC_MAX 明确拒绝并提示用新版重新导出（新导出恒为 v3）。
//! 大表批量落库时延后非唯一索引与 FTS 触发器（事务内 DROP、提交前重建，
//! 失败回滚自动恢复），避免逐行索引/FTS 写放大。

use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    emit_progress, err, image_magic_ok, load_rows, manifest_sections, take_snapshot,
    validate_backup_plugin_files, validate_import_rows, write_entry_file, BackupPreview,
    BackupProgress, ImportMode, ImportReport, TABLES,
};
use crate::error::EngineError;

/// 流式导入限额（防 zip 炸弹的同时容纳真实 >1GB 备份）。
pub const STREAM_MAX_ENTRIES: usize = 100_000;
pub const STREAM_MAX_SINGLE_FILE: u64 = 16 * 1024 * 1024 * 1024;
pub const STREAM_MAX_TOTAL_UNCOMPRESSED: u64 = 32 * 1024 * 1024 * 1024;
/// manifest 本身封顶（files 清单随图片数增长，100k 条目约 10MB 级）。
const MANIFEST_MAX: u64 = 64 * 1024 * 1024;
/// 插件文件总量封顶：validate_package 本就封顶 50MB 包，超限整包拒绝。
const PLUGIN_FILES_MAX_TOTAL: u64 = 64 * 1024 * 1024;
/// v1/v2 整包加密无法流式解密的内存上限。
const LEGACY_ENC_MAX: u64 = 512 * 1024 * 1024;
/// 单行 JSON 封顶（字段封顶 16MB × 列数，64MB 足够且防扫描器无界累积）。
const ROW_JSON_MAX: usize = 64 * 1024 * 1024;
const ROW_BATCH: usize = 1000;
/// 延后索引/FTS 的行数门槛：小导入重建索引反而更贵。
const DEFER_INDEX_MIN_ROWS: u64 = 20_000;

// ---------------------------------------------------------------------------
// zip 中央目录流式读取
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ZipEntryMeta {
    name: String,
    method: u16,
    crc: u32,
    csize: u64,
    usize_: u64,
    data_start: u64,
}

struct ZipFile {
    file: std::fs::File,
    entries: Vec<ZipEntryMeta>,
}

fn read_exact_at(file: &mut std::fs::File, off: u64, buf: &mut [u8]) -> Result<(), EngineError> {
    file.seek(SeekFrom::Start(off))
        .and_then(|_| file.read_exact(buf))
        .map_err(|e| err(format!("备份包读取失败: {e}")))
}

impl ZipFile {
    fn open(path: &Path) -> Result<Self, EngineError> {
        let mut file =
            std::fs::File::open(path).map_err(|e| err(format!("备份包打开失败: {e}")))?;
        let len = file.metadata().map_err(|e| err(e.to_string()))?.len();
        if len < 22 {
            return Err(err("备份包不是合法 zip（过短）"));
        }
        // EOCD 回扫尾部（注释最长 64KB）
        let tail_len = len.min(66_560) as usize;
        let mut tail = vec![0u8; tail_len];
        read_exact_at(&mut file, len - tail_len as u64, &mut tail)?;
        let base = len - tail_len as u64;
        let mut eocd = None;
        let mut i = tail_len - 22;
        loop {
            if &tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
                let comment_len = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
                if i + 22 + comment_len == tail_len {
                    eocd = Some(i);
                    break;
                }
            }
            if i == 0 {
                break;
            }
            i -= 1;
        }
        let eocd = eocd.ok_or_else(|| err("备份包不是合法 zip（缺中央目录尾）"))?;
        let eocd_abs = base + eocd as u64;
        let disk_no = u16::from_le_bytes([tail[eocd + 4], tail[eocd + 5]]);
        let cd_disk = u16::from_le_bytes([tail[eocd + 6], tail[eocd + 7]]);
        if disk_no != 0 || cd_disk != 0 {
            return Err(err("备份包不是合法 zip（多磁盘包不支持）"));
        }
        let entries_this_disk = u16::from_le_bytes([tail[eocd + 8], tail[eocd + 9]]) as u64;
        let mut total_entries = u16::from_le_bytes([tail[eocd + 10], tail[eocd + 11]]) as u64;
        let mut cd_size = u32::from_le_bytes(tail[eocd + 12..eocd + 16].try_into().unwrap()) as u64;
        let mut cd_offset =
            u32::from_le_bytes(tail[eocd + 16..eocd + 20].try_into().unwrap()) as u64;
        let mut cd_end = eocd_abs;
        // ZIP64 locator + EOCD（与 plugin 读取同口径校验）
        if eocd >= 20 && &tail[eocd - 20..eocd - 16] == [0x50, 0x4b, 0x06, 0x07] {
            let loc = eocd - 20;
            let eocd64_disk = u32::from_le_bytes(tail[loc + 4..loc + 8].try_into().unwrap());
            let eocd64_off = u64::from_le_bytes(tail[loc + 8..loc + 16].try_into().unwrap());
            let total_disks = u32::from_le_bytes(tail[loc + 16..loc + 20].try_into().unwrap());
            if eocd64_disk != 0 || total_disks != 1 {
                return Err(err("备份包不是合法 zip（多磁盘包不支持）"));
            }
            let loc_abs = base + loc as u64;
            if eocd64_off.checked_add(56) != Some(loc_abs) {
                return Err(err("备份包 ZIP64 中央目录尾损坏"));
            }
            let mut rec = [0u8; 56];
            read_exact_at(&mut file, eocd64_off, &mut rec)?;
            if &rec[..4] != [0x50, 0x4b, 0x06, 0x06] {
                return Err(err("备份包 ZIP64 中央目录尾损坏"));
            }
            let rec_size = u64::from_le_bytes(rec[4..12].try_into().unwrap());
            let disk64 = u32::from_le_bytes(rec[16..20].try_into().unwrap());
            let cd_disk64 = u32::from_le_bytes(rec[20..24].try_into().unwrap());
            let entries_disk64 = u64::from_le_bytes(rec[24..32].try_into().unwrap());
            total_entries = u64::from_le_bytes(rec[32..40].try_into().unwrap());
            cd_size = u64::from_le_bytes(rec[40..48].try_into().unwrap());
            cd_offset = u64::from_le_bytes(rec[48..56].try_into().unwrap());
            if rec_size < 44 || disk64 != 0 || cd_disk64 != 0 || entries_disk64 != total_entries {
                return Err(err("备份包不是合法 zip（多磁盘包不支持）"));
            }
            cd_end = eocd64_off;
        } else if entries_this_disk != total_entries {
            return Err(err("备份包不是合法 zip（多磁盘包不支持）"));
        }
        if total_entries > STREAM_MAX_ENTRIES as u64 {
            return Err(err(format!("zip 条目数超上限（{STREAM_MAX_ENTRIES}）")));
        }
        if cd_size > MANIFEST_MAX || cd_offset.checked_add(cd_size) != Some(cd_end) {
            return Err(err("备份包中央目录损坏（区间与声明不符）"));
        }
        let mut cd = vec![0u8; cd_size as usize];
        read_exact_at(&mut file, cd_offset, &mut cd)?;

        let mut entries: Vec<ZipEntryMeta> = Vec::with_capacity(total_entries as usize);
        let mut seen: HashSet<String> = HashSet::new();
        let mut total_uncompressed: u64 = 0;
        let mut ranges: Vec<(u64, u64)> = Vec::new();
        let mut p = 0usize;
        for _ in 0..total_entries {
            if p + 46 > cd.len() || &cd[p..p + 4] != [0x50, 0x4b, 0x01, 0x02] {
                return Err(err("备份包中央目录损坏"));
            }
            let flags = u16::from_le_bytes([cd[p + 8], cd[p + 9]]);
            let method = u16::from_le_bytes([cd[p + 10], cd[p + 11]]);
            let crc = u32::from_le_bytes(cd[p + 16..p + 20].try_into().unwrap());
            let mut csize = u32::from_le_bytes(cd[p + 20..p + 24].try_into().unwrap()) as u64;
            let mut usize_ = u32::from_le_bytes(cd[p + 24..p + 28].try_into().unwrap()) as u64;
            let name_len = u16::from_le_bytes([cd[p + 28], cd[p + 29]]) as usize;
            let extra_len = u16::from_le_bytes([cd[p + 30], cd[p + 31]]) as usize;
            let comment_len = u16::from_le_bytes([cd[p + 32], cd[p + 33]]) as usize;
            let mut local_off = u32::from_le_bytes(cd[p + 42..p + 46].try_into().unwrap()) as u64;
            let name_end = p
                .checked_add(46 + name_len)
                .filter(|e| *e <= cd.len())
                .ok_or_else(|| err("备份包中央目录损坏（文件名越界）"))?;
            let name_bytes = &cd[p + 46..name_end];
            if name_len == 0
                || name_len > 1024
                || name_bytes.iter().any(|b| *b < 0x20 || *b == 0x7f)
            {
                return Err(err("备份包中央目录损坏（文件名不合法）"));
            }
            let name = String::from_utf8(name_bytes.to_vec())
                .map_err(|_| err("备份包中央目录损坏（文件名非 UTF-8）"))?;
            if flags & 0x1 != 0 {
                return Err(err(format!("zip 条目已加密，不支持：{name}")));
            }
            if usize_ == 0xffff_ffff || csize == 0xffff_ffff || local_off == 0xffff_ffff {
                let extra_start = name_end;
                let extra_end = extra_start
                    .checked_add(extra_len)
                    .filter(|e| *e <= cd.len())
                    .ok_or_else(|| err("备份包中央目录损坏（extra 越界）"))?;
                let mut q = extra_start;
                let mut found = false;
                while q + 4 <= extra_end {
                    let id = u16::from_le_bytes([cd[q], cd[q + 1]]);
                    let elen = u16::from_le_bytes([cd[q + 2], cd[q + 3]]) as usize;
                    let body = q + 4;
                    if body.checked_add(elen).filter(|e| *e <= extra_end).is_none() {
                        return Err(err("备份包中央目录损坏（extra 越界）"));
                    }
                    if id == 0x0001 {
                        let mut r = body;
                        let mut take64 = |r: &mut usize| -> Result<u64, EngineError> {
                            if *r + 8 > body + elen {
                                return Err(err("备份包 ZIP64 extra 损坏"));
                            }
                            let v = u64::from_le_bytes(cd[*r..*r + 8].try_into().unwrap());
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
                    q = body + elen;
                }
                if !found {
                    return Err(err(format!("zip64 条目缺 extra：{name}")));
                }
            }
            if !seen.insert(name.clone()) {
                return Err(err(format!("zip 含重名条目：{name}")));
            }
            if usize_ > STREAM_MAX_SINGLE_FILE {
                return Err(err(format!("zip 内文件过大：{name}")));
            }
            total_uncompressed = total_uncompressed
                .checked_add(usize_)
                .filter(|t| *t <= STREAM_MAX_TOTAL_UNCOMPRESSED)
                .ok_or_else(|| err("备份包解压总量超上限，整包已拒绝"))?;
            let next = name_end
                .checked_add(extra_len + comment_len)
                .filter(|e| *e <= cd.len())
                .ok_or_else(|| err("备份包中央目录损坏"))?;

            if name.ends_with('/') {
                if csize != 0 || usize_ != 0 {
                    return Err(err(format!("zip 目录条目带数据：{name}")));
                }
                p = next;
                continue;
            }
            // 本地头与中央目录一致性（造假包多义解析防护，同 plugin 读取口径）
            let mut lh = [0u8; 30];
            if local_off
                .checked_add(30)
                .map(|e| e > cd_offset)
                .unwrap_or(true)
            {
                return Err(err(format!("备份包文件头损坏：{name}")));
            }
            read_exact_at(&mut file, local_off, &mut lh)?;
            if &lh[..4] != [0x50, 0x4b, 0x03, 0x04] {
                return Err(err(format!("备份包文件头损坏：{name}")));
            }
            let l_flags = u16::from_le_bytes([lh[6], lh[7]]);
            let l_method = u16::from_le_bytes([lh[8], lh[9]]);
            let l_crc = u32::from_le_bytes(lh[14..18].try_into().unwrap());
            let l_csize = u32::from_le_bytes(lh[18..22].try_into().unwrap()) as u64;
            let l_usize = u32::from_le_bytes(lh[22..26].try_into().unwrap()) as u64;
            let l_name_len = u16::from_le_bytes([lh[26], lh[27]]) as u64;
            let l_extra_len = u16::from_le_bytes([lh[28], lh[29]]) as u64;
            if l_flags != flags || l_method != method {
                return Err(err(format!("zip 本地头与中央目录不符：{name}")));
            }
            // data descriptor（flags bit3）时本地头 crc/大小可为 0；
            // zip64 饱和值（0xffffffff）同样不与中央目录真值比对。
            if flags & 0x8 == 0
                && (l_crc != crc
                    || (l_csize != csize && l_csize != 0xffff_ffff)
                    || (l_usize != usize_ && l_usize != 0xffff_ffff))
            {
                return Err(err(format!("zip 本地头与中央目录不符：{name}")));
            }
            let l_name_start = local_off + 30;
            let mut l_name = vec![0u8; l_name_len as usize];
            if l_name_start
                .checked_add(l_name_len)
                .map(|e| e > cd_offset)
                .unwrap_or(true)
            {
                return Err(err(format!("备份包文件头损坏：{name}")));
            }
            read_exact_at(&mut file, l_name_start, &mut l_name)?;
            if l_name != name_bytes {
                return Err(err(format!("zip 本地头与中央目录文件名不符：{name}")));
            }
            let data_start = l_name_start + l_name_len + l_extra_len;
            let data_end = data_start
                .checked_add(csize)
                .filter(|e| *e <= cd_offset)
                .ok_or_else(|| err(format!("备份包数据越界：{name}")))?;
            ranges.push((local_off, data_end));
            entries.push(ZipEntryMeta {
                name,
                method,
                crc,
                csize,
                usize_,
                data_start,
            });
            p = next;
        }
        if p != cd.len() {
            return Err(err("备份包中央目录损坏（长度与声明不符）"));
        }
        ranges.sort_unstable();
        for w in ranges.windows(2) {
            if w[1].0 < w[0].1 {
                return Err(err("zip 条目数据区间重叠"));
            }
        }
        Ok(Self { file, entries })
    }

    fn find(&self, name: &str) -> Option<&ZipEntryMeta> {
        self.entries.iter().find(|e| e.name == name)
    }

    /// 打开条目解压流（克隆文件句柄 Seek，调用方流式消费）。
    fn open_entry(&self, entry: &ZipEntryMeta) -> Result<Box<dyn Read>, EngineError> {
        let mut f = self
            .file
            .try_clone()
            .map_err(|e| err(format!("备份包读取失败: {e}")))?;
        f.seek(SeekFrom::Start(entry.data_start))
            .map_err(|e| err(format!("备份包读取失败: {e}")))?;
        let take = f.take(entry.csize);
        match entry.method {
            0 => Ok(Box::new(take)),
            8 => Ok(Box::new(flate2::read::DeflateDecoder::new(take))),
            _ => Err(err(format!("备份包使用不支持的压缩方式：{}", entry.name))),
        }
    }
}

/// 边读边算 sha256/crc/字节数，超声明大小立即报错（声明造假防线）。
struct VerifyingReader<R: Read> {
    inner: R,
    sha: Sha256,
    crc: flate2::Crc,
    count: u64,
    cap: u64,
}

impl<R: Read> VerifyingReader<R> {
    fn new(inner: R, cap: u64) -> Self {
        Self {
            inner,
            sha: Sha256::new(),
            crc: flate2::Crc::new(),
            count: 0,
            cap,
        }
    }
    fn verify(self, entry: &ZipEntryMeta, expect_sha: Option<&str>) -> Result<(), EngineError> {
        if self.count != entry.usize_ {
            return Err(err(format!("zip 条目大小与声明不符：{}", entry.name)));
        }
        if self.crc.sum() != entry.crc {
            return Err(err(format!(
                "zip 条目 CRC 校验失败（内容被篡改）：{}",
                entry.name
            )));
        }
        if let Some(expect) = expect_sha {
            let actual = format!("{:x}", self.sha.finalize());
            if !actual.eq_ignore_ascii_case(expect) {
                return Err(err(format!(
                    "备份完整性校验失败（{} 哈希不符），导入已取消、现有数据未改动",
                    entry.name
                )));
            }
        }
        Ok(())
    }
}

impl<R: Read> Read for VerifyingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.count += n as u64;
            if self.count > self.cap {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "条目解压后超过声明大小",
                ));
            }
            self.sha.update(&buf[..n]);
            self.crc.update(&buf[..n]);
        }
        Ok(n)
    }
}

fn drain<R: Read>(reader: &mut R) -> Result<(), EngineError> {
    let mut buf = [0u8; 64 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(_) => {}
            Err(e) => return Err(err(format!("备份包解压失败: {e}"))),
        }
    }
}

// ---------------------------------------------------------------------------
// 表 JSON 数组增量扫描：逐行产出 Value，内存只驻留一行 + 64KB 读缓冲
// ---------------------------------------------------------------------------

struct JsonArrayRows<R: Read> {
    reader: R,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
    started: bool,
    finished: bool,
}

impl<R: Read> JsonArrayRows<R> {
    fn new(reader: R) -> Self {
        Self {
            reader,
            buf: Vec::with_capacity(64 * 1024),
            pos: 0,
            eof: false,
            started: false,
            finished: false,
        }
    }

    fn fill(&mut self) -> Result<bool, EngineError> {
        if self.pos > 0 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
        if self.eof {
            return Ok(false);
        }
        let mut chunk = [0u8; 64 * 1024];
        let n = self
            .reader
            .read(&mut chunk)
            .map_err(|e| err(format!("备份包解压失败: {e}")))?;
        if n == 0 {
            self.eof = true;
            Ok(false)
        } else {
            self.buf.extend_from_slice(&chunk[..n]);
            Ok(true)
        }
    }

    /// 跳过空白，返回下一个非空白字节（不消费）；None = 已到流尾。
    fn peek_non_ws(&mut self) -> Result<Option<u8>, EngineError> {
        loop {
            while self.pos < self.buf.len() {
                let b = self.buf[self.pos];
                if b == b' ' || b == b'\t' || b == b'\n' || b == b'\r' {
                    self.pos += 1;
                } else {
                    return Ok(Some(b));
                }
            }
            if !self.fill()? {
                return Ok(None);
            }
        }
    }

    fn next_row(&mut self) -> Result<Option<Value>, EngineError> {
        if self.finished {
            return Ok(None);
        }
        if !self.started {
            match self.peek_non_ws()? {
                Some(b'[') => {
                    self.pos += 1;
                    self.started = true;
                }
                _ => return Err(err("表 JSON 不是数组，备份已损坏")),
            }
        }
        match self.peek_non_ws()? {
            None => return Err(err("表 JSON 已截断，备份已损坏")),
            Some(b']') => {
                self.pos += 1;
                self.finished = true;
                // 数组后只允许空白（同 serde_json::from_slice 口径）
                if self.peek_non_ws()?.is_some() {
                    return Err(err("表 JSON 数组后含多余数据，备份已损坏"));
                }
                return Ok(None);
            }
            // 元素间逗号在上一元素扫描时已消费；缺逗号时两元素会被扫进
            // 同一段，serde 解析必然失败，不在此另设状态。
            Some(_) => {}
        }
        // 扫描一个 JSON 值：{} / [] 深度、字符串转义；裸值读到 , 或 ]
        let mut out: Vec<u8> = Vec::new();
        let mut depth: i64 = 0;
        let mut in_str = false;
        let mut escaped = false;
        let mut started_value = false;
        loop {
            if self.pos >= self.buf.len() && !self.fill()? {
                return Err(err("表 JSON 已截断，备份已损坏"));
            }
            let slice = &self.buf[self.pos..];
            let mut i = 0usize;
            let mut delim: Option<u8> = None;
            while i < slice.len() {
                let b = slice[i];
                if in_str {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                    i += 1;
                    continue;
                }
                match b {
                    b'"' => {
                        in_str = true;
                        started_value = true;
                        i += 1;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        started_value = true;
                        i += 1;
                    }
                    b'}' => {
                        depth -= 1;
                        if depth < 0 {
                            return Err(err("表 JSON 括号不匹配，备份已损坏"));
                        }
                        i += 1;
                    }
                    b']' if depth == 0 => {
                        delim = Some(b']');
                        break;
                    }
                    b']' => {
                        depth -= 1;
                        i += 1;
                    }
                    b',' if depth == 0 => {
                        delim = Some(b',');
                        break;
                    }
                    _ => {
                        if !b.is_ascii_whitespace() {
                            started_value = true;
                        }
                        i += 1;
                    }
                }
            }
            out.extend_from_slice(&slice[..i]);
            if out.len() > ROW_JSON_MAX {
                return Err(err("表 JSON 单行过大，整包已拒绝"));
            }
            self.pos += i;
            match delim {
                Some(b',') => {
                    self.pos += 1;
                    break;
                }
                Some(b']') => {
                    // 不消费 ]：下一轮走 finished 分支做尾随校验
                    break;
                }
                _ => continue,
            }
        }
        if !started_value {
            return Err(err("表 JSON 含空元素，备份已损坏"));
        }
        let value: Value = serde_json::from_slice(&out)
            .map_err(|e| err(format!("表 JSON 行解析失败，备份已损坏: {e}")))?;
        Ok(Some(value))
    }

    /// 取回底层 reader（校验哈希需读到条目尾）。
    fn into_inner(self) -> R {
        self.reader
    }
}

// ---------------------------------------------------------------------------
// manifest 校验（与 parse_and_verify 同口径，输入为条目名清单）
// ---------------------------------------------------------------------------

fn validate_manifest(
    manifest: &Value,
    names: &[String],
) -> Result<BTreeMap<String, String>, EngineError> {
    if manifest.get("format").and_then(|v| v.as_str()) != Some(super::BACKUP_FORMAT) {
        return Err(err("不是絮语备份包（format 不匹配）"));
    }
    let format_version = manifest
        .get("formatVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| err("备份包缺少 formatVersion"))?;
    if let Some(sv) = manifest.get("schemaVersion").and_then(|v| v.as_i64()) {
        if sv > crate::db::migrate::SCHEMA_VERSION {
            return Err(err(format!(
                "备份来自更新版本的应用（数据版本 {sv}），请升级应用后再导入"
            )));
        }
    }
    if format_version < 0 || format_version > super::BACKUP_FORMAT_VERSION {
        return Err(err(format!(
            "备份包版本过新（v{format_version}），请升级应用后再导入"
        )));
    }
    match manifest.get("schemaVersion").and_then(|v| v.as_i64()) {
        Some(sv) if (0..=crate::db::migrate::SCHEMA_VERSION).contains(&sv) => {}
        Some(_) => return Err(err("备份包 schemaVersion 非法，整包已拒绝")),
        None => return Err(err("备份包缺少 schemaVersion，整包已拒绝")),
    }
    if let Some(sections) = manifest.get("sections") {
        let sec_names: Vec<&str> = match sections {
            Value::Array(arr) => arr.iter().filter_map(|x| x.as_str()).collect(),
            Value::Object(map) => map
                .iter()
                .filter(|(_, v)| v.as_bool().unwrap_or(false))
                .map(|(k, _)| k.as_str())
                .collect(),
            _ => return Err(err("备份包 sections 格式错误")),
        };
        if matches!(sections, Value::Array(arr) if arr.len() != sec_names.len()) {
            return Err(err("备份包 sections 格式错误"));
        }
        for s in sec_names {
            match s {
                "friends" | "messages" | "moments_images" | "plugins" => {}
                _ => return Err(err("备份包 sections 含未知分项，整包已拒绝")),
            }
        }
    }
    for name in names {
        let known = name == "manifest.json"
            || TABLES.iter().any(|t| name == &format!("{t}.json"))
            || name.starts_with("images/")
            || name.starts_with("plugin-files/")
            || name.starts_with("chat-bg/")
            || name.starts_with("emotions/");
        if !known {
            return Err(err(format!("备份包含未知文件：{name}，整包已拒绝")));
        }
    }
    for (key, prefix) in [("imageFiles", "images/"), ("pluginFiles", "plugin-files/")] {
        if let Some(declared) = manifest.get(key).and_then(|v| v.as_u64()) {
            let actual = names.iter().filter(|n| n.starts_with(prefix)).count() as u64;
            if declared != actual {
                return Err(err(format!(
                    "备份包 {key} 声明数与实际文件数不符，整包已拒绝"
                )));
            }
        }
    }
    let hashes_obj = manifest
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| err("备份包缺少文件校验和清单"))?;
    let mut hashes = BTreeMap::new();
    for (name, v) in hashes_obj {
        let h = v
            .as_str()
            .ok_or_else(|| err(format!("备份包校验和清单缺少：{name}")))?;
        hashes.insert(name.clone(), h.to_string());
    }
    for name in names {
        if name != "manifest.json" && !hashes.contains_key(name) {
            return Err(err(format!("备份包校验和清单缺少：{name}")));
        }
    }
    for name in hashes.keys() {
        if !names.iter().any(|n| n == name) {
            return Err(err(format!("备份包缺少清单声明的文件：{name}")));
        }
    }
    Ok(hashes)
}

fn read_manifest(zip: &ZipFile) -> Result<Value, EngineError> {
    let entry = zip
        .find("manifest.json")
        .ok_or_else(|| err("备份包缺少 manifest.json"))?;
    if entry.usize_ > MANIFEST_MAX {
        return Err(err("备份包 manifest 过大，整包已拒绝"));
    }
    let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
    let mut raw = Vec::with_capacity(entry.usize_ as usize);
    reader
        .read_to_end(&mut raw)
        .map_err(|e| err(format!("备份包解压失败: {e}")))?;
    reader.verify(entry, None)?;
    serde_json::from_slice(&raw).map_err(|_| err("备份包 manifest.json 格式错误"))
}

// ---------------------------------------------------------------------------
// 第一遍：逐条目哈希校验 + 表行计数/校验 + 插件文件收集
// ---------------------------------------------------------------------------

struct Pass1 {
    manifest: Value,
    counts: BTreeMap<String, u64>,
    plugin_entries: Vec<(String, Vec<u8>)>,
}

/// conn 非空 = 导入模式：逐行语义校验 + TEMP 表主键去重 + 首行键集一致性；
/// conn 为空 = 预览模式：只计数（与旧预览口径一致）+ 插件校验。
fn pass1(zip: &ZipFile, conn: Option<&rusqlite::Connection>) -> Result<Pass1, EngineError> {
    let manifest = read_manifest(zip)?;
    let names: Vec<String> = zip.entries.iter().map(|e| e.name.clone()).collect();
    let hashes = validate_manifest(&manifest, &names)?;
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut plugin_entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut plugin_total: u64 = 0;
    let mut plugin_rows: Vec<Value> = Vec::new();

    if let Some(conn) = conn {
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS _xuyu_import_pk \
             (tbl TEXT NOT NULL, pk TEXT NOT NULL, PRIMARY KEY (tbl, pk)) WITHOUT ROWID; \
             DELETE FROM _xuyu_import_pk;",
        )
        .map_err(|e| err(e.to_string()))?;
    }

    for entry in &zip.entries {
        if entry.name == "manifest.json" {
            continue;
        }
        let expect_sha = hashes.get(&entry.name).map(|s| s.as_str());
        let table = TABLES
            .iter()
            .find(|t| entry.name == format!("{t}.json"))
            .copied();
        if let Some(table) = table {
            let reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            let mut rows = JsonArrayRows::new(reader);
            let mut count: u64 = 0;
            let mut batch: Vec<Value> = Vec::with_capacity(ROW_BATCH);
            let mut first_keys: Option<std::collections::BTreeSet<String>> = None;
            let mut pk_stmt = match conn {
                Some(conn) => Some(
                    conn.prepare("INSERT INTO _xuyu_import_pk (tbl, pk) VALUES (?1, ?2)")
                        .map_err(|e| err(e.to_string()))?,
                ),
                None => None,
            };
            let flush = |batch: &mut Vec<Value>| -> Result<(), EngineError> {
                if conn.is_some() && !batch.is_empty() {
                    validate_import_rows(table, batch)?;
                }
                batch.clear();
                Ok(())
            };
            loop {
                let row = match rows.next_row() {
                    Ok(Some(r)) => r,
                    Ok(None) => break,
                    Err(e) => return Err(err(format!("{table}.json {e}"))),
                };
                count += 1;
                if conn.is_some() {
                    let obj = row.as_object().ok_or_else(|| {
                        err(format!("{table}.json 第 {count} 行必须是对象，整包已拒绝"))
                    })?;
                    let keys: std::collections::BTreeSet<String> = obj.keys().cloned().collect();
                    match &first_keys {
                        None => first_keys = Some(keys),
                        Some(fk) if *fk != keys => {
                            return Err(err(format!(
                                "{table}.json 第 {count} 行字段与首行不一致，整包已拒绝、现有数据未改动"
                            )));
                        }
                        _ => {}
                    }
                    let pk = if obj.contains_key("id") {
                        obj.get("id")
                            .and_then(|v| v.as_str())
                            .map(|x| x.to_string())
                    } else if obj.contains_key("key") {
                        obj.get("key")
                            .and_then(|v| v.as_str())
                            .map(|x| x.to_string())
                    } else {
                        Some(row.to_string())
                    };
                    let pk = pk
                        .filter(|pk| {
                            !pk.is_empty() && pk.len() <= 512 && !pk.chars().any(|c| c.is_control())
                        })
                        .ok_or_else(|| {
                            err(format!("{table}.json 第 {count} 行主键无效，整包已拒绝"))
                        })?;
                    if let Some(stmt) = pk_stmt.as_mut() {
                        stmt.execute(rusqlite::params![table, pk])
                            .map_err(|_| err(format!("{table}.json 含重复主键行，整包已拒绝")))?;
                    }
                }
                if table == "plugins" {
                    if plugin_rows.len() >= 4096 {
                        return Err(err("备份 plugins 行数异常，整包已拒绝"));
                    }
                    plugin_rows.push(row.clone());
                }
                batch.push(row);
                if batch.len() >= ROW_BATCH {
                    flush(&mut batch)?;
                }
            }
            flush(&mut batch)?;
            drop(pk_stmt);
            let mut reader = rows.into_inner();
            drain(&mut reader)?;
            reader.verify(entry, expect_sha)?;
            if count > 0 {
                counts.insert(table.to_string(), count);
            }
        } else if entry.name.starts_with("plugin-files/") {
            plugin_total += entry.usize_;
            if plugin_total > PLUGIN_FILES_MAX_TOTAL {
                return Err(err("备份插件文件总量过大，整包已拒绝"));
            }
            let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            let mut data = Vec::with_capacity(entry.usize_ as usize);
            reader
                .read_to_end(&mut data)
                .map_err(|e| err(format!("备份包解压失败: {e}")))?;
            reader.verify(entry, expect_sha)?;
            plugin_entries.push((entry.name.clone(), data));
        } else {
            // 图片/背景/情绪：第一遍只验哈希，落盘在文件阶段流式拷贝
            let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            drain(&mut reader)?;
            reader.verify(entry, expect_sha)?;
        }
    }

    // 插件文件与 plugins 行一致性（与旧导入同口径，预览阶段即拒绝）
    validate_backup_plugin_files(&plugin_entries, &[("plugins", plugin_rows.clone())])?;

    Ok(Pass1 {
        manifest,
        counts,
        plugin_entries,
    })
}

// ---------------------------------------------------------------------------
// 加密包打开：v3 逐块解密到临时文件；v1/v2 小包走旧字节路径，大包明确拒绝
// ---------------------------------------------------------------------------

enum OpenedPack {
    /// 明文 zip 文件（temp 为 Some 时用完删除）
    File { path: PathBuf, temp: bool },
    /// v1/v2 旧整包格式解密结果（已封顶 LEGACY_ENC_MAX）
    LegacyBytes(Vec<u8>),
}

impl Drop for OpenedPack {
    fn drop(&mut self) {
        if let OpenedPack::File { path, temp: true } = self {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn open_pack_file(
    path: &Path,
    password: Option<&str>,
    tmp_dir: &Path,
) -> Result<OpenedPack, EngineError> {
    let mut f = std::fs::File::open(path).map_err(|e| err(format!("备份包打开失败: {e}")))?;
    let len = f.metadata().map_err(|e| err(e.to_string()))?.len();
    let mut magic = [0u8; 8];
    let n = f.read(&mut magic).map_err(|e| err(e.to_string()))?;
    let magic = &magic[..n];
    if !super::is_encrypted(magic) {
        return Ok(OpenedPack::File {
            path: path.to_path_buf(),
            temp: false,
        });
    }
    let pwd = password
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| err("这是加密备份包，需要密码才能导入"))?;
    if magic.starts_with(super::ENC_MAGIC_V3) {
        let plain_path = decrypt_v3_to_temp(&mut f, len, pwd, tmp_dir)?;
        Ok(OpenedPack::File {
            path: plain_path,
            temp: true,
        })
    } else {
        if len > LEGACY_ENC_MAX {
            return Err(err(
                "这是旧版整包加密备份（XUYUENC1/2），超过 512MB 无法流式导入；\
                 请在旧设备用新版应用重新导出（新版为分块加密）后再导入",
            ));
        }
        let mut bytes = Vec::with_capacity(len as usize);
        f.seek(SeekFrom::Start(0)).map_err(|e| err(e.to_string()))?;
        f.read_to_end(&mut bytes).map_err(|e| err(e.to_string()))?;
        let plain = super::decrypt_blob(&bytes, pwd)?;
        Ok(OpenedPack::LegacyBytes(plain))
    }
}

/// XUYUENC3 逐块解密写临时明文文件，内存只驻留一块（64KiB）。
fn decrypt_v3_to_temp(
    f: &mut std::fs::File,
    file_len: u64,
    password: &str,
    tmp_dir: &Path,
) -> Result<PathBuf, EngineError> {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    let header_len = (super::ENC_MAGIC_V3.len() + 1 + 4 + 16 + 12) as u64;
    if file_len < header_len + 4 + 16 {
        return Err(err("加密备份包已损坏（长度不足）"));
    }
    f.seek(SeekFrom::Start(0)).map_err(|e| err(e.to_string()))?;
    let mut header = vec![0u8; header_len as usize];
    f.read_exact(&mut header).map_err(|e| err(e.to_string()))?;
    let kdf_id = header[super::ENC_MAGIC_V3.len()];
    if kdf_id != super::KDF_ID_PBKDF2_SHA256 {
        return Err(err(format!(
            "加密备份包 KDF 版本过新（kdf_id={kdf_id}），请升级应用后再导入"
        )));
    }
    let iterations = u32::from_le_bytes(
        header[super::ENC_MAGIC_V3.len() + 1..super::ENC_MAGIC_V3.len() + 5]
            .try_into()
            .unwrap(),
    );
    if !(super::ENC_KDF_ITERATIONS_MIN..=super::ENC_KDF_ITERATIONS_MAX).contains(&iterations) {
        return Err(err("加密备份包 KDF 参数非法，整包已拒绝"));
    }
    let salt = &header[super::ENC_MAGIC_V3.len() + 5..super::ENC_MAGIC_V3.len() + 21];
    let base_nonce: [u8; 12] = header[super::ENC_MAGIC_V3.len() + 21..].try_into().unwrap();
    let key = super::derive_key_pbkdf2(password, salt, iterations);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;

    std::fs::create_dir_all(tmp_dir).map_err(|e| err(e.to_string()))?;
    if std::fs::symlink_metadata(tmp_dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(err("临时目录是符号链接，已拒绝"));
    }
    let tmp_path = tmp_dir.join(format!(
        ".import-decrypt-{}-{}.tmp",
        std::process::id(),
        crate::time::now_ms()
    ));
    let _ = std::fs::remove_file(&tmp_path);
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| err(e.to_string()))?;
    let result = (|| -> Result<(), EngineError> {
        let mut remaining = file_len - header_len;
        let mut index: u64 = 0;
        loop {
            if remaining < 4 {
                return Err(err("解密失败：备份已截断（缺 final 块）"));
            }
            let mut len_buf = [0u8; 4];
            f.read_exact(&mut len_buf)
                .map_err(|_| err("解密失败：备份已截断"))?;
            remaining -= 4;
            let ct_len = u32::from_le_bytes(len_buf) as u64;
            if ct_len < 16 || ct_len > (super::ENC_CHUNK_PLAIN + 16) as u64 {
                return Err(err("解密失败：备份分块长度非法，整包已拒绝"));
            }
            if remaining < ct_len {
                return Err(err("解密失败：备份已截断"));
            }
            let mut ct = vec![0u8; ct_len as usize];
            f.read_exact(&mut ct)
                .map_err(|_| err("解密失败：备份已截断"))?;
            remaining -= ct_len;
            let is_last = remaining == 0;
            let mut nonce_bytes = base_nonce;
            let counter =
                u32::from_le_bytes(nonce_bytes[8..].try_into().unwrap()).wrapping_add(index as u32);
            nonce_bytes[8..].copy_from_slice(&counter.to_le_bytes());
            let mut aad = Vec::with_capacity(header.len() + 9);
            aad.extend_from_slice(&header);
            aad.extend_from_slice(&index.to_le_bytes());
            aad.push(is_last as u8);
            let plain = cipher
                .decrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &ct,
                        aad: &aad,
                    },
                )
                .map_err(|_| err("解密失败：密码错误或备份已损坏"))?;
            if !is_last && plain.len() != super::ENC_CHUNK_PLAIN {
                return Err(err("解密失败：备份分块不完整，整包已拒绝"));
            }
            out.write_all(&plain).map_err(|e| err(e.to_string()))?;
            index += 1;
            if is_last {
                break;
            }
        }
        out.flush().map_err(|e| err(e.to_string()))?;
        Ok(())
    })();
    drop(out);
    match result {
        Ok(()) => Ok(tmp_path),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp_path);
            Err(e)
        }
    }
}

// ---------------------------------------------------------------------------
// 预览 / 导入（文件版）
// ---------------------------------------------------------------------------

/// 文件版导入预览：流式计数 + 哈希校验，不全量读包。
/// tmp_dir 供加密包（v3）解密临时文件落盘（用完即删）。
pub fn preview_backup_file(
    path: &Path,
    password: Option<&str>,
    tmp_dir: &Path,
) -> Result<BackupPreview, EngineError> {
    match open_pack_file(path, password, tmp_dir)? {
        OpenedPack::LegacyBytes(ref bytes) => super::preview_backup(bytes),
        OpenedPack::File { ref path, .. } => {
            let zip = ZipFile::open(path)?;
            let p1 = pass1(&zip, None)?;
            let manifest = &p1.manifest;
            let format_version = manifest
                .get("formatVersion")
                .and_then(|v| v.as_i64())
                .unwrap_or(1);
            Ok(BackupPreview {
                format: super::BACKUP_FORMAT.to_string(),
                format_version,
                app_version: manifest
                    .get("appVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知")
                    .to_string(),
                schema_version: manifest
                    .get("schemaVersion")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                created_at: manifest
                    .get("createdAt")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                sections: manifest_sections(manifest),
                counts: p1
                    .counts
                    .iter()
                    .map(|(k, v)| (k.clone(), *v as usize))
                    .collect(),
                image_files: zip
                    .entries
                    .iter()
                    .filter(|e| e.name.starts_with("images/"))
                    .count(),
                plugin_files: zip
                    .entries
                    .iter()
                    .filter(|e| e.name.starts_with("plugin-files/"))
                    .count(),
                providers_need_key: p1.counts.get("providers").copied().unwrap_or(0) as usize,
                needs_migration: format_version < super::BACKUP_FORMAT_VERSION,
            })
        }
    }
}

/// 大表落库前延后的非唯一索引 + FTS 触发器（事务内，失败回滚自动恢复）。
struct DeferredDdl {
    index_sql: Vec<String>,
    trigger_sql: Vec<String>,
    fts_tables: Vec<&'static str>,
}

fn defer_indexes(
    conn: &rusqlite::Connection,
    counts: &BTreeMap<String, u64>,
    mode: ImportMode,
) -> Result<DeferredDdl, EngineError> {
    let mut deferred = DeferredDdl {
        index_sql: Vec::new(),
        trigger_sql: Vec::new(),
        fts_tables: Vec::new(),
    };
    for table in TABLES {
        let rows = counts.get(*table).copied().unwrap_or(0);
        if rows < DEFER_INDEX_MIN_ROWS {
            continue;
        }
        if matches!(mode, ImportMode::Merge) {
            // merge 进大存量表：重建全表索引可能比逐行维护更贵，
            // 仅当导入量与存量同量级才延后。
            let existing: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap_or(0);
            if (rows as i64) * 2 < existing {
                continue;
            }
        }
        // 唯一索引保留（merge ON CONFLICT 语义依赖）；只延后普通索引
        let unique: HashSet<String> = {
            let mut stmt = conn
                .prepare(&format!("PRAGMA index_list({table})"))
                .map_err(|e| err(e.to_string()))?;
            let names = stmt
                .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))
                .map_err(|e| err(e.to_string()))?
                .filter_map(|x| x.ok())
                .filter(|(_, u)| *u != 0)
                .map(|(n, _)| n)
                .collect();
            names
        };
        let indexes: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT name, sql FROM sqlite_master \
                     WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL",
                )
                .map_err(|e| err(e.to_string()))?;
            let rows = stmt
                .query_map([table], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(|e| err(e.to_string()))?
                .filter_map(|x| x.ok())
                .collect();
            rows
        };
        for (name, sql) in indexes {
            if unique.contains(&name) {
                continue;
            }
            conn.execute(&format!("DROP INDEX IF EXISTS \"{name}\""), [])
                .map_err(|e| err(e.to_string()))?;
            deferred.index_sql.push(sql);
        }
        // FTS 触发器（friends/messages）：逐行 trigram 索引是批量导入大头，
        // 延后到落库后一次 rebuild。
        let fts = match *table {
            "messages" => Some("messages_fts"),
            "friends" => Some("friends_fts"),
            _ => None,
        };
        if let Some(fts) = fts {
            let triggers: Vec<(String, String)> = {
                let mut stmt = conn
                    .prepare(
                        "SELECT name, sql FROM sqlite_master \
                         WHERE type='trigger' AND tbl_name=?1 AND sql IS NOT NULL",
                    )
                    .map_err(|e| err(e.to_string()))?;
                let rows = stmt
                    .query_map([table], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| err(e.to_string()))?
                    .filter_map(|x| x.ok())
                    .filter(|(n, _)| n.starts_with(fts))
                    .collect();
                rows
            };
            if !triggers.is_empty() {
                for (name, sql) in triggers {
                    conn.execute(&format!("DROP TRIGGER IF EXISTS \"{name}\""), [])
                        .map_err(|e| err(e.to_string()))?;
                    deferred.trigger_sql.push(sql);
                }
                deferred.fts_tables.push(fts);
            }
        }
    }
    Ok(deferred)
}

fn restore_deferred(
    conn: &rusqlite::Connection,
    deferred: &DeferredDdl,
) -> Result<(), EngineError> {
    for sql in &deferred.index_sql {
        conn.execute_batch(sql).map_err(|e| err(e.to_string()))?;
    }
    for fts in &deferred.fts_tables {
        conn.execute(&format!("INSERT INTO {fts}({fts}) VALUES ('rebuild')"), [])
            .map_err(|e| err(e.to_string()))?;
    }
    for sql in &deferred.trigger_sql {
        conn.execute_batch(sql).map_err(|e| err(e.to_string()))?;
    }
    Ok(())
}

/// 文件版导入：第一遍全校验（哈希/行语义/主键/插件）→ 快照 →
/// 事务内分批落库（大表延后索引/FTS）→ 文件资产流式落盘。
/// 任一校验失败不触碰现有数据；落库失败事务回滚（快照可恢复）。
pub fn import_backup_file(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    path: &Path,
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    import_backup_file_with_progress(conn, data_dir, path, password, mode, app_version, None)
}

pub fn import_backup_file_with_progress(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    path: &Path,
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ImportReport, EngineError> {
    let opened = open_pack_file(path, password, data_dir)?;
    let zip_path = match &opened {
        OpenedPack::LegacyBytes(bytes) => {
            return super::import_backup(conn, data_dir, bytes, mode, app_version);
        }
        OpenedPack::File { path, .. } => path.clone(),
    };
    let zip = ZipFile::open(&zip_path)?;
    let result = import_zip_stream(conn, data_dir, &zip, mode, app_version, &mut progress);
    // TEMP 去重表清理（成功/失败都清，不留残留影响下次导入）
    let _ = conn.execute_batch("DROP TABLE IF EXISTS _xuyu_import_pk;");
    result
}

fn import_zip_stream(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    zip: &ZipFile,
    mode: ImportMode,
    app_version: &str,
    progress: &mut Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ImportReport, EngineError> {
    let p1 = pass1(zip, Some(conn))?;
    let format_version = p1
        .manifest
        .get("formatVersion")
        .and_then(|v| v.as_i64())
        .unwrap_or(1);
    let migrated_from = if format_version < 1 {
        Some(format_version)
    } else {
        None
    };
    let sections = manifest_sections(&p1.manifest);
    let has_section = |name: &str, prefix: &str| {
        sections.iter().any(|s| s == name)
            || (sections.is_empty() && zip.entries.iter().any(|e| e.name.starts_with(prefix)))
    };
    let rows_total: u64 = p1.counts.values().sum();
    let files_total = zip
        .entries
        .iter()
        .filter(|e| {
            e.name.starts_with("images/")
                || e.name.starts_with("plugin-files/")
                || e.name.starts_with("chat-bg/")
                || e.name.starts_with("emotions/")
        })
        .count() as u64;

    let snapshot = take_snapshot(conn, data_dir, app_version)?;

    let mut imported: BTreeMap<String, usize> = BTreeMap::new();
    let mut rows_done: u64 = 0;
    conn.execute("BEGIN IMMEDIATE", [])
        .map_err(|e| err(e.to_string()))?;
    let load_result = (|| -> Result<(), EngineError> {
        let deferred = defer_indexes(conn, &p1.counts, mode)?;
        if matches!(mode, ImportMode::Overwrite) {
            for table in TABLES.iter().rev() {
                if zip.find(&format!("{table}.json")).is_some() {
                    conn.execute(&format!("DELETE FROM {table}"), [])
                        .map_err(|e| err(e.to_string()))?;
                }
            }
        }
        for table in TABLES {
            let Some(entry) = zip.find(&format!("{table}.json")) else {
                continue;
            };
            let reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            let mut rows = JsonArrayRows::new(reader);
            let mut batch: Vec<Value> = Vec::with_capacity(ROW_BATCH);
            let mut table_done: usize = 0;
            loop {
                match rows.next_row() {
                    Ok(Some(row)) => batch.push(row),
                    Ok(None) => break,
                    Err(e) => return Err(err(format!("{table}.json {e}"))),
                }
                if batch.len() >= ROW_BATCH {
                    table_done += load_rows(conn, table, &batch, mode)?;
                    rows_done += batch.len() as u64;
                    batch.clear();
                    emit_progress(
                        progress,
                        "table",
                        Some(table),
                        rows_done,
                        rows_total,
                        0,
                        files_total,
                        0,
                    );
                }
            }
            if !batch.is_empty() {
                table_done += load_rows(conn, table, &batch, mode)?;
                rows_done += batch.len() as u64;
            }
            let mut reader = rows.into_inner();
            drain(&mut reader)?;
            // 第一遍已验 sha，第二遍验 crc/大小防两遍之间文件被换
            reader.verify(entry, None)?;
            if table_done > 0 {
                imported.insert(table.to_string(), table_done);
            }
        }
        restore_deferred(conn, &deferred)?;
        Ok(())
    })();
    match load_result {
        Ok(()) => {
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                return Err(err(format!("导入提交失败已回滚（快照可恢复）：{e}")));
            }
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    // 文件资产落盘（DB 已提交；失败逐项计入 file_errors，同旧导入口径）
    let mut file_errors: Vec<String> = Vec::new();
    if matches!(mode, ImportMode::Overwrite) {
        for (section, prefix, dir) in [
            ("moments_images", "images/", "moments"),
            ("plugins", "plugin-files/", "plugins"),
            ("messages", "chat-bg/", "chat-bg"),
            ("friends", "emotions/", "emotions"),
        ] {
            if has_section(section, prefix) {
                let target = data_dir.join(dir);
                crate::plugin::remove_path_no_follow(&target);
                if std::fs::symlink_metadata(&target).is_ok() {
                    file_errors.push(format!("{dir}: 旧文件清理失败，恢复文件可能与旧文件混杂"));
                }
            }
        }
    }
    let ext_ok = |name: &str, allowed: &[&str]| {
        let lower = name.to_ascii_lowercase();
        allowed.iter().any(|e| lower.ends_with(e))
    };
    let mut files_done: u64 = 0;
    for entry in &zip.entries {
        let (kind, rest) = if let Some(r) = entry.name.strip_prefix("images/") {
            ("images", r)
        } else if let Some(r) = entry.name.strip_prefix("chat-bg/") {
            ("chat-bg", r)
        } else if let Some(r) = entry.name.strip_prefix("plugin-files/") {
            ("plugin-files", r)
        } else if let Some(r) = entry.name.strip_prefix("emotions/") {
            ("emotions", r)
        } else {
            continue;
        };
        files_done += 1;
        emit_progress(
            progress,
            "file",
            None,
            rows_done,
            rows_total,
            files_done,
            files_total,
            0,
        );
        match kind {
            "images" | "chat-bg" => {
                let allowed: &[&str] = if kind == "images" {
                    &[".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"]
                } else {
                    &[".img", ".jpg", ".jpeg", ".png", ".webp"]
                };
                let dir = if kind == "images" {
                    "moments"
                } else {
                    "chat-bg"
                };
                if !ext_ok(rest, allowed) {
                    file_errors.push(format!(
                        "{rest}: {}类型不允许，已跳过",
                        if kind == "images" {
                            "动态图片"
                        } else {
                            "聊天背景"
                        }
                    ));
                    continue;
                }
                match stream_entry_to_file(zip, entry, &data_dir.join(dir), rest) {
                    Ok(true) => {}
                    Ok(false) => file_errors.push(format!(
                        "{rest}: {}类型不允许，已跳过",
                        if kind == "images" {
                            "动态图片"
                        } else {
                            "聊天背景"
                        }
                    )),
                    Err(msg) => file_errors.push(msg),
                }
            }
            "plugin-files" => {
                // 已在第一遍收集并整包校验，从内存落盘（总量封顶）
                let Some((_, data)) = p1.plugin_entries.iter().find(|(n, _)| n == &entry.name)
                else {
                    continue;
                };
                let parts: Vec<&str> = rest.splitn(2, '/').collect();
                if parts.len() == 2
                    && parts[0]
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    && ext_ok(
                        parts[1],
                        &[
                            ".json", ".txt", ".md", ".png", ".jpg", ".jpeg", ".webp", ".gif",
                        ],
                    )
                {
                    write_entry_file(
                        &data_dir.join("plugins").join(parts[0]),
                        parts[1],
                        data,
                        &mut file_errors,
                    );
                } else {
                    file_errors.push(format!("{rest}: 非法插件文件路径或类型，已跳过"));
                }
            }
            _ => {
                // emotions：扁平 <id>.json、合法 JSON、≤1MB（封顶读入）
                let flat_ok = !rest.contains('/')
                    && rest.ends_with(".json")
                    && crate::paths::safe_asset_name(rest)
                    && entry.usize_ <= 1024 * 1024;
                if !flat_ok {
                    file_errors.push(format!("{rest}: 情绪文件不合法，已跳过"));
                    continue;
                }
                let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
                let mut data = Vec::with_capacity(entry.usize_ as usize);
                let read_ok = reader.read_to_end(&mut data).is_ok()
                    && reader.verify(entry, None).is_ok()
                    && serde_json::from_slice::<Value>(&data).is_ok();
                if read_ok {
                    write_entry_file(&data_dir.join("emotions"), rest, &data, &mut file_errors);
                } else {
                    file_errors.push(format!("{rest}: 情绪文件不合法，已跳过"));
                }
            }
        }
    }
    emit_progress(
        progress,
        "done",
        None,
        rows_done,
        rows_total,
        files_done,
        files_total,
        0,
    );

    Ok(ImportReport {
        imported,
        mode: match mode {
            ImportMode::Merge => "merge".to_string(),
            ImportMode::Overwrite => "overwrite".to_string(),
        },
        snapshot_path: Some(snapshot.to_string_lossy().to_string()),
        migrated_from,
        file_errors,
    })
}

/// 图片条目流式落盘：先读 16 字节验魔数，再边解压边写（tmp + rename 原子落盘）。
/// Ok(false) = 魔数不符跳过；Err(msg) = 落盘失败明细。
fn stream_entry_to_file(
    zip: &ZipFile,
    entry: &ZipEntryMeta,
    base: &Path,
    rel: &str,
) -> Result<bool, String> {
    let segs: Vec<&str> = rel.split('/').collect();
    if segs.is_empty()
        || segs
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == ".." || s.contains('\\'))
        || segs
            .iter()
            .any(|s| s.len() > 255 || s.chars().any(|c| c.is_control()))
    {
        return Err(format!("{rel}: 非法文件路径，已跳过"));
    }
    let path = segs.iter().fold(base.to_path_buf(), |acc, s| acc.join(s));
    if !crate::paths::ensure_no_symlink_components(base, &path) {
        return Err(format!("{rel}: 路径含符号链接，已跳过"));
    }
    let mut reader = VerifyingReader::new(
        zip.open_entry(entry).map_err(|e| format!("{rel}: {e}"))?,
        entry.usize_,
    );
    let mut head = [0u8; 16];
    let mut head_len = 0usize;
    while head_len < head.len() {
        match reader.read(&mut head[head_len..]) {
            Ok(0) => break,
            Ok(n) => head_len += n,
            Err(e) => return Err(format!("{rel}: 解压失败 {e}")),
        }
    }
    if !image_magic_ok(rel, &head[..head_len]) {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{rel}: 目录创建失败 {e}"))?;
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let write_result = (|| -> Result<(), String> {
        let mut out = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("{rel}: 写入失败 {e}"))?;
        out.write_all(&head[..head_len])
            .map_err(|e| format!("{rel}: 写入失败 {e}"))?;
        std::io::copy(&mut reader, &mut out).map_err(|e| format!("{rel}: 写入失败 {e}"))?;
        out.sync_all().map_err(|e| format!("{rel}: 写入失败 {e}"))?;
        Ok(())
    })();
    if let Err(msg) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(msg);
    }
    reader
        .verify(entry, None)
        .map_err(|e| format!("{rel}: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{rel}: 写入失败 {e}")
    })?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// 单朋友包（.xuyu）流式预览/导入（1.0.22）
//
// 旧路径 parse_friend_pack 整包进内存且 512MB 封顶：导出是流式的，
// 单朋友百万条消息导出的包自己却导不回来。文件版与全量备份同口径：
// zip 中央目录限额（条目 ≤100k / 单文件 ≤16GB / 解压总量 ≤32GB，
// VerifyingReader 按声明大小封顶防声明造假）、表 JSON 逐行解析千行一批、
// 主键去重与 id 碰撞走 SQLite TEMP 表（不堆百万 id 进内存）、
// 图片流式落盘、XUYUENC3 分块解密。范围校验与旧版一致：只允许该朋友
// 相关表/行，providers/settings 等全局数据整包拒绝。
// ---------------------------------------------------------------------------

/// 朋友包图片/情绪文件解压总量封顶（图片本是压缩格式，超此量级即异常包）。
const FRIEND_FILES_MAX_TOTAL: u64 = 4 * 1024 * 1024 * 1024;
/// 通用 JSON 朋友包文件版上限（JSON 无分片结构，超限请改用 .xuyu 包）。
const FRIEND_JSON_MAX: u64 = 512 * 1024 * 1024;

struct FriendPass1 {
    manifest: Value,
    friend_id: String,
    counts: BTreeMap<String, u64>,
    present_tables: Vec<&'static str>,
    referenced_images: HashSet<String>,
    image_entries: Vec<String>,
    emotion_entries: Vec<String>,
}

fn friend_manifest(zip: &ZipFile) -> Result<Value, EngineError> {
    let entry = zip
        .find("manifest.json")
        .ok_or_else(|| err("数据包缺少 manifest.json"))?;
    if entry.usize_ > MANIFEST_MAX {
        return Err(err("数据包 manifest 过大，整包已拒绝"));
    }
    let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
    let mut raw = Vec::with_capacity(entry.usize_ as usize);
    reader
        .read_to_end(&mut raw)
        .map_err(|e| err(format!("数据包解压失败: {e}")))?;
    reader.verify(entry, None)?;
    let manifest: Value =
        serde_json::from_slice(&raw).map_err(|_| err("数据包 manifest.json 格式错误"))?;
    if manifest.get("format").and_then(|v| v.as_str()) != Some(super::FRIEND_PACK_FORMAT) {
        return Err(err("不是絮语单朋友数据包（format 不匹配）"));
    }
    match manifest.get("formatVersion").and_then(|v| v.as_i64()) {
        Some(v) if (0..=super::FRIEND_PACK_FORMAT_VERSION).contains(&v) => {}
        _ => return Err(err("数据包 formatVersion 非法或过新，整包已拒绝")),
    }
    Ok(manifest)
}

/// 逐行范围校验（与 validate_friend_pack_scope 同口径，流式版）：
/// 非 friends 表每行 friend_id 必须就是该朋友；评论/点赞归属包内动态；
/// moments 作者类型、prompt_packs 专属范围、带 id 表 id 非空。
fn validate_friend_row(
    table: &str,
    row: &Value,
    friend_id: &str,
    pack_moment_ids: &HashSet<String>,
) -> Result<(), EngineError> {
    let obj = row
        .as_object()
        .ok_or_else(|| err(format!("{table} 行必须是对象，整包已拒绝")))?;
    if table == "friends" {
        return Ok(());
    }
    if table == "moment_comments" || table == "moment_likes" {
        let mid = obj.get("moment_id").and_then(|v| v.as_str()).unwrap_or("");
        if !pack_moment_ids.contains(mid) {
            return Err(err(format!(
                "单朋友数据包 {table} 含不属于包内动态的行，整包已拒绝、现有数据未改动"
            )));
        }
        let actor = obj
            .get("author_friend_id")
            .or_else(|| obj.get("liker_friend_id"))
            .and_then(|v| v.as_str());
        if let Some(a) = actor {
            if a != friend_id {
                return Err(err(format!(
                    "单朋友数据包 {table} 含其他朋友的行，整包已拒绝"
                )));
            }
        }
        let kind = obj
            .get("author_kind")
            .or_else(|| obj.get("liker_kind"))
            .and_then(|v| v.as_str())
            .unwrap_or("me");
        let kind_ok = match kind {
            "me" => actor.is_none(),
            "friend" => actor == Some(friend_id),
            _ => false,
        };
        if !kind_ok {
            return Err(err(format!(
                "单朋友数据包 {table} 作者类型与归属不一致，整包已拒绝"
            )));
        }
    } else if obj.get("friend_id").and_then(|v| v.as_str()) != Some(friend_id) {
        return Err(err(format!(
            "单朋友数据包 {table} 含不属于该朋友的行，整包已拒绝、现有数据未改动"
        )));
    }
    if table == "moments" && obj.get("author_type").and_then(|v| v.as_str()) != Some("friend") {
        return Err(err("单朋友数据包动态作者类型非法，整包已拒绝"));
    }
    if table == "prompt_packs" && obj.get("scope").and_then(|v| v.as_str()) != Some("friend") {
        return Err(err("单朋友数据包只允许专属提示词包，整包已拒绝"));
    }
    if table != "memory_raw" && table != "lorebook_triggers" && table != "moment_likes" {
        if obj
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .is_none()
        {
            return Err(err(format!("{table} 行缺少 id，整包已拒绝")));
        }
    }
    Ok(())
}

/// 第一遍：manifest/条目分类/逐行范围+语义校验/计数/主键去重（TEMP 表）/
/// 动态 id 与引用图片收集。conn 非空 = 导入模式（另做 id 碰撞校验）。
/// TEMP 表百万行插入包一层事务，避免逐行 autocommit 拖慢大包校验；
/// 校验失败回滚（TEMP 表随后由调用方 DROP，不触碰正式数据）。
fn friend_pass1(
    zip: &ZipFile,
    conn: Option<&rusqlite::Connection>,
) -> Result<FriendPass1, EngineError> {
    let wrap_txn = conn.map(|c| c.is_autocommit()).unwrap_or(false);
    if wrap_txn {
        conn.unwrap()
            .execute_batch("BEGIN")
            .map_err(|e| err(e.to_string()))?;
    }
    let result = friend_pass1_inner(zip, conn);
    if wrap_txn {
        let conn = conn.unwrap();
        match &result {
            Ok(_) => {
                conn.execute_batch("COMMIT")
                    .map_err(|e| err(e.to_string()))?;
            }
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    result
}

fn friend_pass1_inner(
    zip: &ZipFile,
    conn: Option<&rusqlite::Connection>,
) -> Result<FriendPass1, EngineError> {
    let manifest = friend_manifest(zip)?;
    let allowed = super::friend_pack_tables(&super::FriendPackSections::default());
    let mut image_entries: Vec<String> = Vec::new();
    let mut emotion_entries: Vec<String> = Vec::new();
    let mut files_total: u64 = 0;
    for entry in &zip.entries {
        if entry.name == "manifest.json" {
            continue;
        }
        if let Some(rest) = entry.name.strip_prefix("images/") {
            files_total = files_total.saturating_add(entry.usize_);
            image_entries.push(rest.to_string());
        } else if let Some(rest) = entry.name.strip_prefix("emotions/") {
            files_total = files_total.saturating_add(entry.usize_);
            emotion_entries.push(rest.to_string());
        } else if let Some(table) = entry.name.strip_suffix(".json") {
            if table.contains('/') || !allowed.contains(&table) {
                return Err(err(format!(
                    "单朋友数据包不允许包含 {table} 表（仅限该朋友的人设/聊天/记忆/动态），整包已拒绝、现有数据未改动"
                )));
            }
        } else {
            return Err(err(format!("数据包含未知文件：{}，整包已拒绝", entry.name)));
        }
    }
    if files_total > FRIEND_FILES_MAX_TOTAL {
        return Err(err("数据包图片文件总量过大，整包已拒绝"));
    }

    // friend_id：manifest 优先；缺失时读 friends 表首行（自产包两者都有且一致，
    // 一致性在逐行校验时核对）。
    let manifest_fid: Option<String> = match manifest.get("friendId") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => return Err(err("数据包 manifest.friendId 无效，整包已拒绝")),
    };

    if let Some(conn) = conn {
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS _xuyu_pack_ids \
             (tbl TEXT NOT NULL, pk TEXT NOT NULL, ref_id TEXT, \
              PRIMARY KEY (tbl, pk)) WITHOUT ROWID; \
             DELETE FROM _xuyu_pack_ids;",
        )
        .map_err(|e| err(e.to_string()))?;
    }

    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut present_tables: Vec<&'static str> = Vec::new();
    let mut pack_moment_ids: HashSet<String> = HashSet::new();
    let mut referenced_images: HashSet<String> = HashSet::new();
    let mut friend_id: Option<String> = manifest_fid.clone();
    let mut friend_rows: u64 = 0;

    // 按外键依赖序处理（friends→…→moments→评论/点赞），评论校验时
    // 包内动态集合已齐。
    for table in &allowed {
        let Some(entry) = zip.find(&format!("{table}.json")) else {
            continue;
        };
        present_tables.push(table);
        let reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
        let mut rows = JsonArrayRows::new(reader);
        let mut count: u64 = 0;
        let mut batch: Vec<Value> = Vec::with_capacity(ROW_BATCH);
        let mut first_keys: Option<std::collections::BTreeSet<String>> = None;
        let mut id_stmt = match conn {
            Some(conn) => Some(
                conn.prepare("INSERT INTO _xuyu_pack_ids (tbl, pk, ref_id) VALUES (?1, ?2, ?3)")
                    .map_err(|e| err(e.to_string()))?,
            ),
            None => None,
        };
        loop {
            let row = match rows.next_row() {
                Ok(Some(r)) => r,
                Ok(None) => break,
                Err(e) => return Err(err(format!("{table}.json {e}"))),
            };
            count += 1;
            let obj = row
                .as_object()
                .ok_or_else(|| err(format!("{table}.json 第 {count} 行必须是对象，整包已拒绝")))?;
            let keys: std::collections::BTreeSet<String> = obj.keys().cloned().collect();
            match &first_keys {
                None => first_keys = Some(keys),
                Some(fk) if *fk != keys => {
                    return Err(err(format!(
                        "{table}.json 第 {count} 行字段与首行不一致，整包已拒绝、现有数据未改动"
                    )));
                }
                _ => {}
            }
            if *table == "friends" {
                friend_rows += 1;
                if friend_rows > 1 {
                    return Err(err("单朋友数据包包含多位朋友，整包已拒绝、现有数据未改动"));
                }
                let id = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| err("数据包 friends 行缺少 id，整包已拒绝"))?;
                if let Some(mfid) = &manifest_fid {
                    if mfid != id {
                        return Err(err(
                            "数据包 manifest.friendId 与 friends 行不一致，整包已拒绝、现有数据未改动",
                        ));
                    }
                }
                friend_id = Some(id.to_string());
            }
            // friend_id 未定（无 manifest.friendId 且 friends 表在后——
            // 处理序保证 friends 最先，故此处未定只可能是无 friends 行）
            let fid = friend_id
                .as_deref()
                .ok_or_else(|| err("数据包缺少 friendId，无法校验归属，整包已拒绝"))?;
            validate_friend_row(table, &row, fid, &pack_moment_ids)?;
            if *table == "moments" {
                if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                    pack_moment_ids.insert(id.to_string());
                }
                if let Some(imgs) = obj.get("images").and_then(|v| v.as_str()) {
                    if let Ok(names) = serde_json::from_str::<Vec<String>>(imgs) {
                        referenced_images.extend(names);
                    }
                }
            }
            if let Some(stmt) = id_stmt.as_mut() {
                let pk = if obj.contains_key("id") {
                    obj.get("id").and_then(|v| v.as_str()).map(str::to_string)
                } else if obj.contains_key("key") {
                    obj.get("key").and_then(|v| v.as_str()).map(str::to_string)
                } else {
                    Some(row.to_string())
                };
                let pk = pk
                    .filter(|pk| {
                        !pk.is_empty() && pk.len() <= 512 && !pk.chars().any(|c| c.is_control())
                    })
                    .ok_or_else(|| {
                        err(format!("{table}.json 第 {count} 行主键无效，整包已拒绝"))
                    })?;
                // ref_id：messages/summaries 的 conversation_id、
                // lorebook_triggers 的 entry_id（碰撞校验用）。
                let ref_id = match *table {
                    "messages" | "summaries" => obj
                        .get("conversation_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    "lorebook_triggers" => obj
                        .get("entry_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    "moment_comments" => obj
                        .get("moment_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    _ => None,
                };
                stmt.execute(rusqlite::params![table, pk, ref_id])
                    .map_err(|_| err(format!("{table}.json 含重复主键行，整包已拒绝")))?;
            }
            batch.push(row);
            if batch.len() >= ROW_BATCH {
                validate_import_rows(table, &batch)?;
                batch.clear();
            }
        }
        if !batch.is_empty() {
            validate_import_rows(table, &batch)?;
        }
        drop(id_stmt);
        let mut reader = rows.into_inner();
        drain(&mut reader)?;
        reader.verify(entry, None)?;
        if count > 0 {
            counts.insert(table.to_string(), count);
        }
    }

    let friend_id =
        friend_id.ok_or_else(|| err("数据包缺少 friendId，无法校验归属，整包已拒绝"))?;

    // 图片/情绪条目 CRC 校验（落盘在导入文件阶段再验一次）。
    for entry in &zip.entries {
        if entry.name.starts_with("images/") || entry.name.starts_with("emotions/") {
            let mut reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            drain(&mut reader)?;
            reader.verify(entry, None)?;
        }
    }

    if let Some(conn) = conn {
        friend_check_collisions(conn, &friend_id, &present_tables)?;
    }

    Ok(FriendPass1 {
        manifest,
        friend_id,
        counts,
        present_tables,
        referenced_images,
        image_entries,
        emotion_entries,
    })
}

/// id 碰撞校验（流式版，TEMP 表 JOIN 代替逐行查询）：
/// 包内行 id 若已存在于本地且属于其他朋友，merge 覆盖会改写他人数据。
fn friend_check_collisions(
    conn: &rusqlite::Connection,
    friend_id: &str,
    present_tables: &[&'static str],
) -> Result<(), EngineError> {
    let reject = |table: &str| {
        err(format!(
            "单朋友数据包 {table} 行 id 与本地其他朋友的数据冲突，整包已拒绝、现有数据未改动"
        ))
    };
    let exists = |sql: &str, params: &[&dyn rusqlite::ToSql]| -> Result<bool, EngineError> {
        conn.query_row(sql, params, |r| r.get::<_, i64>(0))
            .map(|n| n > 0)
            .map_err(|e| err(e.to_string()))
    };
    for table in present_tables {
        match *table {
            "friends" | "memory_raw" | "moment_likes" => {}
            "moment_comments" => {
                // 评论 id 已存在且所属动态不在包内动态集合即碰撞
                // （包内动态 id 在 _xuyu_pack_ids 的 moments 分区）。
                if exists(
                    "SELECT count(*) FROM _xuyu_pack_ids p \
                     JOIN moment_comments mc ON mc.id = p.pk \
                     WHERE p.tbl = 'moment_comments' AND mc.moment_id NOT IN \
                       (SELECT pk FROM _xuyu_pack_ids WHERE tbl = 'moments')",
                    &[],
                )? {
                    return Err(reject(table));
                }
            }
            "lorebook_triggers" => {
                if exists(
                    "SELECT count(*) FROM _xuyu_pack_ids p \
                     JOIN lorebook_entries le ON le.id = p.ref_id \
                     WHERE p.tbl = 'lorebook_triggers' \
                       AND (le.friend_id IS NULL OR le.friend_id <> ?1)",
                    &[&friend_id as &dyn rusqlite::ToSql],
                )? {
                    return Err(reject(table));
                }
            }
            _ => {
                if exists(
                    &format!(
                        "SELECT count(*) FROM _xuyu_pack_ids p \
                         JOIN {table} t ON t.id = p.pk \
                         WHERE p.tbl = ?1 \
                           AND (t.friend_id IS NULL OR t.friend_id <> ?2)"
                    ),
                    &[
                        table as &dyn rusqlite::ToSql,
                        &friend_id as &dyn rusqlite::ToSql,
                    ],
                )? {
                    return Err(reject(table));
                }
                if matches!(*table, "messages" | "summaries")
                    && exists(
                        "SELECT count(*) FROM _xuyu_pack_ids p \
                         JOIN conversations c ON c.id = p.ref_id \
                         WHERE p.tbl = ?1 \
                           AND (c.friend_id IS NULL OR c.friend_id <> ?2)",
                        &[
                            table as &dyn rusqlite::ToSql,
                            &friend_id as &dyn rusqlite::ToSql,
                        ],
                    )?
                {
                    return Err(reject(table));
                }
            }
        }
    }
    Ok(())
}

fn friend_pack_is_json(path: &Path) -> bool {
    use std::io::Read as _;
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 64];
    let n = f.read(&mut buf).unwrap_or(0);
    buf[..n]
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .map(|b| *b == b'{')
        .unwrap_or(false)
}

/// 文件版单朋友包预览：流式计数 + 范围校验，不全量读包（>512MB 可预览）。
pub fn preview_friend_pack_file(
    path: &Path,
    password: Option<&str>,
    tmp_dir: &Path,
) -> Result<super::FriendPackPreview, EngineError> {
    let encrypted = {
        let mut magic = [0u8; 8];
        let n = std::fs::File::open(path)
            .and_then(|mut f| f.read(&mut magic))
            .unwrap_or(0);
        super::is_encrypted(&magic[..n])
    };
    if !encrypted && friend_pack_is_json(path) {
        let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if len > FRIEND_JSON_MAX {
            return Err(err(
                "通用 JSON 数据包过大无法流式导入，请改用 .xuyu 数据包导出后导入",
            ));
        }
        let bytes = std::fs::read(path).map_err(|e| err(format!("数据包读取失败: {e}")))?;
        return super::preview_friend_pack(&bytes, password);
    }
    match open_pack_file(path, password, tmp_dir)? {
        OpenedPack::LegacyBytes(ref bytes) => super::preview_friend_pack(bytes, None),
        OpenedPack::File { ref path, .. } => {
            let zip = ZipFile::open(path)?;
            let p1 = friend_pass1(&zip, None)?;
            Ok(super::FriendPackPreview {
                format: super::FRIEND_PACK_FORMAT.to_string(),
                friend_name: p1
                    .manifest
                    .get("friendName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知")
                    .to_string(),
                counts: p1
                    .counts
                    .iter()
                    .map(|(k, v)| (k.clone(), *v as usize))
                    .collect(),
                image_files: p1.image_entries.len(),
                created_at: p1
                    .manifest
                    .get("createdAt")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                app_version: p1
                    .manifest
                    .get("appVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知")
                    .to_string(),
                encrypted,
            })
        }
    }
}

/// 文件版单朋友包导入：第一遍全校验（范围/语义/主键/碰撞）→ 快照 →
/// 事务内分批落库（大表延后索引/FTS）→ 图片流式落盘。
/// 百万条 messages 的自产包可导入，内存与包大小无关。
pub fn import_friend_pack_file(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    path: &Path,
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    import_friend_pack_file_with_progress(conn, data_dir, path, password, mode, app_version, None)
}

#[allow(clippy::too_many_arguments)]
pub fn import_friend_pack_file_with_progress(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    path: &Path,
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ImportReport, EngineError> {
    let is_enc = {
        let mut magic = [0u8; 8];
        let n = std::fs::File::open(path)
            .and_then(|mut f| f.read(&mut magic))
            .unwrap_or(0);
        super::is_encrypted(&magic[..n])
    };
    if !is_enc && friend_pack_is_json(path) {
        let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if len > FRIEND_JSON_MAX {
            return Err(err(
                "通用 JSON 数据包过大无法流式导入，请改用 .xuyu 数据包导出后导入",
            ));
        }
        let bytes = std::fs::read(path).map_err(|e| err(format!("数据包读取失败: {e}")))?;
        return super::import_friend_pack(conn, data_dir, &bytes, password, mode, app_version);
    }
    let opened = open_pack_file(path, password, data_dir)?;
    let zip_path = match &opened {
        OpenedPack::LegacyBytes(bytes) => {
            return super::import_friend_pack(conn, data_dir, bytes, None, mode, app_version);
        }
        OpenedPack::File { path, .. } => path.clone(),
    };
    let zip = ZipFile::open(&zip_path)?;
    let result = import_friend_zip_stream(conn, data_dir, &zip, mode, app_version, &mut progress);
    let _ = conn.execute_batch("DROP TABLE IF EXISTS _xuyu_pack_ids;");
    result
}

fn import_friend_zip_stream(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    zip: &ZipFile,
    mode: ImportMode,
    app_version: &str,
    progress: &mut Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ImportReport, EngineError> {
    let p1 = friend_pass1(zip, Some(conn))?;
    if p1.counts.values().sum::<u64>() == 0 {
        return Err(err("数据包不含任何可导入数据"));
    }
    let friend_id = p1.friend_id.clone();
    let rows_total: u64 = p1.counts.values().sum();
    let files_total = (p1.image_entries.len() + p1.emotion_entries.len()) as u64;

    let snapshot = take_snapshot(conn, data_dir, app_version)?;
    let mut imported: BTreeMap<String, usize> = BTreeMap::new();
    let mut rows_done: u64 = 0;
    conn.execute("BEGIN IMMEDIATE", [])
        .map_err(|e| err(e.to_string()))?;
    let load_result = (|| -> Result<(), EngineError> {
        let deferred = defer_indexes(conn, &p1.counts, mode)?;
        if matches!(mode, ImportMode::Overwrite) {
            // 只清包内出现的表，删序按外键反序（与旧导入同口径）。
            let present = |t: &str| p1.present_tables.contains(&t);
            if present("moments") {
                for table in ["moment_comments", "moment_likes"] {
                    conn.execute(
                        &format!(
                            "DELETE FROM {table} WHERE moment_id IN \
                             (SELECT id FROM moments WHERE friend_id = ?1)"
                        ),
                        [&friend_id as &dyn rusqlite::ToSql],
                    )
                    .map_err(|e| err(e.to_string()))?;
                }
            }
            if present("prompt_packs") {
                conn.execute(
                    "DELETE FROM prompt_packs WHERE friend_id = ?1 AND scope = 'friend'",
                    [&friend_id as &dyn rusqlite::ToSql],
                )
                .map_err(|e| err(e.to_string()))?;
            }
            for table in [
                "messages",
                "summaries",
                "conversations",
                "memories",
                "memory_raw",
                "lorebook_triggers",
                "lorebook_entries",
                "moments",
            ] {
                if present(table) {
                    conn.execute(
                        &format!("DELETE FROM {table} WHERE friend_id = ?1"),
                        [&friend_id as &dyn rusqlite::ToSql],
                    )
                    .map_err(|e| err(e.to_string()))?;
                }
            }
        }
        for table in &p1.present_tables {
            let Some(entry) = zip.find(&format!("{table}.json")) else {
                continue;
            };
            let reader = VerifyingReader::new(zip.open_entry(entry)?, entry.usize_);
            let mut rows = JsonArrayRows::new(reader);
            let mut batch: Vec<Value> = Vec::with_capacity(ROW_BATCH);
            let mut table_done: usize = 0;
            loop {
                match rows.next_row() {
                    Ok(Some(row)) => batch.push(row),
                    Ok(None) => break,
                    Err(e) => return Err(err(format!("{table}.json {e}"))),
                }
                if batch.len() >= ROW_BATCH {
                    table_done += load_rows(conn, table, &batch, mode)?;
                    rows_done += batch.len() as u64;
                    batch.clear();
                    emit_progress(
                        progress,
                        "table",
                        Some(table),
                        rows_done,
                        rows_total,
                        0,
                        files_total,
                        0,
                    );
                }
            }
            if !batch.is_empty() {
                table_done += load_rows(conn, table, &batch, mode)?;
                rows_done += batch.len() as u64;
            }
            let mut reader = rows.into_inner();
            drain(&mut reader)?;
            reader.verify(entry, None)?;
            if table_done > 0 {
                imported.insert(table.to_string(), table_done);
            }
        }
        restore_deferred(conn, &deferred)?;
        Ok(())
    })();
    match load_result {
        Ok(()) => {
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                return Err(err(format!("导入提交失败已回滚（快照可恢复）：{e}")));
            }
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    // 文件资产：图片只允许包内动态实际引用的扁平安全文件名，流式落盘；
    // 情绪文件只允许该朋友自己的那一份（≤1MB）。
    let mut file_errors: Vec<String> = Vec::new();
    let mut files_done: u64 = 0;
    for entry in &zip.entries {
        if let Some(rest) = entry.name.strip_prefix("images/") {
            files_done += 1;
            emit_progress(
                progress,
                "file",
                None,
                rows_done,
                rows_total,
                files_done,
                files_total,
                0,
            );
            let lower = rest.to_ascii_lowercase();
            let allowed = crate::paths::safe_asset_name(rest)
                && p1.referenced_images.contains(rest)
                && [".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"]
                    .iter()
                    .any(|e| lower.ends_with(e));
            if !allowed {
                file_errors.push(format!("{rest}: 非包内动态引用的图片或类型不允许，已跳过"));
                continue;
            }
            match stream_entry_to_file(zip, entry, &data_dir.join("moments"), rest) {
                Ok(true) => {}
                Ok(false) => {
                    file_errors.push(format!("{rest}: 非包内动态引用的图片或类型不允许，已跳过"))
                }
                Err(msg) => file_errors.push(msg),
            }
        } else if let Some(rest) = entry.name.strip_prefix("emotions/") {
            files_done += 1;
            let expect = format!("{}.json", crate::engine::emotion::safe_id(&friend_id));
            let mut data: Vec<u8> = Vec::new();
            let read_ok = entry.usize_ <= 1024 * 1024 && {
                let mut reader = VerifyingReader::new(
                    zip.open_entry(entry).map_err(|e| err(e.to_string()))?,
                    entry.usize_,
                );
                reader.read_to_end(&mut data).is_ok()
                    && reader.verify(entry, None).is_ok()
                    && serde_json::from_slice::<Value>(&data).is_ok()
            };
            if rest == expect && read_ok {
                write_entry_file(&data_dir.join("emotions"), rest, &data, &mut file_errors);
            } else {
                file_errors.push(format!("{rest}: 非该朋友的情绪文件，已跳过"));
            }
        }
    }
    emit_progress(
        progress,
        "done",
        None,
        rows_done,
        rows_total,
        files_done,
        files_total,
        0,
    );

    Ok(ImportReport {
        imported,
        mode: match mode {
            ImportMode::Merge => "merge".to_string(),
            ImportMode::Overwrite => "overwrite".to_string(),
        },
        snapshot_path: Some(snapshot.to_string_lossy().to_string()),
        migrated_from: None,
        file_errors,
    })
}

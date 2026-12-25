//! 导出前文本扫描（单朋友包 / 角色卡 / 全量备份）：自由文本可能被用户粘进
//! 真实密钥或本机路径，结构化剔除（scrub_secret_keys_json）只管 JSON 键名。
//! 本模块只「发现并报告」，绝不删改原文：命中时前端弹确认抽屉，用户确认后
//! 原样导出；未确认时导出命令拒绝。预览一律打码，完整命中串不回前端。
//!
//! 优化版相对首版 stage 的变化（见同目录 REPORT.md / PATCH-NOTES.md）：
//! - 形态补漏：`密码是…`/`token:`/`secret:`/裸 Authorization/Basic、
//!   全角冒号、JSON 转义路径（C:\\Users）、C:/ 正斜杠、UNC、/root/、
//!   /sdcard/、/storage/emulated/、GOCSPX-/ya29.、Slack/Discord webhook、
//!   URL 的 key=/auth= 参数与 #fragment 令牌。
//! - 占位过滤修误伤：sk-xxxx…/Bearer xxxx…/AKIA…EXAMPLE/example.com
//!   URL 凭据不再命中；同时收紧 your/null 前缀（yourmom12345、
//!   nullpointer99 这类真密码不再被当占位放过）。
//! - 相同命中串合并计数（count），50 条上限装的是 50 类不同命中，
//!   同一密钥粘贴 100 次不再挤掉其它类别；total 仍报总处数。
//! - 早停：不同命中达 limit 或总处数达 total_cap 即停扫并标 truncated
//!   （total 为下限，文案报「至少 N 处」）；后端兜底门用 gate() 报告，
//!   首个命中即停，不再为拒绝一次导出扫完整库。
//! - 出处字符串只在真命中时才格式化（scan_field 惰性拼 source），
//!   干净行零分配；干净文本仍只走一遍 RegexSet。

use std::sync::OnceLock;

use regex::{Regex, RegexSet};

/// 单条命中（preview 已打码；count 为同一命中串的出现次数）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportScanFinding {
    /// 机器可读类别：api_key / bearer / labelled_secret / known_token /
    /// jwt / private_key / url_credential / local_path
    pub kind: String,
    /// 给用户看的类别名。
    pub label: String,
    /// 命中出处，如「聊天记录 · content」「角色卡」。
    pub source: String,
    /// 打码预览：标注式只露标签与末 2 字，裸令牌露首 4…末 2。
    pub preview: String,
    /// 同一命中串合并后的出现次数（>=1）。
    pub count: usize,
}

/// 扫描报告：findings 最多保留 limit 类不同命中，total 为总处数；
/// truncated=true 表示早停，total 只是下限（文案须报「至少」）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportScanReport {
    pub findings: Vec<ExportScanFinding>,
    pub total: usize,
    pub truncated: bool,
    /// 不同命中上限（默认 50；后端兜底门为 1）。
    pub limit: usize,
    /// 总处数上限，达到即早停（默认 200；后端兜底门为 1）。
    pub total_cap: usize,
    /// 已见命中串的哈希（与 findings 同序），只用于合并计数，不回前端。
    seen: Vec<u64>,
}

impl Default for ExportScanReport {
    fn default() -> Self {
        Self {
            findings: Vec::new(),
            total: 0,
            truncated: false,
            limit: MAX_FINDINGS,
            total_cap: MAX_TOTAL,
            seen: Vec::new(),
        }
    }
}

impl ExportScanReport {
    /// 后端兜底门专用：只判有无命中，首个命中即早停。
    pub fn gate() -> Self {
        Self {
            limit: 1,
            total_cap: 1,
            ..Self::default()
        }
    }

    pub fn has_hits(&self) -> bool {
        self.total > 0
    }

    /// 已达早停条件：调用方（逐行扫描循环）应在行间检查并停扫。
    pub fn should_stop(&self) -> bool {
        self.findings.len() >= self.limit || self.total >= self.total_cap
    }

    /// 展示前排序：私钥/API Key 等高敏在前，本机路径在后，同级次数多者在前。
    pub fn finish(&mut self) {
        fn rank(kind: &str) -> usize {
            match kind {
                "private_key" => 0,
                "api_key" => 1,
                "known_token" => 2,
                "jwt" => 3,
                "bearer" => 4,
                "labelled_secret" => 5,
                "url_credential" => 6,
                "local_path" => 7,
                _ => 8,
            }
        }
        // seen 与 findings 同序，排序时必须同步重排。
        let mut paired: Vec<(ExportScanFinding, u64)> = self
            .findings
            .drain(..)
            .zip(self.seen.drain(..))
            .collect();
        paired.sort_by(|a, b| {
            rank(&a.0.kind)
                .cmp(&rank(&b.0.kind))
                .then(b.0.count.cmp(&a.0.count))
        });
        for (finding, hash) in paired {
            self.findings.push(finding);
            self.seen.push(hash);
        }
    }
}

const MAX_FINDINGS: usize = 50;
const MAX_TOTAL: usize = 200;
/// 单段文本内收集的原始命中上限：防病态长文本（整段粘贴日志）无限收集。
const MAX_HITS_PER_TEXT: usize = 256;

/// (kind, label, pattern)；顺序即重叠命中时的优先级（具体形态在前，
/// 标注式/URL 在后，避免同一串密钥被重复计数）。
const PATTERNS: &[(&str, &str, &str)] = &[
    (
        "private_key",
        "私钥块",
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d",
    ),
    (
        "api_key",
        "疑似 API Key（sk-）",
        r"\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{16,}",
    ),
    (
        "known_token",
        "疑似服务商令牌",
        r"\b(?:sk|rk)_live_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[A-Za-z0-9_-]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bglpat-[A-Za-z0-9_-]{16,}|\bhf_[A-Za-z0-9]{30,}|\bnpm_[A-Za-z0-9]{30,}|\bGOCSPX-[A-Za-z0-9_-]{20,}|\bya29\.[A-Za-z0-9_-]{20,}",
    ),
    (
        "jwt",
        "疑似 JWT 令牌",
        r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    ),
    (
        "bearer",
        "疑似 Bearer 令牌",
        r"(?i)\bbearer[:\s]+[A-Za-z0-9._~+/=-]{16,}",
    ),
    (
        "bearer",
        "疑似 Authorization 凭据",
        r"(?i)\bauthorization\s*[:=：]\s*(?:basic\s+)?[A-Za-z0-9._~+/=-]{16,}",
    ),
    (
        "labelled_secret",
        "标注的密钥/密码赋值",
        r#"(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|pwd|token|secret)\s*\\?["']?\s*[:=：]\s*\\?["']?[A-Za-z0-9._~+/=-]{8,}"#,
    ),
    (
        // 「password is hunter2…」：值须字母数字混合，纯英文词组不算。
        "labelled_secret",
        "标注的密钥/密码赋值",
        r#"(?i)\b(?:api[_-]?key|password|passwd|token|secret)\s+is\s+["']?(?:[A-Za-z]+[0-9]|[0-9]+[A-Za-z])[A-Za-z0-9._~+/=-]{6,}"#,
    ),
    (
        "labelled_secret",
        "标注的密钥/密码赋值",
        r#"(?:密钥|密码|口令|令牌)\s*(?:是|为)?\s*[:：=]\s*\\?["']?[A-Za-z0-9._~+/=-]{8,}"#,
    ),
    (
        // 「密码是hunter2…/密码是123456」：混合串或 6 位以上纯数字；
        // 「密码是青梅竹马的生日」中文值不命中。
        "labelled_secret",
        "标注的密钥/密码赋值",
        r#"(?:密钥|密码|口令|令牌)(?:是|为)\s*["']?(?:(?:[A-Za-z]+[0-9]|[0-9]+[A-Za-z])[A-Za-z0-9._~+/=-]{6,}|\d{6,})"#,
    ),
    (
        "url_credential",
        "URL 内嵌账号密码",
        r#"[a-zA-Z][a-zA-Z0-9+.-]*://[^\s/@:]+:[^\s/@]{4,}@[^\s/"'<>]+"#,
    ),
    (
        "url_credential",
        "疑似 Webhook 地址",
        r"https://hooks\.slack\.com/services/[A-Za-z0-9/]{20,}|https://discord(?:app)?\.com/api/webhooks/\d+/[A-Za-z0-9_-]{20,}",
    ),
    (
        "url_credential",
        "URL 参数里的令牌",
        r"(?i)[?&#](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|pwd|auth|key)=[A-Za-z0-9._~+/=-]{12,}",
    ),
    (
        "local_path",
        "本机文件路径",
        // 反斜杠 1~2 个：角色卡 JSON 里路径是转义形态 C:\\Users\\ya。
        r#"[A-Za-z]:\\{1,2}(?:[^\s\\"'<>|]+\\{1,2})+[^\s\\"'<>|]*|[A-Za-z]:/(?:[^\s/"'<>|]+/)+[^\s/"'<>|]*|\\\\[^\s\\"'<>|]+\\[^\s\\"'<>|]+(?:\\[^\s\\"'<>|]*)*"#,
    ),
    (
        "local_path",
        "本机文件路径",
        // 不含 /etc/ /var/ /opt/：系统路径泄漏价值低、技术聊天误伤高。
        // 不含 content://：附件 URI 常见，拦它只会训练用户无脑点确认。
        r#"(?:/Users/|/home/|/root/|/data/data/|/data/user/|/sdcard/|/storage/emulated/\d+/)[A-Za-z0-9._-]+(?:/[^\s"'<>]*)?|file:///[^\s"'<>]+|~/\.(?:ssh|aws|gnupg)/[^\s"'<>]*"#,
    ),
];

fn compiled() -> &'static (RegexSet, Vec<Regex>) {
    static CELL: OnceLock<(RegexSet, Vec<Regex>)> = OnceLock::new();
    CELL.get_or_init(|| {
        let set = RegexSet::new(PATTERNS.iter().map(|p| p.2)).expect("export_scan patterns");
        let res = PATTERNS
            .iter()
            .map(|p| Regex::new(p.2).expect("export_scan pattern"))
            .collect();
        (set, res)
    })
}

/// 占位符过滤：文档/剧情里的示例值不算命中。先剥掉形态前缀再判值段，
/// 使 sk-xxxx…/Bearer xxxx…/ghp_xxxx… 这类占位也能被识别；
/// your/null 只认带分隔符的形态，真密码 yourmom12345 不放过。
fn is_placeholder(matched: &str) -> bool {
    let lower = matched.to_ascii_lowercase();
    // URL 示例主机（形态已把 host 包含进匹配）。
    if lower.contains("example.com")
        || lower.contains("example.org")
        || lower.contains("example.net")
        || lower.contains("@localhost")
        || lower.contains("@127.0.0.1")
    {
        return true;
    }
    // 取值段：标注式取赋值号后；「… is …/密码是…」取系词后；其余整串。
    let value = if let Some((_, v)) = lower.rsplit_once(" is ") {
        v
    } else if let Some(pos) = lower.rfind(['是', '为']) {
        &lower[pos + '是'.len_utf8()..]
    } else if let Some(pos) = lower.find(|c| c == '=' || c == ':' || c == '：') {
        // 按第一个分隔符取：值段本身可含 =（base64 填充）或 :（密码内冒号），
        // 按最后一个取会把 Basic 凭据的值段取成空串误判占位。
        let sep_len = lower[pos..].chars().next().map_or(1, |c| c.len_utf8());
        &lower[pos + sep_len..]
    } else {
        &lower
    };
    let mut body = value
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '@' || c == '\\');
    // 剥形态前缀后判占位（bearer/basic 与各服务商前缀）。
    const PREFIXES: &[&str] = &[
        "bearer ", "bearer:", "basic ", "sk-proj-", "sk-ant-", "sk-live-",
        "sk-", "ghp_", "gho_", "github_pat_", "glpat-", "hf_", "npm_",
        "gocspx-", "ya29.",
    ];
    for prefix in PREFIXES {
        if let Some(rest) = body.strip_prefix(prefix) {
            body = rest.trim_start();
            break;
        }
    }
    if body.is_empty() {
        return true;
    }
    const PLACEHOLDER_HEADS: &[&str] = &[
        "your-", "your_", "yourapi", "yourkey", "yourtoken", "yoursecret",
        "yourpassword", "example", "placeholder", "redacted", "changeme",
        "insert-", "xxxx", "0000", "<", "*", "•",
    ];
    if PLACEHOLDER_HEADS.iter().any(|p| body.starts_with(p)) {
        return true;
    }
    if matches!(body, "null" | "none" | "undefined" | "your") {
        return true;
    }
    if body.contains("your-") || body.contains("placeholder") || body.contains("example") {
        return true;
    }
    // 路径里的示例段（C:\example\…、/home/example/…）。
    if body.contains("\\example\\") || body.contains("/example/") {
        return true;
    }
    // 全同字符（aaaaaaaa）或纯掩码字符（x-x-x-x / ********）多为占位。
    let mut chars = body.chars();
    if let Some(first) = chars.next() {
        if chars.all(|c| c == first) {
            return true;
        }
    }
    body.chars().all(|c| matches!(c, 'x' | '*' | '•' | '·' | '-' | '.' | '_'))
}

fn mask(kind: &str, matched: &str) -> String {
    let chars: Vec<char> = matched.chars().collect();
    if chars.len() <= 8 {
        return format!("{}…", chars.iter().take(2).collect::<String>());
    }
    let last2: String = chars[chars.len() - 2..].iter().collect();
    // 标注式/URL 参数：只露标签与末 2 字，短密码不露首字。
    if matches!(kind, "labelled_secret" | "url_credential") {
        if let Some(pos) = chars.iter().take(24).position(|c| matches!(c, '=' | ':' | '：')) {
            let head: String = chars.iter().take(pos + 1).collect();
            return format!("{head}…{last2}");
        }
        if let Some(pos) = matched.to_ascii_lowercase().find(" is ") {
            return format!("{}…{last2}", &matched[..pos + 4]);
        }
        if let Some(pos) = matched.find(['是', '为']) {
            return format!("{}…{last2}", &matched[..pos + '是'.len_utf8()]);
        }
    }
    if kind == "bearer" {
        let head = if matched.to_ascii_lowercase().starts_with("authorization") {
            "Authorization"
        } else {
            "Bearer"
        };
        return format!("{head} …{last2}");
    }
    format!("{}…{last2}", chars.iter().take(4).collect::<String>())
}

/// 命中出处：label 必填，key 为字段名，suffix 为定位信息（如消息日期）。
/// 只在真命中时才拼字符串，干净字段零分配。
#[derive(Debug, Clone, Copy)]
pub struct ScanSource<'a> {
    pub label: &'a str,
    pub key: Option<&'a str>,
    pub suffix: Option<&'a str>,
}

impl ScanSource<'_> {
    pub fn new(label: &str) -> ScanSource<'_> {
        ScanSource {
            label,
            key: None,
            suffix: None,
        }
    }

    fn format(&self) -> String {
        match (self.key, self.suffix) {
            (Some(key), Some(suffix)) => format!("{} · {key}（{suffix}）", self.label),
            (Some(key), None) => format!("{} · {key}", self.label),
            (None, Some(suffix)) => format!("{}（{suffix}）", self.label),
            (None, None) => self.label.to_string(),
        }
    }
}

/// 扫描一段文本，命中追加进 report。干净文本只走一遍 RegexSet；
/// 报告已达早停条件时直接返回并标 truncated。
pub fn scan_text(source: &str, text: &str, report: &mut ExportScanReport) {
    scan_field(ScanSource::new(source), text, report);
}

/// 同 scan_text，但出处惰性格式化（逐行扫大聊天量时用这个）。
pub fn scan_field(source: ScanSource<'_>, text: &str, report: &mut ExportScanReport) {
    if text.len() < 8 {
        return;
    }
    if report.should_stop() {
        report.truncated = true;
        return;
    }
    let (set, res) = compiled();
    if !set.is_match(text) {
        return;
    }
    // 收集全部命中（带优先级），按起点排序后去重叠：
    // Bearer sk-…、api_key=sk-… 只报一条。
    let mut hits: Vec<(usize, usize, usize)> = Vec::new(); // (start, end, pattern_idx)
    'collect: for (idx, re) in res.iter().enumerate() {
        for m in re.find_iter(text) {
            if is_placeholder(m.as_str()) {
                continue;
            }
            hits.push((m.start(), m.end(), idx));
            if hits.len() >= MAX_HITS_PER_TEXT {
                report.truncated = true;
                break 'collect;
            }
        }
    }
    hits.sort_by_key(|&(start, _, idx)| (start, idx));
    let mut covered_until = 0usize;
    for (start, end, idx) in hits {
        if start < covered_until {
            continue;
        }
        if report.total >= report.total_cap {
            report.truncated = true;
            break;
        }
        covered_until = end;
        let matched = &text[start..end];
        // FNV-1a：确定性哈希判同（DefaultHasher::new 不保证同键，不能用）。
        let hash = matched.bytes().fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        if let Some(pos) = report.seen.iter().position(|h| *h == hash) {
            report.findings[pos].count += 1;
            report.total += 1;
            continue;
        }
        if report.findings.len() >= report.limit {
            report.truncated = true;
            break;
        }
        let (kind, label, _) = PATTERNS[idx];
        report.seen.push(hash);
        report.findings.push(ExportScanFinding {
            kind: kind.to_string(),
            label: label.to_string(),
            source: source.format(),
            preview: mask(kind, matched),
            count: 1,
        });
        report.total += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(text: &str) -> ExportScanReport {
        let mut r = ExportScanReport::default();
        scan_text("测试", text, &mut r);
        r
    }

    #[test]
    fn hits_secret_shapes() {
        for text in [
            "我的 key 是 sk-proj-AbCdEfGh1234567890xyz 别外传",
            "Authorization: Bearer abcdef0123456789ABCDEF",
            "api_key = \"live-9f8e7d6c5b4a3210\"",
            "密码：hunter2hunter2",
            "密码是hunter2hunter2别告诉别人",
            "token: abcdef0123456789",
            "secret: abcdef0123456789",
            "Authorization: abcdef0123456789ABCDEF",
            "Authorization: Basic dXNlcjpwYXNzd29yZA==",
            "api_key：live-9f8e7d6c5b4a3210",
            "ghp_0123456789abcdefghij0123456789",
            "AKIAJ7K2M9QX4RT8WPLN",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4f",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "https://user:p4ssw0rd@api.relay.org/v1",
            "https://api.relay.org/v1?key=0123456789abcdef",
            "https://app.relay.org/cb#access_token=0123456789abcdef",
            r"文件在 C:\Users\ya\Documents\絮语备份.zip",
            r#"{"path":"C:\\Users\\ya\\Documents\\a.zip"}"#,
            "文件在 C:/Users/ya/Documents/a.zip",
            r"共享在 \\nas-home\share\备份.zip",
            "放在 /home/ya/notes/secret.txt 里",
            "路径 /data/data/com.xuyu.app/files/db.sqlite",
            "照片 /storage/emulated/0/DCIM/IMG_2026.jpg",
            "她的 /root/.ssh/id_rsa 不要动",
        ] {
            assert!(scan(text).has_hits(), "应命中：{text}");
        }
    }

    #[test]
    fn clean_persona_story_and_placeholders_do_not_hit() {
        for text in [
            "她是旧书店老板，性格温柔，喜欢在雨天煮茶。开场白：你来啦，今天想聊点什么？",
            "他说密码是青梅竹马的生日，密钥藏在老宅的第三块砖下。",
            "任务编号 task-20251225，sk 是滑板的意思，bearer 是持票人的意思。",
            "示例：api_key = \"your-api-key-here\"，password: xxxxxxxx",
            "示例 key：sk-xxxxxxxxxxxxxxxxxxxx，Bearer xxxxxxxxxxxxxxxx",
            "文档示例 AKIAIOSFODNN7EXAMPLE 不要当真",
            "示例地址 https://user:password@example.com/v1",
            "回到 /home 页面，点 C:\\ 盘根目录看看（只有一个层级不算路径泄漏）。",
            "她把 token 换成了纪念币，secret 是他们之间的暗号。",
            "password is correcthorsebatterystaple 是个梗",
        ] {
            assert!(!scan(text).has_hits(), "不应命中：{text} -> {:?}", scan(text));
        }
    }

    #[test]
    fn placeholder_tightening_keeps_real_passwords() {
        assert!(scan("password: yourmom12345").has_hits());
        assert!(scan("password: nullpointer99").has_hits());
    }

    #[test]
    fn overlapping_shapes_count_once_and_preview_hides_value() {
        let r = scan("api_key=sk-AbCdEfGh1234567890xyz");
        assert_eq!(r.total, 1);
        assert!(!r.findings[0].preview.contains("AbCdEfGh"));
        let r = scan("密码：hunter2hunter2");
        assert_eq!(r.findings[0].preview, "密码：…r2");
    }

    #[test]
    fn duplicates_merge_and_gate_stops_at_first() {
        let text = "key sk-AbCdEfGh1234567890xyz ".repeat(20);
        let r = scan(&text);
        assert_eq!(r.total, 20);
        assert_eq!(r.findings.len(), 1);
        assert_eq!(r.findings[0].count, 20);

        let mut gate = ExportScanReport::gate();
        scan_text("测试", &text, &mut gate);
        assert_eq!(gate.total, 1);
        assert!(gate.truncated);
    }
}

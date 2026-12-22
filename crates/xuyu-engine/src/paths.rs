//! M5 修复轮 P1-22：资产文件名防路径穿越。
//! 动态图片 / 头像 / 聊天背景等资产的文件名来自数据库或导入数据，join 前必须校验：
//! 只接受纯文件名（拒绝路径分量、`..`、盘符与反斜杠），join 后仍须落在指定目录内。

use std::path::{Path, PathBuf};

/// 纯文件名校验：不含路径分量、`..`、盘符与反斜杠。
pub fn safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.len() <= 255
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && !name.chars().any(|c| c.is_control())
}

/// 校验并拼接：名字非法或拼接后跳出 base 目录一律 None（调用方回退/跳过该资产）。
pub fn safe_join(base: &Path, name: &str) -> Option<PathBuf> {
    if !safe_asset_name(name) {
        return None;
    }
    let joined = base.join(name);
    if joined.parent() == Some(base) {
        Some(joined)
    } else {
        None
    }
}

/// 允许一层或多层相对子路径的校验拼接（如 `avatars/x.jpg`）：
/// 拒绝绝对路径、盘符、反斜杠与 `\0`，规范化（解析 `..`/`.`）后必须仍在 base 下。
pub fn safe_join_rel(base: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty()
        || rel.starts_with('/')
        || rel.contains('\\')
        || rel.contains(':')
        || rel.contains('\0')
    {
        return None;
    }
    let joined = base.join(rel);
    use std::path::Component;
    let mut norm = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::ParentDir => {
                norm.pop();
            }
            Component::CurDir => {}
            other => norm.push(other),
        }
    }
    // 必须严格位于 base 之下：rel="." / "a/.." 规范化后等于 base 本身，
    // 返回目录会让读/写资产的调用方拿到目录而非文件。
    if norm != base && norm.starts_with(base) {
        Some(norm)
    } else {
        None
    }
}

/// 写入前检查 base 到 target 之间已存在的每一级组件都不是 symlink：
/// 词法规范化挡不住预置链接（moments/sub -> /etc），写入会跟随出数据目录。
/// target 本身已存在且为 symlink 时同样拒绝。
pub fn ensure_no_symlink_components(base: &Path, target: &Path) -> bool {
    if std::fs::symlink_metadata(base)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return false;
    }
    let Ok(rel) = target.strip_prefix(base) else {
        return false;
    };
    let mut cur = base.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if m.file_type().is_symlink() => return false,
            Ok(_) => {}
            Err(_) => break, // 后续组件尚不存在，无链接可跟随
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_rejects_traversal_and_accepts_plain_names() {
        let base = Path::new("/data/moments");
        assert!(safe_join(base, "img_1.jpg").is_some());
        assert!(safe_join(base, "../secret").is_none());
        assert!(safe_join(base, "a/../../b").is_none());
        assert!(safe_join(base, "C:\\windows\\x").is_none());
        assert!(safe_join(base, "").is_none());
        assert!(safe_join(base, "a\\b").is_none());
    }

    #[test]
    fn safe_join_rel_allows_subdir_but_blocks_escape() {
        let base = Path::new("/data");
        assert!(safe_join_rel(base, "avatars/x.jpg").is_some());
        assert!(safe_join_rel(base, "avatars/../x.jpg").is_some());
        assert!(safe_join_rel(base, "../etc/passwd").is_none());
        assert!(safe_join_rel(base, "a/../../etc").is_none());
        assert!(safe_join_rel(base, "/etc/passwd").is_none());
    }
}

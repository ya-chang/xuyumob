//! M5 修复轮 P1-22：资产文件名防路径穿越。
//! 动态图片 / 头像 / 聊天背景等资产的文件名来自数据库或导入数据，join 前必须校验：
//! 只接受纯文件名（拒绝路径分量、`..`、盘符与反斜杠），join 后仍须落在指定目录内。

use std::path::{Path, PathBuf};

/// 纯文件名校验：不含路径分量、`..`、盘符与反斜杠。
pub fn safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && !name.contains('\0')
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
    if norm.starts_with(base) {
        Some(norm)
    } else {
        None
    }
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

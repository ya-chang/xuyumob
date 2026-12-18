// ResponseSplitter.ts → splitter.rs
// 按标点自然断句，用于把流式 delta 切成真人聊天节奏的消息片。

const SPLIT_CHARS: &[char] = &['。', '！', '？', '!', '?', '，', ',', '、', '\n', '～', '…'];

/// 返回切分点（字符数）；无合适切分点时返回 0。
pub fn find_split_point(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    for ch in SPLIT_CHARS {
        if let Some(index) = chars.iter().rposition(|c| c == ch) {
            if index > 0 && index + 1 < chars.len() {
                return index + 1;
            }
        }
    }
    if chars.len() > 30 {
        30
    } else {
        0
    }
}

pub fn split(text: &str) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    let mut remaining = text.to_string();
    loop {
        let point = find_split_point(&remaining);
        if point == 0 {
            if !remaining.is_empty() {
                result.push(remaining);
            }
            break;
        }
        let byte_point = remaining
            .char_indices()
            .nth(point - 1)
            .map(|(index, ch)| index + ch.len_utf8())
            .unwrap_or(remaining.len());
        let part: String = remaining.chars().take(point).collect();
        result.push(part);
        remaining = remaining[byte_point..].to_string();
    }
    result
}

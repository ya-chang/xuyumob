# T3A 桌面互通字段对照表与丢字段清单（M4）

> 转换层实现：`crates/xuyu-engine/src/desktop.rs`（导入 `import_desktop` / 导出 `export_desktop`，
> 桌面仓库零改动）。往返测试：`crates/xuyu-engine/tests/interop.rs`
> `desktop_import_drops_keys_and_keeps_all_nmafc_layers`（NMAFC 记忆不丢 + Key 丢弃）。

## 一、数据域映射（桌面文件 ↔ 移动 SQLite/文件）

| 桌面（数据目录） | 移动 | 说明 |
| --- | --- | --- |
| `characters/<id>/config.yaml`（CharacterConfig） | `friends` 行 | 见字段表 |
| `messages/<id>.json`（RawMessage[]） | `messages` + `conversations` | 按角色 id 对齐 |
| `memory/<id>/**`（SessionMemory：persona/raw/sum/mem） | `memories` 表（0004 meta 列保原参） | NMAFC 三层全收 |
| `moments.json`（MomentEntry[]） | `moments` 行 + `moments/` 图片文件 | dataUrl → 文件引用 |
| `global/models.yaml`（ProviderConfig + DefaultModel） | `providers` 行 + `settings.desktop.default_model` | apiKey 丢弃 |
| `emotions/`、`logs/`、插件状态、窗口/外观设置 | 不迁移 | 丢字段清单 |

## 二、CharacterConfig → friends 字段对照

| 桌面 CharacterConfig | 移动 friends | 备注 |
| --- | --- | --- |
| id | id | 直接映射 |
| name | name | |
| avatar（data URL） | avatar_path | 口径=文件引用与 data URL 共存 |
| persona / traits / promptPacks / catchphrase | persona JSON（persona/traits/promptPacks/catchphrase） | 原样保留 |
| provider / model / temperature / maxTokens | model_binding JSON | |
| api_key | **丢弃**（丢字段清单） | O4B：Key 互通导入时丢弃，恢复后重填 |
| base_url | persona JSON baseUrl | |
| tts_enabled / tts_voice / tts_voice_name / tts_rate / tts_model / tts_voice_design_prompt / tts_clone_audio_name | persona JSON tts 段 | 全保留 |
| created_at / updated_at（RFC3339） | created_at / updated_at（毫秒） | 精确换算（civil 历法） |
| extra（flatten 未知字段） | persona JSON extra | 保留不丢 |

## 三、RawMessage → messages

| 桌面 RawMessage | 移动 messages | 备注 |
| --- | --- | --- |
| id（i64） | id（`dt-<角色>-<id>` 前缀防撞） | |
| r（user/assistant/u/a…） | role（user/assistant/system） | 归一映射 |
| c | content | |
| ts（秒或毫秒） | created_at（毫秒） | >1e12 视为毫秒，否则按秒放大 |
| use（tokens） | total_tokens | |
| lr | meta JSON lr | 原参保留 |

## 四、NMAFC Entry → memories（**记忆不丢**，测试断言）

| 桌面 Entry | 移动 memories | 备注 |
| --- | --- | --- |
| c | content | |
| cat | category | |
| w | weight | |
| imp | importance | |
| k（use_count） | use_count | |
| lr / lu | last_turn / last_used | |
| src_ids | source_message_ids（JSON） | 编号回溯保留 |
| tau / layer（CoreAnchor/ActiveContext/EphemeralState） | layer（0/1/2） | 双向可逆映射 |
| seq / from / to / state | meta JSON（0004 迁移新增列） | 无损往返，导出可还原 |

## 五、MomentEntry → moments

| 桌面 MomentEntry | 移动 moments | 备注 |
| --- | --- | --- |
| id | id（`dm-`/`dtm-` 前缀） | |
| authorName | friend_id（匹配朋友名）/ 空=我 | author_type=user/friend |
| authorAvatar | 不迁移 | 丢字段清单 |
| content | content | |
| images（dataUrl[]） | images JSON 文件引用 + `moments/` 文件 | ≤12MB 落盘 |
| createdAt（秒） | created_at（毫秒） | |

## 六、ProviderConfig → providers

| 桌面 models.yaml | 移动 providers | 备注 |
| --- | --- | --- |
| name / baseUrl | name / base_url | |
| models[] | model + meta.models | |
| supportsCache | meta.supportsCache | |
| apiKey | **丢弃**（key_ref 留空，恢复后重填） | O4B |
| DefaultModel | settings `desktop.default_model` | |

## 七、丢字段清单（不迁移 / 明确丢弃）

1. `CharacterConfig.apiKey`、`ProviderConfig.apiKey`——**互通导入时丢弃**（O4B 硬规则），丢弃计数在导入预览展示（`DroppedFields.api_keys`）。
2. `MomentEntry.authorAvatar`（头像以朋友头像为准）。
3. 桌面插件状态、日志、窗口/外观设置、`emotions/`（表情贴纸）——桌面专属，不迁移（导入预览明示）。
4. 桌面 UI 偏好、聊天背景等未在上表的字段——不迁移。
5. 导出方向：`models.yaml` 的 apiKey 恒为空串（Key 永不出包）；聊天记录不进角色卡导出（角色卡 V2 单独导出通道）。

## 八、导入安全口径

- 导入前自动快照（复用备份快照机制），失败回滚、可手动回滚；
- 冲突二选一：merge（同 id 备份覆盖、新 id 追加；providers 的 key_ref 保留本地）/ overwrite（清空后导入）；
- 备份包与桌面包均逐文件 SHA-256 校验（备份包）/ 解析白名单（桌面包），坏包不动现有数据。

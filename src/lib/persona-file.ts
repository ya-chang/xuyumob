// 人设文件（md/txt）本地解析（1.0.15 B 组）：纯函数、零 Token、零后端改动。
// 产出与 NewFriendPage.draftFromChara 同形 { draft, lorebook }，另带 warnings
// 供预览明示（未识别段并入背景、作息提不到用默认、无关键词条目常驻等）。
// 标题三式：Markdown #/##、「字段名：」行首、【字段名】；同义词表见审计 §3。
import type { FriendInput, LorebookInput } from "./api";

/** 人设文件大小上限 2MB（纯文本足够，防误选大文件读进 WebView 内存）。 */
export const PERSONA_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** 超限返回中文提示，未超限返回 null（与 file-limit.fileTooLarge 同口径文案）。 */
export function personaFileSizeError(size: number): string | null {
  if (!Number.isFinite(size) || size <= PERSONA_FILE_MAX_BYTES) return null;
  const mb = (size / 1024 / 1024).toFixed(1).replace(/\.0$/, "");
  return `人设文件过大（${mb}MB，上限 2MB），已取消读取`;
}

/**
 * 编码解码：UTF-8 优先（fatal，非法序列即失败），失败回退 GBK。
 * 返回实际使用的编码，调用方可在预览标注（GBK 时建议用户核对乱码）。
 */
export function decodePersonaFile(buf: ArrayBuffer | Uint8Array): {
  text: string;
  encoding: "utf-8" | "gbk";
} {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text: text.replace(/^\uFEFF/, ""), encoding: "utf-8" };
  } catch {
    const text = new TextDecoder("gbk").decode(bytes);
    return { text: text.replace(/^\uFEFF/, ""), encoding: "gbk" };
  }
}

/** 文件名去路径去扩展名（无标题纯文本时作名字）。 */
export function nameFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(md|markdown|txt)$/i, "").trim();
}

export interface PersonaFileResult {
  draft: FriendInput;
  lorebook: LorebookInput[];
  warnings: string[];
}

type FieldKey =
  | "name" | "remark" | "signature" | "gender" | "age" | "birthday"
  | "region" | "tags" | "groupName"
  | "personality" | "background" | "speaking" | "relation" | "bottomLine"
  | "greeting" | "examples" | "schedule" | "lorebook";

/** 同义词 → 字段（审计 §3 表 + 常见别名）。键已归一：去空白/星号/尾冒号。 */
const SYNONYMS: Record<string, FieldKey> = {
  名字: "name", 网名: "name", 姓名: "name", 昵称: "name", 名称: "name", name: "name",
  备注: "remark",
  签名: "signature", 一句话: "signature", 一句话签名: "signature", 个性签名: "signature",
  性别: "gender",
  年龄: "age",
  生日: "birthday", 出生日期: "birthday",
  地区: "region", 所在地: "region", 城市: "region",
  标签: "tags",
  分组: "groupName",
  性格: "personality", 人设: "personality", 设定: "personality",
  性格特点: "personality", 人物性格: "personality", 人物设定: "personality",
  背景: "background", 经历: "background", 世界观: "background",
  背景故事: "background", 人物背景: "background", 身世: "background",
  说话方式: "speaking", 语气: "speaking", 口癖: "speaking",
  说话风格: "speaking", 语言风格: "speaking",
  关系: "relation", 与我的关系: "relation", 关系定位: "relation",
  底线: "bottomLine", 禁忌: "bottomLine", 雷区: "bottomLine", 底线与禁忌: "bottomLine",
  开场白: "greeting", 第一句话: "greeting", 开场: "greeting", 第一句: "greeting",
  示例对话: "examples", 对话示例: "examples", 对话样例: "examples", 示例: "examples",
  作息: "schedule", 在线时间: "schedule", 作息时间: "schedule", 在线时段: "schedule",
  世界书: "lorebook", 世界书条目: "lorebook",
};

/** 单值字段：只取首行，其余行并入背景并警告（不静默丢）。 */
const SCALAR_FIELDS: ReadonlySet<FieldKey> = new Set([
  "name", "remark", "signature", "gender", "age", "birthday", "region", "tags", "groupName",
]);

/** 长文本字段：段内「未知标签：」行视为正文（护示例对话的「他：」等），不误切段。 */
const LONG_FIELDS: ReadonlySet<FieldKey> = new Set([
  "personality", "background", "speaking", "relation", "bottomLine", "greeting", "examples",
]);

/** 对话说话人标签：永不当未知段标题。 */
const SPEAKER_LABELS: ReadonlySet<string> = new Set([
  "我", "他", "她", "你", "您", "用户", "AI", "ai", "助手", "系统", "旁白",
]);

function normalizeLabel(raw: string): string {
  return raw.replace(/[\s*_`#]/g, "").replace(/[:：]$/, "");
}

interface Section {
  key: FieldKey | "unknown" | "lorebookEntry";
  /** unknown 段的原标题 / lorebookEntry 的条目标题行 */
  title: string;
  lines: string[];
}

/** 从条目标题行提取（关键词：a,b）与（常驻），返回净标题 + 关键词 + 常驻标记。 */
function parseEntryTitle(raw: string): { title: string; keywords: string[]; constant: boolean } {
  let title = raw.trim();
  let keywords: string[] = [];
  let constant = false;
  const kw = title.match(/[（(]\s*关键词\s*[:：]\s*([^）)]*)[）)]/);
  if (kw) {
    keywords = splitList(kw[1]);
    title = title.replace(kw[0], "").trim();
  }
  if (/[（(]\s*常驻\s*[）)]/.test(title)) {
    constant = true;
    title = title.replace(/[（(]\s*常驻\s*[）)]/g, "").trim();
  }
  return { title: title.replace(/[:：]$/, "").trim(), keywords, constant };
}

function splitList(raw: string): string[] {
  return raw.split(/[,，、;；/|]/).map((s) => s.trim()).filter(Boolean);
}

/** 作息正则提时间：优先 HH:MM 两枚，其次「8点到23点」；提不到返回 null。 */
function parseSchedule(raw: string): { start: string; end: string } | null {
  const pad = (h: number, m: number) =>
    `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const hm = [...raw.matchAll(/(\d{1,2})[:：](\d{2})/g)]
    .map((m) => ({ h: Number(m[1]), m: Number(m[2]) }))
    .filter((t) => t.h < 24 && t.m < 60);
  if (hm.length >= 2) return { start: pad(hm[0].h, hm[0].m), end: pad(hm[1].h, hm[1].m) };
  const dian = [...raw.matchAll(/(早上|上午|凌晨|下午|晚上|夜里|中午)?\s*(\d{1,2})\s*[点时](半|(?:(\d{1,2})\s*分))?/g)]
    .map((m) => {
      let h = Number(m[2]);
      // 「晚上11点」→ 23:00；已写 23 点式不重复加。
      if ((m[1] === "下午" || m[1] === "晚上" || m[1] === "夜里") && h < 12) h += 12;
      return { h, m: m[3] === "半" ? 30 : Number(m[4] ?? 0) };
    })
    .filter((t) => t.h < 24 && t.m < 60);
  if (dian.length >= 2) return { start: pad(dian[0].h, dian[0].m), end: pad(dian[1].h, dian[1].m) };
  return null;
}

/** 空草稿：与 FriendEditPage.emptyFriendDraft 同默认值（lib 不反向依赖 pages）。 */
function emptyDraft(): FriendInput {
  return {
    id: null,
    name: "",
    remark: null,
    avatar: null,
    cover: null,
    signature: null,
    gender: null,
    age: null,
    birthday: null,
    region: null,
    tags: [],
    groupName: null,
    persona: {
      mode: "structured",
      fields: { personality: "", background: "", speaking: "", relation: "", bottomLine: "" },
      text: "",
      greeting: "",
      examples: "",
      systemPromptOverride: "",
      sampling: null,
    },
    schedule: { start: "08:00", end: "22:00" },
  };
}

export function parsePersonaFile(text: string, filename: string): PersonaFileResult {
  const warnings: string[] = [];
  const draft = emptyDraft();
  const lorebook: LorebookInput[] = [];
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

  if (!body.trim()) {
    draft.name = nameFromFilename(filename) || "未命名朋友";
    draft.persona.mode = "text";
    warnings.push("文件内容为空，只取了文件名作名字，请在预览里补人设。");
    return { draft, lorebook, warnings };
  }

  // ---- 切段 ----
  const sections: Section[] = [];
  const preamble: string[] = [];
  let current: Section | null = null;
  let sawHeader = false;
  let nameFromTitle = "";
  let prevBlank = true;

  const pushSection = (key: Section["key"], title: string, inline: string) => {
    current = { key, title, lines: inline ? [inline] : [] };
    sections.push(current);
    sawHeader = true;
  };

  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    // 标题探测用剥掉列表/引用前缀的形态；正文保留原行。
    const probe = line.replace(/^[-*+]\s+/, "").replace(/^>\s?/, "");

    // 世界书段内：### 子标题 / 条目： 起新条目；其余行进当前条目。
    const inLorebook = (current as Section | null)?.key === "lorebook" || (current as Section | null)?.key === "lorebookEntry";

    // 式一：Markdown 标题
    const md = probe.match(/^(#{1,6})\s+(.+)$/);
    if (md) {
      const level = md[1].length;
      const heading = md[2].trim();
      // 「## 性格：温柔」式：冒号前是已知字段则冒号后为段首行。
      const colonAt = heading.search(/[:：]/);
      const headLabel = colonAt > 0 ? normalizeLabel(heading.slice(0, colonAt)) : "";
      const headKey = headLabel ? SYNONYMS[headLabel] : undefined;
      if (headKey === "lorebook" && colonAt > 0) {
        pushSection("lorebookEntry", heading.slice(colonAt + 1).trim(), "");
      } else if (headKey) {
        pushSection(headKey, heading, heading.slice(colonAt + 1).trim());
      } else {
        const key = SYNONYMS[normalizeLabel(heading)];
        if (key) {
          pushSection(key, heading, "");
        } else if (inLorebook && level >= 3) {
          pushSection("lorebookEntry", heading, "");
        } else if (level === 1 && !nameFromTitle && !sections.length) {
          // 一级标题作名字（审计 §3）；其下未分段文字进 preamble。
          nameFromTitle = heading.replace(/[*_`]/g, "").trim();
          current = null;
          sawHeader = true;
        } else {
          pushSection("unknown", heading, "");
        }
      }
      prevBlank = false;
      continue;
    }

    // 式二：【字段名】（可带冒号与同行内容）
    const bracket = probe.match(/^【([^】]{1,20})】\s*[:：]?\s*(.*)$/);
    if (bracket) {
      const key = SYNONYMS[normalizeLabel(bracket[1])];
      if (key) pushSection(key, bracket[1], bracket[2].trim());
      else if (inLorebook) pushSection("lorebookEntry", bracket[1], bracket[2].trim());
      else pushSection("unknown", bracket[1].trim(), bracket[2].trim());
      prevBlank = false;
      continue;
    }

    // 条目：标题（关键词：a,b）——世界书条目行，段外亦可起条目。
    const entryLine = probe.match(/^条目\s*[:：]\s*(.+)$/);
    if (entryLine) {
      pushSection("lorebookEntry", entryLine[1].trim(), "");
      prevBlank = false;
      continue;
    }

    // 式三：「字段名：」行首
    const colon = probe.match(/^([^\s：:，,。；;、]{1,12})\s*[:：]\s?(.*)$/);
    if (colon) {
      const label = normalizeLabel(colon[1]);
      const key = SYNONYMS[label];
      if (key && !(inLorebook && label === "关键词")) {
        // 世界书段内出现已知字段标题 = 世界书段结束，切回普通段。
        pushSection(key, colon[1], colon[2].trim());
        prevBlank = false;
        continue;
      }
      // 未知标签：仅在段首/空行后/单值段后切未知段，长文本段内当正文。
      const maySplit =
        label.length >= 2 && label.length <= 8 &&
        !SPEAKER_LABELS.has(label) &&
        /^[\p{L}\p{N}]+$/u.test(label) &&
        !((current as Section | null) && LONG_FIELDS.has((current as unknown as Section).key as FieldKey)) &&
        (prevBlank || !(current as Section | null) || SCALAR_FIELDS.has((current as unknown as Section).key as FieldKey) || (current as unknown as Section).key === "unknown");
      if (maySplit && !inLorebook) {
        pushSection("unknown", colon[1].trim(), colon[2].trim());
        prevBlank = false;
        continue;
      }
    }

    // 正文行
    if (current as Section | null) (current as unknown as Section).lines.push(rawLine);
    else preamble.push(rawLine);
    prevBlank = line === "";
  }

  // ---- 无标题纯文本：整段进 persona.text，名字取文件名 ----
  if (!sawHeader) {
    draft.name = nameFromFilename(filename) || "未命名朋友";
    draft.persona.mode = "text";
    draft.persona.text = body.trim();
    return { draft, lorebook, warnings };
  }

  // ---- 段落落点 ----
  const extraToBackground: string[] = [];
  const seenScalar = new Set<FieldKey>();

  const appendField = (key: "personality" | "background" | "speaking" | "relation" | "bottomLine", value: string) => {
    if (!value) return;
    const prev = draft.persona.fields[key];
    draft.persona.fields[key] = prev ? `${prev}\n${value}` : value;
  };

  for (const sec of sections) {
    const content = sec.lines.join("\n").trim();
    if (sec.key === "unknown") {
      if (content || sec.title) {
        extraToBackground.push(sec.title ? `${sec.title}：${content}` : content);
        warnings.push(`未识别段落「${sec.title}」已并入背景，可在预览里改。`);
      }
      continue;
    }
    if (sec.key === "lorebook") {
      // 世界书段无子条目标题时：整段作一条，标题取首行（≤20 字）否则「世界书」。
      if (content) {
        const firstLine = content.split("\n")[0].trim();
        const title = firstLine.length <= 20 ? firstLine : "世界书";
        const rest = firstLine.length <= 20 ? content.split("\n").slice(1).join("\n").trim() : content;
        addLorebookEntry(title, rest, warnings, lorebook);
      }
      continue;
    }
    if (sec.key === "lorebookEntry") {
      addLorebookEntry(sec.title, content, warnings, lorebook);
      continue;
    }
    const key = sec.key;
    if (SCALAR_FIELDS.has(key)) {
      if (seenScalar.has(key)) {
        warnings.push(`「${sec.title}」重复出现，已保留第一处。`);
        continue;
      }
      seenScalar.add(key);
      const [first = "", ...restLines] = content.split("\n");
      const value = first.trim();
      const rest = restLines.join("\n").trim();
      if (rest) {
        extraToBackground.push(rest);
        warnings.push(`「${sec.title}」段多余内容已并入背景。`);
      }
      if (!value) continue;
      switch (key) {
        case "name": draft.name = value; break;
        case "remark": draft.remark = value; break;
        case "signature": draft.signature = value; break;
        case "gender": draft.gender = value; break;
        case "region": draft.region = value; break;
        case "groupName": draft.groupName = value; break;
        case "tags": draft.tags = splitList(value.replace(/\s+/g, ",")); break;
        case "age": {
          const n = value.match(/\d{1,3}/);
          if (n) draft.age = Number(n[0]);
          else warnings.push(`年龄「${value}」没读出数字，已留空。`);
          break;
        }
        case "birthday": {
          draft.birthday = value;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            warnings.push(`生日「${value}」不是 YYYY-MM-DD 格式，导入后请在编辑页确认。`);
          }
          break;
        }
        default: break;
      }
      continue;
    }
    if (key === "schedule") {
      const parsed = parseSchedule(content);
      if (parsed) draft.schedule = { ...draft.schedule, ...parsed };
      else warnings.push("作息没读出起止时间，已用默认 08:00–22:00，可在预览/编辑页改。");
      continue;
    }
    if (key === "greeting") {
      draft.persona.greeting = draft.persona.greeting
        ? `${draft.persona.greeting}\n${content}` : content;
      continue;
    }
    if (key === "examples") {
      draft.persona.examples = draft.persona.examples
        ? `${draft.persona.examples}\n${content}` : content;
      continue;
    }
    // 至此 key 只剩五个人设字段（单值/作息/开场白/示例/世界书已在上方分流）。
    appendField(key as "personality" | "background" | "speaking" | "relation" | "bottomLine", content);
  }

  // 标题下/段前未分段文字并入背景（不丢）。
  const preambleText = preamble.join("\n").trim();
  if (preambleText) {
    extraToBackground.unshift(preambleText);
    warnings.push("未分段的开头文字已并入背景，可在预览里改。");
  }
  if (extraToBackground.length) appendField("background", extraToBackground.join("\n"));

  if (!draft.name) draft.name = nameFromTitle;
  if (!draft.name) {
    draft.name = nameFromFilename(filename);
    if (draft.name) warnings.push("文件里没写名字，已用文件名作名字，可在预览里改。");
  }
  if (!draft.name) {
    draft.name = "未命名朋友";
    warnings.push("没读出名字，已暂填「未命名朋友」，请在预览里改。");
  }
  return { draft, lorebook, warnings };
}

/** 世界书条目落点：标题行提关键词/常驻，正文首行「关键词：」亦可；空内容丢弃并警告。 */
function addLorebookEntry(
  rawTitle: string,
  rawContent: string,
  warnings: string[],
  lorebook: LorebookInput[],
) {
  const { title, keywords, constant } = parseEntryTitle(rawTitle);
  let content = rawContent.trim();
  let kws = keywords;
  const kwLine = content.match(/^关键词\s*[:：]\s*(.+)$/m);
  if (kwLine && content.startsWith(kwLine[0])) {
    if (!kws.length) kws = splitList(kwLine[1]);
    content = content.slice(kwLine[0].length).trim();
  }
  if (!content) {
    warnings.push(`世界书条目「${title || "未命名"}」没有内容，已跳过。`);
    return;
  }
  // 无关键词又非常驻声明：常驻注入才不至成为永不触发的死条目，但每轮耗 Token，明示。
  const isConstant = constant || kws.length === 0;
  if (isConstant && !constant) {
    warnings.push(`世界书条目「${title || "未命名"}」无关键词，将常驻注入（每轮耗 Token），可在编辑页补触发词。`);
  }
  lorebook.push({
    id: null,
    title: title || "未命名条目",
    keywords: kws,
    content,
    enabled: true,
    constant: isConstant,
  });
}

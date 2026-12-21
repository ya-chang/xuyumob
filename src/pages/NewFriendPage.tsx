import { Sheet } from "../components/Sheet";
// P08 新建/导入页（G1A/G2A/G3A/G4A/G5B/G6B）：模板创建 / 空白创建 / 导入角色卡。
// 导入 V2 JSON/PNG 先预览再确认；解析失败给明确原因、不产生半成品；
// 导入内容不带任何 API Key / 模型服务信息。打开页面零 Token。
import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import { PageHeader } from "../components/ShellParts";
import { FRIEND_TEMPLATES } from "../data/friendTemplates";
import {
  api,
  roughTokens,
  type CharaCard,
  type FriendInput,
  type LorebookInput,
} from "../lib/api";
import { compressDataUrl } from "../lib/image";
import { formatTokens } from "../lib/num";
import { goBack, navigate, replaceRoute, type TabKey } from "../lib/router";
import { takeFriendPageTab } from "../lib/nav-hint";
import { emptyFriendDraft } from "./FriendEditPage";
import { setPendingDraft } from "../lib/pendingDraft";

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 读文件字节（File.arrayBuffer 缺失时回退 FileReader，兼容旧 WebView）。 */
function readFileBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

/** 角色卡 → 朋友草稿（白名单映射：名字/描述/性格/场景/开场白/示例对话/世界书）。 */
export function draftFromChara(card: CharaCard): { draft: FriendInput; lorebook: LorebookInput[] } {
  const draft = emptyFriendDraft();
  draft.name = card.name;
  draft.tags = card.tags;
  draft.persona = {
    ...draft.persona,
    mode: "structured",
    fields: {
      ...draft.persona.fields,
      personality: card.personality,
      background: [card.description, card.scenario].filter(Boolean).join("\n"),
    },
    greeting: card.firstMes,
    examples: card.mesExample,
    systemPromptOverride: card.systemPrompt,
  };
  const lorebook: LorebookInput[] = card.worldbook.map((w) => ({
    id: null,
    title: w.title,
    keywords: w.keywords,
    content: w.content,
    enabled: w.enabled,
    constant: w.constant,
  }));
  return { draft, lorebook };
}

interface NewFriendPageProps {
  parentTab: TabKey;
}

export function NewFriendPage({ parentTab }: NewFriendPageProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ card: CharaCard; draft: FriendInput; lorebook: LorebookInput[] } | null>(null);
  const [dup, setDup] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // 审计⑨：「导入角色卡」入口直达导入面板（与「新建朋友」路由区分）。
  useEffect(() => {
    if (takeFriendPageTab() === "import") fileInput.current?.click();
  }, []);

  const pickFile = async (file: File) => {
    setImporting(true);
    setImportError(null);
    try {
      const b64 = arrayBufferToBase64(await readFileBuffer(file));
      const card = await api.charaParse(b64);
      const { draft, lorebook } = draftFromChara(card);
      setPreview({ card, draft, lorebook });
    } catch (e) {
      // 解析失败给明确原因（Rust CharaError.message），不产生半成品
      setImportError(String(e));
    } finally {
      setImporting(false);
    }
  };

  const confirmImport = async (mode: "fresh" | "replace" | "copy") => {
    if (!preview || busy) return; // 连点锁：一次导入只落一次库
    setBusy(true);
    try {
      let target = preview.draft;
      // 审计⑪：角色卡头像（PNG 整图 / JSON avatar）经压缩后导入，原图不落库。
      if (!target.avatar && preview.card.avatar) {
        const { full } = await compressDataUrl(preview.card.avatar);
        if (full) target = { ...target, avatar: full };
      }
      if (mode === "fresh") {
        const dupId = await api.friendNameExists(preview.draft.name);
        if (dupId) {
          setDup({ id: dupId, name: preview.draft.name });
          return;
        }
      }
      if (mode === "replace" && dup) target = { ...target, id: dup.id };
      if (mode === "copy" && dup) target = { ...target, name: `${dup.name}(副本)` };
      // 审计⑪：朋友 + 世界书同事务原子落库，失败不留半成品。
      const saved = await api.friendSaveFull(target, preview.lorebook);
      // G6B：导入完成落朋友详情
      replaceRoute(`/friend/${saved.full.id}`);
    } catch (e) {
      setImportError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const overLimitCount = (preview?.card.worldbook ?? []).filter(
    (w) => w.content.length > 500 || w.keywords.some((k) => k.length > 20),
  ).length;
  const personaSummary = [preview?.card.description, preview?.card.personality].filter(Boolean).join(" · ");
  const personaText = [preview?.card.description, preview?.card.personality, preview?.card.scenario].filter(Boolean).join("\n");

  return (
    <section className="secondary-page" data-testid="secondary-P08" data-page-id="P08">
      <PageHeader title="新建朋友" onBack={() => goBack(parentTab)} testId="secondary-header-P08" />
      <div className="page-scroll" data-testid="secondary-scroll-P08">
        <p className="hint-line" data-testid="p08-intro">
          自己设定人设、作息与说话方式；模板只是起点，网名、备注、人设、作息都能改。创建后先绑定模型，才能开始聊天。
        </p>
        <h2 className="section-title">创建方式</h2>
        <div className="entry-list">
          <button type="button" className="provider-row" onClick={() => fileInput.current?.click()} data-testid="p08-import">
            <Icon name="folder-open" size={20} />
            <span className="provider-row__text">
              <span className="provider-row__name">导入角色卡</span>
              <span className="provider-row__meta">高级 · V2 JSON / PNG 格式，导入前先预览；密钥与聊天记录不在角色卡里</span>
            </span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </button>
          <button
            type="button"
            className="provider-row"
            onClick={() => {
              setPendingDraft(emptyFriendDraft());
              navigate("/friend-edit/new");
            }}
            data-testid="p08-blank"
          >
            <Icon name="user" size={20} />
            <span className="provider-row__text">
              <span className="provider-row__name">空白创建</span>
              <span className="provider-row__meta">从零填写基础资料与人设</span>
            </span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".json,.png,application/json,image/png"
          aria-label="选择角色卡文件"
          hidden
          data-testid="p08-file-input"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void pickFile(f);
            e.target.value = "";
          }}
        />

        <h2 className="section-title">从模板创建</h2>
        <div className="template-grid" data-testid="p08-templates">
          {FRIEND_TEMPLATES.map((t) => (
            <button
              type="button"
              key={t.id}
              className="template-card"
              onClick={() => {
                setPendingDraft(t.build());
                navigate("/friend-edit/new");
              }}
              aria-label={`用模板「${t.name}」创建朋友`}
              data-testid={`p08-template-${t.id}`}
            >
              <span className="template-card__ava" aria-hidden="true">{t.name.slice(0, 1)}</span>
              <span className="template-card__name">{t.name}</span>
              <span className="template-card__blurb">{t.blurb}</span>
            </button>
          ))}
        </div>
      </div>

      {importing ? <div className="saving-tip" data-testid="p08-importing">解析角色卡中…</div> : null}

      {importError ? (
        <Sheet onClose={() => setImportError(null)} testId="p08-import-error" closeOnMask={false} title={<>导入失败</>}>
            <p className="form-error">{importError}</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setImportError(null)} data-testid="p08-import-error-ok">
                知道了
              </button>
            </div>
        </Sheet>
      ) : null}

      {preview ? (
        <Sheet onClose={() => setPreview(null)} testId="p08-preview" tall closeOnMask={false} title={<>导入预览</>}>
            <div className="preview-head">
              <span className="avatar-picker" aria-hidden="true">
                {preview.card.avatar ? (
                  <img src={preview.card.avatar} alt="" className="preview-avatar" data-testid="p08-preview-avatar" onError={hideBrokenImg} />
                ) : (
                  <Icon name="user" size={26} />
                )}
              </span>
              <div>
                <p className="preview-name" data-testid="p08-preview-name">{preview.card.name}</p>
                <p className="hint-line">{preview.card.sourceKind === "png" ? "PNG 角色卡" : "JSON 角色卡"}</p>
              </div>
            </div>
            <p data-testid="p08-preview-summary">人设摘要：{personaSummary || "（无）"}</p>
            <p data-testid="p08-preview-tokens">
              粗略估算约 {formatTokens(roughTokens(personaText))} Token（粗略估算，不计量不落库）
              {roughTokens(personaText) > 600 ? <span className="form-error"> 偏长，导入后建议拆到世界书</span> : null}
            </p>
            <div data-testid="p08-preview-worldbook">
              世界书：{preview.card.worldbook.length} 条
              {preview.card.worldbook.length > 0 ? (
                <details data-testid="p08-preview-worldbook-body">
                  <summary>查看条目</summary>
                  <ul className="preview-list">
                    {preview.card.worldbook.map((w, i) => (
                      <li key={i}>
                        {w.title || "（未命名条目）"}
                        {w.keywords.length > 0 ? ` · 触发词：${w.keywords.join("、")}` : " · 常驻"}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
            {overLimitCount > 0 ? (
              <p className="form-error" data-testid="p08-preview-overlimit">
                有 {overLimitCount} 条世界书超过上限（单个触发词 20 字 / 内容 500 字），导入后编辑保存前需缩短。
              </p>
            ) : null}
            {preview.card.tags.length > 0 ? (
              <p data-testid="p08-preview-tags">标签：{preview.card.tags.join("、")}</p>
            ) : null}
            <p data-testid="p08-preview-greeting">开场白：{preview.card.firstMes || "（无）"}</p>
            <div data-testid="p08-preview-examples">
              示例对话：
              {preview.card.mesExample ? (
                <details data-testid="p08-preview-examples-body">
                  <summary>有（点击查看）</summary>
                  <pre className="preview-examples-text">{preview.card.mesExample}</pre>
                </details>
              ) : (
                "无"
              )}
            </div>
            <p className="hint-line">导入内容不带任何 API Key / 模型服务信息；导入后需为朋友单独绑定模型。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setPreview(null)} disabled={busy} data-testid="p08-preview-cancel">
                取消
              </button>
              <button type="button" className="primary-button" onClick={() => void confirmImport("fresh")} disabled={busy} data-testid="p08-preview-confirm">
                {busy ? "导入中…" : "确认导入"}
              </button>
            </div>
        </Sheet>
      ) : null}

      {dup ? (
        <Sheet onClose={() => setDup(null)} testId="p08-dup-dialog" closeOnMask={false} title={<>已有同网名朋友「{dup.name}」</>}>
            <div className="leave-actions">
              <button type="button" className="primary-button" disabled={busy} onClick={() => void confirmImport("replace")} data-testid="p08-dup-replace">
                覆盖（用导入内容替换他）
              </button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => void confirmImport("copy")} data-testid="p08-dup-copy">
                存为副本
              </button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => setDup(null)} data-testid="p08-dup-cancel">
                取消
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}

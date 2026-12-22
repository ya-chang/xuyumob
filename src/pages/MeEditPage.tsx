import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
import { Icon } from "../components/Icon";
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { PageHeader } from "../components/ShellParts";
import { api, socialApi, type MeProfile } from "../lib/api";
import { ImageCropper } from "../components/ImageCropper";
import { forceLeave, goBack, setLeaveGuard, type LeaveIntent } from "../lib/router";
import { Avatar } from "./TabPages";

/**
 * P04 编辑资料（J5A：独立二级页，昵称/头像/签名，本地保存零 Token）。
 * 定版 Demo 另有「拍自己时的后缀」，后端 MeProfile 无对应字段，不做假设置。
 */
export function MeEditPage(): ReactElement {
  const [profile, setProfile] = useState<MeProfile>({ name: "我", avatar: null, signature: "" });
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  // M9②：拍自己时的后缀（全局设置 me.pat_suffix，随备份走 settings 表，聊天页拍一拍消费）
  const [patSuffix, setPatSuffix] = useState("");
  const patBase = useRef("");
  const [toast, setToast] = useToast();
  // M3 审计⑫：未保存返回三选一守卫（保存并退出 / 不保存退出 / 继续编辑）
  const baseline = useRef<MeProfile | null>(null);
  const [confirmLeave, setConfirmLeave] = useState<LeaveIntent | null>(null);
  const dirty =
    baseline.current != null &&
    (profile.name !== baseline.current.name ||
      profile.avatar !== baseline.current.avatar ||
      profile.signature !== baseline.current.signature ||
        patSuffix !== patBase.current);

  const load = () => {
    setLoadError(false);
    void socialApi
      .meProfileGet()
      .then((p) => {
        const next = p ?? { name: "我", avatar: null, signature: "" };
        baseline.current = next;
        setProfile(next);
        setLoaded(true);
      })
      .catch(() => setLoadError(true));
    // M9②：拍自己后缀（settings 独立取，失败不阻塞资料加载）
    void api
      .settingGet("me.pat_suffix")
      .then((s) => {
        const v = s ?? "";
        patBase.current = v;
        setPatSuffix(v);
      })
      .catch(() => undefined);
  };

  useEffect(load, []);


  useEffect(() => {
    setLeaveGuard((intent) => {
      if (!dirty) return true;
      setConfirmLeave(intent);
      return false;
    });
    return () => setLeaveGuard(null);
  }, [dirty]);

  // 头像裁剪（方形）：选图先进裁剪组件，确认后才写入资料草稿
  const [cropFile, setCropFile] = useState<File | null>(null);

  const save = async (): Promise<boolean> => {
    if (saving || !loaded) return false;
    if (!profile.name.trim()) {
      setToast("昵称不能为空");
      return false;
    }
    setSaving(true);
    try {
      const next = { ...profile, name: profile.name.trim() };
      await socialApi.meProfileSet(next);
      await api.settingSet("me.pat_suffix", patSuffix);
      patBase.current = patSuffix;
      baseline.current = next;
      setProfile(next);
      return true;
    } catch (e) {
      setToast(String(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="secondary-page" data-testid="me-edit-page">
      <div className="page-scroll">
              <PageHeader
          title="编辑资料"
          onBack={() => goBack("me")}
          testId="me-edit-header"
          right={
            <button
              type="button"
              className="text-button"
              disabled={saving || !loaded}
              onClick={async () => {
                if (await save()) {
                  setToast("已保存");
                  setTimeout(() => forceLeave({ kind: "back" }), 400);
                }
              }}
              data-testid="me-edit-save"
            >
              {saving ? "保存中…" : "保存"}
            </button>
          }
        />
        {loadError ? (
          <div className="state-card" data-testid="me-edit-error">
            <p>资料加载失败</p>
            <p className="state-card__hint">已输入内容不会被覆盖，可重试加载。</p>
            <button type="button" className="ghost-button" onClick={load} data-testid="me-edit-retry">
              重试
            </button>
          </div>
        ) : !loaded ? (
          <div className="skeleton-list" data-testid="me-edit-loading" aria-label="加载中">
            <div className="skeleton-row" />
            <div className="skeleton-row" />
          </div>
        ) : (
          <>
            <label className="me-avatar-edit">
              <Avatar src={profile.avatar} name={profile.name} size={72} />
              <span className="me-avatar-edit__hint">点击更换头像（可裁剪，本地处理，原图不外发）</span>
              <input
                type="file"
                accept="image/*"
                aria-label="更换头像"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  if (f) setCropFile(f);
                }}
              />
            </label>

            <label className="field">
              <span className="field__label">昵称</span>
              <input
                className="field__input"
                type="text"
                value={profile.name}
                maxLength={40}
                placeholder="你的昵称"
                onChange={(e) => setProfile((p) => ({ ...p, name: e.target.value }))}
                data-testid="me-edit-name"
              />
            </label>

            <label className="field">
              <span className="field__label">个性签名（{profile.signature.length}/120）</span>
              <textarea
                className="field__input field__input--area"
                rows={3}
                value={profile.signature}
                maxLength={120}
                placeholder="这个人很酷，什么都没写"
                onChange={(e) => setProfile((p) => ({ ...p, signature: e.target.value }))}
                data-testid="me-edit-signature"
              />
            </label>
            {/* M9②：拍自己时的后缀（settings.me.pat_suffix；聊天页「你拍了拍自己＋后缀」消费） */}             <label className="field">               <span className="field__label">拍自己时的后缀</span>               <input                 className="field__input"                 type="text"                 value={patSuffix}                 maxLength={16}                 placeholder="的肩膀（默认）"                 onChange={(e) => setPatSuffix(e.target.value)}                 data-testid="me-edit-pat-suffix"               />               <span className="hint-line">拍一拍自己时显示成「你拍了拍自己＋这里」，留空用默认「的肩膀」。随备份一起走。</span>             </label>
            <p className="hint-line">资料只保存在本机，没有账号，也没有云同步。</p>
          </>
        )}
      </div>

      {/* 底部保存大钮（定版编辑资料：顶栏保存 + 底部大钮双入口） */}
      <div className="me-edit-footer">
        <button
          type="button"
          className="primary-button me-edit-footer__save"
          disabled={saving || !loaded}
          data-testid="me-edit-save-bottom"
          onClick={async () => {
            if (await save()) {
              setToast("已保存");
              setTimeout(() => forceLeave({ kind: "back" }), 400);
            }
          }}
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>

      {cropFile ? (
        <ImageCropper
          file={cropFile}
          aspect="square"
          title="裁剪头像"
          onCancel={() => setCropFile(null)}
          onConfirm={(dataUrl) => {
            setProfile((p) => ({ ...p, avatar: dataUrl }));
            setCropFile(null);
          }}
        />
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="me-edit-toast">
          {toast}
        </div>
      ) : null}

      {confirmLeave ? (
        // 审计⑫：未保存返回三选一（保存并退出 / 不保存退出 / 继续编辑）
        <Sheet onClose={() => setConfirmLeave(null)} testId="me-edit-leave-dialog" closeOnMask={false} title={<>有未保存的修改</>}>
            <p className="hint-line">离开前要保存资料的修改吗？</p>
            <div className="leave-actions">
              <button
                type="button"
                className="primary-button"
                disabled={saving}
                data-testid="me-edit-leave-save"
                onClick={async () => {
                  const intent = confirmLeave;
                  if (await save()) {
                    setConfirmLeave(null);
                    setToast("已保存");
                    forceLeave(intent);
                  }
                }}
              >
                <Icon name="save" size={20} />
                保存并退出
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={saving}
                data-testid="me-edit-leave-discard"
                onClick={() => {
                  const intent = confirmLeave;
                  setConfirmLeave(null);
                  forceLeave(intent);
                }}
              >
                <Icon name="trash-2" size={20} />
                不保存退出
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="me-edit-leave-stay"
                onClick={() => setConfirmLeave(null)}
              >
                <Icon name="pencil" size={20} />
                继续编辑
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}

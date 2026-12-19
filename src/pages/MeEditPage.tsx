import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { PageHeader } from "../components/ShellParts";
import { socialApi, type MeProfile } from "../lib/api";
import { compressImage } from "../lib/image";
import { forceLeave, goBack, setLeaveGuard, type LeaveIntent } from "../lib/router";
import { Avatar } from "./TabPages";
import "../styles/social.css";

/** P04 编辑资料（J5A：独立二级页，名字/头像/签名，本地保存零 Token）。 */
export function MeEditPage(): ReactElement {
  const [profile, setProfile] = useState<MeProfile>({ name: "我", avatar: null, signature: "" });
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  // M3 审计⑫：未保存返回三选一守卫（保存并退出 / 不保存退出 / 继续编辑）
  const baseline = useRef<MeProfile | null>(null);
  const [confirmLeave, setConfirmLeave] = useState<LeaveIntent | null>(null);
  const dirty =
    baseline.current != null &&
    (profile.name !== baseline.current.name ||
      profile.avatar !== baseline.current.avatar ||
      profile.signature !== baseline.current.signature);

  useEffect(() => {
    void socialApi
      .meProfileGet()
      .then((p) => {
        const next = p ?? { name: "我", avatar: null, signature: "" };
        baseline.current = next;
        setProfile(next);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setLeaveGuard((intent) => {
      if (!dirty) return true;
      setConfirmLeave(intent);
      return false;
    });
    return () => setLeaveGuard(null);
  }, [dirty]);

  const pickAvatar = async (file: File | null) => {
    if (!file) return;
    const { full } = await compressImage(file);
    if (full) setProfile((p) => ({ ...p, avatar: full }));
  };

  const save = async (): Promise<boolean> => {
    if (saving) return false;
    if (!profile.name.trim()) {
      setToast("名字不能为空");
      return false;
    }
    setSaving(true);
    try {
      await socialApi.meProfileSet({ ...profile, name: profile.name.trim() });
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
      <PageHeader
        title="编辑资料"
        onBack={() => goBack("me")}
        testId="me-edit-header"
        right={
          <button
            type="button"
            className="send-button"
            disabled={saving}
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
      <div className="page-scroll">
        <label className="me-avatar-edit">
          <Avatar src={profile.avatar} name={profile.name} size={72} />
          <span className="me-avatar-edit__hint">点击更换头像（本地处理，原图不外发）</span>
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void pickAvatar(e.target.files?.[0] ?? null);
              e.target.value = "";
            }}
          />
        </label>

        <label className="form-field">
          <span className="form-label">名字</span>
          <input
            className="text-input"
            type="text"
            value={profile.name}
            onChange={(e) => setProfile((p) => ({ ...p, name: e.target.value }))}
            data-testid="me-edit-name"
          />
        </label>

        <label className="form-field">
          <span className="form-label">个性签名</span>
          <textarea
            className="text-area"
            rows={3}
            value={profile.signature}
            placeholder="这个人很酷，什么都没写"
            onChange={(e) => setProfile((p) => ({ ...p, signature: e.target.value }))}
            data-testid="me-edit-signature"
          />
        </label>
      </div>

      {toast ? (
        <div className="toast" role="status" data-testid="me-edit-toast">
          {toast}
        </div>
      ) : null}

      {confirmLeave ? (
        // 审计⑫：未保存返回三选一（保存并退出 / 不保存退出 / 继续编辑）
        <div className="sheet-mask" data-testid="me-edit-leave-dialog" onClick={() => setConfirmLeave(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">资料还没保存</h2>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                onClick={() => setConfirmLeave(null)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="me-edit-leave-discard"
                onClick={() => {
                  const intent = confirmLeave;
                  setConfirmLeave(null);
                  forceLeave(intent);
                }}
              >
                不保存退出
              </button>
              <button
                type="button"
                className="primary-button"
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
                保存并退出
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

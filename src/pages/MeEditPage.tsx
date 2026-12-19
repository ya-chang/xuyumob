import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { PageHeader } from "../components/ShellParts";
import { socialApi, type MeProfile } from "../lib/api";
import { compressImage } from "../lib/image";
import { goBack } from "../lib/router";
import { Avatar } from "./TabPages";
import "../styles/social.css";

/** P04 编辑资料（J5A：独立二级页，名字/头像/签名，本地保存零 Token）。 */
export function MeEditPage(): ReactElement {
  const [profile, setProfile] = useState<MeProfile>({ name: "我", avatar: null, signature: "" });
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    void socialApi
      .meProfileGet()
      .then((p) => {
        if (p) setProfile(p);
      })
      .catch(() => undefined);
  }, []);

  const pickAvatar = async (file: File | null) => {
    if (!file) return;
    const { full } = await compressImage(file);
    if (full) setProfile((p) => ({ ...p, avatar: full }));
  };

  const save = async () => {
    if (saving) return;
    if (!profile.name.trim()) {
      setToast("名字不能为空");
      return;
    }
    setSaving(true);
    try {
      await socialApi.meProfileSet({ ...profile, name: profile.name.trim() });
      setToast("已保存");
      setTimeout(() => goBack("me"), 400);
    } catch (e) {
      setToast(String(e));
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
            onClick={() => void save()}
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
    </section>
  );
}

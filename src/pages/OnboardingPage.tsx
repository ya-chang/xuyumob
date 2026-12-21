/**
 * 首次启动引导（定版 Demo onboarding 屏）：一屏三步
 * 建朋友 → 绑模型 → 开始聊天。仅首次启动展示（localStorage 标记）。
 */
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { HOME_PATH, navigate } from "../lib/router";

const FLAG = "xuyu.onboarding.done";

export const onboardingDone = (): boolean => {
  try {
    return localStorage.getItem(FLAG) === "1";
  } catch {
    return true; // 存储不可用时不重复打扰
  }
};

const STEPS: Array<{ title: string; line: string }> = [
  {
    title: "创建第一位朋友",
    line: "从模板开始，或导入角色卡；网名、备注、人设、作息都能改。",
  },
  {
    title: "绑定模型",
    line: "每位朋友单独绑定，没有全局默认；密钥只存本机安全区。",
  },
  {
    title: "开始聊天",
    line: "Token 只认接口真实用量，上下文占用在输入框上方实时可见。",
  },
];

export function OnboardingPage(): ReactElement {
  const finish = (path: string) => {
    try {
      localStorage.setItem(FLAG, "1");
    } catch {
      // 忽略
    }
    navigate(path);
  };

  return (
    <section className="onboarding" data-testid="page-onboarding" aria-label="新手引导">
      <div className="onboarding__body onboarding__body--steps">
        <div className="state-illustration" aria-hidden="true">
          <Icon name="message-circle" size={34} />
        </div>
        <h1 className="onboarding__title">欢迎来到絮语</h1>
        <p className="onboarding__line">
          这里的朋友由你设定人设与作息。数据只保存在本机，没有账号，也没有云同步。
        </p>
        <ol className="onboarding__steps">
          {STEPS.map((s, i) => (
            <li className="onboarding__step" key={s.title} data-testid={`onboarding-step-${i + 1}`}>
              <span className="onboarding__step-num" aria-hidden="true">
                {i + 1}
              </span>
              <span className="onboarding__step-text">
                <span className="onboarding__step-title">{s.title}</span>
                <span className="onboarding__step-line">{s.line}</span>
              </span>
            </li>
          ))}
        </ol>
      </div>
      <div className="onboarding__actions onboarding__actions--stack">
        <button
          type="button"
          className="primary-button"
          data-testid="onboarding-done"
          onClick={() => finish("/friend-new")}
        >
          创建第一位朋友
        </button>
        <button
          type="button"
          className="ghost-button"
          data-testid="onboarding-model"
          onClick={() => finish("/model-service")}
        >
          先添加模型服务
        </button>
        <button
          type="button"
          className="text-button"
          data-testid="onboarding-skip"
          onClick={() => finish(HOME_PATH)}
        >
          稍后再说
        </button>
      </div>
    </section>
  );
}

export default OnboardingPage;

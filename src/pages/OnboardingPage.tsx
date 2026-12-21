/**
 * 首次启动引导（M8 新增 · Demo 第 18 屏 onboarding）。
 * 三步：欢迎 → 本地优先承诺 → 开始使用。仅首次启动展示（localStorage 标记）。
 */
import { useState } from "react";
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

const STEPS: Array<{ icon: "user" | "database" | "message-circle"; title: string; lines: string[] }> = [
  {
    icon: "user",
    title: "认识你的 AI 朋友",
    lines: ["通讯录里的联系人不是真人，而是你亲自设定人设的 AI 朋友。", "私聊、动态与记忆会随时间积累你们的关系。"],
  },
  {
    icon: "database",
    title: "本地优先，轻量省 Token",
    lines: ["全部数据存在这台手机里：人设、记忆、聊天记录。", "Token 只花在对话本身，记忆与摘要由引擎自动整理。"],
  },
  {
    icon: "message-circle",
    title: "开始吧",
    lines: ["先去模型服务页配置一个 OpenAI 兼容接口，", "然后新建一位朋友，发第一条消息。"],
  },
];

export function OnboardingPage(): ReactElement {
  const [step, setStep] = useState(0);
  const s = STEPS[step];
  const finish = () => {
    try {
      localStorage.setItem(FLAG, "1");
    } catch {
      // 忽略
    }
    navigate(HOME_PATH);
  };

  return (
    <section className="onboarding" data-testid="page-onboarding" aria-label="新手引导">
      <div className="onboarding__body">
        <div className="state-illustration" aria-hidden="true">
          <Icon name={s.icon} size={34} />
        </div>
        <h1 className="onboarding__title">{s.title}</h1>
        {s.lines.map((l) => (
          <p className="onboarding__line" key={l.slice(0, 12)}>
            {l}
          </p>
        ))}
        <div className="onboarding__dots" aria-hidden="true">
          {STEPS.map((_, i) => (
            <span key={i} className={`onboarding__dot${i === step ? " onboarding__dot--on" : ""}`} />
          ))}
        </div>
      </div>
      <div className="onboarding__actions">
        {step > 0 ? (
          <button type="button" className="ghost-button" data-testid="onboarding-prev" onClick={() => setStep((v) => v - 1)}>
            上一步
          </button>
        ) : null}
        {step < STEPS.length - 1 ? (
          <button type="button" className="primary-button" data-testid="onboarding-next" onClick={() => setStep((v) => v + 1)}>
            下一步
          </button>
        ) : (
          <button type="button" className="primary-button" data-testid="onboarding-done" onClick={finish}>
            开始使用
          </button>
        )}
      </div>
    </section>
  );
}

export default OnboardingPage;

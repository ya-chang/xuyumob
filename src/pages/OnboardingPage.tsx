/**
 * 首次启动引导（定版 Demo onboarding 屏）：一屏三步
 * 建朋友 → 绑模型 → 开始聊天。仅全新安装展示一次（标记双写
 * localStorage + 后端 settings，随备份；见 lib/onboarding）。
 * 看过即算完成：页面一展示就落标记，返回/跳过/杀进程都不再
 * 自动出现；没建角色也能直接进主界面，不以创建角色为门槛。
 */
import { useEffect, type ReactElement } from "react";
import { PageHeader } from "../components/ShellParts";
import { goBack, navigate } from "../lib/router";
import { markOnboardingDone } from "../lib/onboarding";

export { onboardingDone } from "../lib/onboarding";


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
  // 看过一次就永久不再自动出现：展示即双写标记，不等用户点按钮——
  // 旧版只在点「创建朋友/添加模型」时落标记，返回或杀进程后
  // 下次冷启动还会再弹，除非先创建角色（用户 2026-12-23 反馈）。
  useEffect(() => {
    markOnboardingDone();
  }, []);

  const finish = (path: string) => {
    markOnboardingDone();
    navigate(path);
  };

  return (
    <section className="onboarding" data-testid="page-onboarding" aria-label="新手引导">
      <PageHeader
        title="欢迎来到絮语"
        onBack={() => {
          markOnboardingDone();
          goBack("me");
        }}
        testId="onboarding-header"
      />
      <div className="onboarding__body onboarding__body--steps">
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
                <span className="onboarding__step-title">{i + 1} · {s.title}</span>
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
          className="ghost-button"
          data-testid="onboarding-skip"
          onClick={() => finish("/messages")}
        >
          先逛逛
        </button>
      </div>
    </section>
  );
}

export default OnboardingPage;

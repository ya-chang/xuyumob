/**
 * 全局错误边界（异常兜底）：任何页面渲染异常不白屏——
 * 显示紧凑错误卡与「重新加载」恢复入口；错误信息仅本地展示，不含 Key/聊天内容。
 */
import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // 关键路径异常本地留痕（控制台，不落盘敏感内容）
    console.error("[xuyu] 页面渲染异常:", error.message);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="error-boundary" data-testid="error-boundary" role="alert">
          <div className="error-boundary__card">
            <p className="error-boundary__title">页面出了点问题</p>
            <p className="error-boundary__hint">刚才的操作没有完成，你的数据不受影响。</p>
            <button type="button" className="primary-button" data-testid="error-boundary-retry" onClick={this.reset}>
              重新加载此页
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

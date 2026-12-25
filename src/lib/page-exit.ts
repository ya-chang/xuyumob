// 二级页返回退出转场纯逻辑（优化版，见 transition-exit REPORT）。
// 判定只在 router.emit 做一次，结果以 PageExit 随 NavState 下发：
// 吞没锁（router）与离场宿主（PageExitHost）共用同一 until 截止时刻，
// 不再各自判定/各自计时（原 stage 双算 decide+matchMedia、锁与卸载
// 时钟差一个渲染帧、reduced-motion 中途切换时锁与保留不一致）。

/** 退出滑出时长，与 social.css page-push-out 0.28s 必须同值。 */
export const PAGE_EXIT_MS = 280;

/** 导航方向：pop = 返回语义，唯一触发退出动画。 */
export type NavDirection = "init" | "push" | "pop" | "replace" | "tab";

/** 与 router.Route 结构兼容的最小形状（避免反向依赖 router）。 */
export type RouteLike =
  | { kind: "tab"; tab: string }
  | { kind: "secondary"; path: string; pageId: string };

export function routeIdentity(route: RouteLike): string {
  return route.kind === "tab" ? `tab:${route.tab}` : `sec:${route.path}`;
}

/** 页面实例 key：身份+入场 seq。离场宿主沿用入场 key，子树不重挂载。 */
export function pageInstanceKey(route: RouteLike, seq: number): string {
  return `${routeIdentity(route)}#${seq}`;
}

/** 是否候选退出（不含 reduced-motion，调用方短路后再查，见 router.emit）。 */
export function shouldExitPage(
  from: RouteLike | null,
  to: RouteLike,
  direction: NavDirection,
): boolean {
  return (
    direction === "pop" &&
    from !== null &&
    from.kind === "secondary" &&
    routeIdentity(from) !== routeIdentity(to)
  );
}

// MediaQueryList 只建一次并缓存：原 stage 每次 emit 都 matchMedia()+bind
// 新建对象（Tab 切换也查），现仅候选 pop 时读一次 .matches。
let reducedMql: MediaQueryList | null | undefined;
function getReducedMql(): MediaQueryList | null {
  if (reducedMql === undefined) {
    reducedMql =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
  }
  return reducedMql;
}

/** matchMediaFn 仅供单测注入；生产走缓存的 MediaQueryList。 */
export function reducedMotion(
  matchMediaFn?: (query: string) => { matches: boolean },
): boolean {
  try {
    return matchMediaFn
      ? matchMediaFn("(prefers-reduced-motion: reduce)").matches
      : (getReducedMql()?.matches ?? false);
  } catch {
    return false;
  }
}

/** 滑出中途开启 reduced-motion 时立即收尾（否则 CSS 动画停、宿主静态盖住落点页到截止）。 */
export function onReducedMotionChange(
  fn: (reduced: boolean) => void,
): () => void {
  const mql = getReducedMql();
  if (!mql || typeof mql.addEventListener !== "function") return () => undefined;
  const handler = () => fn(mql.matches);
  mql.addEventListener("change", handler);
  return () => mql.removeEventListener("change", handler);
}

/** 一次退出滑出的全部状态：离场路由、宿主 key、统一截止时刻、起始导航 seq。
 *  startedSeq 用于区分拦截器/守卫属于离场页（< startedSeq）还是落点页
 *  （>= startedSeq，滑出期内新开弹层的返回不被误吞）。 */
export interface PageExit<R extends RouteLike = RouteLike> {
  route: R;
  key: string;
  /** performance.now() 口径的截止时刻；锁与卸载共用，不再各计 280ms。 */
  until: number;
  startedSeq: number;
}

export function isExitActive(
  exit: PageExit | null,
  now: number = performance.now(),
): boolean {
  return exit !== null && now < exit.until;
}

/**
 * 首启降门槛纯函数层（P12 / Onboarding 共用）：拿 Key 向导步骤、
 * 连通性自检清单、粘贴拆分、地址补全、错误人话翻译。不预置任何中转地址。零请求、零 Token、不存任何 Key——
 * Key 只在用户粘贴的当下被拆到输入框，随后仍只进 Rust/Keystore。
 * 地址口径与 Rust providers.rs 对齐：公网强制 https、私网 http 需显式勾选、
 * 不接受 user:pass@ / ?api_key= 内嵌凭据形态。
 */

/** 私网/回环主机字面判定（前端提示用近似，与 Rust is_private_host 同向，宁严勿松）。 */
export function isPrivateHostLike(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") && h.includes(":") || h.startsWith("fd") && h.includes(":")) return true;
  return (
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
    h === "0.0.0.0"
  );
}

export type NormalizedBaseUrl =
  | { ok: true; url: string; host: string; privateHttp: boolean }
  | { ok: false; message: string };

/**
 * 把用户粘贴的各种地址形态收敛成可保存的 baseUrl：
 * 没写协议自动补（公网 https / 私网 http）、粘了完整端点
 * （…/v1/chat/completions、…/v1/models）自动截回 base、去尾斜杠与空白。
 * 收敛不了时给一句人话，不把 Rust 原始报错直接甩给首启用户。
 */
export function normalizeQuickBaseUrl(raw: string): NormalizedBaseUrl {
  const trimmed = raw.replace(/\s+/g, "");
  if (!trimmed) {
    return { ok: false, message: "还差接口地址：把服务商给你的接口地址粘贴进来，一般长这样 https://…/v1" };
  }
  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    const hostPart = candidate.split("/")[0].split(":")[0];
    candidate = `${isPrivateHostLike(hostPart) ? "http" : "https"}://${candidate}`;
  }
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return { ok: false, message: "这个地址看不懂：请粘贴完整地址，一般长这样 https://…/v1，不要带中文或空格" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, message: "地址要以 https:// 开头（局域网本地服务才用 http://）" };
  }
  if (!u.hostname) {
    return { ok: false, message: "地址里缺少域名：请粘贴完整地址，一般长这样 https://…/v1" };
  }
  if (u.username || u.password) {
    return { ok: false, message: "地址里不要带账号密码（@ 前面那段）：只粘 https://…/v1 这部分，Key 粘到下面 Key 框" };
  }
  if (u.search || u.hash) {
    return { ok: false, message: "地址里不要带 ? 后面的参数：只粘 https://…/v1 这部分，Key 粘到下面 Key 框" };
  }
  const privateHttp = u.protocol === "http:" && isPrivateHostLike(u.hostname);
  if (u.protocol === "http:" && !privateHttp) {
    return { ok: false, message: "公网地址必须用 https：把开头的 http:// 改成 https:// 再试（Key 明文走 http 会被窃听）" };
  }
  // 粘了完整端点时截回 base：…/chat/completions、…/models 都不是 baseUrl 本身
  let path = u.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(chat\/completions|models)$/i, "").replace(/\/+$/, "");
  const url = `${u.protocol}//${u.host}${path}`;
  return { ok: true, url, host: u.host, privateHttp };
}

export interface QuickPaste {
  baseUrl?: string;
  apiKey?: string;
}

const KEY_RE = /(?:bearer\s+)?(sk-[A-Za-z0-9._-]{8,})/i;
const URL_RE = /(https?:\/\/[^\s"'，。；;、）)]+|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\:\d+)?(?:\/[^\s"'，。；;、）)]*)?)/i;

/**
 * 服务商控制台常把「地址 + Key」一整段给用户（带标签/换行/Bearer 前缀都有）。
 * 粘进任一输入框时拆成两半分别回填；拆不出 Key 时只回地址，绝不猜 Key。
 */
export function parseQuickPaste(text: string): QuickPaste {
  if (!/\s/.test(text.trim()) && !KEY_RE.test(text)) return {};
  const keyMatch = text.match(KEY_RE);
  const withoutKey = keyMatch ? text.replace(keyMatch[0], " ") : text;
  const urlMatch = withoutKey.match(URL_RE);
  const out: QuickPaste = {};
  if (urlMatch) out.baseUrl = urlMatch[1].replace(/[，。；;、）)]+$/, "");
  if (keyMatch) out.apiKey = keyMatch[1];
  // 只有地址、且与原文 trim 后相同 = 普通粘贴，不算拆分
  if (!out.apiKey && out.baseUrl === text.trim()) return {};
  return out;
}

/** 名称留空/还是通用模板名时，用域名当名字，多个服务才分得清。 */
export function deriveProviderName(baseUrl: string, currentName: string, presetName?: string | null): string {
  const name = currentName.trim();
  const generic = !name || name === presetName;
  if (!generic) return name;
  try {
    return new URL(baseUrl).host || name || "我的模型服务";
  } catch {
    return name || "我的模型服务";
  }
}

/** 错误详情回显前脱敏：服务商错误体可能把 Key 原样带回来。 */
export function redactKeyLike(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9._-]{8,}/g, "sk-***")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***");
}

export interface FriendlyProbeError {
  title: string;
  hint: string;
  /** 脱敏后的原始报错（次要信息，帮助定位；没有就不展示） */
  detail: string | null;
}

/**
 * 测试连接失败 → 一句人话标题 + 下一步该改什么。
 * errorKind 口径与 Rust ApiErrorKind 一致：auth / rateLimited / timeout / address / unknown。
 */
export function friendlyProbeError(
  errorKind: string | null | undefined,
  errorDetail: string | null | undefined,
  opts: { hasKey?: boolean } = {},
): FriendlyProbeError {
  const detail = errorDetail ? redactKeyLike(errorDetail) : null;
  // 状态码优先于大类：Rust 只给四类，原始报错里的 404/522 等才是用户能对症改的
  const status = detail?.match(/\b(4\d\d|5\d\d)\b/)?.[1];
  if (status === "402") {
    return { title: "余额不足", hint: "Key 能用但账户没钱了：去服务商后台充值或看免费额度，充完再点一次。", detail };
  }
  if (status === "404") {
    return { title: "地址路径不对（404）", hint: "服务能连上但找不到接口：地址一般以 /v1 结尾，检查有没有少写或多写一段，也别粘聊天网页的网址。", detail };
  }
  if (status && ["520", "521", "522", "523", "524"].includes(status)) {
    return { title: `服务商源站连不上（${status}）`, hint: "多半不是你填错：服务商服务器暂时没回应，或地址填的是网页域名而非接口域名。稍后再试，并核对接口地址。", detail };
  }
  if (status && ["525", "526"].includes(status)) {
    return { title: `服务商证书有问题（${status}）`, hint: "对方 https 证书配置异常，换个时间再试；持续如此请向服务商反馈，地址和 Key 先别乱改。", detail };
  }
  if (status && ["500", "502", "503", "504"].includes(status)) {
    return { title: `服务商那边出问题了（${status}）`, hint: "不是你填错：稍后再试，或去服务商看服务状态。", detail };
  }
  if (detail && /证书|certificate|tls|ssl/i.test(detail)) {
    return { title: "安全连接没建起来", hint: "可能是对方证书异常或手机时间不对：先核对系统时间，稍后再试；地址别改成 http。", detail };
  }
  if (detail && /dns|解析|name or service|nodename/i.test(detail)) {
    return { title: "域名解析不了", hint: "地址里的域名多半拼错了，或当前网络解析不了：逐字核对域名，换个网络再试。", detail };
  }
  switch (errorKind) {
    case "auth":
      return opts.hasKey === false
        ? { title: "还没填 Key", hint: "这个服务需要 Key 才能连。把服务商控制台里复制的 Key 粘贴到 Key 框，再点一次保存并测试。", detail }
        : { title: "Key 没通过验证", hint: "检查 Key 是否复制完整、有没有多余空格，账户额度是否已开通；地址填对了也会这样报错。", detail };
    case "rateLimited":
      return { title: "被限流或额度不足", hint: "稍等一会儿再试，或去服务商后台看余额/额度；地址和 Key 多半没填错。", detail };
    case "timeout":
      return { title: "等太久没回应", hint: "检查手机网络，再确认地址没填错；也可能是服务商暂时忙，稍后再点一次。", detail };
    case "address":
      return { title: "地址连不上", hint: "确认地址完整、开头是 https://，一般以 /v1 结尾；不要把聊天页面网址粘进来。", detail };
    default: {
      const d = detail ?? "";
      if (/\b404\b/.test(d)) {
        return { title: "地址路径不对", hint: "服务能连上但找不到接口：地址一般以 /v1 结尾，检查有没有少写或多写一段。", detail };
      }
      if (/\b5\d\d\b/.test(d)) {
        return { title: "服务商那边出问题了", hint: "不是你填错：稍后再试，或去服务商看服务状态。", detail };
      }
      if (/格式|非 OpenAI|data/.test(d)) {
        return { title: "这不是 OpenAI 兼容接口", hint: "絮语需要 OpenAI 兼容地址（一般以 /v1 结尾）。向服务商确认兼容接口地址再粘贴。", detail };
      }
      return { title: "没连上", hint: "检查地址和 Key 有没有粘错，网络是否正常，然后再点一次。改不好也可以先保存，稍后再测。", detail };
    }
  }
}

/** 单行版（toast 用）：标题 + 提示，原始报错不进 toast。 */
export function friendlyProbeLine(
  errorKind: string | null | undefined,
  errorDetail: string | null | undefined,
  opts: { hasKey?: boolean } = {},
): string {
  const f = friendlyProbeError(errorKind, errorDetail, opts);
  return `${f.title}：${f.hint}`;
}

/** 图文向导：去哪拿 Key。只讲步骤、不预置任何中转地址、不推荐具体商家。 */
export interface KeyGuideStep {
  icon: string;
  title: string;
  line: string;
}

export const KEY_GUIDE_STEPS: readonly KeyGuideStep[] = [
  {
    icon: "globe",
    title: "选一家模型服务商注册",
    line: "在浏览器打开服务商官网注册账号。下面模板里有的，接口地址絮语已替你填好；没有的选「自定义服务」自己粘地址。",
  },
  {
    icon: "key-round",
    title: "在控制台创建 API Key",
    line: "登录后找「API Keys / 密钥管理 / 控制台」入口，点创建。先确认账户有余额或免费额度，没额度 Key 也用不了。",
  },
  {
    icon: "copy",
    title: "复制 Key（只显示一次）",
    line: "Key 一般以 sk- 开头，创建后只完整显示这一次，当场复制好。别把 Key 发给任何人，它等于你的钱包。",
  },
  {
    icon: "check",
    title: "回絮语粘贴并自检",
    line: "选对应模板、粘贴 Key（自定义服务再粘接口地址），点「保存并测试连接」：通了会自动选模型，再去朋友详情绑定就能聊。",
  },
];

export type SelfCheckState = "ok" | "bad" | "todo";
export interface SelfCheckItem {
  id: "address" | "key" | "reach" | "models";
  label: string;
  state: SelfCheckState;
  hint: string;
}

/**
 * 连通性自检清单：地址/Key 两项本地即时判，reach/models 由一次 /models
 * 探测结果推断并明示口径——不假装发了多次请求。probe 为 null 时后两项待自检。
 */
export function selfCheckItems(input: {
  baseUrl: string;
  hasKey: boolean;
  probe: { ok: boolean; errorKind: string | null; errorDetail: string | null; models: unknown[] } | null;
}): SelfCheckItem[] {
  const norm = normalizeQuickBaseUrl(input.baseUrl);
  const items: SelfCheckItem[] = [
    norm.ok
      ? { id: "address", label: "接口地址格式", state: "ok", hint: norm.url }
      : { id: "address", label: "接口地址格式", state: input.baseUrl.trim() ? "bad" : "todo", hint: norm.message },
    input.hasKey
      ? { id: "key", label: "API Key 已填写", state: "ok", hint: "只存本机安全区，不进备份" }
      : { id: "key", label: "API Key 已填写", state: "todo", hint: "还没填：按上方四步去服务商控制台复制（免密钥的本地服务可跳过）" },
  ];
  const probe = input.probe;
  if (!probe) {
    items.push(
      { id: "reach", label: "服务连得上、Key 有效", state: "todo", hint: "点「连通性自检」或「保存并测试连接」验一次（不耗 Token）" },
      { id: "models", label: "能拿到模型列表", state: "todo", hint: "自检通过后自动选第一个可用模型" },
    );
    return items;
  }
  if (probe.ok) {
    items.push(
      { id: "reach", label: "服务连得上、Key 有效", state: "ok", hint: "探测已通过" },
      probe.models.length > 0
        ? { id: "models", label: "能拿到模型列表", state: "ok", hint: `共 ${probe.models.length} 个模型` }
        : { id: "models", label: "能拿到模型列表", state: "bad", hint: "连通但没返回模型：可手动填写模型名" },
    );
    return items;
  }
  const f = friendlyProbeError(probe.errorKind, probe.errorDetail, { hasKey: input.hasKey });
  // 鉴权/限流/余额类失败说明已连上服务，只是 Key/额度问题——如实拆开说
  const reached = probe.errorKind === "auth" || probe.errorKind === "rateLimited" || /\b(401|402|403|404|429)\b/.test(probe.errorDetail ?? "");
  items.push(
    reached
      ? { id: "reach", label: "服务连得上", state: "ok", hint: "地址能通，问题在 Key 或额度" }
      : { id: "reach", label: "服务连得上、Key 有效", state: "bad", hint: `${f.title}。${f.hint}` },
    { id: "models", label: "能拿到模型列表", state: "todo", hint: "先解决上一项，再自检一次" },
  );
  if (reached) {
    items[1] = { id: "key", label: "API Key 有效", state: "bad", hint: `${f.title}。${f.hint}` };
  }
  return items;
}

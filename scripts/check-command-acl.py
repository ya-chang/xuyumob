#!/usr/bin/env python3
"""命令 ACL 防漂移检查 v2（纯文本解析，不构建、不执行仓库代码）。

相对 v1 的加固（每条对应 mock 中的一个攻击用例）：
- 扫 capabilities/ 全部文件：多出任何文件即 FAIL（v1 只看 default.json，
  新增 plugin.json 授任意窗口/remote 可无声绕过）；
- core/插件权限精确集合校验：core:default 或 core:fs/shell 等新增即 FAIL
  （v1 完全不查带冒号的权限）；
- tauri.conf.json：窗口标签、security.capabilities、CSP、assetProtocol、
  withGlobalTauri 一并校验（v1 不查，新窗口/CSP 放宽无声通过）；
- permissions/ 自定义权限集目录出现即 FAIL（可重新打包授权，须人工审查）；
- 重复条目（handler/manifest/allow/deny）FAIL（v1 用 set 比较会吞重复）；
- 对象形态权限条目干净 FAIL（v1 直接 AttributeError 崩溃）；
- 前端调用点扫描：字面 invoke 集合必须恰等于 allow 集合，动态 invoke
  FAIL（v1 不查：死 allow 累积、deny 命令被前端开始调用都无声通过）；
- 分级单一事实源 scripts/command-tiers.json（v1 把 S/A/R 内嵌脚本，
  与 tiers.json/build.rs/capability 共 5 份拷贝）；--write 由它生成
  capabilities/default.json 与 build.rs 命令块，check 校验生成物未 stale。

用法: python3 scripts/check-command-acl.py [repo_root] [--write]
"""
import json, pathlib, re, sys

CORE = ["core:app:allow-exit", "core:app:allow-register-listener",
        "core:app:allow-remove-listener", "core:event:allow-listen",
        "core:event:allow-unlisten"]
DENIED = {"keystore_store", "keystore_get", "keystore_delete", "log_line"}
BEGIN, END = "// ACL-COMMANDS-BEGIN", "// ACL-COMMANDS-END"


def kebab(c): return c.replace("_", "-")
def perm_to_cmd(p): return p.split("-", 1)[1].replace("-", "_")


def gen_capability(tiers):
    perms = list(CORE)
    perms += [f"allow-{kebab(c)}" for c in tiers["handler_order"] if c not in DENIED]
    perms += [f"deny-{kebab(c)}" for c in tiers["handler_order"] if c in DENIED]
    cap = {
        "$schema": "../gen/schemas/desktop-schema.json",
        "identifier": "default",
        "description": "main 窗口唯一能力：core 最小集 5 条（exit/返回监听/事件监听，"
                       f"不用 core:default 九组默认集）+ AppManifest 自有命令白名单 {len(tiers['handler_order']) - len(DENIED)} 条；"
                       "keystore_*/log_line 前端零调用显式 deny；无 remote、无其他窗口。"
                       "本文件由 scripts/check-command-acl.py --write 生成，勿手改。",
        "windows": ["main"],
        "permissions": perms,
    }
    return json.dumps(cap, ensure_ascii=False, indent=2) + "\n"


def gen_build_block(tiers):
    lines = [BEGIN] + [f'            "{c}",' for c in tiers["handler_order"]] + [f"            {END}"]
    return "\n".join(lines)


def extract_invokes(text):
    """字面 invoke 目标集合 + 动态 invoke 计数。处理多行泛型 invoke<{...}>(。"""
    targets, dynamic = [], 0
    for m in re.finditer(r"\binvoke\b", text):
        i = m.end()
        while i < len(text) and text[i] in " \t\r\n": i += 1
        if i < len(text) and text[i] == "<":
            depth = 0
            while i < len(text):
                if text[i] == "<": depth += 1
                elif text[i] == ">":
                    depth -= 1
                    if depth == 0: i += 1; break
                i += 1
            while i < len(text) and text[i] in " \t\r\n": i += 1
        if i < len(text) and text[i] == "(":
            i += 1
            while i < len(text) and text[i] in " \t\r\n": i += 1
            mm = re.match(r"""['"]([a-z][a-z0-9_]*)['"]""", text[i:])
            if mm: targets.append(mm.group(1))
            else: dynamic += 1
    return targets, dynamic


def main():
    args = [a for a in sys.argv[1:] if a != "--write"]
    write = "--write" in sys.argv
    root = pathlib.Path(args[0]) if args else pathlib.Path(__file__).resolve().parent.parent
    errors = []
    tiers = json.loads((root / "scripts/command-tiers.json").read_text())
    # 父级由子级导出，tiers 内不存第二份
    S = set(tiers["S0"]) | set(tiers["S1"])
    A = set(tiers["A_destructive"]) | set(tiers["A_write"])
    R = set(tiers["R_sensitive"]) | set(tiers["R_benign"])
    tiered, order = S | A | R, tiers["handler_order"]
    for subs in [("S0", "S1"), ("A_destructive", "A_write"), ("R_sensitive", "R_benign")]:
        if set(tiers[subs[0]]) & set(tiers[subs[1]]):
            errors.append(f"{subs} 子级有重叠")
    if S & A or S & R or A & R: errors.append("S/A/R 分级有重叠")
    if set(order) != tiered or len(order) != len(set(order)):
        errors.append("handler_order 与分级全集不一致或有重复")
    if not DENIED <= S: errors.append("deny 清单必须是 S 级子集")
    if tiers.get("core_permissions") != CORE: errors.append("tiers.core_permissions 与脚本 CORE 守卫不一致")
    if set(tiers.get("denied_unused", [])) != DENIED: errors.append("tiers.denied_unused 与脚本 DENIED 守卫不一致")
    expect_counts = {"S": len(S), "S0": len(tiers["S0"]), "S1": len(tiers["S1"]),
                     "A": len(A), "A_destructive": len(tiers["A_destructive"]),
                     "A_write": len(tiers["A_write"]), "R": len(R),
                     "R_sensitive": len(tiers["R_sensitive"]), "R_benign": len(tiers["R_benign"])}
    if tiers.get("total") != len(order) or tiers.get("counts") != expect_counts:
        errors.append(f"tiers total/counts 与清单不一致: total={tiers.get('total')} counts={tiers.get('counts')} 期望 total={len(order)} counts={expect_counts}")

    # handler
    lib = (root / "src-tauri/src/lib.rs").read_text()
    lib = re.sub(r"//[^\n]*", "", lib)
    m = re.search(r"generate_handler!\[(.*?)\]", lib, re.S)
    handler = []
    if m:
        for tok in m.group(1).split(","):
            tok = tok.strip()
            if tok: handler.append(tok.split("::")[-1].strip())
    if len(handler) != len(set(handler)): errors.append("generate_handler! 有重复命令")
    if set(handler) != tiered:
        errors.append(f"分级与 handler 不一致: 未分级={sorted(set(handler)-tiered)} 多余={sorted(tiered-set(handler))}")
    if handler != order:
        errors.append("handler 顺序与 tiers.handler_order 不一致（生成物顺序漂移，跑 --write 前先同步 tiers）")

    # --write：tiers 与 handler 自洽时先重新生成，再走全部校验
    build_path = root / "src-tauri/build.rs"
    if write and not errors:
        (root / "src-tauri/capabilities/default.json").write_text(gen_capability(tiers))
        b = build_path.read_text()
        blk = re.search(re.escape(BEGIN) + r".*?" + re.escape(END), b, re.S)
        if blk:
            build_path.write_text(b[:blk.start()] + gen_build_block(tiers) + b[blk.end():])
            print("WRITE: default.json 与 build.rs 命令块已重新生成")

    # build.rs manifest + 生成块 stale
    build = build_path.read_text()
    mm = re.search(r"\.commands\(&\[(.*?)\]\)", build, re.S)
    manifest = re.findall(r'"([a-z][a-z0-9_]*)"', mm.group(1)) if mm else []
    if len(manifest) != len(set(manifest)): errors.append("AppManifest 有重复命令")
    if set(manifest) != set(handler):
        errors.append(f"AppManifest 与 handler 不一致: 缺={sorted(set(handler)-set(manifest))} 多={sorted(set(manifest)-set(handler))}")
    block = re.search(re.escape(BEGIN) + r".*?" + re.escape(END), build, re.S)
    if not block:
        errors.append(f"build.rs 缺 {BEGIN}/{END} 生成标记")
    elif block.group(0) != gen_build_block(tiers):
        errors.append("STALE: build.rs 命令块与 tiers 不一致，跑 --write 重新生成")

    # capabilities/ 全部文件
    cap_dir = root / "src-tauri/capabilities"
    cap_files = sorted(p.name for p in cap_dir.iterdir() if p.is_file()) if cap_dir.exists() else []
    if cap_files != ["default.json"]:
        errors.append(f"capabilities/ 只能有 default.json，实际 {cap_files}（新增能力文件须人工审查后改本脚本）")
    if (root / "src-tauri/permissions").exists():
        errors.append("src-tauri/permissions/ 自定义权限集出现，须人工审查后改本脚本")
    cap_path = cap_dir / "default.json"
    cap_text = cap_path.read_text() if cap_path.exists() else "{}"
    cap = json.loads(cap_text)
    if cap.get("windows") != ["main"]:
        errors.append(f"capability windows 必须是 [main]，实际 {cap.get('windows')}")
    def has_remote_key(o):
        return isinstance(o, dict) and ("remote" in o or any(has_remote_key(v) for v in o.values()))
    if has_remote_key(cap):
        errors.append("capability 不得含 remote 授权")
    perms = cap.get("permissions", [])
    if any(not isinstance(p, str) for p in perms):
        errors.append("permissions 只许字符串条目，对象形态（scoped）须人工审查")
        perms = [p for p in perms if isinstance(p, str)]
    if len(perms) != len(set(perms)): errors.append("permissions 有重复条目")
    core = [p for p in perms if ":" in p]
    if sorted(core) != sorted(CORE):
        errors.append(f"core/插件权限必须恰为最小集 {CORE}，实际 {sorted(core)}")
    allow = {perm_to_cmd(p) for p in perms if p.startswith("allow-")}
    deny = {perm_to_cmd(p) for p in perms if p.startswith("deny-")}
    stray = [p for p in perms if ":" not in p and not p.startswith(("allow-", "deny-"))]
    if stray: errors.append(f"未知权限条目: {stray}")
    if deny != DENIED: errors.append(f"deny 清单必须是 {sorted(DENIED)}，实际 {sorted(deny)}")
    if allow != set(handler) - DENIED:
        errors.append(f"allow 应为 handler 减 deny: 缺={sorted(set(handler)-DENIED-allow)} 多={sorted(allow-(set(handler)-DENIED))}")
    if cap_text != gen_capability(tiers):
        errors.append("STALE: capabilities/default.json 与 tiers 不一致，跑 --write 重新生成")

    # tauri.conf.json 边界
    conf = json.loads((root / "src-tauri/tauri.conf.json").read_text())
    app = conf.get("app", {})
    labels = [w.get("label") for w in app.get("windows", [])]
    if labels != ["main"]: errors.append(f"tauri.conf 窗口标签必须是 [main]，实际 {labels}")
    sec = app.get("security", {})
    if sec.get("capabilities") not in (None, ["default"]):
        errors.append(f"security.capabilities 必须是 [default] 或缺省，实际 {sec.get('capabilities')}")
    csp = sec.get("csp") or ""
    for needle in ("script-src 'self'", "frame-src 'none'"):
        if needle not in csp: errors.append(f"CSP 缺 {needle}")
    if sec.get("assetProtocol", {}).get("enable"):
        errors.append("assetProtocol 不得启用")
    if app.get("withGlobalTauri"):
        errors.append("withGlobalTauri 不得开启")

    # 前端调用点：allow 必须恰等于字面 invoke 集合
    called, dynamic = set(), 0
    src = root / "src"
    if src.exists():
        for p in list(src.rglob("*.ts")) + list(src.rglob("*.tsx")):
            if ".test." in p.name: continue
            t, d = extract_invokes(p.read_text(errors="ignore"))
            called.update(t); dynamic += d
        if dynamic: errors.append(f"前端有 {dynamic} 处动态 invoke（命令名非字面量，ACL 审查失效）")
        if called != allow:
            errors.append(f"前端调用与 allow 不一致: 死allow={sorted(allow-called)} 未授权调用={sorted(called-allow)}")

    print(f"handler={len(handler)} manifest={len(manifest)} allow={len(allow)} deny={len(deny)} "
          f"core={len(core)} called={len(called)} S={len(S)}(S0={len(tiers['S0'])}) A={len(A)} R={len(R)}")
    if errors:
        print("FAIL"); [print(" -", e) for e in errors]; return 1
    print(f"OK: {len(handler)} 全登记、main 白名单 {len(allow)}、deny {len(deny)}、core 最小集 {len(core)}、无 remote/其他窗口/额外能力文件、生成物未 stale")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

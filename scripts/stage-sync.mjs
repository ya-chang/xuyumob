#!/usr/bin/env node
/**
 * stage 基线同步：防「落后 stage 覆盖远端新代码」。
 *
 * 背景：多线并行改动先落 stage/（paths.txt 清单 + 按仓库相对路径镜像的文件），
 * 再合并进 work-tree 推仓。stage 切出后远端 HEAD 若又前进了同名文件，
 * 直接拿 stage 覆盖就会把远端新改动悄悄回滚——本脚本做三方对比并默认阻断。
 *
 * 三方：baseline（stage 切出时远端 HEAD 的文件哈希）/ stage（待合并文件）/
 *       remote（当前远端 HEAD 重新拉取的文件）。
 * 分类：
 *   SAME            stage 与远端一致，无需合并
 *   STAGE-AHEAD     只有 stage 改了（远端=baseline）→ 可安全覆盖
 *   NEW             远端没有、stage 新增 → 可安全覆盖
 *   STALE           只有远端改了（stage=baseline）→ stage 落后，覆盖即回滚，阻断
 *   CONFLICT        两边都改了且不同 → 阻断，人工合并
 *   UNKNOWN         无 baseline 且两边不同 → 无法证明 stage 更新，fail-closed 阻断
 *   LOCAL-DIVERGED  work-tree 本地文件与 stage/远端都不同 → 覆盖会丢本地未合并改动，阻断
 *   MISSING         清单有、stage 里没有 → 阻断（清单与实物不一致）
 *
 * 用法（在仓库根或任意目录）：
 *   node scripts/stage-sync.mjs pull    切 stage 前/时执行：拉远端 HEAD 文件到
 *                                       stage/.remote-baseline/ 并写 stage/.stage-baseline.json
 *   node scripts/stage-sync.mjs check   拉当前远端 HEAD 与 stage 三方对比（只读）
 *   node scripts/stage-sync.mjs apply   全部可安全覆盖才把 stage 拷进 work-tree；
 *                                       有阻断项整批中止（--force 强行，慎用）
 *   node scripts/stage-sync.mjs self-test  离线自测（临时目录构造落后/冲突场景）
 *
 * 选项：
 *   --stage <dir>     stage 目录（默认 <仓库>/../stage，不存在则 <仓库>/stage）
 *   --root <dir>      work-tree 根（默认脚本所在仓库根）
 *   --repo <o/n>      GitHub 仓库（默认 $STAGE_SYNC_REPO 或 ya-chang/xuyumob）
 *   --ref <ref>       分支/tag/sha（默认仓库默认分支）
 *   --remote-dir <d>  离线模式：用本地目录快照冒充远端 HEAD（测试/无网时）
 *   --json            机器可读输出
 *   --diff            check 时对阻断文件打印 stage vs 远端 diff（需 git）
 *   --force           apply 时无视阻断强行覆盖（会回滚远端改动，须人工确认）
 * 环境：GITHUB_TOKEN / GH_TOKEN 可选（私有仓/限流时用）。
 * 退出码：0 安全 / 2 有阻断项 / 1 用法或网络错误。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = ".stage-baseline.json";
const BASELINE_DIR = ".remote-baseline";
const BLOCKING = new Set(["STALE", "CONFLICT", "UNKNOWN", "LOCAL-DIVERGED", "MISSING"]);

function parseArgs(argv) {
  const opts = { command: "check", json: false, diff: false, force: false };
  const valueOpts = {
    "--stage": "stage", "--root": "root", "--repo": "repo", "--ref": "ref",
    "--remote-dir": "remoteDir", "--head-sha": "headSha",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (["check", "pull", "apply", "self-test"].includes(arg)) opts.command = arg;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--diff") opts.diff = true;
    else if (arg === "--force") opts.force = true;
    else if (valueOpts[arg]) opts[valueOpts[arg]] = argv[++i];
    else throw new Error(`未知参数: ${arg}`);
  }
  opts.root = path.resolve(opts.root ?? scriptRoot);
  if (!opts.stage) {
    const sibling = path.resolve(opts.root, "..", "stage");
    opts.stage = existsSync(sibling) ? sibling : path.resolve(opts.root, "stage");
  }
  opts.stage = path.resolve(opts.stage);
  opts.repo = opts.repo ?? process.env.STAGE_SYNC_REPO ?? "ya-chang/xuyumob";
  if (opts.remoteDir) opts.remoteDir = path.resolve(opts.remoteDir);
  return opts;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const readIfExists = (p) => (existsSync(p) && statSync(p).isFile() ? readFileSync(p) : null);

/** stage 文件清单：优先 paths.txt（忽略注释/空行），否则遍历 stage 目录。 */
function stagePaths(stageDir) {
  const listFile = path.join(stageDir, "paths.txt");
  let paths;
  if (existsSync(listFile)) {
    paths = readFileSync(listFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  } else {
    paths = [];
    const walk = (dir, rel) => {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(".") || name === "REPORT.md" || name === "paths.txt") continue;
        const full = path.join(dir, name);
        const r = rel ? `${rel}/${name}` : name;
        if (statSync(full).isDirectory()) walk(full, r);
        else paths.push(r);
      }
    };
    walk(stageDir, "");
  }
  for (const p of paths) {
    if (path.isAbsolute(p) || p.split("/").includes("..")) {
      throw new Error(`清单含非法路径（绝对/越界）: ${p}`);
    }
  }
  return [...new Set(paths)].sort();
}

function readBaseline(stageDir) {
  const raw = readIfExists(path.join(stageDir, BASELINE_FILE));
  if (!raw) return null;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error(`${BASELINE_FILE} 不是合法 JSON，请重新 pull`);
  }
}

/** 拉远端 HEAD：返回 { headSha, ref, files: Map<path, Buffer|null> }。 */
async function fetchRemote(opts, paths) {
  if (opts.remoteDir) {
    const files = new Map(paths.map((p) => [p, readIfExists(path.join(opts.remoteDir, p))]));
    return { headSha: opts.headSha ?? "local-snapshot", ref: opts.ref ?? "(remote-dir)", files };
  }
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const headers = { "User-Agent": "xuyu-stage-sync", Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const api = async (url) => {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`GitHub API ${res.status}: ${url}`);
    return res.json();
  };
  let ref = opts.ref;
  if (!ref) ref = (await api(`https://api.github.com/repos/${opts.repo}`)).default_branch;
  const commit = await api(
    `https://api.github.com/repos/${opts.repo}/commits/${encodeURIComponent(ref)}`,
  );
  const headSha = commit.sha;
  const files = new Map();
  for (const p of paths) {
    const encoded = p.split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`https://raw.githubusercontent.com/${opts.repo}/${headSha}/${encoded}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 404) files.set(p, null);
    else if (!res.ok) throw new Error(`拉取远端文件失败 ${res.status}: ${p}`);
    else files.set(p, Buffer.from(await res.arrayBuffer()));
  }
  return { headSha, ref, files };
}

/** 三方分类（纯函数，自测直接覆盖）。入参均为哈希或 null。 */
export function classify({ baseline, stage, remote, local }) {
  if (stage === null) return "MISSING";
  if (stage === remote) return "SAME";
  const hasBaseline = baseline !== null && baseline !== undefined;
  if (hasBaseline && remote !== null) {
    const stageChanged = stage !== baseline;
    const remoteChanged = remote !== baseline;
    if (stageChanged && remoteChanged) return "CONFLICT";
    if (!stageChanged && remoteChanged) return "STALE";
  }
  if (local !== null && local !== stage && local !== remote) return "LOCAL-DIVERGED";
  if (remote === null) return hasBaseline ? "CONFLICT" : "NEW";
  if (!hasBaseline) return "UNKNOWN";
  return "STAGE-AHEAD";
}

async function collect(opts) {
  if (!existsSync(opts.stage)) throw new Error(`stage 目录不存在: ${opts.stage}`);
  const paths = stagePaths(opts.stage);
  if (paths.length === 0) throw new Error(`stage 清单为空: ${opts.stage}`);
  const baseline = readBaseline(opts.stage);
  const remote = await fetchRemote(opts, paths);
  const rows = paths.map((p) => {
    const stageBuf = readIfExists(path.join(opts.stage, p));
    const localBuf = readIfExists(path.join(opts.root, p));
    const remoteBuf = remote.files.get(p) ?? null;
    const row = {
      path: p,
      baseline: baseline?.files?.[p] ?? null,
      stage: stageBuf ? sha256(stageBuf) : null,
      remote: remoteBuf ? sha256(remoteBuf) : null,
      local: localBuf ? sha256(localBuf) : null,
    };
    row.status = classify(row);
    row.blocking = BLOCKING.has(row.status);
    return row;
  });
  return { paths, baseline, remote, rows };
}

function report(opts, { baseline, remote, rows }) {
  const blocked = rows.filter((r) => r.blocking);
  if (opts.json) {
    console.log(JSON.stringify({
      repo: opts.repo, ref: remote.ref, headSha: remote.headSha,
      baselineHeadSha: baseline?.headSha ?? null,
      ok: blocked.length === 0,
      rows: rows.map(({ path: p, status, blocking }) => ({ path: p, status, blocking })),
    }, null, 2));
  } else {
    console.log(`远端 ${opts.repo}@${remote.ref} HEAD=${String(remote.headSha).slice(0, 12)}` +
      (baseline ? `  baseline=${String(baseline.headSha).slice(0, 12)}` : "  baseline=无（先 pull）"));
    for (const r of rows) console.log(`  ${r.blocking ? "✗" : "✓"} ${r.status.padEnd(14)} ${r.path}`);
    console.log(blocked.length === 0
      ? "结论：stage 不落后于远端，可安全合并（apply）。"
      : `结论：${blocked.length} 个文件阻断——stage 可能落后/冲突，禁止直接覆盖。` +
        "处理：把远端新版并入 stage 后重新 pull 基线，或人工合并冲突文件。");
  }
  return blocked;
}

async function cmdPull(opts) {
  if (!existsSync(opts.stage)) mkdirSync(opts.stage, { recursive: true });
  const paths = stagePaths(opts.stage);
  const remote = await fetchRemote(opts, paths);
  const mirror = path.join(opts.stage, BASELINE_DIR);
  rmSync(mirror, { recursive: true, force: true });
  const files = {};
  const alreadyDiffers = [];
  for (const p of paths) {
    const buf = remote.files.get(p) ?? null;
    files[p] = buf ? sha256(buf) : null;
    if (buf) {
      const dest = path.join(mirror, p);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, buf);
    }
    const stageBuf = readIfExists(path.join(opts.stage, p));
    if (stageBuf && sha256(stageBuf) !== files[p]) alreadyDiffers.push(p);
  }
  writeFileSync(path.join(opts.stage, BASELINE_FILE), JSON.stringify({
    repo: opts.repo, ref: remote.ref, headSha: remote.headSha,
    fetchedAt: new Date().toISOString(), files,
  }, null, 2) + "\n");
  console.log(`已拉远端 HEAD=${String(remote.headSha).slice(0, 12)} 的 ${paths.length} 个文件` +
    `到 ${path.relative(process.cwd(), mirror)}/，基线写入 ${BASELINE_FILE}。`);
  if (alreadyDiffers.length > 0) {
    console.log(`⚠ stage 里已有 ${alreadyDiffers.length} 个文件与刚拉的远端不同：` +
      "若这些是切 stage 后的本地改动则正常；若远端在切 stage 后前进过，" +
      "本次 pull 会把远端新版误记为基线、掩盖落后——请确认后再 apply：");
    for (const p of alreadyDiffers) console.log(`    ${p}`);
  }
  return 0;
}

async function cmdCheck(opts) {
  const data = await collect(opts);
  const blocked = report(opts, data);
  if (opts.diff && blocked.length > 0) {
    for (const r of blocked) {
      const remoteFile = path.join(opts.stage, BASELINE_DIR, r.path);
      const stageFile = path.join(opts.stage, r.path);
      console.log(`\n--- diff 远端基线镜像 vs stage: ${r.path}（镜像为上次 pull 内容，check 不落盘远端）`);
      try {
        execFileSync("git", ["diff", "--no-index", "--", remoteFile, stageFile],
          { stdio: "inherit" });
      } catch { /* git diff 有差异时退出码 1，属正常 */ }
    }
  }
  return blocked.length === 0 ? 0 : 2;
}

async function cmdApply(opts) {
  const data = await collect(opts);
  const blocked = report(opts, data);
  if (blocked.length > 0 && !opts.force) {
    console.log("apply 中止：整批未拷贝任何文件（防落后覆盖）。确要强行覆盖加 --force。");
    return 2;
  }
  let copied = 0;
  for (const r of data.rows) {
    if (r.status === "SAME" || r.status === "MISSING") continue;
    const dest = path.join(opts.root, r.path);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(path.join(opts.stage, r.path), dest);
    copied++;
  }
  console.log(`apply 完成：拷贝 ${copied} 个文件进 ${opts.root}` +
    (blocked.length > 0 ? `（--force 强行覆盖了 ${blocked.length} 个阻断文件）` : "") +
    "。推仓前请再跑 check 确认远端未在期间前进。");
  return 0;
}

/** 离线自测：构造 baseline→stage 改 A / 远端改 B / 两边改 C / 新增 D 场景。 */
async function selfTest() {
  const tmp = mkdtempSync(path.join(tmpdir(), "stage-sync-test-"));
  const root = path.join(tmp, "root"), stage = path.join(tmp, "stage"),
    remoteDir = path.join(tmp, "remote");
  const put = (base, p, content) => {
    const dest = path.join(base, p);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  const assert = (cond, msg) => { if (!cond) throw new Error(`self-test 失败: ${msg}`); };
  try {
    for (const f of ["a.txt", "b.txt", "c.txt", "e.txt"]) {
      put(remoteDir, f, `v1 ${f}\n`); put(root, f, `v1 ${f}\n`); put(stage, f, `v1 ${f}\n`);
    }
    put(stage, "paths.txt", "# 清单\na.txt\nb.txt\nc.txt\nd.txt\ne.txt\n");
    put(stage, "d.txt", "new\n");
    const base = { root, stage, repo: "test/test", remoteDir, json: false, diff: false, force: false };
    assert(await cmdPull({ ...base, command: "pull" }) === 0, "pull");
    put(stage, "a.txt", "stage a\n");            // 只有 stage 改
    put(remoteDir, "b.txt", "remote b\n");       // 只有远端改 → STALE
    put(stage, "c.txt", "stage c\n");
    put(remoteDir, "c.txt", "remote c\n");       // 两边改 → CONFLICT
    const data = await collect(base);
    const byPath = Object.fromEntries(data.rows.map((r) => [r.path, r.status]));
    assert(byPath["a.txt"] === "STAGE-AHEAD", `a=${byPath["a.txt"]}`);
    assert(byPath["b.txt"] === "STALE", `b=${byPath["b.txt"]}`);
    assert(byPath["c.txt"] === "CONFLICT", `c=${byPath["c.txt"]}`);
    assert(byPath["d.txt"] === "NEW", `d=${byPath["d.txt"]}`);
    assert(byPath["e.txt"] === "SAME", `e=${byPath["e.txt"]}`);
    assert(await cmdApply({ ...base, command: "apply" }) === 2, "阻断时 apply 须中止");
    assert(readFileSync(path.join(root, "a.txt"), "utf8") === "v1 a.txt\n",
      "中止时不得拷贝任何文件");
    // 人工合并：b/c 并入远端新版后再改，重新 pull 基线 → 可 apply。
    put(stage, "b.txt", "remote b\n"); put(stage, "c.txt", "merged c\n");
    put(root, "b.txt", "remote b\n"); put(root, "c.txt", "remote c\n");
    await cmdPull({ ...base, command: "pull" });
    assert(await cmdApply({ ...base, command: "apply" }) === 0, "合并后 apply 应通过");
    assert(readFileSync(path.join(root, "a.txt"), "utf8") === "stage a\n", "a 已拷贝");
    assert(readFileSync(path.join(root, "d.txt"), "utf8") === "new\n", "d 已拷贝");
    // 无 baseline 且两边不同 → UNKNOWN 阻断（fail-closed）。
    rmSync(path.join(stage, BASELINE_FILE));
    put(stage, "e.txt", "stage e\n"); put(remoteDir, "e.txt", "remote e\n");
    put(root, "e.txt", "remote e\n"); // 本地=远端，隔离出纯 UNKNOWN
    const data2 = await collect(base);
    assert(data2.rows.find((r) => r.path === "e.txt").status === "UNKNOWN", "无基线须 UNKNOWN");
    console.log("self-test 全部通过：STAGE-AHEAD/STALE/CONFLICT/NEW/SAME/UNKNOWN 与 apply 阻断/放行均正确。");
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const code = opts.command === "self-test" ? await selfTest()
      : opts.command === "pull" ? await cmdPull(opts)
      : opts.command === "apply" ? await cmdApply(opts)
      : await cmdCheck(opts);
    process.exit(code);
  } catch (err) {
    console.error(`stage-sync 错误: ${err.message}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
/**
 * 版本号单一事实来源：仓库根 version.json
 *   { "versionName": "1.0.0", "versionCode": 1000000 }
 *
 * 用法：
 *   node scripts/version.mjs sync            把 version.json 同步进 package.json / tauri*.json / Cargo.toml
 *   node scripts/version.mjs bump            只把 versionCode +1（内容不变的发版）
 *   node scripts/version.mjs bump patch      修订号 +1 且 versionCode +1（支持 patch | minor | major）
 *   node scripts/version.mjs check           校验各处版本号一致，不一致退出码 1
 *   node scripts/version.mjs next-code       打印下一个 versionCode（不写入）
 *
 * versionCode 规则：初始 = major*1000000 + minor*1000 + patch；之后每次发版单调 +1，只增不减。
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const versionPath = path.join(root, "version.json");
const pkgPath = path.join(root, "package.json");
const tauriConfPath = path.join(root, "src-tauri", "tauri.conf.json");
const androidConfPath = path.join(root, "src-tauri", "tauri.android.conf.json");
const cargoPath = path.join(root, "Cargo.toml");
const releaseVersionPath = path.join(root, "docs", "release", "version.json");

function readVersion() {
  const v = JSON.parse(readFileSync(versionPath, "utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(v.versionName)) throw new Error(`versionName 非法: ${v.versionName}`);
  if (!Number.isInteger(v.versionCode) || v.versionCode < 1) throw new Error(`versionCode 非法: ${v.versionCode}`);
  return v;
}

function semverToCode(name) {
  const [major, minor, patch] = name.split(".").map(Number);
  return major * 1_000_000 + minor * 1000 + patch;
}

function bumpSemver(name, part) {
  const [major, minor, patch] = name.split(".").map(Number);
  if (part === "major") return `${major + 1}.0.0`;
  if (part === "minor") return `${major}.${minor + 1}.0`;
  if (part === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`未知的版本段: ${part}`);
}

function sync() {
  const v = readVersion();
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = v.versionName;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const conf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  conf.version = v.versionName;
  writeFileSync(tauriConfPath, JSON.stringify(conf, null, 2) + "\n");

  const aconf = JSON.parse(readFileSync(androidConfPath, "utf8"));
  aconf.bundle ??= {};
  aconf.bundle.android ??= {};
  aconf.bundle.android.versionCode = v.versionCode;
  writeFileSync(androidConfPath, JSON.stringify(aconf, null, 2) + "\n");

  // workspace.package.version 同步（xuyu-engine 与 src-tauri 都继承它）
  let cargo = readFileSync(cargoPath, "utf8");
  if (!/^\[workspace\.package\][\s\S]*?^version\s*=\s*"[^"]+"/m.test(cargo)) {
    throw new Error("Cargo.toml 缺少 [workspace.package] version");
  }
  cargo = cargo.replace(/(^\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")/m, `$1${v.versionName}$2`);
  writeFileSync(cargoPath, cargo);

  // 发布页版本文件：只同步 version/versionCode，apkUrl/sha256/releaseNotes 人工回填不覆盖
  try {
    const rel = JSON.parse(readFileSync(releaseVersionPath, "utf8"));
    rel.version = v.versionName;
    rel.versionCode = v.versionCode;
    writeFileSync(releaseVersionPath, JSON.stringify(rel, null, 2) + "\n");
  } catch { /* 文件不存在时跳过，check 会报警 */ }
  return v;
}

function check() {
  const v = readVersion();
  const problems = [];
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (pkg.version !== v.versionName) problems.push(`package.json=${pkg.version} != ${v.versionName}`);
  const conf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  if (conf.version !== v.versionName) problems.push(`tauri.conf.json=${conf.version} != ${v.versionName}`);
  const aconf = JSON.parse(readFileSync(androidConfPath, "utf8"));
  const code = aconf.bundle?.android?.versionCode;
  if (code !== v.versionCode) problems.push(`tauri.android.conf.json versionCode=${code} != ${v.versionCode}`);
  if (aconf.bundle?.android?.minSdkVersion !== 29) problems.push("minSdkVersion 必须为 29");
  const cargo = readFileSync(cargoPath, "utf8");
  const m = cargo.match(/^\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  if (!m || m[1] !== v.versionName) problems.push(`Cargo.toml workspace version=${m?.[1]} != ${v.versionName}`);
  try {
    const rel = JSON.parse(readFileSync(releaseVersionPath, "utf8"));
    if (rel.version !== v.versionName) problems.push(`docs/release/version.json version=${rel.version} != ${v.versionName}`);
    if (rel.versionCode !== v.versionCode) problems.push(`docs/release/version.json versionCode=${rel.versionCode} != ${v.versionCode}`);
  } catch (e) { problems.push(`docs/release/version.json 读取失败: ${e.message}`); }
  return { v, problems };
}

function bump(part) {
  const v = readVersion();
  let next = { ...v, versionCode: v.versionCode + 1 };
  if (part) {
    next.versionName = bumpSemver(v.versionName, part);
    // 语义版本跳变时取「旧 versionCode + 1」与「语义公式值」中较大者，保证单调递增
    next.versionCode = Math.max(next.versionCode, semverToCode(next.versionName));
  }
  writeFileSync(versionPath, JSON.stringify(next, null, 2) + "\n");
  sync();
  return next;
}

const [cmd = "check", arg] = process.argv.slice(2);
try {
  if (cmd === "sync") {
    const v = sync();
    console.log(`synced versionName=${v.versionName} versionCode=${v.versionCode}`);
  } else if (cmd === "check") {
    const { v, problems } = check();
    if (problems.length) {
      console.error("版本号不一致:\n - " + problems.join("\n - "));
      process.exit(1);
    }
    console.log(`version ok: versionName=${v.versionName} versionCode=${v.versionCode}`);
  } else if (cmd === "bump") {
    const prev = readVersion();
    const next = bump(arg);
    console.log(
      `bumped: ${prev.versionName} (${prev.versionCode}) -> ${next.versionName} (${next.versionCode})`,
    );
  } else if (cmd === "next-code") {
    console.log(readVersion().versionCode + 1);
  } else {
    console.error(`未知命令: ${cmd}`);
    process.exit(2);
  }
} catch (err) {
  console.error(String(err?.message ?? err));
  process.exit(1);
}
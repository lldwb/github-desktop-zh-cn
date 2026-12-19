#!/usr/bin/env node
// gitee-attach-ci.cjs — GitHub Actions 手动补传 Gitee 发行版附件（只补缺、不删任何附件）
//
// 与同目录 gitee-attach.cjs 的分工：
//   - gitee-attach.cjs：发版后在本机跑，直连 Gitee 快；按旧口径做配额交接（会删其它发行版的附件），
//     并过滤 `-darwin-` 过渡附件。
//   - 本脚本：给 .github/workflows/gitee-attach.yml 的 workflow_dispatch 用，在 GitHub 托管 runner 上
//     借仓库 secrets.GITEE_TOKEN 调 Gitee API。**只向目标 tag 的发行版补传缺失附件，绝不删改任何已有附件**
//     （不删旧版、不删同名冲突件、不改发行版正文）。目标是 GitHub Release 的**全部上传资产**
//     （14 个产物 + SHA256SUMS；GitHub 自动生成的源码包不在 assets 里，也不会传）。
//     已存在的同名同大小附件跳过（可重跑续传）；同名不同大小视为冲突并中止，不自动覆盖。
//
// 环境变量：
//   TAG                   必填，已发布的 GitHub Release tag（如 v1.2.0）；Gitee 须已有同 tag 发行版
//   GITEE_TOKEN           上传必填；Gitee 私人令牌（勾 projects）。dry-run 可不填，只做公开读取
//   GITHUB_REPOSITORY     可选，默认 lldwb/github-desktop-zh-cn
//   GITHUB_TOKEN / GH_TOKEN  可选，读 GitHub Release API 用（避免匿名限流）
//   DRY_RUN=true          可选，只下载、校验 SHA256、核对 Gitee 现状并列出待上传清单，不写 Gitee
//   ONLY=name1,name2      可选，只处理这些附件（SHA256SUMS 清单仍会下载用于校验）
//   GITEE_ATTACH_DIR      可选，下载缓存目录（默认系统临时目录）；本地复用已下载文件时指定
//   GITEE_UPLOAD_ATTEMPTS / GITEE_UPLOAD_MAX_TIME / GITEE_UPLOAD_SPEED_LIMIT / GITEE_UPLOAD_SPEED_TIME
//                         可选，上传重试次数/单次最长秒数/低速中止阈值，一般不用改
// 退出码：0 = 附件齐且核对通过（或 dry-run 成功）；1 = 失败。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TAG = (process.env.TAG || '').trim();
if (!/^[A-Za-z0-9._-]+$/.test(TAG)) fail('缺 TAG 环境变量或含非法字符（例：TAG=v1.2.0）');
const REPO = process.env.GITHUB_REPOSITORY || 'lldwb/github-desktop-zh-cn';
if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(REPO)) fail(`GITHUB_REPOSITORY 形态不对：${REPO}`);
const TOKEN = process.env.GITEE_TOKEN || '';
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const DRY_RUN = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');
const ONLY = String(process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const DL_DIR = process.env.GITEE_ATTACH_DIR || path.join(os.tmpdir(), `gitee-attach-${TAG}`);
const ATTEMPTS = positiveInt('GITEE_UPLOAD_ATTEMPTS', 2);
const MAX_TIME = positiveInt('GITEE_UPLOAD_MAX_TIME', 900);
const SPEED_LIMIT = positiveInt('GITEE_UPLOAD_SPEED_LIMIT', 20000);
const SPEED_TIME = positiveInt('GITEE_UPLOAD_SPEED_TIME', 60);
const GITEE_API = `https://gitee.com/api/v5/repos/${REPO}`;
const GH_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(TAG)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function positiveInt(name, def) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}
function log(msg) { console.log(`[gitee-attach-ci] ${msg}`); }
function fail(msg) {
  console.error(`::error::${msg}`);
  process.exit(1);
}
function cleanErr(msg) {
  return String(msg || '').replace(/\s+/g, ' ').replace(/\x1b\[[0-9;]*m/g, '').trim();
}

// ── curl 包装（不把 token 写进任何日志）─────────────────────────────────────────────
function runCurl(args, opts = {}) {
  const r = spawnSync('curl', ['-sS', ...args], {
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer || 32 * 1024 * 1024,
    timeout: opts.timeout || (MAX_TIME + 120) * 1000,
    windowsHide: true,
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Gitee API：返回 { code, json, body }。鉴权只通过 Authorization 头传，不打印。
function giteeGet(apiPath) {
  const args = ['--noproxy', '*', '--connect-timeout', '30', '-m', '90', '-w', '\n%{http_code}',
    ...(TOKEN ? ['-H', `Authorization: Bearer ${TOKEN}`] : []), GITEE_API + apiPath];
  const r = runCurl(args, { timeout: 100000 });
  const raw = r.stdout || '';
  const idx = raw.lastIndexOf('\n');
  const code = idx >= 0 ? Number.parseInt(raw.slice(idx + 1), 10) : 0;
  const body = idx >= 0 ? raw.slice(0, idx) : raw;
  let json = null;
  try { json = JSON.parse(body); } catch { /* 非 JSON 由调用方按 code/body 报错 */ }
  return { code: Number.isFinite(code) ? code : 0, json, body, stderr: r.stderr, status: r.status };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

async function main() {
  // ── 0. 令牌与 Gitee 连通性预检 ────────────────────────────────────────────────
  if (TOKEN) {
    const r = runCurl(['--noproxy', '*', '--connect-timeout', '30', '-m', '60', '-w', '\n%{http_code}',
      '-H', `Authorization: Bearer ${TOKEN}`, 'https://gitee.com/api/v5/user'], { timeout: 70000 });
    const raw = r.stdout || '';
    const idx = raw.lastIndexOf('\n');
    const code = idx >= 0 ? Number.parseInt(raw.slice(idx + 1), 10) : 0;
    let json = null;
    try { json = JSON.parse(raw.slice(0, idx)); } catch { /* ignore */ }
    if (code !== 200 || !json || !json.login) {
      fail(`GITEE_TOKEN 无效或无权限访问 Gitee API（GET /user → HTTP ${code || '无'}）；Gitee 令牌须勾 projects 权限`);
    }
    log(`Gitee 令牌校验通过：账号 ${json.login}（不输出令牌）`);
  } else if (!DRY_RUN) {
    fail('缺 GITEE_TOKEN（Gitee 私人令牌，勾 projects）；只做下载校验请设置 DRY_RUN=true');
  } else {
    log('未设置 GITEE_TOKEN，dry-run 仅做公开读取与下载校验');
  }

  // ── 1. 列 GitHub Release 资产并下载 SHA256SUMS ──────────────────────────────
  log(`读取 GitHub Release ${REPO}@${TAG} …`);
  const ghArgs = ['-f', '--connect-timeout', '30', '-m', '120', '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28'];
  if (GH_TOKEN) ghArgs.push('-H', `Authorization: Bearer ${GH_TOKEN}`);
  ghArgs.push(GH_RELEASE_API);
  const ghRes = runCurl(ghArgs, { timeout: 150000 });
  if (ghRes.status !== 0) fail(`读 GitHub Release 失败（curl 退出码 ${ghRes.status}）：${cleanErr(ghRes.stderr).slice(0, 300)}`);
  let rel;
  try { rel = JSON.parse(ghRes.stdout); } catch { fail('GitHub Release 响应不是 JSON'); }
  if (!rel || !Array.isArray(rel.assets)) fail('GitHub Release 响应缺 assets');
  const allAssets = rel.assets.filter((a) => a && a.state === 'uploaded' && a.name && a.browser_download_url);
  if (!allAssets.length) fail(`GitHub Release ${TAG} 没有任何已上传资产`);
  for (const a of allAssets) {
    if (a.name !== path.basename(a.name) || a.name.includes('..')) fail(`GitHub 资产名不安全：${a.name}`);
  }
  const manifestAsset = allAssets.find((a) => a.name === 'SHA256SUMS');
  if (!manifestAsset) fail('GitHub Release 资产里没有 SHA256SUMS，无法校验');
  let targets = allAssets.slice();
  if (ONLY.length) {
    const unknown = ONLY.filter((n) => !allAssets.some((a) => a.name === n));
    if (unknown.length) fail(`ONLY 指定的附件不在 GitHub Release 资产里：${unknown.join(', ')}`);
    targets = allAssets.filter((a) => ONLY.includes(a.name));
    if (!targets.some((a) => a.name === 'SHA256SUMS')) targets.unshift(manifestAsset);
  }
  log(`GitHub 资产 ${allAssets.length} 个；本次目标 ${targets.length} 个（${targets.map((a) => a.name).join(', ')}）`);

  fs.mkdirSync(DL_DIR, { recursive: true });
  async function ensureDownloaded(asset) {
    const dest = path.join(DL_DIR, asset.name);
    if (fs.existsSync(dest) && fs.statSync(dest).size === asset.size) {
      log(`已下载且大小一致，复用：${asset.name}（${asset.size} 字节）`);
      return dest;
    }
    const part = dest + '.part';
    try { fs.unlinkSync(part); } catch { /* ignore */ }
    const t0 = Date.now();
    log(`下载 ${asset.name}（${(asset.size / 1048576).toFixed(1)} MiB）…`);
    const r = runCurl(['-fL', '--retry', '5', '--retry-all-errors', '--retry-delay', '3',
      '--connect-timeout', '30', '--max-time', '1200', '-o', part, asset.browser_download_url], { timeout: 1250000 });
    if (r.status !== 0) {
      try { fs.unlinkSync(part); } catch { /* ignore */ }
      fail(`下载 ${asset.name} 失败（curl 退出码 ${r.status}）：${cleanErr(r.stderr).slice(0, 300)}`);
    }
    const got = fs.existsSync(part) ? fs.statSync(part).size : -1;
    if (got !== asset.size) fail(`${asset.name} 下载后大小不符：得到 ${got}，期望 ${asset.size}`);
    fs.renameSync(part, dest);
    log(`下载完成 ${asset.name}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    return dest;
  }

  await ensureDownloaded(manifestAsset);
  for (const a of targets) if (a.name !== 'SHA256SUMS') await ensureDownloaded(a);

  // ── 2. 逐文件校验大小 + SHA256（全部通过才进入上传）───────────────────────────
  const sumsText = fs.readFileSync(path.join(DL_DIR, 'SHA256SUMS'), 'utf8');
  const sumsMap = new Map();
  for (const line of sumsText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
    if (!m) fail(`SHA256SUMS 行格式无法识别：${line.slice(0, 80)}`);
    const name = m[2].trim();
    if (sumsMap.has(name) && sumsMap.get(name) !== m[1]) fail(`SHA256SUMS 中 ${name} 出现互相矛盾的哈希`);
    sumsMap.set(name, m[1]);
  }
  for (const a of targets) {
    const p = path.join(DL_DIR, a.name);
    const st = fs.statSync(p);
    if (st.size !== a.size) fail(`${a.name} 大小不符：本地 ${st.size}，GitHub Release ${a.size}`);
    const h = await sha256File(p);
    if (a.name === 'SHA256SUMS') { log(`✓ SHA256SUMS 大小 ${st.size} 字节，清单自身 sha256=${h}`); continue; }
    const want = sumsMap.get(a.name);
    if (!want) fail(`${a.name} 不在 SHA256SUMS 清单里`);
    if (h !== want) fail(`${a.name} sha256 不符：实际 ${h}，清单 ${want}`);
    log(`✓ ${a.name} 大小 ${st.size} 字节，sha256=${h}`);
  }
  log('全部目标附件大小与 SHA256 校验通过');

  // ── 3. 读 Gitee 发行版与现有附件（只读；目标发行版不存在就停）────────────────────
  const gRel = giteeGet(`/releases/tags/${encodeURIComponent(TAG)}`);
  if (gRel.code !== 200 || !gRel.json || typeof gRel.json !== 'object' || !gRel.json.id) {
    fail(`Gitee 上找不到 ${TAG} 的发行版或 API 不可用（HTTP ${gRel.code || '无'}）——不发新 Release，请先确认正文已存在`);
  }
  const rid = gRel.json.id;
  log(`Gitee 发行版 ${TAG}：id=${rid}`);
  async function listGiteeAttachments() {
    let lastErr = '';
    for (let i = 1; i <= 3; i++) {
      const r = giteeGet(`/releases/${rid}/attach_files`);
      if (r.code === 200 && Array.isArray(r.json)) return r.json;
      lastErr = `HTTP ${r.code || '无'}${r.stderr ? ' ' + cleanErr(r.stderr).slice(0, 160) : ''}${r.code !== 200 ? ' body=' + cleanErr(r.body).slice(0, 200) : ''}`;
      await sleep(1500 * i);
    }
    fail(`读取 Gitee 发行版附件列表失败：${lastErr}`);
  }
  const before = await listGiteeAttachments();
  log(`Gitee 现有附件 ${before.length} 个（只读核对，不删任何已有附件）`);
  for (const f of before) log(`  已有：${f.name}  ${f.size} 字节  #${f.id}`);

  const mismatch = [];
  for (const a of targets) {
    const old = before.filter((f) => f.name === a.name);
    if (old.length > 1) mismatch.push(`${a.name}：Gitee 上已存在 ${old.length} 个同名附件`);
    else if (old.length === 1 && Number(old[0].size) !== a.size) mismatch.push(`${a.name}：Gitee 现有大小 ${old[0].size} ≠ GitHub ${a.size}`);
  }
  if (mismatch.length) fail(`发现同名冲突，按约束不覆盖/不删除，已中止：${mismatch.join('；')}`);

  const isPresent = (list, a) => list.some((f) => f.name === a.name && Number(f.size) === a.size);
  const missing = targets.filter((a) => !isPresent(before, a));
  log(`目标 ${targets.length} 个：已就位 ${targets.length - missing.length}，待上传 ${missing.length}（${missing.map((a) => a.name).join(', ') || '无'}）`);
  if (DRY_RUN) {
    log('DRY_RUN=true：不执行上传，退出 0');
    return;
  }
  if (!TOKEN) fail('缺 GITEE_TOKEN，无法上传');

  // ── 4. 补传缺失附件（SHA256SUMS 先传，便于立刻验证令牌/接口；其余按清单顺序）────────
  if (missing.length) {
    const ordered = missing.filter((a) => a.name === 'SHA256SUMS').concat(missing.filter((a) => a.name !== 'SHA256SUMS'));
    const failures = [];
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const p = path.join(DL_DIR, a.name);
      const respFile = path.join(DL_DIR, `.upload-response-${process.pid}.json`);
      let ok = false;
      let lastErr = '';
      log(`== 上传 ${i + 1}/${ordered.length}：${a.name}（${(a.size / 1048576).toFixed(1)} MiB）==`);
      for (let attempt = 1; attempt <= ATTEMPTS && !ok; attempt++) {
        try { fs.unlinkSync(respFile); } catch { /* ignore */ }
        const uArgs = ['--noproxy', '*', '-H', `Authorization: Bearer ${TOKEN}`, '-H', 'Expect:',
          '--connect-timeout', '30', '--max-time', String(MAX_TIME),
          '--speed-limit', String(SPEED_LIMIT), '--speed-time', String(SPEED_TIME),
          '-F', `file=@${p}`, '-o', respFile, '-w', '%{http_code} %{size_upload} %{time_total} %{speed_upload}',
          `${GITEE_API}/releases/${rid}/attach_files`];
        const t0 = Date.now();
        const r = runCurl(uArgs, { timeout: (MAX_TIME + 90) * 1000 });
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        let http = 0, uploaded = '?', speed = '?';
        const parts = cleanErr(r.stdout).split(' ');
        if (parts.length >= 4) { http = Number.parseInt(parts[0], 10) || 0; uploaded = parts[1]; speed = parts[3]; }
        let snippet = '';
        try { snippet = cleanErr(fs.readFileSync(respFile, 'utf8')).slice(0, 260); } catch { /* ignore */ }
        try { fs.unlinkSync(respFile); } catch { /* ignore */ }
        if (r.status === 0 && http >= 200 && http < 300) {
          // API 返回 2xx 后再列一次附件确认真正落库（名字 + 大小）
          let found = null;
          for (let k = 0; k < 3 && !found; k++) {
            await sleep(k === 0 ? 800 : 2000);
            const now = await listGiteeAttachments();
            found = now.find((f) => f.name === a.name && Number(f.size) === a.size) || null;
          }
          if (found) {
            ok = true;
            log(`✓ 已上传 ${a.name}（${found.size} 字节，Gitee 附件 id=${found.id}，HTTP ${http}，用时 ${elapsed}s，${speed} B/s）`);
            break;
          }
          lastErr = `HTTP ${http} 但附件清单未确认到同名同大小条目（响应：${snippet}）`;
        } else {
          lastErr = `curl=${r.status} HTTP ${http || '无'} 已传字节=${uploaded} 用时=${elapsed}s${r.stderr ? ' stderr=' + cleanErr(r.stderr).slice(0, 200) : ''}${snippet ? ' 响应=' + snippet : ''}`;
        }
        log(`✗ 第 ${attempt}/${ATTEMPTS} 次上传未成功：${a.name}：${lastErr}`);
        if (attempt < ATTEMPTS) {
          // 重试前先确认是不是服务端其实已收下（避免重复附件）；同名不同大小则中止该文件，不删除
          const now = await listGiteeAttachments();
          if (isPresent(now, a)) {
            ok = true;
            const f = now.find((x) => x.name === a.name && Number(x.size) === a.size);
            log(`✓ 复查确认已上传 ${a.name}（${f.size} 字节，id=${f.id}）`);
            break;
          }
          if (now.some((f) => f.name === a.name)) {
            lastErr = '重试前发现同名但大小不同的附件，按约束不删除，停止该文件重试';
            log(`✗ ${lastErr}`);
            break;
          }
          await sleep(5000 * attempt);
        }
      }
      if (!ok) {
        failures.push(`${a.name}：${lastErr}`);
        log(`!! 本轮上传失败，后续文件仍会尝试：${a.name}`);
      }
    }
    if (failures.length) log(`上传失败清单（${failures.length}）：${failures.join(' | ')}`);
  }

  // ── 5. 最终核对：目标全部在 Gitee 上、名字与大小一致；原有附件未被动过 ────────────
  const final = await listGiteeAttachments();
  log(`Gitee ${TAG} 最终附件 ${final.length} 个：`);
  for (const f of final) log(`  ${f.name}  ${Number(f.size)} 字节  #${f.id}`);
  const finalProblems = [];
  for (const a of targets) {
    const hits = final.filter((f) => f.name === a.name);
    if (hits.length !== 1 || Number(hits[0].size) !== a.size) {
      finalProblems.push(`${a.name}：期望 1 个 ${a.size} 字节条目，实际 ${hits.length} 个（${hits.map((f) => f.size).join('/') || '无'}）`);
    }
  }
  const lost = before.filter((f) => !final.some((g) => g.id === f.id && g.name === f.name && Number(g.size) === Number(f.size)));
  if (finalProblems.length) fail(`Gitee 附件核对未通过：${finalProblems.join('；')}`);
  if (lost.length) fail(`原有附件丢失或被改动：${lost.map((f) => f.name).join(', ')}`);
  if (onlyUnexpected(final, targets, before)) fail(`最终附件清单出现预期之外的新增条目，请人工核对`);
  log(`✓ 全部目标附件已在 Gitee ${TAG} 就位（${targets.length}/${targets.length}），原有 ${before.length} 个附件保持不变，未删除任何附件`);
  log(`https://gitee.com/${REPO}/releases/tag/${TAG}`);
  console.log('GITEE_ATTACH_RESULT ' + JSON.stringify({ ok: true, tag: TAG, targetCount: targets.length, finalCount: final.length, unchangedExisting: before.length }));
}
function onlyUnexpected(final, targets, before) {
  const allowed = new Set(targets.map((a) => a.name).concat(before.map((f) => f.name)));
  return final.some((f) => !allowed.has(f.name));
}

if (require.main === module) {
  main().catch((e) => { console.error('::error::' + cleanErr(e && e.stack || e).slice(0, 1000)); process.exitCode = 1; });
}
module.exports = { main };

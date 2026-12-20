#!/usr/bin/env node
// gitee-attach-ci.cjs — GitHub Actions 手动补传 Gitee 发行版附件（只补缺、不删任何附件）
//
// 与同目录 gitee-attach.cjs 的分工：
//   - gitee-attach.cjs：发版后在本机跑，直连 Gitee 快；按旧口径做配额交接（会删其它发行版的附件），
//     并过滤 `-darwin-` 过渡附件。
//   - 本脚本：给 .github/workflows/gitee-attach.yml 的 workflow_dispatch 用，在 GitHub 托管 runner 上
//     借仓库 secrets.GITEE_TOKEN 调 Gitee API。**只向目标 tag 的发行版补传缺失附件，绝不删改任何已有附件**
//     （不删旧版、不删同名冲突件、不改发行版正文）。目标是 GitHub Release 的上传资产里**去掉 `-darwin-`
//     过渡别名后的非过渡产物 + SHA256SUMS**（与 gitee-attach.cjs 的过滤口径一致；v1.2.0：10 个非 darwin
//     产物 + SHA256SUMS；GitHub 自动生成的源码包不在 assets 里，也不会传）。
//     已存在的同名同大小附件跳过（可重跑续传）；同名不同大小视为冲突并中止，不自动覆盖。
//
// 并发探针（PROBE=true，仅手动、用于判断 runner→Gitee 是单连接限速还是总出口限速）：
//   不上传产品，而是在临时目录生成 3 个 6 MiB 随机测试文件 → 用同一上传函数并发传到目标发行版 →
//   打印每连接/总吞吐 → **立即 DELETE 自己刚建的测试附件**并核对清单恢复原状；不碰任何已有附件。
//
// 环境变量：
//   TAG                   必填，已发布的 GitHub Release tag（如 v1.2.0）；Gitee 须已有同 tag 发行版
//   GITEE_TOKEN           上传必填；Gitee 私人令牌（勾 projects）。dry-run 可不填，只做公开读取
//   GITHUB_REPOSITORY     可选，默认 lldwb/github-desktop-zh-cn
//   GITHUB_TOKEN / GH_TOKEN  可选，读 GitHub Release API 用（避免匿名限流）
//   DRY_RUN=true          可选，只下载、校验 SHA256、核对 Gitee 现状并列出待上传清单，不写 Gitee
//   ONLY=name1,name2      可选，只处理这些附件（SHA256SUMS 清单仍会下载用于校验）
//   PROBE=true            可选，跑并发探针（自建测试附件测完即删；忽略 ONLY/DRY_RUN）
//   HANDOVER_FROM=v1.1.3  可选，先做配额交接：按严格白名单校验并删除该旧发行版的 11 个附件
//                         （要求 GitHub 同 tag 有同名同大小资产可回传；目标发行版当前只允许已有 SHA256SUMS），
//                         DRY_RUN=true 时只预检并打印 HANDOVER_PLAN 不删除；默认补传路径本身仍不删任何附件
//   GITEE_ATTACH_DIR      可选，下载缓存目录（默认系统临时目录）；本地复用已下载文件时指定
//   GITEE_UPLOAD_CONCURRENCY / GITEE_UPLOAD_ATTEMPTS / GITEE_UPLOAD_MAX_TIME /
//   GITEE_UPLOAD_SPEED_LIMIT / GITEE_UPLOAD_SPEED_TIME / GITEE_UPLOAD_SOCKET_IDLE_MS / GITEE_UPLOAD_PROGRESS_MS
//                         可选，并发数 / 重试次数 / 单次最长秒数 / 低速中止阈值 / socket 空闲超时 / 进度间隔；一般不用改
//                         （补传默认并发 14、单次最长 14400s=4h、重试 6 次、低速<1000B/s 持续 120s 中止、
//                          socket 空闲 180s 才放弃并重试、每 60000ms 打一条实时进度；探针默认 3 连接×6MiB/180s/15s 进度）
//   GITEE_PROBE_CONCURRENCY / GITEE_PROBE_SIZE_MB  可选，探针并发数（默认 3）与单文件 MiB（默认 6）
// 退出码：0 = 附件齐且核对通过（或 dry-run / 探针成功）；1 = 失败。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawnSync } = require('child_process');

const TAG = (process.env.TAG || '').trim();
if (!/^[A-Za-z0-9._-]+$/.test(TAG)) fail('缺 TAG 环境变量或含非法字符（例：TAG=v1.2.0）');
const REPO = process.env.GITHUB_REPOSITORY || 'lldwb/github-desktop-zh-cn';
if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(REPO)) fail(`GITHUB_REPOSITORY 形态不对：${REPO}`);
const TOKEN = process.env.GITEE_TOKEN || '';
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const DRY_RUN = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');
const PROBE = /^(1|true|yes)$/i.test(process.env.PROBE || '');
const HANDOVER_FROM = String(process.env.HANDOVER_FROM || '').trim();
// 配额交接严格白名单：2026-12-19 实测 Gitee v1.1.3 的 11 个附件（10 非 darwin 产物 + SHA256SUMS）。
// 只允许删除这里列出的旧附件；源码包由 Gitee 自动生成，不在 attach_files 里、永远不会被本脚本触碰。
const HANDOVER_V113_ALLOWLIST = new Set([
  'github-desktop-zh-cn-cli-v1.1.3-linux-x64.bin',
  'github-desktop-zh-cn-cli-v1.1.3-macos-arm64.bin',
  'github-desktop-zh-cn-cli-v1.1.3-macos-x64.bin',
  'github-desktop-zh-cn-cli-v1.1.3-win32-x64.exe',
  'github-desktop-zh-cn-gui-v1.1.3-linux-amd64.deb',
  'github-desktop-zh-cn-gui-v1.1.3-linux-x86_64.AppImage',
  'github-desktop-zh-cn-gui-v1.1.3-macos-arm64.dmg',
  'github-desktop-zh-cn-gui-v1.1.3-macos-x64.dmg',
  'github-desktop-zh-cn-gui-v1.1.3-win32-x64-setup.exe',
  'github-desktop-zh-cn-gui-v1.1.3-win32-x64.7z',
  'SHA256SUMS',
]);
const ONLY = String(process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const DL_DIR = process.env.GITEE_ATTACH_DIR || path.join(os.tmpdir(), `gitee-attach-${TAG}`);
// GitHub 托管 runner 到 Gitee 上传大文件带宽不稳定：2026-12-20 v1.2.0 实测 10 并发时每连接被压到约
// 11–16KB/s（聚合 ~99–101KiB/s，且有连接在 54–65MiB 被网关断流）；并发结束后的单文件续传达到
// ~1.2MiB/s（100.6MB 用 82s）。默认值按「多连接并行 + 长跑 + 重试」设置；若慢了可用 ONLY 分批或单文件续跑。
// 本机/小文件可自行调小；PROBE 模式下用短超时与更密的进度日志量测吞吐。
const ATTEMPTS = positiveInt('GITEE_UPLOAD_ATTEMPTS', PROBE ? 1 : 6);
const MAX_TIME = positiveInt('GITEE_UPLOAD_MAX_TIME', PROBE ? 180 : 14400);
const SPEED_LIMIT = positiveInt('GITEE_UPLOAD_SPEED_LIMIT', PROBE ? 1 : 1000);
const SPEED_TIME = positiveInt('GITEE_UPLOAD_SPEED_TIME', PROBE ? 180 : 120);
const SOCKET_IDLE_MS = positiveInt('GITEE_UPLOAD_SOCKET_IDLE_MS', PROBE ? 60000 : 180000);
const CONCURRENCY = positiveInt('GITEE_UPLOAD_CONCURRENCY', PROBE ? 3 : 14);
const PROGRESS_EVERY_MS = positiveInt('GITEE_UPLOAD_PROGRESS_MS', PROBE ? 15000 : 60000);
const PROBE_CONCURRENCY = positiveInt('GITEE_PROBE_CONCURRENCY', 3);
const PROBE_SIZE_MB = positiveInt('GITEE_PROBE_SIZE_MB', 6);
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

// Gitee API GET：返回 { code, json, body }。鉴权只通过 Authorization 头传，不打印。
// 跨境链路偶发 TLS/连接失败（实测 2026-12-19 一次 /user 预检无 HTTP 码失败）：网络错误 / 5xx 自动重试 4 次。
async function giteeGet(apiPath) {
  let last = { code: 0, json: null, body: '', stderr: '', status: -1 };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const args = ['--noproxy', '*', '--connect-timeout', '30', '-m', '90', '-w', '\n%{http_code}',
      ...(TOKEN ? ['-H', `Authorization: Bearer ${TOKEN}`] : []), GITEE_API + apiPath];
    const r = runCurl(args, { timeout: 100000 });
    const raw = r.stdout || '';
    const idx = raw.lastIndexOf('\n');
    const code = idx >= 0 ? Number.parseInt(raw.slice(idx + 1), 10) : 0;
    const body = idx >= 0 ? raw.slice(0, idx) : raw;
    let json = null;
    try { json = JSON.parse(body); } catch { /* 非 JSON 由调用方按 code/body 报错 */ }
    last = { code: Number.isFinite(code) ? code : 0, json, body, stderr: r.stderr, status: r.status };
    if (r.status === 0 && last.code >= 100) return last;
    if (attempt < 4) {
      log(`Gitee GET ${apiPath} 第 ${attempt}/4 次网络失败（curl=${r.status} HTTP=${last.code || '无'} ${cleanErr(r.stderr).slice(0, 120)}），稍后重试`);
      await sleep(3000 * attempt);
    }
  }
  return last;
}

// 仅探针清理用：DELETE 自己刚创建的测试附件（正常补传路径从不调用 DELETE）。
function giteeDelete(apiPath) {
  const r = runCurl(['-X', 'DELETE', '--noproxy', '*', '--connect-timeout', '30', '-m', '90', '-w', '\n%{http_code}',
    '-H', `Authorization: Bearer ${TOKEN}`, GITEE_API + apiPath], { timeout: 100000 });
  const raw = r.stdout || '';
  const idx = raw.lastIndexOf('\n');
  const code = idx >= 0 ? Number.parseInt(raw.slice(idx + 1), 10) : 0;
  return { code: Number.isFinite(code) ? code : 0, body: idx >= 0 ? raw.slice(0, idx) : raw, stderr: r.stderr };
}

async function listAttachments(rid) {
  let lastErr = '';
  for (let i = 1; i <= 3; i++) {
    const r = await giteeGet(`/releases/${rid}/attach_files`);
    if (r.code === 200 && Array.isArray(r.json)) return r.json;
    lastErr = `HTTP ${r.code || '无'}${r.stderr ? ' ' + cleanErr(r.stderr).slice(0, 160) : ''}${r.code !== 200 ? ' body=' + cleanErr(r.body).slice(0, 200) : ''}`;
    await sleep(1500 * i);
  }
  throw new Error(`读取 Gitee 发行版附件列表失败：${lastErr}`);
}

function getGithubRelease(tag) {
  const args = ['-f', '--connect-timeout', '30', '-m', '120', '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28'];
  if (GH_TOKEN) args.push('-H', `Authorization: Bearer ${GH_TOKEN}`);
  args.push(`https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`);
  const r = runCurl(args, { timeout: 150000 });
  if (r.status !== 0) throw new Error(`读 GitHub Release ${tag} 失败（curl ${r.status}）：${cleanErr(r.stderr).slice(0, 300)}`);
  try { return JSON.parse(r.stdout); } catch { throw new Error(`GitHub Release ${tag} 响应不是 JSON`); }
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

// 上传一个附件到 Gitee（Node 内置 https，流式 multipart，不把令牌放命令行参数）。
// 返回 { status, http, uploaded, elapsed, body, error }；每 PROGRESS_EVERY_MS 打一条实时进度日志。
function uploadOnce(filePath, rid) {
  return new Promise((resolve) => {
    const start = Date.now();
    const name = path.basename(filePath);
    const boundary = '----giteeattach' + crypto.randomBytes(12).toString('hex');
    const pre = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const post = Buffer.from(`\r\n--${boundary}--\r\n`);
    const fileSize = fs.statSync(filePath).size;
    const total = pre.length + fileSize + post.length;
    const url = new URL(`${GITEE_API}/releases/${rid}/attach_files`);
    let uploaded = 0;
    let responseBody = '';
    let settled = false;
    let progressTimer = null;
    let rs = null;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (progressTimer) clearInterval(progressTimer);
      try { if (rs) rs.destroy(); } catch { /* ignore */ }
      try { req.destroy(); } catch { /* ignore */ }
      resolve({ status: 0, http: 0, uploaded, elapsed: (Date.now() - start) / 1000, body: responseBody, error: '', ...result });
    };
    try {
      const reqOptions = {
        method: 'POST',
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': total,
          Accept: 'application/json',
          'User-Agent': 'gitee-attach-ci/1.0',
        },
      };
      req = https.request(reqOptions, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => { if (responseBody.length < 8192) responseBody += chunk; });
        res.on('end', () => finish({ http: res.statusCode || 0 }));
        res.on('error', (e) => finish({ status: -1, error: e.message || String(e) }));
      });
      req.on('socket', (socket) => { socket.setKeepAlive(true, 10000); socket.setNoDelay(true); });
      req.setTimeout(SOCKET_IDLE_MS, () => { req.destroy(new Error(`socket idle > ${Math.round(SOCKET_IDLE_MS / 1000)}s`)); });
      req.on('error', (e) => finish({ status: -1, error: e.message || String(e) }));
      req.write(pre);
      rs = fs.createReadStream(filePath);
      let lastTickAt = start;
      let lastTickBytes = 0;
      let slowSince = null;
      progressTimer = setInterval(() => {
        const now = Date.now();
        const dt = Math.max(0.001, (now - lastTickAt) / 1000);
        const rate = (uploaded - lastTickBytes) / dt;
        const elapsed = (now - start) / 1000;
        log(`…上传 ${name} 已发送 ${(uploaded / 1048576).toFixed(2)}/${(fileSize / 1048576).toFixed(1)} MiB（窗口 ${rate.toFixed(0)} B/s，已用 ${elapsed.toFixed(0)}s）`);
        lastTickAt = now; lastTickBytes = uploaded;
        if (elapsed > MAX_TIME) { finish({ status: 28, error: `超过单次上限 ${MAX_TIME}s` }); return; }
        if (SPEED_LIMIT > 0) {
          if (rate < SPEED_LIMIT) { if (slowSince === null) slowSince = now; } else slowSince = null;
          if (slowSince !== null && (now - slowSince) / 1000 >= SPEED_TIME - 0.5) {
            finish({ status: 28, error: `速度持续 <${SPEED_LIMIT} B/s 达 ${Math.round((now - slowSince) / 1000)}s（窗口 ${rate.toFixed(0)} B/s）` });
          }
        }
      }, PROGRESS_EVERY_MS);
      rs.on('data', (chunk) => {
        uploaded += chunk.length;
        if (!req.write(chunk)) { rs.pause(); req.once('drain', () => { if (!settled) rs.resume(); }); }
      });
      rs.on('end', () => { if (!settled) req.end(post); });
      rs.on('error', (e) => finish({ status: -1, error: e.message || String(e) }));
    } catch (e) {
      finish({ status: -1, error: e.message || String(e) });
    }
  });
}

// 并发探针：自建少量测试附件 → 并发上传量测 → 立即删除自己刚建的附件并核对原清单未变。
async function runProbe() {
  if (!TOKEN) fail('PROBE=true 需要 GITEE_TOKEN（会自建并删除测试附件）');
  log(`PROBE=true：自建 ${PROBE_CONCURRENCY} 个 ${PROBE_SIZE_MB} MiB 随机测试附件（测完即删，仅删自己创建的精确文件名/ID）`);
  const gRel = await giteeGet(`/releases/tags/${encodeURIComponent(TAG)}`);
  if (gRel.code !== 200 || !gRel.json || typeof gRel.json !== 'object' || !gRel.json.id) {
    fail(`Gitee 上找不到 ${TAG} 的发行版或 API 不可用（HTTP ${gRel.code || '无'}）`);
  }
  const rid = gRel.json.id;
  const before = await listAttachments(rid);
  log(`探针前 Gitee 附件 ${before.length} 个：${before.map((f) => `${f.name}#${f.id}`).join(', ') || '无'}`);
  const probeDir = path.join(DL_DIR, `probe-${process.pid}-${Date.now()}`);
  fs.mkdirSync(probeDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;
  const files = [];
  const size = PROBE_SIZE_MB * 1048576;
  for (let i = 1; i <= PROBE_CONCURRENCY; i++) {
    const name = `gitee-attach-probe-${stamp}-${i}.bin`;
    const p = path.join(probeDir, name);
    const fd = fs.openSync(p, 'w');
    try { let remaining = size; while (remaining > 0) { const n = Math.min(remaining, 1048576); fs.writeSync(fd, crypto.randomBytes(n)); remaining -= n; } } finally { fs.closeSync(fd); }
    files.push({ name, p, size });
  }
  log(`已生成测试文件（${PROBE_SIZE_MB} MiB/个）：${files.map((f) => f.name).join(', ')}`);
  const started = Date.now();
  const results = [];
  await Promise.all(files.map(async (f) => {
    log(`== [探针] 上传 ${f.name}（${PROBE_SIZE_MB} MiB）==`);
    const r = await uploadOnce(f.p, rid);
    const avg = r.uploaded / Math.max(r.elapsed, 0.001);
    const row = {
      name: f.name, uploaded: r.uploaded, elapsed: Number(r.elapsed.toFixed(1)), avgBps: Number(avg.toFixed(0)),
      status: r.status, http: r.http, error: cleanErr(r.error || '').slice(0, 160), response: cleanErr(r.body || '').slice(0, 200),
    };
    results.push(row);
    log(`[探针] 结束 ${f.name}：已发送 ${r.uploaded} 字节（${(r.uploaded / 1048576).toFixed(2)} MiB），用时 ${r.elapsed.toFixed(1)}s，均速 ${avg.toFixed(0)} B/s，status=${r.status} http=${r.http}${row.error ? ' error=' + row.error : ''}`);
  }));
  const wall = (Date.now() - started) / 1000;
  const totalUploaded = results.reduce((a, r) => a + r.uploaded, 0);
  const agg = totalUploaded / Math.max(wall, 0.001);
  // 收集本次探针实际产生的附件（严格按本次随机前缀的精确文件名匹配；最多等 3s 让服务端落库）
  await sleep(3000);
  let after = [];
  try { after = await listAttachments(rid); } catch (e) { log('[探针] 读取上传后清单失败：' + (e.message || e)); }
  const own = after.filter((f) => files.some((x) => x.name === f.name));
  // 清理：只删自己生成的精确文件名对应 ID，逐个 DELETE
  const cleanup = [];
  for (const f of own) {
    let deleted = false; let last = '';
    for (let attempt = 1; attempt <= 3 && !deleted; attempt++) {
      const d = giteeDelete(`/releases/${rid}/attach_files/${f.id}`);
      if (d.code >= 200 && d.code < 300) { deleted = true; cleanup.push(`${f.name}#${f.id}: HTTP ${d.code} 已删除`); break; }
      last = `HTTP ${d.code || '无'} ${cleanErr(d.body).slice(0, 160)}`;
      await sleep(1000 * attempt);
    }
    if (!deleted) cleanup.push(`${f.name}#${f.id}: 删除失败 ${last}`);
  }
  let final = [];
  try { final = await listAttachments(rid); } catch (e) { log('[探针] 读取清理后清单失败：' + (e.message || e)); }
  const leftoverProbe = final.filter((f) => files.some((x) => x.name === f.name));
  const lost = before.filter((f) => !final.some((g) => g.id === f.id && g.name === f.name && Number(g.size) === Number(f.size)));
  const unexpected = final.filter((f) => !before.some((g) => g.id === f.id) && !files.some((x) => x.name === f.name));
  try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  log(`[探针] 并发 ${files.length}×${PROBE_SIZE_MB} MiB：墙钟 ${wall.toFixed(1)}s，合计已发送 ${totalUploaded} 字节，聚合均速 ${agg.toFixed(0)} B/s（${(agg / 1024).toFixed(1)} KiB/s）`);
  for (const r of results) log('[探针] 每连接结果 ' + JSON.stringify(r));
  log(`[探针] 清理记录：${cleanup.join(' | ') || '无测试附件落库（均在完成前超时/失败）'}`);
  const ok = leftoverProbe.length === 0 && lost.length === 0 && unexpected.length === 0 && cleanup.every((x) => x.includes('已删除'));
  log('PROBE_RESULT ' + JSON.stringify({ ok, tag: TAG, concurrency: files.length, sizeBytes: size, wallSeconds: Number(wall.toFixed(1)), totalUploaded, aggregateBps: Number(agg.toFixed(0)), created: own.map((f) => ({ id: f.id, name: f.name })), cleanup, leftoverProbe: leftoverProbe.map((f) => f.name), lostExisting: lost.map((f) => f.name), unexpected: unexpected.map((f) => f.name), results }));
  if (!ok) fail(`探针清理/核对未通过：遗留=${leftoverProbe.map((f) => f.name).join(',') || '无'}；原有丢失=${lost.map((f) => f.name).join(',') || '无'}；意外新增=${unexpected.map((f) => f.name).join(',') || '无'}；删除记录=${cleanup.join(' | ') || '无'}`);
}

// 配额交接：仅在显式 HANDOVER_FROM=v1.1.3 且非 DRY_RUN 时删除旧版白名单附件；默认补传路径不碰删除。
async function runHandover() {
  if (!TOKEN) fail('HANDOVER_FROM 需要 GITEE_TOKEN');
  if (HANDOVER_FROM !== 'v1.1.3') fail(`HANDOVER_FROM 仅支持已核对白名单的 v1.1.3（收到 ${HANDOVER_FROM}）`);
  log(`配额交接预检：旧版 ${HANDOVER_FROM} → 目标 ${TAG}`);
  const oldRel = await giteeGet(`/releases/tags/${encodeURIComponent(HANDOVER_FROM)}`);
  if (oldRel.code !== 200 || !oldRel.json || typeof oldRel.json !== 'object' || !oldRel.json.id) fail(`Gitee 上找不到旧版 ${HANDOVER_FROM} 的发行版（HTTP ${oldRel.code || '无'}）`);
  const targetRel = await giteeGet(`/releases/tags/${encodeURIComponent(TAG)}`);
  if (targetRel.code !== 200 || !targetRel.json || typeof targetRel.json !== 'object' || !targetRel.json.id) fail(`Gitee 上找不到目标 ${TAG} 的发行版（HTTP ${targetRel.code || '无'}）`);
  const oldRid = oldRel.json.id;
  const targetRid = targetRel.json.id;
  const oldBefore = await listAttachments(oldRid);
  const targetBefore = await listAttachments(targetRid);
  const bodyHash = (rel) => rel && typeof rel.body === 'string' && rel.body ? crypto.createHash('sha256').update(rel.body).digest('hex') : null;
  const oldBodyBefore = bodyHash(oldRel.json);
  log(`旧版 ${HANDOVER_FROM}（id=${oldRid}）当前附件 ${oldBefore.length} 个；目标 ${TAG}（id=${targetRid}）当前附件 ${targetBefore.length} 个：${targetBefore.map((f) => `${f.name}#${f.id}`).join(', ') || '无'}`);
  if (!oldBefore.length) {
    log(`旧版 ${HANDOVER_FROM} 已无附件，配额交接已完成（幂等跳过）`);
    return { alreadyDone: true };
  }
  // 严格白名单：旧版只允许删除预登记的 11 个名字
  const invalidOld = oldBefore.filter((f) => !HANDOVER_V113_ALLOWLIST.has(f.name));
  if (invalidOld.length) fail(`旧版 ${HANDOVER_FROM} 存在白名单之外的附件，拒绝删除：${invalidOld.map((f) => `${f.name}#${f.id}`).join(', ')}`);
  // 目标发行版只允许已有本次目标 SHA256SUMS；不得有探针残留或其它意外附件
  const unexpectedTarget = targetBefore.filter((f) => f.name !== 'SHA256SUMS' || Number(f.size) !== 1595);
  if (unexpectedTarget.length) fail(`目标 ${TAG} 当前存在非预期附件，拒绝交接（只允许 SHA256SUMS 1595 字节）：${unexpectedTarget.map((f) => `${f.name}#${f.id}(${f.size})`).join(', ')}`);
  // 删除前确认 GitHub 旧 Release 仍保留同名同大小资产（日后可回传）
  const ghOld = getGithubRelease(HANDOVER_FROM);
  const ghAssets = (ghOld.assets || []).filter((a) => a && a.state === 'uploaded');
  const unbacked = oldBefore.filter((f) => {
    const a = ghAssets.find((x) => x.name === f.name);
    return !a || Number(a.size) !== Number(f.size);
  });
  if (unbacked.length) fail(`GitHub Release ${HANDOVER_FROM} 没有同名同大小资产可回传，拒绝删除：${unbacked.map((f) => `${f.name}(${f.size})`).join(', ')}`);
  const plan = {
    snapshotAt: new Date().toISOString(), fromTag: HANDOVER_FROM, fromReleaseId: oldRid, targetTag: TAG, targetReleaseId: targetRid,
    allowlist: [...HANDOVER_V113_ALLOWLIST], fromSourceAssets: (oldRel.json.assets || []).map((a) => a && a.name).filter(Boolean),
    oldAttachments: oldBefore, targetAttachmentsBefore: targetBefore, githubBackupVerified: true, githubAssetCount: ghAssets.length,
  };
  log('HANDOVER_PLAN ' + JSON.stringify(plan));
  log(`交接前核对通过：旧版 ${oldBefore.length} 个附件全部在白名单内，且 GitHub ${HANDOVER_FROM} 有同名同大小资产可回传`);
  if (DRY_RUN) { log('DRY_RUN=true：配额交接只预检不删除，退出上传/删除路径'); return { dryRun: true, plan }; }
  if (oldBefore.length !== HANDOVER_V113_ALLOWLIST.size) log(`注意：旧版当前剩 ${oldBefore.length}/${HANDOVER_V113_ALLOWLIST.size} 个附件（视为幂等续删）`);
  const results = [];
  for (const f of oldBefore) {
    let deleted = false; let last = ''; let code = 0;
    for (let attempt = 1; attempt <= 3 && !deleted; attempt++) {
      const d = giteeDelete(`/releases/${oldRid}/attach_files/${f.id}`);
      code = d.code; last = `HTTP ${d.code || '无'} ${cleanErr(d.body).slice(0, 160)}`;
      if (d.code >= 200 && d.code < 300) {
        deleted = true;
        results.push({ id: f.id, name: f.name, size: f.size, http: d.code, deleted: true });
        log(`HANDOVER_DELETE #${f.id} ${f.name}（${f.size} 字节）→ HTTP ${d.code} 已删除`);
        break;
      }
      log(`HANDOVER_DELETE_RETRY #${f.id} ${f.name} attempt=${attempt} ${last}`);
      await sleep(1000 * attempt);
    }
    if (!deleted) {
      results.push({ id: f.id, name: f.name, size: f.size, http: code, deleted: false, error: last });
      log(`HANDOVER_DELETE_FAILED #${f.id} ${f.name} → ${last}`);
    }
  }
  const oldAfter = await listAttachments(oldRid);
  const targetAfter = await listAttachments(targetRid);
  const oldRelAfter = await giteeGet(`/releases/tags/${encodeURIComponent(HANDOVER_FROM)}`);
  const oldBodyAfter = oldRelAfter.json ? bodyHash(oldRelAfter.json) : null;
  const summary = {
    fromTag: HANDOVER_FROM, fromReleaseId: oldRid, targetTag: TAG, targetReleaseId: targetRid,
    oldAttachmentCountBefore: oldBefore.length, oldAttachmentCountAfter: oldAfter.length,
    deletedCount: results.filter((r) => r.deleted).length, failed: results.filter((r) => !r.deleted),
    oldReleaseStillExists: oldRelAfter.code === 200 && !!oldRelAfter.json, oldReleaseBodyUnchanged: oldBodyBefore !== null && oldBodyBefore === oldBodyAfter,
    oldReleaseBodySha256: oldBodyAfter, fromSourceAssetsAfter: (oldRelAfter.json && oldRelAfter.json.assets || []).map((a) => a && a.name).filter(Boolean),
    remainingOldAttachments: oldAfter.map((f) => `${f.name}#${f.id}`), targetAttachmentsAfter: targetAfter.map((f) => f.name), results,
  };
  log('HANDOVER_RESULT ' + JSON.stringify(summary));
  if (results.some((r) => !r.deleted) || oldAfter.length) fail(`配额交接未完成：旧版仍剩 ${oldAfter.length} 个附件；失败 ${results.filter((r) => !r.deleted).length} 个`);
  if (!oldRelAfter.json || oldBodyBefore !== oldBodyAfter) fail('配额交接后旧版发行版状态异常（不存在或正文被改动），终止后续上传');
  log(`配额交接完成：v1.1.3 旧附件 ${oldBefore.length}→0，Release 正文未变、源码包保留；继续补传 ${TAG}`);
  return { done: true };
}

async function main() {
  // ── 0. 令牌与 Gitee 连通性预检 ────────────────────────────────────────────────
  if (TOKEN) {
    let code = 0; let json = null; let lastStatus = -1; let lastErr = '';
    for (let attempt = 1; attempt <= 5; attempt++) {
      const r = runCurl(['--noproxy', '*', '--connect-timeout', '30', '-m', '60', '-w', '\n%{http_code}',
        '-H', `Authorization: Bearer ${TOKEN}`, 'https://gitee.com/api/v5/user'], { timeout: 70000 });
      const raw = r.stdout || '';
      const idx = raw.lastIndexOf('\n');
      code = idx >= 0 ? Number.parseInt(raw.slice(idx + 1), 10) : 0;
      json = null;
      try { json = JSON.parse(raw.slice(0, idx)); } catch { /* ignore */ }
      lastStatus = r.status; lastErr = cleanErr(r.stderr).slice(0, 160);
      if (code === 200 && json && json.login) break;
      // 401/403 是令牌/权限问题，重试无意义；其余网络错误/5xx 重试
      if (code === 401 || code === 403) break;
      if (attempt < 5) {
        log(`Gitee GET /user 第 ${attempt}/5 次失败（curl=${r.status} HTTP=${code || '无'} ${lastErr}），稍后重试`);
        await sleep(3000 * attempt);
      }
    }
    if (code !== 200 || !json || !json.login) {
      fail(`GITEE_TOKEN 校验失败或 Gitee API 暂不可用（GET /user → curl=${lastStatus} HTTP ${code || '无'} ${lastErr}）；令牌须勾 projects 权限`);
    }
    log(`Gitee 令牌校验通过：账号 ${json.login}（不输出令牌）`);
  } else if (!DRY_RUN) {
    fail('缺 GITEE_TOKEN（Gitee 私人令牌，勾 projects）；只做下载校验请设置 DRY_RUN=true');
  } else {
    log('未设置 GITEE_TOKEN，dry-run 仅做公开读取与下载校验');
  }
  if (PROBE) { await runProbe(); return; }
  if (HANDOVER_FROM) {
    await runHandover();
    if (DRY_RUN) return;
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
  // 与 gitee-attach.cjs 同口径：`-darwin-` 是为旧版自更新保留的一版过渡别名，不进 Gitee。
  const eligibleAssets = allAssets.filter((a) => !/-darwin-/.test(a.name));
  let targets = eligibleAssets.slice();
  if (ONLY.length) {
    const unknown = ONLY.filter((n) => !eligibleAssets.some((a) => a.name === n) && !allAssets.some((a) => a.name === n));
    if (unknown.length) fail(`ONLY 指定的附件不在 GitHub Release 资产里：${unknown.join(', ')}`);
    const darwinOnly = ONLY.filter((n) => /-darwin-/.test(n));
    if (darwinOnly.length) fail(`ONLY 指定了不进 Gitee 的 darwin 过渡别名：${darwinOnly.join(', ')}（目标口径为非 darwin 产物 + SHA256SUMS）`);
    targets = eligibleAssets.filter((a) => ONLY.includes(a.name));
    if (!targets.some((a) => a.name === 'SHA256SUMS')) targets.unshift(manifestAsset);
  }
  log(`GitHub 资产 ${allAssets.length} 个（其中 ${allAssets.length - eligibleAssets.length} 个 darwin 过渡别名不进 Gitee）；本次目标 ${targets.length} 个（${targets.map((a) => a.name).join(', ')}）`);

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
  const gRel = await giteeGet(`/releases/tags/${encodeURIComponent(TAG)}`);
  if (gRel.code !== 200 || !gRel.json || typeof gRel.json !== 'object' || !gRel.json.id) {
    fail(`Gitee 上找不到 ${TAG} 的发行版或 API 不可用（HTTP ${gRel.code || '无'}）——不发新 Release，请先确认正文已存在`);
  }
  const rid = gRel.json.id;
  log(`Gitee 发行版 ${TAG}：id=${rid}`);
  const listGiteeAttachments = () => listAttachments(rid);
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

  // ── 4. 补传缺失附件（可并发；SHA256SUMS 优先，其余按 GitHub 资产顺序）──────────────
  if (missing.length) {
    const ordered = missing.filter((a) => a.name === 'SHA256SUMS').concat(missing.filter((a) => a.name !== 'SHA256SUMS'));
    const failures = [];
    let finishedCount = 0;
    async function uploadAsset(a, orderNo) {
      const p = path.join(DL_DIR, a.name);
      let ok = false;
      let lastErr = '';
      log(`== [${orderNo}/${ordered.length}] 开始上传 ${a.name}（${(a.size / 1048576).toFixed(1)} MiB）==`);
      for (let attempt = 1; attempt <= ATTEMPTS && !ok; attempt++) {
        if (attempt > 1) log(`== [${orderNo}/${ordered.length}] 重试 ${attempt}/${ATTEMPTS}：${a.name} ==`);
        const r = await uploadOnce(p, rid);
        const elapsed = Number(r.elapsed).toFixed(1);
        const uploadedMiB = (r.uploaded / 1048576).toFixed(2);
        const snippet = cleanErr(r.body || '').slice(0, 260);
        if (r.status === 0 && r.http >= 200 && r.http < 300) {
          // HTTP 2xx 后再列附件确认真正落库（名字 + 大小）
          let found = null;
          for (let k = 0; k < 3 && !found; k++) {
            await sleep(k === 0 ? 800 : 2000);
            const now = await listGiteeAttachments();
            found = now.find((f) => f.name === a.name && Number(f.size) === a.size) || null;
          }
          if (found) {
            ok = true;
            log(`✓ 已上传 ${a.name}（${found.size} 字节，Gitee 附件 id=${found.id}，HTTP ${r.http}，用时 ${elapsed}s，均速 ${(r.uploaded / 1024 / Math.max(r.elapsed, 0.001)).toFixed(1)} KiB/s）`);
            break;
          }
          lastErr = `HTTP ${r.http} 但附件清单未确认到同名同大小条目（响应：${snippet}）`;
        } else {
          lastErr = `status=${r.status} HTTP ${r.http || '无'} 已发送=${uploadedMiB}MiB(${r.uploaded}字节) 用时=${elapsed}s${r.error ? ' error=' + cleanErr(r.error).slice(0, 200) : ''}${snippet ? ' 响应=' + snippet : ''}`;
        }
        log(`✗ [${orderNo}/${ordered.length}] 第 ${attempt}/${ATTEMPTS} 次上传未成功：${a.name}：${lastErr}`);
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
      finishedCount++;
      if (!ok) {
        failures.push(`${a.name}：${lastErr}`);
        log(`!! [${finishedCount}/${ordered.length}] 上传失败：${a.name}`);
      } else {
        log(`-- 上传进度 ${finishedCount}/${ordered.length} 完成：${a.name}`);
      }
    }
    let cursor = 0;
    const workers = Math.min(CONCURRENCY, ordered.length);
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= ordered.length) return;
        await uploadAsset(ordered[idx], idx + 1);
      }
    };
    log(`开始上传 ${ordered.length} 个缺失附件：并发 ${workers}（单文件单次上限 ${MAX_TIME}s，重试 ${ATTEMPTS} 次，低速中止 ${SPEED_LIMIT} B/s × ${SPEED_TIME}s）`);
    await Promise.all(Array.from({ length: workers }, () => worker()));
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

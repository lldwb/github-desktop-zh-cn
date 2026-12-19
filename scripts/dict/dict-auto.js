// dict-auto.js — 按官方新版本产物自动产出字典（CI 定时任务与人肉回填共用同一条链路）
//
//   官方发新版本 → 取两平台产物 → 以历史字典为锚核对每条键在新产物里的形态
//     → 官方新增的界面文案走 AI 翻译 → dict-edit 事务写入 → 组名推断
//       → 干跑校验（替换 + 语法 + 生效比例）→ 出报告
//
// 为什么是「产物驱动」而不是「源码驱动」：字典的键就是产物里的字面量（patch.js 做的是产物
// 字符串替换），「新版本还该保留哪些键」这个问题的答案只能在产物里找。
//
// 【候选口径】这是本文件最要紧的取舍。产物里能提取出的字面量有近 2000 条，但「是不是界面文案」
// 在静态层面无从判断——实测 3.6.6 的 macOS 产物：字面量侧 1714 条候选里有 1138 条是枚举值
// （`Canceled`）、事件名（`PageDown`）、注册表配置（`VSCodium`）、URL 片段（`/graphql`）、
// 第三方包标识符这类东西，与真文案形态上无从区分。把 `/graphql` 写进字典翻成中文，
// 替换下去就是当场改坏 API 调用。故：
//
//   ① 继承：以历史字典的键为锚。它们是人审过的界面文案，逐条查在新产物里还存不存在
//      （不存在的就是官方删了，丢弃）。这是字典的主体，也是零风险的。
//   ② 新增：只取「源码 JSX 文本节点里有、产物里也有」的候选（scan.collectCandidates 的
//      jsx 标记）。同口径下 3.6.6 的 150 条里 130 条命中既有字典，准确率与字面量侧天差地别。
//   ③ 字面量侧新增一律不自动收录——真文案会被淹没在噪声里。它们照旧出现在 scan 的候选
//      报告里由人工判断，这是第 3 章就在跑的既有流程。
//
// 【平台分段】只有「macOS 产物独有」的进 macos 段，其余一律进 common。
// 不把「Windows 独有」的分出去，是因为没有 Linux 产物可查，而 Linux 版走的是与 Windows 相同的
// 非 darwin 分支（助记符 & 与 sentence case 都在）——分出去会让 Linux 用户平白少一批条目。
// 反过来 macOS 独有的（无 & 的 label、Title Case）在其它平台本就不存在，分出去功能等价且语义正确。
// 一句话：宁可多收（放 common，最多多一条永不命中的键），不可漏收。
'use strict';

const fs = require('fs');
const path = require('path');
const common = require('../common');
const versionProfile = require('../version-profile');
const dictAi = require('./dict-ai');
const dictEdit = require('./dict-edit');
const dictGroups = require('./dict-groups');
const releaseAssets = require('./release-assets');
const scan = require('../cmd/scan');
const contextMenu = require('../inject/context-menu');

// 生效比例下限：字典条目里至少这么多条能在产物上真正替换到。
// 每一条键都是「确认过在新产物里存在」才写进去的，理应条条命中；低于阈值说明写入链路出了问题。
const MIN_HIT_RATE = 0.95;
// 未译比例上限（相对新增条目）。超过说明 AI 链路本身出了问题，不是个别条目译不出来。
const MAX_UNTRANSLATED_RATE = 0.3;

const PLATFORMS = ['windows', 'macos'];
// 两个目标文件——SSOT 在 common.js（与 patch / restore / verify / scan 共用同一份清单）
const TARGETS = common.TARGETS;
// 最低候选长度，与 scan.js 的默认值一致
const MIN_LENGTH = 8;

// 已有字典时怎么办：
//   skip（默认）——跳过。定时任务靠它保持幂等：每日跑一次不会重跑已产出的版本、白烧 tokens；
//   diff        ——照常产出但**不写盘**，把产出与磁盘上那份逐键比一遍报差异（纯只读，零风险）；
//   overwrite   ——产出后整体覆盖。失败时恢复原内容而非删除，否则「覆盖」会把原有的那份一起弄丢。
const ON_EXIST = 'skip';
const ON_EXIST_MODES = ['skip', 'diff', 'overwrite'];

// diff 报告里每类差异最多留多少条明细。差异通常只有几十条，上限防的是「换了继承来源」这类
// 整体性变化——那时报告 JSON 会被几千条明细撑大，而人真正要看的是总数与分布。
const DIFF_LIMIT = 500;

// ============================ 参数 ============================

function parseArgs(argv) {
  const args = {
    version: null, arch: 'x64', work: null, report: null,
    dryRun: false, noAi: false, reuse: false, onExist: ON_EXIST,
    aiBase: null, aiKey: null, aiModel: null, aiEffort: null, aiTimeout: null, token: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version') args.version = argv[++i];
    else if (a === '--arch') args.arch = argv[++i];
    else if (a === '--work') args.work = argv[++i];
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--on-exist') args.onExist = argv[++i];
    else if (a === '--ai-base') args.aiBase = argv[++i];
    else if (a === '--ai-key') args.aiKey = argv[++i];
    else if (a === '--ai-model') args.aiModel = argv[++i];
    else if (a === '--ai-effort') args.aiEffort = argv[++i];
    else if (a === '--ai-timeout') args.aiTimeout = argv[++i];
    else if (a === '--token') args.token = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--no-ai') args.noAi = true;
    else if (a === '--reuse') args.reuse = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`未知参数：${a}（--help 查看用法）`);
  }
  if (!ON_EXIST_MODES.includes(args.onExist)) {
    throw new Error(`--on-exist 取值非法：${args.onExist}（可用：${ON_EXIST_MODES.join(' / ')}）`);
  }
  return args;
}

function printHelp() {
  console.log(`用法：node scripts/dict/dict-auto.js [选项]

按官方产物自动产出字典：取两平台产物 → 以历史字典为锚核对每条键在新产物里的形态 →
官方新增的界面文案走 AI 翻译 → 经 dict-edit 事务写入 → 推断组名 → 干跑校验。

版本已有字典默认跳过（幂等）；传多个版本按升序逐个产出，前一个正好是后一个的继承来源。
要重跑一个已有字典的版本，用 --on-exist 显式说明意图。

选项：
  --version <版本>   官方版本号，逗号分隔可传多个（默认取官方最新正式版）
  --arch <架构>      取哪个架构的产物（默认 x64；同版本各架构的文案相同）
  --work <目录>      产物与中间文件目录（默认 tmp/release）
  --report <文件>    把统计写成 JSON（CI 据此拼提交信息与判断是否继续）
  --on-exist <模式>  已有字典时怎么办（默认 skip）：
                       skip      跳过——定时任务靠它保持幂等，不会重跑已产出的版本
                       diff      照常产出但不写盘，与磁盘上那份逐键对比后报差异。只读操作，
                                 跑完磁盘毫无变化。照常调 AI：跳过的话新增候选会全变成
                                 「未译」而被剔除，对比结果里将尽是并不存在的「删除」
                       overwrite 产出后整体覆盖；失败则恢复原内容，不会把旧的弄丢
  --dry-run          算完就停，不写字典（本地验证用）
  --no-ai            只继承不翻译（缺译文的新增条目记为未译）
  --reuse            复用 --work 下已提取的产物，不重新下载
  --ai-base <URL>    OpenAI 兼容接口的 base url（默认取环境变量 AI_BASE_URL）
  --ai-key <密钥>    接口密钥（默认取 AI_API_KEY）
  --ai-model <模型>  模型名（默认取 AI_MODEL）
  --ai-effort <档位> 思考强度（reasoning_effort，如 low / medium / high / max；默认 low，
                     给 none 表示不带该字段、用接口自己的默认档）
  --ai-timeout <秒>  单次请求超时秒数（默认 120；高思考强度要放大，见下方说明）
  --token <令牌>     GitHub API 令牌，仅用于提高取版本号时的速率上限
  -h, --help         显示本帮助

环境变量：AI_BASE_URL / AI_API_KEY / AI_MODEL / AI_REASONING_EFFORT / AI_TIMEOUT_SEC
提供默认值，命令行参数优先。

思考强度：默认 low——批量翻译界面短句用不上深度推理，最低档的思考量约为最高档的 1/6
（实测 deepseek-v4-flash 回答同一个简单问题：low 1847、high 6526、max 11979 思考 tokens），
而耗时涨得更快（同一问题：不传该字段 10 秒，max 档 97 秒）。开高思考强度时务必同步放大
--ai-timeout，否则每批都会超时并退化成逐条重试（更慢、请求数还翻倍）。
取值原样透传给接口、不校验——不同网关认的档位不同，服务端不认识的会被忽略或报错，
真遇到报错时用 none 退回接口自己的默认档。`);
}

// ============================ 目标版本 ============================

// 解析要产出的版本列表。回填时按升序——前一个产出的字典正好是后一个的继承来源，
// 顺序反了会让本该继承到的译文全部走 AI 重译一遍。
async function resolveVersions(spec, token) {
  if (!spec) {
    const r = await releaseAssets.latestVersion({ token });
    console.log(`官方最新正式版：${r.version}（${r.publishedAt || '未知发布时间'}）`);
    return [r.version];
  }
  const list = spec.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new Error('--version 没给出有效版本号');
  return list.sort(common.compareVersions);
}

// ============================ 历史译文 ============================

// 「原样键 → 译文」的历史表，供继承用。版本降序合并、同键先见者胜：新版本的译文优先。
// 坏字典跳过而不报错——它自己的 validate 会报出来，不该拦住新版本的产出。
function inheritTable(exclude) {
  const table = new Map();
  const versions = common.listDictVersions().filter((v) => !exclude.includes(v));
  for (const v of [...versions].reverse()) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(common.dictFile(v), 'utf8'));
    } catch {
      continue;
    }
    for (const seg of common.SEGMENT_NAMES) {
      for (const [k, zh] of Object.entries(raw[seg] || {})) {
        if (typeof zh === 'string' && zh && !table.has(k)) table.set(k, zh);
      }
    }
  }
  return { table, versions };
}

// ============================ 产物侧索引 ============================

// 产物里的字符串字面量索引。exact 是「字面量原文 → 它出现在哪几个产物文件」；
// lower 是「全小写形态 → 真实形态集合」，供「官方只改了大小写」的兜底。
// 整模板键（含反引号与 ${} 的整段）一并收录：patch 的替换就是按 l.content 整串匹配的。
function literalIndex(appDir) {
  const exact = new Map();
  const lower = new Map();
  for (const f of TARGETS) {
    const src = fs.readFileSync(path.join(appDir, f), 'utf8');
    for (const l of common.stringLiterals(src)) {
      const t = l.content;
      if (!exact.has(t)) {
        exact.set(t, new Set());
        const lk = t.toLowerCase();
        if (!lower.has(lk)) lower.set(lk, new Set());
        lower.get(lk).add(t);
      }
      exact.get(t).add(f);
    }
  }
  return { exact, lower };
}

// 把「注入块写进 main.js 的英文字面量」并入产物索引。右键菜单汉化（scripts/inject/context-menu.js）
// 会往 main.js 里写编辑项标签（'&Undo' / 'Delete' / 'Select &all' …）。它们在**官方产物**里并不存在
// （标签由 Electron 运行时按 role 生成、产物里只有 role 名），但 patch 之后就是 main.js 的真实形态，
// 字典要替换的正是这些字面量。
//
// 不给索引补这一步，继承的判据（「这条键在新产物里还在不在」）会把这些键一律判成「官方已删除」：
// 实测 3.6.7 因此丢了 `main.js|Delete`（该键是 6ad2f24 随右键菜单汉化一起人工加入的），CI 的
// 「仓库里每个版本的字典都覆盖了注入的标签」测试在 run #35 当场变红，而这份缺键字典又因 workflow
// 的提交步骤没设测试门禁被提交上了 main——此后每次定时任务 checkout 到它都会再红一遍。
//
// 只并 main.js 的文件归属（注入目标就是它）；两平台各并自己那套标签（darwin 那套不带 &）。
// 标签表现在由**该版本的替换逻辑档案**提供（dictionaries/<版本>/patch.json 的
// injections.context-menu.labels）：版本升级时官方可能改标签文案，按档案取才不会漏/多。
// 兼容入参：darwinOrLabels 为布尔时退回注入器的过渡默认表（仅为既有单测与「档案尚不可用」
// 的历史调用保留；生产路径（buildOne）一律传档案标签表）。
// 更新管控（scripts/inject/update-control.js）的注入块里没有界面文案、只有路径与判定代码，故不并。
function withInjectedLiterals(idx, darwinOrLabels) {
  const labels =
    typeof darwinOrLabels === 'object' && darwinOrLabels !== null
      ? darwinOrLabels
      : contextMenu.labelsFor(!!darwinOrLabels);
  const add = (text) => {
    if (!idx.exact.has(text)) idx.exact.set(text, new Set());
    idx.exact.get(text).add('main.js');
    const lk = text.toLowerCase();
    if (!idx.lower.has(lk)) idx.lower.set(lk, new Set());
    idx.lower.get(lk).add(text);
  };
  for (const l of common.stringLiterals(contextMenu.buildInjection({ labels }))) add(l.content);
  return idx;
}

// 某个字典键（可能是 `main.js|原文` 形式的作用域键）在本平台产物里的真实形态；不存在则 null。
// 先试精确形态，再退到「只差大小写」的形态——官方把 Copy file path 改成 Copy File Path
// 这类纯大小写微调很常见，不该让整条译文因此丢掉。作用域键只认它绑定的那个文件。
//
// 但大小写兜底**只对含空白的多词文案开放**，单形态键（无空白的单个 token）一律只认精确形态。
// 产物里单 token 的小写形态几乎都是代码标识符而非文案：`cut`/`find`/`paste`/`redo` 是 Electron
// 菜单 role 值、`install` 是 Git LFS 子命令参数、`options` 是属性描述符键名、`enterprise` 是
// 4.0.0 里新增的分组/认证标识（实测 9 处全为内部逻辑）——照兜底会把这些标识替换成中文、破坏功能。
// 旧守卫按「不足 8 字符」拦短键，长度 ≥8 的单 token 仍会被兜底命中：4.0.0/4.0.1 的
// `Enterprise`→`enterprise` 就是这样被继承成「企业版」写进字典的（更早 3.6.0/3.6.4 回填时
// `Endpoint`→`endpoint` 也经同一路径进入字典）。实测 13 个官方 Windows 产物（全历史表）：
// 3.6.0/3.6.4 各 200→199 条兜底、拦下 `Endpoint`→`endpoint`；3.6.5～3.7.2 各 201～202 条、
// 拦 0 条（这些产物里大写形态有精确命中）；4.0.0/4.0.1 各 203→202 条、拦下 `Enterprise`→
// `enterprise`；保留的 199～202 条全部是多词文案（Copy file path → Copy File Path）；
// 单 token 的书写变体（如 `GitHub.com` vs `github.com`）属域名/标识符，宁可留英文也不猜。
function resolveIn(idx, key) {
  const { file, key: bare } = common.splitScopedKey(key);
  const exact = idx.exact.get(bare);
  if (exact && (!file || exact.has(file))) return { text: bare, files: exact };
  if (!/\s/.test(bare)) return null;
  const cands = idx.lower.get(bare.toLowerCase());
  if (cands) {
    // 排序后取首见，保证同输入必定同输出
    for (const t of [...cands].sort()) {
      const files = idx.exact.get(t);
      if (!file || files.has(file)) return { text: t, files };
    }
  }
  return null;
}

// 已知混合用途字面量：同一个字面量既参与逻辑（比较/查表）又参与显示，字典按整串匹配无法只换显示处。
// 按 `docs/agents/翻译维护.md`「显示与逻辑复用同一字面量」的规则，这类形态应保持英文、由整模板键覆盖显示；
// 自动产出**不从历史并集继承**它们：
//   - `renderer.js|files`：3.6.x 里只用于显示（renderFileHeader / 冲突合并提示）；3.7.1 起同一字面量又出现在
//     两处 `"files"!==…rev-parse --show-ref-format…`（git 运行时输出）比较里——继承进新版本就会把
//     辅助提交快照校验与 `withRefLock` 路径改坏。3.7.1～4.0.1 已按整模板方案清理（删 `files` 与 ` changed `、
//     补各自的 `(0,Xx.Z)(n) conflicted ${s}` 整模板键）。
//   - `renderer.js| changed `：与 `files` 成对；单独继承会在文件列表头渲染出「2 个更改的 files」半截混排，
//     清理后该列表头按 README「已知限制」整句保持英文 `2 changed files`。
// 旧 3.6.x 字典仍保留这两个显示用途键（历史版本不改写显示），没有这道拦截时它们会在下一个新版本
// 被历史并集重新继承回来——这正是本条存在的理由。裸键（无作用域）一并拦，防历史里换形态写入。
const MIXED_USE_KEYS = new Set(['renderer.js|files', 'files', 'renderer.js| changed ', ' changed ']);

// ============================ 候选与分段 ============================

// 「裸小写标识符」形态：不含空白、全部小写、只由 ASCII 字母数字与 _ $ . / - 组成且至少一个字母。
// 产物里这类形态几乎都是内部标识（属性名、枚举值、CSS 类、域名、路径片段），不是界面文案——
// 界面文案即使只有一个词也按 sentenceCase 首字母大写（Edit / Accounts / Description）。
// 4.0.0 的 `accounts` 就是源码 JSX 文本 `Accounts` 经「忽略大小写」归一后误配到产物里的小写
// 标识上，被当成新增候选送给 AI 译成「账户」写进字典。自动候选一律不收这种形态：宁可留英文，
// 也不把内部标识翻成中文；正常的多词/首字母大写 UI 候选不受影响。
// 字符集之外的标点（`+` / `:` / 非 ASCII 等）不在本判定内，含这些字符的无空白小写串仍由
// scan 的 JSX 标记与人工评审兜底（已知残余风险，见 tasks.md 6.6 / 独立验收报告）。
function isLowercaseIdentifierForm(text) {
  return (
    typeof text === 'string' &&
    !/\s/.test(text) &&
    /[a-z]/.test(text) &&
    text === text.toLowerCase() &&
    /^[A-Za-z0-9_$.\/-]+$/.test(text)
  );
}

// 把历史字典的键与 JSX 新增候选，按「在本平台产物里的真实形态」归到各平台。
// 返回 { perPlatform, stats, pending }：
//   perPlatform[p] 是 Map<该平台的真实键（含作用域前缀）, { zh | null }>，zh 为 null 表示待译；
//   pending 是待译条目，每条自带它在哪些平台的哪个键上落地。
function buildCandidates({ indexes, history, jsxFound }) {
  const perPlatform = { windows: new Map(), macos: new Map() };
  const stats = { inherited: 0, dropped: 0, variant: 0, added: 0 };
  const pending = [];
  const dropped = [];

  // 同一个形态可能被多条历史键命中：macos 段的 `Open With…` 精确命中，而 common 段的
  // `Open with…` 只能兜底命中同一形态。精确命中必须压过兜底——字典维护者按实际形态逐条写入，
  // 与该形态逐字一致的那条键，译文才是为这个形态定制的（macOS 的「用其他应用打开…」比
  // common 的「打开方式…」更贴合该平台习惯）。没有这一条，先遍历到的 common 段会把它挤掉。
  const put = (p, key, entry, exact) => {
    const old = perPlatform[p].get(key);
    if (!old || (exact && !old.exact)) perPlatform[p].set(key, { ...entry, exact: !!exact });
  };

  // ① 历史字典的键：逐条核对在新产物里还在不在、形态变没变
  for (const [key, zh] of history) {
    // 混合用途字面量不进自动继承（见 MIXED_USE_KEYS 注释）：旧字典里的显示用途键不得在
    // 新版本复活成逻辑替换。
    if (MIXED_USE_KEYS.has(key)) {
      stats.dropped++;
      dropped.push(key);
      continue;
    }
    const { file, key: bare } = common.splitScopedKey(key);
    let alive = false;
    for (const p of PLATFORMS) {
      const r = resolveIn(indexes[p], key);
      if (!r) continue;
      alive = true;
      if (r.text !== bare) stats.variant++;
      put(p, (file ? `${file}|` : '') + r.text, { zh }, r.text === bare);
    }
    if (alive) stats.inherited++;
    else {
      stats.dropped++;
      dropped.push(key);
    }
  }

  // ② JSX 文本节点：官方在元素里新写的显示文案。字面量侧的候选一律不收（理由见文件头）。
  // 同一个文本在两平台的形态可能不同（Title Case vs sentence case），按真实形态各立一条待译，
  // 译文分别贴合各平台的书写惯例。
  //
  // 只收「该形态还没有译文」的：候选的文本可能与某条历史键只差大小写，而那条形态早已由
  // ① 继承到了译文。这类不该进待译队列——既白花 tokens，更要紧的是 AI 的译文会覆盖掉人工
  // 审过的那一条（实测 3.6.7 的候选由 22 条降到 20 条，即拦下 2 条这类重复请求；那次译文
  // 恰好相同，才没显出问题）。
  const byForm = new Map();
  for (const [text, info] of jsxFound) {
    if (!info.jsx || history.has(text)) continue;
    // 自动候选不进 AI：全小写裸标识符不是界面文案（4.0.0 的 `accounts` 即由此误入）。
    if (isLowercaseIdentifierForm(text)) continue;
    // 已知混合用途字面量同样不作为新增候选（不自动翻译 `files` / ` changed `）。
    if (MIXED_USE_KEYS.has(text)) continue;
    for (const p of PLATFORMS) {
      const r = resolveIn(indexes[p], text);
      if (!r) continue;
      const slot = perPlatform[p].get(r.text);
      if (slot && typeof slot.zh === 'string') continue;
      let item = byForm.get(r.text);
      if (!item) {
        item = { text: r.text, source: info.source, targets: [] };
        byForm.set(r.text, item);
        pending.push(item);
      }
      if (!slot) perPlatform[p].set(r.text, { zh: null, item });
      item.targets.push({ platform: p, key: r.text });
    }
  }
  // added 的口径是「需要 AI 的形态数」，与 translated + echoed + untranslated 对齐；
  // 被 ① 覆盖掉的候选不算新增——它们的形态在产物里早已存在，只是官方改了大小写
  stats.added = pending.length;

  return { perPlatform, stats, pending, dropped };
}

// 分段：common 段收「在 Windows 产物里存在的形态」，macos 段收「只在 macOS 产物里存在的形态」。
// 注意判据用的是产品物里的字面量，而不是 perPlatform.windows 里有没有这条键——同一条历史键
// 在两平台可能解析出不同形态（Windows 精确命中 Options、macOS 只找得到 options），
// 后者若在 Windows 产物里同样存在，就该归 common，否则会凭空造出一条只在 macOS 生效的键。
// 未译条目（zh 为 null）不写入——写进去既不产生替换效果，又会让 validate 持续报空译提示。
function toSegments(perPlatform, winExact) {
  const commonSeg = {};
  const macosSeg = {};
  const skipped = [];
  for (const [k, v] of [...perPlatform.windows].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (typeof v.zh === 'string') commonSeg[k] = v.zh;
    else skipped.push(k);
  }
  for (const [k, v] of [...perPlatform.macos].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const shared = winExact.has(common.splitScopedKey(k).key);
    if (typeof v.zh !== 'string') {
      skipped.push(k);
    } else if (shared) {
      if (!(k in commonSeg)) commonSeg[k] = v.zh;
    } else {
      macosSeg[k] = v.zh;
    }
  }
  return { segments: { common: commonSeg, macos: macosSeg, windows: {}, linux: {} }, skipped };
}


// ============================ 干跑校验 ============================

// 把字典套回产物（内存里替换，不落盘），统计生效条目数并做补丁后语法校验。
// 收的是内存里的 segments 而非磁盘上的字典——dry-run 时字典还没写。
//
// 分母只算「本平台产物里真实存在的键」：common 段里有一批 Windows 专有的键
// （Show in Explorer、&Options… 之类），它们在 macOS 产物里根本没有，拿它们去算
// macOS 侧的命中率只会让数字失真。判据用产物字面量索引，与写入时的判据同源。
function dryRunPlatform(appDir, version, segments, platform, idx) {
  const doc = { _meta: { version, formatVersion: 2 }, groups: {}, ...segments };
  const entries = common.buildEntries(doc, version, platform);
  const scoped = {};
  const effective = new Set();
  for (const f of TARGETS) {
    scoped[f] = common.scopedEntries(entries, f);
    for (const k of scoped[f].keys()) if (idx.exact.has(k)) effective.add(k);
  }
  const hit = new Set();
  let hits = 0;
  for (const f of TARGETS) {
    const file = path.join(appDir, f);
    const r = common.applyDictInStrings(fs.readFileSync(file, 'utf8'), scoped[f]);
    const syn = common.checkSyntax(r.content, file);
    if (!syn.ok) {
      return { ok: false, error: `${f} 替换后语法不过：${syn.output}`, hits, effective: effective.size, hit: hit.size };
    }
    hits += r.total;
    for (const k of r.perKey.keys()) hit.add(k);
  }
  // 未命中的键：整模板键替换时会覆盖它内部的文本段（applyDictInStrings 里外层优先），
  // 那些文本段自然不会单独命中——这是既有设计的预期结果，不该混进异常清单。
  const missed = [...effective].filter((k) => !hit.has(k));
  const templates = [...hit].filter((k) => k.startsWith('`'));
  const unexpected = missed.filter((k) => !templates.some((t) => t.includes(k)));
  return {
    ok: true,
    hits,
    effective: effective.size,
    hit: hit.size,
    rate: effective.size ? hit.size / effective.size : 1,
    coveredByTemplate: missed.length - unexpected.length,
    missed: unexpected.slice(0, 50),
  };
}

// ============================ 与已有字典对比 ============================

// 键 → 所在段。字典不允许同键跨段（validate 列为 error），所以一张表就够。
function segmentIndex(doc) {
  const m = new Map();
  for (const seg of common.SEGMENT_NAMES) {
    for (const k of Object.keys(doc[seg] || {})) m.set(k, seg);
  }
  return m;
}

// 对比两份字典（existing = 磁盘上那份，produced = 本次产出）。纯函数，不碰磁盘。
// 按「键」而不是按「段 + 键」对齐：同键换段（common ↔ macos）若按段对齐会表现成一删一增，
// 看着像两条无关的变化；单列成 moved 才看得出「这条只是换了归属」。
function diffDicts(existing, produced) {
  const before = segmentIndex(existing);
  const after = segmentIndex(produced);
  const added = [];
  const removed = [];
  const changed = [];
  const moved = [];

  for (const [key, seg] of after) {
    const was = before.get(key);
    if (was === undefined) added.push({ seg, key, zh: produced[seg][key] });
    else if (was !== seg) moved.push({ key, from: was, to: seg, zh: produced[seg][key] });
    else if (existing[seg][key] !== produced[seg][key]) {
      changed.push({ seg, key, from: existing[seg][key], to: produced[seg][key] });
    }
  }
  for (const [key, seg] of before) {
    if (!after.has(key)) removed.push({ seg, key, zh: existing[seg][key] });
  }

  // 组归属只对两边都在的键比——新增/删除的键各自的归属没有「变化」可言
  // 反查走 dict-edit 的同一份实现（它的入参是整份 doc，不是 groups 段）
  const ga = dictEdit.groupIndex(existing);
  const gb = dictEdit.groupIndex(produced);
  const groupsChanged = [];
  for (const [key] of after) {
    if (!before.has(key)) continue;
    const from = ga.get(key) || common.UNGROUPED;
    const to = gb.get(key) || common.UNGROUPED;
    if (from !== to) groupsChanged.push({ key, from, to });
  }
  return { added, removed, changed, moved, groupsChanged };
}

// 明细进报告前的整形：每类截到 DIFF_LIMIT 条，同时保留总数——截断了多少要看得出来，
// 否则「报告里只有 500 条」会被读成「一共就 500 条」。
function shapeDiff(d) {
  const out = {};
  for (const [name, rows] of Object.entries(d)) {
    out[name] = rows.slice(0, DIFF_LIMIT);
    out[`${name}Count`] = rows.length;
  }
  out.limit = DIFF_LIMIT;
  return out;
}

// 差异摘要。明细可能上千条，日志里每类只给前几条当样本，全量在报告 JSON 里。
function logDiff(d, log) {
  const parts = [
    ['新增', d.added],
    ['删除', d.removed],
    ['译文变化', d.changed],
    ['换段', d.moved],
    ['组归属变化', d.groupsChanged],
  ];
  if (!parts.some(([, rows]) => rows.length)) {
    log('  与磁盘上的字典完全一致：键、译文、段归属、组归属都没有变化');
    return;
  }
  for (const [name, rows] of parts) {
    if (!rows.length) continue;
    const sample = rows.slice(0, 5).map((r) => JSON.stringify(r.key)).join('、');
    log(`  ${name} ${rows.length} 条：${sample}${rows.length > 5 ? ' …' : ''}`);
  }
}

// ============================ 单个版本 ============================

// 把字典恢复成本次产出之前的样子：此前没有字典就删掉，有就写回原字节。返回一句可打印的描述。
// 这是「撤销一次未完成的写入」，不是修改字典内容——故不走 dict-edit 的事务模型：字节级还原
// 比重序列化更可靠，也不该再触发一遍校验（校验刚失败过，正是要撤回去的时候）。
function restoreDict(dictFile, previous) {
  if (previous !== null) {
    fs.writeFileSync(dictFile, previous, 'utf8');
    return '已恢复原有字典';
  }
  fs.rmSync(dictFile, { force: true });
  try {
    fs.rmdirSync(path.dirname(dictFile));
  } catch {
    /* 目录非空或已被删，忽略 */
  }
  return '已删除刚产出的字典';
}

// ============================ 替换逻辑档案（patch.json） ============================

// 由本轮已取到的两平台产物目录，内存里生成该版本的替换逻辑档案（不联网、不落盘）。
// 复用 version-profile 的 probeApp / buildProfile：与 CLI `probe` 是**同一套测量与生成逻辑**，
// 产出物必然能被引擎加载（buildProfile 生成即校验）。
// 失败（产物结构变了 / 两平台不一致 / sourcemap 缺 sourcesContent …）直接抛错，由调用方记成
// `profile-probe` 失败——绝不生成猜测档案、也绝不只产字典不产档案。
function probeProfile(version, args, appDirs) {
  const measurements = {};
  for (const platform of PLATFORMS) {
    const spec = releaseAssets.PLATFORM_SPECS[platform];
    if (!spec) throw new Error(`release-assets 不认识平台 ${platform}`);
    const meta = {
      platform,
      version,
      arch: args.arch,
      assetName: spec.asset(version, args.arch),
      appDirInArchive: spec.appDir,
    };
    measurements[platform] = versionProfile.probeApp(appDirs[platform], meta);
  }
  return versionProfile.buildProfile(version, {
    measurements,
    generator: `scripts/dict/dict-auto.js --version ${version}`,
  });
}

// 档案写盘走唯一写入口；失败时把字典与档案**一起**回滚（半对比没产出更糟：本地看似有资源、
// 引擎却拒绝，且「已存在」判断会让后续同步不再重试）。
function restorePair(dictFile, previousDict, profileFile, previousProfile) {
  const parts = [];
  parts.push(restoreDict(dictFile, previousDict));
  if (previousProfile !== null && previousProfile !== undefined) {
    fs.writeFileSync(profileFile, previousProfile, 'utf8');
    parts.push('已恢复原有替换逻辑档案');
  } else {
    fs.rmSync(profileFile, { force: true });
    parts.push('已删除刚产出的替换逻辑档案');
  }
  return parts.join('、');
}

// —— 待译草稿（CI artifact：失败时人工补译/排查的输入）——
// 无论成败都在有新增候选时写一份：AI 卡死 / 超时的情况下进程可能来不及走失败分支，
// 先落草稿保证「待译的是什么」不丢；翻译结束后再写一次，补上每条的真实失败原因。
function draftFile(version) {
  return path.join(common.getTmpDir(), `dict-auto-pending-${version}.json`);
}

function writePendingDraft(version, report, pending, log) {
  const file = draftFile(version);
  if (!pending || pending.length === 0) {
    fs.rmSync(file, { force: true }); // 清掉可能残留的上轮草稿，避免 artifact 里混入旧版本
    return null;
  }
  const rows = (report.untranslatedRows || []).map((r) => ({ text: r.text, reason: r.reason }));
  const reasons = new Map(rows.map((r) => [r.text, r.reason]));
  const draft = {
    version,
    fetchedAt: report.fetchedAt,
    failureKind: report.failureKind || null,
    reason: report.reason || null,
    untranslated: report.untranslated || 0,
    untranslatedRows: rows,
    candidates: pending.map((item) => ({
      text: item.text,
      source: item.source || null,
      targets: item.targets || [],
      reason: reasons.get(item.text) || null,
    })),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
  report.pendingDraft = path.relative(common.REPO_ROOT, file);
  if (log) log(`  待译草稿：${report.pendingDraft}（${pending.length} 条）`);
  return file;
}

// 失败分类 → CI 注解标题（GitHub Actions 的 `::error title=…::` 会显示在运行摘要的注解栏，
// 不用翻日志就能区分「网关不可达 / 质量差 / 探测失败 / 产物取不到」）。
const FAILURE_TITLES = {
  'ai-unreachable': 'AI 网关不可达',
  'ai-quality': '翻译质量不达标',
  'product-fetch': '官方产物获取失败',
  'profile-probe': '替换逻辑档案探测失败',
  'dry-run-threshold': '干跑校验未达标',
  'dict-validate': '字典校验未通过',
  'dict-write': '字典/档案写入失败',
  'groups-infer': '组名推断失败',
};
function failureTitle(report) {
  return FAILURE_TITLES[report.failureKind] || '字典产出未通过';
}

// 第 1 步：两个平台的产物取齐并各建一份字面量索引。--reuse 时复用 --work 下已提取的产物。
async function fetchAppIndexes(version, args, workRoot, log) {
  const appDirs = {};
  const indexes = {};
  for (const platform of PLATFORMS) {
    // 目录带 arch：同一版本两个架构并存时不会互相覆盖，也与 release-assets 的 CLI 用法一致
    const out = path.join(workRoot, `${platform}-${args.arch}`);
    const appDir = path.join(out, 'app');
    if (args.reuse && TARGETS.every((f) => fs.existsSync(path.join(appDir, f)))) {
      log(`  ${platform}：复用已提取的产物 ${appDir}`);
    } else {
      log(`  ${platform}：提取产物…`);
      await releaseAssets.fetchApp(version, { platform, arch: args.arch, out, log });
    }
    appDirs[platform] = appDir;
    // 注入块标签先不并入：标签表来自该版本的替换逻辑档案，而档案要在产物取齐后才能探测生成
    //（见 buildOne 第 2 步）。先建纯产物索引，档案生成后再用档案里的标签补齐。
    indexes[platform] = literalIndex(appDir);
    log(`  ${platform}：产物字面量索引 ${indexes[platform].exact.size} 条`);
  }
  return { appDirs, indexes };
}

// 第 2 步：官方新写的界面文案候选（只认 JSX 文本节点，理由见文件头）。
function collectJsxCandidates(appDirs, log) {
  const jsxFound = new Map();
  for (const platform of PLATFORMS) {
    const { found, scanned } = scan.collectCandidates({
      appDir: appDirs[platform],
      known: new Set(),
      minLength: MIN_LENGTH,
    });
    let n = 0;
    for (const [text, info] of found) {
      if (!info.jsx) continue;
      n++;
      if (!jsxFound.has(text)) jsxFound.set(text, info);
    }
    log(`  ${platform}：扫描 ${scanned} 个自有源文件，JSX 文本候选 ${n} 条（字面量侧候选不计入，见文件头）`);
  }
  return jsxFound;
}

// AI 配置：接口地址 / 密钥 / 模型 / 思考强度 / 超时 / 风格示例。缺配置即报错、不静默跳过翻译。
function aiConfig(args, table) {
  const base = (args.aiBase || process.env.AI_BASE_URL || '').replace(/\/+$/, '');
  const key = args.aiKey || process.env.AI_API_KEY || '';
  const model = args.aiModel || process.env.AI_MODEL || '';
  if (!base || !key || !model) {
    throw new Error(
      '需要翻译但没有 AI 配置：请设置 AI_BASE_URL / AI_API_KEY / AI_MODEL 环境变量，或用 --no-ai 只做继承'
    );
  }
  // 发请求之前先校验地址：拼错了就是几十次同样的失败，等失败回来再说就晚了
  const baseUrl = dictAi.assertBaseUrl(base);
  // 对外文本里要抹掉的值。除了地址本身还要抹它的 host：net.js 的报错用的是 `new URL(…).host`
  // （「连接被拒绝……：主机:端口」「请求超时……：主机:端口」都只带主机），拿完整地址当 needle
  // 匹配不上——实测过，两处都会漏。
  const secrets = [base, baseUrl.host, key];
  const effort = dictAi.resolveEffort(args.aiEffort ?? process.env.AI_REASONING_EFFORT);
  const timeout = dictAi.resolveTimeout(args.aiTimeout || process.env.AI_TIMEOUT_SEC);
  return { cfg: { base, key, model, effort, timeout, examples: dictAi.buildExamples(table) }, secrets };
}

// 报告骨架。字段名与语义是 CI 契约（dict-auto.yml 消费），改动结构时不能动它。
function baseReport(version, versions, stats) {
  return {
    version,
    ok: false,
    fetchedAt: new Date().toISOString(),
    history: versions,
    inherited: stats.inherited,
    variant: stats.variant,
    dropped: stats.dropped,
    added: stats.added,
    untranslated: 0,
    echoed: 0,
  };
}

// 翻译结果落库（perPlatform）与落报告。报告字段同上，是 CI 契约。
function recordTranslations(report, perPlatform, { done, failed, echoed }, secrets, log) {
  for (const [item, zh] of done) {
    for (const t of item.targets) perPlatform[t.platform].set(t.key, { zh });
  }
  report.translated = done.size;
  // 译出的条目连译文一起进报告：这是人工复核 AI 译文的唯一依据（日志只打总数），
  // 也是排查「某条译文怎么变成这样了」时唯一能回溯到的东西
  report.translatedRows = [...done].map(([item, zh]) => ({ text: item.text, zh }));
  report.untranslated = failed.length;
  report.untranslatedRows = failed.map((it) => ({ text: it.text, reason: it.reason }));
  if (failed.length) {
    report.reasonDetail = dictAi.collapseReasons(report.untranslatedRows, secrets);
    log(`  未译原因：${report.reasonDetail}`);
  }
  // 无需翻译的条目单列：它们既不算译出也不算未译，但要留痕——AI 若成片原样返回，
  // 这里就是唯一能看出来「它是在偷懒还是在正确地放过专有名词」的地方
  report.echoed = echoed.length;
  report.echoedRows = echoed.map((it) => it.text);
  log(
    `  译出 ${done.size} 条；无需翻译 ${echoed.length} 条${echoed.length ? `（${echoed.map((it) => it.text).join('、')}）` : ''}；` +
      `未译 ${failed.length} 条`
  );
}

// 干跑校验（第 6 步）：两个平台各替一遍，逐平台打日志，再把失败与生效比例不达标写进报告。
function recordChecks(report, appDirs, version, segments, indexes, log) {
  const checks = {};
  for (const platform of PLATFORMS) {
    const r = dryRunPlatform(appDirs[platform], version, segments, platform, indexes[platform]);
    checks[platform] = r;
    if (r.ok) {
      log(`  ${platform}：命中 ${r.hits} 处，生效条目 ${r.hit}/${r.effective}（${(r.rate * 100).toFixed(1)}%）`);
      if (r.missed.length) log(`    索引里有、替换时未命中：${r.missed.map((k) => JSON.stringify(k)).join('、')}`);
    } else {
      log(`  ${platform}：${r.error}`);
    }
  }
  report.checks = checks;
  const bad = PLATFORMS.find((p) => !checks[p].ok);
  const low = PLATFORMS.find((p) => checks[p].rate < MIN_HIT_RATE);
  if (bad) report.reason = `${bad} 平台干跑失败：${checks[bad].error}`;
  else if (low) report.reason = `${low} 平台生效比例 ${(checks[low].rate * 100).toFixed(1)}% 低于阈值 ${MIN_HIT_RATE * 100}%`;
}

// 档案信息的摘要（进报告/日志，别把整份证据塞进 CI 报告）。
function profileSummary(profile) {
  const menu = profile.injections['context-menu'];
  return {
    schemaVersion: profile.schemaVersion,
    anchors: Object.keys(profile.anchors),
    enabled: Object.keys(profile.injections).filter((n) => profile.injections[n].enabled !== false),
    labels: menu && menu.enabled ? { windows: Object.keys(menu.labels.windows).length, macos: Object.keys(menu.labels.macos).length } : null,
    platforms: Object.keys((profile.evidence && profile.evidence.platforms) || {}),
  };
}

async function buildOne(version, args, log) {
  const dictFile = common.dictFile(version);
  const profileFile = versionProfile.profileFile(version);
  const mode = args.onExist || ON_EXIST;
  // 覆盖模式失败时要把原有的那份放回去，所以先把字节读进内存。diff 模式不写盘，用不上它。
  const previous = fs.existsSync(dictFile) ? fs.readFileSync(dictFile, 'utf8') : null;
  const previousProfile = fs.existsSync(profileFile) ? fs.readFileSync(profileFile, 'utf8') : null;

  // skip 的判据是**成对**：字典与替换逻辑档案都在才跳过。只有字典没有档案的版本必须继续走
  // 「只探测生成档案」的迁移路径——否则存量版本永远补不上档案（引擎会拒绝），定时任务每天白跑。
  if (previous !== null && previousProfile !== null && mode === 'skip') {
    return {
      version,
      ok: true,
      skipped: true,
      reason: '已有字典与替换逻辑档案，跳过（--on-exist=diff 只对比、=overwrite 覆盖）',
    };
  }
  // 「已有字典、缺档案」+ skip：只补档案（不重跑 AI、不动字典——省 tokens 也不改用户已有字典）。
  const profileOnly = previous !== null && previousProfile === null && mode === 'skip';

  // diff 要拿磁盘上那份逐键对比，读不了就没得比。这道校验放在最前面而不是第 7 步：
  // 「读不了」这件事一开始就知道，没道理等产物下载完、AI 也调完才报——那是白烧几分钟
  // 与一轮 tokens（实测在旧格式字典上踩到）。overwrite 不读它（覆盖掉就是了），不受影响。
  if (previous !== null && mode === 'diff') {
    try {
      dictEdit.read(version);
    } catch (e) {
      return { version, ok: false, failureKind: 'dict-validate', reason: `磁盘上的字典读不了，无法对比：${e.message}` };
    }
  }

  const workRoot = path.join(args.work, version);
  log(`\n=== ${version} ===`);
  if (profileOnly) log('已有字典但缺替换逻辑档案：本轮只探测生成档案（不重跑 AI、不改字典）');
  else if (previous !== null) {
    log(
      mode === 'diff'
        ? '已有字典，diff 模式：照常产出并与磁盘上那份逐键对比，全程不写盘'
        : '已有字典，overwrite 模式：产出后整体覆盖（任一步失败则恢复原内容）'
    );
  }
  log('1/8 取产物与索引');
  let appDirs;
  let indexes;
  try {
    ({ appDirs, indexes } = await fetchAppIndexes(version, args, workRoot, log));
  } catch (e) {
    // 官方产物取不到（404 / Range 不支持 / 网络）→ 分类为 product-fetch，CI 注解直接指路
    return {
      version,
      ok: false,
      failureKind: 'product-fetch',
      fetchedAt: new Date().toISOString(),
      reason: `官方产物获取失败：${e.message}`,
    };
  }

  log('2/8 探测替换逻辑档案');
  let profile;
  try {
    // 与 CLI `probe` 同一套测量/生成逻辑（probeApp + buildProfile，生成即校验）。
    profile = probeProfile(version, args, appDirs);
    log(
      `  档案：${versionProfile.describe(profile)}；` +
        `锚点 ${Object.keys(profile.anchors).join(' / ')}`
    );
  } catch (e) {
    return {
      version,
      ok: false,
      failureKind: 'profile-probe',
      fetchedAt: new Date().toISOString(),
      reason: `替换逻辑档案探测失败：${e.message}`,
    };
  }
  if (profileOnly) {
    // 迁移路径：字典已在，只把探测出的档案落盘（唯一写入口会先校验再原子写）。
    // --dry-run 必须同样不写盘（与 buildOne 其余写盘路径一致）：只打印「将写入档案」并返回。
    const summary = profileSummary(profile);
    if (args.dryRun) {
      log('  --dry-run：跳过写入（将补充替换逻辑档案，本次不落盘）');
      return {
        version,
        ok: true,
        profileOnly: true,
        dryRun: true,
        fetchedAt: new Date().toISOString(),
        profile: summary,
      };
    }
    try {
      versionProfile.writeProfile(version, profile, { overwrite: true });
    } catch (e) {
      return { version, ok: false, failureKind: 'profile-probe', reason: `替换逻辑档案写入失败：${e.message}` };
    }
    log(`  已补充替换逻辑档案：${profileFile}`);
    return {
      version,
      ok: true,
      profileOnly: true,
      fetchedAt: new Date().toISOString(),
      profile: summary,
    };
  }
  // 右键菜单注入块会往 main.js 写一批标签字面量：它们在官方产物里不存在（标签由 Electron
  // 运行时按 role 生成），但 patch 之后就是产物真实形态。按**该版本档案的标签表**并进索引，
  // 否则继承判据会把这些键误判成「官方已删除」（实测 3.6.7 因此丢过 main.js|Delete）。
  if (versionProfile.hasStrategy(profile, 'context-menu')) {
    for (const platform of PLATFORMS) {
      const labels = versionProfile.strategy(profile, 'context-menu', {
        platform: platform === 'macos' ? 'darwin' : 'win32',
      }).labels;
      withInjectedLiterals(indexes[platform], labels);
    }
    log('  注入块标签已按档案标签表并入产物索引');
  } else {
    log('  该版本档案未启用右键菜单注入：不并入注入块标签');
  }

  log('3/8 提取官方新增文案候选');
  const jsxFound = collectJsxCandidates(appDirs, log);

  log('4/8 以历史字典为锚核对新产物');
  // 重跑已有版本时把自己也算作继承来源——它的译文正是最该保住的东西。排除自己的话产出会
  // 退化成「从零翻译」：实测重跑 3.6.6 时继承 0 条、产出只剩 140 条，overwrite 会把原有
  // 1963 条的好字典换成这份残缺品，diff 也会把「继承不到」误报成「删除 1833 条」。
  // 官方删掉的键仍会被正确剔除：核对的锚是键集，新产物里没有的照样进 dropped。
  const { table, versions } = inheritTable(previous !== null ? [] : [version]);
  log(`  历史字典：${versions.length ? versions.join(' / ') : '（无）'}，共 ${table.size} 条`);
  const { perPlatform, stats, pending, dropped } = buildCandidates({ indexes, history: table, jsxFound });
  log(
    `  续用旧译文 ${stats.inherited} 条（跨平台核对时 ${stats.variant} 次发现官方改了大小写，按新形态收录）；` +
      `官方已删除 ${stats.dropped} 条；新增待译 ${pending.length} 条`
  );

  const report = baseReport(version, versions, stats);
  report.profile = profileSummary(profile);
  // 先落一版待译草稿：AI 若卡死/超时，进程可能来不及走失败分支——「待译的是什么」必须不丢。
  // 翻译结束后会再写一次，补上每条的真实失败原因。
  writePendingDraft(version, report, pending, log);

  log('5/8 AI 翻译新增条目');
  if (pending.length) {
    if (args.noAi) {
      log('  --no-ai：跳过翻译，未译条目不计入字典');
      report.untranslated = pending.length;
      report.untranslatedRows = pending.map((it) => ({ text: it.text, reason: '--no-ai' }));
      report.draftOnly = true; // 缺译字典不是可发布产物；CI 据此提示（--no-ai 只用于离线排查/回填预检）
    } else {
      const { cfg, secrets } = aiConfig(args, table);
      log(
        `  接口 ${cfg.base}，模型 ${cfg.model}，思考强度 ${cfg.effort || '（不传，用接口默认）'}` +
          `，超时 ${cfg.timeout / 1000}s，风格示例 ${cfg.examples.length} 条`
      );
      const result = await dictAi.translateAll(pending, cfg, log);
      recordTranslations(report, perPlatform, result, secrets, log);
    }
    // 未译比例超过上限，说明 AI 链路整体不可用而不是个别条目译不出来。
    // --no-ai 是「明说这次不译」，不适用该门槛。
    const rate = report.untranslated / pending.length;
    if (!args.noAi && rate > MAX_UNTRANSLATED_RATE) {
      // 失败分类：网关不可达 / 鉴权 / 5xx / 模型没按契约回 → ai-unreachable；
      // 占位符不一致 / 空译 / 无中文 → ai-quality。两类处理方式完全不同，CI 注解按它分标题。
      const cls = dictAi.classifyFailure(report.untranslatedRows);
      report.failureKind = cls.kind === 'quality' ? 'ai-quality' : 'ai-unreachable';
      report.failureCounts = cls.counts;
      report.reason = `未译 ${report.untranslated}/${pending.length} 条（${(rate * 100).toFixed(0)}%）超过上限 ${MAX_UNTRANSLATED_RATE * 100}%`;
      writePendingDraft(version, report, pending, log);
      return report;
    }
    // 翻译结束（含部分失败）：重写草稿，带上每条的真实原因。
    writePendingDraft(version, report, pending, log);
  } else {
    log('  无新增条目');
  }

  const { segments, skipped } = toSegments(perPlatform, indexes.windows.exact);
  report.counts = {
    common: Object.keys(segments.common).length,
    macos: Object.keys(segments.macos).length,
    skippedNoTranslation: skipped.length,
  };
  log(
    `6/8 分段结果：common ${report.counts.common} 条 / macos ${report.counts.macos} 条` +
      `${skipped.length ? `（因无译文未写入 ${skipped.length} 条）` : ''}`
  );

  log('7/8 干跑校验');
  recordChecks(report, appDirs, version, segments, indexes, log);
  // reason 存在即失败（包括 --dry-run）：干跑的意义就是提前暴露不达标，不能因为「没写盘」就报绿。
  if (report.reason) {
    report.failureKind = report.failureKind || 'dry-run-threshold';
    report.droppedKeys = dropped.slice(0, 100);
    writePendingDraft(version, report, pending, log);
    return report;
  }

  log('8/8 推断组名并写入');
  // 键集从内存里的 segments 取，而不是让 infer 去读磁盘上的字典——写入前磁盘上还是旧字典
  // （overwrite 模式）或根本没有（新版本），读它会拿错键集。顺带让 diff 模式能在不写盘的前提下推断。
  let groups;
  let gs;
  try {
    ({ groups, stats: gs } = dictGroups.infer(version, {
      explicitPath: path.dirname(appDirs.windows),
      keys: common.SEGMENT_NAMES.flatMap((s) => Object.keys(segments[s] || {})),
    }));
  } catch (e) {
    report.failureKind = 'groups-infer';
    report.reason = `组名推断失败：${e.message}`;
    writePendingDraft(version, report, pending, log);
    return report;
  }
  report.groups = Object.keys(groups).length;
  report.ungrouped = gs.无来源;
  log(`  推断出 ${report.groups} 个组，扫描 ${gs.scanned} 个自有源文件，${gs.无来源} 条未定位来源`);

  // diff 模式到此为止：产出全在内存里，与磁盘上那份逐键比一遍就结束。这是只读操作，
  // 因此不需要备份与恢复——磁盘上的字典从头到尾没被碰过。
  if (mode === 'diff') {
    const d = diffDicts(dictEdit.read(version), { ...segments, groups });
    report.diff = shapeDiff(d);
    report.ok = true;
    report.diffMode = true;
    logDiff(d, log);
    log('  磁盘未改动');
    return report;
  }

  if (args.dryRun) {
    log('  --dry-run：跳过写入（字典与档案都不落盘；档案已在内存中通过生成校验）');
    report.ok = true;
    report.dryRun = true;
    return report;
  }

  // 写入之后任一环节失败，就把字典与档案**一起**恢复成本次产出之前的样子——否则下次重跑会
  // 因为「已有字典」而跳过，把一次失败的产出永久固化下来（回填时尤其要紧）；覆盖模式下更要紧，
  // 直接删掉会把原有的那份一起弄丢。半对残留比没产出更糟：本地看似有资源、引擎却拒绝。
  let written = false;
  try {
    const w = dictEdit.create(
      version,
      {
        meta: {
          updated: new Date().toISOString().slice(0, 10),
          notes:
            '由官方产物自动产出（scripts/dict/dict-auto.js）：以上一版字典为锚核对每条键在新产物里的形态，' +
            '官方新增的 JSX 文案由 AI 按既有风格补译，写入前经 dict-edit 事务校验与产物干跑。' +
            '键的三类形态：普通键（字符串字面量内容或模板文本段整串匹配）、整模板键（含 ${} 的' +
            '完整模板源码整段替换）、作用域键（<文件名>.js|原文，只对该文件生效）。' +
            '大小写敏感、精确匹配；common 段为两平台共有与 Windows 专有，macos 段为 macOS 独有形态。' +
            '字面量侧的候选不自动收录（真文案会被枚举值/事件名/URL 片段淹没），需人工从 scan 报告补充。',
        },
        segments,
        groups: {},
      },
      // overwrite 是「重跑已有版本」的显式入口。create 默认拒绝覆盖，那道闸拦的正是
      // 「本该用 apply 改、却整体重建」的误用，只有这里明确说了要覆盖才放行
      { overwrite: mode === 'overwrite' }
    );
    written = true;
    log(`  已写入 ${w.file}`);
    const r = dictEdit.regroup(version, { groups });
    for (const warn of r.warnings) log(`  [提示] ${warn.code}：${warn.detail}`);
    // 档案与字典**同轮**落盘：走唯一写入口（写前整份校验、.part 原子替换）。任一失败由下面的
    // catch 把两份一起回滚，绝不留下「字典有了、档案没有」的半对状态。
    versionProfile.writeProfile(version, profile, { overwrite: true });
    log(`  已写入替换逻辑档案 ${profileFile}`);
  } catch (e) {
    if (written) log(`  写入后出错，${restorePair(dictFile, previous, profileFile, previousProfile)}：${e.message}`);
    report.failureKind = 'dict-write';
    report.reason = e.message;
    writePendingDraft(version, report, pending, log);
    return report;
  }

  const v = dictEdit.validate(version);
  if (v.errors.length) {
    log(`  校验未通过，${restorePair(dictFile, previous, profileFile, previousProfile)}`);
    report.failureKind = 'dict-validate';
    report.reason = `字典校验未通过：${v.errors.map((e) => `${e.code}${e.key ? `(${e.key})` : ''}`).join(' / ')}`;
    writePendingDraft(version, report, pending, log);
    return report;
  }
  report.warnings = v.warnings.map((x) => `${x.code}：${x.detail}`);
  report.droppedKeys = dropped.slice(0, 100);
  report.profile = profileSummary(profile);
  report.ok = true;
  return report;
}

// ============================ 主流程 ============================

async function main() {
  let args;
  try {
    args = parseArgs(process.argv);
  } catch (e) {
    console.error(`错误：${e.message}`);
    process.exit(1);
  }
  if (args.help) {
    printHelp();
    return;
  }
  args.work = args.work || path.join(common.REPO_ROOT, 'tmp', 'release');

  const reports = [];
  try {
    const versions = await resolveVersions(args.version, args.token || process.env.GITHUB_TOKEN);
    console.log(`待产出：${versions.join(' / ')}${args.dryRun ? '（--dry-run）' : ''}`);
    for (const version of versions) {
      let r;
      try {
        r = await buildOne(version, args, console.log);
      } catch (e) {
        // 单版本出意外不该拖垮整轮：回填十几个版本时，中间一个失败会让后面的全不跑，
        // 而 CI 的提交步骤正是靠「已成功的那些」产出内容的。转成失败条目，继续下一个。
        r = { version, ok: false, reason: e.message };
      }
      reports.push(r);
      if (r.skipped) console.log(`跳过：${r.reason}`);
      else if (r.profileOnly) console.log(`${version}：已有字典，本轮只补产替换逻辑档案`);
      else if (!r.ok) {
        // 注解带 title：网关不可达 / 质量差 / 探测失败等类别直接在运行摘要里可区分，不必翻日志。
        // 同时带上 failureCounts 各类计数（独立验收 A2-3）：kind 是「多数类」，但混合原因时
        // 只给标题会掩盖另一类，计数让人一眼看出是不是混了少量网关错误。
        const counts = r.failureCounts
          ? `（分类 ${Object.entries(r.failureCounts).map(([k, n]) => `${k} ${n}`).join(' / ')}）`
          : '';
        console.error(`::error title=${failureTitle(r)}::${version} 产出失败：${dictAi.failureText(r)}${counts}`);
      }
    }
  } catch (e) {
    console.error(`错误：${e.message}`);
    writeReport(args.report, { ok: false, reason: e.message, reports });
    process.exit(1);
  }

  const failed = reports.filter((r) => !r.ok);
  const diffed = reports.filter((r) => r.ok && r.diffMode);
  const profileFilled = reports.filter((r) => r.ok && r.profileOnly);
  const produced = reports.filter((r) => r.ok && !r.skipped && !r.diffMode && !r.profileOnly);
  const skipped = reports.filter((r) => r.skipped);
  console.log(
    `\n产出 ${produced.length} 个版本${diffed.length ? `，对比 ${diffed.length} 个` : ''}` +
      `${profileFilled.length ? `，补档案 ${profileFilled.length} 个` : ''}` +
      `${failed.length ? `，失败 ${failed.length} 个` : ''}${skipped.length ? `，跳过 ${skipped.length} 个` : ''}`
  );
  for (const r of produced) {
    console.log(
      `  ${r.version}：common ${r.counts.common} / macos ${r.counts.macos} 条，续用旧译文 ${r.inherited}` +
        `（其中 ${r.variant} 条官方改了大小写），新译 ${r.translated || 0}，未译 ${r.untranslated}，` +
        `官方已删除 ${r.dropped}；档案 ${r.profile ? `${r.profile.anchors.length} 个锚点` : '（无）'}`
    );
  }
  for (const r of profileFilled) {
    console.log(`  ${r.version}：已有字典，本轮补产替换逻辑档案（${r.profile.anchors.length} 个锚点）`);
  }
  for (const r of diffed) {
    const c = r.diff;
    console.log(
      `  ${r.version}（对比，磁盘未改动）：新增 ${c.addedCount} / 删除 ${c.removedCount} / ` +
        `译文变化 ${c.changedCount} / 换段 ${c.movedCount} / 组归属变化 ${c.groupsChangedCount}`
    );
  }
  for (const r of failed) console.log(`  ${r.version}：失败——${dictAi.failureText(r)}`);

  writeReport(args.report, { ok: failed.length === 0, reports });
  if (failed.length) process.exit(1);
}

function writeReport(file, data) {
  if (!file) return;
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`报告：${abs}`);
}

module.exports = {
  main, resolveIn, isLowercaseIdentifierForm, buildCandidates, toSegments,
  diffDicts, shapeDiff, parseArgs, withInjectedLiterals,
  probeProfile, profileSummary, writePendingDraft, draftFile, failureTitle,
  buildOne, // 导出供单测：profileOnly 迁移路径的 --dry-run 不写盘（独立验收 P2）
  ON_EXIST, ON_EXIST_MODES, DIFF_LIMIT, MIXED_USE_KEYS,
};

if (require.main === module) main();


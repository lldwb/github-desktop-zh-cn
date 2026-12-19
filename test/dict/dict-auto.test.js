// 字典自动产出（scripts/dict/dict-auto.js）单测：候选口径、形态核对、平台分段（译文校验用例随 AI 适配层迁至 dict-ai.test.js）。
//
// 只测纯函数——真正读产物、联网取版本、调翻译服务的那几段由 CI 的定时任务在真实产物上跑，
// 单测里落一份几十 MB 的产物夹具既慢又容易过期。literalIndex 的返回值在下面按同样结构手工
// 构造：它本身就是「原文 → 出现在哪几个文件」的两张表，构造出来比读盘更能锁定被测行为。
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const common = require('../../scripts/common');
const dictAuto = require('../../scripts/dict/dict-auto');

// literalIndex(appDir) 的替身：texts 里每个原文都当作出现在 main.js 里
function index(texts, file = 'main.js') {
  const exact = new Map();
  const lower = new Map();
  for (const t of texts) {
    exact.set(t, new Set([file]));
    const lk = t.toLowerCase();
    if (!lower.has(lk)) lower.set(lk, new Set());
    lower.get(lk).add(t);
  }
  return { exact, lower };
}

// ============================ resolveIn：形态核对 ============================

test('resolveIn：精确形态直接命中', () => {
  const idx = index(['Sign in to GitHub Desktop']);
  const r = dictAuto.resolveIn(idx, 'Sign in to GitHub Desktop');
  assert.strictEqual(r.text, 'Sign in to GitHub Desktop');
});

test('resolveIn：多词文案允许大小写兜底（官方只改了大小写）', () => {
  // Copy file path → Copy File Path 是官方常见的书写调整，译文不该因此丢掉
  const idx = index(['Copy File Path']);
  const r = dictAuto.resolveIn(idx, 'Copy file path');
  assert.strictEqual(r.text, 'Copy File Path');
});

test('resolveIn：单形态键一律不做大小写兜底（与长度无关），精确形态照常命中', () => {
  // 产物里单 token 的小写形态几乎都是代码标识符：Electron 菜单的 role 值（role:"cut"）、
  // Git LFS 子命令参数（["lfs","install"]）、属性描述符键名（{key:"options"}）、
  // 4.0.0 的内部分组/认证标识（enterprise 9 处全为逻辑）、CSS 类名与属性键（description 等）。
  // 旧守卫只拦「不足 8 字符」，enterprise/description/formatting 这类长词仍会兜底命中。
  const idx = index([
    'cut', 'find', 'paste', 'redo', 'install', 'options',
    'enterprise', 'accounts', 'description', 'formatting', 'archived',
  ]);
  for (const k of ['Cut', 'Find', 'Paste', 'Redo', 'Install', 'Options',
    'Enterprise', 'Accounts', 'Description', 'Formatting', 'Archived']) {
    assert.strictEqual(dictAuto.resolveIn(idx, k), null, `${k} 不该兜底命中 ${k.toLowerCase()}`);
  }
  // 作用域键同样只认精确形态
  assert.strictEqual(dictAuto.resolveIn(idx, 'renderer.js|Enterprise'), null);
  assert.strictEqual(dictAuto.resolveIn(idx, 'renderer.js|description'), null);

  // 不做兜底不等于不认它——精确形态（大小写敏感）照常命中，已存在的合法小写键继承不受影响
  const exactIdx = index(['Cut', 'Options', 'Enterprise', 'accounts', 'changes', 'not', 'would']);
  assert.strictEqual(dictAuto.resolveIn(exactIdx, 'Cut').text, 'Cut');
  assert.strictEqual(dictAuto.resolveIn(exactIdx, 'Options').text, 'Options');
  assert.strictEqual(dictAuto.resolveIn(exactIdx, 'Enterprise').text, 'Enterprise');
  for (const k of ['accounts', 'changes', 'not', 'would']) {
    assert.strictEqual(dictAuto.resolveIn(exactIdx, k).text, k, `精确小写键 ${k} 应照常命中`);
  }
});

test('resolveIn：多词文案（含空白）的大小写兜底保持不变', () => {
  const idx = index(['Copy File Path', 'Default branch', 'Force push', '`${o} pull request`']);
  assert.strictEqual(dictAuto.resolveIn(idx, 'Copy file path').text, 'Copy File Path');
  assert.strictEqual(dictAuto.resolveIn(idx, 'Default Branch').text, 'Default branch');
  assert.strictEqual(dictAuto.resolveIn(idx, 'Force Push').text, 'Force push');
  assert.strictEqual(dictAuto.resolveIn(idx, '`${o} Pull Request`').text, '`${o} pull request`');
});

test('resolveIn：作用域键只认它绑定的那个文件', () => {
  const idx = index(['Not Now'], 'main.js');
  assert.strictEqual(dictAuto.resolveIn(idx, 'renderer.js|Not Now'), null);
  assert.strictEqual(dictAuto.resolveIn(idx, 'main.js|Not Now').text, 'Not Now');
});

// ============================ buildCandidates：继承与新增 ============================

// 两平台产物形态不同的常见组合：macOS 用 Title Case、Windows 用带助记符的写法
function twoPlatforms(winTexts, macTexts) {
  return { windows: index(winTexts), macos: index(macTexts) };
}

test('buildCandidates：按本平台真实形态继承，官方删掉的记入 dropped', () => {
  const indexes = twoPlatforms(['&Open', 'Stale Entry'], ['Open', 'Stale Entry']);
  const history = new Map([
    ['&Open', '打开'],
    ['Stale Entry', '陈旧条目'],
    ['Gone Forever', '早已删除'],
  ]);
  const { perPlatform, stats, dropped } = dictAuto.buildCandidates({ indexes, history, jsxFound: new Map() });

  assert.strictEqual(perPlatform.windows.get('&Open').zh, '打开');
  assert.strictEqual(perPlatform.windows.get('Stale Entry').zh, '陈旧条目');
  // &Open 在 macOS 产物里没有精确形态，短键又不做兜底 → macOS 侧不收录它。
  // 这是有意的：让 Windows 专有键留在 common 段由 Windows 产物命中，不硬塞进 macos 段
  assert.ok(!perPlatform.macos.has('&Open'), 'macOS 侧不该凭空出现 &Open');
  assert.deepStrictEqual(dropped, ['Gone Forever']);
  assert.strictEqual(stats.dropped, 1);
  assert.strictEqual(stats.inherited, 2);
});

test('buildCandidates：精确命中压过兜底命中，平台专用译文不被挤掉', () => {
  // 3.6.6 字典里 common 段有 `Open with…`（打开方式…）、macos 段有 `Open With…`（用其他应用打开…）。
  // 落到 macOS 产物上，前一条只能兜底命中、后一条是精确命中——必须后者胜出，
  // 否则 common 段那句通用的译法会把 macOS 习惯的说法覆盖掉（实测出现过这个回归）。
  const indexes = twoPlatforms(['Open with…'], ['Open With…']);
  const history = new Map([
    ['Open with…', '打开方式…'],      // common 段，先遍历到
    ['Open With…', '用其他应用打开…'], // macos 段，精确命中同一形态
  ]);
  const { perPlatform } = dictAuto.buildCandidates({ indexes, history, jsxFound: new Map() });
  assert.strictEqual(perPlatform.macos.get('Open With…').zh, '用其他应用打开…');
});

test('buildCandidates：只收 jsx 为真的新增候选，字面量侧一律不收', () => {
  const indexes = twoPlatforms(['Add Repository'], ['Add Repository']);
  const jsxFound = new Map([
    ['Add Repository', { source: 'ui/app.tsx', files: new Set(['main.js']), jsx: true }],
    ['PageDown', { source: 'lib/keys.ts', files: new Set(['main.js']), jsx: false }],
  ]);
  const { perPlatform, stats, pending } = dictAuto.buildCandidates({
    indexes,
    history: new Map(),
    jsxFound,
  });

  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].text, 'Add Repository');
  assert.strictEqual(perPlatform.windows.get('Add Repository').zh, null, '新增条目待译，zh 为 null');
  assert.strictEqual(stats.added, 1);
  assert.ok(!perPlatform.windows.has('PageDown'), '字面量侧候选不该进字典');
});

test('buildCandidates：形态已被历史键继承到译文的候选不进待译队列', () => {
  // 实测 3.6.7 的 22 条候选里有 8 条属此类：源码写 Default Branch、产物里是 Default branch，
  // 而历史键 Default Branch 已经经大小写兜底把这形态占了。它们不该再问 AI——白花 tokens，
  // 更要紧的是 AI 的译文会覆盖掉人工审过的那条（那次译文恰好相同才没显出问题）。
  // 注意兜底只对多词文案成立；`Description`→`description` 这种单 token 兜底见下面回归用例。
  const indexes = twoPlatforms(['Default branch'], ['Default branch']);
  const history = new Map([['Default Branch', '默认分支']]);
  const jsxFound = new Map([
    ['Default branch', { source: 'ui/preferences.tsx', files: new Set(['main.js']), jsx: true }],
  ]);

  const { perPlatform, stats, pending } = dictAuto.buildCandidates({ indexes, history, jsxFound });

  assert.strictEqual(pending.length, 0, '已有译文的形态不该进待译队列');
  assert.strictEqual(stats.added, 0, 'added 的口径是「需要 AI 的形态数」');
  assert.strictEqual(perPlatform.windows.get('Default branch').zh, '默认分支', '继承来的译文要留住');
  assert.strictEqual(perPlatform.macos.get('Default branch').zh, '默认分支');
});

// ============================ 自动继承 / AI 候选防线（非界面标识回归） ============================

test('buildCandidates：单 token 大小写兜底不再把历史 UI 键继承成小写标识（enterprise 回归）', () => {
  // 4.0.0/4.0.1 的 `enterprise`→「企业版」来自 ① 继承：历史键 `Enterprise` 是界面文案，
  // 新产物里没有 `Enterprise`，只有 9 处内部逻辑用的 `enterprise`；旧 resolveIn 的大小写兜底
  // （长度 10 ≥ 8）把它当成了文案形态继承进字典。现在单 token 不再兜底。
  const indexes = twoPlatforms(
    ['enterprise', 'Copy File Path', 'Default branch'],
    ['enterprise', 'Copy File Path', 'Default Branch']
  );
  const history = new Map([
    ['Enterprise', '企业版'],        // 4.0.0 产物里只有小写标识 enterprise → 不得继承
    ['Copy file path', '复制文件路径'], // 多词文案的大小写漂移 → 照旧继承
    ['Default Branch', '默认分支'],
  ]);
  const { perPlatform, stats, dropped } = dictAuto.buildCandidates({
    indexes,
    history,
    jsxFound: new Map(),
  });

  assert.ok(!perPlatform.windows.has('enterprise'), 'enterprise 不得被继承进字典');
  assert.ok(!perPlatform.windows.has('Enterprise'), '原大小写形态不在产物里，也不该凭空出现');
  assert.ok(!perPlatform.macos.has('enterprise'));
  assert.ok(dropped.includes('Enterprise'), 'Enterprise 应记为官方已删除');
  assert.strictEqual(stats.inherited, 2);
  assert.strictEqual(perPlatform.windows.get('Copy File Path').zh, '复制文件路径');
  assert.strictEqual(perPlatform.windows.get('Default branch').zh, '默认分支');

  const { segments } = dictAuto.toSegments(perPlatform, indexes.windows.exact);
  assert.ok(!('enterprise' in segments.common));
  assert.deepStrictEqual(Object.keys(segments.common).sort(), ['Copy File Path', 'Default branch']);
});

test('buildCandidates：全小写裸标识符不进 AI 候选（accounts 回归），正常 UI 候选不受影响', () => {
  // 4.0.0 的 `accounts`→「账户」来自 ② 新增候选：源码 JSX 文本 `Accounts` 经忽略大小写的归一化
  // 误配到产物里的小写逻辑标识 `accounts` 上，被当新增文案送 AI。scan 不再给它 jsx 标记，
  // 自动产出这里再兜一层：全小写裸标识符即便标了 jsx 也绝不入待译队列。
  const indexes = twoPlatforms(
    ['Accounts', 'accounts', 'Add Repository', 'Signed out', 'with copilot', '`Ignore ${c.length} selected files (add to .gitignore)`'],
    ['Accounts', 'accounts', 'Add Repository', 'Signed out', 'with copilot', '`Ignore ${c.length} selected files (add to .gitignore)`']
  );
  const jsxFound = new Map([
    ['accounts', { source: 'ui/preferences/accounts.tsx', files: new Set(['main.js']), jsx: true }],
    ['Accounts', { source: 'ui/preferences/accounts.tsx', files: new Set(['main.js']), jsx: true }],
    ['Add Repository', { source: 'ui/app.tsx', files: new Set(['main.js']), jsx: true }],
    ['Signed out', { source: 'ui/app.tsx', files: new Set(['main.js']), jsx: true }],
    ['with copilot', { source: 'ui/changes/commit-message.tsx', files: new Set(['main.js']), jsx: true }],
    ['`Ignore ${c.length} selected files (add to .gitignore)`', { source: 'ui/app.tsx', files: new Set(['main.js']), jsx: true }],
  ]);

  const { perPlatform, pending, stats } = dictAuto.buildCandidates({
    indexes,
    history: new Map(),
    jsxFound,
  });

  const texts = pending.map((p) => p.text);
  assert.ok(!texts.includes('accounts'), '全小写裸标识符不得成为 AI 候选');
  assert.ok(!perPlatform.windows.has('accounts'));
  assert.ok(!perPlatform.macos.has('accounts'));
  assert.ok(texts.includes('Accounts'), '首字母大写的正常 UI 文案照常进队列');
  assert.ok(texts.includes('Add Repository'));
  assert.ok(texts.includes('Signed out'));
  assert.ok(texts.includes('with copilot'), '含空格的全小写片段（源码本身全小写）是正常 UI 候选');
  assert.ok(texts.includes('`Ignore ${c.length} selected files (add to .gitignore)`'), '整模板候选不受影响');
  assert.strictEqual(stats.added, pending.length);
});

test('buildCandidates：历史精确小写键照常继承，已有 accounts 历史键也不会被当成候选重译', () => {
  // 边界：防线只拦「大小写兜底」与「自动新增候选」，精确继承不受影响——
  // changes/not/would/rebasing/dismiss 等合法小写键在新产物里精确存在时仍原样继承。
  const indexes = twoPlatforms(
    ['changes', 'not', 'would', 'rebasing', 'dismiss', 'Accounts', 'accounts', 'Add Repository'],
    ['changes', 'not', 'would', 'rebasing', 'dismiss', 'Accounts', 'accounts', 'Add Repository']
  );
  const history = new Map([
    ['changes', '处更改'],
    ['not', '不会'],
    ['would', '会'],
    ['rebasing', '变基到'],
    ['main.js|dismiss', '忽略'],
    ['Accounts', '账户'],
  ]);
  const jsxFound = new Map([
    ['accounts', { source: 'ui/preferences/accounts.tsx', files: new Set(['main.js']), jsx: true }],
    ['Add Repository', { source: 'ui/app.tsx', files: new Set(['main.js']), jsx: true }],
  ]);
  const { perPlatform, pending } = dictAuto.buildCandidates({ indexes, history, jsxFound });

  assert.strictEqual(perPlatform.windows.get('changes').zh, '处更改');
  assert.strictEqual(perPlatform.windows.get('not').zh, '不会');
  assert.strictEqual(perPlatform.windows.get('would').zh, '会');
  assert.strictEqual(perPlatform.windows.get('rebasing').zh, '变基到');
  assert.strictEqual(perPlatform.windows.get('main.js|dismiss').zh, '忽略');
  assert.strictEqual(perPlatform.windows.get('Accounts').zh, '账户', '大写 Accounts 是合法 UI 键，精确继承');
  assert.ok(!perPlatform.windows.has('accounts'), '小写 accounts 既无历史键也不得成为候选');
  assert.deepStrictEqual(pending.map((p) => p.text), ['Add Repository']);
});

test('buildCandidates：候选大小写归一兜底的边界——含空格/首字母大写/作用域/模板', () => {
  // 单 token 被拦；含空格的多词、首字母大写的单词、模板键照旧走大小写兜底继承
  const indexes = twoPlatforms(
    ['Force push', 'Edit', '`${o} pull request`'],
    ['Force push', 'Edit', '`${o} pull request`']
  );
  const history = new Map([
    ['Force Push', '强制推送'],
    ['Edit', '编辑'],
    ['`${o} Pull Request`', '`${o}拉取请求`'],
    ['Edi', '旧短键'],
  ]);
  const { perPlatform, dropped } = dictAuto.buildCandidates({ indexes, history, jsxFound: new Map() });
  assert.strictEqual(perPlatform.windows.get('Force push').zh, '强制推送');
  assert.strictEqual(perPlatform.windows.get('Edit').zh, '编辑');
  assert.strictEqual(perPlatform.windows.get('`${o} pull request`').zh, '`${o}拉取请求`');
  // 单 token 不同大小写的旧短键只能按已删除处理
  assert.deepStrictEqual(dropped, ['Edi']);
});

test('isLowercaseIdentifierForm：裸小写标识符判定', () => {
  for (const s of ['accounts', 'description', 'enterprise', 'formatting', 'archived',
    'github.com', 'anthropic', 'hubot/cool-repo', 'now.', 'a11y', 'en-us']) {
    assert.strictEqual(dictAuto.isLowercaseIdentifierForm(s), true, `${JSON.stringify(s)} 应判为裸小写标识符`);
  }
  for (const s of ['Edit', 'Accounts', 'Description', 'Signed out', 'Default branch', ' (missing)',
    'with copilot', 'with Copilot', 'en-US', '`${o} pull request`', '`Ignore ${c.length} selected files`',
    '', '123', '  ', 'A']) {
    assert.strictEqual(dictAuto.isLowercaseIdentifierForm(s), false, `${JSON.stringify(s)} 不该判为裸小写标识符`);
  }
});

test('buildCandidates：两平台形态不同时，只有缺译文的那个平台进队列', () => {
  // windows 产物里 Default branch 与 Default Branch 两个形态都在，历史键精确命中后者、
  // 前者仍是官方新写的（没译文）；macOS 产物只有后者、已被历史键占住
  const indexes = twoPlatforms(['Default branch', 'Default Branch'], ['Default Branch']);
  const history = new Map([['Default Branch', '默认分支']]);
  const jsxFound = new Map([
    ['Default branch', { source: 'ui/preferences.tsx', files: new Set(['main.js']), jsx: true }],
  ]);

  const { perPlatform, pending } = dictAuto.buildCandidates({ indexes, history, jsxFound });

  assert.strictEqual(pending.length, 1);
  assert.deepStrictEqual(pending[0].targets, [{ platform: 'windows', key: 'Default branch' }]);
  assert.strictEqual(perPlatform.macos.get('Default Branch').zh, '默认分支');
});

test('buildCandidates：混合用途字面量 renderer.js|files / changed 不从历史并集继承（3.7.1+ 逻辑保护）', () => {
  // 旧 3.6.x 字典里的 `renderer.js|files` 只用于显示；3.7.1 起同一字面量又出现在两处
  // `"files"!==rev-parse --show-ref-format 输出` 的逻辑比较里。历史并集继承会把旧键带进新版本
  // 并改坏这两处比较，因此自动产出明确不继承这两个键；其余既有键照常继承。
  const win = index(['files', ' changed ', ' conflicted ', 'Normal UI'], 'renderer.js');
  const mac = index(['files', ' changed ', ' conflicted ', 'Normal UI'], 'renderer.js');
  const history = new Map([
    ['renderer.js|files', '文件'],
    ['renderer.js| changed ', ' 个更改的 '],
    ['renderer.js| conflicted ', ' 处冲突文件'],
    ['renderer.js|Normal UI', '正常界面'],
    ['files', '文件'],           // 裸键形态一并拦，防历史里换形态写入
    [' changed ', ' 个更改的 '],
  ]);
  const { perPlatform, stats, dropped } = dictAuto.buildCandidates({
    indexes: { windows: win, macos: mac },
    history,
    jsxFound: new Map(),
  });

  for (const k of ['renderer.js|files', 'renderer.js| changed ', 'files', ' changed ']) {
    assert.ok(!perPlatform.windows.has(k), `${k} 不该被继承`);
    assert.ok(!perPlatform.macos.has(k));
    assert.ok(dropped.includes(k), `${k} 应记入 dropped`);
  }
  assert.strictEqual(perPlatform.windows.get('renderer.js| conflicted ').zh, ' 处冲突文件');
  assert.strictEqual(perPlatform.windows.get('renderer.js|Normal UI').zh, '正常界面');
  assert.strictEqual(stats.inherited, 2);
  assert.strictEqual(stats.dropped, 4);
  // 混合用途键即使被某个 JSX 候选提出也不进 AI 队列
  const withJsx = dictAuto.buildCandidates({
    indexes: { windows: win, macos: mac },
    history: new Map(),
    jsxFound: new Map([
      ['files', { source: 'ui/x.tsx', files: new Set(['renderer.js']), jsx: true }],
    ]),
  });
  assert.ok(!withJsx.pending.some((p) => p.text === 'files'));
});

// ============================ 注入块字面量 ============================

test('withInjectedLiterals：注入块写进 main.js 的标签算作产物真实形态', () => {
  // 右键菜单的编辑项标签由 Electron 运行时按 role 生成，官方产物里没有这些字面量
  // （scripts/inject/context-menu.js 文件头有实测：3.6.6 官方 main.js 里内容为 Delete 的
  // 字符串字面量 0 处）——它们由注入块写进 main.js，patch 之后才算 main.js 的真实形态。
  const idx = index([]);
  assert.strictEqual(dictAuto.resolveIn(idx, 'main.js|Delete'), null, '只看官方产物时不命中');
  dictAuto.withInjectedLiterals(idx, false);
  const r = dictAuto.resolveIn(idx, 'main.js|Delete');
  assert.strictEqual(r.text, 'Delete');
  assert.ok(r.files.has('main.js'), '注入位置就是 main.js');

  // 两平台各并自己那套标签：非 darwin 带 & 助记符，darwin 不带
  for (const [darwin, hit, miss] of [
    [false, 'main.js|Select &all', 'main.js|Select All'],
    [true, 'main.js|Select All', 'main.js|Select &all'],
  ]) {
    const i = dictAuto.withInjectedLiterals(index([]), darwin);
    assert.strictEqual(dictAuto.resolveIn(i, hit).text, hit.split('|')[1], `${darwin ? 'darwin' : 'win32'} 标签应命中`);
    assert.strictEqual(dictAuto.resolveIn(i, miss), null, `另一平台的形态不该串味`);
  }
});

test('buildCandidates：注入块引入的标签不因官方产物没有而丢掉（3.6.7 的 main.js|Delete 回归）', () => {
  // 3.6.7 产出时 main.js|Delete 被判「官方已删除」而丢失，CI 的
  // 「仓库里每个版本的字典都覆盖了注入的标签」当场变红（run #35）。根因不是官方删了这条文案，
  // 而是它**从不在官方产物里**——由 patch 的注入块写进 main.js，继承时不并注入块就永远看不见。
  const indexes = twoPlatforms(['&Undo'], ['Undo']);
  dictAuto.withInjectedLiterals(indexes.windows, false);
  dictAuto.withInjectedLiterals(indexes.macos, true);
  const history = new Map([['main.js|Delete', '删除']]);
  const { perPlatform, stats, dropped } = dictAuto.buildCandidates({ indexes, history, jsxFound: new Map() });

  assert.deepStrictEqual(dropped, [], '注入块引入的键不该记进「官方已删除」');
  assert.strictEqual(stats.inherited, 1);
  assert.strictEqual(perPlatform.windows.get('main.js|Delete').zh, '删除');
  assert.strictEqual(perPlatform.macos.get('main.js|Delete').zh, '删除');

  // 对照：不并注入块时同一份历史会被丢弃——这正是修复前 3.6.7 的产出行为
  const bare = dictAuto.buildCandidates({
    indexes: twoPlatforms(['&Undo'], ['Undo']),
    history: new Map([['main.js|Delete', '删除']]),
    jsxFound: new Map(),
  });
  assert.deepStrictEqual(bare.dropped, ['main.js|Delete']);
});

// ============================ toSegments：平台分段 ============================

test('toSegments：Windows 产物里存在的形态归 common，macOS 独有才进 macos 段', () => {
  const perPlatform = {
    windows: new Map([
      ['Open', { zh: '打开' }],   // 两平台都有
      ['&Undo', { zh: '撤销' }],  // Windows 独有，但 Windows 产物里有 → 归 common
    ]),
    macos: new Map([
      ['Open', { zh: '打开' }],
      ['Add Worktree', { zh: '添加工作树' }], // macOS 独有形态
    ]),
  };
  // 判据用的是「Windows 产物字面量里有没有这条」，而不是「perPlatform.windows 里有没有」
  const winExact = index(['Open', '&Undo']).exact;

  const { segments } = dictAuto.toSegments(perPlatform, winExact);
  assert.deepStrictEqual(Object.keys(segments.common).sort(), ['&Undo', 'Open']);
  assert.deepStrictEqual(Object.keys(segments.macos), ['Add Worktree']);
});

test('toSegments：未译条目（zh 为 null）不写入任何段，只记进 skipped', () => {
  // 写进去既不产生替换效果，又会让 dict validate 一直报「译文为空」
  const perPlatform = {
    windows: new Map([['Open', { zh: '打开' }], ['Untranslated', { zh: null }]]),
    macos: new Map([['Open', { zh: '打开' }], ['Mac Only Untranslated', { zh: null }]]),
  };
  const { segments, skipped } = dictAuto.toSegments(perPlatform, index(['Open', 'Untranslated']).exact);

  assert.deepStrictEqual(Object.keys(segments.common), ['Open']);
  assert.deepStrictEqual(Object.keys(segments.macos), []);
  assert.deepStrictEqual(skipped.sort(), ['Mac Only Untranslated', 'Untranslated']);
});

test('toSegments：windows 与 linux 段保持为空', () => {
  // 没有 Linux 产物，Linux 走非 darwin 分支；平台专有条目放 common 只是多一条永不命中的键（无害），
  // 放 windows 段则会让 Linux 用户漏覆盖（有害）
  const perPlatform = {
    windows: new Map([['&Undo', { zh: '撤销' }]]),
    macos: new Map(),
  };
  const { segments } = dictAuto.toSegments(perPlatform, index(['&Undo']).exact);
  assert.deepStrictEqual(segments.windows, {});
  assert.deepStrictEqual(segments.linux, {});
  assert.deepStrictEqual(Object.keys(segments.common), ['&Undo']);
});

// ============================ 已有字典的处置模式 ============================

test('parseArgs：--on-exist 默认 skip，取值非法时报错而非静默退回', () => {
  // 默认 skip 是定时任务的幂等保证：没有它，每日一次的任务会把已产出的版本反复重跑、白烧 tokens
  assert.strictEqual(dictAuto.ON_EXIST, 'skip');
  assert.strictEqual(dictAuto.parseArgs(['node', 'x', '--version', '3.6.5']).onExist, 'skip');
  for (const mode of dictAuto.ON_EXIST_MODES) {
    assert.strictEqual(dictAuto.parseArgs(['node', 'x', '--on-exist', mode]).onExist, mode);
  }
  // 静默退回默认的症状是「明明写了 overwrite，却什么都没发生」——比直接失败难查得多
  assert.throws(() => dictAuto.parseArgs(['node', 'x', '--on-exist', 'force']), /取值非法/);
});

// 造一份最小字典：segments 是 {段名: {键: 译文}}，groups 是 {组名: [键]}
function doc(segments = {}, groups = {}) {
  return { common: {}, windows: {}, macos: {}, linux: {}, ...segments, groups };
}

test('diffDicts：新增、删除、译文变化、换段各归各类', () => {
  const existing = doc({ common: { A: '甲', B: '乙', C: '丙' }, macos: { D: '丁' } }, { 组一: ['A', 'B'] });
  const produced = doc(
    { common: { A: '甲', B: '乙改', E: '戊' }, macos: { C: '丙', D: '丁' } },
    { 组一: ['A'], 组二: ['B'] }
  );
  const d = dictAuto.diffDicts(existing, produced);

  assert.deepStrictEqual(d.added, [{ seg: 'common', key: 'E', zh: '戊' }]);
  assert.deepStrictEqual(d.changed, [{ seg: 'common', key: 'B', from: '乙', to: '乙改' }]);
  // C 从 common 换到 macos：按键对齐才能看出「只是换了归属」，按段对齐会误报成一删一增
  assert.deepStrictEqual(d.moved, [{ key: 'C', from: 'common', to: 'macos', zh: '丙' }]);
  assert.strictEqual(d.removed.length, 0);
  assert.deepStrictEqual(d.groupsChanged, [{ key: 'B', from: '组一', to: '组二' }]);
});

test('diffDicts：产出里没有的键记为删除，并带上原有译文', () => {
  const d = dictAuto.diffDicts(
    doc({ common: { Gone: '已删', Stay: '留' } }),
    doc({ common: { Stay: '留' } })
  );
  assert.deepStrictEqual(d.removed, [{ seg: 'common', key: 'Gone', zh: '已删' }]);
  assert.strictEqual(d.added.length, 0);
  assert.strictEqual(d.changed.length, 0);
  assert.strictEqual(d.moved.length, 0);
});

test('diffDicts：两份完全一致时四类差异都为空', () => {
  const a = doc({ common: { A: '甲' }, macos: { B: '乙' } }, { 组一: ['A', 'B'] });
  const d = dictAuto.diffDicts(a, doc({ common: { A: '甲' }, macos: { B: '乙' } }, { 组一: ['A', 'B'] }));
  for (const k of ['added', 'removed', 'changed', 'moved', 'groupsChanged']) {
    assert.strictEqual(d[k].length, 0, `${k} 应为空`);
  }
});

test('diffDicts：新增与删除的键不产生「组归属变化」', () => {
  // 新增的键在旧字典里没有归属、删除的键在新字典里没有，拿它们比归属没有意义
  const d = dictAuto.diffDicts(
    doc({ common: { Old: '旧' } }, { 组一: ['Old'] }),
    doc({ common: { New: '新' } }, { 组二: ['New'] })
  );
  assert.strictEqual(d.added.length, 1);
  assert.strictEqual(d.removed.length, 1);
  assert.strictEqual(d.groupsChanged.length, 0);
});

test('diffDicts：产出里没分到组的键，组归属记为待分组', () => {
  const d = dictAuto.diffDicts(
    doc({ common: { A: '甲' } }, { 组一: ['A'] }),
    doc({ common: { A: '甲' } }, {})
  );
  assert.deepStrictEqual(d.groupsChanged, [{ key: 'A', from: '组一', to: common.UNGROUPED }]);
});

test('shapeDiff：每类截到上限，但总数照实报', () => {
  // 只留 500 条而不记总数的话，「报告里只有 500 条」会被读成「一共就 500 条」
  const rows = Array.from({ length: dictAuto.DIFF_LIMIT + 3 }, (_, i) => ({ key: `k${i}` }));
  const shaped = dictAuto.shapeDiff({
    added: rows, removed: [], changed: [], moved: [], groupsChanged: [],
  });
  assert.strictEqual(shaped.added.length, dictAuto.DIFF_LIMIT);
  assert.strictEqual(shaped.addedCount, dictAuto.DIFF_LIMIT + 3);
  assert.strictEqual(shaped.removedCount, 0);
  assert.deepStrictEqual(shaped.removed, []);
});

// ============================ 档案产出 / 失败分类 / 待译草稿 ============================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profileFixture = require('../fixtures/profile');
const versionProfile = require('../../scripts/version-profile');

test('failureTitle：失败分类映射成 CI 注解标题，未知分类有兜底', () => {
  assert.strictEqual(dictAuto.failureTitle({ failureKind: 'ai-unreachable' }), 'AI 网关不可达');
  assert.strictEqual(dictAuto.failureTitle({ failureKind: 'ai-quality' }), '翻译质量不达标');
  assert.strictEqual(dictAuto.failureTitle({ failureKind: 'profile-probe' }), '替换逻辑档案探测失败');
  assert.strictEqual(dictAuto.failureTitle({ failureKind: 'product-fetch' }), '官方产物获取失败');
  assert.strictEqual(dictAuto.failureTitle({}), '字典产出未通过');
});

test('draftFile：待译草稿落在数据根 tmp 下、按版本命名（workflow 用 glob 上传）', () => {
  assert.strictEqual(path.basename(dictAuto.draftFile('3.6.7')), 'dict-auto-pending-3.6.7.json');
  assert.strictEqual(path.dirname(dictAuto.draftFile('3.6.7')), common.getTmpDir());
});

test('writePendingDraft：有候选写文件（含未译原因/来源/目标），无候选清掉旧草稿', (t) => {
  const version = '0.0.0-pending';
  const file = dictAuto.draftFile(version);
  fs.rmSync(file, { force: true });
  t.after(() => fs.rmSync(file, { force: true }));

  dictAuto.writePendingDraft(
    version,
    {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      failureKind: 'ai-unreachable',
      reason: '未译 1/1 条（100%）超过上限 30%',
      untranslated: 1,
      untranslatedRows: [{ text: 'Open Repository', reason: '请求超时' }],
    },
    [{ text: 'Open Repository', source: 'ui/repository.tsx', targets: [{ platform: 'windows', key: 'Open Repository' }] }]
  );

  const draft = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(draft.version, version);
  assert.strictEqual(draft.failureKind, 'ai-unreachable');
  assert.deepStrictEqual(draft.untranslatedRows, [{ text: 'Open Repository', reason: '请求超时' }]);
  assert.strictEqual(draft.candidates.length, 1);
  assert.deepStrictEqual(draft.candidates[0], {
    text: 'Open Repository',
    source: 'ui/repository.tsx',
    targets: [{ platform: 'windows', key: 'Open Repository' }],
    reason: '请求超时',
  });

  // 没有待译条目时删掉草稿（避免 artifact 里混入上一轮的旧文件）
  dictAuto.writePendingDraft(version, { fetchedAt: 'x' }, []);
  assert.strictEqual(fs.existsSync(file), false);
});

test('profileSummary：给报告的档案摘要含锚点/启用策略/标签数与平台', () => {
  const profile = profileFixture.make('3.6.7', { updateControl: true });
  const s = dictAuto.profileSummary(profile);
  assert.strictEqual(s.schemaVersion, profileFixture.make('3.6.7').schemaVersion);
  assert.deepStrictEqual(s.anchors.sort(), ['checkForUpdates', 'injectionPoint']);
  assert.deepStrictEqual(s.enabled.sort(), ['context-menu', 'update-control']);
  assert.deepStrictEqual(s.labels, { windows: 7, macos: 7 });
  assert.deepStrictEqual(s.platforms, []);
});

// ============================ 迁移路径的 --dry-run（独立验收 P2） ============================

// 合成「官方产物」目录：两平台 app 目录（main.js/renderer.js/package.json/main.js.map），
// 供 buildOne 的 --reuse 分支直接复用（不联网）。产物形态只需满足 probeApp 的测量要求。
function makeReusableArtifacts(workRoot, version) {
  const MENU = [
    'const template = []',
    "template.push({ label: __DARWIN__ ? 'Edit' : '&Edit', submenu: [",
    "  { role: 'undo', label: __DARWIN__ ? 'Undo' : '&Undo' },",
    "  { role: 'redo', label: __DARWIN__ ? 'Redo' : '&Redo' },",
    "  { role: 'cut', label: __DARWIN__ ? 'Cut' : 'Cu&t' },",
    "  { role: 'copy', label: __DARWIN__ ? 'Copy' : '&Copy' },",
    "  { role: 'paste', label: __DARWIN__ ? 'Paste' : '&Paste' },",
    "  { label: __DARWIN__ ? 'Select All' : 'Select &all', accelerator: 'CmdOrCtrl+A', click: emit('select-all') },",
    '] })',
  ].join('\n');
  const LABELS = {
    windows: ['&Undo', '&Redo', 'Cu&t', '&Copy', '&Paste', 'Select &all'],
    macos: ['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All'],
  };
  for (const platform of ['windows', 'macos']) {
    const appDir = path.join(workRoot, `${platform}-x64`, 'app');
    fs.mkdirSync(appDir, { recursive: true });
    const main = [
      ';(function(){',
      ...LABELS[platform].map((l) => `  console.log('${l}');`),
      '  class U { async checkForUpdates(a) { return a } }',
      '})();',
      '//# sourceMappingURL=main.js.map',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(appDir, 'main.js'), main, 'utf8');
    fs.writeFileSync(path.join(appDir, 'renderer.js'), 'var x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'desktop', version }), 'utf8');
    fs.writeFileSync(
      path.join(appDir, 'main.js.map'),
      JSON.stringify({
        version: 3,
        sources: ['webpack:///./app/src/main-process/menu/build-default-menu.ts'],
        sourcesContent: [MENU],
        names: [],
        mappings: '',
      }),
      'utf8'
    );
  }
}

test('buildOne：迁移路径（有字典缺档案）在 --dry-run 下不写档案，非 dry-run 才写', async (t) => {
  const version = '0.0.0-auto-migrate';
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ghd-auto-migrate-'));
  const dictFile = common.dictFile(version);
  fs.mkdirSync(path.dirname(dictFile), { recursive: true });
  fs.writeFileSync(
    dictFile,
    `${JSON.stringify({ _meta: { version, formatVersion: 2 }, common: { '&Undo': '&撤销' }, windows: {}, macos: {}, linux: {}, groups: {} }, null, 2)}\n`,
    'utf8'
  );
  t.after(() => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(path.dirname(dictFile), { recursive: true, force: true });
  });
  makeReusableArtifacts(path.join(work, version), version);
  const baseArgs = { onExist: 'skip', reuse: true, work, arch: 'x64' };

  const dry = await dictAuto.buildOne(version, { ...baseArgs, dryRun: true }, () => {});
  assert.strictEqual(dry.ok, true);
  assert.strictEqual(dry.profileOnly, true);
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(fs.existsSync(versionProfile.profileFile(version)), false, '--dry-run 不该写档案');

  const real = await dictAuto.buildOne(version, { ...baseArgs, dryRun: false }, () => {});
  assert.strictEqual(real.ok, true);
  assert.strictEqual(real.profileOnly, true);
  const profileFile = versionProfile.profileFile(version);
  assert.ok(fs.existsSync(profileFile), '非 dry-run 应补写档案');
  assert.doesNotThrow(() =>
    versionProfile.validateProfile(JSON.parse(fs.readFileSync(profileFile, 'utf8')), { version })
  );
});

// scan.collectCandidates 的 JSX 标记口径单测（dict-auto 自动候选的上游入口）。
//
// 为什么值得单测：scan 用 normalize()（忽略大小写 + 折叠空白）把源码 JSX 文本与产物字面量对齐。
// 归一化桶里既可能有真正的显示形态（Accounts / Description），也可能有同桶的小写内部标识
// （accounts / description）。此前桶里所有形态一并标 jsx:true，自动产出把内部标识当新增文案
// 送 AI 翻译——4.0.0 的 `accounts`→「账户」、3.6.6 那次 overwrite 重跑的 description/difference/formatting/
// notifications/accessibility/archived 都由此进入字典。夹具是现造的最小产物目录（不联网）。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scan = require('../../scripts/cmd/scan');
const dictAuto = require('../../scripts/dict/dict-auto');

// 最小官方产物夹具：renderer.js 含字符串字面量，renderer.js.map 的 sourcesContent 里含 JSX 文本
function makeArtifact() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghd-scan-jsx-'));
  fs.writeFileSync(path.join(dir, 'main.js'), "'use strict';\n", 'utf8');
  fs.writeFileSync(
    path.join(dir, 'renderer.js'),
    [
      'var a="Accounts";var b="accounts";',
      'var c="Add Repository";var d="with copilot";',
      'var e="Description";var f="description";',
      'var g="PageDown";var h="Signed out";',
      '',
    ].join(''),
    'utf8'
  );
  const sources = [
    'webpack:///./app/src/ui/preferences/accounts.tsx',
    'webpack:///./app/src/ui/app.tsx',
    'webpack:///./app/src/lib/keys.ts',
  ];
  const sourcesContent = [
    [
      'const x = <div>Accounts</div>;',
      'const y = <p>Description</p>;',
      'const z = <p>with copilot</p>;',
    ].join('\n'),
    [
      'const a = <p>Add Repository</p>;',
      'const b = <span>Signed out</span>;',
    ].join('\n'),
    // 非 JSX 源码里的普通字符串字面量：只能成为字面量侧候选（jsx:false），不能进 AI 队列
    ['export const key = "PageDown";'].join('\n'),
  ];
  fs.writeFileSync(
    path.join(dir, 'renderer.js.map'),
    JSON.stringify({ version: 3, sources, sourcesContent, names: [], mappings: '' }),
    'utf8'
  );
  return dir;
}

// 与 dict-auto.test.js 的 index() 同构：texts 里每个原文都当作出现在 main.js
function index(texts) {
  const exact = new Map();
  const lower = new Map();
  for (const t of texts) {
    exact.set(t, new Set(['main.js']));
    const lk = t.toLowerCase();
    if (!lower.has(lk)) lower.set(lk, new Set());
    lower.get(lk).add(t);
  }
  return { exact, lower };
}

test('scan.collectCandidates：JSX 文本只能把大小写相容的产物形态标成 jsx，小写内部标识不被误标', (t) => {
  const dir = makeArtifact();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { found, scanned } = scan.collectCandidates({ appDir: dir, known: new Set(), minLength: 8 });
  assert.ok(scanned >= 2);

  // 源码 JSX 文本 `Accounts` / `Description` 对应的正常显示形态照常标 jsx
  assert.strictEqual(found.get('Accounts').jsx, true);
  assert.strictEqual(found.get('Description').jsx, true);
  // 同归一桶里的小写内部标识不得被标 jsx（accounts 回归、description 等回归）
  for (const bad of ['accounts', 'description']) {
    assert.ok(!found.get(bad) || found.get(bad).jsx === false, `${bad} 不该被标为 jsx 候选`);
  }
  // 源码全小写但含空格的片段是正常界面文案，不受影响
  assert.strictEqual(found.get('with copilot').jsx, true);
  // 正常新增 UI 文案与普通字面量候选不受影响
  assert.strictEqual(found.get('Add Repository').jsx, true);
  assert.strictEqual(found.get('Signed out').jsx, true);
  assert.strictEqual(found.get('PageDown').jsx, false, '只有字符串字面量出处的仍是字面量侧候选');
});

test('scan.collectCandidates → dictAuto.buildCandidates：accounts/description 不进 AI 待译队列，正常 UI 候选进', (t) => {
  const dir = makeArtifact();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { found } = scan.collectCandidates({ appDir: dir, known: new Set(), minLength: 8 });
  const jsxFound = new Map();
  for (const [text, info] of found) if (info.jsx) jsxFound.set(text, info);

  const texts = [
    'Accounts', 'accounts', 'Add Repository', 'with copilot', 'Description', 'description',
    'PageDown', 'Signed out',
  ];
  const indexes = { windows: index(texts), macos: index(texts) };
  // 历史里已有大写 Accounts / Description（合法 UI 键），小写形态从未人工收录
  const history = new Map([['Accounts', '账户'], ['Description', '描述']]);
  const { pending, perPlatform } = dictAuto.buildCandidates({ indexes, history, jsxFound });

  const pendingTexts = pending.map((p) => p.text);
  assert.ok(!pendingTexts.includes('accounts'), 'accounts 不得进待译队列');
  assert.ok(!pendingTexts.includes('description'), 'description 不得进待译队列');
  assert.ok(!perPlatform.windows.has('accounts'));
  assert.ok(!perPlatform.windows.has('description'));
  // 合法的历史精确键继续继承；新增 UI 照常待译
  assert.strictEqual(perPlatform.windows.get('Accounts').zh, '账户');
  assert.strictEqual(perPlatform.windows.get('Description').zh, '描述');
  assert.ok(pendingTexts.includes('Add Repository'));
  assert.ok(pendingTexts.includes('Signed out'));
  assert.ok(pendingTexts.includes('with copilot'));
  assert.ok(!pendingTexts.includes('PageDown'), '字面量侧候选仍不收');
});

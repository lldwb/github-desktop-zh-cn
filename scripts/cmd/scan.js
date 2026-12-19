// scan.js — 未翻译界面文案自查
// 思路：官方产物的 sourcemap（renderer.js.map）里有 GitHub Desktop 自有源码（app/src/**），
// 从中提取界面文案候选（JSX 文本节点 + 字符串字面量），再回到产物里核对是否存在、是否已收录字典。
// 产物侧按「忽略大小写 + 折叠空白」匹配：产物里的文案经 sentenceCase 处理（Confirm discard changes），
// 与源码的 Title Case（Confirm Discard Changes）不同，且 JSX 多行文本在产物里带转义换行与缩进。
'use strict';

const fs = require('fs');
const path = require('path');
const {
  locateApp, listDictVersions, loadDict, scopedEntries, stringLiterals, normalize, TARGETS,
} = require('../common');

function parseArgs(argv) {
  const args = { explicitPath: null, version: null, out: null, minLength: 8 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--path') args.explicitPath = argv[++i];
    else if (a === '--version') args.version = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--min-length') args.minLength = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`未知参数：${a}（--help 查看用法）`);
  }
  return args;
}

function printHelp() {
  console.log(`用法：node scripts/cmd/scan.js [选项]

自查「官方源码里有、字典尚未收录」的界面文案候选（读安装目录的 renderer.js.map）。
报告写入 --out 指定的文件（默认打印到终端），供人工判断后补进字典。

选项：
  --out <文件>      报告输出路径（默认 stdout）
  --min-length <n>  候选最短长度（默认 8，太小会产生大量噪声）
  --version <版本>  指定字典版本（默认取 dictionaries/ 下最新版本）
  --path <目录>     显式指定 resources 目录
  -h, --help        显示本帮助`);
}

// 明显不是界面文案的候选（代码键名、CSS 类、路径、URL、模型/SVG 数据等）
function looksLikeNoise(c) {
  if (!/[A-Za-z]{2}/.test(c)) return true;
  if (/[:{}=<>\\`#$~^|]|--|\/\/|=>|&&|\|\||@/.test(c)) return true;
  if (/^[a-z0-9_-]+$/.test(c)) return true; // 小写单词 / kebab-case / 枚举值
  if (/^[a-z][A-Za-z0-9]*([A-Z][A-Za-z0-9]*)+$/.test(c)) return true; // camelCase
  if (/^(?:M|m)[\d.\- ]+[a-zA-Z]/.test(c)) return true; // SVG path
  if (/\.(?:tsx?|js|json|md|png|svg|cmd|exe|node)$/.test(c)) return true;
  if (/https?:|^\d/.test(c)) return true;
  return false;
}

// ============================ 候选提取 ============================

// 「官方源码里有、产物里也真实存在」的文案候选。判据是双向的：源码里有出处，说明它是开发者
// 写下的界面文案（而非第三方依赖或运行时拼装）；产物里有同形的字面量，说明替换它确实生效。
//
// scan 的 CLI 与 CI 的定时产出共用这一套口径——两处各写一份，过滤规则必然漂移。
// known 是「已收录」键的归一化集合；CI 要全量候选（好拿历史字典做继承）时传空集。
// 返回 { found, scanned }：found 是 Map<产物中的原文, { source, files, jsx }>。
//
// jsx 标记「这条文本至少在源码的一个 JSX 文本节点位置出现过」。它比字面量侧可靠得多：
// 字面量里混着枚举值（`Canceled`）、事件名（`PageDown`）、注册表配置（`VSCodium`）、
// URL 片段（`/graphql`）——形态上与界面文案无从区分，实测 3.6.6 上字面量侧 1714 条里
// 有 1138 条是这类噪声。JSX 文本节点则是开发者直接写在元素里的显示文本，
// 同版本下 150 条里 130 条命中既有字典。CI 自动写入只敢用 jsx 为真的候选。
function collectCandidates({ appDir, known = new Set(), minLength = 8 } = {}) {
  const mapFile = path.join(appDir, 'renderer.js.map');
  if (!fs.existsSync(mapFile)) {
    throw new Error(`缺少 sourcemap：${mapFile}（候选提取需要官方产物自带的 renderer.js.map）`);
  }
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));

  // 产物侧索引：归一化文本 → { 真实字面量 → 它出现在哪几个产物文件 }
  // 记文件是为了作用域键的继承：`renderer.js|en-US` 这类键只对单个文件生效，
  // 历史字典里的作用域键在新产物上还适不适用，取决于该文本出现在哪些文件。
  const index = new Map();
  for (const f of TARGETS) {
    const src = fs.readFileSync(path.join(appDir, f), 'utf8');
    for (const l of stringLiterals(src)) {
      if (l.template) continue;
      const k = normalize(l.content);
      if (!index.has(k)) index.set(k, new Map());
      const byText = index.get(k);
      if (!byText.has(l.content)) byText.set(l.content, new Set());
      byText.get(l.content).add(f);
    }
  }

  const found = new Map();
  let scanned = 0;
  for (let i = 0; i < map.sources.length; i++) {
    const src = map.sources[i];
    const content = map.sourcesContent[i];
    if (!/\/app\/src\/(ui|lib)\//.test(src) || !content) continue;
    scanned++;
    const file = src.replace(/^.*\/app\/src\//, '');
    const add = (text, jsx) => {
      const c = text.replace(/\s+/g, ' ').trim();
      if (!c || c.length < minLength) return;
      if (looksLikeNoise(c)) return;
      if (known.has(normalize(c))) return;
      const real = index.get(normalize(c));
      if (!real) return; // 产物里不存在（JSX 元素拼接出来的显示文本等）
      // 归一化忽略大小写，于是一个 JSX 源文本所在桶里可能同时有真正的显示形态与全小写的内部标识：
      // 源码 `Accounts` / `Description` 会把产物里的 `accounts` / `description` 一并标成 jsx:true，
      // 自动产出随即把它们当新增文案送 AI 翻译（4.0.0 的 accounts、3.6.6 那次 overwrite 重跑的 description 等即如此）。
      // 产品侧 sentenceCase 只把首词之后的词变小写，不会把首字母大写压成小写——源码文本含大写
      // 字母时，全小写的产物形态不可能是它的显示结果，因此不给它 jsx 标记（字面量侧的收录照旧，
      // 由人工 scan 报告判断）。源码本身全小写的文本（如 `with copilot`）不受影响。
      const sourceHasUpper = /[A-Z]/.test(c);
      for (const [t, files] of real) {
        if (jsx && sourceHasUpper && !/[A-Z]/.test(t)) continue;
        const hit = found.get(t);
        if (hit) {
          for (const f of files) hit.files.add(f);
          if (jsx) hit.jsx = true;
        } else {
          found.set(t, { source: file, files: new Set(files), jsx: !!jsx });
        }
      }
    };
    // 1) 字符串字面量（含模板文本段）
    for (const l of stringLiterals(content)) add(l.content, false);
    // 2) JSX 文本节点
    const re = />([^<>{}\n]{2,200})</g;
    let m;
    while ((m = re.exec(content))) add(m[1], true);
  }
  return { found, scanned };
}

function main() {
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

  try {
    const versions = listDictVersions();
    if (versions.length === 0) throw new Error('dictionaries/ 下没有版本目录');
    const version = args.version || versions[versions.length - 1];
    const app = locateApp({ explicitPath: args.explicitPath });
    if (version !== app.version) {
      throw new Error(`版本不一致：字典版本 ${version} ≠ 安装版本 ${app.version}`);
    }

    // 待查条目：两个文件合并（忽略作用域，只判断「是否已收录」）
    const entries = loadDict(version);
    const known = new Set([
      ...[...scopedEntries(entries, 'main.js').keys()].map(normalize),
      ...[...scopedEntries(entries, 'renderer.js').keys()].map(normalize),
    ]);
    const { found, scanned } = collectCandidates({
      appDir: app.appDir,
      known,
      minLength: args.minLength,
    });

    const rows = [...found.entries()].sort((a, b) => a[0].length - b[0].length);
    const lines = [
      `# 未翻译界面文案候选（字典 ${version}，扫描 ${scanned} 个自有源文件）`,
      `# 共 ${rows.length} 条；格式：<产物中的原文> <TAB> <来源文件>`,
      '',
      ...rows.map(([text, info]) => `${text}\t${info.source}`),
    ];
    if (args.out) {
      fs.writeFileSync(args.out, lines.join('\n') + '\n', 'utf8');
      console.log(`候选 ${rows.length} 条 → ${args.out}`);
    } else {
      console.log(lines.join('\n'));
    }
  } catch (e) {
    console.error(`错误：${e.message}`);
    process.exit(1);
  }
}

// 加载本模块不会自动执行——由 require.main 守卫或调用方显式调 main()。
// looksLikeNoise / normalize / collectCandidates 对外导出：跨平台差集与 CI 的定时产出要复用
// 同一套口径，两处各写一份必然会漂移。
module.exports = { main, normalize, looksLikeNoise, collectCandidates };

if (require.main === module) main();

// 语法体检:提取 match-data.html 内联 <script> 与 data/*.js,交给 node --check
// 用法: node tools/check_syntax.js
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

const root = path.resolve(__dirname, '..');
const files = [];

// 1) HTML 内联脚本
//    先剥掉 HTML 注释:文档里有 "<script>" 字样的说明文字(如 file:// 用法提示),
//    不剥会把注释内容当成脚本报假阳性。
let html = fs.readFileSync(path.join(root, 'match-data.html'), 'utf8');
html = html.replace(/<!--[\s\S]*?-->/g, '');
const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let m, i = 0;
while ((m = re.exec(html))) {
    if (!m[1].trim()) continue;
    const p = path.join(os.tmpdir(), `cq_inline_${i++}.js`);
    fs.writeFileSync(p, m[1]);
    files.push([`match-data.html <script#${i - 1}>`, p]);
}

// 2) data/*.js
const dir = path.join(root, 'data');
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
    files.push([`data/${f}`, path.join(dir, f)]);
}

let bad = 0;
for (const [label, p] of files) {
    const r = cp.spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
    if (r.status !== 0) {
        bad++;
        console.log(`✗ ${label}`);
        console.log((r.stderr || '').split('\n').slice(0, 8).join('\n'));
    }
}
console.log(bad === 0 ?
    `✓ ${files.length} 个脚本单元语法检查全部通过` :
    `✗ ${bad}/${files.length} 个脚本单元有语法错误`);
process.exit(bad === 0 ? 0 : 1);
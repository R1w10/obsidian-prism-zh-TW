// 把 Obsidian Prism 的語言設成繁體中文；其他設定不動
'use strict';
const fs = require('fs');
const p = process.argv[2];
const cfg = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
cfg.language = cfg.lang = 'zh-TW';
fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

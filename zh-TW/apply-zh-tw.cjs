#!/usr/bin/env node
// Obsidian Prism 繁體中文（台灣）本地修補
// 用法：在 obsidian-prism 根目錄執行  node .zh-tw/apply-zh-tw.cjs
// 每次都從 git HEAD 的原始檔重新產生，可重複執行；更新後（git pull）再跑一次即可。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OpenCC = require(path.join(__dirname, 'node_modules', 'opencc-js'));
const s2tw = OpenCC.Converter({ from: 'cn', to: 'twp' });

// OpenCC 轉換前先處理的簡體詞（避免 OpenCC 誤判）
const CN_PREFIXES = [
  [/文件(?!夹)/g, '档案'],          // 文件 = file；否則 OpenCC 有時會轉成「資料」
  [/查找/g, '寻找'],                // Find；否則 OpenCC 會轉成「查詢」(query)
];
// OpenCC 之後再補的台灣慣用語（順序有關係）
const TW_FIXUPS = [
  [/只讀(?!取)/g, '唯讀'],
  [/擴充套件外掛/g, '擴充功能'],
  [/擴充套件程式/g, '擴充功能'],
  [/擴充套件/g, '擴充功能'],
  [/終端(?!機)/g, '終端機'],
  [/智慧體/g, '代理'],               // Agent
  [/許可權/g, '權限'],
  [/全域性/g, '全域'],
  [/後設資料/g, '中繼資料'],         // metadata
  [/分割槽/g, '區段'],               // Section
  [/指令碼/g, '腳本'],               // script
  [/會話/g, '對話'],                 // conversation / session
  [/(?<!重)新建(?!立)/g, '新增'],
  [/外掛(?!程式)/g, '外掛程式'],     // plugin
  [/空閒/g, '閒置'],                 // Idle
  [/併發布/g, '並發布'],
  [/釋出/g, '發布'],
  [/繫結/g, '綁定'],
  [/(?<!連接|序列)埠/g, '連接埠'],   // port
  [/(?<!處理)程序/g, '處理程序'],    // process（原文的「程序/program」已被 OpenCC 轉成「程式」）
  [/回撥/g, '回呼'],                 // callback
  [/訪問/g, '存取'],                 // access
  [/窗口/g, '視窗'],
  [/後臺/g, '背景'],
  [/自定義/g, '自訂'],
  // 設定頁面常見的中國用語
  [/配置/g, '設定'],                 // configure
  [/設定設定/g, '設定'],
  [/本地(?!化)/g, '本機'],           // local
  [/高階/g, '進階'],                 // Advanced
  [/計算機/g, '電腦'],
  [/應用(?=設定|版本|執行|在|中|程式內)/g, '應用程式'],
  [/保持應用/g, '保持應用程式'],
  [/應用程式程式/g, '應用程式'],
  [/托盤/g, '系統匣'],
  [/選單欄/g, '選單列'],
  [/歸檔/g, '封存'],                 // Archive
  [/取消置頂/g, '取消釘選'],
  [/置頂/g, '釘選'],                 // Pin
  [/重置/g, '重設'],                 // Reset
  [/分屏/g, '分割'],                 // split view
  [/跳轉到/g, '跳至'],
  [/導航/g, '導覽'],
  [/自動補全/g, '自動完成'],
  [/套餐方案/g, '方案'],
  [/套餐/g, '方案'],
  [/積分/g, '點數'],                 // credits
  [/高質量/g, '高品質'],
  [/質量/g, '品質'],
  [/構建/g, '建置'],                 // build
  [/按計劃/g, '依計畫'],
  [/計劃/g, '計畫'],
  [/獲取/g, '取得'],
  [/當前/g, '目前'],
  [/批註/g, '註解'],
  [/反饋/g, '意見回饋'],             // Feedback
  [/旁路提問/g, '側邊提問'],         // side question
  [/賬戶/g, '帳戶'],
  [/營銷/g, '行銷'],
  [/電子郵箱/g, '電子郵件'],
  [/退出登入/g, '登出'],
  [/憑據/g, '憑證'],
  [/通過(?=電子郵件|共享|HTTP|Python|\s?\/)/g, '透過'],
  [/用戶/g, '使用者'],
  [/型別/g, '類型'],
  [/（可選）/g, '（選填）'],
  [/服務端/g, '伺服器端'],
  [/執行日誌/g, '執行記錄'],
  [/純文本/g, '純文字'],
  [/小部件/g, '小工具'],
  [/站點地圖/g, '網站地圖'],
  [/斜槓命令/g, '斜線指令'],
  [/法律幫助/g, '法律協助'],
  [/設定代理的視覺主題/g, '設定介面的視覺主題'],
];

// 原作者翻譯檔裡漏掉的英文（直接以繁體補上；已有的條目不覆蓋）
const EXTRA_EXACT = {
  // 環境
  'Environment': '環境',
  'Configure global network secrets and environment variables for your remote environments.': '為你的遠端環境設定全域的網路機密與環境變數。',
  'Network secrets': '網路機密',
  '+ Add secret': '+ 新增機密',
  'Never exposed inside your environment. Injected by the proxy only on requests to allowed hosts.': '不會在環境內部公開，只有在連線到允許的主機時，才由代理伺服器自動帶入。',
  'No global network secrets saved yet.': '尚未儲存任何全域網路機密。',
  'Environment variables': '環境變數',
  '+ Add variable': '+ 新增變數',
  'Available directly inside your environment. Code running in the environment can read these values.': '可在環境內部直接使用，環境中執行的程式碼都能讀取這些值。',
  'No global environment variables saved yet.': '尚未儲存任何全域環境變數。',
  // 帳戶
  'Search settings': '搜尋設定',
  'Hide name and email': '隱藏名稱與電子郵件',
  'Hide your name, email, and profile photo from the greeting, settings, and feedback screens.': '在問候語、設定與意見回饋畫面中隱藏你的名稱、電子郵件和大頭貼。',
  'Your plan:': '你的方案：',
  'Upgrade to AI Ultra': '升級至 AI Ultra',
  'Delete all Remote Agents data': '刪除所有遠端代理資料',
  'Permanently delete your remote conversations, projects, scheduled tasks, connected plugins and settings. Data in the desktop app and your Google account are not affected.': '永久刪除你的遠端對話、專案、排程任務、已連結的外掛程式和設定。桌面應用程式與 Google 帳戶中的資料不受影響。',
  // 外觀
  'Seasonal touches': '節慶點綴',
  'Context and quota indicator': '上下文與配額指示器',
  'Small holiday details through Jan 1': '1 月 1 日前顯示小小的節慶裝飾',
  'Background': '背景',
  'Foreground': '前景',
  'Accent': '強調',
  'Background color picker': '背景色選擇器',
  'Foreground color picker': '前景色選擇器',
  'Accent color picker': '強調色選擇器',
  'Voice volume': '語音音量',
  'Chime volume': '提示音音量',
  // 輸入框
  'Send after the current tool call.': '在目前的工具呼叫結束後傳送。',
  // 快捷鍵
  'Split Terminal': '分割終端機',
  'New Terminal Tab': '新增終端機分頁',
  'Terminal: Add to Chat': '終端機：加入對話',
  'Terminal: Select All': '終端機：全選',
  // 模型設定
  'Add your Google AI Studio key to use Gemini models at API pricing for chats on this computer.': '加入你的 Google AI Studio 金鑰，在這台電腦上的對話就能以 API 計價使用 Gemini 模型。',
};
function toTw(s) {
  for (const [re, rep] of CN_PREFIXES) s = s.replace(re, rep);
  let out = s2tw(s);
  for (const [re, rep] of TW_FIXUPS) out = out.replace(re, rep);
  return out;
}

function headFile(rel) {
  return execFileSync('git', ['show', `HEAD:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function writeFile(rel, text) {
  fs.writeFileSync(path.join(ROOT, rel), text, 'utf8');
  console.log(`  已寫入 ${rel}`);
}

// ---------- 1. 翻譯詞庫：只轉換譯文，不動英文原文與正則 ----------
function convertDict(rel, { convertPatternKeys, extraExact = null }) {
  const j = JSON.parse(headFile(rel));
  let n = 0;
  if (j.exact && typeof j.exact === 'object') {
    for (const k of Object.keys(j.exact)) {
      if (typeof j.exact[k] === 'string') { j.exact[k] = toTw(j.exact[k]); n++; }
    }
    if (extraExact) {
      let added = 0;
      for (const [k, v] of Object.entries(extraExact)) {
        if (!Object.prototype.hasOwnProperty.call(j.exact, k)) { j.exact[k] = v; added++; }
      }
      console.log(`  補上 ${added} 條漏翻（${Object.keys(extraExact).length - added} 條上游已有，未覆蓋）`);
    }
  }
  for (const key of convertPatternKeys) {
    if (!Array.isArray(j[key])) continue;
    for (const p of j[key]) {
      if (p && typeof p.replacement === 'string') { p.replacement = toTw(p.replacement); n++; }
    }
  }
  writeFile(rel, JSON.stringify(j));
  console.log(`  轉換 ${n} 條譯文`);
}

// ---------- 2. 程式碼：精確替換，找不到就報錯（代表上游改了，需要人工檢查） ----------
function patchCode(rel, edits) {
  let src = headFile(rel);
  for (const [from, to] of edits) {
    const count = src.split(from).length - 1;
    if (count !== 1) {
      throw new Error(`${rel}: 預期找到 1 處「${from}」，實際 ${count} 處。上游程式可能已變更，請人工檢查。`);
    }
    src = src.replace(from, to);
  }
  writeFile(rel, src);
}

console.log('[1/3] 轉換翻譯詞庫為繁體中文（台灣）');
convertDict('vendor/host-i18n/zh-CN.json', { convertPatternKeys: ['patterns'], extraExact: EXTRA_EXACT });
convertDict('vendor/host-i18n/swarm-zh-CN.json', { convertPatternKeys: ['patterns', 'optionPatterns'] });

console.log('[2/3] 讓 zh-TW / zh-HK / zh-Hant 系統語言也啟用介面中文化');
patchCode('src/channels/builders-i18n.cjs', [
  // 背景程式端：系統語言判斷
  ['/^zh-(?:cn|hans|sg)(?:-|$)/.test(locale)', '/^zh-(?:cn|hans|sg|tw|hk|mo|hant)(?:-|$)/.test(locale)'],
  // 頁面端：注入時的即時語言檢查
  ["const invalidExplicit = liveLang && liveLang !== 'zh-CN' && liveLang !== 'auto';",
   "const invalidExplicit = liveLang && liveLang !== 'zh-CN' && liveLang !== 'zh-TW' && liveLang !== 'auto';"],
  ["navLang !== 'zh' && !/^zh-(?:cn|hans|sg)(?:-|$)/.test(navLang);",
   "navLang !== 'zh' && !/^zh-(?:cn|hans|sg|tw|hk|mo|hant)(?:-|$)/.test(navLang);"],
]);
patchCode('src/compiler/ch1-templates.cjs', [
  ["(l && l !== 'zh-CN' && l !== 'tr' && l !== 'auto')", "(l && l !== 'zh-CN' && l !== 'zh-TW' && l !== 'tr' && l !== 'auto')"],
  ['/^(?:zh(?:$|-(?:cn|hans|sg)(?:-|$))|tr(?:$|-))/i', '/^(?:zh(?:$|-(?:cn|hans|sg|tw|hk|mo|hant)(?:-|$))|tr(?:$|-))/i'],
]);
patchCode('ui-runtime.js', [
  ["if (hiMode !== 'off' && curLang !== 'zh-CN' && curLang !== 'tr')", "if (hiMode !== 'off' && curLang !== 'zh-CN' && curLang !== 'zh-TW' && curLang !== 'tr')"],
]);
patchCode('settings-panel.js', [
  ["(hiModeNow === 'auto' && l !== 'zh-CN')", "(hiModeNow === 'auto' && l !== 'zh-CN' && l !== 'zh-TW')"],
]);

console.log('[3/3] 修正執行階段內寫死的簡體字串');
patchCode('vendor/host-i18n/host-i18n-runtime.js', [
  ["(?:Task Log|任务日志|", "(?:Task Log|任务日志|任務日誌|"],
  ["return txt === 'Task Log' || txt === '任务日志' ||", "return txt === 'Task Log' || txt === '任务日志' || txt === '任務日誌' ||"],
  ["state.locale === 'zh-CN' ? '输入' : ''", "state.locale === 'zh-CN' ? '輸入' : ''"],
  ["'在此项目中工作时，也包含'", "'在此專案中工作時，也包含'"],
]);
patchCode('vendor/host-i18n/swarm-i18n-runtime.js', [
  ['项任务已完成$/', '[项項]任[务務]已完成$/'],
]);

// ---------- 4. Obsidian Prism 自己的繁中字串：改掉中國用語與自創詞 ----------
// 這些詞只出現在繁體字串（簡體字形不同），所以整檔取代不會影響其他語言。
const PRISM_TW_FIXUPS = [
  [/宿主預設/g, 'Antigravity 預設'],
  [/宿主原生/g, 'Antigravity 原生'],
  [/宿主/g, 'Antigravity'],
  [/介面漢化（內建簡體中文）/g, '介面中文化'],
  [/漢化/g, '中文化'],
  [/智慧禮讓/g, '自動'],
  [/動效檔位/g, '動畫等級'],
  [/檔位/g, '等級'],
  [/動效/g, '動畫'],
  [/嚐鮮版/g, '測試版'],
  [/簡中時啟用/g, '中文系統時啟用'],
  [/內建簡中/g, '內建中文'],
  [/完結預譯/g, '完成後先翻譯'],
  [/點開按需/g, '展開時才翻譯'],
  [/沉浸純譯文/g, '只顯示譯文'],
  [/極速省電/g, '省電'],
  [/精簡單槽/g, '單欄精簡'],
  [/雙槽/g, '雙欄'],
  [/槽位/g, '欄位'],
  [/高速慣性/g, '慣性捲動'],
  [/原生瞬移/g, '直接跳轉'],
  [/目標重新整理幀率/g, '畫面更新率上限'],
  [/幀率|影格率/g, '畫面更新率'],
  [/會話直觸右鍵選單/g, '對話右鍵快捷選單'],
  [/一鍵直觸/g, '一鍵觸發'],
  [/卸載/g, '解除安裝'],
  [/流式吐字/g, '逐字輸出'],
  [/流式/g, '串流'],
  [/一屏/g, '一個畫面'],
  [/強刷頁面/g, '強制重新整理頁面'],
  [/強刷/g, '強制重新整理'],
  [/高佔用/g, '較耗效能'],
  [/對話庫體積體檢/g, '對話資料大小檢查'],
  [/體檢/g, '健康檢查'],
  [/固化首頁 Token 帳本/g, '保存首頁的 Token 用量紀錄'],
  [/自訂分區/g, '自訂分類'],
  [/專案分區/g, '專案分類'],
  [/ · 可選\)/g, ' · 選填)'],
  // 中文與 Antigravity 之間補空格
  [/([一-鿿])Antigravity/g, '$1 Antigravity'],
  [/Antigravity([一-鿿])/g, 'Antigravity $1'],
];
function patchPrismLocale(rel) {
  let src = headFile(rel);
  let hits = 0;
  for (const [re, rep] of PRISM_TW_FIXUPS) {
    hits += (src.match(re) || []).length;
    src = src.replace(re, rep);
  }
  writeFile(rel, src);
  console.log(`  修正 ${hits} 處`);
}
console.log('[4/4] 修正 Obsidian Prism 設定面板的繁中用語');
for (const rel of ['i18n-locales.js', 'src/runtime/i18n-ext-beta4.js', 'vendor/custom-assets/custom-assets-i18n.js']) {
  patchPrismLocale(rel);
}

console.log('\n完成。接著執行：npm run install:plugin，然後重開 Antigravity。');

/* match-data.js —— 数据中心的全部业务逻辑
 *
 * 本文件由 match-data.html 的内联脚本抽出(2026-12-07 性能优化):
 * 195KB HTML → 47KB HTML + 148KB JS。JS 可被浏览器/CDN 缓存,
 * 后续访问只需重新下载 HTML 骨架,节省重复加载。
 *
 * 时序:<script src="match-data.js"> 与原内联脚本一致(阻塞执行),
 * 在 data/manifest.js 与 player_core.js 之后加载,可直接访问
 * window.__MANIFEST__ 与 window.QPlayerCore。
 */
// ==================== 存储 & 常量 ====================
const STORAGE_KEY = 'cq_season_data_v3'; // 本地临时导入缓存
const SETTINGS_KEY = 'cq_view_settings_v1'; // 用户界面设置(如场均门槛)
const DATA_DIR = 'data';
// 首屏全量预加载所有赛季:文件都很小(2025-2026 赛季 18 届合计约 125KB),一次并行拉完。
// 必须全量的原因:「场均维度榜单」默认门槛 = 6 届,只加载最近几届会让这些榜单全空。
// 未来单个赛季膨胀到几百届时,再按赛季分段加载。
const MIN_ATTEMPTS_FOR_PCT = 30; // 命中率纪录最小出手数门槛

// ==================== 快捷筛选:声明式配置表 ====================
//
// 一、口径(scope) —— 不再靠散落的 if 分支
//   'career' 本赛季口径:先把同一球员跨届聚合,判定命中后保留该球员的**全部届次行**
//   'season' 单届口径:直接作用在单条赛季记录上
//
// 二、术语映射:内部值 'career' 在 UI 上显示为「本赛季」(非「生涯」)。
//   本站数据集 = 俱乐部**单个赛季**的全部赛事,不构成球员整个职业生涯。
//   「本赛季」在实现上 = scopedSeasonIds() 返回的届次并集,即「当前所选赛季的并集」,
//   所以 2026-2027 赛季数据进来后,默认口径自动落在最新赛季,不会跨季混算。
//
// 三、⚠️ 阈值随数据规模缩放(CALIBRATION) —— 这是"下个赛季继续加样本"最大的坑
//   阈值是按 2025-2026 赛季的 18 届标定的绝对值。若写死不动,某季办到 24 届后:
//     · 「参赛≥10届」在 18 届时 = 55.6% 出勤率,到 24 届只剩 41.7% → 同一按钮含义漂移
//     · 「出场≥70场」同理,老将越来越多,纪录逐渐"贬值"
//   因此 PRESET_SPEC 里每个阈值都区分两类指标:
//     scale:'linear' —— 总量型(出场数 / 三分命中数 / 参赛届数):阈值按 届数/refSeasons 缩放
//     scale:'none'   —— 比率型(场均得分 / 命中率 / 单届表现):与样本规模无关,不缩放
//   按钮文案由阈值实时生成,不会出现"数字变了、标签还是旧的"。
//
// 四、单届上限锚点 refSeasonMax:来自真实数据,用于人工复核缩放后的阈值是否仍可达
//   (例:24 届时 出场≥93 是否现实 → 93/24 ≈ 3.9 场/届 < 上限 29,可达)。
//   这些值随数据演进可能变化,改真源后重跑 tools/build_data.py 时留意。
const CALIBRATION = {
    refSeasons: 18, // 阈值标定期的届数(= 2025-2026 赛季共 18 届)
    refSeasonMax: {
        app: 29,
        score: 257,
        reb: 17,
        ast: 17,
        stl: 10,
        blk: 9,
        tov: 9,
        fg3m: 35,
        fg3a: 28,
        fga: 172,
        fgm: 110
    }
};

// 阈值配置表:唯一需要改动就能扩样本的地方。
//   metric  —— 判定字段;'seasons' 特指"参赛届数",'fg' 特指"命中率"(需 minAttempts 兜底)
//   value   —— 标定期(refSeasons)的绝对阈值
const PRESET_SPEC = [{
        id: 'all'
    },
    // ---- 本赛季口径(career) ----
    {
        id: 'core',
        label: '出场',
        scope: 'career',
        agg: 'sum',
        metric: 'app',
        value: 70,
        scale: 'linear',
        unit: '场'
    }, {
        id: 'starter',
        label: '出场',
        scope: 'career',
        agg: 'sum',
        metric: 'app',
        value: 120,
        scale: 'linear',
        unit: '场'
    }, {
        id: 'veteran',
        label: '参赛',
        scope: 'career',
        agg: 'count',
        metric: 'seasons',
        value: 10,
        scale: 'linear',
        unit: '届'
    }, {
        id: 'hotshot',
        label: '场均',
        scope: 'career',
        agg: 'avg',
        metric: 'score',
        value: 7,
        scale: 'none',
        unit: '分'
    }, {
        id: 'sharp',
        label: '命中率',
        scope: 'career',
        agg: 'pct',
        metric: 'fg',
        value: 62,
        scale: 'none',
        unit: '%',
        minAttempts: MIN_ATTEMPTS_FOR_PCT
    }, {
        id: 'threept',
        label: '三分',
        scope: 'career',
        agg: 'sum',
        metric: 'fg3m',
        value: 50,
        scale: 'linear',
        unit: '个'
    },
    // ---- 单届口径(season) ----
    {
        id: 'boom',
        label: '得分',
        scope: 'season',
        metric: 'score',
        value: 100,
        scale: 'none',
        unit: '分'
    }, {
        id: 'splash',
        label: '三分',
        scope: 'season',
        metric: 'fg3m',
        value: 10,
        scale: 'none',
        unit: '个'
    }
];

// ---- 由配置表派生:阈值换算 / 文案生成 / 判定函数 ----
function presetThreshold(spec, nSeasons) {
    if (spec.scale !== 'linear') return spec.value;
    // 缩放后向上取整:阈值只会更严不会更松,避免"加样本反而更好达成"
    return Math.ceil(spec.value * (nSeasons || 0) / CALIBRATION.refSeasons);
}

function presetLabel(spec, thr) {
    return spec.label + '≥' + thr + spec.unit;
}

function presetTest(spec, thr) {
    if (spec.scope === 'season') {
        return d => (d[spec.metric] || 0) >= thr;
    }
    if (spec.agg === 'count') return p => (p.seasonCount || 0) >= thr;
    if (spec.agg === 'avg') return p => avgExact(p.score, p.app) >= thr;
    if (spec.agg === 'pct') return p => (p.fga || 0) >= (spec.minAttempts || 0) && computedFgPct(p) >= thr;
    return p => (p[spec.metric] || 0) >= thr; // agg:'sum'
}

// 缓存:届数变了才重建(数据加载后届数是常量)
let _presetCache = {
    n: -1,
    list: null,
    byId: null,
    careerPred: null
};

function resolvePresets() {
    const n = seasonTotal();
    if (_presetCache.n === n && _presetCache.list) return _presetCache;
    const list = PRESET_SPEC.map(spec => spec.id === 'all' ?
        {
            id: 'all',
            label: '全部',
            scope: null,
            test: null
        } :
        (() => {
            const thr = presetThreshold(spec, n);
            return {
                id: spec.id,
                scope: spec.scope,
                metric: spec.metric,
                threshold: thr,
                label: presetLabel(spec, thr),
                test: presetTest(spec, thr)
            };
        })());
    const out = {
        n,
        list,
        byId: list.reduce((m, p) => (m[p.id] = p, m), {}),
        careerPred: list.filter(p => p.scope === 'career')
            .reduce((m, p) => (m[p.id] = p.test, m), {})
    };
    _presetCache = out;
    return out;
}
// 调用约定:旧的 `PRESETS` / `PRESET_BY_ID` 常量已废弃,统一走 resolvePresets()
//   —— 届数(seasonTotal)在数据加载后才是常量,渲染前一刻取值才不会拿到过期阈值。
//   resolvePresets 内部带缓存,届数没变时零开销。

const DEFAULT_MIN_SEASONS = 6; // 场均维度榜单默认最小届数门槛
let minSeasons = DEFAULT_MIN_SEASONS; // 运行时可调

// 列名映射:Excel 中文 → 数据字段
// 「赛季」是历史叫法,页面 UI 已统一改称「届次」,但两个别名都必须保留:
//   '届次' — 本站导出的 CSV 表头(exportCSV),不认会导致自己导出的文件回不进来
//   '赛季' — 用户手上存量的旧 Excel / 旧导出文件
const FIELDS_MAP = {
    '届次': 'season',
    '赛季': 'season',
    '球员': 'player',
    '球员名': 'player',
    '使用球员': 'player',
    '球员卡': 'player',
    '出场数': 'app',
    '计数项:出场数': 'app',
    '出场': 'app',
    '场次': 'app',
    '得分': 'score',
    '求和项:得分': 'score',
    '总得分': 'score',
    '篮板': 'reb',
    '求和项:篮板': 'reb',
    '总篮板': 'reb',
    '助攻': 'ast',
    '求和项:助攻': 'ast',
    '总助攻': 'ast',
    '抢断': 'stl',
    '求和项:抢断': 'stl',
    '总抢断': 'stl',
    '盖帽': 'blk',
    '求和项:盖帽': 'blk',
    '总盖帽': 'blk',
    '失误': 'tov',
    '求和项:失误': 'tov',
    '总失误': 'tov',
    '贡献值': 'contribution',
    '求和项:贡献值': 'contribution',
    '影响力': 'contribution',
    '总出手': 'fga',
    '求和项:总出手': 'fga',
    '出手数': 'fga',
    '总出手数': 'fga',
    '总命中数': 'fgm',
    '求和项:总命中数': 'fgm',
    '命中数': 'fgm',
    '总命中': 'fgm',
    '两分出手数': 'fg2a',
    '求和项:两分出手数': 'fg2a',
    '两分出手': 'fg2a',
    '两分命中数': 'fg2m',
    '求和项:两分命中数': 'fg2m',
    '两分命中': 'fg2m',
    '三分出手数': 'fg3a',
    '求和项:三分出手数': 'fg3a',
    '三分出手': 'fg3a',
    '三分命中数': 'fg3m',
    '求和项:三分命中数': 'fg3m',
    '三分命中': 'fg3m',
    '总命中率': 'fgpct',
    '命中率': 'fgpct',
    '两分命中率': 'fg2pct',
    '两分率': 'fg2pct',
    '三分命中率': 'fg3pct',
    '三分率': 'fg3pct',
    // 本站导出 CSV 的命中率列带「%」后缀。不补这三个精确键的话,它们会走模糊匹配,
    // 被「两分命中/三分命中」截胡成 fg2m/fg3m(实锤:导出250分回导后 score=13.9、fg2m=50)。
    '总命中率%': 'fgpct',
    '两分命中率%': 'fg2pct',
    '三分命中率%': 'fg3pct'
};

// 导入时必须忽略的派生/展示列(与 FIELDS_MAP 分开维护,因为映射表用真值判断,
// 没法用 null 表达「主动忽略」)。这些都是由原始计数推导出来的展示值:
//   '赛事'      — 由 season 经 seriesNameOf() 推导
//   '场均得分/板/助' — score/app 等派生值,若参与模糊匹配会命中「得分」反向覆盖原始 score
const IMPORT_IGNORE = new Set(['赛事', '场均得分', '场均板', '场均助']);

let allData = []; // 当前视图使用的合集
let SLUGS = null; // 拼音 slug 查找表 {byName, bySlug},rebuildAllData 时重建
let manifest = null; // 全局清单
const seasonCache = {}; // 内存缓存:{ L05: [...] }
let importedRows = [];
let importedSeasonId = ''; // 记录导入时用户填的赛季 id
let detailMode = 'total'; // total | avg
let detailGroup = true; // 明细表是否按届分组(全部届次下按届数统计)

// ============ 数据加载(基于 <script> 全局变量) ============
// 与 fetch 相比,script 加载在 file:// 双击打开时也能工作,同时线上部署也无差异

function loadManifest() {
    // manifest.js 通过 head 里的 <script> 已经同步加载
    if (window.__MANIFEST__ && window.__MANIFEST__.seasons) {
        manifest = window.__MANIFEST__;
        return Promise.resolve(manifest);
    }
    return Promise.reject(new Error('manifest.js 未正确加载,请检查 data/manifest.js 是否存在'));
}

// 动态注入 <script> 加载单赛季 JS(file:// 也生效)
function loadSeason(seasonId) {
    if (seasonCache[seasonId]) return Promise.resolve(seasonCache[seasonId]);
    // 已有全局变量(比如通过其他方式先加载了)
    if (window.__SEASONS__ && window.__SEASONS__[seasonId]) {
        seasonCache[seasonId] = window.__SEASONS__[seasonId];
        return Promise.resolve(seasonCache[seasonId]);
    }
    const entry = manifest && manifest.seasons.find(s => s.id === seasonId);
    if (!entry) return Promise.resolve([]);
    return new Promise((resolve) => {
        const script = document.createElement('script');
        // 支持 manifest 里同时兼容 .json / .js 文件名
        const file = entry.file.replace(/\.json$/i, '.js');
        script.src = `${DATA_DIR}/${file}`;
        script.async = false;
        script.onload = () => {
            if (window.__SEASONS__ && window.__SEASONS__[seasonId]) {
                seasonCache[seasonId] = window.__SEASONS__[seasonId];
            } else {
                console.warn(`${file} 加载后未找到 window.__SEASONS__.${seasonId}`);
            }
            resolve(seasonCache[seasonId] || []);
        };
        script.onerror = () => {
            console.warn(`加载 ${file} 失败`);
            resolve(seasonCache[seasonId] || []);
        };
        document.head.appendChild(script);
    });
}

// 全量预加载所有赛季(并行,文件都很小)。返回已加载的赛季 id 列表。
// 必须全量:页面「场均维度榜单」默认门槛 = 6 届,只预加载最近几届会让这些榜单全空。
// 下个赛季加到几百届时再考虑按赛季分段加载。
async function ensureAllLoaded() {
    if (!manifest) await loadManifest();
    const ids = manifest.seasons.map(s => s.id);
    await Promise.all(ids.map(id => loadSeason(id)));
    return ids;
}

async function loadSpecificSeason(seasonId) {
    if (!manifest) await loadManifest();
    return loadSeason(seasonId);
}

// 拼装 allData = 已加载赛季合集 + localStorage 临时导入(按 season|player 主键去重,后者覆盖前者)
function rebuildAllData() {
    const seasonsData = Object.values(seasonCache).flat();
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    const merged = new Map();
    const put = r => {
        if (r && r.season != null && r.player) merged.set(`${r.season}|${r.player}`, r);
    };
    seasonsData.forEach(put);
    stored.forEach(put); // localStorage 里的覆盖已加载赛季里的同 key 记录
    allData = [...merged.values()];
    // 拼音查找表随数据重建(名册 = 数据里出现过的球员名)。player_core.js 没加载
    // 成功时留 null,下游 slugOf/resolvePlayerParam 会自动回落中文名,链接不会坏。
    SLUGS = window.QPlayerCore ?
        window.QPlayerCore.playerSlugMaps(
            [...new Set(allData.map(r => r.player).filter(Boolean))].map(name => ({
                name
            }))) :
        null;
    return allData;
}

// ---------- 分享链接的拼音参数(2026-12-04,与 player.html 同一口径) ----------
// 微信不把 ?p=%E9%9B%B7... 识别成可点链接,所以 ?p= 用拼音(leipixie)。
// 转不了(表外字/撞车)→ 回落中文名,数据永不丢;player_core.js 缺失时同样回落。
function playerLinkParam(name) {
    const C = window.QPlayerCore;
    return C ? C.slugOf(name, SLUGS) : name;
}
// 本函数返回的是「链接参数值」(拼音或中文名),仅用于写 URL / 比对当前 URL。
// 不要拿它去 allData 里查数据 —— 拼音命中时它不等于球员名,那种场景用
// playerOfParam(先把参数解析回球员名)。
function playerOfParam(value) {
    const C = window.QPlayerCore;
    if (C && SLUGS) {
        const hit = C.resolvePlayerParam(value, SLUGS);
        if (hit) return hit;
    }
    // 核心脚本/查找表缺席:中文名照旧可用;纯拼音参数(ASCII 且名册无此人)
    // 明确返回 null,让调用方报「链接已过期」,而不是弹一个空画像。
    return allData.some(r => r.player === value) ? value : null;
}

function saveImported(rows) {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    stored.push(...rows);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    rebuildAllData();
}

function clearLocalData() {
    showConfirm('确定清空所有本地临时导入的数据?(仓库 data/*.json 的正式数据不受影响)', () => {
        localStorage.removeItem(STORAGE_KEY);
        rebuildAllData();
        Q.refreshAll();
        showToast('🗑 已清空本地临时数据', 'info');
    });
}

function showToast(msg, type = 'success', duration = 3000) {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = msg;
    container.appendChild(toast);
    setTimeout(() => toast.classList.add('toast-show'), 10);
    setTimeout(() => {
        toast.classList.remove('toast-show');
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

function showConfirm(msg, onOk) {
    const overlay = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = '确认操作';
    document.getElementById('modalBody').innerHTML = `
<p style="font-size:15px;color:#b8b8c8;text-align:center;margin:20px 0">${msg}</p>
<div style="display:flex;gap:12px;justify-content:center">
  <button class="btn btn-import-confirm" onclick="showConfirm._onOk(); document.getElementById('modalOverlay').style.display='none'">✅ 确定</button>
  <button class="btn btn-import-cancel" onclick="document.getElementById('modalOverlay').style.display='none'">取消</button>
</div>`;
    showConfirm._onOk = onOk;
    overlay.style.display = 'flex';
}

// HTML 转义。必须同时覆盖引号:本函数被大量用在属性上下文里
// (data-player="…"、data-season="…"、title="…"),而球员名/届次 ID 都来自
// 用户导入的 Excel。原先用 div.textContent→innerHTML 只转义 & < >,
// 遇到含 " 的值会提前闭合属性、把后续内容变成新标签(实测 data-season 被突破)。
// 纯字符串实现也比 DOM 往返快(渲染 455 行时不再反复建节点)。
const _ESC_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
};

function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => _ESC_MAP[c]);
}

function showLoadingIndicator(msg = '加载中…') {
    const el = document.getElementById('loadingIndicator');
    document.getElementById('loadingText').textContent = msg;
    el.style.display = 'flex';
}

function hideLoadingIndicator() {
    document.getElementById('loadingIndicator').style.display = 'none';
}

// 命中率安全兜底:优先用 fgpct;为 null/#DIV/0! 时,用 fgm/fga 兜底
function safePct(pctVal, made, attempted) {
    const p = parseFloat(pctVal);
    if (isFinite(p) && p >= 0) return p;
    if (attempted > 0) return Math.round(made / attempted * 10000) / 100;
    return 0;
}

function computedFgPct(d) {
    return safePct(d.fgpct, d.fgm, d.fga);
}

function computedFg2Pct(d) {
    return safePct(d.fg2pct, d.fg2m, d.fg2a);
}

function computedFg3Pct(d) {
    return safePct(d.fg3pct, d.fg3m, d.fg3a);
}

// 场均计算
function avg(v, app) {
    return app > 0 ? Math.round(v / app * 100) / 100 : 0;
}
// 精确场均:筛选/排序判定必须用它。
// avg() 四舍五入到 2 位小数,做阈值判定仍会把未达标的人误纳
// (实测:皮鞋真实场均 7.9667 → 1 位小数得 8.0 → 在「场均≥8」处被错误纳入)。
// avg() 保留用于展示,判定一律走 avgExact()。
function avgExact(v, app) {
    return app > 0 ? v / app : 0;
}

// ==================== 统一数字展示格式化 ====================
// 所有「计算得到的派生值」(场均 / 命中率 / 占比 / 人均 / 环比)一律保留 2 位小数。
// 原始计数与累计和(整数)不走这里;阈值判定与排序始终用完整精度的
// avgExact()/computedFg*Pct(),fmt2 只在渲染的最后一步调用。
// NaN/Infinity/null 兜底成 0.00,避免弹窗/卡片渲染出 "NaN"。
function fmt2(v) {
    const n = Number(v);
    return (isFinite(n) ? n : 0).toFixed(2);
}

// ==================== CSV 转义 ====================
// RFC4180:字段含 逗号 / 双引号 / 换行 时用双引号包裹,内部双引号翻倍。
// 原来直接 join(',') 完全不转义:Excel 导入的数据只要球员名里有逗号,整列就错位。
function csvEscape(v) {
    const s = (v === null || v === undefined) ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function csvRow(values) {
    return values.map(csvEscape).join(',');
}

// 赛季时间序:以 manifest.seasons 的数组顺序为准,而非字符串大小。
// 原因:赛季 id 混用了 S29~S40 / L4 / L05 / Q9~Q12 三套编号,字符串序会把
// "S40" 判成最新(实际时间序是 …S40 < L4 < L05 < Q9 < Q10 < Q11 < Q12),
// 实测 73 名球员中 44 人(60%)的「最近赛季」因此判错,导致球员卡/纪录卡的
// 赛季徽章显示成早几届的比赛。
function seasonRank(sid) {
    const seasons = (manifest && manifest.seasons) ? manifest.seasons : null;
    if (!seasons) return 0;
    const i = seasons.findIndex(s => s.id === sid);
    return i >= 0 ? i : -1; // 清单外的(如本地临时导入)排最前,不误伤正式数据
}
// 取一组赛季 id 中时间上最晚的那个
function latestSeasonOf(sids) {
    let best = null,
        bestRank = -Infinity;
    sids.forEach(sid => {
        const r = seasonRank(sid);
        if (r > bestRank) {
            bestRank = r;
            best = sid;
        }
    });
    return best;
}

// ==================== 赛事系列(series):数据驱动,不再硬编码 ====================
// 系列的名称/配色来自 data/manifest.js 的 series 注册表(源头是 source-data.json)。
// ⚠️ 加新系列(如 K=扣篮大赛)零改代码:在真源里注册 name/tone 重跑生成器即可。
//   配色 class 只可能是 manifest 里声明过的 tone 白名单值,不含用户输入,可安全进 class。
//   若 manifest 缺 series(旧数据文件),SERIES_META() 兜底推断,页面照常可用。
const FALLBACK_TONES = ['gold', 'purple', 'fire', 'cyan', 'green', 'orange', 'red'];

function manifestSeries() {
    return (manifest && manifest.series) || {};
}
// 系列 key 列表:按该系列首个届次在时间序中的位置排,新系列自动排到后面
function seriesKeys() {
    const keys = Object.keys(manifestSeries());
    if (!keys.length) { // 兜底:从现有数据的 id 前缀归纳
        const seen = [];
        (manifest ? manifest.seasons : []).forEach(s => {
            const k = seriesKeyOf(s.id);
            if (k && seen.indexOf(k) < 0) seen.push(k);
        });
        return seen;
    }
    return keys.sort((a, b) => seriesFirstRank(a) - seriesFirstRank(b));
}

function seriesFirstRank(key) {
    const ss = (manifest && manifest.seasons) || [];
    const i = ss.findIndex(s => seriesKeyOf(s.id) === key);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}

function seriesMeta(key) {
    const m = manifestSeries();
    if (m[key]) return m[key];
    // 未注册系列的兜底:名称从首个赛季名剥编号,配色按下标轮换
    const first = ((manifest && manifest.seasons) || []).filter(s => seriesKeyOf(s.id) === key)[0];
    return {
        name: first ? seasonNameBody(first.id, first.name) || key : key,
        tone: FALLBACK_TONES[Math.max(0, seriesKeys().indexOf(key)) % FALLBACK_TONES.length]
    };
}

function seriesNameOf(sid) {
    const key = seriesKeyOf(sid);
    const m = manifestSeries()[key];
    if (m && m.name) return m.name;
    if (!key) return '';
    const first = ((manifest && manifest.seasons) || []).filter(s => seriesKeyOf(s.id) === key)[0];
    return first ? (seasonNameBody(key, first.name) || key) : '';
}

function seasonById(sid) {
    if (!manifest || !manifest.seasons) return null;
    return manifest.seasons.find(s => s.id === sid) || null;
}
// 赛季 id → 系列 key(取开头连续字母);清单外的临时导入赛季返回 ''
function seriesKeyOf(sid) {
    const m = /^([A-Za-z]+)/.exec(sid || '');
    return m ? m[1].toUpperCase() : '';
}
// 届次徽章的系列配色 class:tone 来自 manifest 白名单,不含用户数据,直接进 class 安全
function badgeSeriesClass(sid) {
    const key = seriesKeyOf(sid);
    if (!key) return '';
    const tone = (manifestSeries()[key] || {}).tone;
    return tone ? ' sb-' + tone : '';
}
// 赛季显示名的「主体」= 去掉尾部编号后的部分。
// 「苍穹杯 S29」→「苍穹杯」、「联赛3V3 L4」→「联赛3V3」。
// 用于分组标题行:左侧已有 id 徽章,再带一遍编号会变成「S29 苍穹杯 S29」。
// 正则从左往右找最短能贴住结尾的「字母*数字+」,故「联赛3V3 L4」只剥掉 L4,
// 中间的 3V3 会保留。
function seasonNameBody(sid, name) {
    const raw = name || (seasonById(sid) || {}).name || '';
    if (!raw) return '';
    return raw.replace(/[A-Za-z]*\d+\s*$/, '').trim();
}

// ==================== 赛季(seasonYear)模型(跨赛季扩样本) ====================
// 时间容器 = **跨自然年的赛季**,不是自然年。老板口径:2025-2026 赛季包含当前已录入
// 的全部 18 届,下一批数据属于 2026-2027 赛季。
// 语义分层:赛季(2025-2026) ⊃ 赛事系列(series) ⊃ 届次(season)。三者都是筛选维度,可叠加。
// ⚠️ UI 只有两个控件:「赛季」= f.year,「届次 / 系列」= f.season。**系列不是独立字段**,
//   它的载体是 f.season 的 "series:X" 形式(见 populateSeasons / applyFilters)。
//   f.series 只作为显式入参存在(scopeInfo 派生后传下去),不要往 this.filters 上写这个键。
//   组合示例:f.year='2025-2026' + f.season='series:S' → 该赛季的苍穹杯全部届次
//             f.season='S29'                          → 精确到单届(与赛季互斥,单届自带赛季)
// 「本赛季」口径 = **当前生效范围内的全部届次**,不是整个数据集。因此加第二个赛季时,
// 「本赛季纪录」「本赛季出场」自动按所选赛季统计,不会把两个赛季的量混在一起比阈值。
//
// 字段名沿用内部短名 year / filters.year,只是**值从自然年数字变成赛季标签字符串**,
// 以免改动牵动所有调用点;manifest 侧真源字段叫 seasonYear(见 tools/build_data.py)。
//
// manifest.seasonYears / manifest.latestSeasonYear 由 tools/build_data.py 生成。
// 向后兼容:旧格式(无 seasonYears)时 yearsList() 从届次的 seasonYear 归纳;
//   再旧一层(只有 year 数字)也能读;全缺则视为「单赛季样本」,UI 隐藏切换,页面行为不变。
function seasonLabelOf(s) {
    if (!s) return '';
    if (typeof s.seasonYear === 'string' && s.seasonYear) return s.seasonYear;
    if (typeof s.year === 'number') return String(s.year - 1) + '-' + String(s.year);
    if (typeof s.year === 'string' && s.year) return s.year;
    return '';
}

function yearsList() {
    if (!manifest) return [];
    if (Array.isArray(manifest.seasonYears) && manifest.seasonYears.length) {
        return manifest.seasonYears.slice().sort();
    }
    if (Array.isArray(manifest.years) && manifest.years.length) { // 旧生成物兜底
        return manifest.years.map(y => String(y - 1) + '-' + String(y)).sort();
    }
    const set = {};
    (manifest.seasons || []).forEach(s => {
        const l = seasonLabelOf(s);
        if (l) set[l] = 1;
    });
    return Object.keys(set).sort();
}

function latestYear() {
    const ys = yearsList();
    return ys.length ? ys[ys.length - 1] : '';
}
// 是否值得显示赛季切换:只有真的存在 ≥2 个赛季才显示,单赛季样本保持界面干净
function hasMultipleYears() {
    return yearsList().length >= 2;
}
// 取当前筛选状态:优先显式传入,其次 App 实例(Q 在 line ~1010 才定义,
// 本区函数都在 init 之后的渲染期才执行,引用 Q 安全;Q 未就绪时兜底 null)
function currentFilters(f) {
    if (f) return f;
    try {
        return (typeof Q !== 'undefined' && Q && Q.filters) || null;
    } catch (e) {
        return null;
    }
}
// 当前生效范围(赛季 ∩ 系列 ∪ 单届)的届次数 —— preset 阈值缩放的分母
function scopedSeasonIds(f) {
    const fs = currentFilters(f);
    if (!fs || !manifest || !manifest.seasons) return [];
    const season = fs.season || '';
    const series = fs.series || '';
    const year = fs.year || '';
    return manifest.seasons.filter(s => {
        if (season) return s.id === season; // 单届:范围就是它自己
        if (series && seriesKeyOf(s.id) !== series) return false;
        if (year && seasonLabelOf(s) !== year) return false;
        return true;
    }).map(s => s.id);
}
// 当前筛选「范围」的届次集合 + 派生信息。系列约束藏在 f.season 的 series:X 里,
// 必须先派生成 series 再清空 season —— 直接写 Object.assign(f,{season:''}) 会把
// 系列约束一起丢掉(这正是横幅曾显示「 赛季 · 18 届」的根因)。
function scopeInfo(f) {
    const fs = currentFilters(f) || {};
    const season = fs.season || '';
    const key = season.startsWith('series:') ? season.slice(7).toUpperCase() : (fs.series || '');
    const ids = key ? scopedSeasonIds(Object.assign({}, fs, {
            season: '',
            series: key
        })) :
        scopedSeasonIds(fs);
    return {
        ids: ids,
        n: ids.length,
        seriesKey: key,
        year: fs.year || '',
        single: !!season && !key
    };
}
// 横幅按钮文案 = 它真正做的事:带了赛季筛选才需要「切回全数据集」,
// 只筛系列/单届时赛季本就是全量,说「全数据集」会让人误以为能看跨季纪录
function scopeBtnTxt(f) {
    return scopeInfo(f).year ? '切换到全数据集纪录' : '清除范围筛选';
}
// 数据集口径名。只有一个赛季时,「全数据集」和「2025-2026 赛季」是同一批数据的两个
// 名字,说「全数据集」会让人以为还能往更早翻 —— 显式标赛季名更诚实。等第二个赛季录入,
// yearsList().length 变 2 自动回落「全数据集」,不必回来改代码。
// 返回**未转义**原文:两个调用点的转义时机不同(提示自行 esc,横幅整段再 esc)。
function datasetScopeLabel() {
    const ys = yearsList();
    return ys.length === 1 ? ys[0] + ' 赛季' : '全数据集';
}

function seasonTotal() {
    // 不传参 = 走 currentFilters() 兜底(下面 scopedSeasonIds 内部同款逻辑)
    const ids = scopedSeasonIds();
    return ids.length || ((manifest && manifest.seasons) || []).length || 1;
}
// 单届模式:总量型阈值(出场/三分/届数)按 N=1 缩放会退化到极小值而恒为真,
// 所以这类 preset 在单届下直接禁用(按钮置灰),而不是给一个骗人的阈值。
function presetsDisabledInSingle() {
    const fs = currentFilters();
    return !!(fs && fs.season);
}

// 按球员聚合(合并多届数据),用于场均榜单/场均纪录
// 返回每个球员一条聚合数据 + 参赛届数 seasonCount
function aggregatePlayers(data) {
    const map = {};
    data.forEach(d => {
        if (!map[d.player]) {
            map[d.player] = {
                player: d.player,
                seasons: new Set(),
                score: 0,
                reb: 0,
                ast: 0,
                stl: 0,
                blk: 0,
                tov: 0,
                contribution: 0,
                fga: 0,
                fgm: 0,
                fg2a: 0,
                fg2m: 0,
                fg3a: 0,
                fg3m: 0,
                app: 0
            };
        }
        const p = map[d.player];
        p.seasons.add(d.season);
        ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution', 'fga', 'fgm', 'fg2a', 'fg2m', 'fg3a', 'fg3m', 'app']
        .forEach(k => p[k] += (d[k] || 0));
    });
    return Object.values(map).map(p => ({
        ...p,
        seasonCount: p.seasons.size,
        latestSeason: latestSeasonOf(p.seasons)
    }));
}
// 达到届数门槛的球员池
function playerPoolByMinSeasons(data, minS) {
    return aggregatePlayers(data).filter(p => p.seasonCount >= minS);
}

// 设置持久化
function loadSettings() {
    try {
        const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
        if (s.minSeasons && Number.isFinite(+s.minSeasons)) minSeasons = +s.minSeasons;
    } catch {}
}

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({
            minSeasons
        }));
    } catch {}
}

// ==================== 主查询引擎 ====================
// 球员卡片分批渲染的批大小(与明细表分页解耦,卡片较重,取更小批)
const PLAYER_BATCH = 24;
// execCommand 复制兜底:非安全上下文(如 http://127.0.0.1)clipboard API 不可用
function fallbackCopy(text) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (e) {
        return false;
    }
}

const Q = {
        view: 'overview',
        filters: {
            year: '',
            season: '',
            appMin: '',
            appMax: '',
            avgMin: '',
            avgMax: '',
            fgpctMin: '',
            keyword: '',
            players: new Set(),
            preset: 'all'
        },
        sort: {
            col: 'score',
            asc: false
        },
        filtered: [],
        page: 1,
        pageSize: 50,
        _playersShown: PLAYER_BATCH,

        async init() {
            loadSettings();
            this.syncThresholdUI();
            showLoadingIndicator('加载届次清单...');
            try {
                await loadManifest();
                const total = manifest.seasons.length;
                showLoadingIndicator(`加载全部 ${total} 届数据...`);
                await ensureAllLoaded();
            } catch (e) {
                showToast('❌ 数据加载失败:' + e.message, 'error', 5000);
            }
            hideLoadingIndicator();
            rebuildAllData();
            this.renderShortcuts();
            this.renderSeasonYearOptions(); // 必须先于 populateSeasons:它决定 filters.year 默认落点
            this.populateSeasons();
            this.populatePlayers();
            this.applyFilters();
            this.bindEvents();
            this.switchView('overview');
            this.applyDeepLink(); // 深链 ?p=&s= 自动打开球员画像
        },

        syncThresholdUI() {
            const input = document.getElementById('minSeasonsInput');
            if (input) input.value = minSeasons;
            const h1 = document.getElementById('hintMinSeasons');
            if (h1) h1.textContent = minSeasons;
            const h2 = document.getElementById('hintMinSeasons2');
            if (h2) h2.textContent = minSeasons;
        },
        setThreshold(next) {
            const v = Math.max(1, Math.min(50, parseInt(next) || DEFAULT_MIN_SEASONS));
            if (v === minSeasons) return;
            minSeasons = v;
            saveSettings();
            this.syncThresholdUI();
            // 触发相关视图重绘(无需重新筛选)
            if (this.view === 'overview') this.renderOverview();
            if (this.view === 'records') this.renderRecords();
        },

        refreshAll() {
            this.renderSeasonYearOptions();
            this.populateSeasons();
            this.populatePlayers();
            this.applyFilters();
        },

        // 赛季下拉:只在数据存在 ≥2 个赛季时出现;切换赛季 = 重定"本赛季"口径的范围
        renderSeasonYearOptions() {
            const wrap = document.getElementById('yearWrap');
            const sel = document.getElementById('filterYear');
            if (!wrap || !sel) return;
            const ys = yearsList();
            if (ys.length < 2) { // 单赛季样本:隐藏控件,行为与往年完全一致
                wrap.style.display = 'none';
                this.filters.year = '';
                this._seasonInit = false;
                sel.innerHTML = '<option value="">全部赛季</option>';
                return;
            }
            wrap.style.display = '';
            // 之后重绘尊重用户选择,包括主动选「全部赛季」('')。
            // 首次进入:最新赛季满 ≥2 届才值得作为默认口径 —— 新赛季刚开局只有 1 届时,
            // 若默认落在它上面,全站 KPI/纪录会从"整个数据集"塌缩成孤零零一届,极易被误读为
            // 数据丢了;此时默认退回全数据集,等该赛季积累到 2 届再自动接管。
            const first = !this._seasonInit;
            this._seasonInit = true;
            const countOf = y => ((manifest && manifest.seasons) || [])
                .filter(s => seasonLabelOf(s) === y).length;
            let want;
            if (first) {
                const ly = latestYear();
                want = countOf(ly) >= 2 ? ly : '';
            } else {
                want = this.filters.year || '';
                if (want !== '' && !ys.some(y => y === want)) want = latestYear();
            }
            // 选项文案 = 赛季标签 + 该赛季届数,让管理者一眼看出这一季办了几届
            sel.innerHTML = '<option value="">全部赛季</option>' + ys.slice().reverse()
                .map(y => `<option value="${esc(y)}">${esc(y)} 赛季（${countOf(y)} 届）</option>`).join('');
            sel.value = want;
            this.filters.year = want;
        },

        populateSeasons() {
            const sel = document.getElementById('filterSeason');
            const prev = this.filters.season; // 重绘后恢复选中项
            // 赛季过滤:选了具体赛季时下拉只列该赛季的届次(系列 + 单届),
            // 明年数据翻一倍,下拉仍是"一季一屏",不会长到没法用
            const year = this.filters.year || '';
            const seasons = ((manifest && manifest.seasons) ? manifest.seasons : [])
                .filter(s => !year || seasonLabelOf(s) === year);
            const opts = ['<option value="">全部届次</option>'];

            // 系列顺序:用 seriesKeys()(时间序),不再 Object.keys(遍历顺序依赖插入次序)
            const keys = seriesKeys().filter(k => seasons.some(s => seriesKeyOf(s.id) === k));
            const countOf = k => seasons.filter(s => seriesKeyOf(s.id) === k).length;
            if (keys.length > 1) { // 只有一个系列时分组无意义,不显示
                opts.push('<optgroup label="按赛事系列">');
                keys.forEach(k => {
                    opts.push(`<option value="series:${esc(k)}">🎪 ${esc(seriesMeta(k).name)}（${countOf(k)} 届）</option>`);
                });
                opts.push('</optgroup>');
            }

            // ② 单届,按系列归类到 optgroup(未加载的标注出来)
            keys.forEach(k => {
                opts.push(`<optgroup label="${esc(seriesMeta(k).name)}">`);
                seasons.filter(s => seriesKeyOf(s.id) === k).forEach(s => {
                    const loaded = !!seasonCache[s.id];
                    const tag = loaded ? '' : ' (未加载)';
                    opts.push(`<option value="${esc(s.id)}">🏆 ${esc(s.id)} · ${esc(s.name || '')}${tag}</option>`);
                });
                opts.push('</optgroup>');
            });
            // 清单外/无法归类的赛季(理论上没有,兜底)
            const orphan = seasons.filter(s => !seriesKeyOf(s.id));
            if (orphan.length) {
                opts.push('<optgroup label="其他">');
                orphan.forEach(s => opts.push(`<option value="${esc(s.id)}">🏆 ${esc(s.id)} · ${esc(s.name || '')}</option>`));
                opts.push('</optgroup>');
            }

            sel.innerHTML = opts.join('');
            // 年份切换后旧选中项可能已不在列表中:找不到则回落到"全部届次"
            sel.value = prev && [...sel.options].some(o => o.value === prev) ? prev : '';
            if (!prev || sel.value !== prev) this.filters.season = sel.value;
        },

        populatePlayers() {
            const box = document.getElementById('playerChipList');
            // 按"参赛届数"聚合球员(去重),chip 显示球员名 + 届数徽章
            const agg = {};
            allData.forEach(d => {
                if (!agg[d.player]) agg[d.player] = {
                    player: d.player,
                    seasons: new Set()
                };
                agg[d.player].seasons.add(d.season);
            });
            const players = Object.values(agg).map(p => ({
                player: p.player,
                seasonCount: p.seasons.size
            }));
            // 按参赛届数降序 + 名字升序
            players.sort((a, b) => b.seasonCount - a.seasonCount || a.player.localeCompare(b.player, 'zh'));

            const kw = (document.getElementById('fpSearch') && document.getElementById('fpSearch').value.trim().toLowerCase()) || '';
            const visible = kw ? players.filter(p => p.player.toLowerCase().includes(kw)) : players;
            const empty = document.getElementById('fpEmpty');
            if (empty) empty.style.display = visible.length === 0 ? 'block' : 'none';

            box.innerHTML = visible.map(p => {
                const on = this.filters.players.has(p.player);
                return `<button class="player-chip ${on ? 'active' : ''}" data-player="${esc(p.player)}" type="button">
            ${on ? '<span class="pc-check">✓</span>' : ''}
            <span class="pc-name">${esc(p.player)}</span>
            <span class="pc-badge" title="参赛届数">${p.seasonCount}</span>
        </button>`;
            }).join('');

            this.renderSelectedChips();
        },

        renderSelectedChips() {
            const box = document.getElementById('fpSelected');
            const hint = document.getElementById('fpHint');
            if (!box) return;
            const list = [...this.filters.players];
            if (list.length === 0) {
                if (hint) hint.style.display = 'inline';
                box.innerHTML = '<span class="fp-hint" id="fpHint">未选择,默认展示全部</span>';
                return;
            }
            if (hint) hint.style.display = 'none';
            box.innerHTML = list.map(p => `<span class="fp-selected-chip" data-player="${esc(p)}"><span>${esc(p)}</span><span class="fp-x" title="移除">✕</span></span>`).join('');
        },

        togglePlayerPanel(forceOpen) {
            const panel = document.getElementById('fpPanel');
            const icon = document.getElementById('fpToggleIcon');
            const text = document.getElementById('fpToggleText');
            const isOpen = panel.style.display !== 'none';
            const next = forceOpen === true ? true : forceOpen === false ? false : !isOpen;
            panel.style.display = next ? 'block' : 'none';
            if (icon) icon.textContent = next ? '▾' : '▸';
            if (text) text.textContent = next ? '收起' : '展开选择';
            if (next) {
                const s = document.getElementById('fpSearch');
                if (s) setTimeout(() => s.focus(), 60);
            }
        },

        // ===== 快捷筛选按钮:从 PRESET_SPEC 配置表渲染 =====
        // 本赛季口径 preset 带「本赛季」角标,单届口径带「单届」角标,一眼看出判定口径。
        renderShortcuts() {
            const box = document.getElementById('shortcutChips');
            if (!box) return;
            const cur = this.filters.preset;
            box.innerHTML = resolvePresets().list.map(p => {
                const badge = p.scope === 'career' ? '<i class="chip-scope" title="按球员本赛季累计判定">本赛季</i>' :
                    p.scope === 'season' ? '<i class="chip-scope chip-scope-s" title="按单届记录判定">单届</i>' :
                    '';
                return `<button class="chip-shortcut ${p.id === cur ? 'active' : ''}" data-preset="${esc(p.id)}" type="button">${badge}${esc(p.label)}</button>`;
            }).join('');
        },

        applyFilters() {
            const f = this.filters;
            let data = [...allData];

            // 先按赛季收敛数据(选了具体赛季时,「本赛季」口径 = 该赛季内的全部届次;
            // 单赛季样本时 f.year 恒为 '',本段跳过,行为与往年完全一致)
            if (f.year) {
                const inYear = new Set(scopedSeasonIds(Object.assign({}, f, {
                    season: ''
                })));
                data = data.filter(d => inYear.has(d.season));
            }

            // 再按届次/系列收敛(单届模式下聚合值 == 单届值,语义自然退化一致)
            // series:S / series:L / series:Q 是「赛事系列」分组筛选,匹配赛季 id 前缀
            if (f.season) {
                if (f.season.startsWith('series:')) {
                    const prefix = f.season.slice(7);
                    data = data.filter(d => (d.season || '').startsWith(prefix));
                } else {
                    data = data.filter(d => d.season === f.season);
                }
            }

            const preset = resolvePresets().byId[f.preset] || null;

            // 单届级 preset:直接作用在记录行上(语义="某一届打出过该表现")
            if (preset && preset.scope === 'season') data = data.filter(d => preset.test(d));

            // 球员级条件(本赛季口径快捷预设 / 出场数 / 场均 / 命中率)统一基于「跨届聚合值」判定,
            // 再反选出这些球员名下的记录。避免用单届值去比累计阈值导致恒为空。
            const needAgg = (preset && preset.scope === 'career') ||
                f.appMin !== '' || f.appMax !== '' ||
                f.avgMin !== '' || f.avgMax !== '' || f.fgpctMin !== '';
            if (needAgg) {
                const qualified = aggregatePlayers(data).filter(p => {
                    if (preset && preset.scope === 'career' && !preset.test(p)) return false;
                    if (f.appMin !== '' && (p.app || 0) < +f.appMin) return false;
                    if (f.appMax !== '' && (p.app || 0) > +f.appMax) return false;
                    if (f.avgMin !== '' && avgExact(p.score, p.app) < +f.avgMin) return false;
                    if (f.avgMax !== '' && avgExact(p.score, p.app) > +f.avgMax) return false;
                    if (f.fgpctMin !== '' && computedFgPct(p) < +f.fgpctMin) return false;
                    return true;
                });
                const names = new Set(qualified.map(p => p.player));
                data = data.filter(d => names.has(d.player));
            }

            if (f.players.size > 0) data = data.filter(d => f.players.has(d.player));
            if (f.keyword) {
                const kw = f.keyword.toLowerCase();
                // 搜索范围:球员名 + 赛季 id + 赛季显示名 + 赛事系列名
                // (原来只匹配 id,搜「苍穹杯」「全明星赛」这类赛事名恒为空)
                const seasonText = sid => {
                    const s = seasonById(sid);
                    return (s && s.name ? s.name + ' ' : '') + seriesNameOf(sid);
                };
                data = data.filter(d =>
                    (d.player || '').toLowerCase().includes(kw) ||
                    (d.season || '').toLowerCase().includes(kw) ||
                    seasonText(d.season).toLowerCase().includes(kw));
            }
            if (this.sort.col) {
                const col = this.sort.col,
                    asc = this.sort.asc;
                data.sort((a, b) => {
                    let va = a[col],
                        vb = b[col];
                    // 特殊列
                    if (col === 'avgScore') {
                        va = avgExact(a.score, a.app);
                        vb = avgExact(b.score, b.app);
                    }
                    if (col === 'avgReb') {
                        va = avgExact(a.reb, a.app);
                        vb = avgExact(b.reb, b.app);
                    }
                    if (col === 'avgAst') {
                        va = avgExact(a.ast, a.app);
                        vb = avgExact(b.ast, b.app);
                    }
                    // 场均贡献:排序键用完整精度 avgExact,与展示(fmt2(avg(...)))解耦
                    if (col === 'avgContri') {
                        va = avgExact(a.contribution, a.app);
                        vb = avgExact(b.contribution, b.app);
                    }
                    if (col === 'fgpct') {
                        va = computedFgPct(a);
                        vb = computedFgPct(b);
                    }
                    if (col === 'fg2pct') {
                        va = computedFg2Pct(a);
                        vb = computedFg2Pct(b);
                    }
                    if (col === 'fg3pct') {
                        va = computedFg3Pct(a);
                        vb = computedFg3Pct(b);
                    }
                    if (col === 'season') {
                        va = seasonRank(a.season);
                        vb = seasonRank(b.season);
                        if (typeof va === 'number' && typeof vb === 'number') return asc ? va - vb : vb - va;
                    }
                    if (typeof va === 'number' && typeof vb === 'number') return asc ? va - vb : vb - va;
                    return asc ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
                });
            }
            this.filtered = data;
            this.page = 1;
            this.renderKpi();
            this.syncFilterHint();
            this.renderFilterWarnings();
            this.renderActiveFilters();
            this.updateResultBar();
            this.renderCurrentView();
        },

        renderCurrentView() {
            switch (this.view) {
                case 'overview':
                    this.renderOverview();
                    break;
                case 'detail':
                    this.renderTable();
                    break;
                case 'players':
                    this.renderPlayers();
                    break;
                case 'records':
                    this.renderRecords();
                    break;
            }
        },

        // ===== KPI(管理者运营视角) =====
        // 口径:每届一条参赛记录(一人一届一行),故「参赛记录条数」== 「参赛人次」,
        // 与去重后的「球员池」是两个不同的量,不能混用。
        // 单届参赛/单届场次都以「届」为分母 —— 管理者关心的是每届办得多大规模,
        // 而不是把本赛季数字摊到每人次上(那个数没有运营含义)。
        renderKpi() {
            const data = this.filtered;
            const seasonSet = new Set(data.map(d => d.season));
            const seasonCount = seasonSet.size;
            const playerSet = new Set(data.map(d => d.player));
            const playerCount = playerSet.size;

            const rows = data.length; // 数据条数 = 参赛人次
            const totalApp = data.reduce((s, d) => s + (d.app || 0), 0); // 累计场次

            // 全勤:在当前筛选范围内,打满了该范围全部届次的球员数
            const perPlayer = {};
            data.forEach(d => {
                (perPlayer[d.player] = perPlayer[d.player] || new Set()).add(d.season);
            });
            const fullAttend = Object.keys(perPlayer)
                .filter(p => perPlayer[p].size === seasonCount && seasonCount > 0).length;

            const set = (id, v) => {
                const el = document.getElementById(id);
                if (el) el.textContent = v;
            };
            set('kpiSeasons', seasonCount.toLocaleString());
            set('kpiRows', rows.toLocaleString());
            set('kpiPlayers', playerCount.toLocaleString());
            set('kpiApps', totalApp.toLocaleString());
            set('kpiAvgPlayers', fmt2(seasonCount ? rows / seasonCount : 0));
            set('kpiAvgApps', fmt2(seasonCount ? totalApp / seasonCount : 0));
            set('kpiAvgSeasons', fmt2(playerCount ? rows / playerCount : 0));
            set('kpiFullAttend', fullAttend.toLocaleString());
            // 全勤的定义随范围变化:单届时人人都是「全勤」,必须写清分母,否则数字看着像 bug
            const hint = document.getElementById('kpiFullAttendHint');
            if (hint) {
                hint.textContent = seasonCount === 1 ?
                    '仅 1 届(人人全勤)' :
                    `打满 ${seasonCount} 届 · 占 ${fmt2(playerCount ? fullAttend/playerCount*100 : 0)}%`;
            }
        },

        // ===== 阈值口径提示 =====
        // 说明当前筛选下阈值作用在什么粒度上,避免用户拿「本赛季累计阈值」去读「单届数字」。
        // 注意:单届级 preset(单届得分≥100 / 单届三分≥10)即使选了单赛季也仍是单届口径,
        // 而本赛季口径 preset 选中单届时会退化成该届值 —— 两者要分别讲清。
        syncFilterHint() {
            const el = document.getElementById('filterHint');
            if (!el) return;
            const f = this.filters;
            const preset = resolvePresets().byId[f.preset];
            const parts = [];

            const year = f.year || '';
            const yearTxt = year ? `${esc(year)} 赛季` : esc(datasetScopeLabel());
            if (f.season.startsWith('series:')) {
                const key = f.season.slice(7);
                // 届数只在当前范围内统计(赛季 ∩ 系列):否则明年加完数据会显示跨季总数,
                // 和表格里的数字对不上
                const n = scopeInfo(f).n;
                parts.push(`范围：<b>${esc(seriesMeta(key).name)}</b> 系列 · ${yearTxt} ${n} 届`);
            } else if (f.season) {
                const s = seasonById(f.season);
                parts.push(`范围：<b>${esc(s && s.name ? s.name : f.season)}</b> 单届`);
            } else {
                const n = scopeInfo(f).n;
                parts.push(`范围：<b>${yearTxt}</b> 全部 ${n} 届`);
            }

            if (preset && preset.scope === 'season') {
                parts.push(`快捷「${esc(preset.label)}」按<b>单届记录</b>判定，同一球员可能命中多届`);
            } else {
                parts.push(f.season ?
                    '出场数 / 场均 / 命中率与本赛季口径快捷筛选均按<b>当前范围内的球员汇总</b>判定' :
                    '出场数 / 场均 / 命中率与本赛季口径快捷筛选均按<b>球员本赛季累计</b>判定');
            }
            el.innerHTML = parts.join(' · ');
        },

        // ===== 筛选条件自检:区间倒置等必然空结果的组合 =====
        // 原来出场最小填 100、最大填 10 → 结果恒空,用户以为"没数据"。
        renderFilterWarnings() {
            const el = document.getElementById('filterWarn');
            if (!el) return;
            const f = this.filters;
            const warns = [];
            if (f.appMin !== '' && f.appMax !== '' && +f.appMin > +f.appMax)
                warns.push(`出场数区间倒置（最小 ${f.appMin} &gt; 最大 ${f.appMax}）`);
            if (f.avgMin !== '' && f.avgMax !== '' && +f.avgMin > +f.avgMax)
                warns.push(`场均得分区间倒置（最小 ${f.avgMin} &gt; 最大 ${f.avgMax}）`);
            if (!warns.length && this.filtered.length === 0 && allData.length > 0)
                warns.push('当前筛选组合无匹配结果，可点「全部清除」重置');

            if (!warns.length) {
                el.style.display = 'none';
                el.innerHTML = '';
                return;
            }
            el.style.display = 'inline-flex';
            el.innerHTML = warns.map(w => `<span class="fw-item">⚠️ ${w}</span>`).join('');
        },

        // ===== 已选筛选 chip =====
        renderActiveFilters() {
            const f = this.filters;
            const chips = [];
            // 赛季 chip:仅在有多个赛季可选、且用户主动选了赛季时才出现(单赛季样本恒不显示)
            if (f.year && hasMultipleYears()) chips.push({
                k: 'year',
                v: '赛季: ' + f.year
            });
            if (f.season) {
                const label = f.season.startsWith('series:') ?
                    '系列: ' + seriesMeta(f.season.slice(7)).name :
                    (() => {
                        const s = seasonById(f.season);
                        return '届次: ' + (s && s.name ? s.name : f.season);
                    })();
                chips.push({
                    k: 'season',
                    v: label
                });
            }
            const preset = resolvePresets().byId[f.preset];
            if (preset && f.preset !== 'all') chips.push({
                k: 'preset',
                v: '快捷: ' + preset.label
            });
            if (f.appMin !== '') chips.push({
                k: 'appMin',
                v: '出场≥' + f.appMin
            });
            if (f.appMax !== '') chips.push({
                k: 'appMax',
                v: '出场≤' + f.appMax
            });
            if (f.avgMin !== '') chips.push({
                k: 'avgMin',
                v: '场均≥' + f.avgMin
            });
            if (f.avgMax !== '') chips.push({
                k: 'avgMax',
                v: '场均≤' + f.avgMax
            });
            if (f.fgpctMin !== '') chips.push({
                k: 'fgpctMin',
                v: '命中率≥' + f.fgpctMin + '%'
            });
            if (f.keyword) chips.push({
                k: 'keyword',
                v: '关键词: ' + f.keyword
            });
            f.players.forEach(p => chips.push({
                k: 'player:' + p,
                v: '球员: ' + p
            }));

            const box = document.getElementById('activeFilters');
            const list = document.getElementById('afList');
            if (chips.length === 0) {
                box.style.display = 'none';
                return;
            }
            box.style.display = 'flex';
            list.innerHTML = chips.map(c => `<button class="af-chip" data-key="${esc(c.k)}">${esc(c.v)} <span class="af-x">✕</span></button>`).join('');
        },

        removeFilter(key) {
            const f = this.filters;
            if (key.startsWith('player:')) {
                f.players.delete(key.slice(7));
                this.populatePlayers();
            } else if (key === 'appMin') {
                f.appMin = '';
                document.getElementById('filterAppMin').value = '';
            } else if (key === 'appMax') {
                f.appMax = '';
                document.getElementById('filterAppMax').value = '';
            } else if (key === 'avgMin') {
                f.avgMin = '';
                document.getElementById('filterAvgMin').value = '';
            } else if (key === 'avgMax') {
                f.avgMax = '';
                document.getElementById('filterAvgMax').value = '';
            } else if (key === 'fgpctMin') {
                f.fgpctMin = '';
                document.getElementById('filterFgpctMin').value = '';
            } else if (key === 'keyword') {
                f.keyword = '';
                document.getElementById('filterKeyword').value = '';
            } else if (key === 'season') {
                f.season = '';
                document.getElementById('filterSeason').value = '';
            } else if (key === 'year') {
                f.year = '';
                const ysel = document.getElementById('filterYear');
                if (ysel) ysel.value = '';
                this.populateSeasons(); // 届次下拉要放回全部赛季的届次
            } else if (key === 'preset') {
                this.applyPreset('all');
                return;
            } // 内部已 applyFilters
            this.applyFilters();
        },

        // ===== 视图切换 =====
        switchView(view) {
            this.view = view;
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
            ['viewOverview', 'viewDetail', 'viewPlayers', 'viewRecords'].forEach(id => {
                document.getElementById(id).style.display = 'none';
            });
            const map = {
                overview: 'viewOverview',
                detail: 'viewDetail',
                players: 'viewPlayers',
                records: 'viewRecords'
            };
            document.getElementById(map[view]).style.display = 'block';
            this.renderCurrentView();
        },

        // ===== 视图 1-A:赛事运营看板 =====
        // 统计单位是「届」而不是「球员」,回答管理者的三个问题:
        //   ① 办了多少届、每届多大规模(趋势图)
        //   ② 各赛事系列承载了多少(结构表)
        //   ③ 球员粘性如何、是不是一次性参与(深度分布 + 健康度)
        // 全部基于 this.filtered,所以快捷筛选/关键字搜索后看板会同步收窄 —— 这是有意的:
        // 管理者筛「参赛≥10届」后应该看到这批老将撑起了哪几届。
        renderOps() {
            const data = this.filtered;
            const ids = ['opsTrend', 'opsSeries', 'opsDepth', 'opsHealth'];
            if (data.length === 0) {
                ids.forEach(id => document.getElementById(id).innerHTML = '<div class="empty-line">暂无数据</div>');
                return;
            }

            // --- 逐届聚合(按 manifest 时间序,而非字符串序) ---
            const bySeason = {};
            data.forEach(d => {
                const s = bySeason[d.season] = bySeason[d.season] || {
                    id: d.season,
                    name: seasonNameBody(d.season, d.name),
                    series: seriesNameOf(d.season),
                    apps: 0,
                    players: new Set(),
                    rows: 0,
                    score: 0
                };
                s.apps += (d.app || 0);
                s.players.add(d.player);
                s.rows++;
                s.score += (d.score || 0);
            });
            const seasons = Object.values(bySeason).sort((a, b) => seasonRank(a.id) - seasonRank(b.id));
            seasons.forEach(s => {
                s.playerCount = s.players.size;
            });

            const totalRows = data.length;
            const totalApps = seasons.reduce((t, s) => t + s.apps, 0);
            const totalPlayers = new Set(data.map(d => d.player)).size;
            const n = seasons.length;
            // 用 reduce 求极值而非 Math.max(...arr):spread 在赛季数涨到上万时会超出调用栈实参上限。
            // 当前单季 18 届无碍,留作跨赛季累积后的防护。
            const minBy = (arr, f) => arr.reduce((a, b) => f(b) < f(a) ? b : a, arr[0]);
            const maxBy = (arr, f) => arr.reduce((a, b) => f(b) > f(a) ? b : a, arr[0]);
            const minPlayers = minBy(seasons, s => s.playerCount).playerCount;
            const maxPlayers = maxBy(seasons, s => s.playerCount).playerCount;

            // --- ① 逐届规模趋势 ---
            const el = document.getElementById('opsTrend');
            // 单届退化:下钻到某一届(或筛选后只剩一届)后,「逐届趋势」无从比较。
            // 不隐藏整块 —— 管理者仍想看这一届办得多大,故换成单届概况卡。
            if (n === 1) {
                const s = seasons[0];
                el.innerHTML = `<div class="ops-single">
            <div class="ops-single-title">${esc(s.name || s.series || '')} ${esc(s.id)} 单届概况</div>
            <div class="ops-single-grid">
                <div class="ops-single-item"><b>${s.playerCount}</b><span>参赛人数</span></div>
                <div class="ops-single-item"><b>${s.apps.toLocaleString()}</b><span>比赛场次</span></div>
                <div class="ops-single-item"><b>${s.rows}</b><span>数据条数</span></div>
                <div class="ops-single-item"><b>${fmt2(s.apps/s.playerCount)}</b><span>人均场次</span></div>
            </div>
            <div class="ops-single-note">趋势图与参与深度需 ≥ 2 届才有比较意义 —— 清空「届数」筛选可看本赛季</div>
        </div>`;
            } else {
                // 双柱共用一个刻度会被场次量级(150~528)压扁成一条线,故各自归一化到 100%,
                // 并在图例说明两组柱子各按自己的最大值缩放。
                const maxP = maxPlayers;
                const maxA = Math.max(1, maxBy(seasons, s => s.apps).apps);
                el.innerHTML = `<div class="ops-trend-cols">` + seasons.map(s => {
                    const hp = Math.max(3, s.playerCount / maxP * 100);
                    const ha = Math.max(3, s.apps / maxA * 100);
                    const tip = `${s.name||s.series||s.id} ${s.id}\n参赛 ${s.playerCount} 人 · 场次 ${s.apps} · 记录 ${s.rows} 条`;
                    return `<div class="ops-col" data-season="${esc(s.id)}" tabindex="0" role="button" title="${esc(tip)}">
                <div class="ops-col-nums">
                    <span class="ops-num-players">${s.playerCount}</span>
                    <span class="ops-num-apps">${s.apps}</span>
                </div>
                <div class="ops-col-bars">
                    <div class="ops-bar-wrap"><div class="ops-bar ops-bar-apps" style="height:${ha}%"></div></div>
                    <div class="ops-bar-wrap"><div class="ops-bar ops-bar-players" style="height:${hp}%"></div></div>
                </div>
                <div class="ops-col-label">${esc(s.id)}</div>
            </div>`;
                }).join('') + `</div>
        <div class="ops-trend-foot">
            <span>峰值 <b>${esc(maxBy(seasons,s=>s.playerCount).id)}</b> ${maxPlayers} 人</span>
            <span>低谷 <b>${esc(minBy(seasons,s=>s.playerCount).id)}</b> ${minPlayers} 人</span>
            <span>单届均 <b>${fmt2(totalRows/n)}</b> 人</span>
        </div>`;
            }

            // --- ② 赛事系列结构 ---
            const seriesKeys = [...new Set(seasons.map(s => seriesKeyOf(s.id)).filter(Boolean))];
            const rows = seriesKeys.map(k => {
                const sub = seasons.filter(s => seriesKeyOf(s.id) === k);
                const ap = sub.reduce((t, s) => t + s.apps, 0);
                const rw = sub.reduce((t, s) => t + s.rows, 0);
                return {
                    key: k,
                    name: seriesMeta(k).name,
                    editions: sub.length,
                    apps: ap,
                    rows: rw,
                    share: rw / totalRows * 100
                };
            }).sort((a, b) => b.rows - a.rows);
            document.getElementById('opsSeries').innerHTML = rows.map(r => {
                    // 配色 class 必须拼 **tone 名**(sf-gold/sf-purple/...,CSS tone 变量表的键),
                    // 不能拼系列 key(sf-S/sf-Q/sf-L 是已废弃的旧写法:命中 [class*="sf-"]
                    // 但 --_grad 未定义 → 背景静默失效、条形图变透明)。与 badgeSeriesClass 同源。
                    const tone = seriesMeta(r.key).tone;
                    const toneCls = tone ? ' sf-' + tone : '';
                    return `
        <div class="ops-series-row">
            <div class="ops-series-main">
                <span class="ops-series-name">${esc(r.name)}</span>
                <span class="ops-series-meta">${r.editions} 届 · ${r.rows} 人次 · ${r.apps.toLocaleString()} 场</span>
            </div>
            <div class="ops-series-bar"><div class="ops-series-fill${toneCls}" style="width:${Math.max(2,r.share)}%"></div></div>
            <span class="ops-series-share">${fmt2(r.share)}%</span>
        </div>`;
                }).join('') +
                `<div class="ops-series-total">合计 ${n} 届 · ${totalRows.toLocaleString()} 条参赛记录 · ${totalApps.toLocaleString()} 场比赛</div>`;

            // --- ③ 球员参与深度(粘性) ---
            const attend = {};
            data.forEach(d => {
                attend[d.player] = (attend[d.player] || 0) + 1;
            });
            const counts = Object.values(attend);
            const oneTime = counts.filter(v => v === 1).length;
            const full = counts.filter(v => v === n).length;
            const depthEl = document.getElementById('opsDepth');
            if (n === 1) {
                // 单届下每人必然只算 1 届,分桶 [[1,1],[2,n]] 的第二档 lo>hi 是非法区间,
                // 且「粘性」在单届内根本无从谈起 —— 直接给退化说明,别画一条 100% 的假柱。
                depthEl.innerHTML = `<div class="empty-line">当前只看 <b>1</b> 届,参与深度需跨 ≥ 2 届才有意义。<br>清空「届数」筛选可查看本赛季粘性</div>`;
            } else {
                // 分桶按「当前范围内总届数」自适应:范围只有 3 届时用 10 届档没意义。
                // 桶上界取 min(预设, n),保证任何范围下每个桶都可能非空。
                const depthBuckets = n >= 13 ?
                    [
                        [1, 1],
                        [2, 3],
                        [4, 6],
                        [7, 9],
                        [10, 12],
                        [13, n]
                    ] :
                    n >= 7 ?
                    [
                        [1, 1],
                        [2, 3],
                        [4, 5],
                        [6, n]
                    ] :
                    n >= 3 ?
                    [
                        [1, 1],
                        [2, 2],
                        [3, n]
                    ] :
                    [
                        [1, 1],
                        [2, n]
                    ];
                const depth = depthBuckets.map(([lo, hi]) => {
                    const c = counts.filter(v => v >= lo && v <= hi).length;
                    const lbl = lo === hi ? `${lo} 届` : (hi >= n ? `≥${lo} 届` : `${lo}-${hi} 届`);
                    return {
                        label: lbl,
                        count: c
                    };
                });
                const maxD = Math.max(1, ...depth.map(d => d.count));
                const median = counts.slice().sort((a, b) => a - b)[Math.floor(counts.length / 2)] || 0;
                depthEl.innerHTML = depth.map(d => `
            <div class="sb-row">
                <span class="sb-name">${esc(d.label)}</span>
                <div class="sb-bar-wrap"><div class="sb-bar" style="width:${d.count/maxD*100}%"></div></div>
                <span class="sb-value">${d.count} 人 · ${fmt2(d.count/counts.length*100)}%</span>
            </div>`).join('') +
                    `<div class="dist-note">共 ${counts.length} 名球员 · 中位参赛 ${median} 届 · 全勤 ${full} 人</div>`;
            }

            // --- ④ 运营健康度:把数字翻译成结论 ---
            const health = [];
            const push = (tone, label, text) => health.push({
                tone,
                label,
                text
            });
            const pct1 = counts.length ? oneTime / counts.length * 100 : 0;
            if (n === 1) {
                // 单届没有「波动」「环比」可算,退化为这一届的规模画像
                const s = seasons[0];
                push('info', '本届规模',
                    `${s.playerCount} 名球员参赛,共 ${s.apps.toLocaleString()} 场比赛(人均 ${fmt2(s.apps/s.playerCount)} 场)`);
                push('info', '赛事归属', `${s.series || '未归类'} 系列 · ${s.id}`);
                push('warn', '单届视图', '留存、波动、环比等跨届指标已隐藏 —— 清空筛选可看本赛季');
            } else {
                // 波动率:参赛人数的变异系数,衡量办赛规模是否稳定
                const meanP = totalRows / n;
                const sd = Math.sqrt(seasons.reduce((t, s) => t + Math.pow(s.playerCount - meanP, 2), 0) / n);
                const cv = meanP ? sd / meanP * 100 : 0;
                push(cv < 25 ? 'good' : cv < 40 ? 'warn' : 'bad', '规模稳定性',
                    `每届参赛 ${fmt2(meanP)} 人(区间 ${minPlayers}~${maxPlayers}),波动系数 ${fmt2(cv)}%`);
                push(pct1 > 40 ? 'bad' : pct1 > 25 ? 'warn' : 'good', '球员留存',
                    `${oneTime} 人仅参加 1 届(${fmt2(pct1)}%),${full} 人全勤(${fmt2(counts.length?full/counts.length*100:0)}%)`);
                push('info', '赛事密度',
                    `${n} 届共 ${totalApps.toLocaleString()} 场,平均每届 ${fmt2(totalApps/n)} 场、人均 ${fmt2(totalApps/counts.length)} 场`);
                // 最新一届的环比:管理者最关心「最近办得怎么样」
                const cur = seasons[n - 1],
                    prev = seasons[n - 2];
                const d = prev.playerCount ? (cur.playerCount - prev.playerCount) / prev.playerCount * 100 : 0;
                push(d >= 0 ? 'good' : d > -20 ? 'warn' : 'bad', '最新一届',
                    `${cur.name||''} ${cur.id} 参赛 ${cur.playerCount} 人,环比上届 ${d>=0?'+':''}${fmt2(d)}%`);
            }
            document.getElementById('opsHealth').innerHTML = health.map(h => `
        <div class="ops-health-item ops-health-${h.tone}">
            <span class="ops-health-dot"></span>
            <span class="ops-health-label">${esc(h.label)}</span>
            <span class="ops-health-text">${esc(h.text)}</span>
        </div>`).join('');

            document.getElementById('opsHint').textContent =
                n === 1 ? `当前范围:${seasons[0].name||''} ${seasons[0].id}(单届视图)` :
                `本赛季 ${n} 届 · ${totalPlayers} 名球员 · ${totalRows.toLocaleString()} 条参赛记录 · ${totalApps.toLocaleString()} 场比赛`;
            document.getElementById('opsDepthHint').textContent = `粘性 / 留存视角(最多 ${n} 届)`;
        },

        // ===== 视图 1:总览 =====
        renderOverview() {
            const data = this.filtered;
            const emptyMsg = '<div class="empty-line">暂无数据</div>';
            if (data.length === 0) {
                ['boardScore', 'boardReb', 'boardAst', 'board3PT', 'boardStl', 'boardBlk',
                    'boardAvgScore', 'boardAvgReb', 'boardAvgAst', 'boardAvgContri', 'boardFgPct', 'board3PctBoard',
                    'appDistribution', 'fgpctDistribution'
                ].forEach(id => document.getElementById(id).innerHTML = emptyMsg);
                this.renderOps(); // 看板自身处理空态,不能整块留白
                return;
            }
            this.renderOps();

            const topN = (arr, keyFn, n = 10) => arr.slice().sort((a, b) => keyFn(b) - keyFn(a)).slice(0, n);
            const renderBoard = (id, arr, keyFn, formatter = v => v, unit = '') => {
                if (arr.length === 0) {
                    document.getElementById(id).innerHTML = emptyMsg;
                    return;
                }
                const max = keyFn(arr[0]) || 1;
                document.getElementById(id).innerHTML = arr.map((p, i) => {
                    const val = keyFn(p);
                    const w = Math.max(4, (val / max) * 100);
                    const badge = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i+1}`;
                    // 不带 data-season:榜单值已是跨届累计,弹窗需同口径(聚合),否则数字对不上
                    return `<div class="board-row" data-player="${esc(p.player)}" tabindex="0" role="button">
                <span class="br-rank ${i<3?'br-rank-top':''}">${badge}</span>
                <span class="br-name">${esc(p.player)}</span>
                <div class="br-bar-wrap"><div class="br-bar" style="width:${w}%"></div></div>
                <span class="br-value">${formatter(val)}${unit}</span>
            </div>`;
                }).join('');
            };

            // 一次聚合复用给累计榜单 + 场均榜单 + 命中率榜单 + 分布图,避免同一份 data 反复 aggregatePlayers。
            // 累计类指标必须走聚合值:直接对原始行排序拿到的是某球员「单届最高值」而非
            // 「跨届本赛季累计」(全部届次下 455 行 = 73 名球员的多届记录,混排必然错)。
            const aggAll = aggregatePlayers(data).map(p => ({...p,
                season: p.latestSeason
            }));

            // 累计榜单
            renderBoard('boardScore', topN(aggAll, d => d.score || 0), d => d.score || 0);
            renderBoard('boardReb', topN(aggAll, d => d.reb || 0), d => d.reb || 0);
            renderBoard('boardAst', topN(aggAll, d => d.ast || 0), d => d.ast || 0);
            renderBoard('board3PT', topN(aggAll, d => d.fg3m || 0), d => d.fg3m || 0);
            renderBoard('boardStl', topN(aggAll, d => d.stl || 0), d => d.stl || 0);
            renderBoard('boardBlk', topN(aggAll, d => d.blk || 0), d => d.blk || 0);

            const avgPool = aggAll.filter(p => p.seasonCount >= minSeasons);
            // 空池提示要分清两种情况,否则用户选中单届时看到「没有球员参赛 ≥6 届」会一头雾水:
            // 单届视图下每人 seasonCount 必然 == 1,套本赛季届数门槛毫无意义。
            const scopeSeasons = new Set(data.map(d => d.season)).size;
            const emptyPoolMsg = scopeSeasons < minSeasons ?
                `<div class="empty-line">当前范围只有 <b>${scopeSeasons}</b> 届，场均榜需跨 ≥ ${minSeasons} 届聚合才有意义。<br>请清除届次/系列筛选，把范围放大到 ≥ ${minSeasons} 届</div>` :
                `<div class="empty-line">当前范围内没有球员参赛 ≥ ${minSeasons} 届。<br>把上方「最小届数」调小，或放宽届次/筛选条件</div>`;
            const renderPoolBoard = (id, keyFn, formatter, unit = '') => {
                if (avgPool.length === 0) {
                    document.getElementById(id).innerHTML = emptyPoolMsg;
                    return;
                }
                renderBoard(id, topN(avgPool, keyFn), keyFn, formatter, unit);
            };
            // keyFn 用 avgExact(完整精度)排序,formatter 负责展示成 2 位小数。
            // 用四舍五入后的值排序会让 8.044 / 8.046 视为相等 → TOP10 截断在并列值上是任意的。
            const f2 = v => fmt2(v);
            renderPoolBoard('boardAvgScore', p => avgExact(p.score, p.app), f2);
            renderPoolBoard('boardAvgReb', p => avgExact(p.reb, p.app), f2);
            renderPoolBoard('boardAvgAst', p => avgExact(p.ast, p.app), f2);
            renderPoolBoard('boardAvgContri', p => avgExact(p.contribution, p.app), f2);

            // 命中率(参赛届数 + 出手数双门槛)
            const pctPool = avgPool.filter(p => (p.fga || 0) >= MIN_ATTEMPTS_FOR_PCT);
            const pct3Pool = avgPool.filter(p => (p.fg3a || 0) >= 20);
            if (pctPool.length === 0) document.getElementById('boardFgPct').innerHTML = emptyPoolMsg;
            else renderBoard('boardFgPct', topN(pctPool, p => computedFgPct(p)), p => computedFgPct(p), f2, '%');
            if (pct3Pool.length === 0) document.getElementById('board3PctBoard').innerHTML = emptyPoolMsg;
            else renderBoard('board3PctBoard', topN(pct3Pool, p => computedFg3Pct(p)), p => computedFg3Pct(p), f2, '%');

            // 出场分布(0-20 / 20-50 / 50-100 / 100+ / 150+)
            const bucketApp = [{
                label: '1-19 场',
                filter: d => d.app < 20
            }, {
                label: '20-49 场',
                filter: d => d.app >= 20 && d.app < 50
            }, {
                label: '50-99 场',
                filter: d => d.app >= 50 && d.app < 100
            }, {
                label: '100-149 场',
                filter: d => d.app >= 100 && d.app < 150
            }, {
                label: '≥ 150 场',
                filter: d => d.app >= 150
            }];
            // 出场分布:统计单位是「球员」(聚合后),不是「赛季记录条数」。
            // 直接用 data 会把 455 条记录当 455 人,且全部届次下 50 场以上恒为 0(单届 app 最大仅 29)。
            const appCounts = bucketApp.map(b => ({
                label: b.label,
                count: aggAll.filter(b.filter).length
            }));
            const maxApp = Math.max(1, ...appCounts.map(x => x.count));
            document.getElementById('appDistribution').innerHTML = appCounts.map(x => `
        <div class="sb-row">
            <span class="sb-name">${esc(x.label)}</span>
            <div class="sb-bar-wrap"><div class="sb-bar" style="width:${(x.count/maxApp)*100}%"></div></div>
            <span class="sb-value">${x.count} 人</span>
        </div>
    `).join('');

            // 命中率分布(pctPool 内)
            const bucketPct = [{
                label: '≥ 70%',
                filter: d => computedFgPct(d) >= 70
            }, {
                label: '60% - 70%',
                filter: d => computedFgPct(d) >= 60 && computedFgPct(d) < 70
            }, {
                label: '50% - 60%',
                filter: d => computedFgPct(d) >= 50 && computedFgPct(d) < 60
            }, {
                label: '40% - 50%',
                filter: d => computedFgPct(d) >= 40 && computedFgPct(d) < 50
            }, {
                label: '< 40%',
                filter: d => computedFgPct(d) < 40
            }];
            // 命中率分布使用无届数限制的球员池(仅按最小出手数过滤),让整体分布不因门槛变空。
            // 出手 < MIN_ATTEMPTS_FOR_PCT 的球员不计入,故本图合计可能少于出场分布的球员总数,
            // 用脚注明示口径,避免被误读成漏算。
            const pctDistPool = aggAll.filter(p => (p.fga || 0) >= MIN_ATTEMPTS_FOR_PCT);
            const pctCounts = bucketPct.map(b => ({
                label: b.label,
                count: pctDistPool.filter(b.filter).length
            }));
            const maxPct = Math.max(1, ...pctCounts.map(x => x.count));
            const excluded = aggAll.length - pctDistPool.length;
            const pctRows = pctCounts.map(x => `
        <div class="sb-row">
            <span class="sb-name">${esc(x.label)}</span>
            <div class="sb-bar-wrap"><div class="sb-bar" style="width:${(x.count/maxPct)*100}%"></div></div>
            <span class="sb-value">${x.count} 人</span>
        </div>
    `).join('');
            const pctNote = excluded > 0 ?
                `<div class="dist-note">仅统计出手 ≥ ${MIN_ATTEMPTS_FOR_PCT} 的 ${pctDistPool.length} 人，另有 ${excluded} 人因出手不足未计入</div>` :
                '';
            document.getElementById('fgpctDistribution').innerHTML = pctRows + pctNote;
        },

        // ===== 视图 2:数据表格 =====
        renderTable() {
            const tbody = document.getElementById('dataBody');
            const empty = document.getElementById('emptyState');
            const pag = document.getElementById('pagination');
            const head = document.getElementById('tableHead');

            // 表头(累计/场均切换)
            if (detailMode === 'total') {
                head.innerHTML = `<tr>
            <th class="sortable" data-col="season">届次 ↕</th>
            <th class="sortable" data-col="player">球员 ↕</th>
            <th class="sortable" data-col="app">出场 ↕</th>
            <th class="sortable" data-col="score">得分 ↕</th>
            <th class="sortable" data-col="reb">篮板 ↕</th>
            <th class="sortable" data-col="ast">助攻 ↕</th>
            <th class="sortable" data-col="stl">抢断 ↕</th>
            <th class="sortable" data-col="blk">盖帽 ↕</th>
            <th class="sortable" data-col="tov">失误 ↕</th>
            <th class="sortable" data-col="fga">总出手 ↕</th>
            <th class="sortable" data-col="fgm">总命中 ↕</th>
            <th class="sortable" data-col="fgpct">命中率 ↕</th>
            <th>两分</th>
            <th class="sortable" data-col="fg2pct">两分率 ↕</th>
            <th>三分</th>
            <th class="sortable" data-col="fg3pct">三分率 ↕</th>
            <th class="sortable" data-col="contribution">贡献值 ↕</th>
        </tr>`;
            } else {
                head.innerHTML = `<tr>
            <th class="sortable" data-col="season">届次 ↕</th>
            <th class="sortable" data-col="player">球员 ↕</th>
            <th class="sortable" data-col="app">出场 ↕</th>
            <th class="sortable" data-col="avgScore">场均得分 ↕</th>
            <th class="sortable" data-col="avgReb">场均板 ↕</th>
            <th class="sortable" data-col="avgAst">场均助 ↕</th>
            <th>场均断</th>
            <th>场均帽</th>
            <th>场均失</th>
            <th>场均出手</th>
            <th>场均命中</th>
            <th class="sortable" data-col="fgpct">命中率 ↕</th>
            <th>场均两分</th>
            <th class="sortable" data-col="fg2pct">两分率 ↕</th>
            <th>场均三分</th>
            <th class="sortable" data-col="fg3pct">三分率 ↕</th>
            <th class="sortable" data-col="avgContri">场均贡献 ↕</th>
        </tr>`;
            }
            // 排序图标同步
            document.querySelectorAll('.sortable').forEach(th => {
                const c = th.dataset.col;
                th.textContent = th.textContent.replace(/[↕↗↘]/g, '').trim();
                th.textContent += c === this.sort.col ? (this.sort.asc ? ' ↗' : ' ↘') : ' ↕';
            });
            // 排序 header 使用事件委托,已在 bindEvents 里绑一次,这里只需更新箭头即可

            if (this.filtered.length === 0) {
                tbody.innerHTML = '';
                empty.style.display = 'flex';
                pag.style.display = 'none';
                return;
            }
            empty.style.display = 'none';
            pag.style.display = 'flex';

            // 「全部届次」下 filtered 是 455 条跨 18 届的记录,若只按得分降序铺开,
            // 赛季列会在 S29…Q12 之间反复横跳,读起来没有主线。
            // 分组模式:先按 manifest 的时间序把同一届聚成一块,每块插一个统计标题行,
            // 组内仍保持用户选的排序列 —— 既能按届看统计,又不丢排序能力。
            // 自动降级:只命中一届时(用户选了具体赛季,或筛选后只剩一届),分组没有意义,
            // 插一行标题反而浪费垂直空间,此时强制走平铺。
            const distinctSeasons = new Set(this.filtered.map(d => d.season));
            const effectiveGroup = detailGroup && distinctSeasons.size > 1;
            const grouped = this.buildGroupedRows(effectiveGroup);

            const ps = this.pageSize === 'all' ? grouped.length : this.pageSize;
            const totalPages = Math.max(1, Math.ceil(grouped.length / ps));
            if (this.page > totalPages) this.page = totalPages;
            const start = (this.page - 1) * ps;
            const pageRows = grouped.slice(start, start + ps);

            // colspan 用实际表头列数,避免增删列后标题行宽度错位
            const colCount = Math.max(1, head.querySelectorAll('th').length);
            // 每届的小计(人数/总分/场均/得分王),标题行展示
            const groupStat = {};
            if (effectiveGroup) {
                grouped.forEach(r => {
                    const g = groupStat[r.d.season] || (groupStat[r.d.season] = {
                        n: 0,
                        score: 0,
                        app: 0,
                        top: null
                    });
                    g.n++;
                    g.score += (r.d.score || 0);
                    g.app += (r.d.app || 0);
                    if (!g.top || (r.d.score || 0) > (g.top.d.score || 0)) g.top = r;
                });
            }

            let lastSeason = null;
            const html = [];
            pageRows.forEach(r => {
                if (effectiveGroup && r.d.season !== lastSeason) {
                    lastSeason = r.d.season;
                    html.push(this.seasonGroupRow(r.d.season, groupStat[r.d.season], colCount));
                }
                html.push(this.dataRowHtml(r.d, r.idx));
            });
            tbody.innerHTML = html.join('');
            this.updatePagination(totalPages);
        },

        // 给 filtered 里的每行挂上「在 filtered 中的绝对下标」。
        // 行点击走 showRowDetail(idx) → this.filtered[idx],分组重排后位置会变,
        // 所以必须携带原始下标,不能再用 slice 后的相对位置算。
        buildGroupedRows(withGroup) {
            const rows = this.filtered.map((d, idx) => ({
                d,
                idx
            }));
            if (!withGroup) return rows;
            // 届次顺序 = manifest.seasons 数组顺序(seasonRank),不是字符串序。
            // 字符串序会把 L04 排到 Q9 之后、S40 判成最新,和 latestSeason 口径打架。
            const seasons = [...new Set(rows.map(r => r.d.season))]
                .sort((a, b) => seasonRank(a) - seasonRank(b));
            const out = [];
            seasons.forEach(sid => {
                // filter 保序 → 组内沿用用户当前排序(stable)
                rows.filter(r => r.d.season === sid).forEach(r => out.push(r));
            });
            return out;
        },

        // 分组标题行:一届一行,带该届统计
        seasonGroupRow(sid, stat, colCount) {
            const meta = seasonById(sid);
            const name = (meta && meta.name) ? meta.name : sid;
            const body = seasonNameBody(sid, name);
            const series = seriesNameOf(sid);
            // manifest 里的赛季名本身含系列和编号(如「苍穹杯 S29」「联赛3V3 L4」),
            // 直接和 sg-badge 并排会显示成「S29 苍穹杯 S29」,重复啰嗦。
            // seasonNameBody 已剥掉尾部编号,这里只在剥完连系列都没了时补一个系列标签。
            const showSeries = series && body && !body.includes(series);
            const n = stat ? stat.n : 0;
            const totalScore = stat ? stat.score : 0;
            const avgScore = (stat && stat.app > 0) ? fmt2(stat.score / stat.app) : '—';
            const top = stat && stat.top ? stat.top.d : null;
            const topTxt = top ? `🥇 ${esc(top.player)} ${top.score} 分` : '';
            return `<tr class="season-group-row">
        <td colspan="${colCount}">
            <span class="sg-badge ${badgeSeriesClass(sid)}">${esc(sid)}</span>
            ${body ? `<span class="sg-name">${esc(body)}</span>` : ''}
            ${showSeries ? `<span class="sg-series">${esc(series)}</span>` : ''}
            <span class="sg-stat">👥 ${n} 人</span>
            <span class="sg-stat">🏀 合计 ${totalScore} 分</span>
            <span class="sg-stat">📊 场均 ${avgScore} 分</span>
            ${topTxt ? `<span class="sg-stat sg-top">${topTxt}</span>` : ''}
        </td>
    </tr>`;
},

// 单条数据行 HTML(从原 renderTable 内联 map 抽出来,便于分组时复用)
dataRowHtml(d, realIdx) {
    const fgpct  = fmt2(computedFgPct(d));
    const fg2pct = fmt2(computedFg2Pct(d));
    const fg3pct = fmt2(computedFg3Pct(d));
    if (detailMode === 'total') {
        return `<tr class="data-row" data-idx="${realIdx}">
            <td><span class="season-badge${badgeSeriesClass(d.season)}">${esc(d.season)}</span></td>
            <td class="td-player">${esc(d.player)}</td>
            <td class="td-app">${d.app}</td>
            <td class="td-score">${d.score}</td>
            <td class="td-reb">${d.reb}</td>
            <td class="td-ast">${d.ast}</td>
            <td class="td-stl">${d.stl}</td>
            <td class="td-blk">${d.blk}</td>
            <td>${d.tov}</td>
            <td>${d.fga}</td>
            <td>${d.fgm}</td>
            <td class="td-pct">${fgpct}%</td>
            <td>${d.fg2m}/${d.fg2a}</td>
            <td>${fg2pct}%</td>
            <td>${d.fg3m}/${d.fg3a}</td>
            <td>${fg3pct}%</td>
            <td class="td-contri">${d.contribution}</td>
        </tr>`;
    }
    return `<tr class="data-row" data-idx="${realIdx}">
        <td><span class="season-badge${badgeSeriesClass(d.season)}">${esc(d.season)}</span></td>
        <td class="td-player">${esc(d.player)}</td>
        <td class="td-app">${d.app}</td>
        <td class="td-score">${fmt2(avg(d.score, d.app))}</td>
        <td class="td-reb">${fmt2(avg(d.reb, d.app))}</td>
        <td class="td-ast">${fmt2(avg(d.ast, d.app))}</td>
        <td>${fmt2(avg(d.stl, d.app))}</td>
        <td>${fmt2(avg(d.blk, d.app))}</td>
        <td>${fmt2(avg(d.tov, d.app))}</td>
        <td>${fmt2(avg(d.fga, d.app))}</td>
        <td>${fmt2(avg(d.fgm, d.app))}</td>
        <td class="td-pct">${fgpct}%</td>
        <td>${fmt2(avg(d.fg2m, d.app))}/${fmt2(avg(d.fg2a, d.app))}</td>
        <td>${fg2pct}%</td>
        <td>${fmt2(avg(d.fg3m, d.app))}/${fmt2(avg(d.fg3a, d.app))}</td>
        <td>${fg3pct}%</td>
        <td class="td-contri">${fmt2(avg(d.contribution, d.app))}</td>
    </tr>`;
},

updatePagination(totalPages) {
    // 附带总条数,分组模式下用户能一眼看出当前口径下有多少条记录
    document.getElementById('pageInfo').textContent =
        `${this.page}/${totalPages} · 共 ${this.filtered.length} 条`;
    document.getElementById('btnPrev').disabled = this.page <= 1;
    document.getElementById('btnNext').disabled = this.page >= totalPages;
},
prevPage() { if (this.page > 1) { this.page--; this.renderTable(); } },
nextPage() { this.page++; this.renderTable(); },
changePageSize(val) { this.pageSize = val === 'all' ? 'all' : parseInt(val); this.page = 1; this.renderTable(); },
// filtered 是「赛季记录」粒度(全部届次下 455 条 = 73 名球员的多届记录),
// 原来直接写「共 N 名球员」会把记录数当球员数,误导。两个口径都给出。
updateResultBar() {
    const n = this.filtered.length;
    const players = new Set(this.filtered.map(d => d.player)).size;
    document.getElementById('resultCount').textContent =
        n === players ? `共 ${n} 名球员` : `共 ${players} 名球员 · ${n} 条参赛记录`;
},

// ===== 视图 3:球员卡片 =====
// 口径:每球员一张卡(聚合跨届),否则全部届次下 73 人会渲染成 455 张重复卡。
// 球员卡片分批渲染:一次只渲染一批(PLAYER_BATCH),末尾给「加载更多」按钮。
// 455 行聚合后仍是 73 张卡,排序切换时全量重建 DOM 会卡顿;分批后首屏只渲染一批。
renderPlayers(reset = true) {
    const data = this.filtered;
    if (reset) this._playersShown = PLAYER_BATCH;
    const grid = document.getElementById('playersGrid');
    if (data.length === 0) { grid.innerHTML = '<div class="empty-line">暂无数据</div>'; return; }
    const list0 = aggregatePlayers(data).map(p => ({...p, season: p.latestSeason}));
    const sortBy = document.getElementById('playerSort').value;
    const cmp = {
        avg:     (a,b) => avgExact(b.score,b.app) - avgExact(a.score,a.app),
        score:   (a,b) => b.score - a.score,
        reb:     (a,b) => b.reb - a.reb,
        ast:     (a,b) => b.ast - a.ast,
        blk:     (a,b) => b.blk - a.blk,
        stl:     (a,b) => b.stl - a.stl,
        fg3m:    (a,b) => b.fg3m - a.fg3m,
        contri:  (a,b) => b.contribution - a.contribution,
        app:     (a,b) => b.app - a.app,
        fgpct:   (a,b) => computedFgPct(b) - computedFgPct(a)
    }[sortBy];
    const list = list0.sort(cmp);
    const shown = Math.min(this._playersShown || PLAYER_BATCH, list.length);
    const slice = list.slice(0, shown);

    const cardsHtml = slice.map(p => {
        const initial = p.player.slice(0,1);
        const avgS = fmt2(avg(p.score, p.app));
        const avgR = fmt2(avg(p.reb, p.app));
        const avgA = fmt2(avg(p.ast, p.app));
        const fgpct = fmt2(computedFgPct(p));
        const fg3pct = fmt2(computedFg3Pct(p));
        // 不带 data-season:点击走「聚合详情」,与卡片展示的累计口径一致
        return `<div class="player-card" data-player="${esc(p.player)}" tabindex="0" role="button">
            <div class="pc-header">
                <div class="pc-avatar">${esc(initial)}</div>
                <div class="pc-name-wrap">
                    <div class="pc-player-name">${esc(p.player)}</div>
                    <div class="pc-teams"><span class="season-badge">${p.seasonCount} 届</span><span class="pc-app">${p.app} 场</span></div>
                </div>
            </div>
            <div class="pc-main-metrics">
                <div class="pc-metric"><div class="pcm-value">${avgS}</div><div class="pcm-label">场均得分</div></div>
                <div class="pc-metric"><div class="pcm-value">${avgR}</div><div class="pcm-label">场均板</div></div>
                <div class="pc-metric"><div class="pcm-value">${avgA}</div><div class="pcm-label">场均助</div></div>
            </div>
            <div class="pc-sub-metrics">
                <div><span class="pcs-label">总分</span><b>${p.score}</b></div>
                <div><span class="pcs-label">板</span><b>${p.reb}</b></div>
                <div><span class="pcs-label">助</span><b>${p.ast}</b></div>
                <div><span class="pcs-label">断</span><b>${p.stl}</b></div>
                <div><span class="pcs-label">帽</span><b>${p.blk}</b></div>
                <div><span class="pcs-label">三分</span><b>${p.fg3m}</b></div>
                <div><span class="pcs-label">命中率</span><b>${fgpct}%</b></div>
                <div><span class="pcs-label">三分率</span><b>${fg3pct}%</b></div>
            </div>
            <div class="pc-footer">
                <span class="pc-tag pc-tag-plain">🎯 贡献 ${p.contribution}</span>
                <span class="pc-tag pc-tag-plain">📤 出手 ${p.fga}</span>
            </div>
        </div>`;
    }).join('');
    const moreHtml = shown < list.length
        ? `<div class="players-more">
               <button class="page-btn" id="btnPlayersMore" onclick="Q.loadMorePlayers()">
                   加载更多（已显示 ${shown} / ${list.length} 名球员）
               </button>
           </div>`
        : (list.length > PLAYER_BATCH
            ? `<div class="players-more players-more-end">已显示全部 ${list.length} 名球员</div>`
            : '');
    grid.innerHTML = cardsHtml + moreHtml;
},

// 递增显示批次并重渲染(保留当前排序),用于球员卡片「加载更多」
loadMorePlayers() {
    this._playersShown = (this._playersShown || PLAYER_BATCH) + PLAYER_BATCH;
    this.renderPlayers(false);
},

// ===== 视图 4:纪录殿堂 =====
renderRecords() {
    // 作用域横幅:多赛季下默认口径是"最新赛季",若该赛季只有 1 届,
    // 场均/命中率池会被 minSeasons 门槛清零 —— 这里必须明说,并给出直达全量的入口
    this.renderRecordsScope();
    const data = this.filtered;
    const cumu = document.getElementById('recordGridCumulative');
    const avgG = document.getElementById('recordGridAverage');
    const acc  = document.getElementById('recordGridAccuracy');
    if (data.length === 0) {
        cumu.innerHTML = avgG.innerHTML = acc.innerHTML = '<div class="empty-line">暂无数据</div>';
        return;
    }
    const fmtInt = n => (n || 0).toLocaleString();
    // 并列判定必须与展示同精度,否则卡上两个数字长得一样却不标并列。
    // rnd 为小数位:整数纪录 0 位,场均/命中率类 2 位(fmt2 / 展示带 %)。
    // 纪录天然可能并列。原先用 reduce 取「第一个最大值」,并列时会随机吞掉同名竞争者,
    // 这里改成返回全部并列者,由调用方决定怎么展示。
    const topOf = (arr, keyFn, rnd = 0) => {
        const scale = Math.pow(10, rnd);
        const q = d => Math.round(keyFn(d) * scale) / scale;
        let best = -Infinity, winners = [];
        for (const d of arr) {
            const v = q(d);
            if (v > best) { best = v; winners = [d]; }
            else if (v === best) winners.push(d);
        }
        return { winners, value: best, tied: winners.length > 1, key: q };
    };
    // detail 参数:聚合口径下 owner.season 只是「最近一届」,直接显示会让人误以为
    // 这个数字是那一届打出来的。显式写成「N 届累计 · 最近 XX」。
    const card = (icon, label, val, owner, color, unit='', detail, gap) => `
        <div class="record-card record-${color}" data-player="${esc(owner.player||'')}" ${owner.player ? 'tabindex="0" role="button"' : ''}>
            <div class="rc-icon">${icon}</div>
            <div class="rc-value">${val}${unit}</div>
            <div class="rc-label">${label}</div>
            <div class="rc-detail">${esc(detail != null ? detail : (owner.player ? owner.player + ' · ' + owner.season : owner.season))}</div>
            ${gap != null ? `<div class="rc-gap">领先第二名 ${gap}</div>` : ''}
        </div>`;
    // 与榜首的差距(按展示精度的同一把尺子量),给"纪录含金量"一个参照
    const gapTo = (arr, keyFn, value) => {
        let second = -Infinity, found = false;
        for (const d of arr) {
            const v = keyFn(d);
            if (v < value && v > second) { second = v; found = true; }
        }
        return found ? value - second : null;
    };
    // 并列卡:不指定单一归属,列出所有保持者;整卡不可点(点谁都不公平)
    // 名单最多展示 6 人,超出靠 note 的「N 人共同保持」兜底(窄筛选下可能出现大量 0 值并列)
    const tieCard = (icon, label, val, list, color, unit='', note='') => `
        <div class="record-card record-${color} record-tie" aria-label="${esc(label)}:并列 ${list.length} 人">
            <div class="rc-tie-badge">并列</div>
            <div class="rc-icon">${icon}</div>
            <div class="rc-value">${val}${unit}</div>
            <div class="rc-label">${label}</div>
            <div class="rc-ties">${list.slice(0, 6).map(p => `<span class="rc-tie-name">${esc(p.player)}</span>`).join('<span class="rc-tie-dot">·</span>')}</div>
            ${note ? `<div class="rc-detail">${esc(note)}</div>` : ''}
        </div>`;
    const aggDetail = p => {
        const s = seasonById(p.latestSeason);
        const sName = s && s.name ? s.name : p.latestSeason;
        return `${p.player} · ${p.seasonCount} 届累计 · 最近 ${sName}`;
    };

    // 一次聚合复用给累计纪录 + 场均纪录 + 命中率纪录。
    // 「累计」纪录同样必须走聚合值,否则展示的是单届峰值(且 owner.season 语义错乱)。
    const aggAll = aggregatePlayers(data).map(p => ({...p, season: p.latestSeason}));

    // 累计
    const cItems = [
        { icon:'🏀', label:'最多累计得分', keyFn:d=>d.score||0,      color:'gold' },
        { icon:'🛡️', label:'最多累计篮板', keyFn:d=>d.reb||0,        color:'purple' },
        { icon:'🎯', label:'最多累计助攻', keyFn:d=>d.ast||0,        color:'green' },
        { icon:'💨', label:'最多三分命中', keyFn:d=>d.fg3m||0,       color:'cyan' },
        { icon:'👊', label:'最多累计抢断', keyFn:d=>d.stl||0,        color:'red' },
        { icon:'🚫', label:'最多累计盖帽', keyFn:d=>d.blk||0,        color:'orange' },
        { icon:'🌟', label:'最多累计贡献', keyFn:d=>d.contribution||0, color:'gold' },
        { icon:'📅', label:'最多出场数',   keyFn:d=>d.app||0,        color:'purple' }
    ];
    cumu.innerHTML = cItems.map(it => {
        const { winners, value, tied, key } = topOf(aggAll, it.keyFn, 0);
        if (tied) return tieCard(it.icon, it.label, fmtInt(value), winners, it.color, '', `由 ${winners.length} 人共同保持`);
        const g = gapTo(aggAll, key, value);
        return card(it.icon, it.label, fmtInt(value), winners[0], it.color, '', aggDetail(winners[0]),
                    g != null ? fmtInt(g) : null);
    }).join('');

    const scopeSeasons = new Set(data.map(d => d.season)).size;
    const avgPool = aggAll.filter(p => p.seasonCount >= minSeasons);
    const aItems = [
        // keyFn 用 avgExact(完整精度)避免并列值截断不确定,展示时走 fmt2()
        { icon:'🔥', label:'最高场均得分', keyFn:d=>avgExact(d.score,d.app), color:'gold' },
        { icon:'🪄', label:'最高场均篮板', keyFn:d=>avgExact(d.reb,d.app),   color:'purple' },
        { icon:'✨', label:'最高场均助攻', keyFn:d=>avgExact(d.ast,d.app),   color:'green' },
        { icon:'⚡', label:'最高场均抢断', keyFn:d=>avgExact(d.stl,d.app),   color:'red' },
        { icon:'🌌', label:'最高场均盖帽', keyFn:d=>avgExact(d.blk,d.app),   color:'orange' },
        { icon:'🚀', label:'最高场均贡献', keyFn:d=>avgExact(d.contribution,d.app), color:'gold' }
    ];
    if (avgPool.length === 0) {
        // 分界用「范围届数 vs 门槛」而不是「是否单届」:只看 2 届的联赛3V3 时,
        // 老文案会让人去调小门槛(调了也照样空)——先说清是范围太小,再给横幅出口。
        avgG.innerHTML = scopeSeasons < minSeasons
            ? `<div class="empty-line">当前范围只有 ${scopeSeasons} 届，场均纪录需跨 ≥ ${minSeasons} 届聚合。点上方「${scopeBtnTxt(this.filters)}」即可放大范围</div>`
            : `<div class="empty-line">当前范围内参赛 ≥ ${minSeasons} 届的球员为空，可把上方「最小届数」调小</div>`;
    }
    else avgG.innerHTML = aItems.map(it => {
        const { winners, value, tied, key } = topOf(avgPool, it.keyFn, 2);   // 与 fmt2 展示同精度判并列
        if (tied) return tieCard(it.icon, it.label, fmt2(value), winners, it.color, '', `由 ${winners.length} 人共同保持`);
        const g = gapTo(avgPool, key, value);
        return card(it.icon, it.label, fmt2(value), winners[0], it.color, '', aggDetail(winners[0]),
                    g != null ? fmt2(g) : null);
    }).join('');

    // 命中率(复用 avgPool,再加出手数门槛)
    const pctPool  = avgPool.filter(p => (p.fga||0)  >= MIN_ATTEMPTS_FOR_PCT);
    const pct2Pool = avgPool.filter(p => (p.fg2a||0) >= 20);
    const pct3Pool = avgPool.filter(p => (p.fg3a||0) >= 20);
    const pItems = [
        { icon:'🎖️', label:'最高总命中率', pool: pctPool, keyFn:d=>computedFgPct(d),  color:'gold', unit:'%' },
        { icon:'🥅', label:'最高两分命中率', pool: pct2Pool, keyFn:d=>computedFg2Pct(d), color:'green', unit:'%' },
        { icon:'💫', label:'最高三分命中率', pool: pct3Pool, keyFn:d=>computedFg3Pct(d), color:'cyan', unit:'%' }
    ];
    acc.innerHTML = pItems.map(it => {
        if (it.pool.length === 0) return card(it.icon, it.label, '—', {player:'', season:'样本不足'}, it.color);
        const { winners, value, tied, key } = topOf(it.pool, it.keyFn, 2);   // 命中率按展示的 2 位小数判并列
        if (tied) return tieCard(it.icon, it.label, fmt2(value), winners, it.color, it.unit, `由 ${winners.length} 人共同保持`);
        const g = gapTo(it.pool, key, value);
        return card(it.icon, it.label, fmt2(value), winners[0], it.color, it.unit, aggDetail(winners[0]),
                    g != null ? fmt2(g) : null);
    }).join('');
},

// 纪录殿堂作用域横幅:明说极值统计口径(单届 / 系列 / 赛季三种范围都有话要说),
// 范围届数不足聚合门槛时给出说明,并给一个能真正退回全量的出口。
renderRecordsScope() {
    const el = document.getElementById('recordsScope');
    if (!el) return;
    const f = this.filters;
    if (!f.year && !f.season) { el.style.display = 'none'; return; }   // 全数据集:默认口径,无需横幅
    const scope = scopeInfo(f);
    const n = scope.n;
    const yearTxt = scope.year ? `${scope.year} 赛季` : datasetScopeLabel();
    let scopeTxt;
    if (scope.single) {
        const s = seasonById(f.season);
        scopeTxt = `${s && s.name ? s.name : f.season} 单届`;
    } else if (scope.seriesKey) {
        // 系列口径:名称 + 赛季 + 该系列在该赛季内的届数
        scopeTxt = `${seriesMeta(scope.seriesKey).name} 系列 · ${yearTxt} ${n} 届`;
    } else {
        scopeTxt = `${yearTxt} ${n} 届`;
    }
    // 聚合门槛提示对三种范围一视同仁:原先只算赛季分支,于是只看 2 届的联赛3V3
    // 或 4 届的全明星赛时,场均/命中率整片空白却没有任何解释。
    const hint = n < minSeasons
        ? `该范围只有 ${n} 届，不足场均/命中率纪录所需的 ≥${minSeasons} 届聚合门槛，相关卡片会显示为空`
        : '';
    el.style.display = '';
    el.innerHTML = `<span class="rs-label">📐 当前极值口径：${esc(scopeTxt)}</span>`
        + (hint ? `<span class="rs-hint">${esc(hint)}</span>` : '')
        + `<button type="button" id="rsAllTime" class="rs-btn">${scopeBtnTxt(f)} →</button>`;
    const btn = document.getElementById('rsAllTime');
    if (btn) btn.addEventListener('click', () => {
        this.filters.year = '';
        this.filters.season = '';
        this.renderSeasonYearOptions();   // 同步下拉选中态(不会重置 filters.year)
        const sel = document.getElementById('filterSeason');
        if (sel) sel.value = '';
        this.populateSeasons();
        this.applyFilters();
        showToast(scope.year ? '已切换到全数据集口径' : '已清除届次/系列筛选', 'info');
    });
},

// ===== 球员详情 =====
showRowDetail(idx) {
    const d = this.filtered[idx];
    if (!d) return;
    this.showPlayerDetail(d.player, d.season);
},

// season 为空 => 聚合口径;否则展示该单届。
// 聚合范围取「当前筛选结果」而非全量:全部届次下是本赛季累计,单赛季下自然退化为该届值,
// 保证弹窗数字与榜单/卡片展示的口径始终一致。
showPlayerDetail(player, season) {
    let scope = this.filtered.filter(r => r.player === player);
    if (!scope.length) scope = allData.filter(r => r.player === player);
    if (!scope.length) return;
    const one = season ? scope.find(r => r.season === season) : null;
    const AGG_KEYS = ['score','reb','ast','stl','blk','tov','contribution','fga','fgm','fg2a','fg2m','fg3a','fg3m','app'];
    const d = one || scope.reduce((acc, r) => {
        AGG_KEYS.forEach(k => acc[k] += (r[k]||0));
        return acc;
    }, {player, ...AGG_KEYS.reduce((o,k) => (o[k]=0, o), {})});
    // 徽章:单届显示赛季名;聚合显示届数,并标注系列(系列筛选下更明确)
    const seasonLabel = sid => { const s = seasonById(sid); return s && s.name ? s.name : sid; };
    let scopeLabel;
    if (one) {
        scopeLabel = `<span class="season-badge">${esc(seasonLabel(d.season))}</span>`;
    } else {
        const keys = [...new Set(scope.map(r => seriesKeyOf(r.season)).filter(Boolean))];
        const seriesTxt = keys.length === 1 ? ' · ' + esc(seriesMeta(keys[0]).name) : '';
        scopeLabel = `<span class="season-badge">${scope.length} 届累计${seriesTxt}</span>`;
    }
    const fgpct  = fmt2(computedFgPct(d));
    const fg2pct = fmt2(computedFg2Pct(d));
    const fg3pct = fmt2(computedFg3Pct(d));
    document.getElementById('modalTitle').textContent = d.player;
    // 冒烟测试稳定锚点:深链自动开弹窗后靠它核对人名
    document.getElementById('modalTitle').dataset.player = d.player;
    document.getElementById('modalBody').innerHTML = `
        <div class="detail-header">
            ${scopeLabel}
            <span>出场 <strong>${d.app}</strong> 场</span>
        </div>
        <h4 style="color:#FDB927;font-size:14px;margin-bottom:10px">📊 累计数据</h4>
        <div class="detail-stats-grid">
            <div class="detail-stat"><div class="ds-value">${d.score}</div><div class="ds-label">得分</div></div>
            <div class="detail-stat"><div class="ds-value">${d.reb}</div><div class="ds-label">篮板</div></div>
            <div class="detail-stat"><div class="ds-value">${d.ast}</div><div class="ds-label">助攻</div></div>
            <div class="detail-stat"><div class="ds-value">${d.stl}</div><div class="ds-label">抢断</div></div>
            <div class="detail-stat"><div class="ds-value">${d.blk}</div><div class="ds-label">盖帽</div></div>
            <div class="detail-stat"><div class="ds-value">${d.tov}</div><div class="ds-label">失误</div></div>
            <div class="detail-stat"><div class="ds-value">${d.contribution}</div><div class="ds-label">贡献值</div></div>
            <div class="detail-stat"><div class="ds-value">${d.fga}</div><div class="ds-label">总出手</div></div>
            <div class="detail-stat"><div class="ds-value">${d.fgm}</div><div class="ds-label">总命中</div></div>
        </div>
        <h4 style="color:#FDB927;font-size:14px;margin:16px 0 10px">📈 场均数据</h4>
        <div class="detail-stats-grid">
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.score, d.app))}</div><div class="ds-label">场均得分</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.reb, d.app))}</div><div class="ds-label">场均板</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.ast, d.app))}</div><div class="ds-label">场均助</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.stl, d.app))}</div><div class="ds-label">场均断</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.blk, d.app))}</div><div class="ds-label">场均帽</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.tov, d.app))}</div><div class="ds-label">场均失误</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.contribution, d.app))}</div><div class="ds-label">场均贡献</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.fga, d.app))}</div><div class="ds-label">场均出手</div></div>
            <div class="detail-stat"><div class="ds-value">${fmt2(avg(d.fgm, d.app))}</div><div class="ds-label">场均命中</div></div>
        </div>
        <h4 style="color:#FDB927;font-size:14px;margin:16px 0 10px">🎯 命中率</h4>
        <div class="detail-stats-grid">
            <div class="detail-stat"><div class="ds-value">${fgpct}%</div><div class="ds-label">总命中率</div></div>
            <div class="detail-stat"><div class="ds-value">${fg2pct}%</div><div class="ds-label">两分命中率</div></div>
            <div class="detail-stat"><div class="ds-value">${fg3pct}%</div><div class="ds-label">三分命中率</div></div>
            <div class="detail-stat"><div class="ds-value">${d.fg2m}/${d.fg2a}</div><div class="ds-label">两分</div></div>
            <div class="detail-stat"><div class="ds-value">${d.fg3m}/${d.fg3a}</div><div class="ds-label">三分</div></div>
            <div class="detail-stat"><div class="ds-value">${d.fgm}/${d.fga}</div><div class="ds-label">总投篮</div></div>
        </div>
        <div class="pf-links">
            <a class="pf-link pf-link-primary" href="player.html?p=${encodeURIComponent(playerLinkParam(d.player))}">📈 查看完整成绩单<span class="pf-arrow">→</span></a>
            <button type="button" class="pf-link" id="pfCopyLink"><span class="pf-ico">🔗</span>复制分享链接</button>
        </div>`;
    this._modalSeason = season || '';
    this.syncPlayerParam(d.player);
    document.getElementById('modalOverlay').style.display = 'flex';
    const copyBtn = document.getElementById('pfCopyLink');
    if (copyBtn) copyBtn.addEventListener('click', () => this.copyPlayerLink(d.player, copyBtn));
},

// ===== 成绩单深链(?p=球员[&s=届次]) =====
// replaceState 而非 pushState:翻弹窗不堆历史条目,后退键语义留给真实页面跳转。
syncPlayerParam(name) {
    try {
        const u = new URL(window.location.href);
        if (name) {
            // 写入地址栏的 ?p= 用拼音(微信才会把链接识别成可点的);
            // allData 查询早在 showPlayerDetail 入口就用真实球员名做完了。
            u.searchParams.set('p', playerLinkParam(name));
            const s = this._modalSeason || '';
            if (s) u.searchParams.set('s', s); else u.searchParams.delete('s');
        } else {
            u.searchParams.delete('p');
            u.searchParams.delete('s');
        }
        history.replaceState(null, '', u.toString());
    } catch (e) { /* 老环境静默降级,不影响弹窗本身 */ }
},

copyPlayerLink(name, btn) {
    const u = new URL(window.location.href);
    u.search = '';
    u.searchParams.set('p', playerLinkParam(name));
    const s = this._modalSeason || '';
    if (s) u.searchParams.set('s', s);
    const text = u.toString();
    // 就地反馈:按钮本身变绿打勾,1.8s 后还原。toast 照旧保留,
    // 因为它是站内统一的兜底通道(降级复制失败时也要说话)。
    const restore = () => {
        if (!btn) return;
        btn.disabled = false;
        btn.classList.remove('pf-link-done');
        btn.innerHTML = '<span class="pf-ico">🔗</span>复制分享链接';
    };
    const done = () => {
        showToast('🔗 分享链接已复制', 'success');
        if (!btn) return;
        btn.disabled = true;
        btn.classList.add('pf-link-done');
        btn.innerHTML = '<span class="pf-ico">✓</span>已复制';
        setTimeout(restore, 1800);
    };
    const fail = () => showToast('复制失败，请手动复制地址栏链接', 'error');
    // navigator.clipboard 仅安全上下文可用;file:// 或 http+IP 时降级 execCommand
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, () => { fallbackCopy(text) ? done() : fail(); });
    } else {
        fallbackCopy(text) ? done() : fail();
    }
},

applyDeepLink() {
    const sp = new URLSearchParams(window.location.search);
    const raw = (sp.get('p') || '').trim();
    if (!raw) return;
    const season = (sp.get('s') || '').trim();
    // 参数先解析回球员名(兼容旧中文链接 + 新拼音链接)
    const name = playerOfParam(raw);
    if (!name) {
        showToast(`未找到球员「${raw}」，可能链接已过期`, 'error', 4000);
        return;
    }
    // s 对不上该球员的届次(数据被删/链接抄错)→ 回落累计口径,不报错
    const hit = season ? allData.find(r => r.player === name && r.season === season) : null;
    this.showPlayerDetail(name, hit ? hit.season : '');
},

closeModal() {
    document.getElementById('modalOverlay').style.display = 'none';
    this.syncPlayerParam(null);
},

handleSort(col) {
    if (this.sort.col === col) this.sort.asc = !this.sort.asc;
    else { this.sort.col = col; this.sort.asc = false; }
    this.applyFilters();
},

exportCSV() {
    if (!this.filtered.length) { showToast('无数据可导出', 'error'); return; }
    const headers = ['届次','赛事','球员','出场数','得分','篮板','助攻','抢断','盖帽','失误','贡献值','总出手','总命中','两分出手','两分命中','三分出手','三分命中','总命中率%','两分命中率%','三分命中率%','场均得分','场均板','场均助'];
    const rows = this.filtered.map(d => csvRow([
        d.season, seriesNameOf(d.season), d.player,
        d.app, d.score, d.reb, d.ast, d.stl, d.blk, d.tov, d.contribution,
        d.fga, d.fgm, d.fg2a, d.fg2m, d.fg3a, d.fg3m,
        fmt2(computedFgPct(d)), fmt2(computedFg2Pct(d)), fmt2(computedFg3Pct(d)),
        fmt2(avgExact(d.score,d.app)), fmt2(avgExact(d.reb,d.app)), fmt2(avgExact(d.ast,d.app))
    ]));
    const csv = [csvRow(headers), ...rows].join('\r\n');   // RFC4180: CRLF 行结束
    const blob = new Blob(['﻿'+csv], {type:'text/csv;charset=utf-8'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `苍穹赛事数据_${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast(`📥 已导出 ${this.filtered.length} 条数据`, 'success');
},

exportAsJS() {
    if (!this.filtered.length) { showToast('❌ 无数据可导出', 'error'); return; }
    const keys = ['season','player','app','score','reb','ast','stl','blk','tov','contribution','fga','fgm','fg2a','fg2m','fg3a','fg3m','fgpct','fg2pct','fg3pct'];
    // 用 JSON.stringify 保证含引号/反斜杠/换行的球员名不会破坏语法
    const lines = this.filtered.map(d => {
        const obj = {};
        keys.forEach(k => { obj[k] = d[k] == null ? null : d[k]; });
        return '  ' + JSON.stringify(obj);
    });
    const code = `const MATCH_DATA = [\n${lines.join(',\n')}\n];`;
    const blob = new Blob([code], {type:'text/plain;charset=utf-8'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `match-data_${new Date().toISOString().slice(0,10)}.js`;
    a.click();
    showToast(`💾 已导出 ${this.filtered.length} 条数据`, 'success');
},

clearFilters() {
    // 保留赛季选择:「全部清除」清的是筛选条件,不应把用户从当前赛季踢到跨季视图
    const keepYear = this.filters.year || '';
    this.filters = { year:keepYear, season:'', appMin:'', appMax:'', avgMin:'', avgMax:'', fgpctMin:'', keyword:'', players:new Set(), preset:'all' };
    document.getElementById('filterSeason').value = '';
    document.getElementById('filterAppMin').value = '';
    document.getElementById('filterAppMax').value = '';
    document.getElementById('filterAvgMin').value = '';
    document.getElementById('filterAvgMax').value = '';
    document.getElementById('filterFgpctMin').value = '';
    document.getElementById('filterKeyword').value = '';
    this.renderShortcuts();
    this.populatePlayers();
    this.applyFilters();
},

applyPreset(preset) {
    this.filters.preset = resolvePresets().byId[preset] ? preset : 'all';
    this.renderShortcuts();
    this.applyFilters();
},

bindEvents() {
    // 赛季维度:换赛季 = 重定「本赛季」口径 + 重列届次下拉,故必须先刷新选项再查
    const ysel = document.getElementById('filterYear');
    if (ysel) ysel.addEventListener('change', e => {
        this.filters.year = e.target.value;
        this.filters.season = '';            // 旧选中届次可能不属于新赛季
        // 新赛季刚开场往往只办了一两届:按"届"聚合的口径(全勤/人均/纪录池)几乎
        // 必然为空。默认落到该赛季的主系列,至少"按场次"的榜单/极值还有可比对象。
        // 用户在下拉里主动选「全部赛季」('') 时不做任何自动改选。
        if (this.filters.year) {
            const ids = scopedSeasonIds(Object.assign({}, this.filters, { season: '' }));
            if (ids.length < 2) {
                const cnt = {};
                ids.forEach(sid => { const k = seriesKeyOf(sid); cnt[k] = (cnt[k] || 0) + 1; });
                const dominant = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a] || (a < b ? 1 : -1))[0];
                if (dominant) this.filters.season = 'series:' + dominant;
            }
        }
        this.renderSeasonYearOptions();
        this.populateSeasons();
        this.applyFilters();
        // 系列兜底后仍为空 → 该赛季样本不足以支撑任何聚合口径,退回全数据集并说明,
        // 避免整站(含纪录殿堂)呈现一片空白被误读成"没数据"
        if (this.filters.year && this.filtered.length === 0) {
            this.filters.year = '';
            this.filters.season = '';
            this.renderSeasonYearOptions();
            this.populateSeasons();
            this.applyFilters();
            showToast('该赛季样本过少,已切回全数据集口径', 'info');
        }
    });
    document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => this.switchView(b.dataset.view)));
    // 快捷按钮是动态渲染的(renderShortcuts),用事件委托避免重绘后监听丢失
    const chipBox = document.getElementById('shortcutChips');
    if (chipBox) chipBox.addEventListener('click', e => {
        const btn = e.target.closest('.chip-shortcut');
        if (btn) this.applyPreset(btn.dataset.preset);
    });

    document.getElementById('filterSeason').addEventListener('change', async e => {
        const sid = e.target.value;
        this.filters.season = sid;
        // series:X 是系列级筛选,不对应单个赛季文件,无需(也无法)按需加载
        if (sid && !sid.startsWith('series:') && !seasonCache[sid]) {
            const s = seasonById(sid);
            showLoadingIndicator(`加载 ${s && s.name ? s.name : sid} ...`);
            await loadSpecificSeason(sid);
            hideLoadingIndicator();
            rebuildAllData();
            this.populateSeasons();   // 内部会恢复 this.filters.season 的选中态
            this.populatePlayers();
        }
        this.applyFilters();
    });
    document.getElementById('filterAppMin').addEventListener('input', e => { this.filters.appMin = e.target.value; this.applyFilters(); });
    document.getElementById('filterAppMax').addEventListener('input', e => { this.filters.appMax = e.target.value; this.applyFilters(); });
    document.getElementById('filterAvgMin').addEventListener('input', e => { this.filters.avgMin = e.target.value; this.applyFilters(); });
    document.getElementById('filterAvgMax').addEventListener('input', e => { this.filters.avgMax = e.target.value; this.applyFilters(); });
    document.getElementById('filterFgpctMin').addEventListener('input', e => { this.filters.fgpctMin = e.target.value; this.applyFilters(); });
    let dt;
    document.getElementById('filterKeyword').addEventListener('input', e => {
        clearTimeout(dt);
        dt = setTimeout(() => { this.filters.keyword = e.target.value.trim(); this.applyFilters(); }, 200);
    });
    document.getElementById('btnClearFilter').addEventListener('click', () => this.clearFilters());
    const resetBtn = document.getElementById('btnResetAll');
    if (resetBtn) resetBtn.addEventListener('click', () => this.clearFilters());
    document.getElementById('btnExport').addEventListener('click', () => this.exportCSV());
    document.getElementById('modalClose').addEventListener('click', () => this.closeModal());
    document.getElementById('modalOverlay').addEventListener('click', e => { if (e.target === e.currentTarget) this.closeModal(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') this.closeModal(); });

    document.getElementById('playerChipList').addEventListener('click', e => {
        const btn = e.target.closest('.player-chip');
        if (!btn) return;
        const name = btn.dataset.player;
        if (this.filters.players.has(name)) this.filters.players.delete(name);
        else this.filters.players.add(name);
        this.applyFilters();
        this.populatePlayers();
    });

    // 折叠切换
    const fpTog = document.getElementById('fpToggle');
    if (fpTog) fpTog.addEventListener('click', () => this.togglePlayerPanel());

    // 已选球员 chip 支持点击 x 移除
    const sel = document.getElementById('fpSelected');
    if (sel) sel.addEventListener('click', e => {
        const chip = e.target.closest('.fp-selected-chip');
        if (!chip) return;
        const name = chip.dataset.player;
        this.filters.players.delete(name);
        this.applyFilters();
        this.populatePlayers();
    });

    // 搜索框(实时过滤 chip 列表)
    const fpSearchEl = document.getElementById('fpSearch');
    if (fpSearchEl) {
        let fpDt;
        fpSearchEl.addEventListener('input', () => {
            clearTimeout(fpDt);
            fpDt = setTimeout(() => this.populatePlayers(), 120);
        });
    }

    // 批量操作
    document.querySelectorAll('.fp-bulk').forEach(btn => btn.addEventListener('click', () => {
        const action = btn.dataset.action;
        const visibleNames = Array.from(document.querySelectorAll('#playerChipList .player-chip')).map(el => el.dataset.player);
        if (action === 'all') visibleNames.forEach(n => this.filters.players.add(n));
        else if (action === 'invert') visibleNames.forEach(n => {
            if (this.filters.players.has(n)) this.filters.players.delete(n);
            else this.filters.players.add(n);
        });
        else if (action === 'clear') this.filters.players.clear();
        this.applyFilters();
        this.populatePlayers();
    }));
    document.getElementById('afList').addEventListener('click', e => {
        const chip = e.target.closest('.af-chip');
        if (chip) this.removeFilter(chip.dataset.key);
    });

    const ps = document.getElementById('playerSort');
    if (ps) ps.addEventListener('change', () => this.renderPlayers());

    // 场均榜单最小届数门槛控件
    const msInput = document.getElementById('minSeasonsInput');
    if (msInput) {
        let msDt;
        msInput.addEventListener('input', () => {
            clearTimeout(msDt);
            msDt = setTimeout(() => this.setThreshold(msInput.value), 200);
        });
    }
    document.querySelectorAll('.tc-btn').forEach(b => b.addEventListener('click', () => {
        const delta = parseInt(b.dataset.delta) || 0;
        this.setThreshold(minSeasons + delta);
    }));

    // 明细模式(累计 / 场均)切换
    // ---- 事件委托:榜单行 / 表格行 / 球员卡片 / 纪录卡 打开详情(避免内联 onclick 拼接用户内容) ----
    const openDetail = (el) => {
        if (!el) return;
        if (el.dataset.idx != null) {
            this.showRowDetail(parseInt(el.dataset.idx));
        } else if (el.dataset.player) {   // 空字符串(样本不足的纪录卡)不可点
            this.showPlayerDetail(el.dataset.player, el.dataset.season || '');
        }
    };
    const bindOpenDetail = (rootSel, targetSel) => {
        const root = document.querySelector(rootSel);
        if (!root) return;
        root.addEventListener('click', e => openDetail(e.target.closest(targetSel)));
        root.addEventListener('keydown', e => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const el = e.target.closest(targetSel);
            if (el && (el.tabIndex >= 0)) { e.preventDefault(); openDetail(el); }
        });
    };
    bindOpenDetail('#viewOverview', '.board-row');
    bindOpenDetail('#dataBody',     '.data-row');
    bindOpenDetail('#playersGrid',  '.player-card');
    bindOpenDetail('#viewRecords',  '.record-card');

    // 运营看板「逐届规模趋势」柱条 → 下钻到该届(设置赛季筛选)
    // 用事件委托而非内联 onclick:season id 虽来自 manifest 可信,但保持一致的绑定风格
    const drillToSeason = (el) => {
        if (!el || !el.dataset.season) return;
        const sid = el.dataset.season;
        if (this.filters.season === sid) return;   // 已在该届,重复点击不做无谓重渲染
        this.filters.season = sid;
        const sel = document.getElementById('filterSeason');
        if (sel) sel.value = sid;
        this.applyFilters();
        showToast(`📅 已下钻到 ${seriesNameOf(sid) || ''} ${sid}`, 'info');
    };
    const opsTrend = document.getElementById('opsTrend');
    if (opsTrend) {
        opsTrend.addEventListener('click', e => drillToSeason(e.target.closest('.ops-col')));
        opsTrend.addEventListener('keydown', e => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const el = e.target.closest('.ops-col');
            if (el && el.tabIndex >= 0) { e.preventDefault(); drillToSeason(el); }
        });
    }

    // 表格排序 header 事件委托(只绑一次,不随 renderTable 重复)
    const tableHead = document.getElementById('tableHead');
    if (tableHead) {
        tableHead.addEventListener('click', e => {
            const th = e.target.closest('.sortable');
            if (th && th.dataset.col) this.handleSort(th.dataset.col);
        });
    }

    // 注意:两组按钮共用 .mode-btn 类名,必须按 data-mode 作用域过滤。
    // 否则点「按届分组」会把 detailMode 设成 undefined,表格整列变空。
    document.querySelectorAll('.mode-btn[data-mode]').forEach(b => b.addEventListener('click', () => {
        document.querySelectorAll('.mode-btn[data-mode]').forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        detailMode = b.dataset.mode;
        this.renderTable();
    }));

    // 按届分组开关
    const gOn  = document.getElementById('btnGroupOn');
    const gOff = document.getElementById('btnGroupOff');
    const applyGroup = (on) => {
        detailGroup = on;
        gOn.classList.toggle('active', on);
        gOff.classList.toggle('active', !on);
        this.page = 1;
        this.renderTable();
    };
    if (gOn && gOff) {
        gOn.addEventListener('click', () => applyGroup(true));
        gOff.addEventListener('click', () => applyGroup(false));
    }

    const zone = document.getElementById('importUploadZone');
    zone.addEventListener('click', () => document.getElementById('importFileInput').click());
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('drag-over'); const file = e.dataTransfer.files[0]; if (file) processImportFile(file); });
}
};

// ==================== 导入功能 ====================
// 模糊匹配键按长度降序预排:否则短键会截胡长键
//   实测:「三分出手数(场)」被短键「出手数」抢走 → fga(应为 fg3a);
//        「求和项:三分命中率」被「三分命中」抢走 → fg3m(应为 fg3pct)。
const FUZZY_KEYS = Object.keys(FIELDS_MAP).sort((a, b) => b.length - a.length);

function mapColumns(headers) {
  const mapping = {};          // 列名(原始) → 字段名 / null(忽略)
  const takenFields = new Set();
  // 单遍、按列原始顺序:精确命中优先,否则「最长键优先」模糊匹配。
  // 同一字段只认第一个命中的列(先到先得)——本站导出的 CSV 原始列永远
  // 排在派生列之前,因此回导时派生值不可能反向覆盖原始字段。
  headers.forEach(h => {
const hTrim = h.trim();
if (IMPORT_IGNORE.has(hTrim)) { mapping[h] = null; return; }
let field = FIELDS_MAP[hTrim] || null;
if (!field) {
  for (const key of FUZZY_KEYS) {
    if (hTrim.includes(key)) { field = FIELDS_MAP[key]; break; }
  }
}
if (field && !takenFields.has(field)) {
  mapping[h] = field;
  takenFields.add(field);
} else {
  mapping[h] = null;
}
  });
  return mapping;
}

function parsePctString(s) {
  if (s == null || s === '') return null;
  const str = String(s).trim();
  if (str.includes('#DIV') || str.toLowerCase().includes('nan')) return null;
  const num = parseFloat(str.replace('%',''));
  return isFinite(num) ? num : null;
}

function toNum(v) {
  if (v == null || v === '') return 0;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function convertRow(row, colMap, defaultSeason) {
  const result = {
season: defaultSeason || '',
player:'', app:0,
score:0, reb:0, ast:0, stl:0, blk:0, tov:0, contribution:0,
fga:0, fgm:0, fg2a:0, fg2m:0, fg3a:0, fg3m:0,
fgpct:null, fg2pct:null, fg3pct:null
  };
  for (const [colName, field] of Object.entries(colMap)) {
if (!field) continue;
const val = row[colName];
if (field === 'fgpct' || field === 'fg2pct' || field === 'fg3pct') result[field] = parsePctString(val);
else if (field === 'player' || field === 'season') result[field] = String(val || '').trim();
else result[field] = toNum(val);
  }
  return result;
}

function showImportModal() {
if (!window.XLSX) {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    s.onload = () => { document.getElementById('importOverlay').style.display = 'flex'; };
    s.onerror = () => { showToast('❌ SheetJS 库加载失败,请仅使用 CSV 格式', 'error', 5000); document.getElementById('importOverlay').style.display = 'flex'; };
    document.head.appendChild(s);
} else {
    document.getElementById('importOverlay').style.display = 'flex';
}
}
function closeImportModal() { document.getElementById('importOverlay').style.display = 'none'; }

function handleImportFile(input) { const file = input.files[0]; if (file) processImportFile(file); input.value = ''; }

function processImportFile(file) {
const ext = file.name.split('.').pop().toLowerCase();
if (!window.XLSX) { showToast('❌ 请等待 SheetJS 加载完成后再上传', 'error'); return; }
if (ext === 'csv') {
    const reader = new FileReader();
    reader.onload = e => parseSheetData(e.target.result, 'string');
    reader.readAsText(file, 'utf-8');
} else if (ext === 'xlsx' || ext === 'xls') {
    const reader = new FileReader();
    reader.onload = e => parseSheetData(e.target.result, 'array');
    reader.readAsArrayBuffer(file);
} else { showToast('❌ 不支持的文件格式', 'error'); }
}

// CSV / XLSX 走同一条 SheetJS 路径,正确处理 \r\n、跨行字段、"" 转义引号等边界
function parseSheetData(data, type) {
const wb  = XLSX.read(data, { type });
const ws  = wb.Sheets[wb.SheetNames[0]];
const json = XLSX.utils.sheet_to_json(ws, { defval: '' });
const headers = json.length > 0 ? Object.keys(json[0]) : [];
showImportPreview(headers, json);
}

function showImportPreview(headers, rows) {
const colMap = mapColumns(headers);
const mappingDiv = document.getElementById('mappingTable');
mappingDiv.innerHTML = headers.map(h => {
    const field = colMap[h];
    const status = field ? '✅ 已映射' : (IMPORT_IGNORE.has(h.trim()) ? '⏭ 派生列,自动忽略' : '❌ 未匹配');
    const fieldLabel = field ? field : '(忽略)';
    const required = ['player','app'].includes(field) ? ' *' : '';
    return `<div class="mapping-row"><span class="mp-src">${esc(h)}</span><span class="mp-arrow">→</span><span class="mp-dest">${esc(fieldLabel)}${required}</span><span class="mp-status">${status}</span></div>`;
}).join('');
document.getElementById('importMapping').style.display = 'block';

const seasonInput = document.getElementById('importSeason').value.trim();
const defaultSeason = seasonInput || ('S' + new Date().toISOString().slice(0,10).replace(/-/g,''));
importedRows = rows.map(row => convertRow(row, colMap, defaultSeason)).filter(r => r.player);

document.getElementById('previewCount').textContent = `共 ${importedRows.length} 条数据,预览前 10 行(将导入到届次: ${defaultSeason})`;
const previewKeys = ['season','player','app','score','reb','ast','stl','blk','tov','contribution','fgm','fga','fg3m','fgpct'];
document.getElementById('previewTable').innerHTML = `<thead><tr>${previewKeys.map(k => `<th>${k}</th>`).join('')}</tr></thead><tbody>${importedRows.slice(0,10).map(d => `<tr>${previewKeys.map(k => `<td>${esc(d[k])}</td>`).join('')}</tr>`).join('')}</tbody>`;
document.getElementById('importPreview').style.display = 'block';
document.getElementById('importActions').style.display = 'block';
}

function validateImportedRows() {
if (!importedRows.length) { showToast('❌ 无可导入数据', 'error'); return false; }
const missing = importedRows.filter(r => !r.player || !r.app);
if (missing.length === importedRows.length) {
    showToast('❌ 所有数据缺少必填字段(球员/出场数),请检查列名', 'error'); return false;
}
return true;
}

function downloadSeasonJson() {
if (!validateImportedRows()) return;
const seasonId = (importedSeasonId || document.getElementById('importSeason').value || importedRows[0].season || '').trim();
if (!seasonId) { showToast('❌ 请先在导入弹窗顶部填写届次 ID(如 L06)', 'error'); return; }
// 统一 rows 中的 season 字段
importedRows.forEach(r => { r.season = seasonId; });
// 生成 JS 文件(可通过 <script> 加载,file:// 打开也能用)
const jsonText = JSON.stringify(importedRows, null, 2);
const jsWrapped = `window.__SEASONS__ = window.__SEASONS__ || {};\nwindow.__SEASONS__.${seasonId} = ${jsonText};\n`;
const fileName = `${seasonId}.js`;
const blob = new Blob([jsWrapped], {type: 'text/javascript;charset=utf-8'});
const a = document.createElement('a');
a.href = URL.createObjectURL(blob);
a.download = fileName;
a.click();
// 计算 manifest 条目
const totalApps = importedRows.reduce((s,r) => s + (r.app||0), 0);
const entryObj = {
    id: seasonId,
    name: seasonId,
    type: 'league',
    playerCount: importedRows.length,
    totalApps: totalApps,
    file: fileName
};
document.getElementById('mtipFile').textContent = fileName;
document.getElementById('mtipEntry').textContent = JSON.stringify(entryObj, null, 2);
document.getElementById('importManifestTip').style.display = 'block';
showToast(`✅ 已生成 ${fileName} 供下载`, 'success', 4000);
}

function previewOnly() {
if (!validateImportedRows()) return;
saveImported(importedRows);
closeImportModal();
Q.refreshAll();
showToast(`🧪 已在本机加载 ${importedRows.length} 条(不影响仓库数据)`, 'info', 4000);
importedRows = [];
}

// 记录赛季 ID(下载 JSON 时使用)
document.getElementById('importSeason').addEventListener('input', e => {
importedSeasonId = e.target.value.trim();
});

window.Q = Q;   // 控制台调试/自动化测试入口
Q.init();

// ==================== 苍穹氛围层交互(纯增强,失败也不影响数据功能) ====================
(function initCqChrome() {
const bar = document.getElementById('cqScrollProgress');
const top = document.getElementById('cqBackTop');
let ticking = false;
// 用 rAF 节流:滚动进度条 + 返回顶部显隐共用一次计算
function update() {
    ticking = false;
    const doc = document.documentElement;
    const scrollable = doc.scrollHeight - window.innerHeight;
    const y = window.scrollY || doc.scrollTop || 0;
    if (bar) bar.style.width = (scrollable > 0 ? (y / scrollable) * 100 : 0) + '%';
    if (top) top.classList.toggle('show', y > 400);
}
function onScroll() {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
}
window.addEventListener('scroll', onScroll, { passive: true });
window.addEventListener('resize', onScroll, { passive: true });
update();
if (top) {
    top.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });
}
})();

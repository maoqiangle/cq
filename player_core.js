/* player_core.js — 球员成绩单的共享数据核心
 *
 * 为什么存在:成绩单页(player.html)与数据中心(match-data.html)的累计/场均/
 * 命中率必须逐位一致。两处各写一份聚合公式迟早漂移(命中率兜底、两位小数精度
 * 都是踩过坑的地方),所以把「纯数据逻辑」抽成本模块,由两边共同依赖。
 *
 * 约束:
 *  - 只依赖 data/manifest.js(window.__MANIFEST__)、data/*.js(window.__SEASONS__)
 *    与 data/honors.js(window.__HONORS__,由 tools/build_honors.py 从 data.js 提取),
 *    外加 localStorage 的本地临时导入(cq_season_data_v3),与数据中心同一数据真源。
 *  - 不碰 DOM、不依赖 Q/App,页面骨架自己渲染。
 *  - 改这里的算法前,先确认 match-data.html 内联的同名逻辑是否也要同步
 *    (弹窗 showPlayerDetail 目前保留独立实现,冒烟测试负责守住两边一致)。
 */
(function(global) {
    'use strict';

    const STORAGE_KEY = 'cq_season_data_v3'; // 与 match-data.html 保持一致
    const DATA_DIR = 'data';
    const FALLBACK_TONES = ['gold', 'purple', 'fire', 'cyan', 'green', 'orange', 'red'];
    const _ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => _ESC_MAP[c]);
    }

    // ---------- manifest ----------
    function loadManifest() {
        if (global.__MANIFEST__ && global.__MANIFEST__.seasons) {
            return Promise.resolve(global.__MANIFEST__);
        }
        return Promise.reject(new Error('manifest.js 未正确加载,请检查 data/manifest.js 是否存在'));
    }

    // 动态注入 <script> 加载单届数据(file:// 双击打开也生效,与数据中心同款方案)
    function loadSeason(manifest, seasonId) {
        return new Promise((resolve) => {
            if (global.__SEASONS__ && global.__SEASONS__[seasonId]) {
                return resolve(global.__SEASONS__[seasonId]);
            }
            const entry = manifest && manifest.seasons.find(s => s.id === seasonId);
            if (!entry) return resolve([]);
            const script = document.createElement('script');
            script.src = DATA_DIR + '/' + entry.file.replace(/\.json$/i, '.js');
            script.async = false;
            script.onload = () => resolve((global.__SEASONS__ || {})[seasonId] || []);
            script.onerror = () => {
                console.warn('加载 ' + entry.file + ' 失败');
                resolve([]);
            };
            document.head.appendChild(script);
        });
    }

    async function ensureAllLoaded(manifest) {
        const ids = manifest.seasons.map(s => s.id);
        const chunks = await Promise.all(ids.map(id => loadSeason(manifest, id)));
        return chunks.flat();
    }

    // 本地临时导入覆盖正式数据同 key 记录(与数据中心 rebuildAllData 同规则)
    function mergeLocal(seasonsRows) {
        let stored = [];
        try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch (e) { stored = []; }
        const merged = new Map();
        const put = r => { if (r && r.season != null && r.player) merged.set(r.season + '|' + r.player, r); };
        seasonsRows.forEach(put);
        stored.forEach(put);
        return [...merged.values()];
    }

    // ---------- 纯数字工具(与 match-data.html 逐项对齐) ----------
    // 命中率兜底:字段缺失/#DIV/0! 时用 命中/出手 反算
    function safePct(pctVal, made, attempted) {
        const p = parseFloat(pctVal);
        if (isFinite(p) && p >= 0) return p;
        if (attempted > 0) return Math.round(made / attempted * 10000) / 100;
        return 0;
    }

    function computedFgPct(d) { return safePct(d.fgpct, d.fgm, d.fga); }

    function computedFg2Pct(d) { return safePct(d.fg2pct, d.fg2m, d.fg2a); }

    function computedFg3Pct(d) { return safePct(d.fg3pct, d.fg3m, d.fg3a); }

    // 展示用场均(2 位小数);判定/极值比较在各自页面另有约定,这里只服务展示
    function avg(v, app) { return app > 0 ? Math.round(v / app * 100) / 100 : 0; }
    // 完整精度场均:环比涨跌的差值判定用它(先舍再做差会把 0.004 的真涨抹平成 0.00)
    function avgExact(v, app) { return app > 0 ? v / app : 0; }

    function fmt2(v) { const n = Number(v); return (isFinite(n) ? n : 0).toFixed(2); }

    const AGG_KEYS = ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution',
        'fga', 'fgm', 'fg2a', 'fg2m', 'fg3a', 'fg3m', 'app'
    ];

    // 与 showPlayerDetail 完全同源的求和聚合(缺失字段按 0 处理)
    function aggSum(rows) {
        return rows.reduce((acc, r) => {
            AGG_KEYS.forEach(k => { acc[k] += (r[k] || 0); });
            return acc;
        }, AGG_KEYS.reduce((o, k) => (o[k] = 0, o), {}));
    }

    // ---------- 系列 / 赛季元数据 ----------
    function seriesKeyOf(sid) {
        const m = /^([A-Za-z]+)/.exec(sid || '');
        return m ? m[1].toUpperCase() : '';
    }

    function manifestSeries(manifest) { return (manifest && manifest.series) || {}; }

    function seriesMeta(manifest, key) {
        const m = manifestSeries(manifest);
        if (m[key]) return m[key];
        const first = ((manifest && manifest.seasons) || []).filter(s => seriesKeyOf(s.id) === key)[0];
        return {
            name: first ? (first.name || key) : key,
            tone: FALLBACK_TONES[Math.max(0, Object.keys(m).indexOf(key)) % FALLBACK_TONES.length]
        };
    }

    function seasonById(manifest, sid) {
        if (!manifest || !manifest.seasons) return null;
        return manifest.seasons.find(s => s.id === sid) || null;
    }
    // 徽章配色 class:tone 来自 manifest 白名单,不含用户输入,可安全进 class
    function badgeSeriesClass(manifest, sid) {
        const key = seriesKeyOf(sid);
        if (!key) return '';
        const tone = (manifestSeries(manifest)[key] || {}).tone;
        return tone ? ' sb-' + tone : '';
    }
    // 时间序以 manifest.seasons 数组顺序为准(编号混用 S/L/Q,字符串序会判错);
    // 清单外的本地临时导入返回 -1,排最前。
    function seasonRank(manifest, sid) {
        const seasons = (manifest && manifest.seasons) || null;
        if (!seasons) return 0;
        const i = seasons.findIndex(s => s.id === sid);
        return i >= 0 ? i : -1;
    }

    // ---------- 赛季荣誉(data/honors.js) ----------
    // 荣誉榜的真源是 data.js 的 CLUB_DATA.honors(由外部定时任务刷新),
    // data/honors.js 只是 tools/build_honors.py 提取出来的搬运件。这里负责
    // 「荣誉表口径」→「名册口径」的翻译:届号归一、别名映射、字段拆人。
    //
    // 别名映射由老板 2026-12-03 拍板,只存在于荣誉表里,不进名册、不进赛季数据。
    // 白清枚(L04 亚军名单)名册查无对应 → 刻意不映射,不编造归属;该名字不会
    // 出现在任何成绩单上(成绩单按名册球员名渲染)。
    const HONOR_ALIASES = { 'vote': 'Veto', '包子': '小包子', '村长': '周阳廷', '宫城': '宫城良田' };
    const HONOR_RANKS = { '🏆 冠军': '冠军', '🥈 亚军': '亚军', '🥉 季军': '季军' };
    // 只取「代表一个球员」的字段;标签沿用 data.js honors.columns 的权威表头措辞,
    // 与首页荣誉榜同一口径。字段顺序即卡片上的展示顺序。
    // 刻意排除的字段都不是人名,不进卡片:
    //   cup.ring「冠军戒指」        = 1956 勇士 这类 NBA 主题戒指名
    //   allstar.champions「获胜战队」= 🏆 雷队 这类战队名
    //   allstar.honor「荣誉时刻」    = 🎖️ 拉塞尔名人堂戒指 这类奖项名
    const HONOR_FIELDS = {
        cup: [
            ['champions', '冠军'],
            ['captain', '队长'],
            ['mvp', 'FMVP']
        ],
        allstar: [
            ['members', '冠军成员'],
            ['mvp', 'MVP'],
            ['three', '三分王'],
            ['one', '单挑王']
        ],
        league: [
                ['players', '']
            ] // 联赛的荣誉本体是 rank(冠军/亚军/季军)
    };

    // 荣誉表姓名写法比名册花:「村长△ (FMVP)」「🏆 雷队」混在一格里。
    // 剥掉 emoji/装饰符/括号注记还原净姓名,并拆出两种注记:
    //   △/▲ = 队长 —— 不是 FMVP!数据铁证(2026-12-03):△ 跨冠/亚/季军每队恒 1 人
    //   (FMVP 只评冠军队),且「小虫△，包子 (FMVP)」里两者分属不同人;站点
    //   style.css 的 .players .captain-mark::after{content:'👑'} 同样是队长语义。
    //   (FMVP) 显式括号注记 = 总决赛 MVP,仅此一种来源。
    // 拼成「亚军·队长」「冠军·FMVP」这类复合标签。
    const HONOR_NOISE = /[\u25b3\u25b2\u2605\u2606\uff0a*\ufe0f\u200b\u200d\s\u3000\u00a0]/g;

    function honorNamePart(raw) {
        const s = String(raw == null ? '' : raw);
        const captain = /[\u25b3\u25b2]/.test(s);
        const fmvp = /FMVP/i.test(s);
        let name = s.replace(/[\uff08(][^\uff08()\uff09]*[)\uff09]/g, ' ').replace(HONOR_NOISE, '');
        name = name.replace(/^[^\w\u4e00-\u9fa5]+|[^\w\u4e00-\u9fa5]+$/g, '');
        return { name: HONOR_ALIASES[name] || name, captain, fmvp };
    }

    function honorNamesOf(raw) {
        return String(raw == null ? '' : raw)
            .split(/[，,、;；/]+/)
            .map(honorNamePart)
            .filter(x => x.name && x.name !== '-' && !/队$/.test(x.name))
            .map(x => ({ name: x.name, captain: x.captain, fmvp: x.fmvp }));
    }

    // 荣誉表写「L4」,manifest 的 id 是「L04」→ 按「系列字母 + 去零编号」配对。
    // 映射表在 loadHonors 里随 manifest 一起建,buildHonors 只做查表。
    function seasonKeyIndex(manifest) {
        const idx = {};
        ((manifest && manifest.seasons) || []).forEach(s => {
            const m = /^([A-Za-z]+)0*(\d+)$/.exec(s.id || '');
            if (m) idx[m[1].toUpperCase() + m[2]] = s.id;
        });
        return idx;
    }

    function loadHonors(manifest) {
        const src = global.__HONORS__;
        if (!src) return { bySeason: {}, byPlayer: {}, missing: [], seasonYear: '', ready: false };
        const keyIdx = seasonKeyIndex(manifest);
        // 每个系列在 manifest 里已注册的最大届号,用来区分「历史届(正常)」和
        // 「数据入库滞后(异常,该告警)」:S 系列注册到 S40,荣誉表出现 S41 才是问题。
        const maxNum = {};
        ((manifest && manifest.seasons) || []).forEach(s => {
            const m = /^([A-Za-z]+)0*(\d+)$/.exec(s.id || '');
            if (m) {
                const k = m[1].toUpperCase(),
                    n = parseInt(m[2], 10);
                if (!(k in maxNum) || n > maxNum[k]) maxNum[k] = n;
            }
        });
        const yearOf = {};
        ((manifest && manifest.seasons) || []).forEach(s => { yearOf[s.id] = s.seasonYear || ''; });
        const latestYear = (manifest && manifest.latestSeasonYear) || '';
        const bySeason = {};
        const byPlayer = {};
        const missing = [];
        Object.keys(HONOR_FIELDS).forEach(kind => {
            const rows = (src[kind] || {}).data || [];
            rows.forEach(row => {
                const m = /^\s*([A-Za-z]+)\s*0*(\d+)/.exec(String(row.season || ''));
                if (!m) return;
                const sid = keyIdx[m[1].toUpperCase() + m[2]];
                // 口径:只认当前赛季(老板拍板 A)。届号在 manifest 里但赛季年份不同 → 跳过;
                // 届号不在 manifest:历史届(S1-S28 等,定时任务保留的全量荣誉)静默跳过,
                // 只有「比该系列已注册的最大届号还新」的届(数据入库滞后)才计入 missing 告警。
                if (!sid) {
                    const series = m[1].toUpperCase(),
                        num = parseInt(m[2], 10);
                    if (num > (maxNum[series] || 0)) missing.push(kind + ' ' + row.season);
                    return;
                }
                if (latestYear && yearOf[sid] !== latestYear) return;
                const list = bySeason[sid] || (bySeason[sid] = []);
                (HONOR_FIELDS[kind] || []).forEach(pair => {
                    const field = pair[0],
                        baseTag = pair[1];
                    honorNamesOf(row[field]).forEach(p => {
                        let tag = baseTag;
                        if (kind === 'league') tag = HONOR_RANKS[row.rank] || String(row.rank || '').trim();
                        if (!tag) return;
                        if (p.captain && !/队长/.test(tag)) tag += '·队长';
                        if (p.fmvp && !/FMVP/.test(tag)) tag += '·FMVP';
                        list.push({ name: p.name, sid, kind, tag, date: row.date || row.year || '' });
                        (byPlayer[p.name] || (byPlayer[p.name] = [])).push({
                            sid,
                            kind,
                            tag,
                            date: row.date || row.year || ''
                        });
                    });
                });
            });
        });
        return { bySeason, byPlayer, missing, seasonYear: latestYear, ready: true };
    }

    // 该球员当前赛季荣誉,按 manifest 时间序 + 字段顺序排列,同名同标签去重。
    function honorsForPlayer(honors, name, manifest) {
        const list = (honors && honors.byPlayer || {})[name] || [];
        const seen = {};
        const out = [];
        list.forEach(h => {
            const key = h.sid + '|' + h.tag;
            if (seen[key]) return;
            seen[key] = 1;
            out.push(h);
        });
        return out.sort((a, b) => seasonRank(manifest, a.sid) - seasonRank(manifest, b.sid));
    }

    // ---------- 成绩单装配 ----------
    // scope 固定用全量 allData:成绩单是「分享物」,不受数据中心即时筛选影响,
    // 深链落到任何人口中都应该是同一张表(弹窗的口径跟随筛选,是刻意不同的产品行为)。
    function buildReport(allRows, manifest, name) {
        const rows = allRows.filter(r => r.player === name);
        if (!rows.length) return null;
        const agg = aggSum(rows);
        const byRank = rows.slice().sort((a, b) => seasonRank(manifest, a.season) - seasonRank(manifest, b.season));
        const seriesKeys = [];
        rows.forEach(r => {
            const k = seriesKeyOf(r.season);
            if (k && seriesKeys.indexOf(k) < 0) seriesKeys.push(k);
        });
        return { name, rows, agg, byRank, seriesKeys };
    }

    global.QPlayerCore = {
        STORAGE_KEY,
        AGG_KEYS,
        esc,
        loadManifest,
        ensureAllLoaded,
        mergeLocal,
        safePct,
        computedFgPct,
        computedFg2Pct,
        computedFg3Pct,
        avg,
        avgExact,
        fmt2,
        aggSum,
        seriesKeyOf,
        seriesMeta,
        seasonById,
        badgeSeriesClass,
        seasonRank,
        buildReport,
        loadHonors,
        honorsForPlayer
    };
})(window);
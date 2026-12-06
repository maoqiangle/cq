/* player_core.js — 球员成绩单的共享数据核心
 *
 * 为什么存在:成绩单页(player.html)与数据中心(match-data.html)的累计/场均/
 * 命中率必须逐位一致。两处各写一份聚合公式迟早漂移(命中率兜底、两位小数精度
 * 都是踩过坑的地方),所以把「纯数据逻辑」抽成本模块,由两边共同依赖。
 */

(function(global) {
    'use strict';

    const STORAGE_KEY = 'cq_season_data_v3'; // 与 match-data.html 保持一致
    const DATA_DIR = 'data';

    // 官方配色白名单
    const FALLBACK_TONES = ['gold', 'purple', 'fire', 'cyan', 'green', 'orange', 'red'];

    // 核心修复：系列 → 色调的内置兜底映射
    // S苍穹杯: 金色, L联赛3V3: 红色, Q全明星: 紫色 (与官网一致)
    const SERIES_TONE_MAP = {
        'S': 'gold',
        'L': 'fire',
        'Q': 'purple'
    };

    const _ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => _ESC_MAP[c]);
    }

    // ---------- 分享链接的拼音 slug ----------
    const _HANZI_PINYIN = (() => {
        const raw = '小xiao雷lei皮pi鞋xie卡ka戴dai琪qi轩xuan闪shan电dian侠xia妃fei子zi吹chui杨yang大da秦qin三san猪zhu得de分fen王wang牧mu师shi撸lu十shi虫chong玫mei瑰gui魔mo正zheng经jing喵miao蓝lan莓mei少shao女nv阿a哲zhe文wen公gong俏qiao雨yu拉la瓦wa妖yao刀dao姬ji黑hei猫mao打da铁tie底di角jiao李li龙long熊xiong曾zeng婉wan之zhi林lin北bei九jiu日ri碌lu柚you特te宁ning老lao鱼yu干gan夜ye店dian登deng陶tao泽ze如ru石shi头tou长chang沙sha冠guan希xi幕mu落luo峰feng初chu心xin格ge里li芬fen包bao周zhou阳yang廷ting煤mei板ban男nan摩mo天tian轮lun细xi白bai迪di琴qin佐zuo骚sao韦wei青qing海hai洋yang朱zhu竹zhu清qing布bu兰lan妮ni意yi识shi可ke乐le凳deng云yun帆fan记ji修xiu果guo杜du旭xu宫gong城cheng良liang田tian汐xi若ruo妋you不bu人ren水shui享xiang诺nuo比bi';
        const map = {};
        for (const m of raw.matchAll(/([\u4e00-\u9fa5])([a-z]+)/g)) map[m[1]] = m[2];
        return map;
    })();

    function _hanziToPinyin(name) {
        let out = '';
        for (const ch of String(name || '')) {
            if (/[\u4e00-\u9fa5]/.test(ch)) {
                const py = _HANZI_PINYIN[ch];
                if (!py) return '';
                out += py;
            } else if (/[A-Za-z0-9]/.test(ch)) {
                out += ch.toLowerCase();
            }
        }
        return out;
    }

    function playerSlugMaps(roster) {
        const byName = {};
        const bySlug = {};
        const dead = new Set();
        for (const p of roster || []) {
            const name = String(p.name || '').trim();
            if (!name || byName[name]) continue;
            byName[name] = name;
            const py = _hanziToPinyin(name);
            if (!py) continue;
            const key = py.toLowerCase();
            if (bySlug[key] && bySlug[key] !== name) { dead.add(key); continue; }
            bySlug[key] = name;
        }
        for (const d of dead) delete bySlug[d];
        return { byName, bySlug };
    }

    function slugOf(name, maps) {
        const py = _hanziToPinyin(name);
        if (py && maps && maps.bySlug && maps.bySlug[py.toLowerCase()] === String(name || '').trim()) return py;
        return name;
    }

    function resolvePlayerParam(value, maps) {
        if (!value) return null;
        if (maps && maps.byName[value]) return maps.byName[value];
        if (maps && maps.bySlug) {
            const hit = maps.bySlug[String(value).toLowerCase()];
            if (hit) return hit;
        }
        return null;
    }

    // ---------- manifest ----------
    function loadManifest() {
        if (global.__MANIFEST__ && global.__MANIFEST__.seasons) {
            return Promise.resolve(global.__MANIFEST__);
        }
        return Promise.reject(new Error('manifest.js 未正确加载,请检查 data/manifest.js 是否存在'));
    }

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

    function mergeLocal(seasonsRows) {
        let stored = [];
        try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch (e) { stored = []; }
        const merged = new Map();
        const put = r => { if (r && r.season != null && r.player) merged.set(r.season + '|' + r.player, r); };
        seasonsRows.forEach(put);
        stored.forEach(put);
        return [...merged.values()];
    }

    // ---------- 纯数字工具 ----------
    function safePct(pctVal, made, attempted) {
        const p = parseFloat(pctVal);
        if (isFinite(p) && p >= 0) return p;
        if (attempted > 0) return Math.round(made / attempted * 10000) / 100;
        return 0;
    }

    function computedFgPct(d) { return safePct(d.fgpct, d.fgm, d.fga); }

    function computedFg2Pct(d) { return safePct(d.fg2pct, d.fg2m, d.fg2a); }

    function computedFg3Pct(d) { return safePct(d.fg3pct, d.fg3m, d.fg3a); }

    function avg(v, app) { return app > 0 ? Math.round(v / app * 100) / 100 : 0; }

    function avgExact(v, app) { return app > 0 ? v / app : 0; }

    function fmt2(v) { const n = Number(v); return (isFinite(n) ? n : 0).toFixed(2); }

    const AGG_KEYS = ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution',
        'fga', 'fgm', 'fg2a', 'fg2m', 'fg3a', 'fg3m', 'app'
    ];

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

    // 【修复：去掉了未定义的 resolveSeriesTone，统一在这里处理 tone】
    function seriesMeta(manifest, key) {
        const m = manifestSeries(manifest);
        const base = m[key] || {};

        let name = base.name;
        if (!name) {
            const first = ((manifest && manifest.seasons) || [])
                .filter(s => seriesKeyOf(s.id) === key)[0];
            name = first ? (first.name || key) : key;
        }

        const KNOWN = new Set(FALLBACK_TONES);
        let tone = base.tone;
        if (tone && !KNOWN.has(tone)) tone = '';

        if (!tone) {
            tone = SERIES_TONE_MAP[key] ||
                FALLBACK_TONES[Math.max(0, Object.keys(m).indexOf(key)) % FALLBACK_TONES.length];
        }
        return { name, tone };
    }

    function seasonById(manifest, sid) {
        if (!manifest || !manifest.seasons) return null;
        return manifest.seasons.find(s => s.id === sid) || null;
    }

    // 【修复：直接复用 seriesMeta 拿 tone，清理重复的 if 逻辑】
    function badgeSeriesClass(manifest, sid) {
        const key = seriesKeyOf(sid);
        if (!key) return '';
        const { tone } = seriesMeta(manifest, key);
        return ' sb-' + tone;
    }

    function seasonRank(manifest, sid) {
        const seasons = (manifest && manifest.seasons) || null;
        if (!seasons) return 0;
        const i = seasons.findIndex(s => s.id === sid);
        return i >= 0 ? i : -1;
    }

    // ---------- 赛季荣誉(data/honors.js) ----------
    const HONOR_ALIASES = { 'vote': 'Veto', '包子': '小包子', '村长': '周阳廷', '宫城': '宫城良田' };
    const HONOR_RANKS = { '🏆 冠军': '冠军', '🥈 亚军': '亚军', '🥉 季军': '季军' };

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
        ]
    };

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

    // ---------- 场均排名 ----------
    const RANK_MIN_SEASONS = 10;
    const RANK_FIELDS = ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution', 'fga', 'fgm'];

    function aggregateByPlayer(allRows) {
        const map = {};
        (allRows || []).forEach(r => {
            if (!r || !r.player) return;
            let p = map[r.player];
            if (!p) {
                p = map[r.player] = { player: r.player, seasons: new Set() };
                AGG_KEYS.forEach(k => { p[k] = 0; });
            }
            p.seasons.add(r.season);
            AGG_KEYS.forEach(k => { p[k] += (r[k] || 0); });
        });
        return Object.keys(map).map(k => {
            const p = map[k];
            const o = { player: p.player, seasonCount: p.seasons.size };
            AGG_KEYS.forEach(key => { o[key] = p[key]; });
            return o;
        });
    }

    function rankPool(allRows, minS) {
        return aggregateByPlayer(allRows).filter(p => p.seasonCount >= minS);
    }

    const RANK_ASC_FIELDS = { tov: true };

    function avgRankMaps(pool) {
        const out = {};
        RANK_FIELDS.forEach(f => {
            const asc = !!RANK_ASC_FIELDS[f];
            const q = pool.map(p => ({ player: p.player, v: Math.round(avgExact(p[f], p.app) * 100) / 100 }))
                .sort((a, b) => asc ? a.v - b.v : b.v - a.v);
            const m = {};
            q.forEach((x, i) => {
                m[x.player] = (i > 0 && q[i - 1].v === x.v) ? m[q[i - 1].player] : i + 1;
            });
            out[f] = m;
        });
        return out;
    }

    // ---------- 成绩单装配 ----------
    function buildReport(allRows, manifest, name) {
        /* player_core.js — 球员成绩单的共享数据核心
         *
         * 为什么存在:成绩单页(player.html)与数据中心(match-data.html)的累计/场均/
         * 命中率必须逐位一致。两处各写一份聚合公式迟早漂移(命中率兜底、两位小数精度
         * 都是踩过坑的地方),所以把「纯数据逻辑」抽成本模块,由两边共同依赖。
         */

        (function(global) {
            'use strict';

            const STORAGE_KEY = 'cq_season_data_v3'; // 与 match-data.html 保持一致
            const DATA_DIR = 'data';

            // 官方配色白名单
            const FALLBACK_TONES = ['gold', 'purple', 'fire', 'cyan', 'green', 'orange', 'red'];

            // 核心修复：系列 → 色调的内置兜底映射
            // S苍穹杯: 金色, L联赛3V3: 红色, Q全明星: 紫色 (与官网一致)
            const SERIES_TONE_MAP = {
                'S': 'gold',
                'L': 'fire',
                'Q': 'purple'
            };

            const _ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

            function esc(s) {
                return String(s == null ? '' : s).replace(/[&<>"']/g, c => _ESC_MAP[c]);
            }

            // ---------- 分享链接的拼音 slug ----------
            const _HANZI_PINYIN = (() => {
                const raw = '小xiao雷lei皮pi鞋xie卡ka戴dai琪qi轩xuan闪shan电dian侠xia妃fei子zi吹chui杨yang大da秦qin三san猪zhu得de分fen王wang牧mu师shi撸lu十shi虫chong玫mei瑰gui魔mo正zheng经jing喵miao蓝lan莓mei少shao女nv阿a哲zhe文wen公gong俏qiao雨yu拉la瓦wa妖yao刀dao姬ji黑hei猫mao打da铁tie底di角jiao李li龙long熊xiong曾zeng婉wan之zhi林lin北bei九jiu日ri碌lu柚you特te宁ning老lao鱼yu干gan夜ye店dian登deng陶tao泽ze如ru石shi头tou长chang沙sha冠guan希xi幕mu落luo峰feng初chu心xin格ge里li芬fen包bao周zhou阳yang廷ting煤mei板ban男nan摩mo天tian轮lun细xi白bai迪di琴qin佐zuo骚sao韦wei青qing海hai洋yang朱zhu竹zhu清qing布bu兰lan妮ni意yi识shi可ke乐le凳deng云yun帆fan记ji修xiu果guo杜du旭xu宫gong城cheng良liang田tian汐xi若ruo妋you不bu人ren水shui享xiang诺nuo比bi';
                const map = {};
                for (const m of raw.matchAll(/([\u4e00-\u9fa5])([a-z]+)/g)) map[m[1]] = m[2];
                return map;
            })();

            function _hanziToPinyin(name) {
                let out = '';
                for (const ch of String(name || '')) {
                    if (/[\u4e00-\u9fa5]/.test(ch)) {
                        const py = _HANZI_PINYIN[ch];
                        if (!py) return '';
                        out += py;
                    } else if (/[A-Za-z0-9]/.test(ch)) {
                        out += ch.toLowerCase();
                    }
                }
                return out;
            }

            function playerSlugMaps(roster) {
                const byName = {};
                const bySlug = {};
                const dead = new Set();
                for (const p of roster || []) {
                    const name = String(p.name || '').trim();
                    if (!name || byName[name]) continue;
                    byName[name] = name;
                    const py = _hanziToPinyin(name);
                    if (!py) continue;
                    const key = py.toLowerCase();
                    if (bySlug[key] && bySlug[key] !== name) { dead.add(key); continue; }
                    bySlug[key] = name;
                }
                for (const d of dead) delete bySlug[d];
                return { byName, bySlug };
            }

            function slugOf(name, maps) {
                const py = _hanziToPinyin(name);
                if (py && maps && maps.bySlug && maps.bySlug[py.toLowerCase()] === String(name || '').trim()) return py;
                return name;
            }

            function resolvePlayerParam(value, maps) {
                if (!value) return null;
                if (maps && maps.byName[value]) return maps.byName[value];
                if (maps && maps.bySlug) {
                    const hit = maps.bySlug[String(value).toLowerCase()];
                    if (hit) return hit;
                }
                return null;
            }

            // ---------- manifest ----------
            function loadManifest() {
                if (global.__MANIFEST__ && global.__MANIFEST__.seasons) {
                    return Promise.resolve(global.__MANIFEST__);
                }
                return Promise.reject(new Error('manifest.js 未正确加载,请检查 data/manifest.js 是否存在'));
            }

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

            function mergeLocal(seasonsRows) {
                let stored = [];
                try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch (e) { stored = []; }
                const merged = new Map();
                const put = r => { if (r && r.season != null && r.player) merged.set(r.season + '|' + r.player, r); };
                seasonsRows.forEach(put);
                stored.forEach(put);
                return [...merged.values()];
            }

            // ---------- 纯数字工具 ----------
            function safePct(pctVal, made, attempted) {
                const p = parseFloat(pctVal);
                if (isFinite(p) && p >= 0) return p;
                if (attempted > 0) return Math.round(made / attempted * 10000) / 100;
                return 0;
            }

            function computedFgPct(d) { return safePct(d.fgpct, d.fgm, d.fga); }

            function computedFg2Pct(d) { return safePct(d.fg2pct, d.fg2m, d.fg2a); }

            function computedFg3Pct(d) { return safePct(d.fg3pct, d.fg3m, d.fg3a); }

            function avg(v, app) { return app > 0 ? Math.round(v / app * 100) / 100 : 0; }

            function avgExact(v, app) { return app > 0 ? v / app : 0; }

            function fmt2(v) { const n = Number(v); return (isFinite(n) ? n : 0).toFixed(2); }

            const AGG_KEYS = ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution',
                'fga', 'fgm', 'fg2a', 'fg2m', 'fg3a', 'fg3m', 'app'
            ];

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

            // 【修复：去掉了未定义的 resolveSeriesTone，统一在这里处理 tone】
            function seriesMeta(manifest, key) {
                const m = manifestSeries(manifest);
                const base = m[key] || {};

                let name = base.name;
                if (!name) {
                    const first = ((manifest && manifest.seasons) || [])
                        .filter(s => seriesKeyOf(s.id) === key)[0];
                    name = first ? (first.name || key) : key;
                }

                const KNOWN = new Set(FALLBACK_TONES);
                let tone = base.tone;
                if (tone && !KNOWN.has(tone)) tone = '';

                if (!tone) {
                    tone = SERIES_TONE_MAP[key] ||
                        FALLBACK_TONES[Math.max(0, Object.keys(m).indexOf(key)) % FALLBACK_TONES.length];
                }
                return { name, tone };
            }

            function seasonById(manifest, sid) {
                if (!manifest || !manifest.seasons) return null;
                return manifest.seasons.find(s => s.id === sid) || null;
            }

            // 【修复：直接复用 seriesMeta 拿 tone，清理重复的 if 逻辑】
            function badgeSeriesClass(manifest, sid) {
                const key = seriesKeyOf(sid);
                if (!key) return '';
                const { tone } = seriesMeta(manifest, key);
                return ' sb-' + tone;
            }

            function seasonRank(manifest, sid) {
                const seasons = (manifest && manifest.seasons) || null;
                if (!seasons) return 0;
                const i = seasons.findIndex(s => s.id === sid);
                return i >= 0 ? i : -1;
            }

            // ---------- 赛季荣誉(data/honors.js) ----------
            const HONOR_ALIASES = { 'vote': 'Veto', '包子': '小包子', '村长': '周阳廷', '宫城': '宫城良田' };
            const HONOR_RANKS = { '🏆 冠军': '冠军', '🥈 亚军': '亚军', '🥉 季军': '季军' };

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
                ]
            };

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

            // ---------- 场均排名 ----------
            const RANK_MIN_SEASONS = 10;
            const RANK_FIELDS = ['score', 'reb', 'ast', 'stl', 'blk', 'tov', 'contribution', 'fga', 'fgm'];

            function aggregateByPlayer(allRows) {
                const map = {};
                (allRows || []).forEach(r => {
                    if (!r || !r.player) return;
                    let p = map[r.player];
                    if (!p) {
                        p = map[r.player] = { player: r.player, seasons: new Set() };
                        AGG_KEYS.forEach(k => { p[k] = 0; });
                    }
                    p.seasons.add(r.season);
                    AGG_KEYS.forEach(k => { p[k] += (r[k] || 0); });
                });
                return Object.keys(map).map(k => {
                    const p = map[k];
                    const o = { player: p.player, seasonCount: p.seasons.size };
                    AGG_KEYS.forEach(key => { o[key] = p[key]; });
                    return o;
                });
            }

            function rankPool(allRows, minS) {
                return aggregateByPlayer(allRows).filter(p => p.seasonCount >= minS);
            }

            const RANK_ASC_FIELDS = { tov: true };

            function avgRankMaps(pool) {
                const out = {};
                RANK_FIELDS.forEach(f => {
                    const asc = !!RANK_ASC_FIELDS[f];
                    const q = pool.map(p => ({ player: p.player, v: Math.round(avgExact(p[f], p.app) * 100) / 100 }))
                        .sort((a, b) => asc ? a.v - b.v : b.v - a.v);
                    const m = {};
                    q.forEach((x, i) => {
                        m[x.player] = (i > 0 && q[i - 1].v === x.v) ? m[q[i - 1].player] : i + 1;
                    });
                    out[f] = m;
                });
                return out;
            }

            // ---------- 成绩单装配 ----------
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
                honorsForPlayer,
                RANK_MIN_SEASONS,
                RANK_FIELDS,
                RANK_ASC_FIELDS,
                rankPool,
                avgRankMaps,
                playerSlugMaps,
                slugOf,
                resolvePlayerParam,
                aggregateByPlayer
            };
        })(window);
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
        honorsForPlayer,
        RANK_MIN_SEASONS,
        RANK_FIELDS,
        RANK_ASC_FIELDS,
        rankPool,
        avgRankMaps,
        playerSlugMaps,
        slugOf,
        resolvePlayerParam,
        aggregateByPlayer
    };
})(window);
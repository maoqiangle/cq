#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_data.py —— 唯一真源 source-data.json → 页面运行期文件(data/*.js) 的生成器。

【为什么需要它】
页面读的是 data/S29.js、data/manifest.js 这类**生成物**;人只该编辑 source-data.json。
历史事故:改了真源忘了重跑生成器 → 页面不报任何错,展示的却仍是旧数据。
拦截办法:python tools/build_data.py --check → 逐字节比对真源与 data/*,不一致就非零退出。

【时间容器 = 赛季(跨自然年),不是自然年】
    老板口径:2025 年 10 月到 2026 年 6 月这一整年打的比赛 = 「2025-2026 赛季」,
    当前已录入的 18 届全部属于它;下一批数据属于「2026-2027 赛季」。
    所以真源字段叫 "seasonYear"(字符串赛季标签),而非 "year"(自然年数字)。
    层级:赛季(2025-2026) ⊃ 系列(S/L/Q) ⊃ 届次(S29…Q12)。

【只加一届(同一赛季)的标准动作】
    1. 往 source-data.json 的 sources **数组末尾**追加:
         { "id": "S41", "name": "苍穹杯 S41", "seasonYear": "2025-2026", "rows": [ ... ] }
       · seasonYear 可以省略 —— 省略时继承顶层 "seasonYear" 的默认值。
       ⚠️ 必须追加在末尾:页面的时间序 seasonRank() 按数组下标算,
          插到中间会让大批球员的「最近届」徽章判错。
    2. python tools/build_data.py
    3. git diff 自查后提交

【加一整个新赛季 / 新赛事系列】
    · 新赛季的届次带上 "seasonYear": "2026-2027" → 页面筛选区出现「赛季」下拉,
      默认落在最新赛季,「本赛季」口径自动按所选赛季统计,不会把两个赛季的量混在一起比阈值。
    · 出现新前缀(如 K=扣篮大赛) → 在 source-data.json 顶层 "series" 里注册名称与配色,
      不注册也能跑(自动从前缀推断),但配色会走兜底轮换,建议注册。

【幂等 / 确定性】
只读 source-data.json,不读现有 data/*;输出是确定性字节流(固定字段顺序、
2 空格缩进、ensure_ascii=False、CRLF),因此 --check 能做逐字节比对。
"""

import argparse
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(ROOT, 'source-data.json')
DATA_DIR = os.path.join(ROOT, 'data')

# 生成物里每行的字段顺序。必须与历史产物一致,否则 --check 会因"顺序变了"
# 报出整批文件的假阳性差异。真源里是球员在前、投篮数据在中,这里显式重排。
ROW_FIELDS = ['player', 'app', 'score', 'reb', 'ast', 'stl', 'blk', 'tov',
              'fga', 'fgm', 'fg2a', 'fg2m', 'fg3a', 'fg3m', 'contribution']

# 「必须存在的数值字段」——缺了会在页面上算出 NaN,宁可在这里就报错
REQUIRED_FIELDS = ['player', 'app', 'score', 'reb', 'ast', 'stl', 'blk', 'tov',
                   'fga', 'fgm', 'contribution']

# 「单场量级」软告警上界:字段值 ÷ app 超过它多半是录入错误(比如把赛季总量
# 当场均填、或 app 漏记)。注意真源口径是**赛季累计**,所以字段和 app 之间没有
# ≤ 的硬约束(现存 455 行里 448 行 fga>app 完全正常);这里只做 WARN 不阻断。
# 阈值按 18 届历史极值(最大单场比 fga/app=9.0)放大留余,现存数据零触发。
PER_GAME_CAPS = {'fga': 45, 'fgm': 20, 'fg2a': 30, 'fg2m': 15, 'fg3a': 20, 'fg3m': 10,
                 'reb': 20, 'ast': 15, 'stl': 10, 'blk': 8, 'tov': 15}

# 剥掉赛季展示名尾部的编号:「苍穹杯 S29」→「苍穹杯」、「联赛3V3 L4」→「联赛3V3」
SEASON_CODE_RE = re.compile(r'[A-Za-z]*\d+\s*$')

# 未注册系列时的兜底配色轮换(取值必须是 match-data.css 里已定义的 tone 名)
FALLBACK_TONES = ['gold', 'purple', 'fire', 'cyan', 'green', 'orange', 'red']

# 真源没写 seasonYear 时的兜底赛季(当前样本 = 2025-2026 赛季,老板口径)
DEFAULT_SEASON_LABEL = '2025-2026'

# 合法赛季标签:「2025-2026」这种跨自然年写法。页面按字符串排序 + 去重,
# 所以年份必须 4 位定长,否则 "2025-2026" 与 "25-26" 混用时排序会错。
SEASON_LABEL_RE = re.compile(r'^(\d{4})-(\d{4})$')


def normalize_season_label(raw, sid=None, default=None):
    """把真源里能出现的各种写法归一成 'YYYY-YYYY' 赛季标签;非法值报错并返回 default。

    接受:
      · '2025-2026'            → 原样(标准写法)
      · '2025/26'、'2025-26'    → 补齐成 '2025-2026'(告警)
      · 2026 / '2026'(旧写法)  → 视作**结束年**,转成 '2025-2026'(告警)
    """
    who = ('届次 %s' % sid) if sid else '真源顶层'
    if raw is None or raw == '':
        return default
    if isinstance(raw, (int, float)) and int(raw) == raw:
        end = int(raw)
        rep.warn('%s 的 seasonYear=%d 是自然年数字(旧写法),已按结束年转为赛季 %d-%d;'
                 '建议改成字符串 "%d-%d"' % (who, end, end - 1, end, end - 1, end))
        return '%d-%d' % (end - 1, end)
    txt = str(raw).strip().replace('/', '-').replace('~', '-').replace('–', '-')
    if SEASON_LABEL_RE.match(txt):
        a, b = txt.split('-')
        if int(b) != int(a) + 1:
            rep.warn('%s 的 seasonYear=%r 结束年不等于起始年+1,请核对' % (who, raw))
        return txt
    m = re.match(r'^(\d{4})-(\d{2})$', txt)
    if m:
        full = '%s-20%s' % (m.group(1), m.group(2))
        rep.warn('%s 的 seasonYear=%r 写成两位数结束年,已补齐为 %s' % (who, raw, full))
        return full
    m = re.match(r'^(\d{4})$', txt)
    if m:
        end = int(m.group(1))
        rep.warn('%s 的 seasonYear=%r 是自然年字符串(旧写法),已按结束年转为赛季 %d-%d'
                 % (who, raw, end - 1, end))
        return '%d-%d' % (end - 1, end)
    rep.error('%s 的 seasonYear=%r 不是合法赛季标签(期望 "YYYY-YYYY",如 "2025-2026"),'
              '已按 %s 处理' % (who, raw, default))
    return default



class Reporter:
    """收集告警/错误,末尾统一打印;errors 非空时退出码为 1。"""

    def __init__(self):
        self.warns = []
        self.errors = []

    def warn(self, msg):
        self.warns.append(msg)

    def error(self, msg):
        self.errors.append(msg)

    def dump(self, stream=None):
        stream = stream or sys.stdout
        for w in self.warns:
            stream.write('  [warn]  %s\n' % w)
        for e in self.errors:
            stream.write('  [error] %s\n' % e)
        if self.warns:
            stream.write('  %d 条告警(不阻断)\n' % len(self.warns))
        if self.errors:
            stream.write('  %d 条错误(需修复)\n' % len(self.errors))


rep = Reporter()


def load_source(path=None):
    with io.open(path or SOURCE, encoding='utf-8') as f:
        doc = json.load(f)
    if not isinstance(doc, dict) or not isinstance(doc.get('sources'), list):
        raise SystemExit('source-data.json 结构不对:期望 {"sources": [...]}')
    return doc


def season_code(sid):
    """'S29' → ('S', 29);'L04' → ('L', 4);'AB12x' → ('AB', 12)。"""
    m = re.match(r'^([A-Za-z]*)(\d+)', (sid or '').strip())
    if not m:
        return (re.match(r'^([A-Za-z]*)', (sid or '').strip()).group(1).upper(), None)
    return m.group(1).upper(), int(m.group(2))


def infer_series_name(key, sources):
    for s in sources:
        if season_code(s.get('id', ''))[0] == key:
            body = SEASON_CODE_RE.sub('', (s.get('name') or '').strip()).strip()
            if body:
                return body
    return key


def build_series_registry(doc, sources):
    """系列注册表:key → {name, tone}。真源显式声明优先,缺的自动推断并告警。"""
    declared = doc.get('series') or {}
    keys = []
    for s in sources:
        k = season_code(s.get('id', ''))[0]
        if k and k not in keys:
            keys.append(k)
    registry = {}
    for i, k in enumerate(keys):
        d = declared.get(k) or {}
        name = (d.get('name') or '').strip()
        if not name:
            name = infer_series_name(k, sources)
            if name == k:
                rep.warn('系列 %s 无法从届次名推断展示名,将以裸字母显示' % k)
        tone = (d.get('tone') or '').strip()
        if not tone:
            tone = FALLBACK_TONES[i % len(FALLBACK_TONES)]
            rep.warn('系列 %s 未在 source-data.json 的 series 中注册 name/tone,'
                     '已兜底为 name=%s tone=%s(建议显式注册)' % (k, name, tone))
        registry[k] = {'name': name, 'tone': tone}
    for k in declared:
        if k not in registry:
            rep.warn('series 里注册了 %s,但没有任何届次使用前缀(可删掉或检查 id)' % k)
    return registry


def build_seasons(doc, sources, registry):
    """manifest.seasons —— 顺序即页面时间序,故必须与 sources 数组同序、只增不改。"""
    default_label = normalize_season_label(
        doc.get('seasonYear', doc.get('year')), None, DEFAULT_SEASON_LABEL)
    out = []
    for s in sources:
        sid = (s.get('id') or '').strip()
        if not sid:
            rep.error('有届次缺少 id(name=%r)' % s.get('name'))
            continue
        key = season_code(sid)[0]
        label = normalize_season_label(
            s.get('seasonYear', s.get('year', default_label)), sid, default_label)
        # 赛季展示名:优先用系列注册名(如「苍穹杯正赛」「全国联赛」「全明星赛」),
        # 系列没注册时回落到真源 season.name 剥掉尾部届号 —— 这样 manifest 里
        # 同一系列的所有届次共用同一个名字,系列改名只动 series 一处,不用逐届同步。
        fallback = SEASON_CODE_RE.sub('', (s.get('name') or '').strip()).strip() or sid
        display = (registry.get(key) or {}).get('name') or fallback
        entry = {'id': sid, 'name': display, 'file': '%s.js' % sid}
        if key in registry:
            entry['series'] = key
        entry['seasonYear'] = label
        out.append(entry)
    return out



def validate(doc, sources, seasons, registry):
    """结构性体检:这些问题在页面上只会表现为"数字不对",所以必须在生成阶段拦住。"""
    label_of = {s['id']: s['seasonYear'] for s in seasons}
    seen = {}
    for i, s in enumerate(sources):
        sid = (s.get('id') or '').strip()
        if sid in seen:
            rep.error('届次 id 重复:%s(第 %d 条与第 %d 条)—— 页面按 season|player 去重,'
                      '后一条会整批覆盖前一条' % (sid, i, seen[sid]))
        else:
            seen[sid] = i

        # 赛季标签必须单调不减:新赛季的届次插在旧赛季中间会让 seasonRank 时间序整体错乱。
        # 标签是定长 "YYYY-YYYY",字符串序 == 时间序,可直接比。
        # 用 id 查表而不是按下标,避免下面遇到缺 id 的届次时 seasons 与 sources 错位。
        cur = label_of.get(sid)
        if i and cur:
            prev = label_of.get((sources[i - 1].get('id') or '').strip())
            if prev and cur < prev:
                rep.error('第 %d 条 %s 的 seasonYear=%s 小于上一条的 %s:赛季不能回退,'
                          '新赛季数据请追加到数组末尾' % (i, sid, cur, prev))



        # 同一系列内编号也应递增(S29→S40 这种)
        key, num = season_code(sid)
        if num is not None and key in seen_seq:
            if num <= seen_seq[key]:
                rep.warn('系列 %s 内编号未递增:%s(上一条同系列编号 %s)—— '
                         '若确实是补录历史届次可忽略,否则时间序会按数组下标走'
                         % (key, sid, seen_seq[key]))
        if num is not None:
            seen_seq[key] = num

        rows = s.get('rows')
        if not isinstance(rows, list) or not rows:
            rep.error('届次 %s 的 rows 为空或不是数组' % sid)
            continue
        players = set()
        for r in rows:
            if r.get('player') in players:
                rep.error('届次 %s 内球员重复:%s' % (sid, r.get('player')))
            players.add(r.get('player'))
            for f in REQUIRED_FIELDS:
                if f not in r:
                    rep.error('届次 %s 球员 %s 缺少字段 %s' % (sid, r.get('player'), f))
                elif f != 'player' and not isinstance(r[f], (int, float)):
                    rep.error('届次 %s 球员 %s 字段 %s 不是数值:%r'
                              % (sid, r.get('player'), f, r[f]))
                elif f != 'player' and r[f] < 0:
                    rep.error('届次 %s 球员 %s 字段 %s 为负数:%s'
                              % (sid, r.get('player'), f, r[f]))
        # 字段一致性(ADD_DATA.md §1 的硬约束,现存 455 行全部满足,违反即口径错乱):
        #   score = 2*fg2m + 3*fg3m / fgm = fg2m + fg3m / fga = fg2a + fg3a
        #   fg2m ≤ fg2a / fg3m ≤ fg3a / fgm ≤ fga
        # 外加单场量级软告警(见 PER_GAME_CAPS 注释)。
        def num(r, f):
            v = r.get(f, 0)
            return v if isinstance(v, (int, float)) else 0

        for r in rows:
            p = r.get('player')
            if num(r, 'score') != 2 * num(r, 'fg2m') + 3 * num(r, 'fg3m'):
                rep.error('届次 %s 球员 %s score=%s ≠ 2*fg2m+3*fg3m=%s'
                          % (sid, p, num(r, 'score'),
                             2 * num(r, 'fg2m') + 3 * num(r, 'fg3m')))
            if num(r, 'fgm') != num(r, 'fg2m') + num(r, 'fg3m'):
                rep.error('届次 %s 球员 %s fgm=%s ≠ fg2m+fg3m=%s'
                          % (sid, p, num(r, 'fgm'), num(r, 'fg2m') + num(r, 'fg3m')))
            if num(r, 'fga') != num(r, 'fg2a') + num(r, 'fg3a'):
                rep.error('届次 %s 球员 %s fga=%s ≠ fg2a+fg3a=%s'
                          % (sid, p, num(r, 'fga'), num(r, 'fg2a') + num(r, 'fg3a')))
            for made, att in (('fg2m', 'fg2a'), ('fg3m', 'fg3a'), ('fgm', 'fga')):
                if num(r, made) > num(r, att):
                    rep.error('届次 %s 球员 %s %s=%s > %s=%s'
                              % (sid, p, made, num(r, made), att, num(r, att)))
            app = num(r, 'app')
            if app > 0:
                odd = ['%s=%s(单场约%.1f)' % (f, num(r, f), num(r, f) / app)
                       for f, cap in sorted(PER_GAME_CAPS.items())
                       if num(r, f) > app * cap]
                if odd:
                    rep.warn('届次 %s 球员 %s 单场量级超常:%s —— 若确为赛季累计可忽略;'
                             '若本意是场均数据,多半是 app 或字段填错' % (sid, p, ', '.join(odd)))

    missing = [e['id'] for e in seasons if e.get('series') not in registry]
    if missing:
        rep.error('这些届次归不到任何系列:%s' % ', '.join(missing))


seen_seq = {}


def produce(doc):
    """返回 {文件名: 文本(LF)} —— build 与 --check 共用同一份产出逻辑,保证比对基准一致。"""
    seen_seq.clear()
    sources = doc['sources']
    registry = build_series_registry(doc, sources)
    seasons = build_seasons(doc, sources, registry)
    validate(doc, sources, seasons, registry)

    files = {}
    bundle = {}          # id → rows,合成单文件 data/bundle.js(首屏一次拿全,见下)
    for src, man in zip(sources, seasons):
        rows = []
        for r in src.get('rows', []):
            row = {'season': man['id']}
            for f in ROW_FIELDS:
                if f in r:
                    row[f] = r[f]
            for f in r:                      # 未来新增字段原样透传,不静默丢数据
                if f not in row and f != 'season':
                    row[f] = r[f]
            rows.append(row)
        bundle[man['id']] = rows
        files[man['file']] = (
            '// 由 tools/build_data.py 从 source-data.json 生成,请勿手工编辑\n'
            'window.__SEASONS__ = window.__SEASONS__ || {};\n'
            'window.__SEASONS__[' + json.dumps(man['id'], ensure_ascii=False) + '] = '
            + json.dumps(rows, ensure_ascii=False, indent=2) + ';\n'
        )

    # ---- 首屏合集包 data/bundle.js ----
    # 单届 data/<id>.js 保留了细粒度缓存,但代价是页面要在 manifest 解析完之后
    # 再动态注入十几个 <script>,等于在 CSS 那一轮之后**多一整轮 RTT** 才拿到数据,
    # 弱网下成绩单首屏只能一直转圈。bundle.js 把同一批数据合成一个文件,放进 head 的
    # defer 链和其它脚本**同批并行下载**,页面侧 QPlayerCore.ensureAllLoaded 见到
    # window.__SEASONS_BUNDLE__ 就一次性灌进 __SEASONS__,第二轮请求直接消失。
    # 单届文件继续生成:bundle 缺失/加载失败时页面自动回落到旧的逐届注入路径,
    # file:// 双击、老缓存等场景都不会因为少一个文件而白屏。
    files['bundle.js'] = (
        '// 由 tools/build_data.py 从 source-data.json 生成,请勿手工编辑\n'
        '// 全部届次的合集,供页面一次加载;逐届 data/<id>.js 仍在,作为兜底。\n'
        'window.__SEASONS__ = window.__SEASONS__ || {};\n'
        'window.__SEASONS_BUNDLE__ = '
        + json.dumps(bundle, ensure_ascii=False, indent=2) + ';\n'
        'Object.keys(window.__SEASONS_BUNDLE__).forEach(function (k) {\n'
        '  if (!(k in window.__SEASONS__)) window.__SEASONS__[k] = window.__SEASONS_BUNDLE__[k];\n'
        '});\n'
    )

    years = sorted({s['seasonYear'] for s in seasons})
    files['manifest.js'] = (
        '// 由 tools/build_data.py 从 source-data.json 生成,请勿手工编辑\n'
        'window.__MANIFEST__ = '
        + json.dumps({
            'seasons': seasons,
            'series': {k: registry[k] for k in sorted(registry)},
            'seasonYears': years,
            'latestSeasonYear': years[-1] if years else None,
            'bundle': 'bundle.js',
        }, ensure_ascii=False, indent=2) + ';\n'
    )
    return files, registry, seasons


def to_disk_bytes(text_lf):
    """落盘统一 CRLF(与历史生成物字节一致);binary 写避免 Windows 二次转换。"""
    return text_lf.replace('\r\n', '\n').replace('\n', '\r\n').encode('utf-8')


def diff_report(files):
    """返回 [(name, status, detail)]。status: missing / stale / ok。"""
    out = []
    for name, body in sorted(files.items()):
        path = os.path.join(DATA_DIR, name)
        want = to_disk_bytes(body)
        if not os.path.exists(path):
            out.append((name, 'missing', len(want)))
        else:
            have = io.open(path, 'rb').read()
            out.append((name, 'ok' if have == want else 'stale', len(have)))
    return out


def main():
    ap = argparse.ArgumentParser(description='从 source-data.json 生成 data/*.js')
    ap.add_argument('--check', action='store_true',
                    help='逐字节比对真源产出与 data/ 现有文件,过期则非零退出(不写文件)')
    ap.add_argument('--dry-run', action='store_true', help='只做校验和统计,不写文件')
    args = ap.parse_args()

    doc = load_source()
    files, registry, seasons = produce(doc)

    n_rows = sum(len(s.get('rows', [])) for s in doc['sources'])
    n_players = len({r['player'] for s in doc['sources'] for r in s.get('rows', [])})
    n_apps = sum(r.get('app', 0) for s in doc['sources'] for r in s.get('rows', []))
    years = sorted({s['seasonYear'] for s in seasons})
    print('真源: %d 届 / %d 人次 / %d 名球员 / %d 场比赛'
          % (len(seasons), n_rows, n_players, n_apps))
    print('系列: %s' % ', '.join('%s=%s' % (k, v['name']) for k, v in sorted(registry.items())))
    print('赛季: %s' % ', '.join(years))

    if rep.errors:
        rep.dump()
        print('FAILED: 真源有结构性错误,未写任何文件(修完再跑)')
        return 1

    if args.dry_run:
        rep.dump()
        bad = [d for d in diff_report(files) if d[1] != 'ok']
        print('dry-run: 校验通过,未写文件;若执行将改写 %d/%d 个生成物%s'
              % (len(bad), len(files),
                 (' → ' + ', '.join(n for n, _, _ in bad)) if 0 < len(bad) <= 4 else ''))
        return 0

    if args.check:
        rep.dump()
        bad = [d for d in diff_report(files) if d[1] != 'ok']
        for name, st, _ in bad:
            print('  [stale] data/%s (%s)' % (name, st))
        if bad:
            print('STALE: %d/%d 个生成物与真源不一致 → python tools/build_data.py'
                  % (len(bad), len(files)))
            return 1
        print('OK: %d 个生成物与真源逐字节一致' % len(files))
        return 0

    written = []
    for name, body in sorted(files.items()):
        path = os.path.join(DATA_DIR, name)
        want = to_disk_bytes(body)
        if not os.path.exists(path) or io.open(path, 'rb').read() != want:
            io.open(path, 'wb').write(want)
            written.append(name)
    rep.dump()
    print('完成: 生成 %d 个文件,实际改写 %d 个%s'
          % (len(files), len(written), (' → ' + ', '.join(written)) if written else ''))
    if not written:
        print('data/ 本来就与真源一致,无文件变动')
    return 0


if __name__ == '__main__':
    sys.exit(main())

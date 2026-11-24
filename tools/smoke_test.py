# -*- coding: utf-8 -*-
"""多赛季数据下的端到端冒烟回归:四视图 / 赛季切换 / 按届分组 / 排序单调性 /
tone 徽章 / 纪录殿堂并列卡 / CSV / 控制台。

用法:
  1. 先起静态服务器:  python -m http.server 8899
  2. 跑本脚本:        python tools/smoke_test.py [BASE_URL]
     默认 BASE_URL = http://127.0.0.1:8899/match-data.html

  3. **新增一届数据后**:先 python tools/build_data.py 重新生成,
     再跑  python tools/smoke_test.py --sync
     —— --sync 会从 source-data.json 重算基线并改写本文件的 BASELINE,
        不需要手工维护下面那串数字。

依赖: pip install playwright && playwright install chrome (或本机已装 Chrome)
"""
import io, json, csv, math, os, re, sys
from collections import defaultdict
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SOURCE = os.path.join(ROOT, "source-data.json")

# ---- 基线:必须与 source-data.json 一致(smoke_test.py --sync 自动维护) ----
# fmt: baseline-start
BASELINE = {
    "seasons": 18,          # 举办届数
    "rows": 455,
    "players": 73,
    "games": 5916,
    "perfect": 2,
    "groups": 18,
    "veteran": 19,
    "maxScore": 257,
}
# fmt: baseline-end


def compute_baseline():
    """从真源重算基线 —— 算法与页面保持一致:
    全勤 = 出现在每一届的球员数; veteran 阈值走 PRESET_SPEC 的线性缩放。"""
    d = json.load(open(SOURCE, encoding="utf-8"))
    src = d["sources"]
    n = len(src)
    cnt = defaultdict(int)
    games = 0
    rows = 0
    for s in src:
        rows += len(s["rows"])
        for r in s["rows"]:
            cnt[r["player"]] += 1
            games += r.get("app", 0) or 0
    thr = math.ceil(10 * n / 18)          # veteran: value=10, refSeasons=18
    return {
        "seasons": n,
        "rows": rows,
        "players": len(cnt),
        "games": games,
        "perfect": sum(1 for v in cnt.values() if v == n),
        "groups": n,
        "veteran": sum(1 for v in cnt.values() if v >= thr),
        "maxScore": max(r["score"] for s in src for r in s["rows"]),
    }


def subset_stats(pred):
    """真源的某个子集(某赛季 / 某系列)的 [届数, 人次, 场次] —— 供 KPI 收敛性断言用。"""
    d = json.load(open(SOURCE, encoding="utf-8"))
    ss = [s for s in d["sources"] if pred(s)]
    return [len(ss),
            sum(len(s["rows"]) for s in ss),
            sum(r.get("app", 0) or 0 for s in ss for r in s["rows"])]


def series_name(key):
    """manifest 系列注册表里的中文名(真源为准,不依赖页面)。"""
    d = json.load(open(SOURCE, encoding="utf-8"))
    return ((d.get("series") or {}).get(key) or {}).get("name") or key


def sync_baseline():
    new = compute_baseline()
    txt = io.open(__file__, encoding="utf-8", newline="").read()
    body = 'BASELINE = {\n    "seasons": %d,          # 举办届数\n' % new["seasons"] + "".join(
        '    "%s": %s,\n' % (k, json.dumps(v)) for k, v in new.items() if k != "seasons") + "}"
    pat = re.compile(r"# fmt: baseline-start\n.*?# fmt: baseline-end", re.S)
    assert pat.search(txt), "找不到 BASELINE 标记块"
    out = pat.sub("# fmt: baseline-start\n" + body + "\n# fmt: baseline-end", txt)
    io.open(__file__, "w", encoding="utf-8", newline="").write(out)
    print("已同步基线:", json.dumps(new, ensure_ascii=False))
    print("请检查 git diff 后一并提交。")
    return 0


if "--sync" in sys.argv:
    raise SystemExit(sync_baseline())

ARG = [a for a in sys.argv[1:] if not a.startswith("--")]
BASE = ARG[0] if ARG else "http://127.0.0.1:8899/match-data.html"
errs, checks = [], []


def ck(name, ok, detail=""):
    checks.append((name, bool(ok), str(detail)[:230]))


with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome")
    pg = b.new_page(viewport={"width": 1440, "height": 1000})
    pg.on("console", lambda m: errs.append(m.type + ": " + m.text) if m.type == "error" else None)
    pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
    pg.goto(BASE, wait_until="networkidle")
    pg.wait_for_selector("#kpiGrid .kpi-card", timeout=20000)

    # ---- 1 总览 KPI:数据驱动核对 ----
    kv = pg.eval_on_selector_all("#kpiGrid .kpi-card",
        "els=>els.map(e=>({t:(e.querySelector('.kpi-label')||e).innerText.split('\\n')[0].trim(),v:(e.querySelector('.kpi-value')||e).innerText.trim()}))")
    kmap = {k["t"]: k["v"] for k in kv}
    ck("KPI 举办届数=%s" % BASELINE["seasons"], kmap.get("举办届数") == str(BASELINE["seasons"]), kmap)
    ck("KPI 参赛记录=%s" % BASELINE["rows"], kmap.get("参赛记录") == "{:,}".format(BASELINE["rows"]))
    ck("KPI 登场球员=%s" % BASELINE["players"], kmap.get("登场球员") == str(BASELINE["players"]))
    ck("KPI 累计场次=%s" % BASELINE["games"], kmap.get("累计场次") == "{:,}".format(BASELINE["games"]))
    ck("KPI 全勤球员=%s" % BASELINE["perfect"], kmap.get("全勤球员") == str(BASELINE["perfect"]))
    ck("KPI 两位小数", all(not re.search(r"\.\d{3,}", v) for v in kmap.values()), str(kmap))

    # ---- 2 赛季控件:完全数据驱动(≥2 季才出现;单赛季样本整体隐藏) ----
    # 本段断言全部从 manifest 推导,以后加或删赛季都不用再改这里
    yr_editions = pg.evaluate(
        "()=>{const m=window.__MANIFEST__||{};const c={};"
        "(m.seasons||[]).forEach(s=>{const y=s.seasonYear||'';c[y]=(c[y]||0)+1});return c}")
    multi = len([y for y in yr_editions if y]) >= 2
    vis = pg.eval_on_selector("#yearWrap", "e=>getComputedStyle(e).display") if pg.query_selector("#yearWrap") else "none"
    ck("赛季控件显隐与赛季数一致", (vis != "none") == multi,
       "display=%s 赛季分布=%s" % (vis, json.dumps(yr_editions, ensure_ascii=False)))
    ck("默认口径=全部赛季", (pg.eval_on_selector("#filterYear", "e=>e.value") if vis != "none" else "") == "",
       "value=%s" % pg.eval_on_selector("#filterYear", "e=>e.value"))
    opts = pg.eval_on_selector_all("#filterYear option", "els=>els.map(e=>e.value)")
    ck("赛季选项=全部赛季+各季", opts[:1] == [""] and (set(opts[1:]) == set(yr_editions) if multi else opts == [""]),
       json.dumps(opts))
    # 收敛性:切到「届数最少的范围」,KPI 必须精确等于该子集 —— 证明过滤不是摆设
    if multi:
        target = sorted(yr_editions, key=lambda y: (yr_editions[y], y))[0]
        exp = subset_stats(lambda s: (s.get("seasonYear") or "") == target)
        pg.select_option("#filterYear", target); pg.wait_for_timeout(400)
        got = pg.eval_on_selector_all("#kpiGrid .kpi-value", "els=>els.map(e=>e.innerText)")
        ck("切 %s 后 KPI 收敛到 %d 届" % (target, exp[0]),
           got[0] == str(exp[0]) and got[1] == "{:,}".format(exp[1]) and got[3] == "{:,}".format(exp[2]),
           "页面=%s 期望=[%s, %s, %s]" % (got[:4], exp[0], exp[1], exp[2]))
        pg.select_option("#filterYear", ""); pg.wait_for_timeout(400)
    else:
        # 单赛季没有 year 子集可切 → 改用「系列」筛选验证同一条 过滤→KPI 链路
        sc = [v for v in pg.eval_on_selector_all(
            "#filterSeason option", "els=>els.map(e=>e.value)") if v.startswith("series:")][0]
        key = sc.split(":", 1)[1]
        exp = subset_stats(lambda s: s["id"].startswith(key))
        pg.select_option("#filterSeason", sc); pg.wait_for_timeout(500)
        got = pg.eval_on_selector_all("#kpiGrid .kpi-value", "els=>els.map(e=>e.innerText)")
        ck("单赛季改用系列 %s 验证收敛到 %d 届" % (key, exp[0]),
           got[0] == str(exp[0]) and got[1] == "{:,}".format(exp[1]) and got[3] == "{:,}".format(exp[2]),
           "页面=%s 期望=[%s, %s, %s]" % (got[:4], exp[0], exp[1], exp[2]))
        pg.select_option("#filterSeason", ""); pg.wait_for_timeout(400)

    # ---- 3 明细默认按届分组 ----
    pg.click('button[data-view="detail"]')
    pg.wait_for_selector("#dataBody tr", timeout=20000)
    pg.wait_for_timeout(300)
    cls = pg.eval_on_selector_all("#dataBody tr", "els=>els.map(e=>e.className)")
    g1 = sum(1 for c in cls if "season-group-row" in c)
    ck("分组标题行存在(首页分批)", g1 >= 1, "首屏group行=%s 类名样本=%s" % (g1, list(set(cls))[:3]))
    gb = pg.eval_on_selector("#dataBody .sg-badge", "e=>e.className")
    ck("分组徽章 tone 类", "sg-badge" in gb and "sb-" in gb, gb)
    gtxt = pg.eval_on_selector("#dataBody tr.season-group-row", "e=>e.innerText.replace(/\\s+/g,' ').trim()")
    ck("分组标题无重复编号", not re.search(r"\b([SLQ]\d+)\b.*\b\1\b", gtxt), gtxt[:120])

    pg.select_option("#pageSize", "all")
    pg.wait_for_timeout(400)
    g_all = pg.eval_on_selector_all("#dataBody tr.season-group-row", "els=>els.length")
    ck("放大分页后分组=%s" % BASELINE["groups"], g_all == BASELINE["groups"], "g=%s" % g_all)
    pg.select_option("#pageSize", "50")
    pg.wait_for_timeout(300)

    # ---- 4 排序单调性:不分组 + 全量 ----
    pg.click("#btnGroupOff"); pg.wait_for_timeout(300)
    pg.select_option("#pageSize", "all"); pg.wait_for_timeout(600)
    pg.click('#tableHead th[data-col="score"]')  # 首次 = 升序
    pg.wait_for_timeout(400)
    asc = pg.eval_on_selector_all("#dataBody tr td:nth-child(4)", "els=>els.map(e=>parseFloat(e.innerText)).filter(x=>!isNaN(x))")
    ck("升序全量单调", asc == sorted(asc), "asc[:6]=%s len=%s" % (asc[:6], len(asc)))
    pg.click('#tableHead th[data-col="score"]')  # 再点 = 降序
    pg.wait_for_timeout(400)
    desc = pg.eval_on_selector_all("#dataBody tr td:nth-child(4)", "els=>els.map(e=>parseFloat(e.innerText)).filter(x=>!isNaN(x))")
    ck("降序全量单调", desc == sorted(desc, reverse=True), "desc[:6]=%s" % desc[:6])
    ck("降序首行=%s 全局最大" % BASELINE["maxScore"], desc and desc[0] == BASELINE["maxScore"], "desc0=%s" % (desc[:1],))
    row_cls = pg.eval_on_selector_all("#dataBody .season-badge", "els=>[...new Set(els.map(e=>e.className))]")
    ck("行内赛季徽章 tone 类", all("sb-" in c for c in row_cls if c.strip()), json.dumps(row_cls, ensure_ascii=False))
    # 场均贡献列排序:该列只在「场均」口径存在,需先切 mode 再点表头
    pg.click('button.mode-btn[data-mode="avg"]'); pg.wait_for_timeout(400)
    pg.click('#tableHead th[data-col="avgContri"]'); pg.wait_for_timeout(400)
    ac = pg.eval_on_selector_all("#dataBody tr td:nth-child(17)", "els=>els.map(e=>parseFloat(e.innerText)).filter(x=>!isNaN(x))")
    ck("场均贡献列可排序(单调)", ac and (ac == sorted(ac) or ac == sorted(ac, reverse=True)),
       "ac[:4]=%s len=%s" % (ac[:4], len(ac)))
    pg.click('button.mode-btn[data-mode="total"]'); pg.wait_for_timeout(300)
    pg.select_option("#pageSize", "50"); pg.wait_for_timeout(300)
    pg.click("#btnGroupOn"); pg.wait_for_timeout(300)

    # ---- 5 系列筛选 chip 走注册表中文名 ----
    pg.select_option("#filterSeason", "series:Q")
    pg.wait_for_timeout(500)
    af = pg.eval_on_selector("#afList", "e=>e.innerText.replace(/\\s+/g,' ').trim()")
    ck("系列筛选chip中文名", "全明星赛" in af, af)
    pg.select_option("#filterSeason", ""); pg.wait_for_timeout(400)

    # ---- 6 快捷筛选(阈值随届数缩放,人数走基线) ----
    labels = pg.eval_on_selector_all("#shortcutChips button", "els=>els.map(e=>e.innerText.trim())")
    ck("快捷筛选≥8", len(labels) >= 8, json.dumps(labels, ensure_ascii=False)[:200])
    pg.click('#shortcutChips button[data-preset="veteran"]'); pg.wait_for_timeout(400)
    rc = pg.eval_on_selector("#resultCount", "e=>e.innerText")
    ck("veteran 计数=%s" % BASELINE["veteran"], str(BASELINE["veteran"]) in rc, rc)
    pg.click('#shortcutChips button[data-preset="all"]'); pg.wait_for_timeout(400)

    # ---- 7 关键词 + 计数联动 ----
    pg.fill("#filterKeyword", "苍穹"); pg.wait_for_timeout(600)
    ck("关键词筛选计数联动", "{:,}".format(BASELINE["rows"]) not in pg.eval_on_selector("#resultCount", "e=>e.innerText"),
       pg.eval_on_selector("#resultCount", "e=>e.innerText"))
    pg.fill("#filterKeyword", ""); pg.wait_for_timeout(500)

    # ---- 8 单届退化(取最新一季的末届) ----
    last_id = pg.eval_on_selector_all("#filterSeason option", "els=>els.map(e=>e.value).filter(v=>/^[LQS]\\d+$/.test(v))")
    sid = last_id[-1] if last_id else "S29"
    pg.select_option("#filterSeason", sid); pg.wait_for_timeout(600)
    gb2 = pg.eval_on_selector_all("#dataBody .sg-badge", "els=>els.length")
    ck("单届时分组自动降级(%s)" % sid, gb2 == 0, "groupBadges=%s" % gb2)
    pg.select_option("#filterSeason", ""); pg.wait_for_timeout(500)

    # ---- 9 球员卡片 / 纪录殿堂 ----
    pg.click('button[data-view="players"]'); pg.wait_for_selector("#playersGrid > *", timeout=20000)
    ck("球员卡片>0", pg.eval_on_selector_all("#playersGrid > *", "els=>els.length") > 0)
    pg.click('button[data-view="records"]'); pg.wait_for_timeout(800)
    rc = pg.eval_on_selector_all("#viewRecords [class*=record]", "els=>els.length")
    ck("纪录殿堂条目>0", rc > 0, "items=%s" % rc)
    ck("独享卡带差距行", pg.eval_on_selector_all("#viewRecords .rc-gap", "els=>els.length") >= 10)
    ck("极值卡全部两位小数内", not pg.evaluate(
       "()=>[...document.querySelectorAll('#viewRecords .rc-value')].some(e=>/\\.\\d{3,}/.test(e.innerText))"))
    ck("全数据集口径下无横幅", pg.eval_on_selector("#recordsScope", "e=>getComputedStyle(e).display") == "none")

    # 系列口径的作用域横幅。历史 bug:显示「 赛季 · 18 届」——算届数时把系列约束连同
    # f.season 一起清空(丢系列),赛季名又取的是恒为空的 f.year。这里锁 5 件事:
    # 横幅出现 / 届数=该系列真源届数 / 带系列中文名 / 没有「空赛季」残句 / 按钮能退回全量。
    sc_opts = pg.eval_on_selector_all("#filterSeason option",
        "els=>els.map(e=>e.value).filter(v=>v.startsWith('series:'))")
    if sc_opts:
        sv, key = sc_opts[0], sc_opts[0].split(":", 1)[1]
        exp_n = subset_stats(lambda s: s["id"].startswith(key))[0]
        pg.select_option("#filterSeason", sv); pg.wait_for_timeout(600)
        disp = pg.eval_on_selector("#recordsScope", "e=>getComputedStyle(e).display")
        lbl = pg.eval_on_selector("#recordsScope .rs-label", "e=>e.innerText.replace(/\\s+/g,' ').trim()")
        m = re.search(r"(\d+)\s*届", lbl)
        ck("系列横幅显示(%s)" % key, disp != "none", "display=%s" % disp)
        ck("系列横幅届数=%s" % exp_n, bool(m) and int(m.group(1)) == exp_n, "label=%s" % lbl)
        ck("系列横幅带中文名", series_name(key) in lbl, "%s -> %s" % (sv, lbl))
        ck("系列横幅无空赛季残句", "： 赛季" not in lbl, lbl)
        ck("范围提示与横幅同届数", ("%s届" % exp_n) in pg.eval_on_selector(
            "#filterHint", "e=>e.innerText").replace(" ", ""),
            pg.eval_on_selector("#filterHint", "e=>e.innerText.replace(/\\s+/g,' ').trim()"))
        # 按钮文案必须匹配它真正做的事:只有带了赛季筛选才叫「切回全数据集」
        cur_year = pg.eval_on_selector("#filterYear", "e=>e.value")
        btn = pg.eval_on_selector("#rsAllTime", "e=>e.innerText")
        ck("横幅按钮文案匹配动作", ("全数据集" in btn) == bool(cur_year),
           "year=%s 按钮=%s" % (cur_year, btn))
        pg.click("#rsAllTime"); pg.wait_for_timeout(600)
        ck("点横幅按钮退回全数据集", pg.eval_on_selector("#recordsScope", "e=>getComputedStyle(e).display") == "none"
           and pg.eval_on_selector("#filterSeason", "e=>e.value") == "",
           "display=%s season=%s" % (pg.eval_on_selector("#recordsScope", "e=>getComputedStyle(e).display"),
                                     pg.eval_on_selector("#filterSeason", "e=>e.value")))

    # 并列卡属"数据巧合型"特性:全数据集口径未必有并列(例如样本只覆盖单赛季时)。
    # 这里数据驱动地在 单届 / 系列 口径里找一个真有并列的范围,只回归并列卡的**渲染行为**
    # (金边虚线、整卡不可点、名单展示),不绑架具体数据。一个都找不到则记为跳过。
    tie_scope, ties = "", []
    cand = pg.eval_on_selector_all("#filterSeason option",
        "els=>els.map(e=>e.value).filter(v=>v && (v.startsWith('series:')||/^[LQS]\\d+$/.test(v)))")
    for sid in [c for c in cand if not c.startswith("series:")][:3] + [c for c in cand if c.startswith("series:")]:
        pg.select_option("#filterSeason", sid); pg.wait_for_timeout(600)
        t = pg.eval_on_selector_all("#viewRecords .record-tie .rc-label", "els=>els.map(e=>e.innerText)")
        if t:
            tie_scope, ties = sid, t
            break
    if ties:
        ck("并列卡≥1(%s 口径,同精度判定)" % tie_scope, len(ties) >= 1, json.dumps(ties, ensure_ascii=False))
        ck("并列卡整卡不可点", pg.eval_on_selector_all("#viewRecords .record-tie", "els=>els.map(e=>e.tabIndex)").count(-1)
           == len(ties), "scope=%s n=%s" % (tie_scope, len(ties)))
        # 锁死上轮那个真 bug:并列卡金色虚线边曾被「苍穹氛围层」.record-card 的紫色
        # border-color 同特异性覆盖 → 改双类 .record-card.record-tie 提特异性修好的。
        bst = pg.eval_on_selector("#viewRecords .record-tie", "e=>getComputedStyle(e).borderStyle")
        ck("并列卡虚线金边未被覆盖", bst.split()[0] == "dashed", "border-style=%s" % bst)
        ck("并列卡有人名名单", len(pg.eval_on_selector_all(
            "#viewRecords .record-tie .rc-tie-name", "els=>els.map(e=>e.innerText)")) >= len(ties))
    else:
        ck("并列卡(当前数据无并列,跳过)", True, "已探测 %d 个范围均无并列" % len(cand))
    pg.select_option("#filterSeason", ""); pg.wait_for_timeout(500)

    # ---- 10 运营看板系列摘要 ----
    pg.click('button[data-view="overview"]'); pg.wait_for_timeout(500)
    ser = pg.eval_on_selector("#opsSeries", "e=>e.innerText.replace(/\\s+/g,' ').trim()")
    ck("系列摘要三系列中文名", all(x in ser for x in ["苍穹杯", "全明星赛", "联赛3V3"]), ser[:160])

    # 系列结构条形图:填充必须**真的可见**。历史 bug:JS 把系列 key 拼进 class(sf-S),
    # 命中 CSS 的 [class*="sf-"] 但 --_grad 未定义 → background 静默失效,轨道在、
    # 填充全透明,不报错也不留控制台痕迹。这里按计算值验,不看 class 名。
    bars = pg.eval_on_selector_all("#opsSeries .ops-series-row", """els=>els.map(e=>{
        const f=e.querySelector('.ops-series-fill'), bar=e.querySelector('.ops-series-bar');
        return {cls:f.className, img:getComputedStyle(f).backgroundImage,
                w:f.getBoundingClientRect().width, bw:bar.getBoundingClientRect().width};
    })""")
    ck("条形图填充可见(背景非透明)", len(bars) >= 3 and all(x["img"] != "none" for x in bars),
       json.dumps([{k: x[k] for k in ("cls", "img")} for x in bars], ensure_ascii=False)[:220])
    ck("条形宽度与占比同向", all(x["w"] > 0 for x in bars)
       and [x["w"] for x in bars] == sorted([x["w"] for x in bars], reverse=True),
       json.dumps([round(x["w"], 1) for x in bars]))
    # 配色 class 必须是 tone 名(sf-gold 等),不是系列 key(sf-S 等)——与真源 series.tone 对照
    src_series = (json.load(open(SOURCE, encoding="utf-8")).get("series") or {})
    tone_keys = {v.get("tone") for v in src_series.values() if v.get("tone")}
    ck("条形class用tone名而非系列key",
       all(any(("sf-" + t) in x["cls"] for t in tone_keys) for x in bars),
       json.dumps([x["cls"] for x in bars]) + " tones=%s" % json.dumps(sorted(tone_keys)))

    # ---- 11 CSV 全量导出 ----
    pg.click('button[data-view="detail"]'); pg.wait_for_timeout(400)
    with pg.expect_download() as di:
        pg.click("#btnExport")
    raw = io.open(di.value.path(), encoding="utf-8-sig").read()
    rows = list(csv.reader(io.StringIO(raw)))
    ck("CSV=%s行+表头" % BASELINE["rows"], len(rows) == BASELINE["rows"] + 1, "rows=%s" % len(rows))
    ck("CSV 含赛事系列列", "赛事" in rows[0], str(rows[0])[:120])
    vals = [r[1] for r in rows[1:]]
    ck("CSV 系列列=注册表中文名", set(vals) == {"苍穹杯", "全明星赛", "联赛3V3"}, str(set(vals)))
    b.close()

print("=" * 72)
for n, ok, det in checks:
    print(("✓ " if ok else "✗ ") + n + ("  | " + det if det else ""))
print("=" * 72)
print("控制台错误: %d" % len(errs))
for e in errs[:15]:
    print("   " + e[:180])
print("通过 %d/%d" % (sum(1 for _, o, _ in checks if o), len(checks)))
if len(errs):
    sys.exit(1)
sys.exit(0 if all(o for _, o, _ in checks) else 2)

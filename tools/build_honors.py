"""把 data.js 里的 CLUB_DATA.honors 提取成页面可直接加载的 data/honors.js。

为什么存在:
 - 项目约定「人只编辑 source-data.json,页面读生成物 data/*.js」。但荣誉榜 honors
   由外部定时任务刷新 data.js,不在 source-data.json 里,build_data.py 也不产出;
   而 data.js 用 const 声明 CLUB_DATA、不挂 window,成绩单页想显示赛季荣誉就无从取数。
 - 本脚本把 honors 原样搬运成 data/honors.js(window.__HONORS__),成绩单页只加载
   这一份(~8KB)即可,不必把整个 data.js 拉进页面。

不是「生成」数据:honors 的真源仍是 data.js,这里只做提取 + 结构校验,不改字段值。
届数归一(S4 → L04)、别名映射、展示口径都在 player_core.js,别改本脚本。

别名映射(老板 2026-12-03 拍板)只存在于荣誉表里,不进名册、不进赛季数据:
    Veto = vote    小包子 = 包子    宫城良田 = 宫城    周阳廷 = 村长
    (白清枚在 L4 名单里但名册无此人 —— 不做映射,不编造归属)

用法:
    python tools/build_honors.py            # 生成/覆盖 data/honors.js
    python tools/build_honors.py --check    # 只比对:一致 0,落后 1
"""

import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "data.js")
OUT = os.path.join(ROOT, "data", "honors.js")

# 定时任务若改出这三种之外的系列,先告警(结构漂移要看见,不静默丢数据)
EXPECTED_SECTIONS = ("cup", "allstar", "league")
# league 的名次就是荣誉本体;出现没见过的写法按原文兜底显示
EXPECTED_RANKS = {"🏆 冠军", "🥈 亚军", "🥉 季军"}
JS_CONST = {"true": "True", "false": "False", "null": "None", "undefined": "None"}

# 一个正则覆盖 JS 字面量里所有需要区别对待的片段:字符串 / 注释 / 标识符 / 结构符。
# 字符串排最前,保证 "//"、":" 这类出现在值里的字符不会被当成注释或键分隔符。
_TOKEN = re.compile(
    r'"(?:[^"\\]|\\.)*"'        # 双引号串
    r"|'(?:[^'\\]|\\.)*'"       # 单引号串
    r"|//[^\n]*"                # 行注释
    r"|/\*.*?\*/"               # 块注释
    r"|[A-Za-z_$][A-Za-z0-9_$]*"  # 标识符(键名 / true / null)
    r"|[{}\[\],:]",             # 结构符(单独成 token 才能判定尾逗号)
    re.S,
)


def extract_honors(text):
    """定位 data.js 里的 honors: {...},返回 Python dict。"""
    m = re.search(r"\bhonors\s*:\s*\{", text)
    if not m:
        raise SystemExit("提取失败:data.js 里找不到 honors 段")
    start = m.end() - 1  # 指向 {
    depth, end, quote, esc = 0, None, None, False
    for i in range(start, len(text)):
        ch = text[i]
        if quote:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = i + 1
                break
    if end is None:
        raise SystemExit("提取失败:honors 段花括号不配平")
    return eval_obj(to_python_literal(text[start:end]))


def to_python_literal(literal):
    """JS 对象字面量 → Python 可 eval 的字面量。

    按 token 逐段翻译,不在整串上跑正则 —— honors 段的键全是裸标识符(date:、cup:),
    值里又带着 "//"(注释)和各种标点,盲替换会连字符串一起改坏。

    处理的三件 JS 独有写法:
      1. // 与 /* */ 注释(data.js 按年份分组写的注释,定时任务追加时也带)→ 删除,
         但保留换行,让解析报错的行号还能对上原文件;
      2. 裸键名 → 补引号(判定:标识符后紧跟 ':')。本段值只会是带引号串或数字,
         不会以裸标识符开头,所以「后跟冒号」足以认定键名,不会误伤;
      3. 尾逗号 → 删除(Python 字面量不接受)。判定放在 token 流上做,跳过空白与
         注释后再看是否遇到 } 或 ]。
    """
    pieces = []          # [(kind, text)] kind ∈ str/comment/ident/punct/plain
    pos = 0
    for m in _TOKEN.finditer(literal):
        if m.start() > pos:
            pieces.append(("plain", literal[pos:m.start()]))
        g = m.group()
        if g[0] in "\"'":
            kind = "str"
        elif g[:2] in ("//", "/*"):
            kind = "comment"
        elif g in "{}[],:" or len(g) == 1:
            kind = "punct"
        else:
            kind = "ident"
        pieces.append((kind, g))
        pos = m.end()
    if pos < len(literal):
        pieces.append(("plain", literal[pos:]))

    def next_sig(idx):
        """idx 之后第一个「有效」token(跳过空白 plain 与注释)。"""
        j = idx + 1
        while j < len(pieces):
            k, t = pieces[j]
            if k == "comment":
                j += 1
            elif k == "plain" and t.strip() == "":
                j += 1
            else:
                return j, t
            continue
        return None, ""

    out = []
    for i, (kind, text) in enumerate(pieces):
        if kind == "comment":
            out.append("\n" * text.count("\n"))
        elif kind == "ident":
            j, nxt = next_sig(i)
            if nxt == ":":
                out.append('"%s"' % text)
            else:
                out.append(JS_CONST.get(text, text))
        elif kind == "," or (kind == "punct" and text == ","):
            _, nxt = next_sig(i)
            if nxt not in ("}", "]"):     # 尾逗号丢掉,其余原样
                out.append(text)
        else:
            out.append(text)
    return "".join(out)


def eval_obj(literal):
    """受限空命名空间下求值:honors 段是纯数据,无函数、无外部引用。"""
    try:
        return eval(literal, {"__builtins__": {}}, {})
    except Exception as e:  # noqa: BLE001
        hint = ""
        m = re.search(r"line (\d+)", str(e))
        if m:
            ln = int(m.group(1))
            lines = literal.splitlines()
            if 0 < ln <= len(lines):
                hint = "\n  第 %d 行: %s" % (ln, lines[ln - 1].strip()[:120])
        raise SystemExit("提取失败:honors 段解析出错(%s)%s" % (e, hint))


def validate(honors):
    """结构校验:系列齐、记录有 season。异常直接中断生成,避免半成品入库。"""
    unknown = set(honors) - set(EXPECTED_SECTIONS)
    if unknown:
        print("  ⚠️ 未预期的荣誉系列: %s" % ", ".join(sorted(unknown)))
    total = 0
    for key in EXPECTED_SECTIONS:
        sec = honors.get(key)
        if not isinstance(sec, dict) or not isinstance(sec.get("data"), list):
            raise SystemExit("结构异常:honors.%s 缺少 data 数组" % key)
        for row in sec["data"]:
            if not row.get("season"):
                raise SystemExit("结构异常:honors.%s 有记录缺 season" % key)
            if key == "league" and row.get("rank") and row["rank"] not in EXPECTED_RANKS:
                print("  ⚠️ league 未知名次 %r(页面按原文兜底)" % row["rank"])
        total += len(sec["data"])
    return total


def render_js(honors):
    payload = json.dumps(honors, ensure_ascii=False, sort_keys=True, indent=2)
    return (
        "/* 自动生成:由 tools/build_honors.py 从 data.js 的 CLUB_DATA.honors 提取。\n"
        " * 真源是 data.js(荣誉榜由定时任务刷新)。请勿手改本文件:改完 data.js\n"
        " * 运行 python tools/build_honors.py 重新生成。\n"
        " */\n"
        "window.__HONORS__ = " + payload + ";\n"
    )


def main():
    check = "--check" in sys.argv[1:]
    if not os.path.exists(SRC):
        raise SystemExit("找不到 data.js:%s" % SRC)
    honors = extract_honors(io.open(SRC, encoding="utf-8").read())
    total = validate(honors)
    out = render_js(honors)

    if check:
        cur = io.open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else ""
        if cur == out:
            print("✓ data/honors.js 与 data.js honors 一致(%d 条)" % total)
            return 0
        print("✗ data/honors.js 落后于 data.js,请运行 python tools/build_honors.py")
        return 1

    with io.open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write(out)
    per = " / ".join("%s %d 条" % (k, len(honors[k]["data"])) for k in EXPECTED_SECTIONS)
    print("✓ 已生成 data/honors.js(共 %d 条:%s,%.1fKB)"
          % (total, per, len(out.encode("utf-8")) / 1024))
    return 0


if __name__ == "__main__":
    sys.exit(main())

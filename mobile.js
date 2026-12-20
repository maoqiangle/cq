/* ============================================================
   mobile.js —— 移动端适配的运行时部分(与 mobile.css 配套)
   ------------------------------------------------------------
   只做 3 件事,全部为渐进增强:关掉本脚本页面仍能正常浏览。
     1. 表头吸顶所需的几何测量
        · 实测顶部导航高度 → --header-offset
        · 实测粘性首列宽度 → --sticky-col-w(替代硬编码 68px 的缝隙)
     2. 弹窗打开时给 <body> 加 .modal-open,锁背景滚动
     3. 首页汉堡菜单:接管原本 0×0 且无绑定的 #navToggle
   ------------------------------------------------------------
   依赖 mobile.css 里的 .navbar.nav-js 规则;若 CSS 未加载,
   这里加上的 class 不会产生任何视觉效果(胶囊条兜底仍在)。
   ============================================================ */
(function() {
    'use strict';

    var root = document.documentElement;

    /* ---------- 1. 几何测量 ---------- */
    function measure() {
        /* 顶部导航:数据中心 .data-nav / 首页 .navbar */
        var nav = document.querySelector('.data-nav') || document.querySelector('.navbar');
        if (nav) {
            var h = Math.round(nav.getBoundingClientRect().height);
            if (h > 0) {
                /* 表头吸顶要让位给这条固定导航,否则被压在下面看不见 */
                root.style.setProperty('--header-offset', h + 'px');
            }
        }

        /* 明细表粘性首列:宽度随字号/缩放变化,实测才能对齐。
           必须锁定 .data-row —— 直接写 tbody td:nth-child(1) 会命中
           「赛季分组行」那个 colspan 整行的 td,量到的是全表宽(1200px)。 */
        var col1 = document.querySelector('.data-row td:nth-child(1)') ||
            document.querySelector('.data-table thead th:nth-child(1)');
        if (col1) {
            var w = Math.round(col1.getBoundingClientRect().width);
            /* 上限保护:分组行/异常布局下量到全表宽时不要写进去,
               否则第二列 left 会被推到屏幕外 */
            if (w > 0 && w < 400) {
                root.style.setProperty('--sticky-col-w', w + 'px');
            }
        }
    }

    /* ---------- 1b. 横滑提示的精确开关 ----------
       mobile.css 给 .tab-bar / .pf-table-wrap 加了右缘渐隐,但纯 CSS 判断不了
       「是否真的还能往右滑」:768px 实测 scrollW=clientW=768,
       内容刚好铺满却仍被淡掉最后一个页签 26px。
       这里按 scrollWidth/clientWidth/scrollLeft 精确挂 .no-h-scroll。
       写成选择器数组:成绩单页的明细表是脚本动态渲染的,
       同一套逻辑要能复用,而不是每加一个横滑容器就改一次函数体。 */
    var H_SCROLL_SEL = ['.tab-bar', '.pf-table-wrap'];

    function syncHScrollHint() {
        H_SCROLL_SEL.forEach(function(sel) {
            [].slice.call(document.querySelectorAll(sel)).forEach(function(bar) {
                var slack = bar.scrollWidth - bar.clientWidth;
                /* 铺满(或已滑到最右)→ 收掉渐隐;阈值 2px 吸收亚像素抖动 */
                var atEnd = slack <= 2 || bar.scrollLeft >= slack - 2;
                bar.classList.toggle('no-h-scroll', atEnd);
            });
        });
    }

    /* ---------- 2. 弹窗滚动锁 ----------
       页面用内联 style.display 开关弹窗(不切 class),
       所以统一观察这两个 overlay 的 style 属性,避免在多处开关点逐个插桩。 */
    function bindModalLock() {
        ['modalOverlay', 'importOverlay'].forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            var sync = function() {
                var open = el.style.display && el.style.display !== 'none';
                document.body.classList.toggle('modal-open', open);
                if (open) {
                    /* 记住锁滚动前的位置,iOS 上解锁后回跳体验更好 */
                    root.dataset.scrollLock = String(window.scrollY);
                }
            };
            new MutationObserver(sync).observe(el, { attributes: true, attributeFilter: ['style'] });
            sync();
        });
    }

    /* ---------- 3. 首页汉堡菜单 ----------
       DOM 里 .nav-toggle 存在但 style.css 的移动端规则挂在 .nav-menu 上,
       按钮实际 0×0 且无任何 JS 绑定 → 这里接管,并打上 .nav-js 让 CSS 生效。 */
    function bindNavDrawer() {
        var navbar = document.querySelector('.navbar');
        var toggle = document.getElementById('navToggle');
        var links = document.querySelector('.nav-quick-links');
        if (!navbar || !toggle || !links) return;

        navbar.classList.add('nav-js');
        toggle.setAttribute('role', 'button');
        toggle.setAttribute('tabindex', '0');
        toggle.setAttribute('aria-controls', 'navQuickLinks');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.setAttribute('aria-label', '展开导航菜单');

        var setOpen = function(open) {
            links.classList.toggle('open', open);
            toggle.classList.toggle('open', open);
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        };

        toggle.addEventListener('click', function(e) {
            e.stopPropagation();
            setOpen(!links.classList.contains('open'));
        });
        toggle.addEventListener('keydown', function(e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setOpen(!links.classList.contains('open'));
            }
        });
        /* 点击菜单项或导航外部后收起,抽屉不会一直挡着内容 */
        links.addEventListener('click', function(e) {
            /* 原生锚点跳转不能被 preventDefault,这里只负责收起抽屉 */
            if (e.target.closest('a[href], button')) setOpen(false);
        });
        document.addEventListener('click', function(e) {
            if (!e.target.closest('.navbar')) setOpen(false);
        });
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') setOpen(false);
        });
        /* 转回宽屏时清掉展开态,避免 class 残留影响桌面布局 */
        window.addEventListener('resize', function() {
            if (window.innerWidth > 768) setOpen(false);
        });
    }

    /* ---------- 4. 首页导航高亮当前区块 ----------
       .quick-link 已改回原生 <a href="#id">(见 mobile.css §10),跳转走浏览器
       默认锚点;这里只补 app.js 丢失的 .active 视觉反馈。
       判定用 offsetTop 而不是 rect.top:区块会懒加载/图片撑高,offsetTop 更稳。 */
    var spyLinks = null,
        spySecs = null,
        spyNav = null,
        spyTicking = false;

    function collectSpy() {
        spyLinks = [].slice.call(document.querySelectorAll('.quick-link[href^="#"]'));
        if (!spyLinks.length) return false;
        var m = {};
        spyLinks.forEach(function(a) {
            var el = document.getElementById(a.getAttribute('href').slice(1));
            if (el) m[a.getAttribute('href').slice(1)] = el;
        });
        spySecs = spyLinks.map(function(a) { return m[a.getAttribute('href').slice(1)] || null; });
        spyNav = document.querySelector('.navbar');
        return true;
    }

    function spy() {
        if (!spySecs) return;
        /* 阈值必须 > scroll-padding-top(80px):锚点跳转的落点是
           section.top≈80,若按导航高度(61~67)+12 判定会差 1~2px 漏掉,
           表现为高亮永远滞后一格。取 navH+30 保证落点必命中。 */
        var off = (spyNav ? spyNav.getBoundingClientRect().height : 0) + 30;
        /* 底部特殊处理:滚到底时最后一个区块往往够不到顶部,否则会卡在倒数第二个 */
        if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
            for (var t = spySecs.length - 1; t >= 0; t--) {
                if (spySecs[t]) { markActive(t); return; }
            }
            return;
        }
        var cur = -1;
        for (var i = 0; i < spySecs.length; i++) {
            var el = spySecs[i];
            if (!el) continue;
            if (el.getBoundingClientRect().top - off <= 0) cur = i;
        }
        markActive(cur);
    }

    function markActive(idx) {
        spyLinks.forEach(function(a, i) { a.classList.toggle('active', i === idx); });
    }

    function bindScrollSpy() {
        if (!collectSpy()) return;
        var onScroll = function() {
            if (spyTicking) return;
            spyTicking = true;
            requestAnimationFrame(function() {
                spyTicking = false;
                spy();
            });
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('resize', onScroll, { passive: true });
        spy();
    }

    /* ---------- 5. 抽屉展开时锁背景滚动 ---------- */
    function bindDrawerLock(links) {
        if (!links) return;
        var sync = function() {
            document.body.classList.toggle('nav-drawer-open',
                links.classList.contains('open'));
        };
        new MutationObserver(sync).observe(links, { attributes: true, attributeFilter: ['class'] });
        sync();
    }

    /* ---------- 6. 数据中心「更多筛选」折叠 ----------
       手机端筛选区默认收起高级条件与球员多选,只留快捷 chip 与届次。
       这里只切换显示状态,不碰任何筛选条件与判定逻辑;
       桌面端按钮是 display:none,所以宽屏上这段不会产生任何效果。 */
    function bindFilterMore() {
        var btn = document.getElementById('filterMore');
        var bar = document.getElementById('filterBar');
        if (!btn || !bar) return;
        var label = btn.querySelector('.fm-text');
        btn.addEventListener('click', function() {
            var open = bar.classList.contains('filters-open') === false;
            bar.classList.toggle('filters-open', open);
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            btn.setAttribute('aria-label', open ? '收起更多筛选' : '展开更多筛选');
            if (label) label.textContent = open ? '收起筛选' : '更多筛选';
        });
    }

    function boot() {
        measure();
        syncHScrollHint();
        bindModalLock();
        bindNavDrawer();
        bindFilterMore();
        /* 滚动高亮:桌面/移动都要,补回 app.js 丢失的 bindNavActive 效果 */
        bindScrollSpy();
        /* 抽屉展开时锁背景滚动。CSS 规则限制在 ≤768px,宽屏挂 class 也无副作用 */
        bindDrawerLock(document.querySelector('.nav-quick-links'));

        /* 横滑容器要实时更新渐隐(滑到最右就该收掉提示)。
           绑到 document 捕获阶段而非具体元素:成绩单表是动态生成的,
           boot 时拿不到它,委托是唯一能覆盖后续节点的做法。 */
        document.addEventListener('scroll', function(e) {
            var t = e.target;
            if (t && t.classList &&
                (t.classList.contains('tab-bar') || t.classList.contains('pf-table-wrap'))) {
                syncHScrollHint();
            }
        }, { capture: true, passive: true });

        /* 成绩单表渲染完会主动派发 resize 来触发一次重算。
           这条监听必须无条件挂上 —— 下面走 ResizeObserver 分支时
           原本是不监听 resize 的,那样动态生成的表格就没机会被算到。 */
        window.addEventListener('resize', syncHScrollHint);

        /* 字体加载完成、地址栏收合、横竖屏切换都会改尺寸 */
        if (typeof ResizeObserver !== 'undefined') {
            var ro = new ResizeObserver(function() {
                measure();
                syncHScrollHint();
            });
            ['.data-nav', '.navbar', '.data-table', '.tab-bar', '.pf-table-wrap'].forEach(function(s) {
                var el = document.querySelector(s);
                if (el) ro.observe(el);
            });
        } else {
            window.addEventListener('resize', function() {
                measure();
                syncHScrollHint();
            });
        }
        window.addEventListener('load', measure);
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(measure);
            document.fonts.ready.then(syncHScrollHint);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
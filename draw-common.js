/* ============================================================
   draw-common.js —— 抽签系统公共引擎
   ------------------------------------------------------------
   服务页面:1.1-队长首轮抽签 / 1.2-队长次轮抽签
   历史:两页 JS 结构完全一致(工具/UI/抽签逻辑),仅少量差异:
        · 1.1 有撤销/重置按钮、首轮 Excel 列名「首轮抽签」
        · 1.2 有 localStorage 持久化、次轮 Excel 列名「次轮抽签」
   2026-12-07 抽取公共部分,差异通过配置项注入。

   用法:
     var app = new DrawLottery({
         titleTemplate: function(sort) { return '🏀 S' + sort + ' 首轮签'; },
         resultTitle: '📋 首轮签位顺序',
         excelColumn: '首轮抽签',
         storageKey: 'firstRound',        // 持久化前缀;null = 不持久化
         enableUndo: true,                // 是否启用撤销按钮
         enableReset: true,               // 是否启用重置按钮
         syncKeysOnSave: function(state) {// 选中后同步给其它页面的 key
             return {
                 'cq_group_draw_teams': state.allNames,
                 'cq_group_draw_season': state.sort
             };
         }
     });
     app.init();
   ============================================================ */
(function(global) {
    'use strict';

    function DrawLottery(config) {
        this.config = Object.assign({
            titleTemplate: function(sort) {
                return '🏀 《苍穹杯》S' + sort + '届 3v3 正赛';
            },
            resultTitle: '📋 签位顺序',
            excelColumn: '抽签',
            storageKey: null,
            enableUndo: false,
            enableReset: false,
            generatorField: null,
            syncKeysOnSave: null,
            clearStorageOnInit: true,
            rollingInterval: 40
        }, config || {});

        this.state = {
            allNames: [],
            displayOrder: [],
            selectedNames: [],
            // 已作废的队长(撤销后不再放回候选池,保持置灰)
            discardedNames: [],
            currentHighlight: '',
            sort: 1,
            timerId: null,
            isRunning: false,
            isCompleted: false
        };
        this.nameToDivMap = new Map();
    }

    var proto = DrawLottery.prototype;

    /* ==================== 工具 ==================== */
    proto.shuffle = function(arr) {
        var a = arr.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var t = a[i];
            a[i] = a[j];
            a[j] = t;
        }
        return a;
    };

    proto.getUnselected = function() {
        var self = this;
        return this.state.displayOrder.filter(function(n) {
            return self.state.selectedNames.indexOf(n) === -1 &&
                self.state.discardedNames.indexOf(n) === -1;
        });
    };

    proto.isAllSelected = function() {
        return this.state.displayOrder.length > 0 &&
            this.getUnselected().length === 0;
    };

    /* ==================== UI 渲染 ==================== */
    proto.renderCandidates = function() {
        var self = this;
        var $c = $('#leftBox').empty();
        this.nameToDivMap.clear();
        this.state.displayOrder.forEach(function(name) {
            var isSel = self.state.selectedNames.indexOf(name) !== -1 ||
                self.state.discardedNames.indexOf(name) !== -1;
            var $div = $('<div>')
                .addClass('nameBox')
                .toggleClass('selected', isSel)
                .text(name)
                .attr('title', name);
            self.nameToDivMap.set(name, $div[0]);
            $c.append($div);
        });
    };

    proto.setHighlight = function(name) {
        this.clearHighlight();
        var el = this.nameToDivMap.get(name);
        if (el) $(el).addClass('highlight');
    };

    proto.clearHighlight = function() {
        $('#leftBox .nameBox.highlight').removeClass('highlight');
    };

    proto.updateCountDisplay = function() {
        $('#countDisplay').text('(' + this.state.selectedNames.length + ' / ' +
            this.state.displayOrder.length + ' 人)');
    };

    proto.appendResultItem = function(name) {
        var $ul = $('#ulBox');
        $ul.find('.empty-hint').remove();
        var $li = $('<li>').addClass('liBox');
        $('<span>').addClass('li-name').text(name).appendTo($li);
        $ul.append($li);
        $ul.scrollTop($ul[0].scrollHeight);
    };

    proto.removeLastResultItem = function() {
        var $ul = $('#ulBox');
        $ul.find('.liBox').last().remove();
        if (!$ul.find('.liBox').length) {
            $ul.html('<li class="empty-hint">等待抽签…</li>');
        }
    };

    proto.clearResultList = function() {
        $('#ulBox').html('<li class="empty-hint">等待抽签…</li>');
    };

    proto.updateBadge = function() {
        var $b = $('#statusBadge');
        if (this.state.isCompleted) {
            $b.text('🎉 已完成').addClass('done');
        } else if (this.state.isRunning) {
            $b.text('🎲 抽签中…').removeClass('done');
        } else if (this.state.selectedNames.length > 0) {
            $b.text('⏸ 已抽 ' + this.state.selectedNames.length + ' / ' +
                this.state.displayOrder.length).removeClass('done');
        } else {
            $b.text('⏳ 待抽签').removeClass('done');
        }
    };

    proto.updateButton = function() {
        var $btn = $('#btn');
        var $clear = $('#clearBtn');
        var $reset = $('#resetAllBtn');

        if (this.state.isCompleted) {
            $btn.val('🎉 已完成').addClass('done').prop('disabled', true);
        } else if (this.state.isRunning) {
            $btn.val('✋ 停止').removeClass('done').prop('disabled', false);
        } else {
            $btn.val('🎯 开始抽签').removeClass('done').prop('disabled', false);
        }
        if (!this.state.displayOrder.length || this.state.isCompleted) {
            $btn.prop('disabled', true);
        } else {
            $btn.prop('disabled', false);
        }

        if (this.config.enableUndo && $clear.length) {
            $clear.prop('disabled',
                this.state.selectedNames.length === 0 || this.state.isRunning);
        }
        if (this.config.enableReset && $reset.length) {
            $reset.prop('disabled',
                this.state.displayOrder.length === 0 || this.state.isRunning);
        }
    };

    proto.updateTitle = function() {
        $('#h1-title').text(this.config.titleTemplate(this.state.sort));
    };

    proto.refreshUI = function() {
        this.renderCandidates();
        this.updateCountDisplay();
        this.updateBadge();
        this.updateButton();
        this.updateTitle();
    };

    /* ==================== 抽签核心 ==================== */
    proto.startRolling = function() {
        var self = this;
        var st = this.state;
        if (st.isCompleted) return;
        var un = this.getUnselected();
        if (!un.length) {
            st.isCompleted = true;
            this.refreshUI();
            return;
        }
        if (st.timerId) {
            clearInterval(st.timerId);
            st.timerId = null;
        }
        st.isRunning = true;
        this.updateBadge();
        this.updateButton();

        var first = un[Math.floor(Math.random() * un.length)];
        st.currentHighlight = first;
        this.setHighlight(first);

        st.timerId = setInterval(function() {
            var unNow = self.getUnselected();
            if (!unNow.length) {
                clearInterval(st.timerId);
                st.timerId = null;
                st.isRunning = false;
                st.isCompleted = true;
                self.refreshUI();
                alert('🎉 所有队长已抽签完毕！');
                return;
            }
            var r = unNow[Math.floor(Math.random() * unNow.length)];
            st.currentHighlight = r;
            self.setHighlight(r);
        }, this.config.rollingInterval);
    };

    proto.stopRolling = function() {
        var st = this.state;
        if (st.timerId) {
            clearInterval(st.timerId);
            st.timerId = null;
        }
        st.isRunning = false;
        this.updateBadge();
        this.updateButton();
        this.stopRollingAndSelect();
    };

    proto.stopRollingAndSelect = function() {
        var st = this.state;
        if (!st.currentHighlight) {
            var un = this.getUnselected();
            if (!un.length) return false;
            st.currentHighlight = un[Math.floor(Math.random() * un.length)];
            this.setHighlight(st.currentHighlight);
        }
        var name = st.currentHighlight;
        if (st.selectedNames.indexOf(name) !== -1) {
            var un2 = this.getUnselected();
            if (!un2.length) return false;
            name = un2[Math.floor(Math.random() * un2.length)];
            st.currentHighlight = name;
            this.setHighlight(name);
        }

        st.selectedNames.push(name);
        var el = this.nameToDivMap.get(name);
        if (el) $(el).addClass('selected').removeClass('highlight');

        st.currentHighlight = '';
        this.clearHighlight();

        this.appendResultItem(name);
        this.updateBadge();
        this.updateButton();
        this.updateCountDisplay();
        this.saveToStorage();

        if (this.isAllSelected()) {
            st.isCompleted = true;
            st.isRunning = false;
            if (st.timerId) {
                clearInterval(st.timerId);
                st.timerId = null;
            }
            this.refreshUI();
            var self = this;
            setTimeout(function() {
                alert('🎉 所有队长已抽签完毕！');
            }, 100);
            return true;
        }
        return true;
    };

    proto.undoLast = function() {
        var st = this.state;
        if (!st.selectedNames.length) {
            alert('⚠️ 没有可撤销的记录');
            return false;
        }
        if (st.isRunning) {
            alert('⏳ 请先停止抽签再撤销');
            return false;
        }
        var last = st.selectedNames.pop();
        // 抽签不放回:撤销只撤回右侧最后一个签位,该队长不回候选池,
        // 候选区保持置灰,也不会被再次抽到(作废名单单独记录)。
        st.discardedNames.push(last);
        this.removeLastResultItem();
        st.isCompleted = false;
        this.updateBadge();
        this.updateButton();
        this.updateCountDisplay();
        this.saveToStorage();
        return true;
    };

    proto.resetAll = function() {
        var st = this.state;
        if (st.isRunning) {
            alert('⏳ 请先停止抽签再重置');
            return;
        }
        if (!st.displayOrder.length) return;
        if (!confirm('⚠️ 确定要清除所有抽签记录吗？此操作不可撤销！')) return;

        if (st.timerId) {
            clearInterval(st.timerId);
            st.timerId = null;
        }
        st.selectedNames = [];
        st.discardedNames = [];
        st.currentHighlight = '';
        st.isRunning = false;
        st.isCompleted = false;
        this.clearHighlight();
        this.clearResultList();
        this.renderCandidates();
        this.updateBadge();
        this.updateButton();
        this.updateCountDisplay();
        this.saveToStorage();
    };

    /* ==================== 持久化(可选) ==================== */
    proto.saveToStorage = function() {
        if (!this.config.storageKey) return;
        var k = this.config.storageKey;
        var st = this.state;
        try {
            localStorage.setItem(k + 'AllNames', JSON.stringify(st.allNames));
            localStorage.setItem(k + 'DisplayOrder', JSON.stringify(st.displayOrder));
            localStorage.setItem(k + 'Selected', JSON.stringify(st.selectedNames));
            localStorage.setItem(k + 'Discarded', JSON.stringify(st.discardedNames));
            localStorage.setItem(k + 'Sort', JSON.stringify(st.sort));
            localStorage.setItem(k + 'Completed', JSON.stringify(st.isCompleted));

            // 同步给其它页面的 key(如次轮 → 小组赛)
            if (typeof this.config.syncKeysOnSave === 'function') {
                var extra = this.config.syncKeysOnSave(st) || {};
                Object.keys(extra).forEach(function(key) {
                    localStorage.setItem(key, JSON.stringify(extra[key]));
                });
            }
        } catch (e) { /* ignore */ }
    };

    proto.restoreFromStorage = function() {
        if (!this.config.storageKey) return;
        var k = this.config.storageKey;
        var st = this.state;
        try {
            var names = localStorage.getItem(k + 'AllNames');
            var display = localStorage.getItem(k + 'DisplayOrder');
            var selected = localStorage.getItem(k + 'Selected');
            var discarded = localStorage.getItem(k + 'Discarded');
            var sort = localStorage.getItem(k + 'Sort');
            var completed = localStorage.getItem(k + 'Completed');

            if (names) {
                var parsed = JSON.parse(names);
                if (Array.isArray(parsed) && parsed.length) st.allNames = parsed;
            }
            if (display) {
                var d = JSON.parse(display);
                if (Array.isArray(d) && d.length) st.displayOrder = d;
            }
            if (selected) {
                var s = JSON.parse(selected);
                if (Array.isArray(s)) st.selectedNames = s;
            }
            if (discarded) {
                var ds = JSON.parse(discarded);
                if (Array.isArray(ds)) st.discardedNames = ds;
            }
            if (sort) {
                var s2 = JSON.parse(sort);
                if (!isNaN(s2)) st.sort = Number(s2);
            }
            if (completed) {
                st.isCompleted = JSON.parse(completed) === true;
            }

            // 重建结果区(从选中名单)
            if (st.selectedNames.length) {
                this.clearResultList();
                for (var i = 0; i < st.selectedNames.length; i++) {
                    this.appendResultItem(st.selectedNames[i]);
                }
            }
        } catch (e) { /* ignore */ }
    };

    proto.clearStorage = function() {
        if (!this.config.storageKey) return;
        var k = this.config.storageKey;
        try {
            localStorage.removeItem(k + 'AllNames');
            localStorage.removeItem(k + 'DisplayOrder');
            localStorage.removeItem(k + 'Selected');
            localStorage.removeItem(k + 'Discarded');
            localStorage.removeItem(k + 'Sort');
            localStorage.removeItem(k + 'Completed');
        } catch (e) { /* ignore */ }
    };

    /* ==================== Excel 导入 ==================== */
    proto.handleExcelFile = function(file) {
        var self = this;
        var st = this.state;
        if (!file) return;
        var fileName = file.name.toLowerCase();
        if (!fileName.endsWith('.xls') && !fileName.endsWith('.xlsx')) {
            alert('⚠️ 请上传 .xls 或 .xlsx 格式文件');
            return;
        }

        var fr = new FileReader();
        fr.onload = function(ev) {
            try {
                var data = new Uint8Array(ev.target.result);
                var wb = XLSX.read(data, { type: 'array' });
                var persons = [];
                for (var sheet in wb.Sheets) {
                    persons = persons.concat(XLSX.utils.sheet_to_json(wb.Sheets[sheet]));
                }
                if (!persons.length) {
                    alert('⚠️ 未读取到数据');
                    return;
                }

                var col = self.config.excelColumn;
                var raw = persons
                    .map(function(item) { return item[col]; })
                    .filter(function(v) { return v && String(v).trim() !== ''; })
                    .map(String);

                if (!raw.length) {
                    alert('⚠️ 未找到「' + col + '」列，请确保列名正确');
                    return;
                }

                if (st.timerId) {
                    clearInterval(st.timerId);
                    st.timerId = null;
                }
                self.loadRoster(raw, persons[0] && persons[0].sort ? Number(persons[0].sort) : 1);
            } catch (err) {
                alert('⚠️ 解析失败: ' + err.message);
                console.error(err);
            }
        };
        fr.readAsArrayBuffer(file);
    };

    /* ==================== 名单装载 ==================== */
    /* 把「一批名字」装进状态并刷新 UI。上传 Excel 与「从生成器带入」共用同一条路径,
       避免两套初始化逻辑走偏。 */
    proto.loadRoster = function(raw, sort) {
        var st = this.state;
        if (st.timerId) {
            clearInterval(st.timerId);
            st.timerId = null;
        }
        st.allNames = raw.slice();
        st.displayOrder = this.shuffle(raw);
        st.selectedNames = [];
        st.discardedNames = [];
        st.currentHighlight = '';
        st.isRunning = false;
        st.isCompleted = false;
        st.sort = sort || 1;

        this.clearHighlight();
        this.clearResultList();
        this.renderCandidates();
        this.updateBadge();
        this.updateButton();
        this.updateTitle();
        this.updateCountDisplay();
        this.saveToStorage();
        $('#ulBox').scrollTop(0);
    };

    /* 名单生成器写入的名单(同源 localStorage) */
    DrawLottery.readPlan = function() {
        try {
            return JSON.parse(localStorage.getItem('cq_draw_plan') || 'null');
        } catch (e) {
            return null;
        }
    };

    proto.loadFromGenerator = function() {
        var plan = DrawLottery.readPlan();
        if (!plan) {
            alert('⚠️ 还没有从「抽签名单生成器」写过名单。\n请先打开生成器页导出一次名单，再回来点这里。');
            return;
        }
        var names = plan[this.config.generatorField] || [];
        if (!names.length) {
            alert('⚠️ 生成器里还没有这一列名单。\n请回生成器页完成对应步骤（如先选好新队长）再导出。');
            return;
        }
        if (this.state.selectedNames.length &&
            !confirm('⚠️ 带入新名单会清空当前抽签进度，确定继续？')) return;
        this.loadRoster(names, plan.sort);
        alert('✅ 已带入 ' + names.length + ' 条（S' + plan.sort + '）');
    };

    /* ==================== 事件绑定 ==================== */
    proto.bindEvents = function() {
        var self = this;
        var st = this.state;

        $('#excel-file').on('change', function(e) {
            self.handleExcelFile(e.target.files[0]);
            $(this).val('');
        });

        $('#btn').on('click', function() {
            if (st.isCompleted) {
                alert('🎉 所有队长已抽签完毕！如需重新开始，请点击「重置全部」或重新上传文件。');
                return;
            }
            if (!st.displayOrder.length) {
                alert('📂 请先上传包含「' + self.config.excelColumn + '」列的 Excel 文件');
                return;
            }
            var un = self.getUnselected();
            if (!un.length) {
                st.isCompleted = true;
                self.refreshUI();
                alert('🎉 所有队长已抽签完毕！');
                return;
            }
            if (st.isRunning) {
                self.stopRolling();
            } else {
                self.startRolling();
            }
        });

        if (this.config.enableUndo) {
            $('#clearBtn').on('click', function() { self.undoLast(); });
        }
        if (this.config.generatorField && $('#genBtn').length) {
            $('#genBtn').on('click', function() { self.loadFromGenerator(); });
        }
        if (this.config.enableReset) {
            $('#resetAllBtn').on('click', function() { self.resetAll(); });
        }

        $(document).on('keydown', function(e) {
            if (e.key === ' ' || e.key === 'Space') {
                // 焦点在 input/textarea 时不拦截空格
                var t = e.target;
                if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
                e.preventDefault();
                if ($('#btn').is(':enabled')) $('#btn').click();
            }
        });
    };

    /* ==================== 初始化 ==================== */
    proto.init = function() {
        if (this.config.clearStorageOnInit) {
            this.clearStorage();
        } else {
            this.restoreFromStorage();
        }

        if (!this.state.displayOrder.length) {
            $('#leftBox').html('<div style="color:#aaa;padding:20px;font-size:14px;">📂 请上传 Excel 文件</div>');
        }
        if (!this.state.selectedNames.length) {
            this.clearResultList();
        }
        this.renderCandidates();
        this.updateBadge();
        this.updateButton();
        this.updateTitle();
        this.updateCountDisplay();
        this.bindEvents();
    };

    global.DrawLottery = DrawLottery;
})(window);

/**
 * Game-style interactive step-by-step tutorial & advanced expression guide
 * for the ST-TheCity-Combat Block Designer.
 */

const STORAGE_KEY = 'st_thecity_combat_designer_tutorial_seen_v1';

const BASIC_TUTORIAL_STEPS = Object.freeze([
    {
        title: '欢迎来到 TheCity 战斗积木工坊！',
        targetSelector: '#designer_mode_tabs',
        body: '这里可以像搭积木一样制作三种资产：\n• 效果 / 状态（如 LoR 流血、烧伤，分 setup / trigger / execute 三段）\n• LoR 战斗书页（多骰子：进攻 / 防御 / 闪避 / 反击）\n• LC 技能卡（基础威力、硬币威力与硬币列表）',
        actionLabel: '加载「余光倾泻」LoR 示例书页',
        actionType: 'load_lor_preset',
    },
    {
        title: '第 2 步：拖拽或点击添加原子积木',
        targetSelector: '#designer_palette',
        body: '左侧是最简底层原子块：体力/混乱伤害、恢复、理智、光芒、本幕/下一幕施加效果，以及可嵌套的「如果 / 定次循环 / 条件循环」。\n把任意积木拖进中间的虚线槽（或先点中虚线槽再点左侧积木）即可拼装！新手直接填数字（如 5）就能跑。',
    },
    {
        title: '第 3 步：书页属性、RP 描述与骰子钩子',
        targetSelector: '#designer_workspace',
        body: '中间画布可以编辑书页费用、关键字（消耗/唯一等）、每颗骰子的点数区间与「不受威力影响」，还能填可选的 RP 演出描述供 AI 叙事参考。',
    },
    {
        title: '第 4 步：都市灾害分级 & 费用预算',
        targetSelector: '#designer_budget_card',
        body: '右上角会实时计算强度分，自动评定都市七级灾害（传闻 → 杂质）并给出推荐费用；点「采纳推荐费」即可一键对齐。\n若是机制 Boss 专用页，可在元数据切到「机制 Boss（变幻莫测 · 0 费）」。（提示：常规卡别乱填 999-999，会被调律者送到郊区哦~）',
    },
    {
        title: '第 5 步：沙盒试跑 & 导出成品',
        targetSelector: '#designer_run_sandbox',
        body: '改好右侧的 self / target 初始状态，点「▶ 运行试跑」就能立刻看到每一步结算轨迹与状态变化！\n确认满意后，点顶栏「导出 .json 成品」即可保存或分享（默认附带 CC-BY-NC-SA-4.0 协议，可在元数据里随时更改授权）。想学动态公式可以点顶栏「📘 进阶：表达式」。',
        actionLabel: '立即试跑一次！',
        actionType: 'run_sandbox',
    },
]);

const ADVANCED_EXPR_STEPS = Object.freeze([
    {
        title: '进阶 1 / 4：什么时候需要表达式？',
        targetSelector: '#designer_workspace',
        body: '所有标有「数值/表达式」或「条件表达式」的输入框：\n• 普通固定值直接写数字即可（如 5、-1）\n• 需要随状态动态变化时，写安全表达式（不支持任意 JS，保证分享安全）\n支持运算符：+  -  *  /  %  ()  >  >=  <  <=  ==  !=  &&  ||  !',
    },
    {
        title: '进阶 2 / 4：常用只读变量速查',
        targetSelector: '#designer_sandbox_inputs',
        body: '【效果卡内】self = 效果自身，target = 宿主角色：\n• self.stacks（当前层数/强度）、self.count（LC 次数）\n\n【书页/技能内】self = 施放者，target = 对手：\n• self.hp / maxHp / stagger / sp / resource（光芒）\n• self.handCount（手牌数）、self.emotionLevel（情感等级）、self.isSingleton（唯一卡组 1/0）\n• target.hp / stagger / staggered（是否混乱 1/0）\n• event.damage（本次伤害，用于吸血）、event.rolled（骰点）',
    },
    {
        title: '进阶 3 / 4：白名单函数与状态查询',
        targetSelector: '#designer_palette',
        body: '数学函数：\n• ceil(x) 向上取整 · floor(x) 向下取整 · round(x) 四舍五入\n• min(a, b) 最小值 · max(a, b) 最大值 · clamp(x, 最小, 最大)\n\n读取任意状态层数 / 次数：\n• status(self, \'充能\') → 读取自身充能层数\n• status(target, \'流血\') → 读取目标流血层数\n• statusCount(target, \'震颤\') → 读取目标震颤次数 (LC)',
    },
    {
        title: '进阶 4 / 4：原版经典公式模板',
        targetSelector: '#designer_budget_card',
        body: '可直接照抄改用：\n• LoR 流血衰减：ceil(self.stacks * 2 / 3)\n• 造成伤害吸血 50%：floor(event.damage / 2)\n• 充能达标判定：status(self, \'充能\') >= 5\n• 动态减费表达式：-min(2, floor(status(self, \'充能\') / 5))\n• LC 硬币威力成长：min(3, floor(status(target, \'流血\') / 3))\n• 食指唯一判定：self.isSingleton == 1',
    },
]);

export function initDesignerTutorial({
    onLoadLorPreset = null,
    onRunSandbox = null,
} = {}) {
    let activeTrack = BASIC_TUTORIAL_STEPS;
    let trackLabel = '基础引导';
    let stepIndex = 0;
    let activeHighlight = null;

    const card = document.createElement('div');
    card.id = 'designer_tutorial_card';
    card.className = 'tutorial-card';
    card.style.display = 'none';
    card.innerHTML = `
        <div class="tutorial-header">
            <span id="tutorial_step_badge" class="tutorial-badge">1 / ${BASIC_TUTORIAL_STEPS.length}</span>
            <strong id="tutorial_title"></strong>
            <button type="button" class="btn btn-xs" id="tutorial_close_btn" title="关闭引导">×</button>
        </div>
        <div id="tutorial_body" class="tutorial-body"></div>
        <div class="tutorial-footer">
            <button type="button" class="btn btn-xs" id="tutorial_action_btn" style="display: none;"></button>
            <div style="display: flex; gap: 6px; margin-left: auto;">
                <button type="button" class="btn btn-xs" id="tutorial_prev_btn">上一步</button>
                <button type="button" class="btn btn-primary btn-xs" id="tutorial_next_btn">下一步</button>
            </div>
        </div>
    `;
    document.body.appendChild(card);

    function clearHighlight() {
        if (activeHighlight) {
            activeHighlight.classList.remove('tutorial-spotlight');
            activeHighlight = null;
        }
    }

    function markSeen() {
        try {
            localStorage.setItem(STORAGE_KEY, '1');
        } catch {
            // Ignore storage restrictions.
        }
    }

    function close() {
        clearHighlight();
        card.style.display = 'none';
        markSeen();
    }

    function renderStep() {
        const step = activeTrack[stepIndex];
        clearHighlight();

        const target = document.querySelector(step.targetSelector);
        if (target) {
            target.classList.add('tutorial-spotlight');
            target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            activeHighlight = target;
        }

        document.getElementById('tutorial_step_badge').textContent = `${trackLabel} ${stepIndex + 1}/${activeTrack.length}`;
        document.getElementById('tutorial_title').textContent = step.title;
        document.getElementById('tutorial_body').textContent = step.body;

        const prevBtn = document.getElementById('tutorial_prev_btn');
        const nextBtn = document.getElementById('tutorial_next_btn');
        const actionBtn = document.getElementById('tutorial_action_btn');

        prevBtn.disabled = stepIndex === 0;
        nextBtn.textContent = stepIndex === activeTrack.length - 1 ? '完成' : '下一步';

        if (step.actionLabel) {
            actionBtn.style.display = '';
            actionBtn.textContent = step.actionLabel;
            actionBtn.onclick = () => {
                if (step.actionType === 'load_lor_preset' && typeof onLoadLorPreset === 'function') {
                    onLoadLorPreset();
                } else if (step.actionType === 'run_sandbox' && typeof onRunSandbox === 'function') {
                    onRunSandbox();
                }
            };
        } else {
            actionBtn.style.display = 'none';
            actionBtn.onclick = null;
        }

        card.style.display = 'flex';
    }

    function startTrack(track, label, index = 0) {
        activeTrack = track;
        trackLabel = label;
        stepIndex = Math.max(0, Math.min(activeTrack.length - 1, index));
        renderStep();
    }

    document.getElementById('tutorial_close_btn')?.addEventListener('click', close);
    document.getElementById('tutorial_prev_btn')?.addEventListener('click', () => {
        if (stepIndex > 0) {
            stepIndex -= 1;
            renderStep();
        }
    });
    document.getElementById('tutorial_next_btn')?.addEventListener('click', () => {
        if (stepIndex < activeTrack.length - 1) {
            stepIndex += 1;
            renderStep();
        } else {
            close();
        }
    });

    document.getElementById('designer_tutorial_btn')?.addEventListener('click', () => {
        startTrack(BASIC_TUTORIAL_STEPS, '基础引导', 0);
    });

    document.getElementById('designer_expr_guide_btn')?.addEventListener('click', () => {
        startTrack(ADVANCED_EXPR_STEPS, '进阶表达式', 0);
    });

    // Auto-show basic tutorial on first visit
    try {
        if (!localStorage.getItem(STORAGE_KEY)) {
            setTimeout(() => startTrack(BASIC_TUTORIAL_STEPS, '基础引导', 0), 250);
        }
    } catch {
        // Ignore storage errors.
    }

    return {
        start: (index = 0) => startTrack(BASIC_TUTORIAL_STEPS, '基础引导', index),
        startExpressionGuide: (index = 0) => startTrack(ADVANCED_EXPR_STEPS, '进阶表达式', index),
        close,
    };
}
